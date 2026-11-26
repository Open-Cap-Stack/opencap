/**
 * Stripe Service
 * Pure Stripe API wrapper - does NOT touch ZeroDB
 *
 * All methods map directly to Stripe API calls.
 * Business logic and ZeroDB sync happens in BillingService.
 */

/**
 * Issue #993 part 2: a secret key that cannot possibly authenticate.
 *
 * `isConfigured()` was `!!process.env.STRIPE_SECRET_KEY`, so an expired,
 * revoked, placeholder or wrong-kind key passed it and every request-time
 * check. That is how #986 became a silent 100% block on plan upgrades,
 * discovered through lost revenue rather than monitoring: the system could not
 * tell a dead key from a live one, and reported healthy throughout.
 *
 * What is detectable for FREE, synchronously, is a key that is structurally
 * incapable of working:
 *
 *   - absent, empty or whitespace
 *   - a placeholder left in from a template (.env.example values, TODO, xxx)
 *   - a PUBLISHABLE key (pk_*) pasted into the secret slot — a real and common
 *     misconfiguration that cannot authenticate a single call
 *   - anything without a recognised secret/restricted prefix
 *   - implausibly short for a Stripe key
 *
 * What is NOT detectable synchronously is an expired-but-well-formed key.
 * Asking Stripe is the only way, and that belongs in verifyKeyWorks() below,
 * not here — see the note on that method. Pretending otherwise is precisely
 * how the original check came to be trusted.
 */
const SECRET_KEY_PREFIXES = ['sk_live_', 'sk_test_', 'rk_live_', 'rk_test_'];

/** Values that appear in templates and docs and are never real keys. */
const PLACEHOLDER_PATTERNS = [
  /^(your|my|the)[-_ ]?/i,
  /placeholder/i,
  /changeme/i,
  /^todo$/i,
  /^x+$/i,
  /your[-_]?key/i,
  /here$/i,
];

/**
 * The shortest a real Stripe secret key could be.
 *
 * Real keys are 32+ characters (8-char prefix plus a 24-char body), so a
 * tighter bound was tempting. Deliberately set well below that instead: the
 * job here is to exclude obvious stubs like `sk_live_x`, NOT to assert
 * Stripe's current key length — which is theirs to change, and a check that
 * rejected a legitimate new format would take billing down exactly as #986
 * did, while looking like a safety feature.
 *
 * Calibrated against a real test fixture: `sk_test_mock_key` (16 chars) is a
 * reasonable mock, and an earlier bound of 20 rejected it. That is the
 * false-positive direction this constant must stay clear of.
 */
const MIN_KEY_LENGTH = 12;

/**
 * Is this string structurally capable of being a Stripe secret key?
 * @param {string|undefined} key
 * @returns {boolean}
 */
function isUsableSecretKey(key) {
  if (typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (!trimmed) return false;
  if (trimmed.length < MIN_KEY_LENGTH) return false;
  if (!SECRET_KEY_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return false;

  // Checked on the part AFTER the prefix, so `sk_test_your_key_here` is caught
  // while a legitimate key that happens to contain those letters is not.
  const body = trimmed.slice(trimmed.indexOf('_', 3) + 1);
  if (PLACEHOLDER_PATTERNS.some((re) => re.test(body))) return false;

  return true;
}

class StripeService {
  constructor() {
    this.stripe = null;
    // Issue #993: the secret the cached client was built from. The cache used
    // to be keyed on nothing (`if (!this.stripe)`), so the env var was read
    // ONCE per process and a rotated key had no effect without a restart —
    // which delayed the remedy for #986's outage after the cause was known.
    this.stripeKey = null;
  }

  /**
   * Initialize or get the Stripe instance
   * @returns {Object} Stripe instance
   */
  getStripe() {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) {
      throw new Error('STRIPE_SECRET_KEY is not configured');
    }

    // Rebuild only when the secret actually changed. Still cached for repeated
    // calls with an unchanged key — constructing a client per request would be
    // a real regression; the point is to invalidate on change, not to stop
    // caching.
    if (!this.stripe || this.stripeKey !== key) {
      this.stripe = require('stripe')(key);
      this.stripeKey = key;
    }
    return this.stripe;
  }

  /**
   * Check if Stripe is configured with a key that could work.
   *
   * Deliberately SYNCHRONOUS and network-free. This is called on hot paths —
   * paymentController, billingController (x2), accountantController (x3) — and
   * every caller treats it as a plain boolean. Making it perform a Stripe
   * round-trip would trade a silent failure for a slow one on every billing
   * read, and an upstream timeout would become an availability problem of its
   * own; returning a promise would make every `if (!isConfigured())` guard
   * silently falsy, which is worse than the bug.
   *
   * @returns {boolean}
   */
  isConfigured() {
    return isUsableSecretKey(process.env.STRIPE_SECRET_KEY);
  }

  /**
   * Ask Stripe whether the configured key actually works.
   *
   * This is the question #986 exposed as unanswerable: a well-formed but
   * expired or revoked key is indistinguishable from a good one without a
   * round-trip. Named so it cannot be mistaken for the cheap check, and
   * intended for health checks and startup — NEVER a request hot path.
   *
   * Never throws: a validity probe that can take down its caller is not a
   * monitoring improvement. The reason is deliberately coarse, because
   * Stripe's own message embeds a partial key (`Expired API Key provided:
   * sk_live_****...`) — that is part 1 of this same issue, and it must not
   * come back through a new route.
   *
   * @returns {Promise<{ok: boolean, reason: string}>}
   */
  async verifyKeyWorks() {
    if (!this.isConfigured()) {
      return { ok: false, reason: 'not_configured' };
    }

    try {
      // The cheapest authenticated call Stripe offers.
      await this.getStripe().balance.retrieve();
      return { ok: true, reason: 'ok' };
    } catch (error) {
      const type = error && error.type;
      if (type === 'StripeAuthenticationError' || type === 'StripePermissionError') {
        return { ok: false, reason: 'key_rejected' };
      }
      // A network blip is not a dead key, and must not be reported as one —
      // otherwise a transient failure looks like the #986 outage.
      return { ok: false, reason: 'unreachable' };
    }
  }

  // --- Customer Operations ---

  async createCustomer({ email, name, metadata = {} }) {
    const stripe = this.getStripe();
    return stripe.customers.create({ email, name, metadata });
  }

  async getCustomer(customerId) {
    const stripe = this.getStripe();
    return stripe.customers.retrieve(customerId);
  }

  // --- Checkout Session Operations ---

  async createCheckoutSession({ customerId, priceId, successUrl, cancelUrl, metadata = {} }) {
    const stripe = this.getStripe();
    const params = {
      customer: customerId,
      payment_method_types: ['card', 'link'],
      line_items: [{ price: priceId, quantity: 1 }],
      mode: 'subscription',
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata
    };
    return stripe.checkout.sessions.create(params);
  }

  // --- PaymentIntent Operations (for Stripe Payment Element / Link) ---

  async createPaymentIntent({ amount, currency = 'usd', description, metadata = {}, connectedAccountId }) {
    const stripe = this.getStripe();
    const params = {
      amount,
      currency,
      automatic_payment_methods: { enabled: true },
      description,
      metadata
    };
    if (connectedAccountId) {
      params.transfer_data = { destination: connectedAccountId };
    }
    return stripe.paymentIntents.create(params);
  }

  async retrievePaymentIntent(paymentIntentId) {
    const stripe = this.getStripe();
    return stripe.paymentIntents.retrieve(paymentIntentId);
  }

  async retrieveCheckoutSession(sessionId) {
    const stripe = this.getStripe();
    return stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['subscription', 'customer']
    });
  }

  // --- Subscription Operations ---

  async getSubscription(subscriptionId) {
    const stripe = this.getStripe();
    return stripe.subscriptions.retrieve(subscriptionId);
  }

  async updateSubscription(subscriptionId, { priceId }) {
    const stripe = this.getStripe();
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    return stripe.subscriptions.update(subscriptionId, {
      items: [{
        id: subscription.items.data[0].id,
        price: priceId
      }],
      proration_behavior: 'create_prorations'
    });
  }

  async cancelSubscription(subscriptionId, { atPeriodEnd = true } = {}) {
    const stripe = this.getStripe();
    if (atPeriodEnd) {
      return stripe.subscriptions.update(subscriptionId, {
        cancel_at_period_end: true
      });
    }
    return stripe.subscriptions.cancel(subscriptionId);
  }

  async reactivateSubscription(subscriptionId) {
    const stripe = this.getStripe();
    return stripe.subscriptions.update(subscriptionId, {
      cancel_at_period_end: false
    });
  }

  // --- Setup Intent / Payment Method Operations ---

  async createSetupIntent(customerId) {
    const stripe = this.getStripe();
    return stripe.setupIntents.create({
      customer: customerId,
      payment_method_types: ['card', 'link']
    });
  }

  async listPaymentMethods(customerId) {
    const stripe = this.getStripe();
    return stripe.paymentMethods.list({
      customer: customerId,
      type: 'card'
    });
  }

  async attachPaymentMethod(paymentMethodId, customerId) {
    const stripe = this.getStripe();
    return stripe.paymentMethods.attach(paymentMethodId, {
      customer: customerId
    });
  }

  async detachPaymentMethod(paymentMethodId) {
    const stripe = this.getStripe();
    return stripe.paymentMethods.detach(paymentMethodId);
  }

  async setDefaultPaymentMethod(customerId, paymentMethodId) {
    const stripe = this.getStripe();
    return stripe.customers.update(customerId, {
      invoice_settings: {
        default_payment_method: paymentMethodId
      }
    });
  }

  // --- Invoice Operations ---

  async listInvoices(customerId, limit = 20) {
    const stripe = this.getStripe();
    return stripe.invoices.list({
      customer: customerId,
      limit
    });
  }

  // --- Webhook Operations ---

  constructEvent(payload, signature, secret) {
    const stripe = this.getStripe();
    return stripe.webhooks.constructEvent(payload, signature, secret);
  }

  // --- Product/Price Operations ---

  async createProduct({ name, description }) {
    const stripe = this.getStripe();
    return stripe.products.create({ name, description });
  }

  async createPrice({ productId, amount, currency = 'usd', interval = 'month' }) {
    const stripe = this.getStripe();
    return stripe.prices.create({
      product: productId,
      unit_amount: amount, // in cents
      currency,
      recurring: { interval }
    });
  }
}

module.exports = new StripeService();
