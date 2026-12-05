'use strict';

/**
 * Issue #2182 — every verification link we email 404s before any code runs
 *
 * `sendVerificationEmailToUser` (controllers/authController.js) built the link
 * with the token as a PATH SEGMENT:
 *
 *     `${FRONTEND_URL}/verify-email/${verificationToken}`
 *
 * The frontend page that consumes it is a STATIC Next.js App Router route —
 * `app/verify-email/page.jsx` — which reads the token from the QUERY STRING
 * (`useSearchParams().get('token')`). A static route file matches
 * `/verify-email` and nothing below it, so `/verify-email/<jwt>` matches no
 * route at all and Next answers 404 before any React, and before any API call,
 * runs. Verified live on 2026-12-04:
 *
 *   GET https://opencapstack.com/verify-email/<jwt>     -> 404
 *   GET https://opencapstack.com/verify-email?token=... -> 200 "Email verified"
 *
 * — same token, same session. So the token and the backend verify endpoint
 * (`GET /api/v1/auth/verify/:token`) were both always fine; only the link's
 * shape was wrong. The practical effect is that no new signup could activate
 * an account from the emailed link, which is every signup: the error page
 * offers no recovery, and resending minted the identical broken shape again.
 *
 * The same file already had the correct convention one function away — the
 * password-reset flow builds `/reset-password?token=${resetToken}`, query-param
 * form, matching its own page. Verification was the single path never moved to
 * it. This aligns it.
 *
 * WHY THE ASSERTIONS ARE SHAPED THE WAY THEY ARE
 *
 * The temptation is to assert the whole expected string. That passes for the
 * wrong reason the moment someone reorders the query string or appends a
 * parameter, and it does not say what actually broke. These tests instead
 * assert the two properties that a route either satisfies or 404s on:
 *
 *   1. the path component is EXACTLY `/verify-email` — nothing below it, which
 *      is the precise thing a static route cannot match; and
 *   2. the token arrives as the `token` query parameter, intact.
 *
 * Both are read back with `new URL()` rather than by string matching, because
 * a JWT contains `.` and `-` and `_` and the naive `includes('/verify-email')`
 * check is satisfied by the *broken* URL too — the assertion has to
 * distinguish a path segment from a query value, which only parsing does.
 *
 * The last block pins the reset-password link as well. It is already correct,
 * and that is the point: it is the precedent being matched here, so a future
 * change that drags it back to path-segment form should fail here rather than
 * in production.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'shared-test-secret';
// resendVerification short-circuits before minting when no mail transport is
// configured, which would make the mint-side assertions pass vacuously.
process.env.RESEND_API_KEY = 'test-resend-key';
process.env.FRONTEND_URL = 'https://frontend.example';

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

const emailService = require('../../services/emailService');
const User = require('../../models/User');
const authController = require('../../controllers/authController');

const PENDING_USER = {
  userId: 'pending-1',
  _id: 'pending-1',
  email: 'pending@example.com',
  firstName: 'Pending',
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

/**
 * Drive the real mint path. `resendVerification` is the smallest public entry
 * point that reaches `sendVerificationEmailToUser`, and all four of that
 * helper's call sites (register, invite-accept, resend) share the one link
 * construction — so asserting here covers every emailed link.
 */
const mintLink = async () => {
  const res = mkRes();
  await authController.resendVerification(
    { body: { email: PENDING_USER.email }, params: {}, query: {}, headers: {}, ip: '127.0.0.1', get: () => 'ua' },
    res
  );
  expect(res.statusCode).toBe(200);
  expect(emailService.sendEmailVerification).toHaveBeenCalledTimes(1);
  return emailService.sendEmailVerification.mock.calls[0][0].verificationUrl;
};

beforeEach(() => {
  jest.clearAllMocks();
  User.findOne.mockResolvedValue({ ...PENDING_USER });
  User.findOneAndUpdate.mockImplementation((q, u) => Promise.resolve({ ...PENDING_USER, ...u }));
});

describe('#2182 the emailed verification link targets a route the frontend serves', () => {
  it('puts the token in the query string, not in the path', async () => {
    const url = new URL(await mintLink());

    // The whole bug in one assertion: a static app/verify-email/page.jsx
    // matches this path and nothing deeper, so any extra segment 404s.
    expect(url.pathname).toBe('/verify-email');
    expect(url.searchParams.get('token')).toBeTruthy();
  });

  it('carries the token through intact, not truncated or re-encoded', async () => {
    const url = new URL(await mintLink());
    const token = url.searchParams.get('token');

    // A JWT is three base64url segments joined by dots. Reading it back out of
    // the parsed query proves the `.`/`-`/`_` characters survived the round
    // trip, which is what the frontend hands straight to /auth/verify/:token.
    expect(token.split('.')).toHaveLength(3);
  });

  it('honours FRONTEND_URL rather than hard-coding the apex host', async () => {
    const url = new URL(await mintLink());

    expect(url.origin).toBe('https://frontend.example');
  });

  it('falls back to the production apex when FRONTEND_URL is unset', async () => {
    const saved = process.env.FRONTEND_URL;
    delete process.env.FRONTEND_URL;
    try {
      const url = new URL(await mintLink());

      expect(url.origin).toBe('https://opencapstack.com');
      expect(url.pathname).toBe('/verify-email');
    } finally {
      process.env.FRONTEND_URL = saved;
    }
  });
});

describe('#2182 the reset-password link keeps the convention it established', () => {
  it('already uses query-param form, which is the precedent being matched', async () => {
    const res = mkRes();
    await authController.requestPasswordReset(
      { body: { email: PENDING_USER.email }, params: {}, query: {}, headers: {}, ip: '127.0.0.1', get: () => 'ua' },
      res
    );

    expect(emailService.sendPasswordReset).toHaveBeenCalledTimes(1);
    const url = new URL(emailService.sendPasswordReset.mock.calls[0][0].resetUrl);

    expect(url.pathname).toBe('/reset-password');
    expect(url.searchParams.get('token')).toBeTruthy();
  });
});
