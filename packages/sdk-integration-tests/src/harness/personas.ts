import { createAccountingClient } from '@durion-sdk/accounting';
import { createCatalogClient } from '@durion-sdk/catalog';
import { createCustomerClient } from '@durion-sdk/customer';
import { createInventoryClient } from '@durion-sdk/inventory';
import { createLocationClient } from '@durion-sdk/location';
import { createInvoiceClient } from '@durion-sdk/invoice';
import { createOrderClient } from '@durion-sdk/order';
import { createPeopleClient } from '@durion-sdk/people';
import { createSecurityClient } from '@durion-sdk/security';
import { createSupplierClient } from '@durion-sdk/supplier';
import { SeederAuth, SeederConfig } from '@durion-sdk/seeder';
import { createVehicleInventoryClient } from '@durion-sdk/vehicle-inventory';
import { createWorkorderClient } from '@durion-sdk/workorder';
import type { ItestConfig, PersonaName } from './ItestConfig';
import { createShopManagerClient, type ShopManagerClient } from './shopManagerClient';

export interface DomainClients {
  customer: ReturnType<typeof createCustomerClient>;
  workorder: ReturnType<typeof createWorkorderClient>;
  invoice: ReturnType<typeof createInvoiceClient>;
  accounting: ReturnType<typeof createAccountingClient>;
  inventory: ReturnType<typeof createInventoryClient>;
  /**
   * Purchase orders live in pos-order (/v1/orders/purchase-orders), not
   * pos-inventory: @durion-sdk/inventory still carries a PurchaseOrdersApi from
   * before the move whose paths 404 against the gateway.
   */
  order: ReturnType<typeof createOrderClient>;
  /** pos-supplier: the vendor master purchase orders are raised against. */
  supplier: ReturnType<typeof createSupplierClient>;
  /**
   * Vehicles are owned here, not by CRM: pos-customer serves them from an
   * ext_vehicle replica and its own create endpoint only files a VIN string
   * against the party.
   */
  vehicleInventory: ReturnType<typeof createVehicleInventoryClient>;
  catalog: ReturnType<typeof createCatalogClient>;
  /** Sites, storage locations and their declared defaults. */
  location: ReturnType<typeof createLocationClient>;
  /**
   * Employees, work sessions and timekeeping. Distinct from the workorder
   * service's per-service labor tracking: this is the payroll clock.
   */
  people: ReturnType<typeof createPeopleClient>;
  /** Identity questions about this persona's own token, e.g. which tenant it is bound to. */
  security: ReturnType<typeof createSecurityClient>;
  shopManager: ShopManagerClient;
  /** The identity behind these clients — for labor-attribution assertions. */
  username: string;
  auth: SeederAuth;
}

/**
 * Persona → authenticated-client registry (spec: Personas, Roles, and
 * Credentials). One SeederAuth per distinct login: in single-credential mode
 * every persona shares the admin auth, so there is exactly one login; in
 * role mode each configured persona logs in as itself and unconfigured ones
 * fall back to the shared admin auth.
 */
export class Personas {
  private readonly authsByUsername = new Map<string, SeederAuth>();
  private readonly clientsByPersona = new Map<PersonaName, DomainClients>();
  private loggedIn = false;

  constructor(private readonly config: ItestConfig) {}

  isRoleMode(): boolean {
    return this.config.mode === 'role';
  }

  /** Whether the persona logs in with its own account rather than a stand-in's. */
  hasOwnAccount(persona: Exclude<PersonaName, 'admin'>): boolean {
    return this.config.hasOwnAccount(persona);
  }

  /** Logs in every distinct identity. Call once per suite file (beforeAll). */
  async login(): Promise<void> {
    const personas: PersonaName[] = [
      'admin',
      'advisor',
      'tech',
      'tech2',
      'tech3',
      'manager',
      'parts',
      'acct',
      'controller',
    ];
    for (const persona of personas) {
      const auth = this.authFor(persona);
      void auth; // creation registers it in authsByUsername
    }
    for (const auth of this.authsByUsername.values()) {
      await auth.login();
    }
    this.loggedIn = true;
  }

  async refreshIfNeeded(): Promise<void> {
    for (const auth of this.authsByUsername.values()) {
      await auth.refreshIfNeeded();
    }
  }

  authFor(persona: PersonaName): SeederAuth {
    const credentials = this.config.credentialsFor(persona);
    let auth = this.authsByUsername.get(credentials.username);
    if (!auth) {
      auth = new SeederAuth(
        SeederConfig.fromValues({
          baseUrl: this.config.baseUrl,
          username: credentials.username,
          password: credentials.password,
          seed: this.config.seed,
          tenantSlug: this.config.tenant.slug,
          tenantId: this.config.tenant.id,
        }),
      );
      this.authsByUsername.set(credentials.username, auth);
    }
    return auth;
  }

  as(persona: PersonaName): DomainClients {
    if (!this.loggedIn) {
      throw new Error('Personas.login() must complete before requesting clients');
    }
    let clients = this.clientsByPersona.get(persona);
    if (!clients) {
      const auth = this.authFor(persona);
      clients = {
        customer: createCustomerClient(auth.buildSdkConfig('customer')),
        workorder: createWorkorderClient(auth.buildSdkConfig('workorder')),
        invoice: createInvoiceClient(auth.buildSdkConfig('invoice')),
        accounting: createAccountingClient(auth.buildSdkConfig('accounting')),
        inventory: createInventoryClient(auth.buildSdkConfig('inventory')),
        order: createOrderClient(auth.buildSdkConfig('order')),
        supplier: createSupplierClient(auth.buildSdkConfig('supplier')),
        vehicleInventory: createVehicleInventoryClient(auth.buildSdkConfig('vehicle-inventory')),
        catalog: createCatalogClient(auth.buildSdkConfig('catalog')),
        location: createLocationClient(auth.buildSdkConfig('location')),
        people: createPeopleClient(auth.buildSdkConfig('people')),
        security: createSecurityClient(auth.buildSdkConfig('security-service')),
        shopManager: createShopManagerClient({
          baseUrl: this.config.baseUrl,
          token: () => auth.supplyToken(),
        }),
        username: this.config.credentialsFor(persona).username,
        auth,
      };
      this.clientsByPersona.set(persona, clients);
    }
    return clients;
  }
}
