/**
 * Issue #1325: the auth and OAuth paths read ZERODB_BASE_URL as a fallback and
 * then append their own prefix, so a base URL ending in `/api/v1` produces a
 * doubled path that 404s without reaching the resource.
 *
 *   middleware/authMiddleware.js:21   const AINATIVE_API_URL =
 *   controllers/authController.js:24    process.env.AINATIVE_API_URL
 *                                       || process.env.ZERODB_BASE_URL
 *                                       || 'https://api.ainative.studio';
 *
 * The same expression, copy-pasted into two files, feeding ten call sites in
 * three different prefix styles.
 *
 * WHAT I VERIFIED LIVE BEFORE CHANGING ANYTHING
 *
 * #1325 warns — correctly — that these are the login, OAuth and
 * token-validation paths, that this repo has already had one prod login outage
 * from a ZeroDB config mismatch, and that the three prefix styles mean the
 * right base URL is not the same string for every call. So each style was
 * checked against the real API using the 401-vs-404 discriminator the issue
 * proposes. Results (api.ainative.studio):
 *
 *   GET  /api/v1/auth/me          401 Not authenticated      <- REACHED, correct
 *   GET  /api/v1/api/v1/auth/me   404 Not found              <- the doubling
 *   GET  /v1/oauth/token          405 Method Not Allowed     <- REACHED, correct
 *   POST /api/v1/auth/login       422 password required      <- REACHED, correct
 *   GET  /oauth/userinfo          404 Not found
 *   GET  /v1/oauth/userinfo       404 Not found
 *   GET  /api/v1/oauth/userinfo   404 Not found
 *
 * So all three prefix STYLES are right as written, and #1325's point 3 needs no
 * corrections: /api/v1/... and /v1/oauth/token both reach their handlers, and
 * the login 404 on GET was simply a POST-only route (422 on POST proves it
 * resolves). The userinfo endpoint does not exist under any prefix — but that
 * call is deliberately a try-first with two documented fallbacks
 * (`// Try /oauth/userinfo first` → `/api/v1/auth/me` → decode the JWT), each
 * in its own try/catch, so its 404 is handled by design rather than a bug.
 *
 * Conclusion: the ONLY defect is the fallback itself, which is #1325's own
 * point 4 and its preferred fix.
 *
 * THE PRODUCTION STATE, WHICH THE ISSUE COULD NOT CHECK
 *
 * #1325 reasons from the DOCUMENTED value of ZERODB_BASE_URL (.env.example,
 * docker-compose, the project context doc all show it ending in `/api/v1`).
 * Checked against the live opencapstack.com service — names and shape only, no
 * values read:
 *
 *   AINATIVE_API_URL   SET,  does not end in /api/v1
 *   ZERODB_BASE_URL    SET,  does not end in /api/v1
 *
 * Two consequences. First, the issue's "currently masked because
 * AINATIVE_API_URL is set" reading is right, so this is latent rather than
 * live — no operator-ordering problem, the fix can land in one step. Second,
 * and more importantly: production's ZERODB_BASE_URL does NOT match its own
 * documentation, so a fix that assumed the documented shape would be wrong
 * about the deployed reality. The normalisation below is therefore idempotent
 * and correct for BOTH shapes rather than converting one into the other.
 */
process.env.SKIP_DB_SETUP = 'true';

// Issue #1512: opt out of tests/setup.js's repo-wide zerodbService mock.
//
// The cross-implementation cases at the bottom of this file compare
// normalizeAuthBaseUrl against the REAL zerodbService.normalizeBaseURL, which
// the global mock factory does not implement — so without this they threw
// `TypeError: zerodbService.normalizeBaseURL is not a function` and the drift
// check was worthless.
//
// That is instance 3 of the blind spot #1512 tracks, and it is mine. I missed
// it because of trap 2 documented in tests/setup.js: bare `npx jest <path>`
// does NOT load config/jest.config.js, so it never applies that setup file and
// the suite passed 25/25 under the command I was verifying with. It fails under
//
//     NODE_ENV=test npx jest --config config/jest.config.js <path>
//
// which is the only command whose result means anything for a suite that
// touches a globally-mocked module. Verified both ways after this change.
jest.unmock('../../services/zerodbService');

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

/** Strip comment lines so assertions are about code, not prose. */
const codeOf = (src) =>
  src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

const AUTH_FILES = ['middleware/authMiddleware.js', 'controllers/authController.js'];

describe('#1325 ZERODB_BASE_URL is no longer an unnormalised auth base URL', () => {
  it.each(AUTH_FILES)('%s does not take ZERODB_BASE_URL verbatim', (rel) => {
    const code = codeOf(read(rel));

    // The defect is the bare fallback: a DATABASE base URL used as an AUTH
    // base URL, unnormalised, with /api/v1 appended afterwards. Whether it is
    // dropped or normalised, what must not survive is the raw expression.
    const bareFallback = /process\.env\.AINATIVE_API_URL\s*\|\|\s*process\.env\.ZERODB_BASE_URL\s*\|\|/;
    expect(code).not.toMatch(bareFallback);
  });

  it('the resolver exists in exactly one place, not copy-pasted', () => {
    // #1325 point 2: the two files carried the identical expression
    // independently, which is why #1082's fix to zerodbService did not reach
    // either of them. One definition means the next correction lands once.
    const occurrences = AUTH_FILES.map((rel) => {
      const code = codeOf(read(rel));
      return (code.match(/process\.env\.ZERODB_BASE_URL/g) || []).length;
    });
    const total = occurrences.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(1);
  });

  it('both files resolve the auth base URL through the shared helper', () => {
    for (const rel of AUTH_FILES) {
      expect(codeOf(read(rel))).toMatch(/resolveAuthBaseUrl/);
    }
  });
});

describe('#1325 the shared resolver normalises both documented and deployed shapes', () => {
  const { resolveAuthBaseUrl } = require('../../utils/authBaseUrl');

  afterEach(() => {
    delete process.env.AINATIVE_API_URL;
    delete process.env.ZERODB_BASE_URL;
  });

  it('strips a trailing /api/v1 so appending /api/v1/... cannot double', () => {
    process.env.AINATIVE_API_URL = 'https://api.ainative.studio/api/v1';
    expect(resolveAuthBaseUrl()).toBe('https://api.ainative.studio');
  });

  it('leaves a bare host unchanged — the shape production actually has', () => {
    // Verified live: production's AINATIVE_API_URL does NOT end in /api/v1,
    // contrary to the documentation the issue reasons from. A fix that
    // "corrected" this shape would have broken the deployed configuration.
    process.env.AINATIVE_API_URL = 'https://api.ainative.studio';
    expect(resolveAuthBaseUrl()).toBe('https://api.ainative.studio');
  });

  it('is idempotent — normalising twice equals normalising once', () => {
    process.env.AINATIVE_API_URL = 'https://api.ainative.studio/api/v1';
    const once = resolveAuthBaseUrl();
    process.env.AINATIVE_API_URL = once;
    expect(resolveAuthBaseUrl()).toBe(once);
  });

  it('tolerates a trailing slash', () => {
    process.env.AINATIVE_API_URL = 'https://api.ainative.studio/api/v1/';
    expect(resolveAuthBaseUrl()).toBe('https://api.ainative.studio');
  });

  it('does NOT strip a lookalike proxy path', () => {
    // #1082's own caveat: /api/v1-gateway is a different path, not a suffix to
    // remove. The match must be segment-exact and anchored.
    process.env.AINATIVE_API_URL = 'https://gw.example.test/api/v1-gateway';
    expect(resolveAuthBaseUrl()).toBe('https://gw.example.test/api/v1-gateway');
  });

  it('adds a scheme when the value is a bare hostname', () => {
    process.env.AINATIVE_API_URL = 'api.ainative.studio';
    expect(resolveAuthBaseUrl()).toBe('https://api.ainative.studio');
  });

  it('falls back to the public API host when nothing is configured', () => {
    expect(resolveAuthBaseUrl()).toBe('https://api.ainative.studio');
  });

  it('does NOT fall back to ZERODB_BASE_URL', () => {
    // #1325 point 4, the cleanest fix: the fallback chain conflated a DATABASE
    // base URL with an AUTH base URL, and that conflation is what made the
    // doubling possible at all. A ZeroDB URL pointing somewhere else entirely
    // would have silently become the auth endpoint.
    process.env.ZERODB_BASE_URL = 'https://zerodb.internal.test/api/v1';
    expect(resolveAuthBaseUrl()).toBe('https://api.ainative.studio');
  });

  it('prefers AINATIVE_API_URL when both are set', () => {
    process.env.AINATIVE_API_URL = 'https://auth.example.test';
    process.env.ZERODB_BASE_URL = 'https://zerodb.internal.test/api/v1';
    expect(resolveAuthBaseUrl()).toBe('https://auth.example.test');
  });
});

describe('#1325 the call-site prefixes verified live are left alone', () => {
  // #1325's point 3 asked for each prefix style to be reconciled against the
  // real API. They were (see the header), and all three are correct — so this
  // pins them rather than changing them. A future "tidy-up" that unified them
  // on /api/v1/... would BREAK /v1/oauth/token, which reaches its handler at
  // that exact path and 404s under /api/v1/oauth/token.
  it('the OAuth token call keeps its /v1/oauth/token prefix', () => {
    const code = codeOf(read('controllers/authController.js'));
    expect(code).toMatch(/\/v1\/oauth\/token/);
    expect(code).not.toMatch(/\/api\/v1\/oauth\/token/);
  });

  it('the auth/me calls keep their /api/v1 prefix', () => {
    const code = codeOf(read('controllers/authController.js'));
    expect(code).toMatch(/\/api\/v1\/auth\/me/);
  });

  it('the userinfo call retains its documented fallback chain', () => {
    // It 404s under every prefix tried live, but it is a try-first with two
    // fallbacks, so that is handled rather than broken. Pinned so nobody
    // "fixes" the 404 by removing the fallbacks that make it safe.
    const src = read('controllers/authController.js');
    expect(src).toMatch(/oauth\/userinfo/);
    expect(src).toMatch(/\/api\/v1\/auth\/me/);
  });
});

describe('#1325 the duplicated normaliser cannot drift from zerodbService\'s', () => {
  // utils/authBaseUrl deliberately does NOT import zerodbService.normalizeBaseURL,
  // because zerodbService builds an axios client and attaches interceptors at
  // module load — requiring it from a config helper pulled that side effect into
  // controllers/authController's graph and broke
  // tests/unit/controllers/authController.test.js outright (the suite mocks
  // axios, so `this.client.interceptors` was undefined and the whole file failed
  // to run rather than failing a case).
  //
  // The cost of that decision is a duplicated eight-character regex, which is
  // the #984 drift risk in miniature. So rather than trust the two to stay
  // identical, this asserts they agree on every input that matters — including
  // the ones where a naive reimplementation would differ.
  const { normalizeAuthBaseUrl } = require('../../utils/authBaseUrl');

  const CASES = [
    'https://api.ainative.studio/api/v1',
    'https://api.ainative.studio/api/v1/',
    'https://api.ainative.studio',
    'https://gw.example.test/api/v1-gateway',
    'https://gw.example.test/api/v1/sub',
    'api.ainative.studio',
    'http://localhost:8000/api/v1',
    'https://x.test/api/v1/api/v1',
  ];

  it.each(CASES)('agrees with zerodbService.normalizeBaseURL on %p', (input) => {
    // Required lazily and inside the test, so the axios-client side effect
    // stays out of this file's module graph — the same reason the helper does
    // not import it.
    // eslint-disable-next-line global-require
    const zerodbService = require('../../services/zerodbService');
    expect(normalizeAuthBaseUrl(input)).toBe(zerodbService.normalizeBaseURL(input));
  });

  it('strips only ONE trailing /api/v1, not repeated ones', () => {
    // Pinned explicitly: a greedy or looping strip would turn
    // /api/v1/api/v1 into the bare host, hiding a genuinely misconfigured
    // value instead of leaving it visible.
    expect(normalizeAuthBaseUrl('https://x.test/api/v1/api/v1')).toBe('https://x.test/api/v1');
  });
});
