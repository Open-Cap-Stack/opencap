/**
 * Retry-safety gaps in the 409A one-time-payment branch of
 * _handleCheckoutCompleted (services/billingService.js), found while
 * reviewing the webhook retry-safety fix (#2362).
 *
 * GAP 1 — a write failure here was swallowed, not retried.
 * The whole 409A block was wrapped in its own try/catch that only
 * console.error'd. A failure in Valuation409A.updateOne (e.g. a transient
 * ZeroDB error) never reached handleWebhookEvent's own try/catch, so the
 * event was marked 'processed' (not 'failed') and the controller answered
 * 200 — Stripe never retried, and a customer who had genuinely paid could
 * have their valuation never start, silently.
 *
 * GAP 2 — now that retries are possible (post #2362), a retry of an
 * ALREADY-paid valuation must not re-send the confirmation email or
 * re-launch the AI agent a second time.
 */

const mockFindOne = jest.fn();
const mockUpdateOne = jest.fn();
const mockIsProcessed = jest.fn().mockResolvedValue(false);
const mockRecordEvent = jest.fn().mockResolvedValue(true);
const mockMarkProcessed = jest.fn().mockResolvedValue(true);
const mockMarkFailed = jest.fn().mockResolvedValue(true);
const mockRunValuationAgent = jest.fn().mockResolvedValue({});
const mockSendPaymentConfirmed = jest.fn().mockResolvedValue(true);
const mockUserFindOne = jest.fn().mockResolvedValue({ email: 'user@example.com' });

jest.mock('../../models/Valuation409A', () => ({
  findOne: mockFindOne,
  updateOne: mockUpdateOne,
}));

jest.mock('../../models/WebhookEvent', () => ({
  isProcessed: mockIsProcessed,
  recordEvent: mockRecordEvent,
  markProcessed: mockMarkProcessed,
  markFailed: mockMarkFailed,
}));

jest.mock('../../services/valuation409AAgentService', () => ({
  runValuationAgent: mockRunValuationAgent,
}));

jest.mock('../../services/valuation409AEmailService', () => ({
  sendPaymentConfirmed: mockSendPaymentConfirmed,
}));

jest.mock('../../models/User', () => ({
  findOne: mockUserFindOne,
}));

jest.mock('../../services/stripeService', () => ({
  isConfigured: jest.fn().mockReturnValue(true),
  getStripe: jest.fn(),
  constructEvent: jest.fn(),
  getSubscription: jest.fn(),
}));

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  initialize: jest.fn(),
}));

jest.mock('uuid', () => ({ v4: jest.fn().mockReturnValue('mock-uuid-1234') }));

const BillingService = require('../../services/billingService');

const makeEvent = (metadata = {}, overrides = {}) => ({
  id: 'evt_409a_test',
  type: 'checkout.session.completed',
  data: {
    object: {
      id: 'cs_test_session',
      payment_status: 'paid',
      mode: 'payment',
      metadata,
      ...overrides,
    },
  },
});

describe('409A checkout.session.completed — retry safety', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsProcessed.mockResolvedValue(false);
    mockRecordEvent.mockResolvedValue(true);
    mockUserFindOne.mockResolvedValue({ email: 'user@example.com' });
  });

  it('GAP 1: a Valuation409A.updateOne failure propagates so the event is marked failed, not silently processed', async () => {
    mockFindOne.mockResolvedValue({
      valuationId: 'val-001',
      companyId: 'comp-001',
      requestedBy: 'user-001',
      row_id: 'row-001',
      paymentStatus: 'pending',
    });
    mockUpdateOne.mockRejectedValue(new Error('ZeroDB write timeout'));

    const event = makeEvent({ valuationId: 'val-001', companyId: 'comp-001' });

    await expect(BillingService.handleWebhookEvent(event)).rejects.toThrow('ZeroDB write timeout');

    expect(mockMarkFailed).toHaveBeenCalledWith('evt_409a_test', expect.any(String));
    expect(mockMarkProcessed).not.toHaveBeenCalled();
    // Must not have fired the agent or sent a confirmation for a payment that
    // was never actually recorded as paid.
    expect(mockRunValuationAgent).not.toHaveBeenCalled();
    expect(mockSendPaymentConfirmed).not.toHaveBeenCalled();
  });

  it('GAP 2: a retry of an ALREADY-paid valuation does not re-send the email or re-launch the agent', async () => {
    mockFindOne.mockResolvedValue({
      valuationId: 'val-002',
      companyId: 'comp-002',
      requestedBy: 'user-002',
      row_id: 'row-002',
      paymentStatus: 'paid', // already marked paid by a prior successful delivery
    });

    const event = makeEvent({ valuationId: 'val-002', companyId: 'comp-002' });
    await BillingService.handleWebhookEvent(event);

    expect(mockUpdateOne).not.toHaveBeenCalled();
    expect(mockRunValuationAgent).not.toHaveBeenCalled();
    expect(mockSendPaymentConfirmed).not.toHaveBeenCalled();
  });

  it('a genuinely first-time payment still marks paid, emails, and launches the agent exactly once', async () => {
    mockFindOne.mockResolvedValue({
      valuationId: 'val-003',
      companyId: 'comp-003',
      requestedBy: 'user-003',
      row_id: 'row-003',
      paymentStatus: 'pending',
    });
    mockUpdateOne.mockResolvedValue({ modifiedCount: 1 });

    const event = makeEvent({ valuationId: 'val-003', companyId: 'comp-003' });
    await BillingService.handleWebhookEvent(event);

    expect(mockUpdateOne).toHaveBeenCalledTimes(1);
    expect(mockRunValuationAgent).toHaveBeenCalledTimes(1);
    expect(mockSendPaymentConfirmed).toHaveBeenCalledTimes(1);
  });
});
