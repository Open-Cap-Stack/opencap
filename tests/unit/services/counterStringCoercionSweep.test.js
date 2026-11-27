'use strict';

/**
 * Issue #1892 — behaviour of the service-side read-modify-write counter fixes.
 *
 * Companion to `tests/unit/models/counterStringCoercionSweep.test.js` (the
 * model half) and `tests/security/counterReadModifyWriteLedger.test.js` (the
 * repo-wide shape ratchet). These drive the real service functions with the
 * stored-as-string rows ZeroDB returns (#1220) and assert the stored value and
 * — for the gated site — the retry decision.
 *
 * SCOPE, and why it is narrower than it first looks. #1963 landed the
 * document/file/folder half of #1892's inventory concurrently with this work,
 * covering `documentVersionService`, `fileStorageService`,
 * `models/DocumentFolder`, `digitalSignatureService.sendReminder` and
 * `reportSchedulingService.processSchedules`, with its own behavioural tests
 * in `tests/security/versionCounterCoercion.test.js`. Those cases were written
 * here too and have been REMOVED rather than kept as a second copy — two
 * independent files asserting the same invariant on the same lines is how
 * guards drift apart. What remains is the part #1963 does not reach.
 *
 * THE SITE HERE FAILS INVERTED, the operationally dangerous direction and the
 * one no instance of this family showed before #1892:
 *
 *   webhookService._retryDelivery   `"21" >= "3"` is FALSE -> retries FOREVER
 *
 * BOTH operands come off stored rows, so `>=` compared them lexicographically.
 * `'2' < '3'` at the first character decides it, so `nextRetryAt` is never
 * nulled and the delivery is retried indefinitely against a customer's
 * endpoint — an unbounded retry loop rather than an early stop.
 *
 * `webhookService:479` is also the site NO grep for this family could have
 * found: `delivery.attempts + 1` has no `|| 0`, so #1892's own sweep regex
 * (`(x.y || 0) + 1`) does not match it, and it is absent from the issue's
 * 26-site inventory entirely. It was found by reading the file while fixing
 * the line above it, and the new ratchet matches the bare form because of it.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  updateOne: jest.fn(),
  countDocuments: jest.fn(),
}));

jest.mock('../../../utils/safeOutboundRequest', () => ({
  safeRequest: jest.fn(),
}));

jest.mock('../../../utils/urlValidator', () => ({
  validateWebhookUrl: jest.fn((u) => u),
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const { safeRequest } = require('../../../utils/safeOutboundRequest');

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.findByIdAndUpdate.mockResolvedValue({});
  databaseAdapter.create.mockResolvedValue({ row_id: 'r1' });
  databaseAdapter.updateOne.mockResolvedValue({ modifiedCount: 1 });
});

// ---------------------------------------------------------------------------
// webhookService — a retry gate that failed INVERTED, plus the backoff.
// ---------------------------------------------------------------------------

describe('#1892 webhookService — retry attempts and exhaustion', () => {
  const webhookService = require('../../../services/webhookService');

  const webhook = (maxRetries, retryDelay) => ({
    row_id: 'wrow',
    webhookId: 'WH-AAAA1111',
    companyId: 'COMP-TEST',
    url: 'https://example.test/hook',
    secret: 's3cret',
    status: 'active',
    retryConfig: { maxRetries, retryDelay },
    headers: {},
  });

  const delivery = (attempts) => ({
    row_id: 'drow',
    deliveryId: 'WD-BBBB2222',
    webhookId: 'WH-AAAA1111',
    eventType: 'stakeholder.created',
    payload: { hello: 'world' },
    attempts,
    status: 'failed',
  });

  /** The update payload written for the DELIVERY row. */
  const deliveryUpdate = () => {
    const call = databaseAdapter.findByIdAndUpdate.mock.calls
      .find((c) => c[0] === 'WebhookDelivery');
    expect(call).toBeDefined();
    return call[2];
  };

  it('stores attempts as a number when the stored value is a string', async () => {
    safeRequest.mockResolvedValue({ status: 500, data: 'nope', headers: {} });
    // Third attempt against a limit of 5: still retrying, and the stored
    // count must read 3, not "21".
    await webhookService._retryDelivery(delivery('2'), webhook('5', 60000));
    expect(deliveryUpdate().attempts).toBe(3);
  });

  it('STOPS retrying once the limit is reached, with both operands stored as strings', async () => {
    safeRequest.mockResolvedValue({ status: 500, data: 'nope', headers: {} });
    // `"21" >= "3"` is false, so before the fix nextRetryAt stayed set and the
    // delivery was retried indefinitely.
    await webhookService._retryDelivery(delivery('2'), webhook('3', 60000));
    const u = deliveryUpdate();
    expect(u.attempts).toBe(3);
    expect(u.nextRetryAt).toBeNull();
  });

  it('KEEPS retrying while below the limit — the fix must not abandon deliveries', async () => {
    safeRequest.mockResolvedValue({ status: 500, data: 'nope', headers: {} });
    await webhookService._retryDelivery(delivery('1'), webhook('3', 60000));
    const u = deliveryUpdate();
    expect(u.attempts).toBe(2);
    expect(u.nextRetryAt).not.toBeNull();
  });

  it('records a numeric attempt count on a SUCCESSFUL retry too', async () => {
    safeRequest.mockResolvedValue({ status: 200, data: 'ok', headers: {} });
    await webhookService._retryDelivery(delivery('2'), webhook('5', 60000));
    expect(deliveryUpdate().attempts).toBe(3);
  });

  it('sends a numeric retry-attempt header, not a concatenation', async () => {
    safeRequest.mockResolvedValue({ status: 200, data: 'ok', headers: {} });
    await webhookService._retryDelivery(delivery('2'), webhook('5', 60000));
    // The customer sees this value. Before the fix it read "21".
    expect(safeRequest).toHaveBeenCalledWith(expect.objectContaining({
      headers: expect.objectContaining({ 'X-Webhook-Retry-Attempt': '3' }),
    }));
  });

  describe('_calculateNextRetry', () => {
    it('computes exponential backoff from a numeric attempt count', () => {
      // `2^(attempts-1)` with attempts "21" gave 62,914,560,000 ms — 728 days
      // — survived only by the 1-hour clamp. For attempt 3 the truth is
      // 60000 * 2^2 = 240000 ms.
      const before = Date.now();
      const next = webhookService._calculateNextRetry('3', { maxRetries: 5, retryDelay: 60000 });
      expect(next).toBeInstanceOf(Date);
      const delay = next.getTime() - before;
      expect(delay).toBeGreaterThanOrEqual(239000);
      expect(delay).toBeLessThanOrEqual(241000);
    });

    it('returns null at the limit even when both operands are stored strings', () => {
      expect(webhookService._calculateNextRetry('3', { maxRetries: '3' })).toBeNull();
      expect(webhookService._calculateNextRetry('11', { maxRetries: '3' })).toBeNull();
    });

    it('still schedules a retry below the limit', () => {
      expect(webhookService._calculateNextRetry('1', { maxRetries: '3' })).not.toBeNull();
    });

    it('falls back to the documented defaults rather than to 0', () => {
      // THE numericField TRAP. `numericField(null, 3)` returns 0, not 3, so a
      // naive fix gives maxRetries 0 — and `attempts >= 0` is true on the
      // first retry, abandoning EVERY delivery immediately. Worse than the bug.
      for (const bad of [null, '', 0, -1, 'nonsense', undefined]) {
        const next = webhookService._calculateNextRetry(1, { maxRetries: bad, retryDelay: bad });
        expect(next).not.toBeNull();
        expect(next.getTime()).toBeGreaterThan(Date.now());
      }
      // And the default limit of 3 is a real limit, not "unlimited".
      expect(webhookService._calculateNextRetry(3, { maxRetries: null })).toBeNull();
    });

    it('never schedules a retry in the past, whatever the stored delay', () => {
      for (const bad of [null, '', -5000, 'nonsense']) {
        const next = webhookService._calculateNextRetry(1, { maxRetries: 5, retryDelay: bad });
        expect(next.getTime()).toBeGreaterThan(Date.now() - 1000);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// digitalSignatureService — the service twin of SignatureRequest's gate.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// The service-side stored-value sites.
// ---------------------------------------------------------------------------

describe('#1892 partnerApiService.recordApiUsage — API key usage accounting', () => {
  const partnerApiService = require('../../../services/partnerApiService');

  it('stores usageCount as a number, not a concatenation', async () => {
    // Billing-adjacent accounting, so the stored number being right is the
    // whole point of the field. "11" after two calls, "111" after three.
    databaseAdapter.findOne.mockResolvedValue({
      row_id: 'krow', apiKeyId: 'ak1', usageCount: '7', usageHistory: [],
    });

    await partnerApiService.recordApiUsage('ak1');

    const payload = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
    expect(payload.usageCount).toBe(8);
  });

  it('starts an absent usageCount at 1', async () => {
    databaseAdapter.findOne.mockResolvedValue({
      row_id: 'krow', apiKeyId: 'ak1', usageHistory: [],
    });
    await partnerApiService.recordApiUsage('ak1');
    expect(databaseAdapter.findByIdAndUpdate.mock.calls[0][2].usageCount).toBe(1);
  });
});