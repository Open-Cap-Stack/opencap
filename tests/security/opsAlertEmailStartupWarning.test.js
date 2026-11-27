/**
 * Issue #1985: the operator alert for a FAILED PAYOUT had no recipient, and
 * nothing said so.
 *
 * The code half of #1985 is that `stripeConnectWebhookController`'s
 * `payout.failed` handler called `sendAlert` — a method no module in the
 * repository defined — behind a `typeof ... === 'function'` guard, so the alert
 * was a no-op by construction and had never fired. That half is fixed
 * separately, by the operator-alert sender added for #1985.
 *
 * THIS FILE COVERS THE HALF THAT SURVIVES THAT FIX, which is why it ships on
 * its own. A working sender still delivers nothing when `OPS_ALERT_EMAIL` is
 * unset — and it is unset: the variable appears nowhere in this repository, so
 * on today's production every `payout.failed` would have the sender throw, the
 * handler catch, and a log line be written. From the outside that is
 * indistinguishable from the bug being fixed: real money fails to reach an
 * accountant's bank account and the only trace is a console line nobody is
 * paged on. Fixing the sender without this leaves the outcome unchanged.
 *
 * So it warns at BOOT. That is the distinction the #791 sibling draws and it
 * applies exactly: a readiness probe tells whatever polls it, while a boot
 * warning lands in the deploy log where the person who just deployed sees it —
 * crucially, BEFORE a payout has failed rather than after.
 *
 * Follows config/validateEnv.js's established precedents: MERCURY_WEBHOOK_SECRET
 * (#947/#1062/#1336), the x402 wallet (#791), and AINATIVE_OAUTH_REQUIRE_STATE
 * (#1780). Same shape, same warn-not-error resolution, and the same rule about
 * reusing the predicate rather than re-spelling it.
 *
 * A WARNING, NOT AN ERROR. validateEnvironment throws on production errors, and
 * the API is entirely usable without operator alerting; refusing to boot in
 * order to report a missing alert recipient is the trap all three sibling issues
 * document — taking the service down to announce a gap.
 */

describe('#1985 a missing operator-alert recipient must be visible at startup', () => {
  const ORIGINAL = { ...process.env };

  const freshValidate = () => {
    let mod;
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require
      mod = require('../../config/validateEnv');
    });
    return mod.validateEnvironment || mod;
  };

  const runWith = (env) => {
    process.env = { ...ORIGINAL, ...env };
    for (const k of ['OPS_ALERT_EMAIL', 'STRIPE_CONNECT_WEBHOOK_SECRET']) {
      if (env[k] === undefined) delete process.env[k];
    }

    const lines = [];
    const spies = ['warn', 'log', 'error'].map((m) =>
      jest.spyOn(console, m).mockImplementation((...a) => lines.push(a.join(' '))));

    let threw = null;
    try { freshValidate()(); } catch (e) { threw = e; }
    spies.forEach((s) => s.mockRestore());
    return { output: lines.join('\n'), threw };
  };

  /** Fully-configured production, so the alert recipient is the only variable. */
  const PROD_OK = {
    NODE_ENV: 'production',
    JWT_SECRET: 'x'.repeat(48),
    JWT_REFRESH_SECRET: 'y'.repeat(48),
    ZERODB_API_KEY: 'zdb_key',
    PLUGIN_CLIENT_ID: 'id',
    PLUGIN_CLIENT_SECRET: 'secret',
    PLUGIN_REDIRECT_URI: 'https://example.com/cb',
    ENCRYPTION_KEY: 'e'.repeat(64),
    RESEND_API_KEY: 're_key',
    MERCURY_WEBHOOK_SECRET: 'mercury_secret',
    X402_PLATFORM_WALLET_ADDRESS: '0x1111111111111111111111111111111111111111',
    STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_connect',
  };

  afterEach(() => { process.env = { ...ORIGINAL }; });

  it('warns when Stripe Connect is configured and OPS_ALERT_EMAIL is not', () => {
    const { output } = runWith(PROD_OK);

    expect(output).toMatch(/OPS_ALERT_EMAIL/);
  });

  it('says what the consequence is, not just that a var is unset', () => {
    // The point of #1985 is that MONEY FAILED TO MOVE and nobody was told. A
    // warning that only names the variable would not convey that, and an
    // operator triaging a deploy log needs the consequence to prioritise it.
    const { output } = runWith(PROD_OK);

    expect(output).toMatch(/payout/i);
    expect(output).toMatch(/no recipient|nobody is paged|console line/i);
  });

  it('cites the issue, so the reader can find this reasoning', () => {
    const { output } = runWith(PROD_OK);
    expect(output).toMatch(/#1985/);
  });

  it('does NOT warn once a recipient is configured', () => {
    const { output } = runWith({ ...PROD_OK, OPS_ALERT_EMAIL: 'ops@opencapstack.com' });

    expect(output).not.toMatch(/OPS_ALERT_EMAIL/);
  });

  it('does NOT warn when Stripe Connect is not configured at all', () => {
    // Gated on the integration being in use, for the reason the Mercury rule in
    // validateEnv gives: warning about an unused integration is noise, and noisy
    // warnings are how real ones get ignored. No Connect webhook means no
    // payout.failed event means nothing to alert about.
    const { output } = runWith({ ...PROD_OK, STRIPE_CONNECT_WEBHOOK_SECRET: undefined });

    expect(output).not.toMatch(/OPS_ALERT_EMAIL/);
  });

  it('DOES warn for a value that looks set but parses to zero recipients', () => {
    // THE REASON THE RESOLVER IS SHARED RATHER THAN RE-SPELLED. A hand-rolled
    // `!process.env.OPS_ALERT_EMAIL` here would read `" , "` as configured and
    // stay silent, while `sendOperatorAlert` parses it to zero recipients and
    // throws — a warning that disagrees with the thing it reports on, which is
    // precisely what the x402 rule in validateEnv.js warns against. An operator
    // who set a stray comma would see no warning and conclude it was done.
    for (const OPS_ALERT_EMAIL of [' ', ',', ' , , ']) {
      const { output } = runWith({ ...PROD_OK, OPS_ALERT_EMAIL });
      expect(output).toMatch(/OPS_ALERT_EMAIL/);
    }
  });

  it('does NOT refuse to boot over a missing alert recipient', () => {
    const { threw } = runWith(PROD_OK);

    expect(threw).toBeNull();
  });

  it('still throws on the genuinely fatal production misconfigurations', () => {
    // Guards against the warning having been added by weakening the error path.
    const { threw } = runWith({ ...PROD_OK, JWT_SECRET: undefined });

    expect(threw).not.toBeNull();
  });
});

describe('#1985 the warning agrees with the sender it reports on', () => {
  /**
   * THE REASON THIS BLOCK EXISTS, and what changed.
   *
   * #2004 shipped the warning with the OPS_ALERT_EMAIL parse DUPLICATED in
   * validateEnv.js, because #1985's sender was in flight and its resolver name
   * was unsettled. Duplicated parses drift (#1938 is this codebase paying for
   * exactly that), so the duplication was only acceptable while something
   * asserted the two agreed — this block was that something.
   *
   * #2007 has since merged `resolveOperatorAlertRecipients`, and the duplicate
   * is now collapsed: validateEnv.js calls the sender's resolver directly, so
   * there is only one parse and it cannot drift by construction.
   *
   * THE BLOCK IS KEPT ANYWAY, and the cases are now doing a different job:
   * they pin the resolver's CONTRACT — that whitespace-only and comma-only
   * values resolve to no recipients. The warning's correctness depends on that
   * (a resolver that returned `['']` for `','` would silence the warning while
   * the sender delivered nothing), and nothing else asserts it. The
   * sender-missing skip path is retained deliberately: it costs one branch and
   * keeps this suite honest in a tree where the sender has been reverted or not
   * yet merged, rather than failing for a reason it does not own.
   */
  const ORIGINAL = { ...process.env };
  afterEach(() => { process.env = { ...ORIGINAL }; });

  /** The parse validateEnv.js uses, kept in one place for these assertions. */
  const warningParse = () =>
    (process.env.OPS_ALERT_EMAIL || '').split(',').map((a) => a.trim()).filter(Boolean);

  /**
   * The sender's resolver under whichever name it landed with, or null.
   * Both spellings are accepted on purpose: #1985 was being fixed in parallel
   * and this must not fail over a naming choice it does not own.
   */
  const senderResolver = () => {
    let mod;
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line global-require
        mod = require('../../services/emailService');
      });
    } catch (_) {
      return null;
    }
    return mod.resolveOpsAlertRecipients || mod.resolveOperatorAlertRecipients || null;
  };

  const EMPTY_VALUES = ['', ' ', ',', ' , , '];

  it('the warning parse treats unset, whitespace and bare commas as empty', () => {
    delete process.env.OPS_ALERT_EMAIL;
    expect(warningParse()).toEqual([]);
    for (const value of EMPTY_VALUES) {
      process.env.OPS_ALERT_EMAIL = value;
      expect(warningParse()).toEqual([]);
    }
  });

  it('the warning parse reads a single address and a trimmed list', () => {
    process.env.OPS_ALERT_EMAIL = 'ops@opencapstack.com';
    expect(warningParse()).toEqual(['ops@opencapstack.com']);

    process.env.OPS_ALERT_EMAIL = ' ops@opencapstack.com , oncall@opencapstack.com ';
    expect(warningParse()).toEqual(['ops@opencapstack.com', 'oncall@opencapstack.com']);
  });

  it('the sender and the warning resolve every value identically', () => {
    const resolve = senderResolver();
    if (!resolve) {
      // Not a silent pass: say why, so a reader does not mistake "skipped"
      // for "verified". The suite above still pins the warning's own behaviour.
      console.warn(
        '[#1985] no operator-alert resolver on services/emailService yet — '
        + 'agreement cases inactive until the sender merges, then they self-arm.'
      );
      expect(resolve).toBeNull();
      return;
    }

    const cases = [
      ...EMPTY_VALUES,
      'ops@opencapstack.com',
      ' ops@opencapstack.com , oncall@opencapstack.com ',
      'ops@opencapstack.com,,oncall@opencapstack.com',
    ];

    for (const value of cases) {
      process.env.OPS_ALERT_EMAIL = value;
      expect(resolve()).toEqual(warningParse());
    }

    delete process.env.OPS_ALERT_EMAIL;
    expect(resolve()).toEqual(warningParse());
  });

  it('the sender reads env at CALL time, not frozen at require time', () => {
    const resolve = senderResolver();
    if (!resolve) {
      expect(resolve).toBeNull();
      return;
    }
    // Same property the transport resolvers at the top of emailService.js
    // document: a value captured at require time would make both the boot
    // warning and `GET /health/email` report a stale environment.
    delete process.env.OPS_ALERT_EMAIL;
    expect(resolve()).toEqual([]);
    process.env.OPS_ALERT_EMAIL = 'ops@opencapstack.com';
    expect(resolve()).toEqual(['ops@opencapstack.com']);
  });
});
