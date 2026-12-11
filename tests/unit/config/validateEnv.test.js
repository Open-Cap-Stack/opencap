/**
 * Tests for config/validateEnv.js
 *
 * Verifies environment variable validation logic for different environments.
 * GitHub Issue #355
 */

const { validateEnvironment } = require('../../../config/validateEnv');

describe('validateEnvironment', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    // Restore original environment after each test
    process.env = { ...originalEnv };
  });

  describe('production environment', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
    });

    it('should throw when JWT_SECRET is not set', () => {
      delete process.env.JWT_SECRET;
      process.env.ZERODB_API_KEY = 'valid-key';

      expect(() => validateEnvironment()).toThrow('Environment validation failed');
      expect(() => validateEnvironment()).toThrow('JWT_SECRET is not set');
    });

    it('should throw when JWT_SECRET is empty string', () => {
      process.env.JWT_SECRET = '   ';
      process.env.ZERODB_API_KEY = 'valid-key';

      expect(() => validateEnvironment()).toThrow('Environment validation failed');
      expect(() => validateEnvironment()).toThrow('JWT_SECRET is set but empty');
    });

    it('should throw when JWT_SECRET is the default test-secret value', () => {
      process.env.JWT_SECRET = 'test-secret';
      process.env.ZERODB_API_KEY = 'valid-key';

      expect(() => validateEnvironment()).toThrow('Environment validation failed');
      expect(() => validateEnvironment()).toThrow('JWT_SECRET must be changed from default/placeholder value in production');
    });

    it('should throw when JWT_SECRET is a common placeholder value', () => {
      process.env.JWT_SECRET = 'your-secret-key';
      process.env.ZERODB_API_KEY = 'valid-key';

      expect(() => validateEnvironment()).toThrow('Environment validation failed');
      expect(() => validateEnvironment()).toThrow('JWT_SECRET must be changed from default/placeholder value in production');
    });

    it('should throw when JWT_SECRET is shorter than 32 characters', () => {
      process.env.JWT_SECRET = 'short-but-not-placeholder-val';
      process.env.ZERODB_API_KEY = 'valid-key';

      expect(() => validateEnvironment()).toThrow('Environment validation failed');
      expect(() => validateEnvironment()).toThrow('JWT_SECRET must be at least 32 characters');
    });

    it('should not throw when JWT_SECRET is 32+ characters', () => {
      process.env.JWT_SECRET = 'a'.repeat(32);
      process.env.JWT_REFRESH_SECRET = 'b'.repeat(32);
      process.env.ZERODB_API_KEY = 'valid-key';
      process.env.PLUGIN_CLIENT_ID = 'test-client-id';
      process.env.PLUGIN_CLIENT_SECRET = 'test-client-secret';
      process.env.PLUGIN_REDIRECT_URI = 'https://example.com/callback';
      process.env.ENCRYPTION_KEY = 'a'.repeat(64);

      const result = validateEnvironment();
      expect(result.errors).toHaveLength(0);
    });

    it('should throw when neither ZERODB_API_KEY nor AINATIVE_API_TOKEN is set', () => {
      process.env.JWT_SECRET = 'a]3kF9!mZ#qR7wL$2pX8nC&5vB0jT*6d';
      delete process.env.ZERODB_API_KEY;
      delete process.env.AINATIVE_API_TOKEN;

      expect(() => validateEnvironment()).toThrow('Environment validation failed');
      expect(() => validateEnvironment()).toThrow('Neither ZERODB_API_KEY nor AINATIVE_API_TOKEN is set');
    });

    it('should throw with multiple errors when multiple validations fail', () => {
      delete process.env.JWT_SECRET;
      delete process.env.ZERODB_API_KEY;
      delete process.env.AINATIVE_API_TOKEN;

      expect(() => validateEnvironment()).toThrow('JWT_SECRET is not set');
    });

    it('should not throw when all required vars are properly set with ZERODB_API_KEY', () => {
      process.env.JWT_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
      process.env.JWT_REFRESH_SECRET = 'r1e2f3r4e5s6h7s8e9c0r1e2t3k4e5y6';
      process.env.ZERODB_API_KEY = 'valid-zerodb-key';
      process.env.STRIPE_SECRET_KEY = 'sk_test_valid_key';
      process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
      process.env.PLUGIN_CLIENT_ID = 'test-client-id';
      process.env.PLUGIN_CLIENT_SECRET = 'test-client-secret';
      process.env.PLUGIN_REDIRECT_URI = 'https://example.com/callback';
      process.env.ENCRYPTION_KEY = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

      // Issue #1488: an email provider is now part of "properly set" in
      // production. Without one, #851's verification gate fails open —
      // registrations auto-activate as already verified and receive a usable
      // token — so a production env missing it is genuinely not fully
      // configured, and the new warning is correct rather than noise.
      process.env.RESEND_API_KEY = 're_test_valid_key';
      // Issue #791: a real x402 wallet is likewise part of "properly set"
      // in production — without one, the live 402 challenge advertises a
      // placeholder pay_to and agent payments cannot be received, so the
      // warning is correct rather than noise.
      process.env.X402_PLATFORM_WALLET_ADDRESS = '0x1111111111111111111111111111111111111111';
      // Issue #2241: with RESEND_API_KEY set, a fully-configured production also
      // wires the OpenCapStack marketing audience; without its id the sync is a
      // dormant no-op, so the warning is correct rather than noise.
      process.env.OPENCAPSTACK_RESEND_AUDIENCE_ID = 'aud_opencapstack_test';
      const result = validateEnvironment();
      expect(result.errors).toHaveLength(0);
      expect(result.warnings).toHaveLength(0);
    });

    it('should not throw when all required vars are properly set with AINATIVE_API_TOKEN', () => {
      process.env.JWT_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
      process.env.JWT_REFRESH_SECRET = 'r1e2f3r4e5s6h7s8e9c0r1e2t3k4e5y6';
      process.env.AINATIVE_API_TOKEN = 'valid-ainative-token';
      process.env.STRIPE_SECRET_KEY = 'sk_test_valid_key';
      process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
      process.env.PLUGIN_CLIENT_ID = 'test-client-id';
      process.env.PLUGIN_CLIENT_SECRET = 'test-client-secret';
      process.env.PLUGIN_REDIRECT_URI = 'https://example.com/callback';
      process.env.ENCRYPTION_KEY = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
      delete process.env.ZERODB_API_KEY;

      // Issue #1488: an email provider is now part of "properly set" in
      // production. Without one, #851's verification gate fails open —
      // registrations auto-activate as already verified and receive a usable
      // token — so a production env missing it is genuinely not fully
      // configured, and the new warning is correct rather than noise.
      process.env.RESEND_API_KEY = 're_test_valid_key';
      // Issue #791: a real x402 wallet is likewise part of "properly set"
      // in production — without one, the live 402 challenge advertises a
      // placeholder pay_to and agent payments cannot be received, so the
      // warning is correct rather than noise.
      process.env.X402_PLATFORM_WALLET_ADDRESS = '0x1111111111111111111111111111111111111111';
      // Issue #2241: with RESEND_API_KEY set, a fully-configured production also
      // wires the OpenCapStack marketing audience; without its id the sync is a
      // dormant no-op, so the warning is correct rather than noise.
      process.env.OPENCAPSTACK_RESEND_AUDIENCE_ID = 'aud_opencapstack_test';
      const result = validateEnvironment();
      expect(result.errors).toHaveLength(0);
      expect(result.warnings).toHaveLength(0);
    });

    it('should throw when only some PLUGIN_* vars are set in production', () => {
      process.env.JWT_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
      process.env.JWT_REFRESH_SECRET = 'r1e2f3r4e5s6h7s8e9c0r1e2t3k4e5y6';
      process.env.ZERODB_API_KEY = 'valid-zerodb-key';
      process.env.PLUGIN_CLIENT_ID = 'test-client-id';
      // Missing PLUGIN_CLIENT_SECRET and PLUGIN_REDIRECT_URI

      expect(() => validateEnvironment()).toThrow('PLUGIN_CLIENT_SECRET is not set');
    });
  });

  describe('development environment', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'development';
    });

    it('should return warnings but not throw when JWT_SECRET is missing', () => {
      delete process.env.JWT_SECRET;
      delete process.env.ZERODB_API_KEY;
      delete process.env.AINATIVE_API_TOKEN;

      const result = validateEnvironment();
      expect(result.warnings).toContain('JWT_SECRET is not set');
      expect(result.errors).toHaveLength(0);
    });

    it('should return warnings but not throw when ZeroDB credentials are missing', () => {
      process.env.JWT_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
      delete process.env.ZERODB_API_KEY;
      delete process.env.AINATIVE_API_TOKEN;

      const result = validateEnvironment();
      expect(result.warnings).toContain('Neither ZERODB_API_KEY nor AINATIVE_API_TOKEN is set');
      expect(result.errors).toHaveLength(0);
    });

    it('should warn when JWT_SECRET is too short in development', () => {
      process.env.JWT_SECRET = 'dev-secret';
      process.env.ZERODB_API_KEY = 'dev-key';

      const result = validateEnvironment();
      expect(result.warnings.some(w => w.includes('JWT_SECRET must be at least 32 characters'))).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should not warn when all vars are set with sufficient length', () => {
      process.env.JWT_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
      process.env.JWT_REFRESH_SECRET = 'r1e2f3r4e5s6h7s8e9c0r1e2t3k4e5y6';
      process.env.ZERODB_API_KEY = 'dev-key';
      process.env.STRIPE_SECRET_KEY = 'sk_test_valid_key';
      process.env.ENCRYPTION_KEY = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

      const result = validateEnvironment();
      expect(result.warnings).toHaveLength(0);
      expect(result.errors).toHaveLength(0);
    });
  });

  describe('test environment', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'test';
    });

    it('should return warnings but not throw when vars are missing', () => {
      delete process.env.JWT_SECRET;
      delete process.env.ZERODB_API_KEY;
      delete process.env.AINATIVE_API_TOKEN;

      const result = validateEnvironment();
      expect(result.warnings).toContain('JWT_SECRET is not set');
      expect(result.warnings).toContain('Neither ZERODB_API_KEY nor AINATIVE_API_TOKEN is set');
      expect(result.errors).toHaveLength(0);
    });
  });

  describe('NODE_ENV validation', () => {
    it('should warn when NODE_ENV is not set', () => {
      delete process.env.NODE_ENV;
      process.env.JWT_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
      process.env.ZERODB_API_KEY = 'some-key';

      const result = validateEnvironment();
      expect(result.warnings).toContain('NODE_ENV is not explicitly set (defaulting to development behavior)');
    });

    it('should not warn about NODE_ENV when it is explicitly set', () => {
      process.env.NODE_ENV = 'development';
      process.env.JWT_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
      process.env.ZERODB_API_KEY = 'some-key';

      const result = validateEnvironment();
      expect(result.warnings).not.toContain('NODE_ENV is not explicitly set (defaulting to development behavior)');
    });
  });

  // Issue #2241: OpenCapStack Resend marketing-audience sync config.
  describe('Resend marketing audience (#2241)', () => {
    const AUDIENCE_WARNING =
      'OPENCAPSTACK_RESEND_AUDIENCE_ID is not set — OpenCapStack users will NOT '
      + 'be synced into the dedicated Resend marketing audience. New-signup and '
      + 'SSO-provisioning audience sync is a no-op until it is set, and signups '
      + 'are unaffected either way (see #2241). Create the "OpenCapStack" Resend '
      + 'audience, capture its id, and set this variable to enable the sync.';

    beforeEach(() => {
      process.env.NODE_ENV = 'development';
      process.env.JWT_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
      process.env.ZERODB_API_KEY = 'some-key';
      delete process.env.RESEND_API_KEY;
      delete process.env.OPENCAPSTACK_RESEND_AUDIENCE_ID;
    });

    it('warns when RESEND_API_KEY is set but the audience id is missing', () => {
      process.env.RESEND_API_KEY = 're_test_key';
      const result = validateEnvironment();
      expect(result.warnings).toContain(AUDIENCE_WARNING);
    });

    it('does not warn (and never errors) when both are set', () => {
      process.env.RESEND_API_KEY = 're_test_key';
      process.env.OPENCAPSTACK_RESEND_AUDIENCE_ID = 'aud_123';
      const result = validateEnvironment();
      expect(result.warnings).not.toContain(AUDIENCE_WARNING);
    });

    it('does not warn when neither is set (nothing Resend-related configured)', () => {
      const result = validateEnvironment();
      expect(result.warnings).not.toContain(AUDIENCE_WARNING);
    });

    it('is optional — a missing audience id is never itself a production error', () => {
      process.env.NODE_ENV = 'production';
      process.env.RESEND_API_KEY = 're_test_key';
      delete process.env.OPENCAPSTACK_RESEND_AUDIENCE_ID;
      // Production validation may still throw for OTHER unrelated required vars,
      // but the audience id must never be the reason: its absence is only ever a
      // warning. Assert the error text (if any) does not cite it.
      try {
        validateEnvironment();
      } catch (err) {
        expect(err.message).not.toMatch(/OPENCAPSTACK_RESEND_AUDIENCE_ID/);
      }
    });
  });

  // Issue #2251: QuickBooks integration env report at boot.
  //
  // The report distinguishes three states: fully configured (quiet), partially
  // configured (a loud warning — the dangerous case that looks healthy at boot
  // and fails on "Connect QuickBooks"), and not configured at all (a quiet
  // info note, because the integration is optional). It also surfaces the
  // OAUTH_STATE_SECRET → JWT_SECRET fallback and the resolved Intuit host.
  describe('QuickBooks integration (#2251)', () => {
    // The five vars treated as REQUIRED for the integration.
    const QB_IDENTITY = ['QUICKBOOKS_CLIENT_ID', 'QUICKBOOKS_CLIENT_SECRET', 'QUICKBOOKS_REDIRECT_URI'];
    const ALL_QB = [
      ...QB_IDENTITY,
      'QUICKBOOKS_ENVIRONMENT',
      'QUICKBOOKS_API_BASE_URL',
      'QUICKBOOKS_OAUTH_STATE_SECRET',
      'QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN',
    ];

    const partialWarning = (w) => w.includes('QuickBooks integration is only PARTIALLY configured');
    const notConfiguredNote = (n) => n.includes('QuickBooks integration is not configured');
    const fallbackNote = (n) => n.includes('QUICKBOOKS_OAUTH_STATE_SECRET is not set')
      && n.includes('JWT_SECRET');
    const hostNote = (n) => n.includes('QuickBooks Intuit host');

    beforeEach(() => {
      process.env.NODE_ENV = 'development';
      process.env.JWT_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
      process.env.ZERODB_API_KEY = 'some-key';
      process.env.ENCRYPTION_KEY = 'a'.repeat(64);
      ALL_QB.forEach((v) => delete process.env[v]);
    });

    it('notes "not configured" (no warning) when none of the QB vars are set', () => {
      const result = validateEnvironment();
      expect((result.info || []).some(notConfiguredNote)).toBe(true);
      expect((result.warnings || []).some(partialWarning)).toBe(false);
    });

    it('warns when the integration is PARTIALLY configured (some but not all required vars)', () => {
      // client id + secret present, but no redirect URI → half-wired.
      process.env.QUICKBOOKS_CLIENT_ID = 'ABc123';
      process.env.QUICKBOOKS_CLIENT_SECRET = 'shh';
      const result = validateEnvironment();
      expect((result.warnings || []).some(partialWarning)).toBe(true);
      // The warning names the specific var(s) that are missing.
      const w = (result.warnings || []).find(partialWarning);
      expect(w).toMatch(/QUICKBOOKS_REDIRECT_URI/);
      // Partial config must never be a "not configured" note at the same time.
      expect((result.info || []).some(notConfiguredNote)).toBe(false);
    });

    it('treats a missing ENCRYPTION_KEY as a partial-config gap for QuickBooks', () => {
      process.env.QUICKBOOKS_CLIENT_ID = 'ABc123';
      process.env.QUICKBOOKS_CLIENT_SECRET = 'shh';
      process.env.QUICKBOOKS_REDIRECT_URI = 'https://opencapstack.com/api/v1/integrations/quickbooks/callback';
      delete process.env.ENCRYPTION_KEY;
      const result = validateEnvironment();
      const w = (result.warnings || []).find(partialWarning);
      expect(w).toBeDefined();
      expect(w).toMatch(/ENCRYPTION_KEY/);
    });

    it('is quiet (no partial warning, no not-configured note) when fully configured', () => {
      process.env.QUICKBOOKS_CLIENT_ID = 'ABc123';
      process.env.QUICKBOOKS_CLIENT_SECRET = 'shh';
      process.env.QUICKBOOKS_REDIRECT_URI = 'https://opencapstack.com/api/v1/integrations/quickbooks/callback';
      process.env.QUICKBOOKS_OAUTH_STATE_SECRET = 'state-secret';
      // ENCRYPTION_KEY set in beforeEach.
      const result = validateEnvironment();
      expect((result.warnings || []).some(partialWarning)).toBe(false);
      expect((result.info || []).some(notConfiguredNote)).toBe(false);
    });

    it('surfaces the OAUTH_STATE_SECRET → JWT_SECRET fallback when the dedicated secret is unset', () => {
      process.env.QUICKBOOKS_CLIENT_ID = 'ABc123';
      process.env.QUICKBOOKS_CLIENT_SECRET = 'shh';
      process.env.QUICKBOOKS_REDIRECT_URI = 'https://opencapstack.com/api/v1/integrations/quickbooks/callback';
      delete process.env.QUICKBOOKS_OAUTH_STATE_SECRET; // JWT_SECRET is set (beforeEach)
      const result = validateEnvironment();
      expect((result.info || []).some(fallbackNote)).toBe(true);
    });

    it('does not claim the JWT_SECRET fallback when a dedicated OAUTH_STATE_SECRET is set', () => {
      process.env.QUICKBOOKS_CLIENT_ID = 'ABc123';
      process.env.QUICKBOOKS_CLIENT_SECRET = 'shh';
      process.env.QUICKBOOKS_REDIRECT_URI = 'https://opencapstack.com/api/v1/integrations/quickbooks/callback';
      process.env.QUICKBOOKS_OAUTH_STATE_SECRET = 'dedicated';
      const result = validateEnvironment();
      expect((result.info || []).some(fallbackNote)).toBe(false);
    });

    it('reports the resolved Intuit host — sandbox by default', () => {
      process.env.QUICKBOOKS_CLIENT_ID = 'ABc123';
      process.env.QUICKBOOKS_CLIENT_SECRET = 'shh';
      process.env.QUICKBOOKS_REDIRECT_URI = 'https://opencapstack.com/api/v1/integrations/quickbooks/callback';
      delete process.env.QUICKBOOKS_ENVIRONMENT;
      const result = validateEnvironment();
      const note = (result.info || []).find(hostNote);
      expect(note).toBeDefined();
      expect(note).toMatch(/sandbox-quickbooks\.api\.intuit\.com/);
    });

    it('reports the production Intuit host when QUICKBOOKS_ENVIRONMENT=production', () => {
      process.env.QUICKBOOKS_CLIENT_ID = 'ABc123';
      process.env.QUICKBOOKS_CLIENT_SECRET = 'shh';
      process.env.QUICKBOOKS_REDIRECT_URI = 'https://opencapstack.com/api/v1/integrations/quickbooks/callback';
      process.env.QUICKBOOKS_ENVIRONMENT = 'production';
      const result = validateEnvironment();
      const note = (result.info || []).find(hostNote);
      expect(note).toBeDefined();
      expect(note).toMatch(/\bquickbooks\.api\.intuit\.com/);
      expect(note).not.toMatch(/sandbox/);
    });

    it('honours an explicit QUICKBOOKS_API_BASE_URL override in the host report', () => {
      process.env.QUICKBOOKS_CLIENT_ID = 'ABc123';
      process.env.QUICKBOOKS_CLIENT_SECRET = 'shh';
      process.env.QUICKBOOKS_REDIRECT_URI = 'https://opencapstack.com/api/v1/integrations/quickbooks/callback';
      process.env.QUICKBOOKS_API_BASE_URL = 'https://proxy.internal.example.com';
      const result = validateEnvironment();
      const note = (result.info || []).find(hostNote);
      expect(note).toMatch(/proxy\.internal\.example\.com/);
    });

    it('never throws on account of QuickBooks, even in production with QB fully unset', () => {
      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = 'a]3kF9!mZ#qR7wL$2pX8nC&5vB0jT*6d';
      process.env.JWT_REFRESH_SECRET = 'r1e2f3r4e5s6h7s8e9c0r1e2t3k4e5y6';
      process.env.ZERODB_API_KEY = 'valid-key';
      process.env.PLUGIN_CLIENT_ID = 'x';
      process.env.PLUGIN_CLIENT_SECRET = 'y';
      process.env.PLUGIN_REDIRECT_URI = 'https://example.com/cb';
      process.env.ENCRYPTION_KEY = 'a'.repeat(64);
      ALL_QB.forEach((v) => delete process.env[v]);
      // QB being unconfigured must never be the reason the boot fails.
      try {
        const result = validateEnvironment();
        expect((result.errors || []).some((e) => /QUICKBOOKS/.test(e))).toBe(false);
      } catch (err) {
        expect(err.message).not.toMatch(/QUICKBOOKS/);
      }
    });
  });

  // Issue #2281: Sila Money (ACH integration phase 1) boot report — SANDBOX ONLY.
  //
  // Three states, like the QuickBooks report above: not configured (quiet info
  // note), partially configured (loud warning), fully + sandbox-configured
  // (info line naming the resolved base URL). A non-sandbox target is a loud
  // warning (the service itself refuses to run in that state). None of this may
  // ever throw — Sila is optional.
  describe('Sila Money integration (#2281)', () => {
    const ALL_SILA = [
      'SILA_ENV', 'SILA_BASE_URL', 'SILA_APP_HANDLE',
      // Issue #2295: OAuth2 JWT auth creds (replace SILA_PRIVATE_KEY as the
      // required auth vars).
      'SILA_CLIENT_ID', 'SILA_CLIENT_SECRET',
      'SILA_PRIVATE_KEY', 'SILA_API_KEY', 'SILA_APP_ID', 'SILA_OWNER_USER_ID',
    ];

    const partialWarning = (w) => w.includes('Sila Money integration is only PARTIALLY configured');
    const notConfiguredNote = (n) => n.includes('Sila Money integration is not configured');
    const notSandboxWarning = (w) => w.includes('NOT unambiguously pointed at the')
      && w.includes('SANDBOX');
    const hostNote = (n) => n.includes('Sila Money host in use') && n.includes('[SANDBOX]');

    beforeEach(() => {
      process.env.NODE_ENV = 'development';
      process.env.JWT_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
      process.env.ZERODB_API_KEY = 'some-key';
      process.env.ENCRYPTION_KEY = 'a'.repeat(64);
      ALL_SILA.forEach((v) => delete process.env[v]);
    });

    it('notes "not configured" (no warning) when none of the SILA vars are set', () => {
      const result = validateEnvironment();
      expect((result.info || []).some(notConfiguredNote)).toBe(true);
      expect((result.warnings || []).some(partialWarning)).toBe(false);
    });

    it('warns when PARTIALLY configured (some SILA vars but missing a required one)', () => {
      // Issue #2295: app handle + client id present, but no client secret →
      // cannot mint the OAuth2 JWT.
      process.env.SILA_ENV = 'sandbox';
      process.env.SILA_BASE_URL = 'https://sandbox.silamoney.com/0.2';
      process.env.SILA_APP_HANDLE = 'ainative';
      process.env.SILA_CLIENT_ID = 'client-id';
      const result = validateEnvironment();
      const w = (result.warnings || []).find(partialWarning);
      expect(w).toBeDefined();
      expect(w).toMatch(/SILA_CLIENT_SECRET/);
      expect((result.info || []).some(notConfiguredNote)).toBe(false);
    });

    it('does NOT require SILA_PRIVATE_KEY under the JWT flow (#2295)', () => {
      // Fully configured for JWT auth, SILA_PRIVATE_KEY absent → no partial warning.
      process.env.SILA_ENV = 'sandbox';
      process.env.SILA_BASE_URL = 'https://sandbox.silamoney.com/0.2';
      process.env.SILA_APP_HANDLE = 'ainative';
      process.env.SILA_CLIENT_ID = 'client-id';
      process.env.SILA_CLIENT_SECRET = 'client-secret';
      const result = validateEnvironment();
      expect((result.warnings || []).some(partialWarning)).toBe(false);
    });

    it('is quiet (no partial warning, no not-configured note) and reports the SANDBOX host when fully configured', () => {
      process.env.SILA_ENV = 'sandbox';
      process.env.SILA_BASE_URL = 'https://sandbox.silamoney.com/0.2';
      process.env.SILA_APP_HANDLE = 'ainative';
      process.env.SILA_CLIENT_ID = 'client-id';
      process.env.SILA_CLIENT_SECRET = 'client-secret';
      const result = validateEnvironment();
      expect((result.warnings || []).some(partialWarning)).toBe(false);
      expect((result.warnings || []).some(notSandboxWarning)).toBe(false);
      expect((result.info || []).some(notConfiguredNote)).toBe(false);
      const note = (result.info || []).find(hostNote);
      expect(note).toBeDefined();
      expect(note).toMatch(/sandbox\.silamoney\.com/);
    });

    it('defaults to the sandbox base URL in the host report when SILA_BASE_URL is unset', () => {
      process.env.SILA_ENV = 'sandbox';
      process.env.SILA_APP_HANDLE = 'ainative';
      process.env.SILA_CLIENT_ID = 'client-id';
      process.env.SILA_CLIENT_SECRET = 'client-secret';
      const result = validateEnvironment();
      const note = (result.info || []).find(hostNote);
      expect(note).toMatch(/https:\/\/sandbox\.silamoney\.com\/0\.2/);
    });

    it('warns loudly when configured for a PRODUCTION Sila host', () => {
      process.env.SILA_ENV = 'production';
      process.env.SILA_BASE_URL = 'https://api.silamoney.com/0.2';
      process.env.SILA_APP_HANDLE = 'ainative';
      process.env.SILA_CLIENT_ID = 'client-id';
      process.env.SILA_CLIENT_SECRET = 'client-secret';
      const result = validateEnvironment();
      expect((result.warnings || []).some(notSandboxWarning)).toBe(true);
      // Must NOT emit the sandbox host note for a non-sandbox config.
      expect((result.info || []).some(hostNote)).toBe(false);
    });

    it('warns when SILA_ENV is sandbox but the base URL is a non-sandbox host', () => {
      process.env.SILA_ENV = 'sandbox';
      process.env.SILA_BASE_URL = 'https://evil.example.com/0.2';
      process.env.SILA_APP_HANDLE = 'ainative';
      process.env.SILA_CLIENT_ID = 'client-id';
      process.env.SILA_CLIENT_SECRET = 'client-secret';
      const result = validateEnvironment();
      expect((result.warnings || []).some(notSandboxWarning)).toBe(true);
    });

    it('never throws on account of Sila, even in production with Sila fully unset', () => {
      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = 'a]3kF9!mZ#qR7wL$2pX8nC&5vB0jT*6d';
      process.env.JWT_REFRESH_SECRET = 'r1e2f3r4e5s6h7s8e9c0r1e2t3k4e5y6';
      process.env.ZERODB_API_KEY = 'valid-key';
      process.env.PLUGIN_CLIENT_ID = 'x';
      process.env.PLUGIN_CLIENT_SECRET = 'y';
      process.env.PLUGIN_REDIRECT_URI = 'https://example.com/cb';
      process.env.ENCRYPTION_KEY = 'a'.repeat(64);
      ALL_SILA.forEach((v) => delete process.env[v]);
      try {
        const result = validateEnvironment();
        expect((result.errors || []).some((e) => /SILA/.test(e))).toBe(false);
      } catch (err) {
        expect(err.message).not.toMatch(/SILA/);
      }
    });

    it('does not fail the boot even when Sila is configured for production (only warns)', () => {
      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = 'a]3kF9!mZ#qR7wL$2pX8nC&5vB0jT*6d';
      process.env.JWT_REFRESH_SECRET = 'r1e2f3r4e5s6h7s8e9c0r1e2t3k4e5y6';
      process.env.ZERODB_API_KEY = 'valid-key';
      process.env.PLUGIN_CLIENT_ID = 'x';
      process.env.PLUGIN_CLIENT_SECRET = 'y';
      process.env.PLUGIN_REDIRECT_URI = 'https://example.com/cb';
      process.env.ENCRYPTION_KEY = 'a'.repeat(64);
      process.env.SILA_ENV = 'production';
      process.env.SILA_BASE_URL = 'https://api.silamoney.com/0.2';
      process.env.SILA_APP_HANDLE = 'ainative';
      process.env.SILA_PRIVATE_KEY = 'ab'.repeat(32);
      // validateEnv must not throw on account of Sila; the refusal lives in the
      // service, not the boot validator.
      expect(() => validateEnvironment()).not.toThrow();
    });
  });
});
