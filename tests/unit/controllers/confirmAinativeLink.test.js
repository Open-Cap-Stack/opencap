/**
 * Account-linking proof endpoints (issue #2369).
 *
 * provisionAINativeUser now refuses to sign in or touch a local password
 * account solely because its email matches an AINative login (see
 * tests/unit/middleware/provisionAINativeUser.linkProof.test.js for that
 * fix). These two endpoints are the other half: a real way for the account
 * owner to opt INTO linking, by proving control of the local account first.
 *
 * requestAinativeLinkToken: given the pending-link token from the OAuth
 * redirect, emails a one-time confirmation link to the candidate account's
 * own address (never a client-supplied address) -- mirrors
 * requestPasswordReset's shape exactly.
 *
 * confirmAinativeLink: given the pending-link token plus EITHER the
 * account's current password OR the emailed one-time token, re-derives the
 * candidate account server-side (never trusts a client-supplied id) and
 * only then performs the link write.
 */

jest.mock('../../../models/User', () => ({
  findOne: jest.fn(),
  findByEmail: jest.fn(),
  findByAinativeId: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));

jest.mock('../../../middleware/authMiddleware', () => ({
  blacklistToken: jest.fn().mockResolvedValue(true),
  isTokenBlacklisted: jest.fn().mockResolvedValue(false),
  authenticateToken: jest.fn((req, res, next) => next()),
  provisionAINativeUser: jest.fn(),
}));

jest.mock('../../../services/emailService', () => ({
  sendAinativeLinkConfirmation: jest.fn().mockResolvedValue(true),
}));

jest.mock('axios');
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({ sendMail: jest.fn().mockResolvedValue(true) })),
}));
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: jest.fn() })),
}));

const httpMocks = require('node-mocks-http');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const authController = require('../../../controllers/authController');
const User = require('../../../models/User');
const emailService = require('../../../services/emailService');

jest.spyOn(jwt, 'verify');
jest.spyOn(jwt, 'sign');
jest.spyOn(bcrypt, 'compare');

describe('Account-linking proof endpoints (#2369)', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    process.env.JWT_SECRET = 'test-secret';
  });

  const validPendingToken = () => jwt.sign(
    { ainativeUserId: 'ainative-uuid-1', email: 'shared@example.com', type: 'ainative_link_pending' },
    process.env.JWT_SECRET,
    { expiresIn: '10m' }
  );

  describe('requestAinativeLinkToken', () => {
    it('emails the confirmation link to the CANDIDATE ACCOUNT\'S own email, never a client-supplied address', async () => {
      req.body = { pendingToken: validPendingToken() };
      User.findByEmail.mockResolvedValue({
        userId: 'local-victim',
        email: 'shared@example.com',
        authProvider: 'jwt',
      });
      User.findOneAndUpdate.mockResolvedValue({ userId: 'local-victim' });

      await authController.requestAinativeLinkToken(req, res);

      expect(res.statusCode).toBe(200);
      expect(emailService.sendAinativeLinkConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'shared@example.com' })
      );
    });

    it('returns 400 for an invalid or expired pending token', async () => {
      req.body = { pendingToken: 'garbage' };
      await authController.requestAinativeLinkToken(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('returns 200 even when no candidate account exists (no enumeration), without sending email', async () => {
      req.body = { pendingToken: validPendingToken() };
      User.findByEmail.mockResolvedValue(null);

      await authController.requestAinativeLinkToken(req, res);

      expect(res.statusCode).toBe(200);
      expect(emailService.sendAinativeLinkConfirmation).not.toHaveBeenCalled();
    });
  });

  describe('confirmAinativeLink', () => {
    it('THE CORE GUARANTEE: links successfully when the CORRECT password for the candidate account is supplied', async () => {
      req.body = { pendingToken: validPendingToken(), password: 'correct-password' };
      User.findByEmail.mockResolvedValue({
        userId: 'local-victim',
        email: 'shared@example.com',
        authProvider: 'jwt',
        password: '$2b$10$hashedvalue',
      });
      bcrypt.compare.mockResolvedValue(true);
      User.findOneAndUpdate.mockResolvedValue({ userId: 'local-victim', ainativeId: 'ainative-uuid-1' });

      await authController.confirmAinativeLink(req, res);

      expect(res.statusCode).toBe(200);
      expect(User.findOneAndUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'local-victim' }),
        expect.objectContaining({ ainativeId: 'ainative-uuid-1', authProvider: 'ainative' }),
        expect.anything()
      );
    });

    it('THE VULNERABILITY GUARD: refuses to link when the supplied password is WRONG', async () => {
      req.body = { pendingToken: validPendingToken(), password: 'wrong-password' };
      User.findByEmail.mockResolvedValue({
        userId: 'local-victim',
        email: 'shared@example.com',
        authProvider: 'jwt',
        password: '$2b$10$hashedvalue',
      });
      bcrypt.compare.mockResolvedValue(false);

      await authController.confirmAinativeLink(req, res);

      expect(res.statusCode).toBe(401);
      expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    });

    const realConfirmToken = (jti) => jwt.sign(
      { email: 'shared@example.com', type: 'ainative_link_confirm', jti },
      process.env.JWT_SECRET,
      { expiresIn: '10m' }
    );

    it('links successfully with a valid one-time EMAILED token instead of a password', async () => {
      const linkJti = 'link-jti-1';
      req.body = { pendingToken: validPendingToken(), confirmToken: realConfirmToken(linkJti) };
      User.findByEmail.mockResolvedValue({
        userId: 'local-victim',
        email: 'shared@example.com',
        authProvider: 'jwt',
        ainativeLinkToken: linkJti,
      });
      User.findOneAndUpdate.mockResolvedValue({ userId: 'local-victim', ainativeId: 'ainative-uuid-1' });

      await authController.confirmAinativeLink(req, res);

      expect(res.statusCode).toBe(200);
    });

    it('rejects a consumed or mismatched emailed token (single-use)', async () => {
      req.body = { pendingToken: validPendingToken(), confirmToken: realConfirmToken('old-jti') };
      User.findByEmail.mockResolvedValue({
        userId: 'local-victim',
        email: 'shared@example.com',
        authProvider: 'jwt',
        ainativeLinkToken: 'current-jti', // does not match 'old-jti'
      });

      await authController.confirmAinativeLink(req, res);

      expect(res.statusCode).toBe(400);
      expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('returns 400 for an invalid or expired pending token, before any proof is even checked', async () => {
      req.body = { pendingToken: 'garbage', password: 'whatever' };
      await authController.confirmAinativeLink(req, res);
      expect(res.statusCode).toBe(400);
      expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('returns 400 when neither password nor confirmToken is supplied', async () => {
      req.body = { pendingToken: validPendingToken() };
      await authController.confirmAinativeLink(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('returns 404 when the pending-link email no longer matches any local account', async () => {
      req.body = { pendingToken: validPendingToken(), password: 'whatever' };
      User.findByEmail.mockResolvedValue(null);
      await authController.confirmAinativeLink(req, res);
      expect(res.statusCode).toBe(404);
    });
  });
});
