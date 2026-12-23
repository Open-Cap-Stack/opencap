/**
 * Stripe API version field drift (issue #2367).
 *
 * The installed `stripe` package (v20.3.1) pins API version
 * 2026-01-28.clover by default (no explicit apiVersion set in
 * stripeService.js). In that version, Subscription.current_period_start/end
 * no longer exist on the top-level object -- confirmed against
 * node_modules/stripe/types/Subscriptions.d.ts (absent) and
 * SubscriptionItems.d.ts (present there instead, on
 * subscription.items.data[]).
 *
 * Every existing fixture in billingService.stripe.test.js uses the OLD
 * top-level shape, which is exactly why `new Date(undefined * 1000)` ->
 * `RangeError: Invalid time value` stayed hidden until now. These tests use
 * fixtures shaped like the real, currently-pinned API version.
 */

const databaseAdapter = require('../../../services/databaseAdapter');
const stripeService = require('../../../services/stripeService');

jest.mock('../../../services/databaseAdapter');
jest.mock('../../../services/stripeService');
jest.mock('../../../models/WebhookEvent');

const BillingService = require('../../../services/billingService');
const WebhookEvent = require('../../../models/WebhookEvent');

describe('Stripe API version field drift — subscription period fields', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    stripeService.isConfigured.mockReturnValue(true);
    WebhookEvent.isProcessed.mockResolvedValue(false);
    WebhookEvent.recordEvent.mockResolvedValue(true);
  });

  const now = Math.floor(Date.now() / 1000);
  const oneMonthLater = now + 2592000;

  it('reads the period from items.data[0] (the real, current API-version shape) instead of throwing', async () => {
    // No top-level current_period_start/end at all -- the real shape of this
    // pinned API version.
    const stripeSub = {
      id: 'sub_new_shape',
      status: 'active',
      customer: 'cus_1',
      cancel_at_period_end: false,
      items: {
        data: [
          {
            price: { id: 'price_pro' },
            current_period_start: now,
            current_period_end: oneMonthLater,
          },
        ],
      },
    };

    databaseAdapter.findOne
      .mockResolvedValueOnce({ companyId: 'comp_1', stripeCustomerId: 'cus_1' }) // StripeCustomer mapping
      .mockResolvedValueOnce(null) // SubscriptionPlan lookup
      .mockResolvedValueOnce(null); // no existing Subscription
    databaseAdapter.create.mockResolvedValue({});

    const result = await BillingService.handleWebhookEvent({
      id: 'evt_new_shape',
      type: 'customer.subscription.updated',
      data: { object: stripeSub },
    });

    expect(result.status).toBe('processed');
    expect(databaseAdapter.create).toHaveBeenCalledWith(
      'Subscription',
      expect.objectContaining({
        currentPeriodStart: new Date(now * 1000).toISOString(),
        currentPeriodEnd: new Date(oneMonthLater * 1000).toISOString(),
      })
    );
  });

  it('falls back to the deprecated top-level field when items carries none (an older-API-version webhook payload)', async () => {
    const stripeSub = {
      id: 'sub_old_shape',
      status: 'active',
      customer: 'cus_1',
      cancel_at_period_end: false,
      current_period_start: now,
      current_period_end: oneMonthLater,
      items: { data: [{ price: { id: 'price_pro' } }] }, // no period fields on the item
    };

    databaseAdapter.findOne
      .mockResolvedValueOnce({ companyId: 'comp_1', stripeCustomerId: 'cus_1' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    databaseAdapter.create.mockResolvedValue({});

    const result = await BillingService.handleWebhookEvent({
      id: 'evt_old_shape',
      type: 'customer.subscription.updated',
      data: { object: stripeSub },
    });

    expect(result.status).toBe('processed');
    expect(databaseAdapter.create).toHaveBeenCalledWith(
      'Subscription',
      expect.objectContaining({
        currentPeriodStart: new Date(now * 1000).toISOString(),
        currentPeriodEnd: new Date(oneMonthLater * 1000).toISOString(),
      })
    );
  });

  it('keeps the previously stored period on an UPDATE when neither shape has the field, instead of throwing or inventing a date', async () => {
    const stripeSub = {
      id: 'sub_no_period_anywhere',
      status: 'active',
      customer: 'cus_1',
      cancel_at_period_end: false,
      items: { data: [{ price: { id: 'price_pro' } }] }, // no period fields here either
      // no top-level period fields
    };

    const existingSubscription = {
      _id: 'sub_row_1',
      stripeSubscriptionId: 'sub_no_period_anywhere',
      planId: 'plan_pro',
      currentPeriodStart: '2026-01-01T00:00:00.000Z',
      currentPeriodEnd: '2026-02-01T00:00:00.000Z',
    };

    databaseAdapter.findOne
      .mockResolvedValueOnce({ companyId: 'comp_1', stripeCustomerId: 'cus_1' }) // StripeCustomer mapping
      .mockResolvedValueOnce(null) // SubscriptionPlan lookup
      .mockResolvedValueOnce(existingSubscription); // existing Subscription row
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({});

    const result = await BillingService.handleWebhookEvent({
      id: 'evt_no_period',
      type: 'customer.subscription.updated',
      data: { object: stripeSub },
    });

    expect(result.status).toBe('processed');
    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
      'Subscription',
      expect.anything(),
      expect.objectContaining({
        currentPeriodStart: existingSubscription.currentPeriodStart,
        currentPeriodEnd: existingSubscription.currentPeriodEnd,
      })
    );
  });

  it('does not throw on a brand-new subscription (no existing row) when neither shape has the period field', async () => {
    const stripeSub = {
      id: 'sub_brand_new_no_period',
      status: 'active',
      customer: 'cus_1',
      cancel_at_period_end: false,
      items: { data: [{ price: { id: 'price_pro' } }] },
    };

    databaseAdapter.findOne
      .mockResolvedValueOnce({ companyId: 'comp_1', stripeCustomerId: 'cus_1' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    databaseAdapter.create.mockResolvedValue({});

    await expect(
      BillingService.handleWebhookEvent({
        id: 'evt_brand_new_no_period',
        type: 'customer.subscription.updated',
        data: { object: stripeSub },
      })
    ).resolves.toMatchObject({ status: 'processed' });

    const [, created] = databaseAdapter.create.mock.calls[0];
    expect(created.currentPeriodStart).toBeNull();
    expect(created.currentPeriodEnd).toBeNull();
  });
});

describe('Stripe API version field drift — downgradePlan subscription-schedule phase', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    stripeService.isConfigured.mockReturnValue(true);
  });

  it('reads the period from items.data[0] when scheduling the downgrade phase, instead of sending undefined start_date/end_date to Stripe', async () => {
    const now = Math.floor(Date.now() / 1000);
    const oneMonthLater = now + 2592000;

    databaseAdapter.find.mockResolvedValue([
      { _id: 'sub_row_1', companyId: 'comp_1', planId: 'plan_pro', status: 'active', stripeSubscriptionId: 'sub_stripe_1' },
    ]);
    databaseAdapter.findOne
      .mockResolvedValueOnce({ planId: 'plan_pro', price: '7500' }) // currentPlan
      .mockResolvedValueOnce({ planId: 'plan_starter', price: '2500', isActive: true, stripePriceId: 'price_starter' }); // newPlan
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({});

    const mockSubscriptionsRetrieve = jest.fn().mockResolvedValue({
      id: 'sub_stripe_1',
      items: {
        data: [
          {
            price: { id: 'price_pro' },
            current_period_start: now,
            current_period_end: oneMonthLater,
          },
        ],
      },
    });
    const mockSchedulesCreate = jest.fn().mockResolvedValue({ id: 'sub_sched_1' });

    stripeService.getStripe.mockReturnValue({
      subscriptions: { retrieve: mockSubscriptionsRetrieve },
      subscriptionSchedules: { create: mockSchedulesCreate },
    });

    await BillingService.downgradePlan('comp_1', 'plan_starter');

    expect(mockSchedulesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        phases: expect.arrayContaining([
          expect.objectContaining({ start_date: now, end_date: oneMonthLater }),
        ]),
      })
    );
  });
});

describe('Stripe API version field drift — invoice tax amount', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    stripeService.isConfigured.mockReturnValue(true);
    WebhookEvent.isProcessed.mockResolvedValue(false);
    WebhookEvent.recordEvent.mockResolvedValue(true);
  });

  it('sums total_taxes[].amount (the current API-version shape) instead of reading the removed flat tax field', async () => {
    databaseAdapter.findOne
      .mockResolvedValueOnce({ companyId: 'comp_1', stripeCustomerId: 'cus_1' }) // customer mapping
      .mockResolvedValueOnce(null); // no existing invoice
    databaseAdapter.count.mockResolvedValue(0);
    databaseAdapter.create.mockResolvedValue({});

    await BillingService.handleWebhookEvent({
      id: 'evt_tax',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_tax_test',
          customer: 'cus_1',
          amount_paid: 10800,
          subtotal: 10000,
          total: 10800,
          currency: 'usd',
          total_taxes: [{ amount: 500 }, { amount: 300 }], // $8.00 total tax
        },
      },
    });

    expect(databaseAdapter.create).toHaveBeenCalledWith(
      'Invoice',
      expect.objectContaining({ taxAmount: 8 })
    );
  });
});
