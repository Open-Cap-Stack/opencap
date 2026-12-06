/**
 * Tests: audience-sync hook on the SOCIAL OAuth signup path (#2248)
 *
 * Gap found while verifying #2241 (AINative-Studio/core#11494):
 * #2241 hooked the audience sync into two of OpenCapStack's user-creation
 * paths — `registerUser` (email signup) and `provisionAINativeUser` (AINative
 * SSO first login). It did NOT hook `oauthLogin`, which is a THIRD live
 * self-serve signup path: `POST /api/v1/auth/oauth-login` (routes/v1/
 * authRoutes.js) creates a brand-new OCS user via `User.create` for Google,
 * LinkedIn and GitHub sign-ups.
 *
 * Consequence without the hook: every social signup silently never reaches the
 * "OpenCapStack" Resend audience, so the separate-audience mechanism the owner
 * decided on (core#11494, 2026-12-05) leaks exactly the signups that don't go
 * through email/password or AINative SSO.
 *
 * Contract mirrored from #2241 (see tests/marketingAudienceSyncHooks.test.js):
 *   - sync fires exactly once when OAuth creates a NEW user
 *   - sync does NOT fire for a returning OAuth user (plain social login)
 *   - sync does NOT fire when the OAuth flow fails before account creation
 *   - a sync failure never affects the login response (fire-and-forget)
 */

// Environment must be set before any module is required (repo convention,
// mirrors tests/unit/controllers/authController.oauth.test.js).
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';

const mockVerifyIdToken = jest.fn();

jest.mock('../services/marketingAudienceService', () => ({
  upsertContact: jest.fn().mockResolvedValue({ ok: true }),
  getConfig: jest.fn(() => ({ configured: true }))
}));

jest.mock('../models/User', () => ({
  findOne: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn()
}));

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn(() => ({ verifyIdToken: mockVerifyIdToken }))
}));

jest.mock('jsonwebtoken');
jest.mock('../utils/sanitizeUser');

const httpMocks = require('node-mocks-http');
const jwt = require('jsonwebtoken');
const { sanitizeUser } = require('../utils/sanitizeUser');

const marketingAudienceService = require('../services/marketingAudienceService');
const User = require('../models/User');
const authController = require('../controllers/authController');

// Flush pending microtasks so fire-and-forget sync settles before asserting.
const flush = () => new Promise((resolve) => setImmediate(resolve));

const NEW_GOOGLE_USER = {
  _id: 'oauth-new-1',
  userId: 'user_oauth_new_1',
  email: 'social.signup@example.com',
  firstName: 'Social',
  lastName: 'Signup',
  role: 'employee',
  status: 'active',
  password: 'hashed'
};

describe('audience sync on social OAuth signup (#2248)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.JWT_SECRET = 'test-jwt-secret';
    process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';

    jwt.sign.mockReturnValue('mock-jwt-token');
    sanitizeUser.mockImplementation((user) => {
      const { password, ...rest } = user;
      return rest;
    });

    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({
        email: 'social.signup@example.com',
        given_name: 'Social',
        family_name: 'Signup',
        sub: 'google-oauth-new-1'
      })
    });

    User.updateOne.mockResolvedValue({ modifiedCount: 1 });

    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  test('upsertContact is called exactly once when OAuth creates a NEW user', async () => {
    // No existing account -> oauthLogin takes the User.create branch.
    User.findOne.mockResolvedValue(null);
    User.create.mockResolvedValue(NEW_GOOGLE_USER);

    const req = httpMocks.createRequest();
    const res = httpMocks.createResponse();
    req.body = { provider: 'google', token: 'valid-google-token' };

    await authController.oauthLogin(req, res);
    await flush();

    expect(User.create).toHaveBeenCalledTimes(1);
    expect(marketingAudienceService.upsertContact).toHaveBeenCalledTimes(1);
    expect(marketingAudienceService.upsertContact).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'social.signup@example.com',
        firstName: 'Social',
        lastName: 'Signup'
      })
    );
  });

  test('is NOT called for a RETURNING OAuth user (plain social login)', async () => {
    // Existing account -> no User.create, so no new audience member.
    User.findOne.mockResolvedValue(NEW_GOOGLE_USER);

    const req = httpMocks.createRequest();
    const res = httpMocks.createResponse();
    req.body = { provider: 'google', token: 'valid-google-token' };

    await authController.oauthLogin(req, res);
    await flush();

    expect(User.create).not.toHaveBeenCalled();
    expect(marketingAudienceService.upsertContact).not.toHaveBeenCalled();
  });

  test('is NOT called when the OAuth token is rejected (no account created)', async () => {
    mockVerifyIdToken.mockRejectedValue(new Error('invalid token'));

    const req = httpMocks.createRequest();
    const res = httpMocks.createResponse();
    req.body = { provider: 'google', token: 'bad-token' };

    await authController.oauthLogin(req, res);
    await flush();

    expect(User.create).not.toHaveBeenCalled();
    expect(marketingAudienceService.upsertContact).not.toHaveBeenCalled();
  });

  test('OAuth login still succeeds (200) when the audience sync rejects', async () => {
    User.findOne.mockResolvedValue(null);
    User.create.mockResolvedValue(NEW_GOOGLE_USER);
    marketingAudienceService.upsertContact.mockRejectedValueOnce(new Error('resend down'));

    const req = httpMocks.createRequest();
    const res = httpMocks.createResponse();
    req.body = { provider: 'google', token: 'valid-google-token' };

    await authController.oauthLogin(req, res);
    await flush();

    // Marketing sync is best-effort: it must never degrade an auth response.
    expect(res.statusCode).toBe(200);
  });
});
