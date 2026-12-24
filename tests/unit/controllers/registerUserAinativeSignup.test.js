/**
 * Phase 1 of core#12459: a new OpenCapStack sign-up also creates a real
 * AINative account, atomically from the caller's point of view.
 *
 * Confirmed against core's actual /register endpoint before writing this:
 *   - 201 on success, with `user.id` / `user.email` / `user.email_verified`
 *     in the TokenResponse body (confirmed in core's
 *     src/backend/app/api/v1/endpoints/auth.py and
 *     src/backend/app/zerodb/schemas/auth.py's UserResponse).
 *   - 409 "An account with this email already exists" on a duplicate.
 *   - `signup_source` is an accepted UserCreate field, and "opencapstack" is
 *     already in core's KNOWN_SIGNUP_SOURCES -- no core-side change needed.
 *
 * THE ORDERING THAT MATTERS: core's account is the FIRST write. The local
 * User row is only ever created after core visibly succeeds, so a failure on
 * core's side (409, 5xx, timeout) leaves NO local account at all -- never a
 * half-made one.
 */

jest.mock('../../../models/User', () => ({
  findOne: jest.fn(),
  create: jest.fn(),
  deleteOne: jest.fn(),
  findOneAndUpdate: jest.fn().mockResolvedValue({}),
  updateLastLogin: jest.fn().mockResolvedValue({}),
  getPermissionsForRole: jest.fn().mockReturnValue([]),
}));

jest.mock('../../../middleware/authMiddleware', () => ({
  blacklistToken: jest.fn().mockResolvedValue(true),
  isTokenBlacklisted: jest.fn().mockResolvedValue(false),
  authenticateToken: jest.fn((req, res, next) => next()),
  provisionAINativeUser: jest.fn(),
}));

jest.mock('axios');
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({ sendMail: jest.fn().mockResolvedValue(true) })),
}));
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: jest.fn() })),
}));
jest.mock('../../../services/emailService', () => ({
  sendWelcome: jest.fn().mockResolvedValue(true),
  sendEmailVerification: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../../services/analyticsService', () => ({
  trackSignup: jest.fn().mockResolvedValue(true),
  trackLogin: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../../services/marketingAudienceService', () => ({
  upsertContact: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('../../../controllers/termsController', () => ({
  getTermsStatus: jest.fn().mockResolvedValue({}),
  recordCurrentAcceptance: jest.fn().mockResolvedValue({}),
}));

const httpMocks = require('node-mocks-http');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const authController = require('../../../controllers/authController');
const User = require('../../../models/User');

jest.spyOn(bcrypt, 'hash');
jest.spyOn(jwt, 'sign');

describe('registerUser — AINative account creation (core#12459 phase 1)', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    process.env.JWT_SECRET = 'test-secret';
    process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
    process.env.NODE_ENV = 'development'; // matches existing suite: isDevelopment=true so no email gate
    bcrypt.hash.mockResolvedValue('hashed_password');
    User.findOne.mockResolvedValue(null);
  });

  const validBody = () => ({
    firstName: 'Jane',
    lastName: 'Doe',
    email: 'jane.doe@example.com',
    password: 'Password123!',
    confirmPassword: 'Password123!',
  });

  it('calls core\'s /register with signup_source=opencapstack BEFORE creating the local account', async () => {
    req.body = validBody();
    axios.post.mockResolvedValue({
      status: 201,
      data: { access_token: null, user: { id: 'ainative-uuid-new', email: 'jane.doe@example.com', email_verified: false } },
    });
    User.create.mockResolvedValue({ userId: 'jane.doe_abc123', email: 'jane.doe@example.com', firstName: 'Jane', lastName: 'Doe' });

    await authController.registerUser(req, res);

    expect(axios.post).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/auth/register'),
      expect.objectContaining({
        email: 'jane.doe@example.com',
        password: 'Password123!',
        signup_source: 'opencapstack',
      }),
      expect.anything()
    );

    // core's call must happen BEFORE the local account is created.
    const coreCallOrder = axios.post.mock.invocationCallOrder[0];
    const localCreateOrder = User.create.mock.invocationCallOrder[0];
    expect(coreCallOrder).toBeLessThan(localCreateOrder);
  });

  it('creates the local account with the AINative id core returned, linked (not self-assigned)', async () => {
    req.body = validBody();
    axios.post.mockResolvedValue({
      status: 201,
      data: { access_token: null, user: { id: 'ainative-uuid-new', email: 'jane.doe@example.com', email_verified: false } },
    });
    User.create.mockResolvedValue({ userId: 'jane.doe_abc123', email: 'jane.doe@example.com' });

    await authController.registerUser(req, res);

    expect(User.create).toHaveBeenCalledWith(
      expect.objectContaining({
        ainativeId: 'ainative-uuid-new',
        authProvider: 'ainative',
      })
    );
    // The OpenCapStack password field must NOT be the real password -- a
    // locally-unusable marker, same as provisionAINativeUser's existing
    // SSO-provisioned accounts.
    const [createArg] = User.create.mock.calls[0];
    expect(createArg.password).not.toBe('Password123!');
    expect(createArg.password).not.toBe('hashed_password'); // not even the LOCAL hash of the real password
  });

  it('THE CORE GUARANTEE: a 409 from core means NO local account is created, and the user is routed to sign in with AINative', async () => {
    req.body = validBody();
    const conflictError = new Error('Conflict');
    conflictError.response = { status: 409, data: { message: 'An account with this email already exists' } };
    axios.post.mockRejectedValue(conflictError);

    await authController.registerUser(req, res);

    expect(User.create).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
    const data = JSON.parse(res._getData());
    expect(data.message).toMatch(/sign in with AINative/i);
  });

  it('THE CORE GUARANTEE: a core 5xx/timeout fails the WHOLE signup, with no local account, and a retryable message', async () => {
    req.body = validBody();
    axios.post.mockRejectedValue(new Error('timeout of 10000ms exceeded'));

    await authController.registerUser(req, res);

    expect(User.create).not.toHaveBeenCalled();
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    const data = JSON.parse(res._getData());
    expect(data.message).toMatch(/try again/i);
  });

  it('a core 5xx response (not a network error) is handled the same way -- no local account, retryable', async () => {
    req.body = validBody();
    const serverError = new Error('Internal Server Error');
    serverError.response = { status: 503, data: {} };
    axios.post.mockRejectedValue(serverError);

    await authController.registerUser(req, res);

    expect(User.create).not.toHaveBeenCalled();
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
  });

  it('local validation (password strength, existing user) still runs BEFORE ever calling core', async () => {
    req.body = { ...validBody(), password: 'weak' };

    await authController.registerUser(req, res);

    expect(axios.post).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });

  it('an existing LOCAL user still short-circuits before core is ever called', async () => {
    req.body = validBody();
    User.findOne.mockResolvedValue({ _id: 'existing-local-user' });

    await authController.registerUser(req, res);

    expect(axios.post).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });

  // Review: if core itself sends the new user a verification email as part
  // of its own /register call (the normal case, when core's own
  // email_verified is false), OpenCapStack must NOT also send its own --
  // the user would otherwise get two different verification emails from
  // two different senders, one of which (OpenCapStack's) points at a link
  // that does not even correspond to the real, core-owned verification
  // state this account actually uses.
  it('does NOT send OpenCapStack\'s own verification email for an ainative-linked account (core already sent its own)', async () => {
    const emailService = require('../../../services/emailService');
    req.body = validBody();
    axios.post.mockResolvedValue({
      status: 201,
      data: { access_token: null, user: { id: 'ainative-uuid-new', email: 'jane.doe@example.com', email_verified: false } },
    });
    User.create.mockResolvedValue({ userId: 'jane.doe_abc123', email: 'jane.doe@example.com', firstName: 'Jane', authProvider: 'ainative', ainativeId: 'ainative-uuid-new', status: 'pending' });

    await authController.registerUser(req, res);

    expect(emailService.sendEmailVerification).not.toHaveBeenCalled();
  });

  it('still skips its own verification email when requireVerification is false for another reason (e.g. core already reports email_verified:true) -- unaffected by this change, just confirming it was already a no-op there', async () => {
    const emailService = require('../../../services/emailService');
    req.body = validBody();
    axios.post.mockResolvedValue({
      status: 201,
      data: { access_token: null, user: { id: 'ainative-uuid-verified', email: 'jane.doe@example.com', email_verified: true } },
    });
    User.create.mockResolvedValue({ userId: 'jane.doe_ghi789', email: 'jane.doe@example.com', firstName: 'Jane', authProvider: 'ainative', ainativeId: 'ainative-uuid-verified', status: 'active' });

    await authController.registerUser(req, res);

    expect(emailService.sendEmailVerification).not.toHaveBeenCalled();
  });

  // core#12459 phase 1 blocker, found in review of #2373: registerUser
  // created an ainative-linked local account with a random, unusable local
  // password, but loginUser only ever checked the LOCAL hash -- so every
  // account created this way could never log in with the password it just
  // chose. This test exercises the full real flow end to end: sign up,
  // then log in with that EXACT password, using the SAME local User row
  // registerUser produced (not a fresh mock per step) so a regression in
  // either function shows up here.
  it('END TO END: sign up, then log in with the SAME password, succeeds', async () => {
    req.body = validBody();
    axios.post.mockResolvedValueOnce({
      status: 201,
      data: { access_token: null, user: { id: 'ainative-uuid-new', email: 'jane.doe@example.com', email_verified: true } },
    });

    let storedUser;
    User.create.mockImplementation(async (data) => {
      storedUser = { ...data, userId: 'jane.doe_abc123' };
      return storedUser;
    });

    await authController.registerUser(req, res);
    expect(res.statusCode).toBe(201);
    expect(storedUser.authProvider).toBe('ainative');
    expect(storedUser.ainativeId).toBe('ainative-uuid-new');
    expect(storedUser.status).toBe('active'); // email_verified:true from core, isDevelopment -- no gate either side

    // Now log in with the EXACT password just used to sign up.
    const loginReq = httpMocks.createRequest();
    const loginRes = httpMocks.createResponse();
    loginReq.body = { email: 'jane.doe@example.com', password: 'Password123!' };
    User.findOne.mockResolvedValue(storedUser); // the SAME row registerUser created
    axios.post.mockResolvedValueOnce({ data: { access_token: 'core-login-token' } });
    axios.get.mockResolvedValueOnce({ data: { id: 'ainative-uuid-new', email: 'jane.doe@example.com' } });

    await authController.loginUser(loginReq, loginRes);

    expect(loginRes.statusCode).toBe(200);
    const loginData = JSON.parse(loginRes._getData());
    expect(loginData).toHaveProperty('accessToken');
  });
});
