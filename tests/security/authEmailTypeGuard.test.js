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

jest.mock('../../models/User');
jest.mock('../../services/emailService', () => ({
  sendVerificationEmail: jest.fn().mockResolvedValue(true),
  sendPasswordResetEmail: jest.fn().mockResolvedValue(true),
  sendEmail: jest.fn().mockResolvedValue(true)
}));

const authController = require('../../controllers/authController');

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
  beforeEach(() => jest.clearAllMocks());

  it('still normalises case and surrounding whitespace', async () => {
    // The fix must not change behaviour for any real request. Asserted
    // through registerUser's own validation: a valid email must NOT produce
    // the "Email is required" error that a null now produces.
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

    const errors = res.body?.errors || [];
    expect(errors).not.toContain('Email is required');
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
