'use strict';

/**
 * Issue #1306 — the plugin OAuth token exchange let the client opt out of
 * redirect_uri binding.
 *
 *     if (redirect_uri && codeData.redirectUri && redirect_uri !== codeData.redirectUri) {
 *       return res.status(400).json({ error: 'redirect_uri mismatch' });
 *     }
 *
 * The leading `redirect_uri &&` short-circuits when the token request simply
 * OMITS the parameter, so the authorization code is redeemed with no binding at
 * all.
 *
 * The shape is what makes this notable: the only party who benefits from
 * skipping the check is the only party able to skip it. A legitimate client has
 * no reason to omit `redirect_uri`; an attacker holding a stolen code has every
 * reason. So the guard was effectively opt-out, by the wrong party.
 *
 * RFC 6749 §4.1.3 requires the authorization server to validate `redirect_uri`
 * on the token request whenever one was included in the authorization request —
 * not only when the client chooses to resend it.
 *
 * WHAT THE BINDING IS FOR
 *
 * It stops a code obtained through one channel from being redeemed by a party
 * the code was not issued to: a leaked Referer header, browser history, a
 * compromised or malicious redirect target, XSS on the legitimate callback
 * page. Skipping it defeats `/authorize`'s own `expectedRedirectUri` check two
 * functions above — that check decides WHERE the code may be delivered, and
 * this one decides WHO may redeem it. Only enforcing the first is half a
 * control.
 *
 * WHY REQUIRING IT IS NOT A BREAKING CHANGE
 *
 * `/authorize` REFUSES a request with no `redirect_uri` ("redirect_uri is
 * required"), so `codeData.redirectUri` is always populated for any code this
 * server issued. A token request omitting it was never a client that completed
 * a valid authorize round-trip. The first test below pins that premise, so the
 * claim is verified rather than asserted.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const pluginAuthController = require('../../controllers/pluginAuthController');

const CLIENT_ID = 'plugin-client-1306';
const CLIENT_SECRET = 'plugin-secret-1306';
const LEGIT_REDIRECT = 'https://chat.example.com/callback';
const ATTACKER_REDIRECT = 'https://attacker.example/steal';

const CODE = 'c'.repeat(64);

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.redirect = jest.fn((u) => { res.redirectedTo = u; return res; });
  return res;
};

/** Seed an authorization code exactly as `/authorize` would have stored it. */
const seedCode = (overrides = {}) => {
  pluginAuthController._testing.authorizationCodes.set(CODE, {
    userId: 'u-1',
    email: 'user@example.test',
    companyId: 'COMP-1',
    redirectUri: LEGIT_REDIRECT,
    expiresAt: Date.now() + 60_000,
    ...overrides,
  });
};

const exchange = (body) => {
  const res = mkRes();
  pluginAuthController.token({ body, query: {}, params: {}, user: null }, res);
  return res;
};

const baseBody = { code: CODE, client_id: CLIENT_ID, client_secret: CLIENT_SECRET };

let savedEnv;
beforeEach(() => {
  savedEnv = { ...process.env };
  process.env.PLUGIN_CLIENT_ID = CLIENT_ID;
  process.env.PLUGIN_CLIENT_SECRET = CLIENT_SECRET;
  process.env.JWT_SECRET = 'test-jwt-secret-for-1306';
  pluginAuthController._testing.authorizationCodes.clear();
});
afterEach(() => {
  process.env = savedEnv;
  pluginAuthController._testing.authorizationCodes.clear();
});

// ---------------------------------------------------------------------------
// The premise: /authorize never issues a code without a redirect_uri
// ---------------------------------------------------------------------------

describe('#1306 the authorize step always records a redirect_uri', () => {
  test('/authorize refuses a request that omits redirect_uri', () => {
    // This is what makes requiring it at the token step safe rather than a
    // breaking change — verified, not assumed.
    const res = mkRes();
    pluginAuthController.authorize(
      {
        user: { userId: 'u-1', email: 'user@example.test', companyId: 'COMP-1' },
        query: { client_id: CLIENT_ID, response_type: 'code' },
        params: {}, body: {},
      },
      res,
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/redirect_uri is required/i);
  });
});

// ---------------------------------------------------------------------------
// The bug
// ---------------------------------------------------------------------------

describe('#1306 the token exchange cannot skip redirect_uri binding', () => {
  test('omitting redirect_uri is refused, not silently unbound', async () => {
    seedCode();

    const res = exchange({ ...baseBody }); // no redirect_uri at all

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/redirect_uri is required/i);
    // No token may be issued. Asserting on the absence of the token, not just
    // the status, because a handler that 400'd AFTER minting one would still
    // have leaked it.
    expect(res.body).not.toHaveProperty('access_token');
    expect(res.body).not.toHaveProperty('refresh_token');
  });

  test('an empty-string redirect_uri is refused too', () => {
    // `'' && ...` short-circuits exactly like `undefined &&` did, so this is
    // the same bypass wearing a different hat.
    seedCode();

    const res = exchange({ ...baseBody, redirect_uri: '' });

    expect(res.statusCode).toBe(400);
    expect(res.body).not.toHaveProperty('access_token');
  });

  test('a mismatched redirect_uri is still refused', () => {
    seedCode();

    const res = exchange({ ...baseBody, redirect_uri: ATTACKER_REDIRECT });

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/redirect_uri mismatch/i);
    expect(res.body).not.toHaveProperty('access_token');
  });

  test('the matching redirect_uri still succeeds — this is binding, not blocking', () => {
    seedCode();

    const res = exchange({ ...baseBody, redirect_uri: LEGIT_REDIRECT });

    expect(res.statusCode).toBe(200);
    expect(res.body.access_token).toBeTruthy();
    expect(res.body.refresh_token).toBeTruthy();
    expect(res.body.token_type).toBe('bearer');
  });

  test('a refused exchange does NOT consume the code', () => {
    // The code is deleted only on success, so a legitimate client is not
    // locked out by an attacker's failed attempt. Worth pinning: moving the
    // delete above the check would turn this fix into a denial-of-service
    // vector against the real client.
    seedCode();

    exchange({ ...baseBody }); // refused: no redirect_uri
    expect(pluginAuthController._testing.authorizationCodes.has(CODE)).toBe(true);

    const ok = exchange({ ...baseBody, redirect_uri: LEGIT_REDIRECT });
    expect(ok.statusCode).toBe(200);
    // ...and a successful exchange does consume it (single-use).
    expect(pluginAuthController._testing.authorizationCodes.has(CODE)).toBe(false);
  });

  test('a code is single-use, so a stolen one cannot be replayed', () => {
    seedCode();

    const first = exchange({ ...baseBody, redirect_uri: LEGIT_REDIRECT });
    expect(first.statusCode).toBe(200);

    const replay = exchange({ ...baseBody, redirect_uri: LEGIT_REDIRECT });
    expect(replay.statusCode).toBe(400);
    expect(replay.body.error).toMatch(/invalid or expired/i);
  });
});

// ---------------------------------------------------------------------------
// Pre-existing protections must still hold
// ---------------------------------------------------------------------------

describe('#1306 the fix does not disturb the other token-endpoint checks', () => {
  test('an expired code is still refused, before the redirect_uri check', () => {
    seedCode({ expiresAt: Date.now() - 1000 });

    const res = exchange({ ...baseBody, redirect_uri: LEGIT_REDIRECT });

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/expired/i);
  });

  test('a wrong client_id is still refused', () => {
    seedCode();

    const res = exchange({ ...baseBody, client_id: 'wrong', redirect_uri: LEGIT_REDIRECT });

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/client_id/i);
  });

  test('a wrong client_secret is still refused', () => {
    seedCode();

    const res = exchange({ ...baseBody, client_secret: 'wrong', redirect_uri: LEGIT_REDIRECT });

    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/client_secret/i);
  });

  test('an unknown code is refused without revealing whether it ever existed', () => {
    const res = exchange({ ...baseBody, code: 'd'.repeat(64), redirect_uri: LEGIT_REDIRECT });

    expect(res.statusCode).toBe(400);
    // Same message as the expired case, so codes cannot be probed for
    // existence by distinguishing the two.
    expect(res.body.error).toMatch(/invalid or expired authorization code/i);
  });
});

// ---------------------------------------------------------------------------
// The source-level shape, because the bug WAS the operator order
// ---------------------------------------------------------------------------

describe('#1306 the binding is not client-optional in the source', () => {
  const fs = require('fs');
  const path = require('path');
  const SRC = fs.readFileSync(
    path.join(__dirname, '../../controllers/pluginAuthController.js'), 'utf8');

  test('the check no longer short-circuits on the client-supplied value', () => {
    // The original defect was entirely an operator-order problem, so this pins
    // the shape: the condition must not begin by testing the attacker's own
    // parameter.
    //
    // Comments are stripped first — the fix's own doc comment QUOTES the old
    // broken line to explain it, and a naive match would flag that
    // explanation as the bug still being present. (Same trap handled in
    // #1164's suite.)
    const code = SRC
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/if\s*\(\s*redirect_uri\s*&&\s*codeData\.redirectUri/);
  });

  test('it branches on the SERVER-side stored value instead', () => {
    expect(SRC).toMatch(/if\s*\(\s*codeData\.redirectUri\s*\)/);
  });
});
