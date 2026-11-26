/**
 * Issue #791: production advertises a placeholder x402 pay_to address.
 *
 * Confirmed still live:
 *
 *     $ curl https://api.opencapstack.com/.well-known/x402
 *     pay_to: 0x0000000000000000000000000000000000000402
 *
 * That is `PLACEHOLDER_WALLET` from config/x402.js — a deliberately-fake
 * address used when `X402_PLATFORM_WALLET_ADDRESS` is unset. The feature is
 * live-discoverable and advertises a real price (1 USDC on Base), so an agent
 * that actually paid would send funds to a burn-style address.
 *
 * WHAT IS ALREADY DONE, AND WHAT IS NOT
 *
 * #791 asks for two things. The first — "set the env var" — is an environment
 * change on a customer-facing deployment and belongs to whoever owns that env;
 * it is not a code change and is deliberately not attempted here.
 *
 * The second — surface `isPlatformWalletConfigured() === false` so this cannot
 * silently ship again — is PARTLY done already: `routes/v1/healthRoutes.js:170`
 * added an `x402_wallet` readiness check citing this issue, and it is live and
 * correctly warning:
 *
 *     GET /api/v1/health/ready
 *     status: ready_with_warnings
 *     x402_wallet = warn | X402_PLATFORM_WALLET_ADDRESS is unset — ...
 *
 * So the issue's "no health-check route" clause is now stale. What is still
 * missing is the other clause: a STARTUP warning. A readiness probe only
 * surfaces this to something that polls it; a boot-time warning puts it in the
 * deploy log, where the person who just deployed will actually see it.
 *
 * This adds that, to config/validateEnv.js — the same place #1488 put the
 * email-verification warning, and where `WARNING: JWT_REFRESH_SECRET is not
 * set` and `WARNING: MERCURY_WEBHOOK_SECRET is not set` already live. The
 * Mercury one is the direct precedent: a guard whose precondition is an env
 * var, warned about at boot rather than left to a probe.
 *
 * A WARNING, NOT AN ERROR. validateEnvironment throws on production errors,
 * and an unconfigured payment wallet is not a reason to refuse to boot — the
 * rest of the API is fully usable without agent payments, which is exactly the
 * reasoning the health check's own comment gives for warn-not-fail.
 */

describe('#791 the placeholder x402 wallet must be visible at startup', () => {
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
    for (const k of ['X402_PLATFORM_WALLET_ADDRESS']) {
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

  // Fully-configured production, so the wallet is the only variable under test.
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
  };

  afterEach(() => { process.env = { ...ORIGINAL }; });

  it('warns in production when the wallet is unset', () => {
    const { output } = runWith(PROD_OK);

    expect(output).toMatch(/X402_PLATFORM_WALLET_ADDRESS/);
  });

  it('says what the consequence is, not just that a var is unset', () => {
    // The whole point of #791 is that the feature ADVERTISES a real price with
    // nowhere to receive payment. A warning that only names the var would not
    // convey that an agent paying today loses funds.
    const { output } = runWith(PROD_OK);

    expect(output).toMatch(/placeholder|cannot be received|burn|advertis/i);
  });

  it('does NOT warn when a real wallet is configured', () => {
    const { output } = runWith({
      ...PROD_OK,
      X402_PLATFORM_WALLET_ADDRESS: '0x1111111111111111111111111111111111111111',
    });

    expect(output).not.toMatch(/X402_PLATFORM_WALLET_ADDRESS/);
  });

  it('DOES warn when the env var is set to the placeholder itself', () => {
    // Setting the var to the placeholder value is the same condition as not
    // setting it — `isPlatformWalletConfigured()` compares against the
    // placeholder rather than checking presence, and the warning must agree
    // with that function rather than with "is the var present".
    const { output } = runWith({
      ...PROD_OK,
      X402_PLATFORM_WALLET_ADDRESS: '0x0000000000000000000000000000000000000402',
    });

    expect(output).toMatch(/X402_PLATFORM_WALLET_ADDRESS/);
  });

  it('does NOT warn outside production', () => {
    // Local, dev and test runs use the placeholder deliberately — it is what
    // makes them deterministic and keeps real funds unreachable. Warning there
    // would be noise on every single test run.
    for (const NODE_ENV of ['development', 'test']) {
      const { output } = runWith({ ...PROD_OK, NODE_ENV });
      expect(output).not.toMatch(/X402_PLATFORM_WALLET_ADDRESS/);
    }
  });

  it('does NOT refuse to boot over an unconfigured wallet', () => {
    // The rest of the API is fully usable without agent payments — the same
    // reasoning healthRoutes gives for warn-not-fail. Refusing to start would
    // turn a payment-feature gap into a total outage.
    const { threw } = runWith(PROD_OK);

    expect(threw).toBeNull();
  });

  it('still throws on the genuinely fatal production misconfigurations', () => {
    // Guards against the warning being added by weakening the error path.
    const { threw } = runWith({ ...PROD_OK, JWT_SECRET: undefined });

    expect(threw).not.toBeNull();
  });
});

describe('#791 the warning must agree with the detector it reports on', () => {
  // A warning that fires under a different condition than
  // isPlatformWalletConfigured() would be worse than none — it would say the
  // wallet is fine while the 402 challenge advertises a placeholder, or vice
  // versa.
  const ORIGINAL = { ...process.env };
  afterEach(() => { process.env = { ...ORIGINAL }; });

  const detector = () => {
    let mod;
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require
      mod = require('../../config/x402');
    });
    return mod.isPlatformWalletConfigured;
  };

  it('reports NOT configured for an unset var', () => {
    delete process.env.X402_PLATFORM_WALLET_ADDRESS;
    expect(detector()()).toBe(false);
  });

  it('reports NOT configured for the placeholder value', () => {
    process.env.X402_PLATFORM_WALLET_ADDRESS = '0x0000000000000000000000000000000000000402';
    expect(detector()()).toBe(false);
  });

  it('reports configured for a real address', () => {
    process.env.X402_PLATFORM_WALLET_ADDRESS = '0x1111111111111111111111111111111111111111';
    expect(detector()()).toBe(true);
  });
});
