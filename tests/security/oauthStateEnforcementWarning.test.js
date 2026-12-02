/**
 * Issue #1780: #1751 closed the AINative SSO login-CSRF hole, but gated
 * ENFORCEMENT behind `AINATIVE_OAUTH_REQUIRE_STATE` — which is NOT SET in
 * production. So both doors still accept an absent or unsigned `state`:
 *
 *   GET  /api/v1/auth/callback/ainative
 *   POST /api/v1/auth/exchange-token
 *
 * The gate is deliberate: the live frontend posts `code`/`code_verifier` with
 * no state, so requiring one before the frontend routes through
 * `ainativeOAuthStart` would turn a CSRF hole into a total SSO outage — the
 * #1007/#1688 shape where fail-closed is not automatically safe.
 *
 * What was missing is that the residual lived only in a code comment on a
 * CLOSED issue, which is where an unperformed operator step goes to die. The
 * boot warning puts it in the deploy log every time, following the
 * MERCURY_WEBHOOK_SECRET rule in the same file (#1336/#947/#1062), which exists
 * for exactly this reason and says so: "the gap must not persist merely because
 * nothing announces it."
 *
 * THE CASE THAT MATTERS MOST IS `REQUIRE_STATE=1`.
 *
 * Both gates parse `=== 'true'` after lowercasing, so `1`, `yes` and `on` all
 * read as OFF. A warning that spelled its own check as
 * `!process.env.AINATIVE_OAUTH_REQUIRE_STATE` would go SILENT for exactly those
 * values while the gates stayed open — an operator sets `=1`, sees no warning,
 * and concludes the hole is closed. That is a worse outcome than no warning at
 * all, and it is the trap validateEnv's own x402 rule names: "a warning that
 * disagrees with the thing it reports on is worse than none."
 *
 * So the predicate is SHARED (`utils/oauthState.isStateEnforced`) and both
 * authController gates were repointed at it in the same change. These tests
 * assert the sharing behaviourally — same inputs, same answer — rather than by
 * reading the source, because a shared import that someone later re-inlines
 * would still pass a grep.
 */

const path = require('path');

const VALIDATE = path.join(__dirname, '..', '..', 'config', 'validateEnv.js');
const OAUTH_STATE = path.join(__dirname, '..', '..', 'utils', 'oauthState.js');

/** Env keys this suite manipulates; restored after every case. */
const TOUCHED = [
  'AINATIVE_OAUTH_REQUIRE_STATE',
  'AINATIVE_OAUTH_CLIENT_ID',
  'AINATIVE_OAUTH_CLIENT_SECRET',
];

let saved;

beforeEach(() => {
  saved = {};
  TOUCHED.forEach((k) => {
    saved[k] = process.env[k];
    delete process.env[k];
  });
  jest.resetModules();
});

afterEach(() => {
  TOUCHED.forEach((k) => {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  });
  jest.restoreAllMocks();
});

/** Run the real validator and collect everything it warned about. */
function warningsFrom() {
  const lines = [];
  jest.spyOn(console, 'warn').mockImplementation((msg) => lines.push(String(msg)));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const { validateEnvironment } = require(VALIDATE);
  try {
    validateEnvironment();
  } catch (_) {
    // Missing unrelated required vars can throw in some NODE_ENVs. The warning
    // list is pushed before any throw, so the assertions below still hold —
    // and swallowing here keeps this suite from depending on the rest of the
    // environment being complete.
  }
  return lines;
}

const mentionsFlag = (lines) =>
  lines.filter((l) => /AINATIVE_OAUTH_REQUIRE_STATE/.test(l));

describe('#1780 the unenforced OAuth state is announced at boot', () => {
  it('warns when SSO is configured and the flag is unset', () => {
    process.env.AINATIVE_OAUTH_CLIENT_ID = 'f064e124-9a9e-4ccd-92dc-f7c3b62c9190';

    const hits = mentionsFlag(warningsFrom());
    expect(hits).toHaveLength(1);
    // The message has to carry the consequence and the ordering constraint,
    // not just name the variable — an operator who reads only this line must
    // not conclude "set it and move on".
    expect(hits[0]).toMatch(/callback\/ainative/);
    expect(hits[0]).toMatch(/exchange-token/);
    expect(hits[0]).toMatch(/ATTACKER/);
    expect(hits[0]).toMatch(/Do NOT just set this/);
    expect(hits[0]).toMatch(/#1780/);
  });

  it('goes quiet once the flag is genuinely enabled', () => {
    process.env.AINATIVE_OAUTH_CLIENT_ID = 'f064e124';
    process.env.AINATIVE_OAUTH_REQUIRE_STATE = 'true';

    expect(mentionsFlag(warningsFrom())).toHaveLength(0);
  });

  it('accepts the case and whitespace variants the gates accept', () => {
    process.env.AINATIVE_OAUTH_CLIENT_ID = 'f064e124';
    for (const value of ['TRUE', 'True', '  true  ']) {
      jest.resetModules();
      process.env.AINATIVE_OAUTH_REQUIRE_STATE = value;
      // `String(v).toLowerCase() === 'true'` does not trim, so '  true  ' is
      // OFF — and the warning must agree with that rather than being lenient.
      const expected = value.toLowerCase() === 'true' ? 0 : 1;
      expect(mentionsFlag(warningsFrom())).toHaveLength(expected);
    }
  });

  /**
   * The load-bearing case. These are the values an operator plausibly types
   * believing they have switched the control on.
   */
  it.each(['1', 'yes', 'on', 'enabled', 'y'])(
    'still warns for REQUIRE_STATE=%s, which the gates read as OFF',
    (value) => {
      process.env.AINATIVE_OAUTH_CLIENT_ID = 'f064e124';
      process.env.AINATIVE_OAUTH_REQUIRE_STATE = value;

      expect(mentionsFlag(warningsFrom())).toHaveLength(1);
    }
  );

  it('stays silent when AINative SSO is not configured at all', () => {
    // Noisy warnings are how real ones get ignored — the reason the sibling
    // Mercury rule gates on MERCURY_API_KEY.
    expect(mentionsFlag(warningsFrom())).toHaveLength(0);
  });

  it('fires on CLIENT_SECRET alone, not only CLIENT_ID', () => {
    process.env.AINATIVE_OAUTH_CLIENT_SECRET = 'shh';
    expect(mentionsFlag(warningsFrom())).toHaveLength(1);
  });
});

describe('#1780 the warning and the gates cannot disagree', () => {
  /**
   * Asserted BEHAVIOURALLY, over the values where a re-spelled check would
   * diverge. A source-level assertion that the import exists would still pass
   * if someone later re-inlined the expression at one gate.
   */
  it.each([
    [undefined, false],
    ['true', true],
    ['TRUE', true],
    ['1', false],
    ['yes', false],
    ['on', false],
    ['false', false],
    ['', false],
  ])('isStateEnforced(%s) === %s, and the warning is its inverse', (value, enforced) => {
    process.env.AINATIVE_OAUTH_CLIENT_ID = 'f064e124';
    if (value === undefined) delete process.env.AINATIVE_OAUTH_REQUIRE_STATE;
    else process.env.AINATIVE_OAUTH_REQUIRE_STATE = value;

    // eslint-disable-next-line global-require, import/no-dynamic-require
    const { isStateEnforced } = require(OAUTH_STATE);
    expect(isStateEnforced()).toBe(enforced);

    jest.resetModules();
    expect(mentionsFlag(warningsFrom())).toHaveLength(enforced ? 0 : 1);
  });

  it('authController derives both gates from the shared predicate', () => {
    // Not a substitute for the behavioural cases above — a guard against the
    // specific regression of re-inlining the parse, which would reintroduce
    // the =1 divergence silently.
    const src = require('fs').readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'authController.js'),
      'utf8'
    );
    const inlined = src.match(/process\.env\.AINATIVE_OAUTH_REQUIRE_STATE\s*\|\|/g) || [];
    expect(inlined).toHaveLength(0);
    // Two state gates (callback, exchange-token), plus the #2157 browser-binding
    // check, which reads the same predicate rather than its own copy.
    expect((src.match(/isStateEnforced\(\)/g) || []).length).toBeGreaterThanOrEqual(2);
  });
});
