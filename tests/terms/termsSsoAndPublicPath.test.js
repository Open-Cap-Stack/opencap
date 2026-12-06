'use strict';

/**
 * Issue #2242 — SSO provisioning records acceptance, and the public-path /
 * route wiring is correct.
 *
 *   - provisionAINativeUser records one acceptance row per document for a NEW
 *     user, and records NONE for an existing user (no re-provision).
 *   - a provisioning / terms-recording failure NEVER blocks SSO login.
 *   - GET /api/v1/terms/current is in the public (no-auth) path set.
 *   - the authenticated accept endpoint is NOT public.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-2242';
process.env.OCS_TERMS_VERSION = '2026-12-05';
process.env.OCS_PRIVACY_VERSION = '2026-12-05';

jest.mock('../../models/TermsAcceptance');
jest.mock('../../models/User');

const TermsAcceptance = require('../../models/TermsAcceptance');
const User = require('../../models/User');
const { provisionAINativeUser } = require('../../middleware/authMiddleware');
const { UNAUTHENTICATED_PATHS, matchesPublicPath } = require('../../config/publicApiPaths');

function installAcceptanceStore() {
  const rows = [];
  TermsAcceptance.create.mockImplementation(async (data) => {
    const row = { ...data, _id: `row_${rows.length + 1}` };
    rows.push(row);
    return row;
  });
  TermsAcceptance.findByUser.mockImplementation(async (userId) =>
    rows.filter((r) => r.user_id === userId)
  );
  TermsAcceptance.hasAccepted.mockImplementation(async (userId, document, version) =>
    rows.some((r) => r.user_id === userId && r.document === document && r.version === version)
  );
  return rows;
}

beforeEach(() => {
  jest.clearAllMocks();
  User.getPermissionsForRole = jest.fn().mockReturnValue([]);
  User.updateLastLogin = jest.fn().mockResolvedValue(true);
});

describe('#2242 SSO provisioning records acceptance', () => {
  it('records one row per document for a NEW SSO user', async () => {
    const rows = installAcceptanceStore();
    User.findByEmail.mockResolvedValue(null); // new user
    User.create.mockImplementation(async (data) => ({ ...data }));

    const result = await provisionAINativeUser({
      userId: 'sso-123',
      email: 'ssonew@example.com',
      name: 'SSO New',
    });

    expect(result.email).toBe('ssonew@example.com');
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.document).sort()).toEqual(['privacy', 'terms']);
    expect(rows.every((r) => r.user_id === 'sso-123' && r.source === 'sso')).toBe(true);
  });

  it('records NOTHING for an EXISTING SSO user (no re-provision)', async () => {
    const rows = installAcceptanceStore();
    User.findByEmail.mockResolvedValue({ userId: 'existing-1', email: 'exists@example.com' });

    await provisionAINativeUser({ userId: 'x', email: 'exists@example.com', name: 'X' });

    expect(User.create).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('a terms-recording failure does NOT block SSO login', async () => {
    installAcceptanceStore();
    TermsAcceptance.hasAccepted.mockRejectedValue(new Error('store down'));
    TermsAcceptance.create.mockRejectedValue(new Error('store down'));
    User.findByEmail.mockResolvedValue(null);
    User.create.mockImplementation(async (data) => ({ ...data }));

    const result = await provisionAINativeUser({
      userId: 'sso-err',
      email: 'ssoerr@example.com',
      name: 'SSO Err',
    });

    // Login proceeds — a real user object is returned despite the recording failure.
    expect(result.email).toBe('ssoerr@example.com');
  });
});

describe('#2242 public-path wiring', () => {
  it('GET /terms/current bypasses the global auth gate', () => {
    expect(UNAUTHENTICATED_PATHS).toContain('/terms');
    expect(matchesPublicPath('/terms/current', UNAUTHENTICATED_PATHS)).toBe(true);
  });

  it('the authenticated accept endpoint is NOT made public by the /terms entry', () => {
    // It lives under /auth/me/terms/accept. /auth IS public at the gate level,
    // but the route itself applies authenticateToken, so this is only asserting
    // the accept path is not swept in by the /terms prefix.
    expect(matchesPublicPath('/auth/me/terms/accept', ['/terms'])).toBe(false);
  });
});
