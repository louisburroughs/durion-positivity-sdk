import { DEFAULT_PEER_SHOP_TECHNICIAN, ItestConfig, derivedAccountPassword } from './ItestConfig';

const baseEnv = {
  ITEST_USERNAME: 'admin-user',
  ITEST_PASSWORD: 'admin-pass',
  ALPHA_TENANT_SLUG: 'alpha',
  ALPHA_TENANT_ID: '01900000-0000-7000-8000-000000000001',
};

describe('ItestConfig', () => {
  it('applies defaults with only the required credentials set', () => {
    const config = ItestConfig.fromEnv({ ...baseEnv });

    expect(config.baseUrl).toBe('http://localhost:8080');
    expect(config.admin).toEqual({ username: 'admin-user', password: 'admin-pass' });
    expect(config.seed).toBeUndefined();
    expect(config.waitTimeoutMs).toBe(30000);
    expect(config.waitIntervalMs).toBe(500);
    expect(config.mode).toBe('single-credential');
  });

  it('honors explicit overrides', () => {
    const config = ItestConfig.fromEnv({
      ...baseEnv,
      ITEST_BASE_URL: 'http://localhost:18080',
      ITEST_SEED: '1422',
      ITEST_WAIT_TIMEOUT_MS: '60000',
      ITEST_WAIT_INTERVAL_MS: '250',
    });

    expect(config.baseUrl).toBe('http://localhost:18080');
    expect(config.seed).toBe(1422);
    expect(config.waitTimeoutMs).toBe(60000);
    expect(config.waitIntervalMs).toBe(250);
  });

  it('names every missing required variable in one error', () => {
    expect(() => ItestConfig.fromEnv({})).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(/ITEST_USERNAME[\s\S]*ITEST_PASSWORD|ITEST_PASSWORD[\s\S]*ITEST_USERNAME/),
      }),
    );
  });

  it('rejects a non-integer timeout, naming the variable', () => {
    expect(() => ItestConfig.fromEnv({ ...baseEnv, ITEST_WAIT_TIMEOUT_MS: 'soon' })).toThrow(
      /ITEST_WAIT_TIMEOUT_MS/,
    );
    expect(() => ItestConfig.fromEnv({ ...baseEnv, ITEST_WAIT_INTERVAL_MS: '0' })).toThrow(
      /ITEST_WAIT_INTERVAL_MS/,
    );
    expect(() => ItestConfig.fromEnv({ ...baseEnv, ITEST_SEED: 'abc' })).toThrow(/ITEST_SEED/);
  });

  it('rejects a persona username without its password, and vice versa', () => {
    expect(() => ItestConfig.fromEnv({ ...baseEnv, ITEST_TECH_USERNAME: 'tech' })).toThrow(
      /ITEST_TECH_PASSWORD/,
    );
    expect(() => ItestConfig.fromEnv({ ...baseEnv, ITEST_ADVISOR_PASSWORD: 'p' })).toThrow(
      /ITEST_ADVISOR_USERNAME/,
    );
  });

  it('resolves role mode when at least one persona pair is fully set', () => {
    const config = ItestConfig.fromEnv({
      ...baseEnv,
      ITEST_TECH_USERNAME: 'tech-user',
      ITEST_TECH_PASSWORD: 'tech-pass',
    });

    expect(config.mode).toBe('role');
    expect(config.credentialsFor('tech')).toEqual({ username: 'tech-user', password: 'tech-pass' });
  });

  it('falls back to admin credentials for unconfigured personas', () => {
    const config = ItestConfig.fromEnv({
      ...baseEnv,
      ITEST_ADVISOR_USERNAME: 'advisor-user',
      ITEST_ADVISOR_PASSWORD: 'advisor-pass',
    });

    expect(config.credentialsFor('advisor')).toEqual({
      username: 'advisor-user',
      password: 'advisor-pass',
    });
    expect(config.credentialsFor('parts')).toEqual({
      username: 'admin-user',
      password: 'admin-pass',
    });
    expect(config.credentialsFor('admin')).toEqual({
      username: 'admin-user',
      password: 'admin-pass',
    });
  });

  it('recognizes every persona pair', () => {
    const config = ItestConfig.fromEnv({
      ...baseEnv,
      ITEST_ADVISOR_USERNAME: 'a',
      ITEST_ADVISOR_PASSWORD: 'a',
      ITEST_TECH_USERNAME: 't',
      ITEST_TECH_PASSWORD: 't',
      ITEST_MANAGER_USERNAME: 'm',
      ITEST_MANAGER_PASSWORD: 'm',
      ITEST_PARTS_USERNAME: 'p',
      ITEST_PARTS_PASSWORD: 'p',
      ITEST_ACCT_USERNAME: 'ac',
      ITEST_ACCT_PASSWORD: 'ac',
    });

    expect(config.mode).toBe('role');
    for (const persona of ['advisor', 'tech', 'manager', 'parts', 'acct'] as const) {
      expect(config.credentialsFor(persona).username).not.toBe('admin-user');
    }
  });

  describe('tenants', () => {
    const platform = {
      PLATFORM_TENANT_SLUG: 'platform',
      PLATFORM_TENANT_ID: '01900000-0000-7000-8000-000000000000',
    };

    it('reads the suite tenant, and leaves the platform tenant and login unset by default', () => {
      const config = ItestConfig.fromEnv({ ...baseEnv });

      expect(config.tenant).toEqual({ slug: 'alpha', id: '01900000-0000-7000-8000-000000000001' });
      expect(config.platformTenant).toBeUndefined();
      expect(config.platformCredentials).toBeUndefined();
    });

    it('requires the suite tenant, naming both variables', () => {
      expect(() => ItestConfig.fromEnv({ ITEST_USERNAME: 'u', ITEST_PASSWORD: 'p' })).toThrow(
        /ALPHA_TENANT_SLUG and ALPHA_TENANT_ID are required/,
      );
    });

    it('rejects a half-set pair and a non-UUID id', () => {
      expect(() => ItestConfig.fromEnv({ ...baseEnv, ALPHA_TENANT_ID: undefined })).toThrow(
        /ALPHA_TENANT_ID is required when ALPHA_TENANT_SLUG is set/,
      );
      expect(() => ItestConfig.fromEnv({ ...baseEnv, ALPHA_TENANT_ID: 'alpha' })).toThrow(
        /ALPHA_TENANT_ID must be a UUID/,
      );
      expect(() => ItestConfig.fromEnv({ ...baseEnv, PLATFORM_TENANT_SLUG: 'platform' })).toThrow(
        /PLATFORM_TENANT_ID is required when PLATFORM_TENANT_SLUG is set/,
      );
    });

    it('refuses a platform tenant that is the suite tenant', () => {
      expect(() =>
        ItestConfig.fromEnv({ ...baseEnv, ...platform, PLATFORM_TENANT_ID: '01900000-0000-7000-8000-000000000001' }),
      ).toThrow(/must name different tenants/);
    });

    it('accepts a platform login only with its pair and the platform tenant', () => {
      expect(() => ItestConfig.fromEnv({ ...baseEnv, ...platform, ITEST_PLATFORM_USERNAME: 'admin.platform' })).toThrow(
        /ITEST_PLATFORM_USERNAME and ITEST_PLATFORM_PASSWORD must be set together/,
      );
      expect(() =>
        ItestConfig.fromEnv({ ...baseEnv, ITEST_PLATFORM_USERNAME: 'admin.platform', ITEST_PLATFORM_PASSWORD: 'pw' }),
      ).toThrow(/PLATFORM_TENANT_SLUG and PLATFORM_TENANT_ID are required when a platform login is set/);

      const config = ItestConfig.fromEnv({
        ...baseEnv,
        ...platform,
        ITEST_PLATFORM_USERNAME: 'admin.platform',
        ITEST_PLATFORM_PASSWORD: 'pw',
      });
      expect(config.platformTenant).toEqual({ slug: 'platform', id: '01900000-0000-7000-8000-000000000000' });
      expect(config.platformCredentials).toEqual({ username: 'admin.platform', password: 'pw' });
    });

    it('lists each distinct account once, admin first', () => {
      const config = ItestConfig.fromEnv({ ...baseEnv, ITEST_TECH_USERNAME: 't', ITEST_TECH_PASSWORD: 't' });

      expect(config.distinctAccounts().map((account) => account.persona)).toEqual(['admin', 'tech']);
    });
  });
  describe('peer-shop technician (tech3)', () => {
    const roleEnv = { ...baseEnv, ITEST_TECH_USERNAME: 'kyle', ITEST_TECH_PASSWORD: 'tech-pass' };

    it('claims the default peer-shop technician with a derived password when a starter is set', () => {
      const config = ItestConfig.fromEnv({ ...roleEnv, ITEST_SEED_PASSWORD: 'starter' });

      expect(config.hasOwnAccount('tech3')).toBe(true);
      expect(config.credentialsFor('tech3')).toEqual({
        username: DEFAULT_PEER_SHOP_TECHNICIAN,
        password: derivedAccountPassword('starter', 'alpha', DEFAULT_PEER_SHOP_TECHNICIAN),
      });
    });

    it('takes a username alone and derives its password', () => {
      const config = ItestConfig.fromEnv({ ...roleEnv, ITEST_SEED_PASSWORD: 'starter', ITEST_TECH3_USERNAME: 'carlos.ruiz' });

      expect(config.credentialsFor('tech3')).toEqual({
        username: 'carlos.ruiz',
        password: derivedAccountPassword('starter', 'alpha', 'carlos.ruiz'),
      });
    });

    it('has no account without a starter, and never turns a single-credential run into role mode', () => {
      expect(ItestConfig.fromEnv({ ...roleEnv }).hasOwnAccount('tech3')).toBe(false);
      const single = ItestConfig.fromEnv({ ...baseEnv, ITEST_SEED_PASSWORD: 'starter' });
      expect(single.mode).toBe('single-credential');
      expect(single.hasOwnAccount('tech3')).toBe(false);
    });

    it('derives a stable password with four character classes that never contains the username', () => {
      const password = derivedAccountPassword('starter', 'alpha', 'deshawn.morris');

      expect(password).toBe(derivedAccountPassword('starter', 'alpha', 'deshawn.morris'));
      expect(password).not.toBe(derivedAccountPassword('starter', 'alpha', 'carlos.ruiz'));
      expect(password).toHaveLength(28);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[0-9]/);
      expect(password).toMatch(/[^A-Za-z0-9]/);
      expect(password).not.toContain('deshawn');
    });
  });
});
