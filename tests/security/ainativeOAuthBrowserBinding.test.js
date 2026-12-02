'use strict';

/**
 * The signed AINative OAuth state (#1751) was not bound to the browser that
 * started the flow, and a session token was delivered in a URL.
 *
 * ## The attack this suite reproduces
 *
 * `GET /auth/oauth/ainative/start` is unauthenticated. Anyone can call it, so
 * an ATTACKER can:
 *
 *   1. call /start themselves and receive a perfectly valid signed state S_A;
 *   2. follow the authorize URL with their OWN AINative account and stop at
 *      the redirect, holding the authorization code C_A;
 *   3. send the VICTIM's browser to
 *        /api/v1/auth/callback/ainative?code=C_A&state=S_A
 *      (or have the victim's frontend POST {code: C_A, state: S_A} to
 *      /auth/exchange-token).
 *
 * S_A verifies — it really was minted by this server — so turning on
 * AINATIVE_OAUTH_REQUIRE_STATE alone does not stop this. The victim's browser
 * is handed an OCS session for the attacker's identity: classic login CSRF.
 *
 * ## The fix pinned here
 *
 * /start also sets an HttpOnly, SameSite=Lax cookie holding a random nonce and
 * puts the nonce's SHA-256 into the signed state. The callback and
 * exchange-token compare the two. The attacker's state is bound to the
 * attacker's cookie, which the victim's browser does not have.
 *
 * And a signed-state login no longer puts the OCS access/refresh token in a
 * URL: the callback hands the code back to the frontend, which exchanges it
 * with a credentialed POST that returns the tokens in the response body.
 */

const path = require('path');

const REPO = path.join(__dirname, '../..');
const COOKIE = 'ocs_ainative_oauth';

const ATTACKER_PROFILE = {
  id: 'attacker-uid',
  sub: 'attacker-uid',
  email: 'attacker@evil.test',
  name: 'Attacker'
};

const withController = async (fn, env = {}) => {
  jest.resetModules();

  const savedEnv = { ...process.env };
  process.env.JWT_SECRET = 'test-jwt-secret-binding';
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
  const res = { redirects: [], statusCode: null, body: null, cookies: [], cleared: [] };
  res.redirect = (u) => { res.redirects.push(u); return res; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.cookie = (name, value, opts) => { res.cookies.push({ name, value, opts }); return res; };
  res.clearCookie = (name, opts) => { res.cleared.push({ name, opts }); return res; };
  return res;
};

const mkReq = ({ query = {}, body = {}, cookies = {} } = {}) => ({
  query,
  body,
  cookies,
  headers: {},
  get: () => undefined
});

/** One browser's /start: the state it is given and the cookie it stores. */
const startFlow = async (ctx) => {
  const res = mkRes();
  await ctx.controller.ainativeOAuthStart(mkReq(), res);
  const state = new URL(res.body.authorizeUrl).searchParams.get('state');
  const set = res.cookies.find((c) => c.name === COOKIE);
  return { state, cookies: set ? { [COOKIE]: set.value } : {}, setCookie: set };
};

const callback = async (ctx, query, cookies) => {
  const res = mkRes();
  await ctx.controller.ainativeOAuthCallback(mkReq({ query, cookies }), res);
  return { url: res.redirects[0] || '', res };
};

const exchange = async (ctx, body, cookies) => {
  const res = mkRes();
  await ctx.controller.exchangeAINativeToken(mkReq({ body, cookies }), res);
  return res;
};

/** Claims of an OCS access token minted into a redirect URL, or null. */
const tokenInUrl = (ctx, url) => {
  const m = url.match(/[?&]token=([^&]+)/);
  return m ? ctx.jwt.decode(decodeURIComponent(m[1])) : null;
};

const tokenCalls = (ctx) => ctx.posts.filter((p) => p.url.includes('/oauth/token'));

const ON = { AINATIVE_OAUTH_REQUIRE_STATE: 'true' };

describe('AINative OAuth state is bound to the browser that started the flow', () => {
  describe('THE ATTACK — attacker-minted state planted in a victim browser (flag on)', () => {
    it('callback: the victim (no binding cookie) is not issued a session', async () => {
      await withController(async (ctx) => {
        const attacker = await startFlow(ctx);

        const { url } = await callback(ctx, { code: 'ATTACKER_CODE', state: attacker.state }, {});

        expect(tokenInUrl(ctx, url)).toBeNull();
        expect(url).toContain('/login?error=invalid_state');
        expect(tokenCalls(ctx)).toHaveLength(0);
      }, ON);
    });

    it('callback: a victim holding its OWN, different binding cookie is refused', async () => {
      await withController(async (ctx) => {
        const attacker = await startFlow(ctx);
        const victim = await startFlow(ctx);

        const { url } = await callback(
          ctx, { code: 'ATTACKER_CODE', state: attacker.state }, victim.cookies
        );

        expect(tokenInUrl(ctx, url)).toBeNull();
        expect(url).toContain('/login?error=invalid_state');
      }, ON);
    });

    it('exchange-token: the attacker state without the matching cookie mints nothing', async () => {
      await withController(async (ctx) => {
        const attacker = await startFlow(ctx);

        const res = await exchange(ctx, { code: 'ATTACKER_CODE', state: attacker.state }, {});

        expect(res.statusCode).toBe(400);
        expect(res.body.accessToken).toBeUndefined();
        expect(tokenCalls(ctx)).toHaveLength(0);
      }, ON);
    });

    it('exchange-token: a mismatched cookie is refused too', async () => {
      await withController(async (ctx) => {
        const attacker = await startFlow(ctx);
        const victim = await startFlow(ctx);

        const res = await exchange(
          ctx, { code: 'ATTACKER_CODE', state: attacker.state }, victim.cookies
        );

        expect(res.statusCode).toBe(400);
        expect(tokenCalls(ctx)).toHaveLength(0);
      }, ON);
    });

    it('a signed state minted WITHOUT a binding is refused once enforcement is on', async () => {
      // A state from before this change carries no `bind` claim. Within its
      // 10-minute TTL it must not be usable as an unbound bearer state.
      await withController(async (ctx) => {
        // eslint-disable-next-line global-require
        const { createState } = require(path.join(REPO, 'utils/oauthState'));
        const unbound = createState(
          { codeVerifier: 'v', flow: 'ainative_login' },
          { envVar: 'AINATIVE_OAUTH_STATE_SECRET' }
        );

        const res = await exchange(ctx, { code: 'C', state: unbound }, {});
        expect(res.statusCode).toBe(400);
      }, ON);
    });
  });

  describe('HAPPY PATH — the browser that started the flow completes it (flag on)', () => {
    it('/start sets an HttpOnly, SameSite=Lax, short-lived binding cookie', async () => {
      await withController(async (ctx) => {
        const { setCookie } = await startFlow(ctx);

        expect(setCookie).toBeDefined();
        expect(setCookie.value).toMatch(/^[A-Za-z0-9_-]{32,}$/);
        expect(setCookie.opts.httpOnly).toBe(true);
        expect(setCookie.opts.sameSite).toBe('lax');
        expect(setCookie.opts.maxAge).toBeLessThanOrEqual(10 * 60 * 1000);
        expect(setCookie.opts.path).toBe('/api/v1/auth');
      }, ON);
    });

    it('the cookie is Secure in production', async () => {
      await withController(async (ctx) => {
        const { setCookie } = await startFlow(ctx);
        expect(setCookie.opts.secure).toBe(true);
      }, { ...ON, NODE_ENV: 'production' });
    });

    it('the raw nonce is never in the authorize URL — only its hash is in the state', async () => {
      await withController(async (ctx) => {
        const res = mkRes();
        await ctx.controller.ainativeOAuthStart(mkReq(), res);
        const nonce = res.cookies.find((c) => c.name === COOKIE).value;
        expect(res.body.authorizeUrl).not.toContain(nonce);
      }, ON);
    });

    it('callback hands the code back to the frontend WITHOUT a session token in the URL', async () => {
      await withController(async (ctx) => {
        const browser = await startFlow(ctx);

        const { url } = await callback(ctx, { code: 'REAL_CODE', state: browser.state }, browser.cookies);

        const u = new URL(url);
        expect(u.origin + u.pathname).toBe('https://opencapstack.com/auth/ainative/callback');
        expect(u.searchParams.get('code')).toBe('REAL_CODE');
        expect(u.searchParams.get('state')).toBe(browser.state);
        expect(u.searchParams.get('token')).toBeNull();
        expect(u.searchParams.get('refreshToken')).toBeNull();
        // The code is redeemed exactly once, by exchange-token.
        expect(tokenCalls(ctx)).toHaveLength(0);
      }, ON);
    });

    it('exchange-token with the matching cookie returns the session in the body', async () => {
      await withController(async (ctx) => {
        const browser = await startFlow(ctx);

        const res = await exchange(ctx, { code: 'REAL_CODE', state: browser.state }, browser.cookies);

        expect(res.statusCode).toBe(200);
        expect(ctx.jwt.decode(res.body.accessToken).email).toBe('attacker@evil.test');
        expect(res.body.refreshToken).toBeTruthy();
        const call = tokenCalls(ctx)[0];
        expect(call.params.get('code_verifier')).toBeTruthy();
        // One-time: the binding cookie is consumed.
        expect(res.cleared.map((c) => c.name)).toContain(COOKIE);
      }, ON);
    });
  });

  describe('flag OFF — backwards compatible, unchanged rollout window', () => {
    it('exchange-token without the cookie still logs in (frontend not yet sending credentials)', async () => {
      await withController(async (ctx) => {
        const browser = await startFlow(ctx);
        const res = await exchange(ctx, { code: 'C', state: browser.state }, {});
        expect(res.statusCode).toBe(200);
      });
    });

    it('a legacy unsigned state still gets the old token redirect', async () => {
      await withController(async (ctx) => {
        const { url } = await callback(ctx, { code: 'LEGACY', state: 'x:LEGACY_VERIFIER' }, {});
        expect(tokenInUrl(ctx, url)).not.toBeNull();
      });
    });

    it('a signed state is bounced to the frontend without a token in the URL', async () => {
      await withController(async (ctx) => {
        const browser = await startFlow(ctx);
        const { url } = await callback(ctx, { code: 'C', state: browser.state }, {});
        expect(tokenInUrl(ctx, url)).toBeNull();
        expect(new URL(url).searchParams.get('code')).toBe('C');
      });
    });
  });
});
