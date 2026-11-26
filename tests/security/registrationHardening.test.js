/**
 * Issue #851 — public self-registration hardening
 *
 * Covers the three properties that combined into a live privilege-escalation path:
 *   1. the caller chose their own role (defaulting to 'founder')
 *   2. no company was required
 *   3. the account was active immediately, with no proven mailbox
 *
 * and the two regressions a naive fix would cause:
 *   4. existing real accounts must stay usable (grandfathering)
 *   5. a signup must never be stranded 'pending' when mail cannot be delivered
 */

jest.mock('../../models/User', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  updateLastLogin: jest.fn().mockResolvedValue({})
}));

jest.mock('../../middleware/authMiddleware', () => ({
  blacklistToken: jest.fn().mockResolvedValue(true),
  isTokenBlacklisted: jest.fn().mockResolvedValue(false),
  authenticateToken: jest.fn((req, res, next) => next()),
  provisionAINativeUser: jest.fn()
}));

jest.mock('../../services/emailService', () => ({
  sendEmailVerification: jest.fn().mockResolvedValue(true),
  sendWelcome: jest.fn().mockResolvedValue(true)
}));

jest.mock('../../services/analyticsService', () => ({
  trackSignup: jest.fn().mockResolvedValue(true),
  trackLogin: jest.fn().mockResolvedValue(true)
}));

jest.mock('axios');

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: jest.fn() }))
}));

const httpMocks = require('node-mocks-http');
const authController = require('../../controllers/authController');
const User = require('../../models/User');
const emailService = require('../../services/emailService');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const VALID_BODY = {
  firstName: 'Ada',
  lastName: 'Lovelace',
  email: 'ada@example.com',
  password: 'Password123!',
  confirmPassword: 'Password123!'
};

describe('Issue #851 — registration hardening', () => {
  let req, res;
  const originalEnv = { ...process.env };

  // Echo back whatever the controller asked to persist, so assertions can read
  // the stored shape rather than guessing it.
  const echoCreate = (overrides = {}) =>
    User.create.mockImplementation(async (data) => ({
      ...data,
      _id: 'user_new',
      userId: data.userId || 'user_new',
      permissions: [],
      ...overrides
    }));

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    process.env.JWT_SECRET = 'test-secret';
    process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
    process.env.JWT_VERIFICATION_SECRET = 'test-verification-secret';
    process.env.NODE_ENV = 'production';
    process.env.RESEND_API_KEY = 'test-resend-key';
    delete process.env.ACCOUNTANT_INVITE_CODE;
    jest.spyOn(bcrypt, 'hash').mockResolvedValue('hashed_password');
    User.findOne.mockResolvedValue(null);
    echoCreate();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  const body = () => JSON.parse(res._getData());

  // ───────────────────────────────────────────────────────────────────────────
  // 1. Self-chosen role
  // ───────────────────────────────────────────────────────────────────────────
  describe('role assignment', () => {
    it('assigns the least-privileged role when no role is requested', async () => {
      req.body = { ...VALID_BODY };
      await authController.registerUser(req, res);

      expect(res.statusCode).toBe(201);
      expect(User.create).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'investor' })
      );
    });

    it('ignores a requested founder role rather than granting it', async () => {
      req.body = { ...VALID_BODY, role: 'founder' };
      await authController.registerUser(req, res);

      expect(res.statusCode).toBe(201);
      expect(User.create).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'investor' })
      );
      expect(User.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ role: 'founder' })
      );
      expect(body().user.role).toBe('investor');
    });

    // The whole point of #851: 'founder' passes the hasRole() gate on equity,
    // valuation, report, export, search, SPV and board routes.
    it.each(['founder', 'admin', 'super_admin', 'manager', 'employee', 'client', 'service_provider'])(
      'does not grant a self-requested "%s" role',
      async (requestedRole) => {
        req.body = { ...VALID_BODY, role: requestedRole };
        await authController.registerUser(req, res);

        expect(res.statusCode).toBe(201);
        const persisted = User.create.mock.calls[0][0];
        expect(persisted.role).toBe('investor');
      }
    );

    it('still honours the accountant path when the invite code matches', async () => {
      process.env.ACCOUNTANT_INVITE_CODE = 'secret-code';
      req.body = { ...VALID_BODY, role: 'accountant', accountantInviteCode: 'secret-code' };
      await authController.registerUser(req, res);

      expect(res.statusCode).toBe(201);
      expect(User.create).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'accountant' })
      );
    });

    it('rejects the accountant path when the invite code is wrong', async () => {
      process.env.ACCOUNTANT_INVITE_CODE = 'secret-code';
      req.body = { ...VALID_BODY, role: 'accountant', accountantInviteCode: 'guessed' };
      await authController.registerUser(req, res);

      expect(res.statusCode).toBe(403);
      expect(User.create).not.toHaveBeenCalled();
    });

    it('rejects the accountant path when no invite code is configured at all', async () => {
      req.body = { ...VALID_BODY, role: 'accountant', accountantInviteCode: 'anything' };
      await authController.registerUser(req, res);

      expect(res.statusCode).toBe(403);
      expect(User.create).not.toHaveBeenCalled();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. Activation gated on a provable mailbox
  // ───────────────────────────────────────────────────────────────────────────
  describe('email verification gate', () => {
    it('creates the account pending and unverified when mail can be sent', async () => {
      req.body = { ...VALID_BODY };
      await authController.registerUser(req, res);

      expect(User.create).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'pending', emailVerified: false })
      );
    });

    it('issues no token for a pending account', async () => {
      req.body = { ...VALID_BODY };
      await authController.registerUser(req, res);

      const data = body();
      expect(data.token).toBeNull();
      expect(data.ainativeToken).toBeNull();
      expect(data.emailVerificationRequired).toBe(true);
      expect(data.message).toMatch(/verify your account/i);
    });

    it('sends the verification email before responding', async () => {
      req.body = { ...VALID_BODY };
      await authController.registerUser(req, res);

      expect(emailService.sendEmailVerification).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'ada@example.com' })
      );
      expect(body().verificationEmailSent).toBe(true);
    });

    it('no longer persists a second, never-read random verification token', async () => {
      req.body = { ...VALID_BODY };
      await authController.registerUser(req, res);

      const persisted = User.create.mock.calls[0][0];
      expect(persisted.verificationToken).toBeUndefined();
      expect(persisted.verificationTokenExpires).toBeUndefined();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5. Never strand a signup when mail cannot be delivered
  // ───────────────────────────────────────────────────────────────────────────
  describe('availability fallbacks', () => {
    it('activates immediately when no mail credential is configured', async () => {
      delete process.env.RESEND_API_KEY;
      delete process.env.EMAIL_PASS;
      req.body = { ...VALID_BODY };
      await authController.registerUser(req, res);

      expect(User.create).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'active', emailVerified: true })
      );
      const data = body();
      expect(data.emailVerificationRequired).toBe(false);
      expect(typeof data.token).toBe('string');
    });

    it('activates the account when the verification send throws', async () => {
      emailService.sendEmailVerification.mockRejectedValueOnce(new Error('550 recipient rejected'));
      User.findOneAndUpdate.mockResolvedValue({ status: 'active', emailVerified: true });
      req.body = { ...VALID_BODY };
      await authController.registerUser(req, res);

      // The account must not be left unreachable.
      expect(User.findOneAndUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 'active', emailVerified: true }),
        expect.anything()
      );
      const data = body();
      expect(data.verificationEmailSent).toBe(false);
      expect(typeof data.token).toBe('string');
    });

    // Double failure: the send fails AND the recovery write fails too. The
    // request must still return 201 rather than a 500 — the account exists, so
    // reporting an error would leave the caller unable to tell what happened.
    it('still returns 201 when both the send and the recovery write fail', async () => {
      emailService.sendEmailVerification.mockRejectedValueOnce(new Error('smtp down'));
      User.findOneAndUpdate.mockRejectedValueOnce(new Error('zerodb unavailable'));
      req.body = { ...VALID_BODY };
      await authController.registerUser(req, res);

      expect(res.statusCode).toBe(201);
      const data = body();
      expect(data.verificationEmailSent).toBe(false);
      // Could not be activated, so it stays pending and gets no token.
      expect(data.emailVerificationRequired).toBe(true);
      expect(data.token).toBeNull();
    });

    it('does not gate registration in development', async () => {
      process.env.NODE_ENV = 'development';
      req.body = { ...VALID_BODY };
      await authController.registerUser(req, res);

      expect(User.create).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'active', emailVerified: true })
      );
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Verification token round-trip — the asymmetric-secret bug
  // ───────────────────────────────────────────────────────────────────────────
  describe('verifyEmail', () => {
    const signWith = (secret) =>
      jwt.sign({ userId: 'user_new' }, secret, { expiresIn: '24h' });

    it('accepts a token signed by the sender and activates the account', async () => {
      User.findOne.mockResolvedValue({
        userId: 'user_new', _id: 'user_new', email: 'ada@example.com',
        status: 'pending', emailVerified: false
      });
      User.findOneAndUpdate.mockResolvedValue({ status: 'active', emailVerified: true });
      req.params = { token: signWith(process.env.JWT_VERIFICATION_SECRET) };

      await authController.verifyEmail(req, res);

      expect(res.statusCode).toBe(200);
      expect(User.findOneAndUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ emailVerified: true, status: 'active' }),
        expect.anything()
      );
    });

    // Regression guard for the real production failure: JWT_VERIFICATION_SECRET
    // is unset, the signer fell back to JWT_SECRET, and the verifier did not —
    // so jwt.verify ran against `undefined` and every link returned 400.
    it('verifies tokens when only JWT_SECRET is configured', async () => {
      delete process.env.JWT_VERIFICATION_SECRET;
      User.findOne.mockResolvedValue({
        userId: 'user_new', _id: 'user_new', email: 'ada@example.com',
        status: 'pending', emailVerified: false
      });
      User.findOneAndUpdate.mockResolvedValue({ status: 'active', emailVerified: true });
      req.params = { token: signWith(process.env.JWT_SECRET) };

      await authController.verifyEmail(req, res);

      expect(res.statusCode).toBe(200);
    });

    it('rejects a token signed with an unrelated secret', async () => {
      req.params = { token: signWith('attacker-secret') };
      await authController.verifyEmail(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('rejects an expired token', async () => {
      req.params = {
        token: jwt.sign({ userId: 'user_new' }, process.env.JWT_VERIFICATION_SECRET, { expiresIn: '-1s' })
      };
      await authController.verifyEmail(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('rejects a missing token', async () => {
      req.params = {};
      await authController.verifyEmail(req, res);
      expect(res.statusCode).toBe(400);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Access before vs after verification, and 4. grandfathering
  // ───────────────────────────────────────────────────────────────────────────
  describe('login gate', () => {
    beforeEach(() => {
      jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);
    });

    it('blocks login for a pending (unverified) account', async () => {
      User.findOne.mockResolvedValue({
        userId: 'u1', email: 'ada@example.com', password: 'hashed',
        status: 'pending', emailVerified: false, role: 'investor'
      });
      req.body = { email: 'ada@example.com', password: 'Password123!' };
      await authController.loginUser(req, res);

      expect(res.statusCode).toBe(401);
      expect(body().code).toBe('EMAIL_NOT_VERIFIED');
      expect(body().accessToken).toBeUndefined();
    });

    it('allows login once the account is verified and active', async () => {
      User.findOne.mockResolvedValue({
        userId: 'u1', email: 'ada@example.com', password: 'hashed',
        status: 'active', emailVerified: true, role: 'investor'
      });
      req.body = { email: 'ada@example.com', password: 'Password123!' };
      await authController.loginUser(req, res);

      expect(res.statusCode).toBe(200);
      expect(typeof body().accessToken).toBe('string');
    });

    // Grandfathering: a pre-#851 account has no emailVerified field at all.
    // It is active, so it must keep working — the gate keys off status.
    it('allows login for a grandfathered account with no emailVerified field', async () => {
      User.findOne.mockResolvedValue({
        userId: 'toby', email: 'toby@opencapstack.com', password: 'hashed',
        status: 'active', role: 'super_admin'
        // emailVerified intentionally absent
      });
      req.body = { email: 'toby@opencapstack.com', password: 'Password123!' };
      await authController.loginUser(req, res);

      expect(res.statusCode).toBe(200);
      expect(typeof body().accessToken).toBe('string');
    });

    // Smaller finding in #851: a deactivated account used to get a 200 + token,
    // even though every subsequent API call returned 403.
    it.each(['inactive', 'suspended'])('refuses a token to a "%s" account', async (status) => {
      User.findOne.mockResolvedValue({
        userId: 'u1', email: 'ada@example.com', password: 'hashed',
        status, emailVerified: true, role: 'investor'
      });
      req.body = { email: 'ada@example.com', password: 'Password123!' };
      await authController.loginUser(req, res);

      expect(res.statusCode).toBe(403);
      expect(body().code).toBe('ACCOUNT_NOT_ACTIVE');
      expect(body().accessToken).toBeUndefined();
    });
  });
});
