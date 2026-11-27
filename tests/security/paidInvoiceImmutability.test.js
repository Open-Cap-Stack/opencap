'use strict';

/**
 * Issue #1574 — a paid invoice's immutability was disarmed by ADDING a field.
 *
 *     if (invoice.status === 'paid' && !updates.status) {
 *       throw new Error('Cannot update paid invoice');
 *     }
 *     ...
 *     await databaseAdapter.findByIdAndUpdate('Invoice', invoice._id, updates, ...)
 *
 * The intent was "a paid invoice is immutable, except for a legitimate status
 * transition". What it said was "a paid invoice is immutable **unless you also
 * send a status**" — and once you did, the entire `updates` object was written.
 *
 * So the protection held for the honest payload and vanished for the one that
 * matters:
 *
 *     { amount: 999999 }                        -> refused
 *     { status: 'refunded', amount: 999999 }    -> ALLOWED, amount rewritten
 *
 * WHY THIS RECORD TYPE MAKES IT WORSE
 *
 * A `paid` invoice is a settled financial record. `paid -> refunded` is a real
 * business operation and must stay possible. Silently rewriting the **amount**
 * in the same request is not, and it leaves no trace that the figure changed
 * after settlement — the invoice simply reads as though it was always that
 * amount.
 *
 * THE FIX NARROWS THE PAYLOAD, NOT THE CHECK
 *
 * The tempting fix is to re-check the status and keep writing everything. That
 * is the wrong question. On a settled record the question is not "did you
 * declare a transition" but "is a transition ALL you are doing" — so for a paid
 * invoice only the `status` key survives.
 *
 * Non-status fields are DROPPED rather than rejected, deliberately: a client
 * echoing the whole record back (the common edit-form shape) would otherwise be
 * unable to refund at all. The transition check still refuses an illegitimate
 * target status, so dropping does not widen anything.
 *
 * SIBLING SWEEP: #1574 was found by grepping for `&& !updates.<field>` after
 * #1565. Re-running that grep now leaves two matches, both benign —
 * `TaxCalculator.js:165` is a recalculation TRIGGER (recompute tax unless the
 * caller supplied one), not an immutability guard, and
 * `valuation409AController.js:291` is a default-fill. Neither protects a record
 * from mutation, so neither has this defect. Recorded so the next person does
 * not re-investigate them.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  find: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  create: jest.fn(),
  countDocuments: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const BillingService = require('../../services/billingService');

const COMPANY = 'ainative-studio';

const paidInvoice = (o = {}) => ({
  _id: 'row-inv-1',
  invoiceId: 'INV-1',
  companyId: COMPANY,
  status: 'paid',
  amount: 100,
  currency: 'USD',
  dueDate: '2026-01-31',
  lineItems: [{ description: '409A valuation', amount: 100 }],
  ...o,
});

/** What actually reached the write, or null if no write happened. */
let written;

beforeEach(() => {
  jest.clearAllMocks();
  written = null;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  databaseAdapter.findByIdAndUpdate.mockImplementation(async (_m, _id, updates) => {
    written = updates;
    return { ...paidInvoice(), ...updates };
  });
});
afterEach(() => jest.restoreAllMocks());

// ---------------------------------------------------------------------------
// The bypass
// ---------------------------------------------------------------------------

describe('#1574 a status transition cannot smuggle other fields', () => {
  beforeEach(() => databaseAdapter.findOne.mockResolvedValue(paidInvoice()));

  test('the reported bypass writes ONLY the status', async () => {
    // The exact payload from the issue. Previously wrote amount: 999999.
    await BillingService.updateInvoice('INV-1', COMPANY, {
      status: 'refunded', amount: 999999,
    });

    expect(written).toEqual({ status: 'refunded' });
    expect(written.amount).toBeUndefined();
  });

  test.each([
    ['amount', { amount: 999999 }],
    ['currency', { currency: 'JPY' }],
    ['dueDate', { dueDate: '2030-12-31' }],
    ['lineItems', { lineItems: [{ description: 'inflated', amount: 999999 }] }],
    ['several at once', { amount: 1, currency: 'EUR', dueDate: '2030-01-01' }],
  ])('%s is dropped alongside a transition', async (_label, extra) => {
    // The issue notes nothing restricted this to `amount` — the whole updates
    // object landed. So every field on a settled invoice is covered, not just
    // the one in the example.
    await BillingService.updateInvoice('INV-1', COMPANY, {
      status: 'refunded', ...extra,
    });

    expect(Object.keys(written)).toEqual(['status']);
  });

  test('an attempt to rewrite a settled figure is logged', async () => {
    // Refused is not the same as unnoticed. A legitimate client echoing
    // unchanged fields produces the same line harmlessly, which is the right
    // trade: a noisy log beats a silent rewrite.
    await BillingService.updateInvoice('INV-1', COMPANY, {
      status: 'refunded', amount: 999999,
    });

    expect(console.warn).toHaveBeenCalled();
    const msg = console.warn.mock.calls[0][0];
    expect(msg).toContain('#1574');
    expect(msg).toContain('INV-1');
    expect(msg).toContain('amount');
  });
});

// ---------------------------------------------------------------------------
// What must keep working
// ---------------------------------------------------------------------------

describe('#1574 the legitimate refund still works', () => {
  beforeEach(() => databaseAdapter.findOne.mockResolvedValue(paidInvoice()));

  test('paid -> refunded with only a status succeeds', async () => {
    // The one transition `statusTransitions` permits from `paid`. If this
    // broke, the fix would have made a real business operation impossible.
    const result = await BillingService.updateInvoice('INV-1', COMPANY, {
      status: 'refunded',
    });

    expect(written).toEqual({ status: 'refunded' });
    expect(result.status).toBe('refunded');
  });

  test('a client echoing the whole record back can still refund', async () => {
    /**
     * The reason non-status fields are DROPPED rather than the request
     * REJECTED. An edit form that PUTs the full record is the common client
     * shape; rejecting it would mean no UI could issue a refund without
     * special-casing this endpoint.
     */
    const result = await BillingService.updateInvoice('INV-1', COMPANY, {
      ...paidInvoice(), status: 'refunded',
    });

    expect(written).toEqual({ status: 'refunded' });
    expect(result.status).toBe('refunded');
  });

  test('an unchanged amount echoed back does not corrupt anything', async () => {
    // The benign case that must not fail: same amount, plus the transition.
    await BillingService.updateInvoice('INV-1', COMPANY, {
      status: 'refunded', amount: 100,
    });

    expect(written).toEqual({ status: 'refunded' });
  });
});

// ---------------------------------------------------------------------------
// The pre-existing guards must still hold
// ---------------------------------------------------------------------------

describe('#1574 nothing else was loosened', () => {
  test('a paid invoice with NO status is still refused outright', async () => {
    databaseAdapter.findOne.mockResolvedValue(paidInvoice());

    await expect(
      BillingService.updateInvoice('INV-1', COMPANY, { amount: 999999 })
    ).rejects.toThrow(/Cannot update paid invoice/);

    expect(written).toBeNull();
  });

  test('an illegitimate transition from paid is still refused', async () => {
    // `statusTransitions.paid` is ['refunded'] only, so every other real
    // target must fail. Narrowing the payload must not have bypassed the
    // transition check that runs after it.
    databaseAdapter.findOne.mockResolvedValue(paidInvoice());

    for (const target of ['draft', 'sent', 'overdue', 'void']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(
        BillingService.updateInvoice('INV-1', COMPANY, { status: target })
      ).rejects.toThrow(/Invalid status transition/);
    }
    expect(written).toBeNull();
  });

  test('paid -> paid is a permitted no-op, and writes nothing else', async () => {
    /**
     * `paid` is deliberately NOT in this list above, because the transition
     * check only fires when the status actually CHANGES
     * (`updates.status !== invoice.status`). So re-asserting the current status
     * is allowed.
     *
     * My first version of the test above asserted it should throw, which was
     * wrong — and worth keeping as its own case rather than quietly dropping,
     * because the interesting property is what such a request can now carry.
     * Pre-fix, `{ status: 'paid', amount: 999999 }` was the quietest possible
     * bypass: no visible state change on the invoice, and the settled amount
     * rewritten. Now only the status survives, so the no-op stays a no-op.
     */
    databaseAdapter.findOne.mockResolvedValue(paidInvoice());

    await BillingService.updateInvoice('INV-1', COMPANY, {
      status: 'paid', amount: 999999,
    });

    expect(written).toEqual({ status: 'paid' });
    expect(written.amount).toBeUndefined();
  });

  test('an unpaid invoice is still freely updatable', async () => {
    // The narrowing applies to settled records only. A draft invoice must
    // still accept ordinary edits, or the fix breaks normal invoicing.
    databaseAdapter.findOne.mockResolvedValue(paidInvoice({ status: 'draft' }));

    await BillingService.updateInvoice('INV-1', COMPANY, {
      amount: 250, dueDate: '2026-03-01',
    });

    expect(written).toMatchObject({ amount: 250, dueDate: '2026-03-01' });
  });

  test('a draft invoice can still transition AND be edited together', async () => {
    databaseAdapter.findOne.mockResolvedValue(paidInvoice({ status: 'draft' }));

    await BillingService.updateInvoice('INV-1', COMPANY, {
      status: 'sent', amount: 250,
    });

    expect(written).toMatchObject({ status: 'sent', amount: 250 });
  });

  test('another company\'s invoice is still refused', async () => {
    // The company check runs before any of this and must be untouched.
    databaseAdapter.findOne.mockResolvedValue(paidInvoice({ companyId: 'other-co' }));

    await expect(
      BillingService.updateInvoice('INV-1', COMPANY, { status: 'refunded' })
    ).rejects.toThrow();
    expect(written).toBeNull();
  });

  test('tenancy fields are still stripped from the payload', async () => {
    // #1211's fix: a general-purpose update must not relocate the invoice.
    databaseAdapter.findOne.mockResolvedValue(paidInvoice({ status: 'draft' }));

    await BillingService.updateInvoice('INV-1', COMPANY, {
      amount: 250, companyId: 'victim-co', invoiceId: 'INV-OTHER',
    });

    expect(written.companyId).toBeUndefined();
    expect(written.invoiceId).toBeUndefined();
  });

  test('a missing invoice is still a not-found error', async () => {
    databaseAdapter.findOne.mockResolvedValue(null);

    await expect(
      BillingService.updateInvoice('INV-NOPE', COMPANY, { status: 'refunded' })
    ).rejects.toThrow(/not found/i);
  });
});
