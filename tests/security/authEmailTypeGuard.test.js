'use strict';

/**
 * Issue #1562 — a non-string email 500s four unauthenticated auth endpoints.
 *
 * `controllers/authController.js` normalised the submitted email as
 *
 *     const email = req.body.email ? req.body.email.trim().toLowerCase() : null;
 *
 * at four sites: registerUser, loginUser, requestPasswordReset and
 * resendVerification. The guard tests TRUTHINESS, so any truthy non-string
 * reaches `.trim()` and throws
 * `TypeError: req.body.email.trim is not a function`, which each handler's
 * catch converts into a 500.
 *
 * Reproduced live on production before fixing:
 *
 *     POST /api/v1/auth/login {"email":{"$ne":null},"password":"x"}  ->  500
 *
 * WHY THIS IS MORE THAN A STATUS-CODE NIT
 *
 * tests/security/sql-injection-prevention.test.js and
 * tests/security/owasp-top-10.test.js deliberately POST operator objects at
 * login — that is their entire purpose. The endpoint 500'd on the payload
 * instead of rejecting it cleanly, so their assertions failed on the STATUS
 * CODE while the protection itself worked. Both suites consequently sat in the
 * "pre-existing, unrelated" bucket that several issues cite, and I had cited
 * them that way myself across multiple PRs without opening them. Looked at
 * directly, owasp-top-10 is 1 failed / 50 passed.
 *
 * Found while auditing #1512's mock-reliant test files, from the repeated
 * `Login error: req.body.email.trim is not a function` line in both suites'
 * output.
 *
 * These tests assert the OUTCOME per endpoint — a clean 4xx, no 500, and no
 * throw — rather than the helper in isolation, because the bug was never in
 * the trimming. It was in which code path a wrong-typed value took.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

/**
 * Issue #1825: `registerUser` needs a signing key to reach a 201. Without one
 * `jwt.sign` throws `secretOrPrivateKey must have a value`, the outer catch
 * converts it to a 500, and the positive-path test below could never have
 * exercised a successful registration — one of THREE independent reasons it
 * could not (see the mock notes immediately below).
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-issue-1825';

jest.mock('../../models/User');

/**
 * Issue #1825: these mock names must match `services/emailService`'s REAL
 * exports, and previously none of them did.
 *
 * The factory declared `sendVerificationEmail`, `sendPasswordResetEmail` and
 * `sendEmail`. `authController` calls `sendWelcome`, `sendEmailVerification`
 * and `sendPasswordReset` — three for three wrong. A mock factory replaces the
 * module wholesale, so every real method became `undefined`, and
 * `emailService.sendWelcome(...)` at `authController.js:469` threw
 * `emailService.sendWelcome is not a function`.
 *
 * That call sits OUTSIDE any inner try/catch (unlike the verification send
 * above it, which is deliberately guarded per #1488), so it reaches the
 * handler's outer catch and becomes a 500. Worth naming the exact line: the
 * obvious suspect is the verification send, and it is not the culprit.
 *
 * Wrong mock names are invisible in a suite that only asserts an endpoint
 * returns a 4xx, because a 500-vs-4xx test and a crash both "fail loudly
 * enough" to look intentional. They only surface when something asserts
 * SUCCESS.
 */
jest.mock('../../services/emailService', () => ({
  sendWelcome: jest.fn().mockResolvedValue(true),
  sendEmailVerification: jest.fn().mockResolvedValue(true),
  sendPasswordReset: jest.fn().mockResolvedValue(true)
}));

const authController = require('../../controllers/authController');
const User = require('../../models/User');

/** The shapes an injection-probing suite actually sends. */
const NON_STRING_EMAILS = [
  ['a mongo operator object', { $ne: null }],
  ['a regex operator object', { $regex: '.*' }],
  ['an array', ['victim@example.com']],
  ['a number', 42],
  ['a boolean', true],
  ['a nested object', { toString: 'not-a-function' }]
];

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const HANDLERS = [
  ['registerUser', (c) => c.registerUser, { firstName: 'A', lastName: 'B', password: 'Str0ng!Pass1', confirmPassword: 'Str0ng!Pass1' }],
  ['loginUser', (c) => c.loginUser, { password: 'Str0ng!Pass1' }],
  ['requestPasswordReset', (c) => c.requestPasswordReset, {}],
  ['resendVerification', (c) => c.resendVerification, {}]
];

describe('#1562 a non-string email never 500s an auth endpoint', () => {
  beforeEach(() => jest.clearAllMocks());

  describe.each(HANDLERS)('%s', (name, pick, extraBody) => {
    const handler = () => pick(authController);

    it('is exported, so these cases are really reaching a handler', () => {
      expect(typeof handler()).toBe('function');
    });

    it.each(NON_STRING_EMAILS)('does not throw on %s', async (_label, email) => {
      const res = mkRes();

      // The regression: this threw TypeError inside the handler, which its
      // own catch turned into a 500.
      await expect(
        handler()({ body: { ...extraBody, email }, headers: {}, ip: '127.0.0.1' }, res)
      ).resolves.not.toThrow();
    });

    it.each(NON_STRING_EMAILS)('answers a 4xx, never 500, on %s', async (_label, email) => {
      const res = mkRes();

      await handler()({ body: { ...extraBody, email }, headers: {}, ip: '127.0.0.1' }, res);

      expect(res.statusCode).not.toBe(500);
      // A malformed payload is the client's problem. 400 is the normal answer;
      // the reset/resend handlers deliberately answer 200 to avoid disclosing
      // whether an address exists, so accept any non-5xx.
      expect(res.statusCode).toBeLessThan(500);
      expect(res.statusCode).toBeGreaterThanOrEqual(200);
    });
  });
});

describe('#1562 well-formed emails are unaffected', () => {
  /**
   * Issue #1825: the positive path needs a User model that actually returns a
   * created user, and it must be configured rather than left to the bare
   * `jest.mock('../../models/User')` above.
   *
   * An automock stubs every method to return `undefined`. `registerUser` then
   * does `user = await User.create(userData)` and carries `undefined` forward
   * into `user.email`, so the handler threw and answered 500 on the one input
   * this block exists to prove works.
   *
   * `mockImplementation` echoing `userData` rather than a fixed object, so the
   * assertions below can read the NORMALISED email the controller actually
   * computed. A hardcoded `mockResolvedValue({ email: 'toby@...' })` would
   * make the normalisation assertion a test of the fixture instead of the
   * controller — it would pass even if normalisation were deleted.
   */
  beforeEach(() => {
    jest.clearAllMocks();
    User.create.mockImplementation(async (userData) => ({
      ...userData,
      userId: userData.userId || 'user-1825'
    }));
    User.findOne.mockResolvedValue(null);
    User.findOneAndUpdate.mockResolvedValue({});
  });

  it('still normalises case and surrounding whitespace', async () => {
    // The fix must not change behaviour for any real request.
    //
    // Issue #1825: this test used to assert only
    //
    //     expect(res.body?.errors || []).not.toContain('Email is required');
    //
    // which CANNOT FAIL. A 500 from the catch block answers
    // `{ message: 'Internal server error' }` with no `errors` key, so the
    // array is `[]` on every status code and `[].not.toContain(x)` is
    // unconditionally true. Measured: the assertion passed identically for
    // this valid address (which 500'd) and for '!!!not-an-email!!!', '@@@@'
    // and 'zzz' (which correctly 400'd) — it could not distinguish
    // "normalised correctly" from "crashed before reaching normalisation"
    // from "accepted garbage".
    //
    // Now asserted on the STATUS CODE and on the normalised value itself.
    const res = mkRes();
    await authController.registerUser(
      {
        body: {
          firstName: 'A',
          lastName: 'B',
          email: '  Toby@OpenCapStack.COM  ',
          password: 'Str0ng!Pass1',
          confirmPassword: 'Str0ng!Pass1'
        },
        headers: {},
        ip: '127.0.0.1'
      },
      res
    );

    // THE ASSERTION THAT WAS MISSING. A 500 here means the positive path did
    // not complete, whatever else is true of the response body.
    expect(res.statusCode).toBe(201);

    // And the normalisation actually happened: lowercased, trimmed. Read off
    // the response, which echoes what the controller computed and passed to
    // User.create.
    expect(res.body?.user?.email).toBe('toby@opencapstack.com');

    // Kept from the original, now that it runs against a real 201 rather than
    // an empty error array on a 500.
    const errors = res.body?.errors || [];
    expect(errors).not.toContain('Email is required');
  });

  it('passes the normalised address to User.create, not the raw input', async () => {
    // Issue #1825: asserted at the boundary the stored row comes from, so a
    // future change that normalises only the response (and persists the raw
    // value) cannot pass. The row is what every later lookup matches on.
    const res = mkRes();
    await authController.registerUser(
      {
        body: {
          firstName: 'A',
          lastName: 'B',
          email: '  Toby@OpenCapStack.COM  ',
          password: 'Str0ng!Pass1',
          confirmPassword: 'Str0ng!Pass1'
        },
        headers: {},
        ip: '127.0.0.1'
      },
      res
    );

    expect(res.statusCode).toBe(201);
    expect(User.create).toHaveBeenCalledTimes(1);
    expect(User.create.mock.calls[0][0]).toMatchObject({
      email: 'toby@opencapstack.com'
    });
  });

  it('ANTI-VACUITY: the old assertion alone cannot tell success from a 500', () => {
    // Pins the defect #1825 was about, so the strengthened assertions above
    // are not quietly weakened back later. Both of these response shapes
    // satisfy the original assertion; only one of them is a success.
    const successBody = { success: true, user: { email: 'toby@opencapstack.com' } };
    const crashBody = { message: 'Internal server error' };

    for (const body of [successBody, crashBody]) {
      expect(body?.errors || []).not.toContain('Email is required');
    }

    // Which is exactly why the status code has to be asserted separately.
    expect(crashBody.user).toBeUndefined();
  });

  it('CONTROL: a malformed address is still refused with a 4xx', () => {
    // The other direction. Without this, a handler that 201'd on everything
    // would satisfy the assertions above. Uses the same configured mocks, so
    // the refusal is the validator's doing and not a crash.
    return Promise.all(
      ['!!!not-an-email!!!', '@@@@', 'zzz'].map(async (email) => {
        const res = mkRes();
        await authController.registerUser(
          {
            body: {
              firstName: 'A',
              lastName: 'B',
              email,
              password: 'Str0ng!Pass1',
              confirmPassword: 'Str0ng!Pass1'
            },
            headers: {},
            ip: '127.0.0.1'
          },
          res
        );

        expect(res.statusCode).toBe(400);
        expect(res.statusCode).not.toBe(500);
      })
    );
  });

  it('treats a whitespace-only email as absent, not as a value', async () => {
    // '   ' is truthy, so the old guard passed it to trim() and produced ''.
    // Empty-string-as-email is its own trap; null takes the existing
    // required-field path instead.
    const res = mkRes();
    await authController.registerUser(
      {
        body: {
          firstName: 'A',
          lastName: 'B',
          email: '   ',
          password: 'Str0ng!Pass1',
          confirmPassword: 'Str0ng!Pass1'
        },
        headers: {},
        ip: '127.0.0.1'
      },
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body?.errors || []).toContain('Email is required');
  });
});

describe('#1562 the fix is one helper, applied everywhere', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(
    path.join(__dirname, '..', '..', 'controllers', 'authController.js'),
    'utf8'
  );

  // Strip comments: this file's own note quotes the old pattern as the thing
  // being fixed, and the doc comment in authController does too. Counting
  // those as live code is a mistake I made once already in #1405's guard.
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  it('no truthiness-only .trim() on a body field survives', () => {
    expect(code).not.toMatch(/req\.body\.[a-zA-Z]+ \? req\.body\.[a-zA-Z]+\.trim\(\)/);
  });

  it('all four sites route through the shared helper', () => {
    const uses = code.match(/normalizeSubmittedEmail\(req\.body\.email\)/g) || [];
    // Four hand-copied type checks is the drift #984 documents — the next
    // correction would reach three of them.
    expect(uses).toHaveLength(4);
  });

  it('the helper itself checks the type, not the truthiness', () => {
    expect(code).toMatch(/typeof value === 'string'/);
  });
});
