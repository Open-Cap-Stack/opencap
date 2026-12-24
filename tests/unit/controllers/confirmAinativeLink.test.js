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
const axios = require('axios');
const authController = require('../../../controllers/authController');
const User = require('../../../models/User');
const emailService = require('../../../services/emailService');
const { provisionAINativeUser } = require('../../../middleware/authMiddleware');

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

    it('FIX #1: the emailed confirmUrl must NOT contain pendingToken — only the browser that started the login may hold it', async () => {
      // THE ATTACK this closes: an attacker starts their own AINative login
      // (getting their own valid pendingToken), then tricks the real
      // account owner into clicking a link carrying the ATTACKER's
      // pendingToken. If that token reached the email, the owner's own
      // click -- no credential of theirs needed -- would link the
      // attacker's AINative identity. The confirm-link page must read
      // pendingToken only from its own browser's sessionStorage (set when
      // the OAuth callback first landed there), never from a clicked link.
      const pendingToken = validPendingToken();
      req.body = { pendingToken };
      User.findByEmail.mockResolvedValue({
        userId: 'local-victim',
        email: 'shared@example.com',
        authProvider: 'jwt',
      });
      User.findOneAndUpdate.mockResolvedValue({ userId: 'local-victim' });

      await authController.requestAinativeLinkToken(req, res);

      const [{ confirmUrl }] = emailService.sendAinativeLinkConfirmation.mock.calls[0];
      expect(confirmUrl).not.toContain(pendingToken);
      expect(confirmUrl).not.toContain('pendingToken');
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

    const realConfirmToken = (jti, ainativeUserId = 'ainative-uuid-1') => jwt.sign(
      { email: 'shared@example.com', ainativeUserId, type: 'ainative_link_confirm', jti },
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

    it('FIX #2: rejects an emailed token issued for a DIFFERENT pending AINative login for the same email (two concurrent pending logins)', async () => {
      // The confirm token was minted for ainativeUserId 'attacker-uuid', but
      // THIS request's pendingToken (from validPendingToken()) is for
      // 'ainative-uuid-1' -- e.g. the real owner's own in-progress login.
      // Without binding the two together, the attacker's emailed/leaked
      // token could confirm a link to the real owner's pending login.
      const linkJti = 'link-jti-shared-email';
      req.body = {
        pendingToken: validPendingToken(), // ainativeUserId: 'ainative-uuid-1'
        confirmToken: realConfirmToken(linkJti, 'attacker-uuid'),
      };
      User.findByEmail.mockResolvedValue({
        userId: 'local-victim',
        email: 'shared@example.com',
        authProvider: 'jwt',
        ainativeLinkToken: linkJti,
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

    it('FIX #3a: refuses an already-ainative-linked account even with a CORRECT password', async () => {
      req.body = { pendingToken: validPendingToken(), password: 'correct-password' };
      User.findByEmail.mockResolvedValue({
        userId: 'local-other',
        email: 'shared@example.com',
        authProvider: 'ainative',
        ainativeId: 'some-other-ainative-id',
        password: '$2b$10$hashedvalue',
      });
      bcrypt.compare.mockResolvedValue(true); // even if it WOULD match

      await authController.confirmAinativeLink(req, res);

      expect(res.statusCode).toBe(409);
      expect(bcrypt.compare).not.toHaveBeenCalled();
      expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('FIX #3b: a candidate with no password hash at all is refused cleanly (401), not a 500 from bcrypt throwing', async () => {
      req.body = { pendingToken: validPendingToken(), password: 'anything' };
      User.findByEmail.mockResolvedValue({
        userId: 'local-victim',
        email: 'shared@example.com',
        authProvider: 'jwt',
        password: undefined,
      });

      await authController.confirmAinativeLink(req, res);

      expect(res.statusCode).toBe(401);
      expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('FIX #4: exchangeAINativeToken and ainativeLogin must return pendingToken so the caller can ever reach confirmAinativeLink', () => {
    it('exchangeAINativeToken: a 409 requiresLinking response carries a usable pendingToken', async () => {
      req.body = { ainativeToken: 'valid-ainative-token' };
      axios.get.mockResolvedValue({
        data: { sub: 'ainative-uuid-1', email: 'shared@example.com', name: 'Real Owner' },
      });
      provisionAINativeUser.mockResolvedValue({ requiresLinking: true, email: 'shared@example.com' });

      await authController.exchangeAINativeToken(req, res);

      expect(res.statusCode).toBe(409);
      const data = JSON.parse(res._getData());
      expect(data.requiresLinking).toBe(true);
      expect(typeof data.pendingToken).toBe('string');

      // The token must actually be usable — decode it the same way
      // verifyPendingLinkToken does, and it must carry the right identity.
      const decoded = jwt.verify(data.pendingToken, process.env.JWT_SECRET);
      expect(decoded.type).toBe('ainative_link_pending');
      expect(decoded.email).toBe('shared@example.com');
    });

    it('ainativeLogin: a 409 requiresLinking response carries a usable pendingToken', async () => {
      req.body = { email: 'shared@example.com', password: 'whatever' };
      axios.post.mockResolvedValue({ data: { access_token: 'ainative-access-token' } });
      axios.get.mockResolvedValue({
        data: { id: 'ainative-uuid-1', email: 'shared@example.com', name: 'Real Owner' },
      });
      provisionAINativeUser.mockResolvedValue({ requiresLinking: true, email: 'shared@example.com' });

      await authController.ainativeLogin(req, res);

      expect(res.statusCode).toBe(409);
      const data = JSON.parse(res._getData());
      expect(data.requiresLinking).toBe(true);
      expect(typeof data.pendingToken).toBe('string');

      const decoded = jwt.verify(data.pendingToken, process.env.JWT_SECRET);
      expect(decoded.type).toBe('ainative_link_pending');
      expect(decoded.email).toBe('shared@example.com');
    });
  });
});
