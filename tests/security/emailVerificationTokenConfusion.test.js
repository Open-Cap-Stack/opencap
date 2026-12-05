'use strict';

/**
 * Issue #1249 step 4 — email verification accepts ANY JWT signed with JWT_SECRET
 *
 * #1249's step 4 asked for "the same audit for JWT_VERIFICATION_SECRET", noting
 * that `getVerificationSecret()` carries the identical `|| JWT_SECRET` fallback
 * and that #1233's type-claim fix "does not cover email-verification tokens".
 * It does not. This is the other half of #1233, and it is a worse bug.
 *
 * `sendVerificationEmailToUser` (controllers/authController.js:1193) mints:
 *
 *     jwt.sign({ userId: user.userId || user._id },
 *              getVerificationSecret(),        // JWT_VERIFICATION_SECRET || JWT_SECRET
 *              { expiresIn: '24h' })
 *
 * — no claim distinguishing a verification token from any other JWT. And
 * `verifyEmail` (authController.js:1157) verifies with the same fallback and
 * then reads ONLY `decoded.userId`.
 *
 * Login access tokens are signed with plain `JWT_SECRET` and carry
 * `{ userId, email, role, permissions, companyId }` — a strict superset of what
 * this path inspects. So an access token IS a valid email-verification token,
 * and so is a password-reset token.
 *
 * WHY THIS IS WORSE THAN #1233, NOT JUST ANOTHER INSTANCE OF IT
 *
 * #1233's impact was account takeover by someone who ALREADY held a valid
 * token. Here the handler does this, unconditionally:
 *
 *     { emailVerified: true, status: 'active' }
 *
 * `status` is not a cosmetic flag. models/User.js:32 enumerates
 * ['active','pending','inactive','suspended'];
 * middleware/authMiddleware.js:235 refuses every request from a user whose
 * status !== 'active'; authController.js:383 refuses login for 'inactive' or
 * 'suspended'; and controllers/userController.js:456 SOFT-DELETES a user by
 * setting `{ deletedAt, status: 'inactive' }`.
 *
 * So `verifyEmail` is the one public, unauthenticated endpoint that writes
 * `status: 'active'` — and it will do so for any JWT_SECRET-signed token.
 * A suspended, deactivated or soft-deleted user who still holds any such token
 * can REACTIVATE THEIR OWN ACCOUNT by replaying it. That turns an
 * administrative suspension or an offboarding soft-delete into something the
 * offboarded user can undo by themselves, with no email access required.
 *
 * THE ROUTE IS PUBLIC AND LIVE — VERIFIED AGAINST PRODUCTION
 *
 * routes/v1/authRoutes.js:102 is `router.get('/verify/:token', verifyEmail)`
 * with NO authenticateToken, unlike its sibling on line 101. Confirmed live:
 *
 *   GET https://api.opencapstack.com/api/v1/auth/verify/garbage
 *     -> 400 {"message":"Invalid or expired verification token"}
 *
 * i.e. the handler is reached and answering with its own error string, so this
 * is the deployed code path and not a stale route.
 *
 * Production has neither JWT_VERIFICATION_SECRET nor JWT_RESET_SECRET set
 * (#1249's own `railway variables` output lists only JWT_EXPIRATION,
 * JWT_REFRESH_SECRET and JWT_SECRET), so BOTH fallbacks collapse onto
 * JWT_SECRET and all three token kinds are mutually interchangeable right now.
 *
 * WHAT THIS FIX DOES AND DELIBERATELY DOES NOT DO
 *
 * Fixed here, in code, needing no environment change — the same shape as
 * #1233's accepted fix:
 *   1. a `type: 'email_verification'` claim, refused when absent or wrong.
 *      This closes the confusion even while JWT_VERIFICATION_SECRET is unset,
 *      which matters because the env var cannot be set from here.
 *   2. `verifyEmail` no longer resurrects a non-pending account: it refuses a
 *      soft-deleted user and will not move 'inactive'/'suspended' to 'active'.
 *      Point 1 alone would still leave a genuine, correctly-typed verification
 *      token able to undo a suspension, since such a token is legitimately
 *      mintable via the public /resend-verification route.
 *
 * NOT done here: making JWT_VERIFICATION_SECRET mandatory and fail-closed.
 * That is exactly the ordering trap #1249 documents for JWT_RESET_SECRET —
 * requiring an absent variable takes the flow down the instant it deploys. It
 * needs an operator to set the secret first, so it stays with the issue.
 *
 * Backward compatibility is the reason the type check is asymmetric: a
 * verification link minted BEFORE this deploy has no `type` claim, and
 * refusing those would break every in-flight email. Handled explicitly in the
 * final describe block below.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'shared-test-secret';
delete process.env.JWT_VERIFICATION_SECRET; // reproduce production exactly
delete process.env.JWT_RESET_SECRET;        // production has neither
// resendVerification short-circuits before minting when no mail transport is
// configured, so the mint-side assertion below would pass vacuously without
// this. Set it so the token actually gets built and signed.
process.env.RESEND_API_KEY = 'test-resend-key';

jest.mock('../../models/User', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateLastLogin: jest.fn(),
}));
jest.mock('../../services/emailService', () => ({
  sendEmailVerification: jest.fn().mockResolvedValue({ ok: true }),
  sendPasswordReset: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('bcrypt', () => ({
  hash: jest.fn().mockResolvedValue('hashed'),
  compare: jest.fn().mockResolvedValue(true),
}));

const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const authController = require('../../controllers/authController');

const SECRET = 'shared-test-secret';

const PENDING_USER = {
  userId: 'pending-1',
  _id: 'pending-1',
  email: 'pending@example.com',
  role: 'founder',
  companyId: 'ainative-studio',
  status: 'pending',
  emailVerified: false,
};

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const verify = async (token) => {
  const res = mkRes();
  await authController.verifyEmail(
    { params: { token }, body: {}, query: {}, headers: {}, ip: '127.0.0.1', get: () => 'ua' },
    res
  );
  return res;
};

/** A login access token, exactly as the login path mints it. */
const accessToken = (user = PENDING_USER) => jwt.sign(
  {
    userId: user.userId,
    email: user.email,
    role: user.role,
    permissions: [],
    companyId: user.companyId,
  },
  SECRET,
  { expiresIn: '1h' }
);

/** A password-reset token as #1233's fix now mints it. */
const resetToken = (user = PENDING_USER) => jwt.sign(
  { userId: user.userId, type: 'password_reset' },
  SECRET,
  { expiresIn: '24h' }
);

/** A genuine verification token, post-fix shape. */
const verificationToken = (user = PENDING_USER) => jwt.sign(
  { userId: user.userId, type: 'email_verification' },
  SECRET,
  { expiresIn: '24h' }
);

/** A legacy verification token — the pre-fix shape, no type claim. */
const legacyVerificationToken = (user = PENDING_USER) => jwt.sign(
  { userId: user.userId },
  SECRET,
  { expiresIn: '24h' }
);

beforeEach(() => {
  jest.clearAllMocks();
  User.findOne.mockResolvedValue({ ...PENDING_USER });
  User.findOneAndUpdate.mockImplementation((q, u) => Promise.resolve({ ...PENDING_USER, ...u }));
});

describe('#1249/4 a login access token is not an email-verification token', () => {
  it('refuses an access token', async () => {
    const res = await verify(accessToken());

    expect(res.statusCode).toBe(400);
    // Asserting on the WRITE, not only the status. A handler that 400s after
    // already flipping status:'active' is the failure that actually matters.
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('does not disclose why the token was refused', async () => {
    const res = await verify(accessToken());

    // Same string as a malformed/expired token, so the endpoint cannot be used
    // to classify a stolen token's kind.
    expect(res.body.message).toBe('Invalid or expired verification token');
  });
});

describe('#1249/4 a password-reset token is not an email-verification token', () => {
  it('refuses a reset token, closing the other direction of #1233', async () => {
    // #1233 asserted that a verification token is refused by the RESET path.
    // The reverse was explicitly left out of scope there and is what #1249
    // step 4 asked to check. It was open.
    const res = await verify(resetToken());

    expect(res.statusCode).toBe(400);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#1249/4 a genuine verification token still works', () => {
  it('verifies a pending user', async () => {
    const res = await verify(verificationToken());

    expect(res.statusCode).toBe(200);
    expect(User.findOneAndUpdate).toHaveBeenCalled();
    const update = User.findOneAndUpdate.mock.calls[0][1];
    expect(update.emailVerified).toBe(true);
    expect(update.status).toBe('active');
  });

  it('refuses a token signed with the wrong key', async () => {
    const forged = jwt.sign(
      { userId: PENDING_USER.userId, type: 'email_verification' },
      'not-the-secret',
      { expiresIn: '24h' }
    );

    const res = await verify(forged);

    expect(res.statusCode).toBe(400);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses an expired verification token', async () => {
    const stale = jwt.sign(
      { userId: PENDING_USER.userId, type: 'email_verification' },
      SECRET,
      { expiresIn: '-1s' }
    );

    const res = await verify(stale);

    expect(res.statusCode).toBe(400);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#1249/4 verification cannot resurrect a suspended or deleted account', () => {
  // This is the half a type claim alone does NOT fix. A correctly-typed
  // verification token is legitimately mintable through the public
  // /resend-verification route, so without this check a suspended user could
  // still clear their own suspension — undoing an administrative action from
  // an unauthenticated endpoint.
  it.each(['inactive', 'suspended'])('refuses to reactivate a %s user', async (status) => {
    User.findOne.mockResolvedValue({ ...PENDING_USER, status });

    const res = await verify(verificationToken());

    expect(res.statusCode).toBe(403);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses a soft-deleted user', async () => {
    // userController.js:456 soft-deletes as { deletedAt, status: 'inactive' }.
    // Checked independently of status so a future soft-delete that leaves
    // status alone is still refused.
    User.findOne.mockResolvedValue({
      ...PENDING_USER,
      status: 'pending',
      deletedAt: new Date().toISOString(),
    });

    const res = await verify(verificationToken());

    expect(res.statusCode).toBe(403);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('still verifies an already-active user without error', async () => {
    // Re-clicking a verification link is ordinary user behaviour, not an
    // attack, and must not 403.
    User.findOne.mockResolvedValue({ ...PENDING_USER, status: 'active', emailVerified: true });

    const res = await verify(verificationToken());

    expect(res.statusCode).toBe(200);
  });

  it('refuses a token for a user that does not exist', async () => {
    User.findOne.mockResolvedValue(null);

    const res = await verify(verificationToken());

    expect(res.statusCode).toBe(404);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#1249/4 in-flight legacy links keep working', () => {
  // A verification email sent before this deploy carries no `type` claim and
  // has a 24h expiry, so refusing untyped tokens outright would break every
  // link already in someone's inbox. Accepted for a PENDING user only, which
  // is the one case a real legacy link represents — and the acceptance is
  // narrow enough that it does not reopen the hole: an access token or a reset
  // token is refused on its `type`, not on its absence.
  it('accepts an untyped token for a pending user', async () => {
    const res = await verify(legacyVerificationToken());

    expect(res.statusCode).toBe(200);
    expect(User.findOneAndUpdate).toHaveBeenCalled();
  });

  it('still refuses an untyped token for a suspended user', async () => {
    User.findOne.mockResolvedValue({ ...PENDING_USER, status: 'suspended' });

    const res = await verify(legacyVerificationToken());

    expect(res.statusCode).toBe(403);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses a WRONGLY-typed token even for a pending user', async () => {
    // The legacy allowance is for a MISSING type, never a mismatched one.
    // An access token carries no type and would otherwise slip through the
    // legacy door, which is why the check below is on the distinguishing
    // claims an access token always has, not on `type` alone.
    const res = await verify(accessToken());

    expect(res.statusCode).toBe(400);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#1249/4 the minted token now carries the type claim', () => {
  it('sendVerificationEmailToUser stamps type: email_verification', async () => {
    const emailService = require('../../services/emailService');
    User.findOne.mockResolvedValue({ ...PENDING_USER });

    const res = mkRes();
    await authController.resendVerification(
      { body: { email: PENDING_USER.email }, params: {}, query: {}, headers: {}, ip: '127.0.0.1', get: () => 'ua' },
      res
    );

    expect(emailService.sendEmailVerification).toHaveBeenCalled();
    const { verificationUrl } = emailService.sendEmailVerification.mock.calls[0][0];
    // #2182: this read the token as the last PATH SEGMENT
    // (`verificationUrl.split('/').pop()`), which was only correct while the
    // link was the broken `/verify-email/<jwt>` form that 404'd in
    // production. The token is now a query parameter, matching the page that
    // consumes it. Parsed rather than split so this assertion is about the
    // type claim — which is what this test is for — and not about the URL's
    // shape, which tests/security/verifyEmailLinkUrlForm.test.js owns.
    const token = new URL(verificationUrl).searchParams.get('token');

    // Decoded rather than asserted on the source, so the claim is proven to
    // survive signing — the mistake #851 made was trusting the mint side.
    expect(jwt.verify(token, SECRET).type).toBe('email_verification');
  });
});
