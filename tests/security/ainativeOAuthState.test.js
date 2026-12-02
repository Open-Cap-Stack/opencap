'use strict';

/**
 * Issue #1751 — `GET /api/v1/auth/callback/ainative` never verified the OAuth
 * `state`. It parsed it ONLY to pull a PKCE `code_verifier` out of a
 * `"<anything>:<verifier>"` string, then minted a real 24h OCS access token and
 * a 7d refresh token and handed both to the browser in a redirect URL.
 *
 * Login CSRF. Reproduced against the real handler before the fix, with the
 * AINative endpoints stubbed:
 *
 *     query: { code: 'ATTACKER_CODE', state: 'x:ATTACKER_VERIFIER' }
 *     ->  https://opencapstack.com/auth/ainative/callback?token=<real signed JWT>
 *         claims: { userId: 'attacker-uid', email: 'attacker@evil.test', … }
 *
 * A victim who merely loads a URL ends up holding a valid OCS session for the
 * ATTACKER's identity. For a cap-table product that is a data-exfiltration
 * primitive, not a nuisance: everything the victim subsequently enters lands in
 * the attacker's tenant.
 *
 * PKCE is not a mitigation here — the attacker IS the client that began the
 * flow and supplies both halves, and a verifier carried in `state` travels
 * through the victim's browser, which defeats its purpose.
 *
 * ## THE ROLLOUT GATE, AND WHY THESE TESTS PIN BOTH SIDES OF IT
 *
 * There was no server-side initiation for this flow, so there was no signature
 * for the server to check. Turning on hard verification in one step would have
 * rejected every genuine login — a full SSO outage, strictly worse than the
 * bug (#1007/#1688: fail-closed is not automatically safe).
 *
 * So `AINATIVE_OAUTH_REQUIRE_STATE` gates enforcement, and this suite asserts
 * BOTH states deliberately:
 *
 *   flag ON  -> the attack is refused, and a server-minted state still works
 *   flag OFF -> a legacy unsigned state still logs in (no outage)
 *
 * The flag-OFF cases are not laxity being blessed; they are the evidence that
 * the flip is safe to make, and the honest record that CSRF is still open until
 * it is made. The issue's own strongest point was that the docs asserted a
 * control that did not exist — so understating what is enforced here would
 * repeat exactly that mistake.
 */

const path = require('path');

const REPO = path.join(__dirname, '../..');

const ATTACKER_PROFILE = {
  id: 'attacker-uid',
  sub: 'attacker-uid',
  email: 'attacker@evil.test',
  name: 'Attacker'
};

/**
 * Drive the REAL controller with axios stubbed at the transport, so the real
 * state signing/verification, the real redirect_uri construction and the real
 * token minting all execute.
 */
const withController = async (fn, env = {}) => {
  jest.resetModules();

  const savedEnv = { ...process.env };
  process.env.JWT_SECRET = 'test-jwt-secret-1751';
  process.env.FRONTEND_URL = 'https://opencapstack.com';
  process.env.API_HOST = 'api.opencapstack.com';
  process.env.AINATIVE_OAUTH_CLIENT_SECRET = 'client-secret';
  delete process.env.AINATIVE_OAUTH_REQUIRE_STATE;
  Object.assign(process.env, env);

  // eslint-disable-next-line global-require
  const axios = require('axios');
  const saved = { post: axios.post, get: axios.get };
  const posts = [];

  axios.post = async (url, body) => {
    posts.push({ url, params: new URLSearchParams(body) });
    if (url.includes('/oauth/token')) return { data: { access_token: 'ainative-tok' } };
    throw new Error(`unexpected POST ${url}`);
  };
  axios.get = async () => ({ data: ATTACKER_PROFILE });

  try {
    // eslint-disable-next-line global-require
    const controller = require(path.join(REPO, 'controllers/authController'));
    // eslint-disable-next-line global-require
    const jwt = require('jsonwebtoken');
    return await fn({ controller, jwt, posts });
  } finally {
    axios.post = saved.post;
    axios.get = saved.get;
    process.env = savedEnv;
  }
};

const mkRes = () => {
  const res = { redirects: [], statusCode: null, body: null };
  res.redirect = (u) => { res.redirects.push(u); return res; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.cookie = (name, value) => { res.setCookies = { ...(res.setCookies || {}), [name]: value }; return res; };
  res.clearCookie = () => res;
  return res;
};

/**
 * #2157: /start also sets a browser-binding cookie, and a signed state is only
 * honoured when presented with it. These helpers play "the same browser":
 * whatever cookie the last /start set is sent back on the next request.
 */
let browserCookies = {};

/** A callback request. `host` is attacker-controlled on a real request. */
const mkReq = (query, host = 'evil.attacker.test') => ({
  query,
  body: {},
  cookies: browserCookies,
  headers: {},
  get: (h) => (h.toLowerCase() === 'host' ? host : undefined)
});

const callbackRedirect = async (ctx, query, host) => {
  const res = mkRes();
  await ctx.controller.ainativeOAuthCallback(mkReq(query, host), res);
  return res.redirects[0] || '';
};

/** The minted access token's claims, or null if no token was issued. */
const mintedClaims = (ctx, url) => {
  if (!url || url.includes('/login?error')) return null;
  const m = url.match(/[?&]token=([^&]+)/);
  if (!m) return null;
  return ctx.jwt.decode(decodeURIComponent(m[1]));
};

/** Start a real flow and return the server-minted state. */
const serverMintedState = async (ctx) => {
  const res = mkRes();
  await ctx.controller.ainativeOAuthStart({ query: {}, body: {}, headers: {} }, res);
  browserCookies = res.setCookies || {};
  return new URL(res.body.authorizeUrl).searchParams.get('state');
};

/** The same browser redeeming code+state at exchange-token (#2157 flow). */
const exchangeAs = async (ctx, body) => {
  const res = mkRes();
  await ctx.controller.exchangeAINativeToken(
    { body, cookies: browserCookies, headers: {}, get: () => undefined }, res
  );
  return res;
};

beforeEach(() => { browserCookies = {}; });

describe('Issue #1751 — AINative OAuth state verification', () => {
  describe('ENFORCED (AINATIVE_OAUTH_REQUIRE_STATE=true)', () => {
    const ON = { AINATIVE_OAUTH_REQUIRE_STATE: 'true' };

    it('THE REPORTED ATTACK: an attacker-chosen state mints NO token', async () => {
      await withController(async (ctx) => {
        const url = await callbackRedirect(ctx, {
          code: 'ATTACKER_CODE',
          state: 'x:ATTACKER_VERIFIER'
        });

        expect(url).toContain('/login?error=invalid_state');
        expect(mintedClaims(ctx, url)).toBeNull();
      }, ON);
    });

    it('a completely absent state mints no token', async () => {
      await withController(async (ctx) => {
        const url = await callbackRedirect(ctx, { code: 'ATTACKER_CODE' });
        expect(mintedClaims(ctx, url)).toBeNull();
      }, ON);
    });

    it('a tampered signature on an otherwise real state is refused', async () => {
      await withController(async (ctx) => {
        const good = await serverMintedState(ctx);
        const [payload, sig] = good.split('.');
        const forged = `${payload}.${'A'.repeat(sig.length)}`;

        const url = await callbackRedirect(ctx, { code: 'X', state: forged });
        expect(url).toContain('invalid_state');
        expect(mintedClaims(ctx, url)).toBeNull();
      }, ON);
    });

    it('a tampered PAYLOAD is refused even though it is well-formed', async () => {
      await withController(async (ctx) => {
        const good = await serverMintedState(ctx);
        const sig = good.split('.')[1];
        const evil = Buffer.from(JSON.stringify({
          codeVerifier: 'ATTACKER_VERIFIER',
          flow: 'ainative_login',
          issuedAt: Date.now(),
          nonce: 'deadbeef'
        })).toString('base64url');

        const url = await callbackRedirect(ctx, { code: 'X', state: `${evil}.${sig}` });
        expect(mintedClaims(ctx, url)).toBeNull();
      }, ON);
    });

    it('AVAILABILITY: a server-minted state completes a real login', async () => {
      // The case that makes the enforcement safe to turn on. Weighted equally
      // with the refusals: a guard that blocks the attack and the users is not
      // a fix.
      //
      // #2157: the callback now hands code+state back to the frontend (no
      // session token in the URL), and the same browser redeems them at
      // exchange-token, which returns the session in the response body.
      await withController(async (ctx) => {
        const state = await serverMintedState(ctx);
        const url = await callbackRedirect(ctx, { code: 'REAL_CODE', state });
        expect(url).toContain('/auth/ainative/callback?code=REAL_CODE');
        expect(url).not.toContain('token=');

        const res = await exchangeAs(ctx, { code: 'REAL_CODE', state });
        expect(res.statusCode).toBe(200);
        expect(ctx.jwt.decode(res.body.accessToken).email).toBe('attacker@evil.test'); // the stubbed profile
        expect(res.body.refreshToken).toBeTruthy();
      }, ON);
    });

    it('the PKCE verifier reaches the provider from the SIGNED state', async () => {
      // The verifier is no longer client-chosen: it is minted server-side and
      // carried inside the signature, so it never passes through the browser
      // in a form a third party can pick.
      await withController(async (ctx) => {
        const state = await serverMintedState(ctx);
        await exchangeAs(ctx, { code: 'REAL_CODE', state });

        const tokenCall = ctx.posts.find((p) => p.url.includes('/oauth/token'));
        expect(tokenCall.params.get('code_verifier')).toBeTruthy();
        // And it is NOT the attacker's chosen string from the legacy format.
        expect(tokenCall.params.get('code_verifier')).not.toBe('ATTACKER_VERIFIER');
      }, ON);
    });
  });

  describe('NOT YET ENFORCED (flag off) — the rollout window, stated honestly', () => {
    it('a legacy unsigned state STILL logs in, so the deploy is not an outage', async () => {
      // This is the case that would have broken every real login had the guard
      // been turned on in one step. It passes deliberately.
      await withController(async (ctx) => {
        const url = await callbackRedirect(ctx, {
          code: 'LEGACY_CODE',
          state: 'x:LEGACY_VERIFIER'
        });
        expect(mintedClaims(ctx, url)).not.toBeNull();
      });
    });

    it('and CSRF is therefore still open until the flag is flipped — recorded, not implied', async () => {
      // Asserting the vulnerability still exists in this configuration, so
      // nobody reads this PR as having closed it by default. The issue's
      // sharpest finding was a doc claiming a control that did not exist;
      // a test suite that implied full closure would repeat that.
      await withController(async (ctx) => {
        const url = await callbackRedirect(ctx, {
          code: 'ATTACKER_CODE',
          state: 'x:ATTACKER_VERIFIER'
        });
        expect(mintedClaims(ctx, url)).not.toBeNull();
      });
    });

    it('a server-minted state is verified and used even with the flag off', async () => {
      await withController(async (ctx) => {
        const state = await serverMintedState(ctx);
        await exchangeAs(ctx, { code: 'REAL_CODE', state });

        const tokenCall = ctx.posts.find((p) => p.url.includes('/oauth/token'));
        expect(tokenCall.params.get('code_verifier')).toBeTruthy();
      });
    });
  });

  describe('redirect_uri is server configuration, never a request header', () => {
    it('the callback sends its own host, not the attacker-controlled Host', async () => {
      await withController(async (ctx) => {
        await callbackRedirect(ctx, { code: 'C', state: 'x:v' }, 'evil.attacker.test');

        const tokenCall = ctx.posts.find((p) => p.url.includes('/oauth/token'));
        expect(tokenCall.params.get('redirect_uri'))
          .toBe('https://api.opencapstack.com/api/v1/auth/callback/ainative');
        expect(tokenCall.params.get('redirect_uri')).not.toContain('evil.attacker.test');
      });
    });

    it('exchange-token ignores a caller-supplied redirect_uri', async () => {
      // Found while fixing the callback and not in the issue: this sibling had
      // `redirect_uri || <server default>`, so a caller could choose it — the
      // #1306 defect, which removes the binding a redirect_uri exists to give.
      await withController(async (ctx) => {
        const res = mkRes();
        await ctx.controller.exchangeAINativeToken({
          body: { code: 'C', redirect_uri: 'https://evil.attacker.test/steal' },
          headers: {},
          get: () => undefined
        }, res);

        const tokenCall = ctx.posts.find((p) => p.url.includes('/oauth/token'));
        expect(tokenCall.params.get('redirect_uri'))
          .toBe('https://api.opencapstack.com/api/v1/auth/callback/ainative');
      });
    });

    it('both sites derive it from the same helper', async () => {
      await withController(async (ctx) => {
        expect(ctx.controller._internal.ainativeCallbackUri())
          .toBe('https://api.opencapstack.com/api/v1/auth/callback/ainative');
      });
    });
  });

  describe('exchange-token honours the same gate', () => {
    it('refuses a call with no verifiable state when enforcement is on', async () => {
      await withController(async (ctx) => {
        const res = mkRes();
        await ctx.controller.exchangeAINativeToken({
          body: { code: 'ATTACKER_CODE', code_verifier: 'ATTACKER_VERIFIER' },
          headers: {}, get: () => undefined
        }, res);

        expect(res.statusCode).toBe(400);
        expect(ctx.posts.find((p) => p.url.includes('/oauth/token'))).toBeUndefined();
      }, { AINATIVE_OAUTH_REQUIRE_STATE: 'true' });
    });

    it('a verified state overrides a body-supplied code_verifier', async () => {
      // The point of binding the verifier is that the client no longer picks
      // it, so a signed one must win over anything in the body.
      await withController(async (ctx) => {
        const state = await serverMintedState(ctx);
        await exchangeAs(ctx, { code: 'C', code_verifier: 'ATTACKER_VERIFIER', state });

        const tokenCall = ctx.posts.find((p) => p.url.includes('/oauth/token'));
        expect(tokenCall.params.get('code_verifier')).not.toBe('ATTACKER_VERIFIER');
      }, { AINATIVE_OAUTH_REQUIRE_STATE: 'true' });
    });
  });

  describe('both AINative OAuth routes are rate-limited', () => {
    /**
     * Asserted against the REAL router's layer stack, not by reading the file.
     *
     * This gap was found by my own revert-each-piece check: removing the rate
     * limiter turned no test red, and it is one of the four things this change
     * actually delivers. `/callback/ainative` had none while `/exchange-token`
     * and `/ainative-login` beside it both did — and the callback is the one
     * that mints a 24h access token plus a 7d refresh token, so it was the
     * least protected and highest-value of the three.
     */
    const stackFor = (method, routePath) => {
      jest.resetModules();
      // eslint-disable-next-line global-require
      const router = require(path.join(REPO, 'routes/v1/authRoutes'));
      const layer = router.stack.find(
        (l) => l.route && l.route.path === routePath && l.route.methods[method]
      );
      return layer ? layer.route.stack.map((s) => s.name || '<anonymous>') : null;
    };

    it('/callback/ainative carries more than just the controller', () => {
      const stack = stackFor('get', '/callback/ainative');
      expect(stack).not.toBeNull();
      // Pre-fix this was exactly one handler: the controller.
      expect(stack.length).toBeGreaterThan(1);
    });

    it('/oauth/ainative/start carries more than just the controller', () => {
      const stack = stackFor('get', '/oauth/ainative/start');
      expect(stack).not.toBeNull();
      expect(stack.length).toBeGreaterThan(1);
    });

    it('the callback now has the same handler depth as its rate-limited siblings', () => {
      // Compared against a sibling rather than asserting a middleware's name:
      // the limiter is produced by a factory, so its function name is an
      // implementation detail that a refactor would change. What must hold is
      // that the callback is no longer the odd one out.
      const callback = stackFor('get', '/callback/ainative');
      const exchange = stackFor('post', '/exchange-token');
      expect(callback.length).toBeGreaterThanOrEqual(exchange.length);
    });
  });

  describe('the initiation endpoint', () => {
    it('returns an authorize URL carrying a signed state and an S256 challenge', async () => {
      await withController(async (ctx) => {
        const res = mkRes();
        await ctx.controller.ainativeOAuthStart({ query: {}, body: {}, headers: {} }, res);

        const url = new URL(res.body.authorizeUrl);
        expect(url.searchParams.get('code_challenge_method')).toBe('S256');
        expect(url.searchParams.get('code_challenge')).toBeTruthy();
        expect(url.searchParams.get('redirect_uri'))
          .toBe('https://api.opencapstack.com/api/v1/auth/callback/ainative');
        expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      });
    });

    it('never puts the raw verifier in the URL', async () => {
      // The whole point: the verifier must not be visible to, or choosable by,
      // whoever follows the link.
      await withController(async (ctx) => {
        const res = mkRes();
        await ctx.controller.ainativeOAuthStart({ query: {}, body: {}, headers: {} }, res);

        const url = new URL(res.body.authorizeUrl);
        const challenge = url.searchParams.get('code_challenge');
        // A challenge is a hash; the verifier itself appears nowhere.
        expect(url.searchParams.get('code_verifier')).toBeNull();
        expect(res.body.authorizeUrl).not.toContain('code_verifier');
        expect(challenge).toBeTruthy();
      });
    });

    it('two starts mint different states', async () => {
      await withController(async (ctx) => {
        const a = await serverMintedState(ctx);
        const b = await serverMintedState(ctx);
        expect(a).not.toBe(b);
      });
    });

    it('fails loudly rather than minting an unsigned state with no secret', async () => {
      // An empty-keyed HMAC still produces a stable signature, so every state
      // would verify and the control would look like it worked — the
      // fail-open-signature shape of #1062/#1336.
      await withController(async (ctx) => {
        delete process.env.JWT_SECRET;
        delete process.env.AINATIVE_OAUTH_STATE_SECRET;

        const res = mkRes();
        await ctx.controller.ainativeOAuthStart({ query: {}, body: {}, headers: {} }, res);
        expect(res.statusCode).toBe(500);
        expect(res.body.authorizeUrl).toBeUndefined();
      });
    });
  });
});
