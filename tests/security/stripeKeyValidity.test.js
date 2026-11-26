/**
 * Issue #993 part 2: `isConfigured()` reports existence, not validity, and
 * `getStripe()` caches the client for the lifetime of the process.
 *
 *     isConfigured() { return !!process.env.STRIPE_SECRET_KEY; }
 *
 *     getStripe() {
 *       if (!this.stripe) {
 *         const key = process.env.STRIPE_SECRET_KEY;   // read ONCE per process
 *         this.stripe = require('stripe')(key);
 *       }
 *       return this.stripe;
 *     }
 *
 * An expired, revoked or wrong-mode key passes `isConfigured()` and every
 * request-time check, which is how #986 became a silent 100% block on plan
 * upgrades — discovered through lost revenue rather than monitoring. And
 * because the client is cached on the singleton keyed on nothing, rotating the
 * key does not take effect without a process restart, so the remedy for the
 * outage was itself delayed.
 *
 * Part 1 of #993 (raw Stripe error text leaking a partial sk_live_ key to
 * clients) is ALREADY FIXED on main and is not touched here — verified rather
 * than assumed: `grep -c "error: error.message" controllers/billingController.js`
 * returns 0, and clientSafeErrorMessage() now checks a credential-shaped
 * denylist BEFORE its allowlist, so a Stripe message containing both an
 * allowlisted phrase and a key fragment still cannot escape. Two cases below
 * pin that, since this issue stays open until both halves are settled and the
 * fixed half must not regress while the other is being worked on.
 *
 * THE DESIGN CONSTRAINT THAT SHAPES THE FIX
 *
 * `isConfigured()` is called on hot paths — paymentController, billingController
 * (twice), accountantController (three times), and it is synchronous at every
 * one. Making it perform a Stripe round-trip would trade a silent failure for
 * a slow one on every billing read, and an upstream timeout would become an
 * availability problem of its own. That is not obviously better than the bug.
 *
 * So the split is:
 *   - isConfigured() stays synchronous and cheap, but stops being a bare
 *     existence check: it now rejects a key that cannot possibly work
 *     (malformed, placeholder, wrong shape), which is free to detect.
 *   - validity that genuinely requires the network gets its own explicitly
 *     named async method, for health checks and startup — never a hot path.
 *   - the cached client is keyed on the secret, so a rotated key takes effect
 *     without a restart.
 *
 * What this does NOT claim to do is detect an expired-but-well-formed key
 * synchronously. That is impossible without asking Stripe, and pretending
 * otherwise is how the original check came to be trusted.
 */
process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');

/** Reload the service with a clean module registry, so the singleton resets. */
function freshService() {
  jest.resetModules();
  // eslint-disable-next-line global-require
  return require('../../services/stripeService');
}

const SAVED = {};
const TOUCHED = ['STRIPE_SECRET_KEY'];

beforeEach(() => {
  for (const k of TOUCHED) SAVED[k] = process.env[k];
});

afterEach(() => {
  for (const k of TOUCHED) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
  jest.resetModules();
});

/**
 * Inject a fake Stripe client.
 *
 * Both `stripe` AND `stripeKey` must be set: getStripe() now rebuilds whenever
 * the cached key differs from the env var (that is the rotation fix), so
 * setting `stripe` alone gets the stub discarded and the real constructor
 * called instead.
 *
 * Worth noting the trap this exposed in my own test: the "dead key" case
 * passed with only `stripe` set, because the REAL client also fails to
 * authenticate a fake key — a false pass that agreed with the assertion for
 * the wrong reason. Only the happy path revealed it. Setting both makes both
 * cases test the stub.
 */
function injectStripe(svc, fake) {
  svc.stripe = fake;
  svc.stripeKey = process.env.STRIPE_SECRET_KEY;
}

describe('#993 isConfigured rejects a key that cannot possibly work', () => {
  it('accepts a well-formed secret key', () => {
    process.env.STRIPE_SECRET_KEY = `sk_test_${'a'.repeat(24)}`;
    expect(freshService().isConfigured()).toBe(true);
  });

  it('accepts a restricted key', () => {
    // rk_ keys are legitimate and the billing code's own error denylist
    // recognises them, so the validity check must not reject them.
    process.env.STRIPE_SECRET_KEY = `rk_live_${'b'.repeat(24)}`;
    expect(freshService().isConfigured()).toBe(true);
  });

  it('rejects an absent key', () => {
    delete process.env.STRIPE_SECRET_KEY;
    expect(freshService().isConfigured()).toBe(false);
  });

  it('rejects an empty or whitespace-only key', () => {
    for (const value of ['', '   ', '\n']) {
      process.env.STRIPE_SECRET_KEY = value;
      expect(freshService().isConfigured()).toBe(false);
    }
  });

  it.each([
    'your-stripe-key',
    'placeholder',
    'changeme',
    'sk_test_your_key_here',
    'TODO',
    'xxx',
  ])('rejects the placeholder value %p', (value) => {
    // A placeholder passes a bare `!!` check and then fails every request —
    // the same silent-failure shape as an expired key, but detectable for free.
    process.env.STRIPE_SECRET_KEY = value;
    expect(freshService().isConfigured()).toBe(false);
  });

  it('rejects a publishable key pasted into the secret slot', () => {
    // pk_ is the browser-side key. Putting it here is a real and common
    // misconfiguration, and it cannot authenticate a single API call.
    process.env.STRIPE_SECRET_KEY = `pk_live_${'c'.repeat(24)}`;
    expect(freshService().isConfigured()).toBe(false);
  });

  it('rejects a key with no recognised Stripe prefix', () => {
    process.env.STRIPE_SECRET_KEY = 'not-a-stripe-key-at-all';
    expect(freshService().isConfigured()).toBe(false);
  });

  it('rejects an implausibly short key', () => {
    process.env.STRIPE_SECRET_KEY = 'sk_live_x';
    expect(freshService().isConfigured()).toBe(false);
  });

  it('accepts a short-but-reasonable mock key, so the bound stays loose', () => {
    // Guards the FALSE-POSITIVE direction, which matters more here than
    // catching every stub. Real keys are 32+ chars, so a tight bound was
    // tempting — but asserting Stripe's current key length would mean a
    // legitimate format change takes billing down exactly as #986 did, while
    // looking like a safety feature. This value is the existing
    // tests/unit/services/stripeService.test.js fixture: an earlier bound of 20
    // rejected it, which is how the over-tightening was caught.
    process.env.STRIPE_SECRET_KEY = 'sk_test_mock_key';
    expect(freshService().isConfigured()).toBe(true);
  });

  it('does NOT perform any network call', async () => {
    // The whole constraint: isConfigured() is synchronous and sits on hot
    // paths (paymentController, billingController x2, accountantController x3).
    // A round-trip here would trade a silent failure for a slow one on every
    // billing read, and an upstream timeout would become its own outage.
    process.env.STRIPE_SECRET_KEY = `sk_test_${'a'.repeat(24)}`;
    const svc = freshService();

    const result = svc.isConfigured();

    expect(typeof result).toBe('boolean');
    // A promise would mean a caller's `if (!isConfigured())` is always falsy —
    // silently disabling every guard that uses it.
    expect(result).not.toBeInstanceOf(Promise);
  });
});

describe('#993 validity that needs the network is a separate, explicit method', () => {
  it('exposes an async validity check distinct from isConfigured', () => {
    process.env.STRIPE_SECRET_KEY = `sk_test_${'a'.repeat(24)}`;
    const svc = freshService();

    // Named so a caller cannot mistake it for the cheap check. #986's lesson is
    // that the system could not tell a dead key from a live one; this is where
    // that question gets asked, for health checks and startup — never a hot path.
    expect(typeof svc.verifyKeyWorks).toBe('function');
  });

  it('reports a dead key as not working, without throwing', async () => {
    process.env.STRIPE_SECRET_KEY = `sk_test_${'a'.repeat(24)}`;
    const svc = freshService();

    // Simulate Stripe rejecting the credential.
    injectStripe(svc, {
      balance: {
        retrieve: async () => {
          const err = new Error('Expired API Key provided: sk_live_****abcd');
          err.type = 'StripeAuthenticationError';
          throw err;
        },
      },
    });

    const result = await svc.verifyKeyWorks();

    expect(result.ok).toBe(false);
    // The reason must not echo the credential fragment Stripe includes — the
    // same disclosure part 1 of this issue was about, arriving by a new route.
    expect(JSON.stringify(result)).not.toMatch(/sk_live_|sk_test_[a-z]/i);
  });

  it('reports a working key as working', async () => {
    process.env.STRIPE_SECRET_KEY = `sk_test_${'a'.repeat(24)}`;
    const svc = freshService();
    injectStripe(svc, { balance: { retrieve: async () => ({ object: 'balance' }) } });

    const result = await svc.verifyKeyWorks();

    expect(result.ok).toBe(true);
  });

  it('reports not-configured without attempting a call', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const svc = freshService();

    const result = await svc.verifyKeyWorks();

    expect(result.ok).toBe(false);
  });
});

describe('#993 a rotated key takes effect without a process restart', () => {
  it('rebuilds the client when the secret changes', () => {
    process.env.STRIPE_SECRET_KEY = `sk_test_${'a'.repeat(24)}`;
    const svc = freshService();

    const first = svc.getStripe();
    expect(svc.getStripe()).toBe(first); // same key -> cached, as before

    process.env.STRIPE_SECRET_KEY = `sk_test_${'z'.repeat(24)}`;
    const second = svc.getStripe();

    // The original cached on `if (!this.stripe)` alone, so rotating the key
    // required a restart — which delayed the remedy for #986's outage. Keying
    // the cache on the secret fixes that while keeping the caching.
    expect(second).not.toBe(first);
  });

  it('still caches across repeated calls with an unchanged key', () => {
    process.env.STRIPE_SECRET_KEY = `sk_test_${'a'.repeat(24)}`;
    const svc = freshService();

    const a = svc.getStripe();
    const b = svc.getStripe();
    const c = svc.getStripe();

    // Constructing a Stripe client per request would be a real regression;
    // the point is to invalidate on change, not to stop caching.
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('still throws when no key is configured', () => {
    delete process.env.STRIPE_SECRET_KEY;
    const svc = freshService();

    expect(() => svc.getStripe()).toThrow(/STRIPE_SECRET_KEY/);
  });
});

describe('#993 part 1 stays fixed while part 2 is being worked on', () => {
  const billingSrc = () =>
    fs.readFileSync(path.join(REPO_ROOT, 'controllers/billingController.js'), 'utf8');

  it('no handler echoes a raw error.message to the client', () => {
    const code = billingSrc()
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
    expect(code).not.toMatch(/error:\s*error\.message/);
  });

  it('the credential denylist is checked BEFORE the safe-message allowlist', () => {
    // Order is load-bearing: a Stripe message containing an allowlisted phrase
    // AND a key fragment must still be suppressed. Asserting the order rather
    // than mere presence, because presence alone would pass if someone later
    // moved the allowlist first.
    const src = billingSrc();
    const denyAt = src.indexOf('sk_live|sk_test');
    const allowAt = src.indexOf('CLIENT_SAFE_ERROR_PATTERNS.some');
    expect(denyAt).toBeGreaterThan(-1);
    expect(allowAt).toBeGreaterThan(-1);
    expect(denyAt).toBeLessThan(allowAt);
  });
});
