/**
 * BillingService.getPaymentHistory read `databaseAdapter.find('Payment', ...)`.
 * `Payment` was not in `_modelToTableName`'s map, so the pluraliser fallback
 * (which does not pluralise) resolved it to the SINGULAR `payment` — while
 * every payment writer targets `payments`:
 *
 *   services/paymentService.js  zerodbService.insertRow('payments', ...)
 *   models/Payment.js           createModel('payments', ...)
 *
 * Nothing writes `payment`, so the history was always empty: `payments: []`,
 * `totalCount: 0`, `totalPaid: 0` for a company with real payments.
 *
 * This drives the REAL writer and the REAL adapter against one in-memory
 * store keyed by table name, so the test can only pass if the reader and the
 * writer name the same table. Mocking the adapter (what every earlier billing
 * test does) is what made the mismatch unobservable — #1023's closing note.
 */
process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const mockTables = {};

jest.mock('../../services/zerodbService', () => {
  let seq = 0;
  const matches = (row, filter = {}) => Object.entries(filter).every(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) return true; // operators: not modelled
    return row[k] === v;
  });
  return {
    initialize: jest.fn(),
    insertRow: jest.fn(async (table, row) => {
      seq += 1;
      (mockTables[table] = mockTables[table] || []).push({ row_id: `row-${seq}`, row_data: row });
      return { rows: [{ ...row, row_id: `row-${seq}` }] };
    }),
    queryTable: jest.fn(async (table, { filter } = {}) => ({
      data: (mockTables[table] || []).filter((r) => matches(r.row_data, filter)),
    })),
    updateRows: jest.fn(async (table, { filter, update }) => {
      const set = (update && update.$set) || update || {};
      for (const r of mockTables[table] || []) {
        if (matches(r.row_data, filter)) Object.assign(r.row_data, set);
      }
      return { modified_count: 1 };
    }),
    countRows: jest.fn(async (table, filter) => (mockTables[table] || [])
      .filter((r) => matches(r.row_data, filter)).length),
  };
});
jest.mock('../../services/stripeService', () => ({}));

const paymentService = require('../../services/paymentService');
const databaseAdapter = require('../../services/databaseAdapter');
const BillingService = require('../../services/billingService');

describe('getPaymentHistory reads the table payments are written to', () => {
  beforeAll(() => { databaseAdapter.initialized = true; });
  beforeEach(() => { for (const k of Object.keys(mockTables)) delete mockTables[k]; });

  const pay = (companyId, amount) => paymentService.createPaymentIntent({
    companyId, customerId: `cus_${companyId}`, amount, currency: 'usd', paymentMethod: 'card',
  });

  it('a payment created by paymentService appears in the company\'s history', async () => {
    const written = await pay('COMP-A', 5000);
    expect(Object.keys(mockTables)).toEqual(['payments']);

    const history = await BillingService.getPaymentHistory('COMP-A');
    expect(history.payments.map((p) => p.paymentId)).toEqual([written.paymentId]);
    expect(history.totalCount).toBe(1);
  });

  it('is tenant-scoped: another company\'s payments are not returned', async () => {
    const mine = await pay('COMP-A', 5000);
    await pay('COMP-B', 7000);

    const history = await BillingService.getPaymentHistory('COMP-A');
    expect(history.payments.map((p) => p.paymentId)).toEqual([mine.paymentId]);
    expect(history.payments.every((p) => p.companyId === 'COMP-A')).toBe(true);
    expect(history.totalCount).toBe(1);
  });

  it('succeeded payments (string-stored amounts) feed the summary', async () => {
    const p = await pay('COMP-A', 5000);
    // As ZeroDB hands it back: numerics as strings, status advanced by confirm.
    const stored = mockTables.payments.find((r) => r.row_data.paymentId === p.paymentId).row_data;
    Object.assign(stored, { status: 'succeeded', amount: '5000', refundedAmount: '1000' });

    const history = await BillingService.getPaymentHistory('COMP-A');
    expect(history.summary).toEqual({ totalPaid: 5000, totalRefunded: 1000, netAmount: 4000 });
  });

  it('the adapter resolves Payment to the table its model declares', () => {
    expect(databaseAdapter._modelToTableName('Payment')).toBe(require('../../models/Payment').tableName);
  });
});
