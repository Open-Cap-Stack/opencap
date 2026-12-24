/**
 * loginUser for an AINative-linked local account (core#12459 phase 1 blocker,
 * found in review of #2373).
 *
 * THE BUG: registerUser (this same PR) creates a local account with
 * authProvider:'ainative' and a RANDOM, locally-unusable password marker when
 * core's /register succeeds -- the real password lives on core's side.
 * loginUser (POST /auth/login, what the login form actually calls) only ever
 * did bcrypt.compare(password, user.password) against that local row. Since
 * the stored hash is random and never corresponds to any password the user
 * could type, EVERY account created through phase 1's sign-up flow got
 * "Invalid credentials" on login, permanently, with the exact password they
 * just chose.
 *
 * THE FIX: when the found user has authProvider:'ainative' and an
 * ainativeId, the password is verified against core's own
 * /api/v1/auth/login instead of the local bcrypt hash -- never falling back
 * to the local hash for these accounts. The id core returns MUST equal
 * user.ainativeId (anti-spoofing: without this check, authenticating as a
 * DIFFERENT AINative account that happens to reach this code path could be
 * accepted as this local user). A core 401 maps to the same generic
 * "Invalid credentials" OpenCapStack already uses (no information disclosed
 * about which half of the check is AINative-backed). Core being unreachable
 * answers 503, never silently falling through to the (meaningless) local
 * hash.
 */

jest.mock('../../../models/User', () => ({
  findOne: jest.fn(),
  updateLastLogin: jest.fn().mockResolvedValue({}),
  findOneAndUpdate: jest.fn().mockResolvedValue({}),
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
jest.mock('../../../services/analyticsService', () => ({
  trackLogin: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../../controllers/termsController', () => ({
  getTermsStatus: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../../services/emailService', () => ({
  sendPasswordReset: jest.fn().mockResolvedValue(true),
}));

const httpMocks = require('node-mocks-http');
const bcrypt = require('bcrypt');
const axios = require('axios');
const authController = require('../../../controllers/authController');
const User = require('../../../models/User');

jest.spyOn(bcrypt, 'compare');

describe('loginUser — an AINative-linked account verifies against core, never the local hash', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    process.env.JWT_SECRET = 'test-secret';
    process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
  });

  const ainativeLinkedUser = () => ({
    userId: 'local-1',
    email: 'jane@example.com',
    password: 'RANDOM_UNUSABLE_MARKER_HEX',
    authProvider: 'ainative',
    ainativeId: 'ainative-uuid-1',
    role: 'employee',
    permissions: [],
    status: 'active',
  });

  it('THE FIX: the CORRECT password (as checked by core, not the local hash) logs in successfully', async () => {
    req.body = { email: 'jane@example.com', password: 'the-real-password-the-user-chose' };
    User.findOne.mockResolvedValue(ainativeLinkedUser());
    axios.post.mockResolvedValue({ data: { access_token: 'core-token' } });
    axios.get.mockResolvedValue({ data: { id: 'ainative-uuid-1', email: 'jane@example.com' } });

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res._getData());
    expect(data).toHaveProperty('accessToken');
    // The local bcrypt hash must NEVER be consulted for this account.
    expect(bcrypt.compare).not.toHaveBeenCalled();
  });

  it('a core 401 (wrong password) maps to the SAME generic "Invalid credentials" as a local-account failure', async () => {
    req.body = { email: 'jane@example.com', password: 'wrong-password' };
    User.findOne.mockResolvedValue(ainativeLinkedUser());
    const unauthorized = new Error('Unauthorized');
    unauthorized.response = { status: 401 };
    axios.post.mockRejectedValue(unauthorized);

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(401);
    const data = JSON.parse(res._getData());
    expect(data.message).toBe('Invalid credentials');
  });

  // Review: core's POST /api/v1/auth/login returns 403 with
  // error_code:"AUTH_EMAIL_NOT_VERIFIED" when the password is CORRECT but
  // the email is not yet verified -- confirmed against core's real
  // endpoints/auth.py. Before this fix every core error with a response
  // collapsed to the same "Invalid credentials" 401, which is wrong here:
  // the password was right. Since a fresh phase-1 signup is unverified by
  // default, this was the status EVERY new account's first login attempt
  // actually hit.
  it('core 403 AUTH_EMAIL_NOT_VERIFIED (correct password, unverified email) maps to 403 with a verify-email message and code, not "Invalid credentials"', async () => {
    req.body = { email: 'jane@example.com', password: 'the-real-password' };
    User.findOne.mockResolvedValue(ainativeLinkedUser());
    const unverified = new Error('Forbidden');
    unverified.response = {
      status: 403,
      data: { detail: 'Please verify your email before logging in.', error_code: 'AUTH_EMAIL_NOT_VERIFIED' },
    };
    axios.post.mockRejectedValue(unverified);

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(403);
    const data = JSON.parse(res._getData());
    expect(data.message).toMatch(/verify your email/i);
    expect(data.code).toBe('EMAIL_NOT_VERIFIED');
  });

  it('a core 403 for any OTHER reason still maps to the generic "Invalid credentials" (only AUTH_EMAIL_NOT_VERIFIED gets special handling)', async () => {
    req.body = { email: 'jane@example.com', password: 'wrong' };
    User.findOne.mockResolvedValue(ainativeLinkedUser());
    const otherForbidden = new Error('Forbidden');
    otherForbidden.response = { status: 403, data: { detail: 'Some other reason', error_code: 'SOMETHING_ELSE' } };
    axios.post.mockRejectedValue(otherForbidden);

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(401);
    const data = JSON.parse(res._getData());
    expect(data.message).toBe('Invalid credentials');
  });

  it('core 429 (rate limited) maps to 429, not "Invalid credentials" -- a rate limit is not a wrong password', async () => {
    req.body = { email: 'jane@example.com', password: 'anything' };
    User.findOne.mockResolvedValue(ainativeLinkedUser());
    const tooMany = new Error('Too Many Requests');
    tooMany.response = { status: 429, data: {} };
    axios.post.mockRejectedValue(tooMany);

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(429);
  });

  it('core 5xx (with a response) maps to 503, not "Invalid credentials" -- a server error is not a wrong password', async () => {
    req.body = { email: 'jane@example.com', password: 'anything' };
    User.findOne.mockResolvedValue(ainativeLinkedUser());
    const serverError = new Error('Internal Server Error');
    serverError.response = { status: 500, data: {} };
    axios.post.mockRejectedValue(serverError);

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(503);
  });

  it('core unavailable answers 503, NEVER falling back to the local (meaningless) hash', async () => {
    req.body = { email: 'jane@example.com', password: 'anything' };
    User.findOne.mockResolvedValue(ainativeLinkedUser());
    axios.post.mockRejectedValue(new Error('timeout of 10000ms exceeded'));

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(503);
    expect(bcrypt.compare).not.toHaveBeenCalled();
  });

  it('ANTI-SPOOFING: if core returns a DIFFERENT user id than user.ainativeId, the login is refused, not accepted', async () => {
    req.body = { email: 'jane@example.com', password: 'some-password' };
    User.findOne.mockResolvedValue(ainativeLinkedUser()); // ainativeId: 'ainative-uuid-1'
    axios.post.mockResolvedValue({ data: { access_token: 'core-token' } });
    // Core authenticated SOME AINative account with this email/password, but
    // it is not the SAME AINative identity this local row is linked to.
    axios.get.mockResolvedValue({ data: { id: 'a-completely-different-ainative-id', email: 'jane@example.com' } });

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(401);
    const data = JSON.parse(res._getData());
    expect(data.message).toBe('Invalid credentials');
  });

  it('ANTI-SPOOFING LOG: the identity-mismatch log does not include the email address', async () => {
    req.body = { email: 'jane@example.com', password: 'some-password' };
    User.findOne.mockResolvedValue(ainativeLinkedUser());
    axios.post.mockResolvedValue({ data: { access_token: 'core-token' } });
    axios.get.mockResolvedValue({ data: { id: 'a-completely-different-ainative-id', email: 'jane@example.com' } });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await authController.loginUser(req, res);

    const loggedMismatch = errorSpy.mock.calls.find((call) =>
      call.some((arg) => typeof arg === 'string' && arg.includes('identity mismatch'))
    );
    expect(loggedMismatch).toBeDefined();
    expect(loggedMismatch.join(' ')).not.toContain('jane@example.com');
    errorSpy.mockRestore();
  });

  it('a LOCAL (non-ainative) account is completely unaffected -- still checked via bcrypt, never calls core', async () => {
    req.body = { email: 'local@example.com', password: 'Password123!' };
    User.findOne.mockResolvedValue({
      userId: 'local-2', email: 'local@example.com', password: 'hashed_password',
      role: 'employee', permissions: [], status: 'active',
      // no authProvider / ainativeId at all
    });
    bcrypt.compare.mockResolvedValue(true);

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(200);
    expect(bcrypt.compare).toHaveBeenCalledWith('Password123!', 'hashed_password');
    expect(axios.post).not.toHaveBeenCalled();
  });

  // Review: "OpenCap's verified state must follow core's at sign-in." A
  // fresh phase-1 signup stores status:'pending' locally because core had
  // not yet verified the email at SIGNUP time -- but core's own
  // /api/v1/auth/login (checked above) is the live, current gate for an
  // ainative-linked account, and it just answered 200. The STALE local
  // 'pending' snapshot must not override a login core itself just allowed;
  // the old behavior (asserted by the test this replaces) would have
  // permanently blocked every phase-1 account that verified through core
  // post-signup, since nothing else in OpenCapStack ever flips the local
  // status once registerUser sets it.
  it('a successful core login OVERRIDES a stale local status:"pending" -- core is the live gate for this account type, not the signup-time snapshot', async () => {
    req.body = { email: 'jane@example.com', password: 'the-real-password' };
    User.findOne.mockResolvedValue({ ...ainativeLinkedUser(), status: 'pending', emailVerified: false });
    axios.post.mockResolvedValue({ data: { access_token: 'core-token' } });
    axios.get.mockResolvedValue({ data: { id: 'ainative-uuid-1', email: 'jane@example.com' } });

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res._getData());
    expect(data).toHaveProperty('accessToken');
  });

  it('the local status/emailVerified are updated to active/true once core confirms this login (follow core at sign-in)', async () => {
    req.body = { email: 'jane@example.com', password: 'the-real-password' };
    User.findOne.mockResolvedValue({ ...ainativeLinkedUser(), status: 'pending', emailVerified: false });
    axios.post.mockResolvedValue({ data: { access_token: 'core-token' } });
    axios.get.mockResolvedValue({ data: { id: 'ainative-uuid-1', email: 'jane@example.com' } });

    await authController.loginUser(req, res);

    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'local-1' }),
      expect.objectContaining({ status: 'active', emailVerified: true })
    );
  });

  it('inactive/suspended still blocks an ainative-linked account even after a successful core check (unaffected by this change)', async () => {
    req.body = { email: 'jane@example.com', password: 'the-real-password' };
    User.findOne.mockResolvedValue({ ...ainativeLinkedUser(), status: 'suspended' });
    axios.post.mockResolvedValue({ data: { access_token: 'core-token' } });
    axios.get.mockResolvedValue({ data: { id: 'ainative-uuid-1', email: 'jane@example.com' } });

    await authController.loginUser(req, res);

    expect(res.statusCode).toBe(403);
    const data = JSON.parse(res._getData());
    expect(data.code).toBe('ACCOUNT_NOT_ACTIVE');
  });

  it('THE BUG THIS AVOIDS: a successful core login must NEVER silently reactivate a suspended account\'s status', async () => {
    req.body = { email: 'jane@example.com', password: 'the-real-password' };
    User.findOne.mockResolvedValue({ ...ainativeLinkedUser(), status: 'suspended', emailVerified: false });
    axios.post.mockResolvedValue({ data: { access_token: 'core-token' } });
    axios.get.mockResolvedValue({ data: { id: 'ainative-uuid-1', email: 'jane@example.com' } });

    await authController.loginUser(req, res);

    // emailVerified may legitimately flip (core just proved it), but status
    // must never be written back to 'active' for a suspended account.
    if (User.findOneAndUpdate.mock.calls.length > 0) {
      const [, update] = User.findOneAndUpdate.mock.calls[0];
      expect(update.status).not.toBe('active');
    }
  });
});

describe('requestPasswordReset / resetPassword — an AINative-linked account has no local password to reset', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    process.env.JWT_SECRET = 'test-secret';
    process.env.JWT_RESET_SECRET = 'test-reset-secret';
  });

  const ainativeLinkedUser = () => ({
    userId: 'local-1',
    email: 'jane@example.com',
    password: 'RANDOM_UNUSABLE_MARKER_HEX',
    authProvider: 'ainative',
    ainativeId: 'ainative-uuid-1',
  });

  it('requestPasswordReset: calls core\'s /forgot-password for an ainative-linked account instead of minting a useless local token', async () => {
    req.body = { email: 'jane@example.com' };
    User.findOne.mockResolvedValue(ainativeLinkedUser());
    axios.post.mockResolvedValue({ data: { message: 'If the email exists, a password reset link has been sent' } });

    await authController.requestPasswordReset(req, res);

    expect(axios.post).toHaveBeenCalledWith(
      expect.stringContaining('/forgot-password'),
      expect.objectContaining({ email: 'jane@example.com' }),
      expect.anything()
    );
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res._getData());
    expect(data.message).toBe('If an account exists with that email, a password reset link has been sent');
    // The real bug this avoids: writing a passwordResetToken/jti that would
    // let someone set a LOCAL password nobody ever checks (loginUser never
    // consults it for this account).
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('requestPasswordReset: if core\'s /forgot-password call fails, still answers the SAME generic 200 (never discloses a failure to the caller), and logs without the email address', async () => {
    req.body = { email: 'jane@example.com' };
    User.findOne.mockResolvedValue(ainativeLinkedUser());
    axios.post.mockRejectedValue(new Error('core unreachable'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await authController.requestPasswordReset(req, res);

    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res._getData());
    expect(data.message).toBe('If an account exists with that email, a password reset link has been sent');
    const loggedCalls = errorSpy.mock.calls.flat().filter((arg) => typeof arg === 'string');
    expect(loggedCalls.some((s) => s.includes('jane@example.com'))).toBe(false);
    errorSpy.mockRestore();
  });

  it('requestPasswordReset: a genuinely local account is completely unaffected -- still mints a token and emails it', async () => {
    req.body = { email: 'local@example.com' };
    User.findOne.mockResolvedValue({ userId: 'local-2', email: 'local@example.com' });
    User.findOneAndUpdate.mockResolvedValue({});

    await authController.requestPasswordReset(req, res);

    expect(res.statusCode).toBe(200);
    expect(User.findOneAndUpdate).toHaveBeenCalled();
  });

  it('resetPassword: defensively refuses even a well-formed reset token if the user it names is ainative-linked (never happens via the normal flow, but must not silently set an unchecked password)', async () => {
    const jwt = require('jsonwebtoken');
    const forgedToken = jwt.sign(
      { userId: 'local-1', type: 'password_reset', jti: 'some-jti' },
      'test-reset-secret',
      { expiresIn: '24h' }
    );
    req.body = { token: forgedToken, password: 'NewPassword123!' };
    User.findOne.mockResolvedValue({ ...ainativeLinkedUser(), passwordResetToken: 'some-jti' });

    await authController.resetPassword(req, res);

    expect(res.statusCode).toBe(400);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
