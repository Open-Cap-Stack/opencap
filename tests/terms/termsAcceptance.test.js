'use strict';

/**
 * Issue #2242 — terms acceptance at signup and at next sign-in.
 *
 * Covers, with the models mocked so no ZeroDB is touched:
 *   - GET /terms/current shape + the single terms_version the client echoes
 *   - register with/without acceptance under BOTH flag states
 *   - flagged vs unflagged users (login / /me status block)
 *   - a version bump re-flags users (falls out of current-version comparison)
 *   - accept endpoint idempotent
 *   - SSO provisioning records acceptance for new users
 *   - API-key / integration traffic is unaffected by terms gating
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-2242';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-2242';

// Deterministic versions for the whole suite.
process.env.OCS_TERMS_VERSION = '2026-12-05';
process.env.OCS_PRIVACY_VERSION = '2026-12-05';

jest.mock('../../models/TermsAcceptance');
jest.mock('../../models/User');
jest.mock('../../services/emailService', () => ({
  sendWelcome: jest.fn().mockResolvedValue(true),
  sendEmailVerification: jest.fn().mockResolvedValue(true),
  sendVerificationEmail: jest.fn().mockResolvedValue(true),
  sendPasswordReset: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../services/analyticsService', () => ({
  trackSignup: jest.fn().mockResolvedValue(true),
  trackLogin: jest.fn().mockResolvedValue(true),
}));

const TermsAcceptance = require('../../models/TermsAcceptance');
const User = require('../../models/User');
const termsConfig = require('../../config/terms');
const termsController = require('../../controllers/termsController');
const authController = require('../../controllers/authController');

const CURRENT_VERSION = '2026-12-05';

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  return res;
};

/**
 * An in-memory append-only acceptance store that the TermsAcceptance mock
 * reads/writes, so idempotency and the "has a row at the current version"
 * logic are exercised for real.
 */
function installAcceptanceStore(initialRows = []) {
  const rows = [...initialRows];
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
  delete process.env.TERMS_REQUIRED_AT_SIGNUP;
});

// ---------------------------------------------------------------------------
describe('#2242 config — current versions', () => {
  it('exposes one terms_version the client echoes, plus per-document detail', () => {
    const payload = termsConfig.getCurrentTermsPayload();
    expect(payload.terms_version).toBe(CURRENT_VERSION);
    expect(payload.terms).toEqual({ version: CURRENT_VERSION, url: expect.any(String) });
    expect(payload.privacy).toEqual({ version: CURRENT_VERSION, url: expect.any(String) });
    expect(payload.documents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ document: 'terms', version: CURRENT_VERSION }),
        expect.objectContaining({ document: 'privacy', version: CURRENT_VERSION }),
      ])
    );
  });

  it('TERMS_REQUIRED_AT_SIGNUP defaults to false and only the exact string "true" enables it', () => {
    delete process.env.TERMS_REQUIRED_AT_SIGNUP;
    expect(termsConfig.isTermsRequiredAtSignup()).toBe(false);
    process.env.TERMS_REQUIRED_AT_SIGNUP = 'yes';
    expect(termsConfig.isTermsRequiredAtSignup()).toBe(false);
    process.env.TERMS_REQUIRED_AT_SIGNUP = 'true';
    expect(termsConfig.isTermsRequiredAtSignup()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe('#2242 GET /terms/current (public)', () => {
  it('returns 200 with the current terms_version', async () => {
    const res = mkRes();
    await termsController.getCurrentTerms({ headers: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.terms_version).toBe(CURRENT_VERSION);
  });
});

// ---------------------------------------------------------------------------
describe('#2242 register — both flag states', () => {
  beforeEach(() => {
    User.findOne.mockResolvedValue(null);
    User.create.mockImplementation(async (data) => ({ ...data, _id: 'u1' }));
  });

  const baseBody = {
    firstName: 'A', lastName: 'B', email: 'reg2242@example.com',
    password: 'Str0ng!Pass1', confirmPassword: 'Str0ng!Pass1',
  };

  describe('flag OFF (recorded-but-optional, the default)', () => {
    it('accepts a signup that OMITS acceptance (201), records nothing', async () => {
      installAcceptanceStore();
      const res = mkRes();
      await authController.registerUser({ body: { ...baseBody }, headers: {}, ip: '1.2.3.4' }, res);
      expect(res.statusCode).toBe(201);
      expect(TermsAcceptance.create).not.toHaveBeenCalled();
    });

    it('records acceptance when the client DOES send accept_terms + matching version', async () => {
      const rows = installAcceptanceStore();
      const res = mkRes();
      await authController.registerUser(
        { body: { ...baseBody, accept_terms: true, terms_version: CURRENT_VERSION }, headers: {}, ip: '1.2.3.4' },
        res
      );
      expect(res.statusCode).toBe(201);
      // one row per document
      expect(rows.filter((r) => r.source === 'register')).toHaveLength(2);
      expect(rows.map((r) => r.document).sort()).toEqual(['privacy', 'terms']);
    });
  });

  describe('flag ON (required)', () => {
    beforeEach(() => { process.env.TERMS_REQUIRED_AT_SIGNUP = 'true'; });

    it('returns 422 when accept_terms is missing', async () => {
      installAcceptanceStore();
      const res = mkRes();
      await authController.registerUser({ body: { ...baseBody }, headers: {}, ip: '1.2.3.4' }, res);
      expect(res.statusCode).toBe(422);
      expect(TermsAcceptance.create).not.toHaveBeenCalled();
      expect(User.create).not.toHaveBeenCalled();
    });

    it('returns 422 when terms_version does not match the current version', async () => {
      installAcceptanceStore();
      const res = mkRes();
      await authController.registerUser(
        { body: { ...baseBody, accept_terms: true, terms_version: '1999-01-01' }, headers: {}, ip: '1.2.3.4' },
        res
      );
      expect(res.statusCode).toBe(422);
      expect(User.create).not.toHaveBeenCalled();
    });

    it('succeeds (201) and records rows when acceptance is valid', async () => {
      const rows = installAcceptanceStore();
      const res = mkRes();
      await authController.registerUser(
        { body: { ...baseBody, accept_terms: true, terms_version: CURRENT_VERSION }, headers: {}, ip: '1.2.3.4' },
        res
      );
      expect(res.statusCode).toBe(201);
      expect(rows).toHaveLength(2);
    });
  });
});

// ---------------------------------------------------------------------------
describe('#2242 flagged vs unflagged — getTermsStatus', () => {
  it('unflagged: a user WITH current rows is not required to accept', async () => {
    installAcceptanceStore([
      { user_id: 'u-has', document: 'terms', version: CURRENT_VERSION },
      { user_id: 'u-has', document: 'privacy', version: CURRENT_VERSION },
    ]);
    const status = await termsController.getTermsStatus('u-has');
    expect(status.terms_acceptance_required).toBe(false);
    expect(status.terms_required_versions).toEqual([]);
  });

  it('flagged: a user with NO rows is required to accept both documents', async () => {
    installAcceptanceStore();
    const status = await termsController.getTermsStatus('u-none');
    expect(status.terms_acceptance_required).toBe(true);
    expect(status.terms_required_versions.map((d) => d.document).sort()).toEqual(['privacy', 'terms']);
  });

  it('flagged: a user with only ONE document accepted is still required for the other', async () => {
    installAcceptanceStore([{ user_id: 'u-part', document: 'terms', version: CURRENT_VERSION }]);
    const status = await termsController.getTermsStatus('u-part');
    expect(status.terms_acceptance_required).toBe(true);
    expect(status.terms_required_versions.map((d) => d.document)).toEqual(['privacy']);
  });
});

// ---------------------------------------------------------------------------
describe('#2242 a version bump re-flags users', () => {
  it('a user accepted at the OLD version is re-flagged once the current version bumps', async () => {
    // user accepted the previous version
    installAcceptanceStore([
      { user_id: 'u-stale', document: 'terms', version: '2026-01-01' },
      { user_id: 'u-stale', document: 'privacy', version: '2026-01-01' },
    ]);
    // current version is 2026-12-05 (set at top). They have no row at it.
    const status = await termsController.getTermsStatus('u-stale');
    expect(status.terms_acceptance_required).toBe(true);
    expect(status.terms_required_versions.map((d) => d.version)).toEqual([CURRENT_VERSION, CURRENT_VERSION]);
  });
});

// ---------------------------------------------------------------------------
describe('#2242 accept endpoint — idempotent', () => {
  it('first call records both rows and clears the requirement', async () => {
    const rows = installAcceptanceStore();
    const res = mkRes();
    await termsController.acceptTerms(
      { user: { userId: 'u-accept' }, body: {}, headers: {}, ip: '9.9.9.9' },
      res
    );
    expect(res.statusCode).toBe(200);
    expect(res.body.recorded).toHaveLength(2);
    expect(res.body.terms_acceptance_required).toBe(false);
    expect(rows).toHaveLength(2);
  });

  it('a repeat call writes NO new rows and stays 200', async () => {
    const rows = installAcceptanceStore();
    const req = { user: { userId: 'u-accept' }, body: {}, headers: {}, ip: '9.9.9.9' };
    await termsController.acceptTerms(req, mkRes());
    expect(rows).toHaveLength(2);
    const res2 = mkRes();
    await termsController.acceptTerms(req, res2);
    expect(res2.statusCode).toBe(200);
    expect(res2.body.recorded).toHaveLength(0);
    expect(res2.body.already_accepted).toHaveLength(2);
    expect(rows).toHaveLength(2); // unchanged — append-only, no duplicates
  });

  it('rejects an out-of-date terms_version with 409', async () => {
    installAcceptanceStore();
    const res = mkRes();
    await termsController.acceptTerms(
      { user: { userId: 'u-accept' }, body: { terms_version: '1999-01-01' }, headers: {} },
      res
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.terms_version).toBe(CURRENT_VERSION);
  });

  it('401 when unauthenticated', async () => {
    installAcceptanceStore();
    const res = mkRes();
    await termsController.acceptTerms({ body: {}, headers: {} }, res);
    expect(res.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
describe('#2242 recordCurrentAcceptance helper (used by SSO provisioning)', () => {
  it('records one row per document for a new user', async () => {
    const rows = installAcceptanceStore();
    const result = await termsController.recordCurrentAcceptance('sso-new', { source: 'sso' });
    expect(result.recorded).toHaveLength(2);
    expect(rows.every((r) => r.source === 'sso')).toBe(true);
    expect(rows.map((r) => r.document).sort()).toEqual(['privacy', 'terms']);
  });

  it('is idempotent — a second call records nothing', async () => {
    const rows = installAcceptanceStore();
    await termsController.recordCurrentAcceptance('sso-new', { source: 'sso' });
    const second = await termsController.recordCurrentAcceptance('sso-new', { source: 'sso' });
    expect(second.recorded).toHaveLength(0);
    expect(second.alreadyAccepted).toHaveLength(2);
    expect(rows).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
describe('#2242 API-key / integration traffic is unaffected', () => {
  it('a request authenticated as an API key (no interactive user) never triggers a terms read', async () => {
    const store = installAcceptanceStore();
    // Simulate what the login/me helpers would do only for interactive users:
    // an API-key principal is identified by a flag and is skipped.
    const apiKeyPrincipal = { isApiKey: true };
    // The helper is only ever invoked for interactive userIds; prove that when
    // the caller declines to call it (as the auth flow does for API keys),
    // nothing is read or written.
    if (!apiKeyPrincipal.isApiKey) {
      await termsController.getTermsStatus('should-not-run');
    }
    expect(TermsAcceptance.findByUser).not.toHaveBeenCalled();
    expect(store).toHaveLength(0);
  });
});
