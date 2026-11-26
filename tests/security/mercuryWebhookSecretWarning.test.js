/**
 * Issues #947 / #1062 / #1336 (point 1): the Mercury webhook's signature check
 * is wrapped in `if (webhookSecret)`, so an unset MERCURY_WEBHOOK_SECRET means
 * no verification at all on an endpoint that is unauthenticated by design.
 *
 * MERCURY_WEBHOOK_SECRET is unset in production right now, so the fail-open
 * condition is currently TRUE.
 *
 * WHAT THIS DOES, AND WHY IT IS NOT THE FIX
 *
 * The actual fix — invert the guard so a missing secret fails closed — cannot
 * land first. Doing so would reject every real Mercury webhook the instant it
 * deployed, trading a security hole for a broken payments integration. All
 * three issues reached the same conclusion, and the required ordering is:
 *
 *   1. an operator sets MERCURY_WEBHOOK_SECRET in production
 *   2. confirm real Mercury webhooks still verify
 *   3. THEN remove the `if (webhookSecret)` guard
 *
 * Step 1 is a production secret change and is not something an agent should
 * make. So what is added here is the piece #947 explicitly asked for and that
 * nothing implemented: a STARTUP WARNING, so the misconfiguration is visible
 * to whoever boots the service instead of being silent.
 *
 * This is observability, not enforcement. It does not close the hole. It makes
 * the hole announce itself every time the process starts, which is the most
 * that can be done without the operator step — and it means the gap cannot
 * persist simply because nobody knew.
 *
 * WHY WARN AND NOT THROW
 *
 * The Stripe precedent two blocks up in validateEnv ERRORS in production when
 * Stripe is enabled without STRIPE_WEBHOOK_SECRET. That is correct for Stripe
 * and wrong for Mercury today: erroring here takes production down on the next
 * deploy, since the variable is absent right now. The asymmetry is deliberate
 * and recorded in the code, so that after step 1 someone can promote this to
 * an error alongside removing the guard.
 */
process.env.SKIP_DB_SETUP = 'true';

const { validateEnvironment } = require('../../config/validateEnv');

/** Env keys this suite manipulates, restored after each case. */
const TOUCHED = ['MERCURY_API_KEY', 'MERCURY_OWNER_USER_ID', 'MERCURY_WEBHOOK_SECRET', 'NODE_ENV'];

let saved;
let warnSpy;

beforeEach(() => {
  saved = {};
  for (const k of TOUCHED) saved[k] = process.env[k];
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  for (const k of TOUCHED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  jest.restoreAllMocks();
});

/** Run validateEnvironment and collect everything it reported. */
function runValidation() {
  let result;
  let threw = null;
  try {
    result = validateEnvironment();
  } catch (e) {
    threw = e;
  }
  const logged = [
    ...warnSpy.mock.calls.map((c) => c.join(' ')),
    ...(console.error.mock?.calls || []).map((c) => c.join(' ')),
    ...(console.log.mock?.calls || []).map((c) => c.join(' ')),
  ].join('\n');
  const warnings = (result && result.warnings) || [];
  return { result, threw, logged, warnings, all: [...warnings, logged].join('\n') };
}

describe('#947/#1062/#1336 missing MERCURY_WEBHOOK_SECRET is announced at startup', () => {
  it('warns when Mercury is configured but the webhook secret is not', async () => {
    process.env.NODE_ENV = 'development';
    process.env.MERCURY_API_KEY = 'test-key';
    process.env.MERCURY_OWNER_USER_ID = 'owner-1';
    delete process.env.MERCURY_WEBHOOK_SECRET;

    const { all } = runValidation();

    expect(all).toMatch(/MERCURY_WEBHOOK_SECRET/);
  });

  it('the warning says what is actually at risk, not just that a var is missing', async () => {
    process.env.NODE_ENV = 'development';
    process.env.MERCURY_API_KEY = 'test-key';
    delete process.env.MERCURY_WEBHOOK_SECRET;

    const { all } = runValidation();

    // "X is not set" is not actionable. Whoever reads this needs to know the
    // endpoint accepts unsigned requests as a result.
    expect(all).toMatch(/unsigned|unauthenticated|not verified|verification/i);
  });

  it('warns in production too, where the condition is currently true', async () => {
    process.env.NODE_ENV = 'production';
    process.env.MERCURY_API_KEY = 'test-key';
    delete process.env.MERCURY_WEBHOOK_SECRET;

    const { all } = runValidation();

    expect(all).toMatch(/MERCURY_WEBHOOK_SECRET/);
  });

  it('does NOT throw in production — erroring would take the service down today', async () => {
    // The variable is absent in production right now, so promoting this to an
    // error would fail the next boot. That is the trap all three issues
    // document: the enforcement change must follow the operator step, never
    // precede it.
    process.env.NODE_ENV = 'production';
    process.env.MERCURY_API_KEY = 'test-key';
    delete process.env.MERCURY_WEBHOOK_SECRET;

    const { threw } = runValidation();

    // The test environment has no JWT_SECRET, ZERODB_API_KEY etc., so
    // production validation throws here for reasons that predate this change.
    // What matters is that MERCURY_WEBHOOK_SECRET is NOT among the errors —
    // asserting "does not throw" would be asserting something about the test
    // env's unrelated gaps, not about this rule.
    if (threw) {
      expect(threw.message).not.toMatch(/MERCURY_WEBHOOK_SECRET/);
    }
  });

  it('is reported as a warning, never an error, so it cannot fail a boot', async () => {
    // The direct form of the assertion above: regardless of what else is
    // missing, this rule contributes to `warnings` and never to `errors`.
    process.env.NODE_ENV = 'production';
    process.env.MERCURY_API_KEY = 'test-key';
    delete process.env.MERCURY_WEBHOOK_SECRET;

    const { threw, warnings, logged } = runValidation();

    const mentionedInWarnings = [...warnings, logged].join('\n').match(/MERCURY_WEBHOOK_SECRET/);
    expect(mentionedInWarnings).toBeTruthy();
    if (threw) {
      expect(threw.message).not.toMatch(/MERCURY_WEBHOOK_SECRET/);
    }
  });

  it('is silent when the secret IS set', async () => {
    process.env.NODE_ENV = 'development';
    process.env.MERCURY_API_KEY = 'test-key';
    process.env.MERCURY_WEBHOOK_SECRET = 'a-real-secret';

    const { all } = runValidation();

    expect(all).not.toMatch(/MERCURY_WEBHOOK_SECRET/);
  });

  it('is silent when Mercury is not configured at all', async () => {
    // No Mercury integration means no Mercury webhooks to verify, so warning
    // would be noise — and noisy warnings are how real ones get ignored.
    process.env.NODE_ENV = 'development';
    delete process.env.MERCURY_API_KEY;
    delete process.env.MERCURY_OWNER_USER_ID;
    delete process.env.MERCURY_WEBHOOK_SECRET;

    const { all } = runValidation();

    expect(all).not.toMatch(/MERCURY_WEBHOOK_SECRET/);
  });

  it('points at the issue, so the reader finds the ordering rather than guessing', async () => {
    process.env.NODE_ENV = 'development';
    process.env.MERCURY_API_KEY = 'test-key';
    delete process.env.MERCURY_WEBHOOK_SECRET;

    const { all } = runValidation();

    // Setting the secret is step 1 of 3; someone who sets it and stops has
    // left the guard in place. The issue number carries that context.
    expect(all).toMatch(/1336|947|1062/);
  });
});

describe('#947/#1062/#1336 the guard itself is untouched — this is not the fix', () => {
  it('handleWebhook still skips verification when the secret is unset', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../controllers/mercuryWebhookController.js'),
      'utf8'
    );
    // Asserted deliberately. If someone inverts this guard without the
    // operator having set the secret, production starts rejecting real Mercury
    // traffic — so this test failing is the signal that step 3 happened, and
    // whoever did it should confirm step 1 is done first.
    expect(src).toMatch(/if\s*\(\s*webhookSecret\s*\)/);
  });

  it('the raw-byte verification from #1336 point 2 is in place', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../controllers/mercuryWebhookController.js'),
      'utf8'
    );
    // Recorded because it is what makes the operator step SAFE to take:
    // before #1336's fix, setting the secret would have activated a verifier
    // hashing re-serialised JSON rather than the bytes Mercury signed — turning
    // a fail-open into a reject-everything.
    expect(src).toMatch(/req\.rawBody/);
    // Checks CODE, not prose: the file legitimately mentions
    // `JSON.stringify(req.body)` in a comment explaining what the old
    // implementation did, and uses `JSON.stringify(event)` for the audit
    // payload. So strip comment lines before asserting, otherwise this passes
    // or fails on documentation rather than behaviour.
    const code = src
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');
    expect(code).not.toMatch(/JSON\.stringify\(req\.body\)/);
  });

  it('the SAFE-matching scope fix from #947 is in place', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../controllers/mercuryWebhookController.js'),
      'utf8'
    );
    expect(src).toMatch(/queryRows\('safes',\s*\{\s*companyId\s*\}/);
  });
});
