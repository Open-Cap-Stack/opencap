'use strict';

/**
 * Issue #1233 — password reset accepted any JWT signed with JWT_SECRET
 *
 * `requestPasswordReset` minted reset tokens as:
 *
 *     jwt.sign({ userId: user.userId || user._id },
 *              process.env.JWT_RESET_SECRET || process.env.JWT_SECRET,
 *              { expiresIn: '24h' })
 *
 * with NO claim distinguishing a reset token from any other JWT. `resetPassword`
 * and `verifyResetToken` verified with the same fallback and checked only
 * `decoded.userId`.
 *
 * Login access tokens are signed with plain `JWT_SECRET` and carry
 * `{ userId, email, role, permissions, companyId }` — a strict superset of what
 * the reset path inspects. So an access token IS a valid reset token.
 *
 * THIS IS LIVE, NOT THEORETICAL — I CHECKED THE DEPLOYED ENVIRONMENT
 *
 * `railway variables --service opencapstack.com` shows JWT_SECRET,
 * JWT_REFRESH_SECRET and JWT_EXPIRATION set, and **no JWT_RESET_SECRET**. So
 * the `|| process.env.JWT_SECRET` fallback is the active code path in
 * production right now.
 *
 * Consequence: stealing an access token (XSS, a logging pipeline, a proxy, a
 * browser extension) is not merely session hijack — it permanently locks the
 * victim out, with no access to their email inbox required and no reset email
 * ever sent for them to notice.
 *
 * WHAT THIS FIX DOES AND DELIBERATELY DOES NOT DO
 *
 * Fixed here, in code, with no environment change required:
 *   1. a `type: 'password_reset'` claim, rejected when absent or wrong. This
 *      alone closes the confusion even while JWT_RESET_SECRET is unset, which
 *      matters because I cannot set production env vars.
 *   2. single-use enforcement, using the `passwordResetToken` /
 *      `passwordResetExpires` fields that already exist on models/User.js:60-61
 *      and were previously unused — evidence this was the original design
 *      before the JWT rewrite.
 *
 * NOT done here: making JWT_RESET_SECRET mandatory and fail-closed. That is a
 * production environment change and would take down password reset the moment
 * it deployed without the variable set. It needs an operator to add the secret
 * first, so it is left to the issue rather than silently shipped.
 *
 * The type claim makes that env change a defence-in-depth improvement rather
 * than the thing standing between an access token and a password reset.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'shared-test-secret';
delete process.env.JWT_RESET_SECRET;   // reproduce production exactly

jest.mock('../../models/User', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateLastLogin: jest.fn(),
}));
jest.mock('../../services/emailService', () => ({
  sendPasswordReset: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('bcrypt', () => ({
  hash: jest.fn().mockResolvedValue('hashed'),
  compare: jest.fn().mockResolvedValue(true),
}));

const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const authController = require('../../controllers/authController');

const VICTIM = {
  userId: 'victim-1',
  _id: 'victim-1',
  email: 'victim@example.com',
  role: 'founder',
  companyId: 'ainative-studio',
  password: 'old-hash',
};

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, body) => {
  const res = mkRes();
  await authController[handler]({ body, params: {}, query: {}, headers: {}, ip: '127.0.0.1', get: () => 'ua' }, res);
  return res;
};

// verifyResetToken reads req.params.token || req.body.token. Before #1233 it
// read `req.params || req.body` — and since req.params is always a truthy
// object, the body fallback was dead code and the POST route
// (/password/verify-token, no :token path param) could never supply a token.
// Confirmed live: production returns 'Token is required' for any body. These
// call BOTH shapes so the regression cannot come back on either.
const callVerify = async (body, { viaParams = false } = {}) => {
  const res = mkRes();
  const req = viaParams
    ? { body: {}, params: { token: body.token }, query: {}, headers: {}, get: () => 'ua' }
    : { body, params: {}, query: {}, headers: {}, get: () => 'ua' };
  await authController.verifyResetToken(req, res);
  return res;
};

// Exactly how login mints an access token (controllers/authController.js:306).
const accessTokenFor = (user) => jwt.sign(
  {
    userId: user.userId,
    email: user.email,
    role: user.role,
    permissions: user.permissions || [],
    companyId: user.companyId || null,
  },
  process.env.JWT_SECRET,
  { expiresIn: '24h' }
);

beforeEach(() => {
  jest.clearAllMocks();
  User.findOne.mockResolvedValue({ ...VICTIM });
  User.findOneAndUpdate.mockResolvedValue({ ...VICTIM });
});

describe('Issue #1233 — an access token is not a password reset token', () => {
  it('resetPassword refuses a login access token', async () => {
    // The core of the issue. Before the fix this returned 200 and changed the
    // victim's password.
    const res = await call('resetPassword', {
      token: accessTokenFor(VICTIM),
      password: 'AttackerChosen123!',
    });

    expect(res.statusCode).toBe(400);
    // The decisive assertion: no write. A 400 that arrives after
    // findOneAndUpdate has run has already reset the password.
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('verifyResetToken refuses a login access token', async () => {
    const viaBody = await callVerify({ token: accessTokenFor(VICTIM) });
    const viaParams = await callVerify({ token: accessTokenFor(VICTIM) }, { viaParams: true });

    expect(viaBody.statusCode).toBe(400);
    expect(viaParams.statusCode).toBe(400);
    // Must be rejected on the type claim, not merely because the token never
    // reached the verifier — which is how this test passed before the fix.
    expect(viaBody.body.message).toBe('Invalid or expired token');
    expect(viaParams.body.message).toBe('Invalid or expired token');
  });

  it('refuses a refresh-shaped token (bare userId, no type)', async () => {
    // A refresh token is {userId} only — the exact shape the OLD reset token
    // had, so it must be rejected on the type claim rather than on shape.
    const bare = jwt.sign({ userId: VICTIM.userId }, process.env.JWT_SECRET, { expiresIn: '7d' });

    const res = await call('resetPassword', { token: bare, password: 'Valid123!x' });

    expect(res.statusCode).toBe(400);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses a token carrying a different type claim', async () => {
    // Guards against the inverse confusion: an email-verification token must
    // not double as a reset token either.
    const verif = jwt.sign(
      { userId: VICTIM.userId, type: 'email_verification' },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    const res = await call('resetPassword', { token: verif, password: 'Valid123!x' });

    expect(res.statusCode).toBe(400);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('the fix does not depend on JWT_RESET_SECRET being set', async () => {
    // Production has no JWT_RESET_SECRET (verified via railway variables), so
    // a fix that only worked once a distinct secret existed would close
    // nothing today. This test runs with the variable deliberately unset.
    expect(process.env.JWT_RESET_SECRET).toBeUndefined();

    const res = await call('resetPassword', {
      token: accessTokenFor(VICTIM), password: 'Valid123!x',
    });

    expect(res.statusCode).toBe(400);
  });
});

describe('Issue #1233 — a genuine reset token still works (anti-vacuity)', () => {
  it('a token minted by requestPasswordReset resets the password', async () => {
    // If every refusal above passed because resetPassword now rejects
    // everything, this fails. A fix that breaks password reset is worse than
    // the bug.
    const reqRes = await call('requestPasswordReset', { email: VICTIM.email });
    expect(reqRes.statusCode).toBe(200);

    const emailService = require('../../services/emailService');
    expect(emailService.sendPasswordReset).toHaveBeenCalled();
    const { resetUrl } = emailService.sendPasswordReset.mock.calls[0][0];
    const token = resetUrl.split('token=')[1];
    expect(token).toBeTruthy();

    // The minted token must carry the type claim.
    const decoded = jwt.decode(token);
    expect(decoded.type).toBe('password_reset');

    User.findOne.mockResolvedValue({ ...VICTIM, passwordResetToken: decoded.jti });

    const res = await call('resetPassword', { token, password: 'LegitNew123!' });

    expect(res.statusCode).toBe(200);
    expect(User.findOneAndUpdate).toHaveBeenCalled();
  });

  it('verifyResetToken accepts a genuine reset token', async () => {
    await call('requestPasswordReset', { email: VICTIM.email });
    const emailService = require('../../services/emailService');
    const { resetUrl } = emailService.sendPasswordReset.mock.calls[0][0];
    const token = resetUrl.split('token=')[1];
    const decoded = jwt.decode(token);

    User.findOne.mockResolvedValue({ ...VICTIM, passwordResetToken: decoded.jti });

    const viaBody = await callVerify({ token });
    const viaParams = await callVerify({ token }, { viaParams: true });

    expect(viaBody.statusCode).toBe(200);
    expect(viaParams.statusCode).toBe(200);
  });
});

describe('Issue #1233 — reset tokens are single-use', () => {
  const mintReal = async () => {
    const emailService = require('../../services/emailService');
    emailService.sendPasswordReset.mockClear();
    await call('requestPasswordReset', { email: VICTIM.email });
    const { resetUrl } = emailService.sendPasswordReset.mock.calls[0][0];
    return resetUrl.split('token=')[1];
  };

  it('a reset token cannot be replayed after a successful reset', async () => {
    // Secondary issue in the report: with a 24h expiry and no jti tracking,
    // whoever intercepted the reset email could reset the password again later,
    // after the user had already used the link and moved on.
    const token = await mintReal();
    const jti = jwt.decode(token).jti;

    // First use: the stored jti matches.
    User.findOne.mockResolvedValue({ ...VICTIM, passwordResetToken: jti });
    const first = await call('resetPassword', { token, password: 'FirstUse123!' });
    expect(first.statusCode).toBe(200);

    // Second use: the reset cleared the stored jti, so the row no longer
    // carries it.
    User.findOne.mockResolvedValue({ ...VICTIM, passwordResetToken: null });
    User.findOneAndUpdate.mockClear();
    const second = await call('resetPassword', { token, password: 'ReplayAttack123!' });

    expect(second.statusCode).toBe(400);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('the successful reset clears the stored token', async () => {
    const token = await mintReal();
    const jti = jwt.decode(token).jti;
    User.findOne.mockResolvedValue({ ...VICTIM, passwordResetToken: jti });

    await call('resetPassword', { token, password: 'FirstUse123!' });

    const updates = User.findOneAndUpdate.mock.calls.map(([, u]) => u);
    const cleared = updates.some((u) => u.passwordResetToken === null);
    expect(cleared).toBe(true);
  });

  it('a stale token whose jti does not match the stored one is refused', async () => {
    // Covers the "user requested a second reset link" case: issuing a new one
    // must invalidate the previous.
    const first = await mintReal();
    const second = await mintReal();
    const secondJti = jwt.decode(second).jti;

    expect(jwt.decode(first).jti).not.toBe(secondJti);

    // Only the newest jti is stored.
    User.findOne.mockResolvedValue({ ...VICTIM, passwordResetToken: secondJti });

    // Cleared AFTER minting: each mintReal legitimately writes its own jti, so
    // asserting "never called" here would fail on the mint writes rather than
    // on a password write. What must not happen is a PASSWORD write.
    User.findOneAndUpdate.mockClear();

    const res = await call('resetPassword', { token: first, password: 'StaleLink123!' });

    expect(res.statusCode).toBe(400);
    const passwordWrites = User.findOneAndUpdate.mock.calls
      .filter(([, update]) => update && 'password' in update);
    expect(passwordWrites).toHaveLength(0);
  });

  it('requestPasswordReset stores the jti on the user row', async () => {
    await mintReal();

    const updates = User.findOneAndUpdate.mock.calls.map(([, u]) => u);
    expect(updates.some((u) => typeof u.passwordResetToken === 'string' && u.passwordResetToken.length > 0)).toBe(true);
  });
});

describe('Issue #1233 — unchanged behaviour', () => {
  it('a missing token is still a 400', async () => {
    const res = await call('resetPassword', { password: 'Valid123!x' });

    expect(res.statusCode).toBe(400);
  });

  it('requestPasswordReset still does not disclose whether the email exists', async () => {
    // Account-enumeration protection must survive the change.
    User.findOne.mockResolvedValue(null);

    const res = await call('requestPasswordReset', { email: 'nobody@example.com' });

    expect(res.statusCode).toBe(200);
  });
});
