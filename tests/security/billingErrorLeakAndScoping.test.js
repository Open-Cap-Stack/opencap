/**
 * Regression tests for issues #993 and #951
 *
 * #993 — every handler in controllers/billingController.js answered with
 * `error.message` verbatim, including text from Stripe that we do not control.
 * When the production live key expired (#986), Stripe returned
 *   `Expired API Key provided: sk_live_****************************************NfEtAK`
 * and /billing rendered it to the end user. That disclosed a partial live
 * secret key and internal failure detail to anyone who clicked Upgrade. The
 * frontend was behaving correctly by surfacing the backend's error; the
 * backend should not have sent it.
 *
 * #951 — getPaymentMethods fell back to a client-supplied
 * `req.query.companyId` when the JWT had none. The issue describes it as the
 * only handler in the file doing this; auditing all 23 found FOUR:
 * getCurrentPlan, getUsageMetrics, getInvoices and getPaymentMethods.
 * getInvoices is the most sensitive of them — another company's billing
 * history.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/billingService');
jest.mock('../../services/stripeService', () => ({
  isConfigured: jest.fn(() => true),
  constructEvent: jest.fn()
}));
jest.mock('../../services/analyticsService', () => ({ track: jest.fn() }));
jest.mock('../../config/stripe', () => ({
  getAllPlans: jest.fn(() => []),
  getPlanById: jest.fn()
}));

const controller = require('../../controllers/billingController');
const BillingService = require('../../services/billingService');

const VICTIM_COMPANY = 'company-victim';

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis()
});

const makeReq = ({ query = {}, body = {}, params = {}, user = null } = {}) => ({
  query,
  body,
  params,
  user
});

const sentBody = (res) => JSON.stringify(res.json.mock.calls);

describe('billingController does not leak internal error text (#993)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // The literal string Stripe returned in the #986 incident.
  const EXPIRED_KEY_MESSAGE =
    'Expired API Key provided: sk_live_****************************************NfEtAK';

  it('never echoes a Stripe expired-key error from createCheckoutSession', async () => {
    // This is the exact path that reached the end user on /billing.
    const err = new Error(EXPIRED_KEY_MESSAGE);
    err.type = 'StripeInvalidRequestError';
    BillingService.createCheckoutSession = jest.fn().mockRejectedValue(err);

    const req = makeReq({
      user: { userId: 'u', companyId: 'company-own', role: 'founder' },
      body: {
        priceId: 'price_starter',
        successUrl: 'https://example.com/ok',
        cancelUrl: 'https://example.com/no'
      }
    });
    const res = makeRes();

    await controller.createCheckoutSession(req, res);

    const sent = sentBody(res);
    expect(sent).not.toContain('sk_live_');
    expect(sent).not.toContain('NfEtAK');
    expect(sent).not.toContain('Expired API Key');
  });

  it.each([
    ['sk_live_abc123', 'live secret key'],
    ['sk_test_abc123', 'test secret key'],
    ['rk_live_abc123', 'restricted key'],
    ['whsec_abc123', 'webhook secret'],
    ['Bearer eyJhbGciOi', 'bearer token']
  ])('redacts a message containing %s (%s)', async (secret) => {
    BillingService.getCurrentPlan = jest
      .fn()
      .mockRejectedValue(new Error(`Upstream rejected: ${secret} is invalid`));

    const req = makeReq({ user: { userId: 'u', companyId: 'company-own', role: 'founder' } });
    const res = makeRes();

    await controller.getCurrentPlan(req, res);

    expect(sentBody(res)).not.toContain(secret);
  });

  it('redacts an unrecognised internal 5xx message', async () => {
    BillingService.getInvoices = jest
      .fn()
      .mockRejectedValue(new Error('ECONNREFUSED 10.0.3.14:5432 relation "invoices" does not exist'));

    const req = makeReq({ user: { userId: 'u', companyId: 'company-own', role: 'founder' } });
    const res = makeRes();

    await controller.getInvoices(req, res);

    const sent = sentBody(res);
    expect(sent).not.toContain('ECONNREFUSED');
    expect(sent).not.toContain('10.0.3.14');
    expect(sent).toContain('temporarily unavailable');
  });

  it('still passes through our own not-found message, which the frontend relies on', async () => {
    // The sanitizer must narrow what leaks, not blind the UI. These messages
    // are this codebase's own and getErrorStatusCode already keys off them.
    BillingService.getInvoiceById = jest.fn().mockRejectedValue(new Error('Invoice not found'));

    const req = makeReq({
      user: { userId: 'u', companyId: 'company-own', role: 'founder' },
      params: { id: 'inv-1' }
    });
    const res = makeRes();

    await controller.getInvoiceById(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(sentBody(res)).toContain('Invoice not found');
  });

  it('still passes through our own validation message', async () => {
    BillingService.createCheckoutSession = jest
      .fn()
      .mockRejectedValue(new Error('Company billing profile is required'));

    const req = makeReq({
      user: { userId: 'u', companyId: 'company-own', role: 'founder' },
      body: {
        priceId: 'price_starter',
        successUrl: 'https://example.com/ok',
        cancelUrl: 'https://example.com/no'
      }
    });
    const res = makeRes();

    await controller.createCheckoutSession(req, res);

    expect(sentBody(res)).toContain('required');
  });

  it('still reports a not-configured Stripe as 503 with a usable message', async () => {
    BillingService.createCheckoutSession = jest
      .fn()
      .mockRejectedValue(new Error('Stripe is not configured'));

    const req = makeReq({
      user: { userId: 'u', companyId: 'company-own', role: 'founder' },
      body: {
        priceId: 'price_starter',
        successUrl: 'https://example.com/ok',
        cancelUrl: 'https://example.com/no'
      }
    });
    const res = makeRes();

    await controller.createCheckoutSession(req, res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(sentBody(res)).toContain('not configured');
  });

  it('redacts a credential even when the message also looks client-safe', async () => {
    // "invalid" would otherwise match the allow-list; the credential check
    // must win regardless of ordering.
    BillingService.getCurrentPlan = jest
      .fn()
      .mockRejectedValue(new Error('invalid request: sk_live_LEAKME was rejected'));

    const req = makeReq({ user: { userId: 'u', companyId: 'company-own', role: 'founder' } });
    const res = makeRes();

    await controller.getCurrentPlan(req, res);

    expect(sentBody(res)).not.toContain('sk_live_LEAKME');
  });
});

describe('billingController ignores a client-supplied companyId (#951)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    BillingService.getCurrentPlan = jest.fn().mockResolvedValue({ planId: 'free' });
    BillingService.getUsageMetrics = jest.fn().mockResolvedValue({});
    BillingService.getInvoices = jest.fn().mockResolvedValue([]);
    BillingService.getPaymentMethods = jest.fn().mockResolvedValue([]);
  });

  // All four handlers that had the override — the issue named only the last.
  const cases = [
    ['getPaymentMethods', () => BillingService.getPaymentMethods],
    ['getCurrentPlan', () => BillingService.getCurrentPlan],
    ['getUsageMetrics', () => BillingService.getUsageMetrics],
    ['getInvoices', () => BillingService.getInvoices]
  ];

  describe.each(cases)('%s', (name, svc) => {
    it('does not call the service with a company taken from the query', async () => {
      // A caller whose JWT carries no company used to be able to name one.
      const req = makeReq({
        query: { companyId: VICTIM_COMPANY },
        user: { userId: 'u', role: 'founder' }
      });
      const res = makeRes();

      await controller[name](req, res);

      const calledWithVictim = svc().mock.calls.some((args) =>
        JSON.stringify(args).includes(VICTIM_COMPANY)
      );
      expect(calledWithVictim).toBe(false);
    });

    it('uses the JWT company when the query names a different one', async () => {
      const req = makeReq({
        query: { companyId: VICTIM_COMPANY },
        user: { userId: 'u', companyId: 'company-own', role: 'founder' }
      });
      const res = makeRes();

      await controller[name](req, res);

      if (svc().mock.calls.length > 0) {
        const args = JSON.stringify(svc().mock.calls[0]);
        expect(args).toContain('company-own');
        expect(args).not.toContain(VICTIM_COMPANY);
      }
    });

    it('still serves a caller whose JWT does carry a company', async () => {
      const req = makeReq({
        user: { userId: 'u', companyId: 'company-own', role: 'founder' }
      });
      const res = makeRes();

      await controller[name](req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
      expect(res.status).not.toHaveBeenCalledWith(500);
    });
  });

  it('getInvoices returns no billing history for a caller with no company scope', async () => {
    // The most sensitive of the four: another tenant's invoice history.
    const req = makeReq({
      query: { companyId: VICTIM_COMPANY },
      user: { userId: 'u', role: 'accountant' }
    });
    const res = makeRes();

    await controller.getInvoices(req, res);

    expect(BillingService.getInvoices).not.toHaveBeenCalled();
    expect(sentBody(res)).not.toContain(VICTIM_COMPANY);
  });
});
