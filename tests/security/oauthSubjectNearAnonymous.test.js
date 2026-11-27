/**
 * Issue #1668 — `isUnusableOAuthSubject` misses whitespace-only and
 * case-variant subjects, so `?userId=%20%20%20` mints a real OAuth state.
 *
 * Follow-up to #1644, which is correctly closed: the **500** on
 * `?userId=anonymous` is genuinely fixed. This is the residual, and it is a
 * different and lower severity.
 *
 * ## What actually happens, measured — NOT a 500
 *
 * Worth stating plainly, because the natural assumption (mine included, until I
 * probed it) is that these crash like #1644's case did. They do not:
 *
 *     "anonymous"            -> 400   <- #1644, fixed
 *     "ANONYMOUS"            -> 302
 *     " anonymous "          -> 302
 *     "   "                  -> 302
 *     "anonymous-donor-14"   -> 302   <- correct, a legitimate id
 *     "real-7"               -> 302   <- correct
 *
 * No stack trace, no error. The request SUCCEEDS and a usable state is minted:
 *
 *     GET /connect/google/gmail/auth?userId=%20%20%20
 *       ->  302, state minted: true
 *
 * So the live outcome is `oauthStates.set('   ', { provider, createdAt })` — a
 * state bound to a subject that is not a user. Which is materially the thing
 * `generateOAuthState`'s own comment objects to:
 *
 *     "a state bound to 'anonymous' is a state bound to everybody"
 *
 * `'   '` and `' anonymous '` are that same state, one `trim()` away;
 * `'ANONYMOUS'` is it exactly, one `toLowerCase()` away.
 *
 * ## Why it is worth two lines
 *
 * `'anonymous'` was never typed deliberately — it was the pre-#1529 DEFAULT,
 * arriving from cached bundles and bookmarked links (#1644's reasoning). The
 * same sources produce the same string with incidental whitespace from URL
 * construction or a copied line, and casing varies across hand-edited QA URLs.
 * The variants are as likely as the exact form that was worth fixing, and the
 * fix is two lines inside the single definition #1644 created.
 *
 * ## The trap, carried forward from #1644 and pinned here
 *
 * EXACT equality after trimming, never a prefix or substring test.
 * `anonymous-donor-14` is a legitimate user id and must keep redirecting. A
 * `startsWith('anonymous')` implementation passes every other assertion in this
 * file while breaking that one, which is why it gets its own cases rather than
 * a comment.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-client-secret';
process.env.MERCURY_CLIENT_ID = process.env.MERCURY_CLIENT_ID || 'test-mercury-id';
process.env.MERCURY_CLIENT_SECRET = process.env.MERCURY_CLIENT_SECRET || 'test-mercury-secret';

jest.unmock('../../services/zerodbService');

const request = require('supertest');

const zerodbService = require('../../services/zerodbService');
zerodbService.useLocalFallback = true;
zerodbService.projectId = zerodbService.projectId || 'oauth-subject-residual';

const app = require('../../app');

/**
 * Every connect endpoint that mints a state. Table-driven so a fourth is a
 * one-line addition rather than a copied describe block — the copy-drift that
 * caused #1644 in the first place.
 */
const AUTH_ENDPOINTS = [
  ['google-drive', '/api/v1/connect/google/google-drive/auth'],
  ['gmail', '/api/v1/connect/google/gmail/auth'],
  ['mercury', '/api/v1/connect/mercury/auth'],
];

const get = (path, userId) => (
  userId === undefined
    ? request(app).get(path)
    : request(app).get(`${path}?userId=${encodeURIComponent(userId)}`)
);

const stateFrom = (res) => {
  const m = (res.headers.location || '').match(/[?&]state=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : null;
};

describe('#1668 near-anonymous subjects must be refused', () => {
  describe.each(AUTH_ENDPOINTS)('%s', (_name, path) => {
    it.each([
      ['ANONYMOUS (case variant)', 'ANONYMOUS'],
      ['Anonymous (mixed case)', 'Anonymous'],
      ['surrounding whitespace', ' anonymous '],
      ['whitespace only', '   '],
      ['a tab', '\t'],
    ])('refuses %s with 400', async (_label, value) => {
      const res = await get(path, value);

      expect(res.status).toBe(400);
      // And crucially: no state is minted. A 400 that still populated
      // oauthStates would be a worse outcome than the 302.
      expect(stateFrom(res)).toBeNull();
    });

    it('refuses an ARRAY userId rather than keying a state on it', async () => {
      // `?userId=a&userId=b` arrives as an array. An array is not a subject and
      // must not reach oauthStates as a key.
      const res = await request(app).get(`${path}?userId=a&userId=b`);

      expect(res.status).toBe(400);
      expect(stateFrom(res)).toBeNull();
    });
  });
});

describe('#1668 the cases #1644 and #1551 already fixed stay fixed', () => {
  describe.each(AUTH_ENDPOINTS)('%s', (_name, path) => {
    it('still refuses the exact string anonymous (#1644)', async () => {
      const res = await get(path, 'anonymous');
      expect(res.status).toBe(400);
    });

    it('still refuses a missing userId (#1551)', async () => {
      const res = await get(path, undefined);
      expect(res.status).toBe(400);
    });
  });
});

describe('#1668 legitimate subjects must NOT become collateral damage', () => {
  describe.each(AUTH_ENDPOINTS)('%s', (_name, path) => {
    it.each([
      ['an id that starts with anonymous', 'anonymous-donor-14'],
      ['an id that contains anonymous', 'user-anonymous-2'],
      ['a short id that is a prefix of anonymous', 'anon'],
      ['an ordinary id', 'real-user-7'],
    ])('redirects %s to the provider', async (_label, value) => {
      // THE CASE A CARELESS FIX BREAKS. A prefix or substring test would reject
      // these while passing everything above.
      const res = await get(path, value);

      expect([302, 303, 307]).toContain(res.status);
      // A real subject gets a real state — proving the suite is not passing
      // because every request is refused.
      expect(stateFrom(res)).toBeTruthy();
    });

    it('keeps an id with incidental INNER whitespace working', async () => {
      // Trimming must not become "strip all whitespace": an id is opaque, and
      // only the empty-after-trim case is a non-subject.
      const res = await get(path, 'first last');
      expect([302, 303, 307]).toContain(res.status);
    });
  });
});

describe('#1668 the refusal boundary, in one place', () => {
  it('isUnusableOAuthSubject refuses exactly the right subjects', () => {
    // Readable in one assertion rather than inferred from ~40 HTTP cases.
    const { isUnusableOAuthSubject } = require('../../app');
    expect(typeof isUnusableOAuthSubject).toBe('function');

    for (const refused of [
      undefined, null, '', '   ', '\t', '\n',
      'anonymous', 'ANONYMOUS', 'Anonymous', ' anonymous ', ['a', 'b'], 42, {},
    ]) {
      expect(isUnusableOAuthSubject(refused)).toBe(true);
    }

    for (const allowed of [
      'real-user-7', 'anonymous-donor-14', 'user-anonymous-2', 'anon', 'first last',
    ]) {
      expect(isUnusableOAuthSubject(allowed)).toBe(false);
    }
  });

  it('every guard still routes through the one predicate', () => {
    // #1644's structural guarantee, re-pinned: no endpoint may hand-roll the
    // condition, or the next variant reintroduces the gap at that site only.
    const fs = require('fs');
    const path = require('path');
    const code = fs.readFileSync(path.join(__dirname, '../..', 'app.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    expect([...code.matchAll(/if\s*\(\s*!req\.query\.userId\s*\)/g)]).toEqual([]);
    // The throw plus one guard per connect endpoint.
    expect([...code.matchAll(/isUnusableOAuthSubject\s*\(/g)].length)
      .toBeGreaterThanOrEqual(1 + AUTH_ENDPOINTS.length);
  });
});
