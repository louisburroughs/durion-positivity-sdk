import { ItestConfig } from './ItestConfig';
import {
  normalizeRoleKey,
  PersonaBootstrap,
  planSiteScope,
  PERSONA_ROLE,
  REQUIRED_AUTHORITIES,
  SUITE_SITE_CODE,
  type HeldAssignment,
  type LinkOutcome,
  type RoleAssignmentScope,
  type PersonaPeoplePort,
  type PersonaSecurityPort,
  type UserSummary,
} from './PersonaBootstrap';

const BASE_ENV = {
  ITEST_USERNAME: 'admin.alpha',
  ITEST_PASSWORD: 'admin-pw',
  ALPHA_TENANT_SLUG: 'alpha',
  ALPHA_TENANT_ID: '01900000-0000-7000-8000-000000000001',
};

const ROLE_ENV = {
  ...BASE_ENV,
  ITEST_PARTS_USERNAME: 'gloria.mendez',
  ITEST_PARTS_PASSWORD: 'parts-pw',
};

/** Every authority the parts persona is checked for, so a user "passes". */
const PARTS_AUTHORITIES = [...REQUIRED_AUTHORITIES.parts];

interface SecurityCalls {
  getRoleIdByKey: string[];
  assignUserRole: Array<{ userId: string; roleId: string; scope: RoleAssignmentScope }>;
  findLocationIdByCode: string[];
  listRoleAssignments: string[];
  /** Usernames the preflight logged in as to read enforced authorities. */
  getEnforcedAuthorities: string[];
}

function fakeSecurity(
  users: UserSummary[],
  options: {
    permissions?: Record<string, string[]>;
    roleIds?: Record<string, string>;
    failRoleLookup?: boolean;
    failPermissions?: boolean;
    /** Location ids by code; a code absent here has no location yet. */
    locationIds?: Record<string, string>;
    /** Currently effective assignments by user id; none when absent. */
    held?: Record<string, HeldAssignment[]>;
  } = {},
): PersonaSecurityPort & { calls: SecurityCalls } {
  const calls: SecurityCalls = {
    getRoleIdByKey: [],
    assignUserRole: [],
    findLocationIdByCode: [],
    listRoleAssignments: [],
    getEnforcedAuthorities: [],
  };
  return {
    calls,
    listUsers: () => Promise.resolve(users),
    getEnforcedAuthorities: (credentials) => {
      calls.getEnforcedAuthorities.push(credentials.username);
      if (options.failPermissions) {
        return Promise.reject(new Error('403 Forbidden'));
      }
      // Keyed by username: the preflight now asks with credentials, because
      // what the gateway enforces lives in the persona's own token.
      return Promise.resolve(options.permissions?.[credentials.username] ?? []);
    },
    getRoleIdByKey: (key) => {
      calls.getRoleIdByKey.push(key);
      if (options.failRoleLookup) {
        return Promise.reject(new Error('404 role not found'));
      }
      return Promise.resolve(options.roleIds?.[key] ?? `role-${key}`);
    },
    assignUserRole: (userId, roleId, scope) => {
      calls.assignUserRole.push({ userId, roleId, scope });
      return Promise.resolve();
    },
    findLocationIdByCode: (code) => {
      calls.findLocationIdByCode.push(code);
      return Promise.resolve(options.locationIds?.[code]);
    },
    listRoleAssignments: (userId) => {
      calls.listRoleAssignments.push(userId);
      return Promise.resolve(options.held?.[userId] ?? []);
    },
  };
}

function fakePeople(
  outcomes: Record<string, LinkOutcome | Error> = {},
  ownPersons: Record<string, string> = {},
  /** Active staffing by person id, as `locationId:JOB_ROLE`; an Error fails the read. */
  staffing: Record<string, string[] | Error> = {},
): PersonaPeoplePort & { calls: Array<{ username: string; personId: string }> } {
  const calls: Array<{ username: string; personId: string }> = [];
  return {
    calls,
    linkUserToPerson: (username, personId) => {
      calls.push({ username, personId });
      const outcome = outcomes[username] ?? 'created';
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    },
    personIdForUsername: (username) => Promise.resolve(ownPersons[username]),
    isStaffedAt: (personId, locationId, jobRoleCode) => {
      const held = staffing[personId] ?? [];
      return held instanceof Error ? Promise.reject(held) : Promise.resolve(held.includes(`${locationId}:${jobRoleCode}`));
    },
  };
}

const EMPLOYEES = {
  technicians: ['person-tech-1', 'person-tech-2'],
  serviceWriters: ['person-writer-1'],
  manager: 'person-manager',
  partsClerk: 'person-parts',
};

describe('PersonaBootstrap: applies only in role mode', () => {
  it('does not apply when no persona credentials are configured', () => {
    const config = ItestConfig.fromEnv(BASE_ENV);
    const bootstrap = new PersonaBootstrap(config, fakeSecurity([]), fakePeople());
    expect(bootstrap.applies).toBe(false);
  });

  it('applies as soon as one persona is configured', () => {
    const config = ItestConfig.fromEnv(ROLE_ENV);
    const bootstrap = new PersonaBootstrap(config, fakeSecurity([]), fakePeople());
    expect(bootstrap.applies).toBe(true);
  });
});

describe('PersonaBootstrap.verifyAndProvision', () => {
  it('verifies a persona that already holds its role and authorities', async () => {
    const security = fakeSecurity(
      [{ id: 'u-1', username: 'gloria.mendez', roles: ['stockroom_operations'] }],
      { permissions: { 'gloria.mendez': PARTS_AUTHORITIES } },
    );
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), security, fakePeople());

    const result = await bootstrap.verifyAndProvision();

    expect(result.verified).toEqual(['parts=gloria.mendez']);
    // Already holds the role: nothing is granted, and the role lookup is not
    // even attempted.
    expect(result.assignments).toEqual([]);
    expect(security.calls.assignUserRole).toEqual([]);
    expect(security.calls.getRoleIdByKey).toEqual([]);
  });

  it('reads a held role as the backend does: ROLE_ prefix and letter case ignored', async () => {
    const security = fakeSecurity(
      [{ id: 'u-1', username: 'gloria.mendez', roles: ['ROLE_STOCKROOM_OPERATIONS'] }],
      { permissions: { 'gloria.mendez': PARTS_AUTHORITIES } },
    );
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), security, fakePeople());

    await bootstrap.verifyAndProvision();

    expect(security.calls.assignUserRole).toEqual([]);
  });

  it('grants stockroom_operations at the suite site when the parts account lacks it', async () => {
    const security = fakeSecurity([{ id: 'u-1', username: 'gloria.mendez', roles: [] }], {
      permissions: { 'gloria.mendez': PARTS_AUTHORITIES },
      roleIds: { stockroom_operations: 'role-uuid-77' },
      locationIds: { [SUITE_SITE_CODE]: 'site-uuid-1' },
    });
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), security, fakePeople());

    const result = await bootstrap.verifyAndProvision();

    // Resolved by key, never by display name or a hardcoded UUID.
    expect(security.calls.getRoleIdByKey).toEqual(['stockroom_operations']);
    expect(security.calls.findLocationIdByCode).toEqual(['ATX-RIV-001']);
    // Assigned additively by id, at the one site the suites work at - the
    // seed scopes stockroom accounts at their location, never tenant-wide.
    expect(security.calls.assignUserRole).toEqual([
      { userId: 'u-1', roleId: 'role-uuid-77', scope: { kind: 'LOCATIONS', locationIds: ['site-uuid-1'] } },
    ]);
    expect(result.assignments).toEqual(['gloria.mendez granted stockroom_operations at LOCATIONS site-uuid-1']);
    expect(result.verified).toEqual(['parts=gloria.mendez']);
  });

  it('grants tenant-wide when the suite site does not exist yet', async () => {
    // A database the alpha packs never loaded: the reference bootstrap creates
    // the site, after this preflight, so there is no location to name.
    const security = fakeSecurity([{ id: 'u-1', username: 'gloria.mendez', roles: [] }], {
      permissions: { 'gloria.mendez': PARTS_AUTHORITIES },
      roleIds: { stockroom_operations: 'role-uuid-77' },
    });
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), security, fakePeople());

    const result = await bootstrap.verifyAndProvision();

    expect(security.calls.assignUserRole).toEqual([
      { userId: 'u-1', roleId: 'role-uuid-77', scope: { kind: 'TENANT' } },
    ]);
    expect(result.assignments).toEqual(['gloria.mendez granted stockroom_operations at TENANT']);
  });

  it('fails with the username when no such user exists', async () => {
    const security = fakeSecurity([{ id: 'u-9', username: 'someone.else', roles: [] }]);
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), security, fakePeople());

    await expect(bootstrap.verifyAndProvision()).rejects.toThrow(
      /parts: no user named "gloria.mendez" exists/,
    );
  });

  it('names every missing authority rather than the first', async () => {
    const security = fakeSecurity(
      [{ id: 'u-1', username: 'gloria.mendez', roles: ['stockroom_operations'] }],
      { permissions: { 'gloria.mendez': ['order:purchase_order:create'] } },
    );
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), security, fakePeople());

    const error = await bootstrap.verifyAndProvision().catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('inventory:asn:create');
    expect((error as Error).message).toContain('inventory:goods_receipt:create');
    expect((error as Error).message).toContain('inventory:receiving:create');
    // And says what it does hold, so the fix is obvious.
    expect((error as Error).message).toContain('holds: stockroom_operations');
  });

  it('collects problems across personas into one error', async () => {
    const env = {
      ...ROLE_ENV,
      ITEST_TECH_USERNAME: 'kyle.brennan',
      ITEST_TECH_PASSWORD: 'tech-pw',
    };
    const security = fakeSecurity(
      [{ id: 'u-2', username: 'kyle.brennan', roles: ['shop_floor'] }],
      { permissions: { 'kyle.brennan': [] } },
    );
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(env), security, fakePeople());

    const error = await bootstrap.verifyAndProvision().catch((e: Error) => e);

    const message = (error as Error).message;
    expect(message).toContain('no user named "gloria.mendez"');
    expect(message).toContain('workorder:workorder:start');
    expect(message).toContain('BACKEND_INTERACTION_TEST_SPEC.md');
  });

  it('reports a failed grant as a preflight problem, not a crash', async () => {
    const security = fakeSecurity([{ id: 'u-1', username: 'gloria.mendez', roles: [] }], {
      failRoleLookup: true,
    });
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), security, fakePeople());

    await expect(bootstrap.verifyAndProvision()).rejects.toThrow(
      /lacks stockroom_operations and it could not be granted \(404 role not found\)/,
    );
    // The permission read is skipped once the grant failed - no cascade.
    expect(security.calls.getEnforcedAuthorities).toEqual([]);
  });

  it('surfaces the HTTP status a generated ResponseError hides', async () => {
    // The generated clients always say "Response returned an error code"; the
    // status lives on .response, and without it the operator cannot tell a
    // missing permission from a missing role.
    const responseError = Object.assign(new Error('Response returned an error code'), {
      response: { status: 403, url: 'http://gw/security-service/v1/users/u-1/permissions' },
    });
    const security: PersonaSecurityPort = {
      listUsers: () =>
        Promise.resolve([{ id: 'u-1', username: 'gloria.mendez', roles: ['stockroom_operations'] }]),
      getEnforcedAuthorities: () => Promise.reject(responseError),
      getRoleIdByKey: () => Promise.resolve('role-1'),
      assignUserRole: () => Promise.resolve(),
      findLocationIdByCode: () => Promise.resolve(undefined),
      listRoleAssignments: () => Promise.resolve([]),
    };
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), security, fakePeople());

    const error = await bootstrap.verifyAndProvision().catch((e: Error) => e);

    expect((error as Error).message).toContain('HTTP 403');
    expect((error as Error).message).toContain('/v1/users/u-1/permissions');
  });

  it('reports an unreadable permission set against the persona', async () => {
    const security = fakeSecurity(
      [{ id: 'u-1', username: 'gloria.mendez', roles: ['stockroom_operations'] }],
      { failPermissions: true },
    );
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), security, fakePeople());

    await expect(bootstrap.verifyAndProvision()).rejects.toThrow(
      /parts: could not establish what "gloria.mendez" is authorized for \(403 Forbidden\)/,
    );
  });
});

describe('PersonaBootstrap.linkPersons', () => {
  it('links a persona to its matching seeded employee', async () => {
    const people = fakePeople();
    const bootstrap = new PersonaBootstrap(
      ItestConfig.fromEnv(ROLE_ENV),
      fakeSecurity([]),
      people,
    );

    const result = await bootstrap.linkPersons(EMPLOYEES);

    expect(people.calls).toEqual([{ username: 'gloria.mendez', personId: 'person-parts' }]);
    expect(result.links).toEqual(['gloria.mendez -> person person-parts']);
    expect(result.limitations).toEqual([]);
  });

  it('maps each persona to the right employee bucket', async () => {
    const env = {
      ...ROLE_ENV,
      ITEST_TECH_USERNAME: 'kyle.brennan',
      ITEST_TECH_PASSWORD: 'tech-pw',
      ITEST_ADVISOR_USERNAME: 'rachel.kim',
      ITEST_ADVISOR_PASSWORD: 'advisor-pw',
      ITEST_MANAGER_USERNAME: 'diana.rowe',
      ITEST_MANAGER_PASSWORD: 'manager-pw',
    };
    const people = fakePeople();
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(env), fakeSecurity([]), people);

    await bootstrap.linkPersons(EMPLOYEES);

    expect(people.calls).toEqual(
      expect.arrayContaining([
        { username: 'rachel.kim', personId: 'person-writer-1' },
        { username: 'diana.rowe', personId: 'person-manager' },
        { username: 'gloria.mendez', personId: 'person-parts' },
      ]),
    );
    // tech is staffed at another shop: it is never linked to a suite-site technician.
    expect(people.calls.map((c) => c.username)).not.toContain('kyle.brennan');
  });

  it('keeps a persona already linked to its own person and puts that person first', async () => {
    const env = { ...ROLE_ENV, ITEST_ADVISOR_USERNAME: 'rachel.kim', ITEST_ADVISOR_PASSWORD: 'advisor-pw' };
    const employees = { ...EMPLOYEES, serviceWriters: ['person-writer-1', 'person-writer-2'] };
    const people = fakePeople({}, { 'rachel.kim': 'PERSON-WRITER-2', 'gloria.mendez': 'person-parts' });
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(env), fakeSecurity([]), people);

    const result = await bootstrap.linkPersons(employees);

    expect(people.calls).toEqual([]);
    expect(employees.serviceWriters).toEqual(['person-writer-2', 'person-writer-1']);
    expect(result.limitations).toEqual([]);
  });

  it('never relinks a persona whose own person is not suite-site staff, and says so', async () => {
    const env = { ...ROLE_ENV, ITEST_MANAGER_USERNAME: 'diana.rowe', ITEST_MANAGER_PASSWORD: 'manager-pw' };
    const people = fakePeople({}, { 'diana.rowe': 'person-hq', 'gloria.mendez': 'person-parts' });
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(env), fakeSecurity([]), people);

    const result = await bootstrap.linkPersons(EMPLOYEES);

    expect(people.calls).toEqual([]);
    expect(result.limitations).toEqual([
      'manager (diana.rowe) is person person-hq, not a manager staffed at ATX-RIV-001; suites attribute its steps to employee person-manager',
    ]);
  });

  it('reports nothing for an off-site technician linked to its own person', async () => {
    const env = { ...BASE_ENV, ITEST_TECH_USERNAME: 'kyle.brennan', ITEST_TECH_PASSWORD: 'tech-pw' };
    const people = fakePeople({}, { 'kyle.brennan': 'person-hq-tech' });
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(env), fakeSecurity([]), people);

    const result = await bootstrap.linkPersons(EMPLOYEES);

    expect(people.calls).toEqual([]);
    expect(result.limitations).toEqual([]);
  });

  it('records a persona with no seeded employee as a limitation', async () => {
    const env = { ...BASE_ENV, ITEST_ACCT_USERNAME: 'irene.torres', ITEST_ACCT_PASSWORD: 'acct-pw' };
    const people = fakePeople();
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(env), fakeSecurity([]), people);

    const result = await bootstrap.linkPersons(EMPLOYEES);

    expect(people.calls).toEqual([]);
    expect(result.limitations).toEqual([
      'acct (irene.torres) is linked to no person, so labor attributed to it has no person record',
    ]);
  });

  it('treats a username already linked elsewhere as a limitation, not a failure', async () => {
    const people = fakePeople({ 'gloria.mendez': 'linked-elsewhere' });
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), fakeSecurity([]), people);

    const result = await bootstrap.linkPersons(EMPLOYEES);

    expect(result.links).toEqual([]);
    expect(result.limitations[0]).toContain('already linked to a different person');
  });

  it('survives a linking error and reports it', async () => {
    const people = fakePeople({ 'gloria.mendez': new Error('500 Internal Server Error') });
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), fakeSecurity([]), people);

    const result = await bootstrap.linkPersons(EMPLOYEES);

    expect(result.limitations[0]).toContain('500 Internal Server Error');
  });

  describe('the site technician (tech2)', () => {
    const TECH2_ENV = { ...BASE_ENV, ITEST_TECH2_USERNAME: 'james.rivera', ITEST_TECH2_PASSWORD: 'tech2-pw' };

    it('makes its own person the first technician without relinking the login', async () => {
      const employees = { ...EMPLOYEES, technicians: ['person-tech-1', 'person-tech-2'] };
      const people = fakePeople({}, { 'james.rivera': 'PERSON-TECH-2' });
      const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(TECH2_ENV), fakeSecurity([]), people);

      const result = await bootstrap.linkPersons(employees);

      expect(employees.technicians).toEqual(['person-tech-2', 'person-tech-1']);
      expect(people.calls).toEqual([]);
      expect(result.limitations).toEqual([]);
    });

    it('reports a login whose person is not a suite-site technician and leaves the order alone', async () => {
      const employees = { ...EMPLOYEES, technicians: ['person-tech-1', 'person-tech-2'] };
      const people = fakePeople({}, { 'james.rivera': 'person-elsewhere' });
      const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(TECH2_ENV), fakeSecurity([]), people);

      const result = await bootstrap.linkPersons(employees);

      expect(employees.technicians).toEqual(['person-tech-1', 'person-tech-2']);
      expect(result.limitations[0]).toContain('not a technician staffed at ATX-RIV-001');
    });

    describe('a person staffed at the suite site outside the seeded employees', () => {
      const TECH2_GINA = { ...BASE_ENV, ITEST_TECH2_USERNAME: 'gina.vaughn', ITEST_TECH2_PASSWORD: 'tech2-pw' };
      const site = fakeSecurity([], { locationIds: { [SUITE_SITE_CODE]: 'site-uuid-1' } });

      it('makes a technician staffed there the first technician, without relinking', async () => {
        const employees = { ...EMPLOYEES, technicians: ['person-tech-1', 'person-tech-2'] };
        const people = fakePeople({}, { 'gina.vaughn': 'person-gina' }, { 'person-gina': ['site-uuid-1:TECHNICIAN'] });
        const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(TECH2_GINA), site, people);

        const result = await bootstrap.linkPersons(employees);

        expect(employees.technicians).toEqual(['person-gina', 'person-tech-1', 'person-tech-2']);
        expect(people.calls).toEqual([]);
        expect(result.limitations).toEqual([]);
      });

      it('makes a manager staffed there the manager', async () => {
        const employees = { ...EMPLOYEES };
        const people = fakePeople({}, { 'diana.rowe': 'person-diana' }, { 'person-diana': ['site-uuid-1:MANAGER'] });
        const env = { ...ROLE_ENV, ITEST_MANAGER_USERNAME: 'diana.rowe', ITEST_MANAGER_PASSWORD: 'manager-pw' };
        const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(env), site, people);

        const result = await bootstrap.linkPersons(employees);

        expect(employees.manager).toBe('person-diana');
        expect(result.limitations.join('\n')).not.toContain('manager (diana.rowe)');
      });

      it('still reports a technician staffed at another site, or in another job there', async () => {
        const employees = { ...EMPLOYEES, technicians: ['person-tech-1'] };
        const people = fakePeople(
          {},
          { 'gina.vaughn': 'person-gina' },
          { 'person-gina': ['site-uuid-2:TECHNICIAN', 'site-uuid-1:SERVICE_WRITER'] },
        );
        const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(TECH2_GINA), site, people);

        const result = await bootstrap.linkPersons(employees);

        expect(employees.technicians).toEqual(['person-tech-1']);
        expect(result.limitations[0]).toContain('tech2 (gina.vaughn) is person person-gina, not a technician staffed at ATX-RIV-001');
      });

      it('reports a staffing read that fails and leaves the order alone', async () => {
        const employees = { ...EMPLOYEES, technicians: ['person-tech-1'] };
        const people = fakePeople({}, { 'gina.vaughn': 'person-gina' }, { 'person-gina': new Error('503 Service Unavailable') });
        const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(TECH2_GINA), site, people);

        const result = await bootstrap.linkPersons(employees);

        expect(employees.technicians).toEqual(['person-tech-1']);
        expect(result.limitations[0]).toContain('could not read the staffing of person person-gina');
      });

      it('treats a suite site that does not exist yet as staffing nobody', async () => {
        const employees = { ...EMPLOYEES, technicians: ['person-tech-1'] };
        const people = fakePeople({}, { 'gina.vaughn': 'person-gina' }, { 'person-gina': ['site-uuid-1:TECHNICIAN'] });
        const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(TECH2_GINA), fakeSecurity([]), people);

        const result = await bootstrap.linkPersons(employees);

        expect(employees.technicians).toEqual(['person-tech-1']);
        expect(result.limitations[0]).toContain('not a technician staffed at ATX-RIV-001');
      });
    });

    it('stands in with the general technician when it has no account of its own', () => {
      const config = ItestConfig.fromEnv({ ...BASE_ENV, ITEST_TECH_USERNAME: 'kyle.brennan', ITEST_TECH_PASSWORD: 'tech-pw' });

      expect(config.credentialsFor('tech2').username).toBe('kyle.brennan');
      expect(config.hasOwnAccount('tech2')).toBe(false);
    });
  });

  it('reports an empty employee bucket rather than linking to undefined', async () => {
    const people = fakePeople();
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(ROLE_ENV), fakeSecurity([]), people);

    const result = await bootstrap.linkPersons({ ...EMPLOYEES, partsClerk: '' });

    expect(people.calls).toEqual([]);
    expect(result.limitations[0]).toContain('produced no employee to link');
  });
});

describe('PERSONA_ROLE', () => {
  it('names every persona by a role key, never a display name or an authority', () => {
    for (const key of Object.values(PERSONA_ROLE)) {
      expect(key).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(normalizeRoleKey(`ROLE_${key.toUpperCase()}`)).toBe(key);
    }
  });
});

const located = (roleKey: string, ...locationIds: string[]): HeldAssignment => ({
  roleId: `role-${roleKey}`,
  roleKey,
  scope: { kind: 'LOCATIONS', locationIds },
});

describe('planSiteScope', () => {
  it('adds the suite site to the locations the seed holds the key at, keeping them', () => {
    expect(planSiteScope('location_management', [located('location_management', 'clt-main')], 'site-1')).toEqual({
      roleId: 'role-location_management',
      scope: { kind: 'LOCATIONS', locationIds: ['clt-main', 'site-1'] },
    });
  });

  it('unions the nodes of every assignment of the key, since the new assignment replaces them', () => {
    const plan = planSiteScope(
      'shop_floor',
      [located('shop_floor', 'a', 'b'), located('shop_floor', 'b', 'c'), located('service_desk', 'z')],
      'site-1',
    );
    expect(plan?.scope).toEqual({ kind: 'LOCATIONS', locationIds: ['a', 'b', 'c', 'site-1'] });
  });

  it('reads the key the way the backend does', () => {
    expect(planSiteScope('shop_floor', [located('ROLE_SHOP_FLOOR', 'a')], 'site-1')).toBeDefined();
  });

  it('leaves a tenant-wide holder alone', () => {
    const tenantWide: HeldAssignment = { roleId: 'r', roleKey: 'finance_books_and_close', scope: { kind: 'TENANT' } };
    expect(planSiteScope('finance_books_and_close', [tenantWide], 'site-1')).toBeUndefined();
    expect(planSiteScope('finance_books_and_close', [tenantWide], undefined)).toBeUndefined();
  });

  it('leaves an account already held at the site alone, so a re-run writes nothing', () => {
    expect(planSiteScope('service_desk', [located('service_desk', 'a', 'site-1')], 'site-1')).toBeUndefined();
  });

  it('assigns nothing when the account does not hold the key at all - the authority check reports that', () => {
    expect(planSiteScope('service_desk', [located('shop_floor', 'a')], 'site-1')).toBeUndefined();
  });

  it('goes tenant-wide only when the site does not exist yet', () => {
    expect(planSiteScope('shop_floor', [located('shop_floor', 'a')], undefined)).toEqual({
      roleId: 'role-shop_floor',
      scope: { kind: 'TENANT' },
    });
  });

  it('refuses to exceed the backend bound of 32 locations rather than drop one', () => {
    const many = Array.from({ length: 32 }, (_, i) => `loc-${i}`);
    expect(() => planSiteScope('shop_floor', [located('shop_floor', ...many)], 'site-1')).toThrow(/33 locations/);
  });
});

describe('PersonaBootstrap.verifyAndProvision: the suite site', () => {
  const env = {
    ...BASE_ENV,
    ITEST_MANAGER_USERNAME: 'diana.rowe',
    ITEST_MANAGER_PASSWORD: 'manager-pw',
    ITEST_CONTROLLER_USERNAME: 'margaret.olsen',
    ITEST_CONTROLLER_PASSWORD: 'controller-pw',
  };
  const users = [
    { id: 'u-m', username: 'diana.rowe', roles: ['location_management'] },
    { id: 'u-c', username: 'margaret.olsen', roles: ['finance_books_and_close'] },
  ];
  const permissions = {
    'diana.rowe': [...REQUIRED_AUTHORITIES.manager],
    'margaret.olsen': [...REQUIRED_AUTHORITIES.controller],
  };

  it('widens a located persona to the suite site and leaves a tenant-wide one alone', async () => {
    const security = fakeSecurity(users, {
      permissions,
      locationIds: { [SUITE_SITE_CODE]: 'site-1' },
      held: {
        'u-m': [located('location_management', 'clt-main')],
        'u-c': [{ roleId: 'role-fin', roleKey: 'finance_books_and_close', scope: { kind: 'TENANT' } }],
      },
    });
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(env), security, fakePeople());

    const result = await bootstrap.verifyAndProvision();

    expect(security.calls.assignUserRole).toEqual([
      {
        userId: 'u-m',
        roleId: 'role-location_management',
        scope: { kind: 'LOCATIONS', locationIds: ['clt-main', 'site-1'] },
      },
    ]);
    expect(result.assignments).toEqual(['diana.rowe holds location_management at LOCATIONS clt-main, site-1']);
    // One lookup of the site for the whole preflight.
    expect(security.calls.findLocationIdByCode).toEqual([SUITE_SITE_CODE]);
    // The authorities are read after the widening, from a fresh token.
    expect(result.verified).toEqual(['manager=diana.rowe', 'controller=margaret.olsen']);
  });

  it('never widens a technician: technicians are location scoped to their own shop', async () => {
    const techEnv = { ...BASE_ENV, ITEST_TECH_USERNAME: 'kyle.brennan', ITEST_TECH_PASSWORD: 'tech-pw' };
    const security = fakeSecurity([{ id: 'u-t', username: 'kyle.brennan', roles: ['shop_floor'] }], {
      permissions: { 'kyle.brennan': [...REQUIRED_AUTHORITIES.tech] },
      locationIds: { [SUITE_SITE_CODE]: 'site-1' },
      held: { 'u-t': [located('shop_floor', 'corp-hq')] },
    });
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(techEnv), security, fakePeople());

    const result = await bootstrap.verifyAndProvision();

    expect(security.calls.assignUserRole).toEqual([]);
    expect(result.verified).toEqual(['tech=kyle.brennan']);
  });

  it('reports a widening the backend refuses against the persona', async () => {
    const security = fakeSecurity(users, {
      permissions,
      locationIds: { [SUITE_SITE_CODE]: 'site-1' },
      held: { 'u-m': [located('location_management', 'clt-main')] },
    });
    security.assignUserRole = () => Promise.reject(new Error('403 ASSIGNMENT_OUTSIDE_ADMIN_REACH'));
    const bootstrap = new PersonaBootstrap(ItestConfig.fromEnv(env), security, fakePeople());

    await expect(bootstrap.verifyAndProvision()).rejects.toThrow(
      /manager: "diana.rowe" could not be given location_management at ATX-RIV-001 \(403 ASSIGNMENT_OUTSIDE_ADMIN_REACH\)/,
    );
  });
});
