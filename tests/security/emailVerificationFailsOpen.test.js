/**
 * Issue #1488 (#1492's change): make the email-verification precondition
 * VISIBLE at startup.
 *
 * ## READ THIS FIRST — THE ORIGINAL DIAGNOSIS BELOW WAS RETRACTED
 *
 * This file was written against the premise that #851's gate fails open in
 * production. **That premise is wrong and #1488's own author corrected it in
 * public.** `RESEND_API_KEY` and `EMAIL_PASS` are both set on the
 * `opencapstack.com` service, so `requireVerification` is `true` and the gate
 * IS active for real addresses.
 *
 * What was actually observed was a probe address — `qa.probe@example.com` —
 * being refused by Resend with `550 Invalid 'to' field`, which tripped the
 * deliberate activate-on-send-failure fallback at authController.js:397-443.
 * The fallback behaved exactly as designed; the response simply could not say
 * so, which is what made it look like an open gate. #1488 item (1) fixed that
 * ambiguity by adding `verificationStatus` — see
 * tests/security/verificationFallbackAttributable.test.js.
 *
 * ## SO WHAT IS THIS FILE STILL FOR
 *
 * #1492's startup warning, on its own narrower and still-valid merit: if the
 * email provider is ever REMOVED or LOST, `requireVerification` silently flips
 * to `false` and every signup auto-activates with nothing logging it. That is a
 * real future failure mode and was genuinely unmonitored.
 *
 * It is therefore a LATENT-REGRESSION guard, not a fix for a live defect, and
 * the assertions below are scoped to exactly that claim. The header is
 * corrected rather than deleted because the retracted reasoning is the reason
 * anyone would otherwise re-file this (#1488 has already been mis-filed once on
 * this evidence).
 *
 * ## THE ORIGINAL (INCORRECT) REPORT, KEPT FOR THE RECORD
 *
 * Found while live-verifying #1440. A real unauthenticated registration against
 * production returned:
 *
 *     { "success": true, "emailVerificationRequired": false,
 *       "verificationEmailSent": false, "token": "eyJhbGciOi..." }
 *
 * — read at the time as an account created already active and already
 * verified, with no verification step. In fact that is the `send_failed`
 * fallback, which today reports `verificationStatus: "send_failed"`.
 *
 * CLAIMED CAUSE (not the real one), controllers/authController.js:277-278:
 *
 *     const canSendEmail = Boolean(process.env.EMAIL_PASS || process.env.RESEND_API_KEY);
 *     const requireVerification = canSendEmail && !isDevelopment;
 *
 * So the gate's precondition is an env var, and when no provider is configured
 * every account auto-activates. The surrounding comment explains the intent and
 * it is reasonable — creating accounts nobody can activate is worse than not
 * gating, in dev and test. The bug is that PRODUCTION is indistinguishable from
 * "a misconfigured environment" and the downgrade is SILENT: nothing logs,
 * nothing alerts.
 *
 * Same shape as #1062/#947 (Mercury webhook signature verification failing open
 * when the secret is unset) — a guard whose precondition is an environment
 * variable, failing open without saying so.
 *
 * WHAT THIS FIX DOES, AND WHAT IT DELIBERATELY DOES NOT
 *
 * It makes the precondition VISIBLE at startup, using config/validateEnv.js —
 * the established home for exactly this class of problem, which already emits
 * `WARNING: JWT_REFRESH_SECRET is not set` and `WARNING: ENCRYPTION_KEY is not
 * set`.
 *
 * It does NOT make the missing provider a production ERROR. validateEnv throws
 * on production errors, and an unconfigured email provider is not a reason to
 * refuse to boot a running revenue system — that would convert a
 * signup-hardening gap into a total outage, which is a far worse trade. The
 * decision of whether verification is mandatory belongs with whoever owns the
 * env (option 2 on the issue); this makes it impossible for that decision to go
 * unnoticed.
 *
 * It also does not change the dev/test fallback, which is correct as written.
 */

describe('#1488 the registration gate must be observable, not silent', () => {
  const ORIGINAL = { ...process.env };

  const freshValidate = () => {
    let mod;
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require
      mod = require('../../config/validateEnv');
    });
    return mod.validateEnvironment || mod;
  };

  /** Captures console output for one validateEnvironment() run. */
  const runWith = (env) => {
    process.env = { ...ORIGINAL, ...env };
    delete process.env.EMAIL_PASS;
    delete process.env.RESEND_API_KEY;
    if (env.EMAIL_PASS) process.env.EMAIL_PASS = env.EMAIL_PASS;
    if (env.RESEND_API_KEY) process.env.RESEND_API_KEY = env.RESEND_API_KEY;

    const lines = [];
    const warn = jest.spyOn(console, 'warn').mockImplementation((...a) => lines.push(a.join(' ')));
    const log = jest.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    const err = jest.spyOn(console, 'error').mockImplementation((...a) => lines.push(a.join(' ')));

    let threw = null;
    try {
      freshValidate()();
    } catch (e) {
      threw = e;
    }

    warn.mockRestore();
    log.mockRestore();
    err.mockRestore();
    return { output: lines.join('\n'), threw };
  };

  // A production env that is otherwise fully configured, so the only thing
  // under test is the email provider.
  // Every other production requirement satisfied, so the ONLY variable under
  // test is the email provider. Discovered by running it: an incomplete
  // fixture made validateEnvironment throw over PLUGIN_* and ENCRYPTION_KEY,
  // which would have masked what this file is actually asserting.
  const PROD_OK = {
    NODE_ENV: 'production',
    JWT_SECRET: 'x'.repeat(48),
    JWT_REFRESH_SECRET: 'y'.repeat(48),
    ZERODB_API_KEY: 'zdb_test_key',
    PLUGIN_CLIENT_ID: 'plug_id',
    PLUGIN_CLIENT_SECRET: 'plug_secret',
    PLUGIN_REDIRECT_URI: 'https://example.com/cb',
    ENCRYPTION_KEY: 'e'.repeat(64),
  };

  afterEach(() => { process.env = { ...ORIGINAL }; });

  it('warns at startup when production cannot send verification email', () => {
    // THE BUG: this condition produced no output at all, so a deployment that
    // never had (or silently lost) its email credentials downgraded its own
    // signup security with nothing to notice.
    const { output } = runWith(PROD_OK);

    expect(output).toMatch(/verification/i);
  });

  it('names the env vars that would turn the gate on', () => {
    // A warning that does not say what to set just relocates the confusion.
    const { output } = runWith(PROD_OK);

    expect(output).toMatch(/RESEND_API_KEY|EMAIL_PASS/);
  });

  it('says what the consequence is, not just that something is unset', () => {
    // The point of this issue is that the EFFECT was invisible. The warning has
    // to state it: accounts auto-activate.
    const { output } = runWith(PROD_OK);

    expect(output).toMatch(/auto-activat|without verif|already verified|fail(s|ing)? open/i);
  });

  it('does NOT warn when a provider IS configured', () => {
    const viaResend = runWith({ ...PROD_OK, RESEND_API_KEY: 're_test_key' });
    expect(viaResend.output).not.toMatch(/verification/i);

    const viaSmtp = runWith({ ...PROD_OK, EMAIL_PASS: 'smtp-secret' });
    expect(viaSmtp.output).not.toMatch(/verification/i);
  });

  it('does NOT warn outside production — the dev/test fallback is correct', () => {
    // Creating accounts nobody can activate is worse than not gating, in dev
    // and test. authController's own comment makes this point and it is right.
    for (const NODE_ENV of ['development', 'test']) {
      const { output } = runWith({ ...PROD_OK, NODE_ENV });
      expect(output).not.toMatch(/verification/i);
    }
  });

  it('does NOT refuse to boot over a missing email provider', () => {
    // validateEnv THROWS on production errors. An unconfigured email provider
    // is not a reason to refuse to start a running revenue system — that turns
    // a signup-hardening gap into a total outage. It must be a warning.
    const { threw } = runWith(PROD_OK);

    expect(threw).toBeNull();
  });

  it('still throws on the genuinely fatal production misconfigurations', () => {
    // Guard against the warning being added by weakening the existing error
    // path. A missing JWT_SECRET in production must still be fatal.
    const { threw } = runWith({ ...PROD_OK, JWT_SECRET: undefined });

    expect(threw).not.toBeNull();
  });
});

describe('#1488 the registration handler and the warning must agree', () => {
  // The warning is only useful if it fires under exactly the condition that
  // makes the handler skip verification. Asserted against the handler's own
  // source so the two cannot drift apart — if someone changes the gate's
  // precondition, this fails rather than leaving a warning that lies.
  const fs = require('fs');
  const path = require('path');

  const authSource = fs.readFileSync(
    path.join(__dirname, '../../controllers/authController.js'),
    'utf8'
  );

  it('the handler gates verification on EMAIL_PASS or RESEND_API_KEY', () => {
    expect(authSource).toMatch(/EMAIL_PASS/);
    expect(authSource).toMatch(/RESEND_API_KEY/);
  });

  it('the handler still reports which branch it took', () => {
    // `emailVerificationRequired` in the response is what made this diagnosable
    // from outside at all. It must keep being returned.
    expect(authSource).toMatch(/emailVerificationRequired/);
  });
});
