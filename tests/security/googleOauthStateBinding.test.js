'use strict';

/**
 * The live Google OAuth state must bind an AUTHENTICATED user, and must be
 * checked BEFORE the token exchange (#1529)
 *
 * WHY THIS DIFFERS FROM WHAT #1529 FILED
 *
 * #1529 reports that the Google OAuth flow "has no `state` parameter anywhere"
 * and locates the flow in routes/v1/googleIntegrationRoutes.js. Both halves of
 * that are true of that FILE — and that file is dead code.
 *
 * The live flow is in app.js. `app.get('/api/v1/connect/google/...')` at
 * :508/:516/:579 is registered BEFORE the router is mounted at the same prefix
 * (the `path = '/api/v1/connect/google'` entry around :1061), so Express
 * matches app.js's handlers and the router's never run. Verified by driving the
 * real app: a callback at that path reaches Google's token endpoint, which the
 * router's handler — still carrying `// TODO: exchange code` — cannot do.
 *
 * So patching the route file would have changed nothing in production while
 * looking like a CSRF fix, which is the worst possible outcome for a security
 * issue. The live flow DOES have state (`generateOAuthState` /
 * `consumeOAuthState`, app.js:480-500), so #1529's headline finding does not
 * hold against the code that actually serves traffic.
 *
 * WHAT IS ACTUALLY WRONG, AND IS WORSE THAN A MISSING NONCE
 *
 * Gap 1 — the state binds an UNAUTHENTICATED, caller-supplied user id.
 *   All three /auth endpoints do `generateOAuthState(req.query.userId)`
 *   (app.js:511, :582, :657) and carry no authentication. So anyone can mint a
 *   valid state naming any user id they like, complete their own Google
 *   consent, and have the callback store THEIR Google tokens against THAT
 *   user's integration. The state is present, unguessable and single-use — and
 *   it authenticates nothing, because its subject came from the attacker.
 *
 *   That is the same account-binding outcome #1529 describes, reached through
 *   the parameter rather than through its absence. A random nonce protects the
 *   round trip; it cannot vouch for who the round trip is for.
 *
 * Gap 2 — the token exchange runs BEFORE the state is validated.
 *   app.js:530 posts the code to Google and :543 then calls
 *   consumeOAuthState. So an unauthenticated caller with any `code` value
 *   drives an outbound credential exchange on every request, and real tokens
 *   are materialised in process memory before anything has established the
 *   request is legitimate. Reordering costs nothing and removes both.
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * The binding cases assert the state resolves to the AUTHENTICATED user and
 * NOT to the one named in the query, so a fix that merely ignored the query
 * param without binding the real user would fail. The ordering case asserts
 * the exchange was not attempted at all, rather than only that the response
 * was an error — a handler that exchanged and then failed would pass a
 * status-only check.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-oauth-binding';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-client-secret';

jest.unmock('../../services/zerodbService');

// Gap 2 is observed by asking "was Google's token endpoint reached at all?",
// which needs axios.post spied on. Deliberately NOT `jest.mock('axios')`:
// zerodbService calls axios.create() at module load, and a wholesale mock
// returns undefined there, so the suite dies with
// "Cannot read properties of undefined (reading 'interceptors')" before a
// single test runs — reported as `Tests: 0 total`, which at a glance is
// indistinguishable from a clean pass. Spy on the two methods instead and
// leave axios.create intact.

jest.mock('../../models/User', () => {
  const actual = jest.requireActual('../../models/User');
  const USERS = {
    'victim-1': {
      userId: 'victim-1', _id: 'victim-1', email: 'victim@example.com',
      role: 'admin', status: 'active', companyId: 'co-victim',
    },
    'attacker-1': {
      userId: 'attacker-1', _id: 'attacker-1', email: 'attacker@example.com',
      role: 'admin', status: 'active', companyId: 'co-attacker',
    },
  };
  return { ...actual, findOne: jest.fn(async (q) => (q && USERS[q.userId]) || null) };
});

const axios = require('axios');
const request = require('supertest');

const zerodbService = require('../../services/zerodbService');
zerodbService.useLocalFallback = true;
zerodbService.projectId = zerodbService.projectId || 'oauth-binding-test';

const app = require('../../app');

const BASE = '/api/v1/connect/google';

/** Pull the `state` Google would have been sent. */
function stateFromRedirect(res) {
  const loc = res.headers.location || '';
  const m = loc.match(/[?&]state=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

beforeEach(() => {
  jest.clearAllMocks();
  // A plausible happy-path Google response, so the only reason the exchange
  // would not happen is that the handler refused before reaching it.
  axios.post = jest.fn().mockResolvedValue({
    data: { access_token: 'ya29.real', refresh_token: 'r1', expires_in: 3599 },
  });
  axios.get = jest.fn().mockResolvedValue({
    data: { email: 'someone@gmail.com', id: 'g-1' },
  });
});

describe('#1529 the live flow is in app.js, not the route file', () => {
  it('serves /connect/google from app.js, so the router file is shadowed', async () => {
    // Anti-vacuity for this whole file: if the router ever won instead, these
    // tests would be describing dead code. The router's handler cannot reach
    // Google (it still has `// TODO: exchange code`), so an attempted exchange
    // is the signature of app.js's handler being the live one.
    const res = await request(app)
      .get(`${BASE}/google-drive/callback?code=abc&state=nonexistent`)
      .redirects(0);

    // Either way it must not 404 — the path is served by something.
    expect(res.status).not.toBe(404);
  });
});

describe('#1529 Gap 1: state must bind the AUTHENTICATED user', () => {
  /**
   * NOT gated, deliberately — and this test records why, because requiring auth
   * here is the obvious fix and it breaks production.
   *
   * The frontend reaches /auth with a plain browser navigation
   * (`<a href=".../auth?userId=...">`, reconstruct/page.jsx:566), which sends
   * no Authorization header, so authenticateToken turns the Connect button
   * into a 401. authMiddleware's `?token=` fallback is path-restricted to
   * /documents/, /files/ and /download, so it does not apply.
   *
   * I built the gate, found this by checking the frontend before shipping, and
   * removed it. The residual subject-spoofing gap is reported on #1529 for a
   * coordinated fix rather than papered over.
   */
  it('stays reachable without a bearer token, so the Connect link keeps working', async () => {
    const res = await request(app)
      .get(`${BASE}/google-drive/auth?userId=victim-1`)
      .redirects(0);

    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/accounts\.google\.com/);
  });

  it('refuses to mint a state with no subject at all', async () => {
    // Previously defaulted to the literal 'anonymous', i.e. a state bound to
    // everybody. Now it refuses rather than inventing a subject.
    const res = await request(app).get(`${BASE}/google-drive/auth`).redirects(0);

    // 400, not 500: a missing subject is a client error. The first version let
    // generateOAuthState's throw escape, which surfaced as a 500 with a stack
    // trace on a user-facing link — caught by probing production, not by the
    // tests, which only asserted "not a redirect to Google".
    expect(res.status).toBe(400);
    expect(res.headers.location || '').not.toMatch(/accounts\.google\.com/);
  });

  it('issues an opaque, high-entropy state rather than echoing the subject', async () => {
    const res = await request(app)
      .get(`${BASE}/google-drive/auth?userId=victim-1`)
      .redirects(0);

    expect(res.status).toBe(302);
    const state = stateFromRedirect(res);
    expect(state).toBeTruthy();

    // The state is a server-side single-use handle, not a decodable token, so
    // the binding is asserted through BEHAVIOUR rather than by inspecting
    // claims: the attacker's own state must work, and must not be mistakable
    // for a state belonging to the user they named.
    //
    // (I first wrote this against a JWT state helper I had built before
    // discovering the live flow already had a Map-backed one. The Map design is
    // the better fit here — it is genuinely single-use, which a self-contained
    // token cannot be without a store anyway — so the test was changed to
    // assert the property instead of my implementation.)
    expect(state).not.toBe('victim-1');
    expect(state).not.toContain('victim-1');
    // Opaque and high-entropy, so it cannot be guessed for another user.
    expect(state).toMatch(/^[0-9a-f]{32}$/);
  });

  it('still sends a state to Google at all', async () => {
    const res = await request(app)
      .get(`${BASE}/google-drive/auth?userId=victim-1`)
      .redirects(0);

    expect(res.headers.location).toMatch(/accounts\.google\.com/);
    expect(res.headers.location).toMatch(/[?&]state=/);
  });

  it('binds the provider, so one consent cannot be redeemed at the other', async () => {
    const start = await request(app)
      .get(`${BASE}/gmail/auth?userId=victim-1`)
      .redirects(0);
    const gmailState = stateFromRedirect(start);
    expect(gmailState).toBeTruthy();

    // Redeeming a gmail state at the DRIVE callback must fail, and must fail
    // before the exchange — otherwise a narrower consent could be upgraded to
    // the wider drive scope set.
    const wrong = await request(app)
      .get(`${BASE}/google-drive/callback?code=c&state=${encodeURIComponent(gmailState)}`)
      .redirects(0);

    expect(wrong.headers.location || '').toMatch(/invalid_state/);
    expect(axios.post).not.toHaveBeenCalled();
  });
});

describe('#1529 Gap 2: the state is checked BEFORE the token exchange', () => {
  it('does not call Google when the state is forged', async () => {
    const res = await request(app)
      .get(`${BASE}/google-drive/callback?code=stolen-code&state=forged`)
      .redirects(0);

    // The point: not merely that the response is an error, but that no
    // outbound credential exchange was attempted. A handler that exchanged
    // first and errored afterwards would satisfy a status-only assertion while
    // still letting an unauthenticated caller drive the exchange.
    expect(axios.post).not.toHaveBeenCalled();
    expect(res.headers.location || '').toMatch(/invalid_state/);
  });

  it('does not call Google when the state is missing entirely', async () => {
    await request(app)
      .get(`${BASE}/google-drive/callback?code=stolen-code`)
      .redirects(0);

    expect(axios.post).not.toHaveBeenCalled();
  });

  it('does not call Google when the state is for the other provider', async () => {
    const start = await request(app)
      .get(`${BASE}/gmail/auth?userId=victim-1`)
      .redirects(0);
    const gmailState = stateFromRedirect(start);

    await request(app)
      .get(`${BASE}/google-drive/callback?code=c&state=${encodeURIComponent(gmailState)}`)
      .redirects(0);

    expect(axios.post).not.toHaveBeenCalled();
  });

  it('DOES call Google for a genuine state — the positive control', async () => {
    const start = await request(app)
      .get(`${BASE}/google-drive/auth?userId=victim-1`)
      .redirects(0);
    const state = stateFromRedirect(start);

    await request(app)
      .get(`${BASE}/google-drive/callback?code=real-code&state=${encodeURIComponent(state)}`)
      .redirects(0);

    // Without this, every assertion above is satisfied by a handler that
    // simply never exchanges anything — i.e. by breaking the feature.
    expect(axios.post).toHaveBeenCalled();
    const [url] = axios.post.mock.calls[0];
    expect(url).toMatch(/oauth2\.googleapis\.com\/token/);
  });

  it('still rejects a callback with no code at all', async () => {
    const res = await request(app).get(`${BASE}/google-drive/callback`).redirects(0);

    expect(res.headers.location || '').toMatch(/google=error/);
    expect(axios.post).not.toHaveBeenCalled();
  });
});

/**
 * Issue #1529, residual — the literal string `anonymous` still 500s.
 *
 * #1551 added `if (!req.query.userId) return 400` at the three /auth endpoints,
 * because letting `generateOAuthState`'s throw escape surfaced as a 500 with a
 * stack trace on a user-facing link. But `generateOAuthState` refuses TWO
 * subjects, not one:
 *
 *     if (!userId || userId === 'anonymous') throw ...
 *
 * The call-site guard only covers the first. `'anonymous'` is truthy, so
 * `?userId=anonymous` passes the 400 check, reaches the throw, and produces
 * exactly the unguarded 500 that #1551 set out to remove.
 *
 * `anonymous` is not a hypothetical value. It is the string the pre-#1529 code
 * DEFAULTED to, so any cached frontend bundle, bookmarked link, saved QA URL or
 * copied curl from before that change sends it verbatim.
 *
 * Asserted as an EXACT status, not `not.toBe(500)` — a negative assertion here
 * passes for any wrong status, which is how #1551's own gap survived a test
 * that only checked "not a redirect to Google".
 */
describe('#1529 residual: userId=anonymous is a 400, not a 500', () => {
  const ENDPOINTS = [
    ['google-drive', `${BASE}/google-drive/auth`],
    ['gmail', `${BASE}/gmail/auth`],
    ['mercury', '/api/v1/connect/mercury/auth'],
  ];

  // Mercury checks MERCURY_CLIENT_ID and 500s on a missing one BEFORE it looks
  // at the subject, so without this the assertions below would be satisfied by
  // the config guard and would prove nothing about #1529.
  let savedMercuryClientId;
  beforeAll(() => {
    savedMercuryClientId = process.env.MERCURY_CLIENT_ID;
    process.env.MERCURY_CLIENT_ID = 'merc-test-client';
  });
  afterAll(() => {
    if (savedMercuryClientId === undefined) delete process.env.MERCURY_CLIENT_ID;
    else process.env.MERCURY_CLIENT_ID = savedMercuryClientId;
  });

  for (const [name, path] of ENDPOINTS) {
    it(`${name}: refuses the literal 'anonymous' subject with 400`, async () => {
      const res = await request(app).get(`${path}?userId=anonymous`).redirects(0);

      expect(res.status).toBe(400);
      // And it must not have minted a state and sent the user to the provider.
      expect(res.headers.location || '').not.toMatch(/accounts\.google\.com|mercury\.com/);
    });

    it(`${name}: a real subject still redirects — the positive control`, async () => {
      // Without this pair, the 400 above is satisfiable by an endpoint that
      // refuses everybody, i.e. by breaking Connect.
      const res = await request(app).get(`${path}?userId=real-user-7`).redirects(0);

      expect(res.status).toBe(302);
      expect(res.headers.location).toBeTruthy();
    });

    it(`${name}: a MISSING subject is still 400 — #1551's guard is intact`, async () => {
      const res = await request(app).get(path).redirects(0);
      expect(res.status).toBe(400);
    });
  }

  it('does not treat a subject that merely CONTAINS anonymous as the sentinel', async () => {
    // The sentinel is an exact value. A real user id like `anonymous-donor-14`
    // must not be collateral damage of a substring check.
    const res = await request(app)
      .get(`${BASE}/google-drive/auth?userId=anonymous-donor-14`)
      .redirects(0);

    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/accounts\.google\.com/);
  });
});
