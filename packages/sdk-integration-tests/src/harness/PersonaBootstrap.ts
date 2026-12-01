// Imported by path, not by package name, for the reason globalSetup.ts spells
// out: Jest applies moduleNameMapper to the suites but NOT to globalSetup, and
// this module is reached from there. By package name these would resolve
// through node_modules to whatever was last built into dist.
import { createLocationClient } from '../../../sdk-location/src';
import { createPeopleClient, StaffingAssignmentResponseStatusEnum } from '../../../sdk-people/src';
import { createPeopleContactClient } from '../../../sdk-people-contact/src';
import { AssignmentScopeRequestKindEnum, createSecurityClient } from '../../../sdk-security/src';
import type { EmployeeRefs, SeederAuth } from '../../../sdk-seeder/src/lib';
import type {
  CredentialedPersona,
  ItestConfig,
  PersonaCredentials,
  PersonaName,
} from './ItestConfig';

/**
 * Role-mode preflight (spec: Task 8).
 *
 * In role mode each persona acts under its own login, so a wrong username or a
 * missing role assignment shows up as a 403 somewhere in the middle of a suite,
 * far from its cause. This runs first and turns that into one error naming
 * every persona that is wrong, in the same collect-then-throw style as
 * {@link ItestConfig}.
 *
 * It is a no-op in single-credential mode: every persona is the admin login,
 * which the reference bootstrap has already exercised.
 */

/**
 * The persona's role key (ADR-0079: a role is identified by its immutable key,
 * never its display name). Keys are what `UserDto.roles` and the token's
 * `roles` claim carry, and what `getRoleByKey` resolves. They are the starter
 * roles of the backend's `capabilities/_starter-roles.yaml`, and the seeded
 * accounts below hold them in `scripts/fixtures/seed/alpha/security/users.csv`.
 * Verification is still by permission, not role; the key is for the parts grant
 * and for messages.
 */
const PERSONA_ROLE: Record<CredentialedPersona, string> = {
  advisor: 'service_desk',
  tech: 'shop_floor',
  tech2: 'shop_floor',
  tech3: 'shop_floor',
  manager: 'location_management',
  parts: 'stockroom_operations',
  acct: 'customer_accounts',
  controller: 'finance_books_and_close',
};

/** Personas that keep their own shop's scope: setup never widens them to the suite site. */
const TECHNICIAN_PERSONAS: ReadonlySet<CredentialedPersona> = new Set(['tech', 'tech2', 'tech3']);

/**
 * The site every suite works at: the SDK seeder's reference location, which
 * `LocationBootstrap` (sdk-seeder) finds or creates by this code and hands to
 * the suites as `referenceCache.locationId`. Kept in step with that constant.
 */
const SUITE_SITE_CODE = 'ATX-RIV-001';

/**
 * Where a role assignment applies (ADR-0079 phase 4): every assignment names a
 * scope, either the whole tenant or up to 32 locations (each covering every
 * location beneath it).
 */
export type RoleAssignmentScope =
  | { kind: 'TENANT' }
  | { kind: 'LOCATIONS'; locationIds: string[] };

/** The backend's bound on one assignment's locations (`AssignmentScopeRequest.MAX_LOCATIONS`). */
const MAX_SCOPE_LOCATIONS = 32;

/** One currently effective role assignment of a user. */
export interface HeldAssignment {
  roleId: string;
  /** The role's key, as `RoleAssignmentDto.roleCode` carries it. */
  roleKey: string;
  scope: RoleAssignmentScope;
}

/**
 * The assignment that makes `key` reach the suite site without taking away any
 * location the account holds it at, or undefined when nothing needs to change.
 *
 * - The account holds no assignment of `key`: undefined. Whether that is a
 *   problem is the authority check's call, which names it; only the parts
 *   persona is provisioned a role it lacks.
 * - Any assignment of `key` is tenant-wide: undefined, it reaches every site.
 * - The site does not exist yet (`siteId` undefined): TENANT, for the reason
 *   {@link PersonaBootstrap} gives for the parts grant.
 * - The site is already among the nodes: undefined.
 * - Otherwise LOCATIONS over every node the account holds `key` at, plus the
 *   site. Assigning a role the user holds at another scope REPLACES that
 *   assignment, so the union is what keeps the seed's locations held.
 */
export function planSiteScope(
  key: string,
  held: readonly HeldAssignment[],
  siteId: string | undefined,
): { roleId: string; scope: RoleAssignmentScope } | undefined {
  const ofKey = held.filter((assignment) => normalizeRoleKey(assignment.roleKey) === key);
  if (ofKey.length === 0 || ofKey.some((assignment) => assignment.scope.kind === 'TENANT')) {
    return undefined;
  }
  const roleId = ofKey[0].roleId;
  if (siteId === undefined) {
    return { roleId, scope: { kind: 'TENANT' } };
  }
  const nodes = new Set<string>();
  for (const assignment of ofKey) {
    if (assignment.scope.kind === 'LOCATIONS') {
      assignment.scope.locationIds.forEach((id) => nodes.add(id));
    }
  }
  if (nodes.has(siteId)) {
    return undefined;
  }
  nodes.add(siteId);
  if (nodes.size > MAX_SCOPE_LOCATIONS) {
    throw new Error(
      `holding ${key} at the suite site as well would name ${nodes.size} locations, above the backend's ${MAX_SCOPE_LOCATIONS}`,
    );
  }
  return { roleId, scope: { kind: 'LOCATIONS', locationIds: [...nodes] } };
}

/**
 * The authorities each persona's suite steps actually exercise, taken verbatim
 * from the backend's R__seed_role_permissions.sql. Deliberately a few per
 * persona rather than the whole set: this is a preflight for "is this account
 * wired to the right role", not a re-assertion of the seed.
 */
const REQUIRED_AUTHORITIES: Record<CredentialedPersona, readonly string[]> = {
  advisor: ['appointments:create', 'workorder:estimate:create', 'workorder:estimate:submit'],
  // workorder:workorder:start, not workorder:start: backend V26 (#1499/#1512)
  // retired the latter after finding the start endpoint and the detail-response
  // capability flag enforced different codes, and granted the conformant name to
  // the technician role (today's shop_floor). The generated OperationalContextApi asks for it by that name.
  tech: ['workorder:workorder:start', 'workorder:labor:add', 'workorder:parts:consume'],
  tech2: ['workorder:workorder:start', 'workorder:labor:add', 'workorder:parts:consume'],
  tech3: ['workorder:workorder:start', 'workorder:labor:add', 'workorder:parts:consume'],
  manager: [
    'workorder:workorder:approve',
    'workorder:workorder:complete',
    'workorder:workorder:assign-technician',
    // Suites C and H place workorders on a bay, mobile unit or HOLD.
    //
    // position:assign, not operationalContext:override. Backend #2059 minted the
    // conformant name and PUT /v1/workorders/{id}/position enforces it
    // (ServicePositionController). Asking for the retired one let a tenant whose
    // role pack predates #2059 pass this preflight and then answer 403 FORBIDDEN
    // to every placement, 25 tests later, with nothing tying the two together
    // (durion-positivity-backend#2138). The preflight exists to fail at setup with
    // the authority named.
    'workorder:position:assign',
    'order:purchase_order:approve',
  ],
  parts: [
    'order:purchase_order:create',
    'inventory:asn:create',
    'inventory:goods_receipt:create',
    'inventory:receiving:create',
    // Suite E plans the cycle count as the clerk (E1, pinned by E2) and reads
    // the plan's tasks back as the clerk (E2).
    'inventory:cycle_count:initiate',
    'inventory:cycle_count:view',
    // C6 raises the pick list as the parts clerk: neither shop_floor nor, since
    // ADR-0079, location_management holds it (_starter-roles.yaml records the
    // manager's drop). Checking it here is what stops that regressing silently.
    'inventory:pick_list:create',
  ],
  // Backend V25 (#1499/#1512) rescoped the account manager role (today's
  // customer_accounts) to customer accounts (AR) and moved accounting
  // management - accounting:events:submit included - to the controller role
  // (today's finance_books_and_close). These three are what V25 deliberately left
  // behind, so they are what proves irene.torres is still wired to the
  // rescoped role rather than a hollowed-out one.
  acct: ['accounting:payment:apply', 'accounting:credit-memo:create', 'invoice:manage'],
  // C9's submitAccountingEvent moved here with the permission. margaret.olsen
  // holds the seeded finance_books_and_close and shares the operational password.
  // The accelerated year closes each month as the controller (harness/monthEnd.ts).
  controller: ['accounting:events:submit', 'accounting:period:close'],
};

/**
 * The suite-site staff bucket each persona's own person should come from, so
 * labor and assignment views attribute to the login's own person record.
 *
 * Personas are real seeded accounts already linked to their own people. Setup
 * never relinks one: when its person is in the bucket it goes first (the
 * suites read the first entry). The buckets hold only the employees
 * PeopleBootstrap seeds, so a person outside them is then looked up in
 * pos-people: one with an active `jobRole` staffing at the suite site is
 * staff all the same (the alpha fixture staffs gina.vaughn, EMP-0026, as an
 * ATX-RIV-001 technician) and goes first too. Only a person staffed neither
 * way is reported.
 *
 * Absent on purpose: `tech` and `tech3` are technicians staffed at other shops
 * (technicians are location scoped), and `acct` and `controller` have no
 * matching bucket because PeopleBootstrap seeds no accounting employee.
 */
const PERSONA_STAFF: Partial<
  Record<
    CredentialedPersona,
    { kind: string; bucket: 'technicians' | 'serviceWriters' | 'manager' | 'partsClerk'; jobRole: string }
  >
> = {
  advisor: { kind: 'service writer', bucket: 'serviceWriters', jobRole: 'SERVICE_WRITER' },
  tech2: { kind: 'technician', bucket: 'technicians', jobRole: 'TECHNICIAN' },
  manager: { kind: 'manager', bucket: 'manager', jobRole: 'MANAGER' },
  parts: { kind: 'parts clerk', bucket: 'partsClerk', jobRole: 'PARTS_CLERK' },
};

export interface UserSummary {
  id: string;
  username: string;
  roles: string[];
  personId?: string;
}

export type LinkOutcome = 'created' | 'already-linked' | 'linked-elsewhere';

/**
 * The security operations the preflight needs, behind a port so the logic can
 * be tested without HTTP.
 */
export interface PersonaSecurityPort {
  listUsers(): Promise<UserSummary[]>;
  /**
   * The authorities the gateway will actually enforce for these credentials.
   *
   * Deliberately not `GET /v1/users/{userId}/permissions`, which this preflight
   * used first and which is blind to role-derived access: it answers with the
   * permissions attached to the user directly, so a correctly seeded account
   * whose access comes entirely from its role reads as an empty set. On alpha
   * every persona returned `[]` while its role carried a full set, and
   * `check-permission` agreed with the empty answer.
   *
   * What the gateway enforces is the `perm_bits` bitmap minted into the
   * persona's own token, so this logs in as the persona and decodes those bits
   * against the catalog version they were minted with. It verifies the
   * credentials at the same time, which asking about a user id never did.
   */
  getEnforcedAuthorities(credentials: PersonaCredentials): Promise<string[]>;
  /** Resolves a role by its key (`getRoleByKey`), never by display name. */
  getRoleIdByKey(key: string): Promise<string>;
  /** Assigns the role at the given scope; the backend requires one on every assignment. */
  assignUserRole(userId: string, roleId: string, scope: RoleAssignmentScope): Promise<void>;
  /** The id of the location with this code, or undefined when there is none yet. */
  findLocationIdByCode(code: string): Promise<string | undefined>;
  /** The user's currently effective role assignments (`listUserRoleAssignments`). */
  listRoleAssignments(userId: string): Promise<HeldAssignment[]>;
}

export interface PersonaPeoplePort {
  linkUserToPerson(username: string, personId: string): Promise<LinkOutcome>;
  /** The person a login is already linked to, or undefined when it has no link. */
  personIdForUsername(username: string): Promise<string | undefined>;
  /** Whether the person holds an active staffing assignment with this job role code at the location. */
  isStaffedAt(personId: string, locationId: string, jobRoleCode: string): Promise<boolean>;
}

export interface PersonaBootstrapResult {
  verified: string[];
  assignments: string[];
  links: string[];
  limitations: string[];
}

export class PersonaBootstrap {
  constructor(
    private readonly config: ItestConfig,
    private readonly security: PersonaSecurityPort,
    private readonly people: PersonaPeoplePort,
  ) {}

  /** True when there is anything to preflight at all. */
  get applies(): boolean {
    return this.config.mode === 'role';
  }

  private personas(): CredentialedPersona[] {
    return Object.keys(this.config.personaCredentials) as CredentialedPersona[];
  }

  /**
   * Steps 1-3: confirm every configured persona resolves to a user that
   * carries the authorities its suite steps need, granting the parts persona
   * its role (stockroom_operations) if it is the one thing missing.
   *
   * Runs before the reference bootstrap so a misconfigured run fails in
   * seconds rather than after minutes of seeding.
   */
  async verifyAndProvision(): Promise<Pick<PersonaBootstrapResult, 'verified' | 'assignments'>> {
    const verified: string[] = [];
    const assignments: string[] = [];
    const problems: string[] = [];

    const usersByName = new Map<string, UserSummary>();
    for (const user of await this.security.listUsers()) {
      usersByName.set(user.username, user);
    }

    for (const persona of this.personas()) {
      const username = this.config.credentialsFor(persona).username;
      const user = usersByName.get(username);
      if (!user) {
        problems.push(
          `${persona}: no user named "${username}" exists (set ITEST_${persona.toUpperCase()}_USERNAME to a seeded account)`,
        );
        continue;
      }

      // The parts persona is the one the spec expects to need provisioning:
      // on a database seeded before the operational seed grew a stockroom
      // user, no account holds the role. Additive assignment by id - never
      // assignUserRolesByUsername, which REPLACES the user's whole direct set.
      if (persona === 'parts' && !user.roles.map(normalizeRoleKey).includes(PERSONA_ROLE.parts)) {
        try {
          const roleId = await this.security.getRoleIdByKey(PERSONA_ROLE.parts);
          const scope = await this.partsScope();
          await this.security.assignUserRole(user.id, roleId, scope);
          assignments.push(`${username} granted ${PERSONA_ROLE.parts} at ${describeScope(scope)}`);
        } catch (error) {
          problems.push(
            `parts: "${username}" lacks ${PERSONA_ROLE.parts} and it could not be granted (${describe(error)})`,
          );
          continue;
        }
      }

      // Under ADR-0079 phase 4 a role reaches only the locations its assignment
      // names, and the token's grants claim carries exactly that. The alpha
      // seed holds the persona accounts at their own shops (diana.rowe at
      // CLT-MAIN-001, ...), while every suite works at SUITE_SITE_CODE, so
      // without this each location-checked call in a role-mode run is refused.
      // Widen, never narrow: the seed's locations stay held.
      //
      // Technicians are the exception: they are location scoped by design and
      // hold shop_floor only where they are staffed. The suite's technician is
      // tech2, one staffed at the suite site; tech stays at its own shop and is
      // the "technician from another shop" the suites expect to be refused.
      try {
        const plan = TECHNICIAN_PERSONAS.has(persona) ? undefined : planSiteScope(
          PERSONA_ROLE[persona],
          await this.security.listRoleAssignments(user.id),
          await this.suiteSiteId(),
        );
        if (plan) {
          await this.security.assignUserRole(user.id, plan.roleId, plan.scope);
          assignments.push(`${username} holds ${PERSONA_ROLE[persona]} at ${describeScope(plan.scope)}`);
        }
      } catch (error) {
        problems.push(
          `${persona}: "${username}" could not be given ${PERSONA_ROLE[persona]} at ${SUITE_SITE_CODE} (${describe(error)})`,
        );
        continue;
      }

      // Whether the grants above ran or the account was already correct, the
      // authorities below are read from a freshly minted token, so a grant that
      // did not reach the set the token is built from shows up here as missing
      // authorities rather than as a false pass.

      let authorities: string[];
      try {
        authorities = await this.security.getEnforcedAuthorities(this.config.credentialsFor(persona));
      } catch (error) {
        problems.push(
          `${persona}: could not establish what "${username}" is authorized for (${describe(error)})`,
        );
        continue;
      }

      const held = new Set(authorities);
      const missing = REQUIRED_AUTHORITIES[persona].filter((name) => !held.has(name));
      if (missing.length > 0) {
        problems.push(
          `${persona}: "${username}" is missing ${missing.join(', ')} — expected from ${PERSONA_ROLE[persona]} (holds: ${user.roles.join(', ') || 'no roles'})`,
        );
        continue;
      }

      verified.push(`${persona}=${username}`);
    }

    if (problems.length > 0) {
      throw new Error(
        `Role-mode preflight failed:\n  - ${problems.join('\n  - ')}\n` +
          'See "Task 8" in BACKEND_INTERACTION_TEST_SPEC.md for the persona/account matrix.',
      );
    }

    return { verified, assignments };
  }

  /**
   * The scope the parts persona's role is granted at.
   *
   * The alpha seed scopes every stockroom account at its staffing location
   * (`users.csv`: scopeKind LOCATIONS), never tenant-wide, so the grant follows
   * suit and names the one site the suites work at. The token's `grants` claim
   * then reaches that site and no other, which is what the suites exercise.
   *
   * TENANT only when that site does not exist yet: on a database the alpha packs
   * never loaded, the reference bootstrap creates it, and that runs after this
   * preflight (it needs the verified personas first). There is no location to
   * name then, and a role held nowhere would reach nothing, so the grant goes
   * tenant-wide - which still covers the site once it is created.
   */
  private async partsScope(): Promise<RoleAssignmentScope> {
    const siteId = await this.suiteSiteId();
    return siteId ? { kind: 'LOCATIONS', locationIds: [siteId] } : { kind: 'TENANT' };
  }

  private siteId: Promise<string | undefined> | undefined;

  /** The suite site's id, looked up once per preflight. */
  private suiteSiteId(): Promise<string | undefined> {
    this.siteId ??= this.security.findLocationIdByCode(SUITE_SITE_CODE);
    return this.siteId;
  }

  /**
   * Step 4: line each persona's own person up with the suite site's staff.
   *
   * Runs after the reference bootstrap, which is what reads the employees.
   * A persona already linked to its own person keeps that link; only a login
   * linked to no person is linked to the first employee of its bucket. Never
   * fatal: a persona that is not staff of its kind at the suite site is a fact
   * about the environment, and the affected assertions are the attribution
   * ones rather than the whole suite.
   */
  async linkPersons(employees: EmployeeRefs): Promise<Pick<PersonaBootstrapResult, 'links' | 'limitations'>> {
    const links: string[] = [];
    const limitations: string[] = [];

    for (const persona of this.personas()) {
      const username = this.config.credentialsFor(persona).username;

      let own: string | undefined;
      try {
        own = await this.people.personIdForUsername(username);
      } catch (error) {
        limitations.push(`${persona} (${username}): could not read its linked person (${describe(error)})`);
        continue;
      }

      const staff = PERSONA_STAFF[persona];
      if (!staff) {
        if (!own) {
          limitations.push(
            `${persona} (${username}) is linked to no person, so labor attributed to it has no person record`,
          );
        }
        continue;
      }

      const bucket = employees[staff.bucket];
      const candidates = (Array.isArray(bucket) ? bucket : [bucket]).filter((id) => !!id);
      if (candidates.length === 0) {
        limitations.push(`${persona} (${username}): the reference bootstrap produced no employee to link`);
        continue;
      }

      if (own) {
        const index = candidates.findIndex((id) => id.toLowerCase() === own.toLowerCase());
        if (index > 0 && Array.isArray(bucket)) {
          bucket.unshift(...bucket.splice(bucket.indexOf(candidates[index]), 1));
        } else if (index < 0) {
          const staffed = await this.staffedAtSuiteSite(own, staff.jobRole).catch((error: unknown) => {
            limitations.push(`${persona} (${username}): could not read the staffing of person ${own} (${describe(error)})`);
            return undefined;
          });
          if (staffed) {
            if (Array.isArray(bucket)) {
              bucket.unshift(own);
            } else {
              employees[staff.bucket as 'manager' | 'partsClerk'] = own;
            }
          } else if (staffed === false) {
            limitations.push(
              `${persona} (${username}) is person ${own}, not a ${staff.kind} staffed at ${SUITE_SITE_CODE}; suites attribute its steps to employee ${candidates[0]}`,
            );
          }
        }
        continue;
      }

      const personId = candidates[0];
      try {
        const outcome = await this.people.linkUserToPerson(username, personId);
        if (outcome === 'linked-elsewhere') {
          limitations.push(
            `${persona} (${username}) is already linked to a different person; labor attribution for it will not match employee ${personId}`,
          );
        } else if (outcome === 'created') {
          links.push(`${username} -> person ${personId}`);
        }
      } catch (error) {
        limitations.push(`${persona} (${username}): linking to person ${personId} failed (${describe(error)})`);
      }
    }

    return { links, limitations };
  }

  /** Whether the person is staffed in this job role at the suite site, per pos-people. */
  private async staffedAtSuiteSite(personId: string, jobRoleCode: string): Promise<boolean> {
    const siteId = await this.suiteSiteId();
    return siteId ? this.people.isStaffedAt(personId, siteId, jobRoleCode) : false;
  }
}

/**
 * The generated clients throw a ResponseError whose message is always
 * "Response returned an error code" and whose useful half - the status and the
 * URL - hangs off `.response`. A preflight problem reading "(Response returned
 * an error code)" says nothing about whether the caller lacked a permission or
 * the role simply does not exist, so pull the status through.
 */
/**
 * Pulls `perm_bits` / `perm_ver` out of an access token.
 *
 * The token carries the bitmap, not the permission names - decoding it needs
 * the catalog version it was minted against, and the decode endpoint rejects a
 * version that is no longer current. A token minted before a catalog change
 * therefore fails loudly here rather than being silently misread.
 */
function readPermissionClaims(accessToken: string): { permBits: string; permVer: number } {
  const segments = accessToken.split('.');
  if (segments.length < 2) {
    throw new Error('access token is not a JWT');
  }
  const padded = segments[1] + '='.repeat((4 - (segments[1].length % 4)) % 4);
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(padded, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`access token payload is not readable JSON (${describe(error)})`);
  }
  const permBits = claims['perm_bits'];
  const permVer = claims['perm_ver'];
  if (typeof permBits !== 'string' || permBits.length === 0) {
    throw new Error('access token carries no perm_bits claim');
  }
  if (typeof permVer !== 'number') {
    throw new Error('access token carries no perm_ver claim');
  }
  return { permBits, permVer };
}

/**
 * A role reference as the backend reads it (`RoleKeys.normalize`): trimmed, an
 * optional `ROLE_` prefix dropped in any letter case, lower-cased.
 */
export function normalizeRoleKey(reference: string): string {
  return reference.trim().replace(/^role_/i, '').toLowerCase();
}

function describeScope(scope: RoleAssignmentScope): string {
  return scope.kind === 'TENANT' ? 'TENANT' : `LOCATIONS ${scope.locationIds.join(', ')}`;
}

function describe(error: unknown): string {
  const response = (error as { response?: Response } | undefined)?.response;
  const status = typeof response?.status === 'number' ? response.status : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (status === undefined) {
    return message;
  }
  const url = typeof response?.url === 'string' && response.url.length > 0 ? ` ${response.url}` : '';
  return `HTTP ${status}${url}: ${message}`;
}

/**
 * Builds the ports from the admin login. Both go through the gateway as the
 * authenticated admin rather than the security service's header-auth bypass,
 * so the preflight exercises the same path the suites do.
 */
export function createPersonaPorts(adminAuth: SeederAuth, tenantSlug?: string): {
  security: PersonaSecurityPort;
  people: PersonaPeoplePort;
} {
  const securityClient = createSecurityClient(adminAuth.buildSdkConfig('security-service'));
  const locationClient = createLocationClient(adminAuth.buildSdkConfig('location'));
  const peopleContact = createPeopleContactClient(adminAuth.buildSdkConfig('people-contact'));
  const peopleClient = createPeopleClient(adminAuth.buildSdkConfig('people'));

  return {
    security: {
      async listUsers(): Promise<UserSummary[]> {
        const users = await securityClient.userAPIApi.listUsers();
        return users.map((user) => ({
          id: user.id,
          username: user.username,
          // The generated model types roles as a Set; normalise so callers and
          // tests deal in one shape.
          roles: Array.from(user.roles ?? []),
          personId: user.personId,
        }));
      },
      async getEnforcedAuthorities(credentials: PersonaCredentials): Promise<string[]> {
        const { accessToken } = await securityClient.authAPIApi.loginUser({
          loginRequest: { username: credentials.username, password: credentials.password, tenantSlug },
        });
        if (!accessToken) {
          throw new Error('login returned no access token');
        }
        const { permBits, permVer } = readPermissionClaims(accessToken);
        const decoded = await securityClient.permissionRegistryApi.decodePermissionBits({
          permissionDecodeRequest: { permBits, permVer },
        });
        return decoded.permissions;
      },
      async getRoleIdByKey(key: string): Promise<string> {
        const role = await securityClient.roleManagementApi.getRoleByKey({ key });
        if (!role.id) {
          throw new Error(`role "${key}" resolved without an id`);
        }
        return role.id;
      },
      async assignUserRole(userId: string, roleId: string, scope: RoleAssignmentScope): Promise<void> {
        await securityClient.userRoleManagementApi.assignUserRole({
          userId,
          roleId,
          assignmentScopeRequest:
            scope.kind === 'TENANT'
              ? { kind: AssignmentScopeRequestKindEnum.Tenant }
              : { kind: AssignmentScopeRequestKindEnum.Locations, locationIds: new Set(scope.locationIds) },
        });
      },
      async listRoleAssignments(userId: string): Promise<HeldAssignment[]> {
        // Currently effective only (includeHistory defaults to false).
        const rows = await securityClient.roleManagementApi.listUserRoleAssignments({ userId });
        return rows.map((row) => ({
          roleId: row.roleId,
          roleKey: row.roleCode,
          scope:
            row.scope.kind === 'TENANT'
              ? { kind: 'TENANT' }
              : { kind: 'LOCATIONS', locationIds: (row.scope.nodes ?? []).map((node) => node.id) },
        }));
      },
      async findLocationIdByCode(code: string): Promise<string | undefined> {
        const locations = await locationClient.locationApi.listLocations();
        return locations.find((location) => location.code === code)?.id;
      },
    },
    people: {
      async linkUserToPerson(username: string, personId: string): Promise<LinkOutcome> {
        try {
          await peopleContact.userPersonLinkingApi.linkUserToPerson({
            linkUserToPersonRequest: { username, personId },
          });
          // 200 (identical link already present) and 201 (created) are both
          // successes; the generated client does not surface which, and the
          // distinction does not change what the suites can do.
          return 'created';
        } catch (error) {
          const status = (error as { response?: Response } | undefined)?.response?.status;
          if (status === 409) {
            return 'linked-elsewhere';
          }
          throw error;
        }
      },
      async isStaffedAt(personId: string, locationId: string, jobRoleCode: string): Promise<boolean> {
        const assignments = await peopleClient.peopleStaffingAssignmentsApi.listStaffingAssignments({ personId });
        return assignments.some(
          (assignment) =>
            assignment.status === StaffingAssignmentResponseStatusEnum.Active &&
            assignment.locationId.toLowerCase() === locationId.toLowerCase() &&
            assignment.jobRole.code === jobRoleCode,
        );
      },
      async personIdForUsername(username: string): Promise<string | undefined> {
        try {
          const person = await peopleContact.userPersonLinkingApi.getPersonByUsername({ username });
          return person.id;
        } catch (error) {
          const status = (error as { response?: Response } | undefined)?.response?.status;
          if (status === 404) {
            return undefined;
          }
          throw error;
        }
      },
    },
  };
}

export type { CredentialedPersona, PersonaName };
export { PERSONA_ROLE, REQUIRED_AUTHORITIES, SUITE_SITE_CODE };
