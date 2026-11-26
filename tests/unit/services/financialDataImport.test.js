/**
 * Issue #1487: `importTransactions` and `importFinancialReports` throw on
 * every call, before any row is written.
 *
 *     // services/financialDataService.js:376
 *     const transaction = new Transaction({ ... });
 *     await transaction.save();
 *
 * `models/Transaction.js` and `models/FinancialReport.js` are built by
 * `createModel(...)` and export a PLAIN OBJECT with `.create()`, not a class.
 * Confirmed directly:
 *
 *     $ node -e "const T = require('./models/Transaction'); new T({})"
 *     TypeError: T is not a constructor
 *
 * Reachable: routes/v1/financialDataRoutes.js:151 -> importFinancialData ->
 * dispatches to these two by `importType`, and financialDataRoutes is mounted
 * in app.js. So any CSV/JSON/XLSX upload of type `transactions` or
 * `financial_reports` crashes today.
 *
 * Same "Mongoose-pattern leftover" family as #1185 in this very file (which was
 * `.populate()/.sort()/.limit()` chained on a plain array) and #931/#971/#1164.
 * This is the write-side instance.
 *
 * A DETAIL THAT CHANGES THE OBSERVABLE BEHAVIOUR, and is why the per-record
 * tests below matter: the `new Model()` call sits INSIDE the per-record
 * try/catch. So the endpoint does not 500 — it answers 200 with
 * `recordsSuccessful: 0` and one "Failed to save transaction: Transaction is
 * not a constructor" per row. A caller importing 500 transactions gets a
 * success status, a plausible-looking error list, and nothing written. That is
 * worse than a crash, and it is probably why this survived: it looks like a
 * data-validation problem on the caller's side.
 */

jest.mock('../../../models/Transaction', () => ({
  create: jest.fn(),
  find: jest.fn(),
}));

jest.mock('../../../models/financialReport', () => ({
  create: jest.fn(),
  find: jest.fn(),
}));

jest.mock('../../../models/SPV', () => ({ create: jest.fn(), find: jest.fn() }));
jest.mock('../../../models/Company', () => ({ create: jest.fn(), find: jest.fn(), findById: jest.fn() }));
jest.mock('../../../middleware/securityAuditLogger', () => ({
  securityLogger: { logAuditEvent: jest.fn() },
}));

const Transaction = require('../../../models/Transaction');
const FinancialReport = require('../../../models/financialReport');
const service = require('../../../services/financialDataService');

const COMPANY = 'ainative-studio';
const OTHER = 'spacetime-industries';

const TX_ROWS = [
  { date: '2026-03-01', description: 'Stripe payout', amount: 4200, type: 'income' },
  { date: '2026-03-02', description: 'AWS', amount: -900, type: 'expense' },
];

const REPORT_ROWS = [
  { period: '2026-Q1', revenue: 50000, expenses: 20000 },
];

const validated = (rows) => ({ validData: rows, errors: [], totalRecords: rows.length });

beforeEach(() => {
  jest.clearAllMocks();
  Transaction.create.mockImplementation(async (d) => ({ ...d, row_id: 'tx_new' }));
  FinancialReport.create.mockImplementation(async (d) => ({ ...d, row_id: 'fr_new' }));
});

describe('#1487 importTransactions must actually write rows', () => {
  it('persists each valid record', async () => {
    const result = await service.importTransactions(validated(TX_ROWS), COMPANY);

    expect(Transaction.create).toHaveBeenCalledTimes(2);
    expect(result.recordsSuccessful).toBe(2);
  });

  it('reports no per-record errors on a clean import', async () => {
    // THE BUG'S REAL SIGNATURE: pre-fix this returned recordsSuccessful: 0 with
    // one "Transaction is not a constructor" per row, under a 200.
    const result = await service.importTransactions(validated(TX_ROWS), COMPANY);

    expect(result.errors).toEqual([]);
    expect(result.recordsFailed).toBe(0);
  });

  it('never reports a constructor error', async () => {
    const result = await service.importTransactions(validated(TX_ROWS), COMPANY);

    expect(JSON.stringify(result.errors)).not.toMatch(/not a constructor/);
  });

  it('pins the caller-resolved company onto every row', async () => {
    await service.importTransactions(validated(TX_ROWS), COMPANY);

    for (const [data] of Transaction.create.mock.calls) {
      expect(data.companyId).toBe(COMPANY);
    }
  });

  it('does not let a CSV column name the company', async () => {
    // The import payload is caller-supplied file content. A `companyId` column
    // must not land a financial transaction on another company's books — the
    // #1126/#1161 shape, on a file-upload path.
    await service.importTransactions(
      validated([{ ...TX_ROWS[0], companyId: OTHER }]),
      COMPANY
    );

    const [data] = Transaction.create.mock.calls[0];
    expect(data.companyId).toBe(COMPANY);
  });

  it('marks the rows as imported, as the original code intended', async () => {
    await service.importTransactions(validated(TX_ROWS), COMPANY);

    const [data] = Transaction.create.mock.calls[0];
    expect(data.source).toBe('import');
    expect(data.importedAt).toBeTruthy();
  });

  it('returns the records it wrote', async () => {
    const result = await service.importTransactions(validated(TX_ROWS), COMPANY);

    expect(result.importedRecords).toHaveLength(2);
  });
});

describe('#1487 importFinancialReports must actually write rows', () => {
  it('persists each valid record', async () => {
    const result = await service.importFinancialReports(validated(REPORT_ROWS), COMPANY);

    expect(FinancialReport.create).toHaveBeenCalledTimes(1);
    expect(result.recordsSuccessful).toBe(1);
  });

  it('never reports a constructor error', async () => {
    const result = await service.importFinancialReports(validated(REPORT_ROWS), COMPANY);

    expect(JSON.stringify(result.errors)).not.toMatch(/not a constructor/);
  });

  it('pins the caller-resolved company, ignoring one in the file', async () => {
    await service.importFinancialReports(
      validated([{ ...REPORT_ROWS[0], companyId: OTHER }]),
      COMPANY
    );

    const [data] = FinancialReport.create.mock.calls[0];
    expect(data.companyId).toBe(COMPANY);
  });
});

describe('#1487 the per-record error contract must be preserved', () => {
  // The existing shape is deliberate: one bad row must not abort the import,
  // and the caller gets a per-row reason. The fix must keep that — it is the
  // difference between "3 of 500 rows were malformed" and "nothing imported".
  it('keeps importing after one record fails', async () => {
    Transaction.create
      .mockRejectedValueOnce(new Error('amount is required'))
      .mockImplementation(async (d) => ({ ...d, row_id: 'tx_ok' }));

    const result = await service.importTransactions(validated(TX_ROWS), COMPANY);

    expect(result.recordsSuccessful).toBe(1);
    expect(result.recordsFailed).toBe(1);
    expect(JSON.stringify(result.errors)).toMatch(/amount is required/);
  });

  it('carries pre-existing validation errors through', async () => {
    const result = await service.importTransactions(
      { validData: TX_ROWS, errors: ['row 7: bad date'], totalRecords: 3 },
      COMPANY
    );

    expect(result.errors).toContain('row 7: bad date');
    expect(result.recordsProcessed).toBe(3);
  });

  it('handles an empty import without writing anything', async () => {
    const result = await service.importTransactions(validated([]), COMPANY);

    expect(Transaction.create).not.toHaveBeenCalled();
    expect(result.recordsSuccessful).toBe(0);
  });

  it('refuses to write when no company is resolved', async () => {
    // #970 applied to a write path: tenancy that cannot be established must
    // not produce rows. An import with no company would create financial
    // records readable by nobody (#1321's silent-orphan shape).
    const result = await service.importTransactions(validated(TX_ROWS), null);

    expect(Transaction.create).not.toHaveBeenCalled();
    expect(result.recordsSuccessful).toBe(0);
    expect(JSON.stringify(result.errors)).toMatch(/compan/i);
  });
});
