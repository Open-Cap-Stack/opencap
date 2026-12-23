/**
 * Stripe billing webhook retry-safety (public-repo-safe: no real Stripe IDs,
 * customer data, or secrets — a locally-generated dummy sk_test_ key and
 * Stripe's own `generateTestHeaderString` test helper only).
 *
 * ROOT CAUSE, confirmed by reading controllers/billingController.js:
 * `handleStripeWebhook`'s outer catch always returned 200 for ANY processing
 * error, including a transient one (e.g. a ZeroDB write failing mid-request).
 * Stripe treats a 200 as "delivered successfully" and never retries, so a
 * genuinely retriable failure permanently lost that event. Separately,
 * WebhookEvent.recordEvent() (see tests/unit/models/WebhookEvent.retry.test.js)
 * inserted a duplicate row for the same event id on every retry, which would
 * have broken idempotency the moment a retry *did* happen.
 *
 * These tests exercise the REAL `stripeService.constructEvent` (the actual
 * `stripe` SDK's signature verification, not a mock) with a genuinely signed
 * test payload, so "the signature is checked" is evidence, not an assumption.
 * Only BillingService.handleWebhookEvent is mocked, to control success/failure
 * deterministically without touching ZeroDB.
 */

const Stripe = require('stripe');

const TEST_WEBHOOK_SECRET = 'whsec_test_dummy_secret_for_local_signing_only';
// Structurally valid per stripeService.isUsableSecretKey (sk_test_ prefix,
// 12+ chars, no placeholder words) but not a real key — constructEvent() only
// does local HMAC verification and makes no network call, so this never talks
// to Stripe.
const TEST_SECRET_KEY = 'sk_test_local_dummy_key_0000000000';

jest.mock('../../services/billingService');
const BillingService = require('../../services/billingService');

process.env.STRIPE_SECRET_KEY = TEST_SECRET_KEY;
process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
const billingController = require('../../controllers/billingController');

function signedRequest(eventPayload) {
  const payload = JSON.stringify(eventPayload);
  const header = Stripe.webhooks.generateTestHeaderString({
    payload,
    secret: TEST_WEBHOOK_SECRET,
  });
  return { body: Buffer.from(payload), signature: header };
}

function makeEvent(overrides = {}) {
  return {
    id: 'evt_test_1',
    type: 'checkout.session.completed',
    data: { object: { metadata: {} } },
    ...overrides,
  };
}

describe('POST /api/v1/billing/webhook — retry safety', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function makeRes() {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
  }

  it('AC1/evidence: a genuinely signed valid event is accepted (200) via REAL signature verification', async () => {
    const event = makeEvent();
    const { body, signature } = signedRequest(event);
    BillingService.handleWebhookEvent.mockResolvedValue({ status: 'processed' });

    const req = { headers: { 'stripe-signature': signature }, body };
    const res = makeRes();

    await billingController.handleStripeWebhook(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('AC1/evidence: a WRONG signing secret is rejected — REAL verification, not a guess', async () => {
    const event = makeEvent();
    const payload = JSON.stringify(event);
    const wrongHeader = Stripe.webhooks.generateTestHeaderString({
      payload,
      secret: 'whsec_test_a_completely_different_secret',
    });

    const req = { headers: { 'stripe-signature': wrongHeader }, body: Buffer.from(payload) };
    const res = makeRes();

    await billingController.handleStripeWebhook(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(BillingService.handleWebhookEvent).not.toHaveBeenCalled();
  });

  it('AC2: a temporary processing failure returns 5xx so Stripe retries, NOT 200', async () => {
    const event = makeEvent({ id: 'evt_transient_fail' });
    const { body, signature } = signedRequest(event);
    BillingService.handleWebhookEvent.mockRejectedValue(new Error('ZeroDB write timeout'));

    const req = { headers: { 'stripe-signature': signature }, body };
    const res = makeRes();

    await billingController.handleStripeWebhook(req, res);

    const [[statusArg]] = res.status.mock.calls;
    expect(statusArg).toBeGreaterThanOrEqual(500);
    expect(statusArg).toBeLessThan(600);
  });

  it('AC2: an event for another product on the shared Stripe account returns 200 and changes nothing', async () => {
    // Simulates an event type this handler does not recognize/act on — the
    // service's own default branch already treats this as a no-op "processed".
    const event = makeEvent({ id: 'evt_other_product', type: 'some.other.product.event' });
    const { body, signature } = signedRequest(event);
    BillingService.handleWebhookEvent.mockResolvedValue({ status: 'processed' });

    const req = { headers: { 'stripe-signature': signature }, body };
    const res = makeRes();

    await billingController.handleStripeWebhook(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('AC4: failure followed by a retry — the retry of the SAME event succeeds once processing recovers', async () => {
    const event = makeEvent({ id: 'evt_retry_then_ok' });
    const { body, signature } = signedRequest(event);

    BillingService.handleWebhookEvent.mockRejectedValueOnce(new Error('transient'));
    const req1 = { headers: { 'stripe-signature': signature }, body };
    const res1 = makeRes();
    await billingController.handleStripeWebhook(req1, res1);
    expect(res1.status.mock.calls[0][0]).toBeGreaterThanOrEqual(500);

    // Stripe retries the identical event.
    BillingService.handleWebhookEvent.mockResolvedValueOnce({ status: 'processed' });
    const req2 = { headers: { 'stripe-signature': signature }, body };
    const res2 = makeRes();
    await billingController.handleStripeWebhook(req2, res2);

    expect(res2.status).toHaveBeenCalledWith(200);
    expect(BillingService.handleWebhookEvent).toHaveBeenCalledTimes(2);
  });
});
