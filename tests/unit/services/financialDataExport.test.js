/**
 * Issue #1185: GET /api/v1/export 500s for all three of its data-backed export
 * types, because the fetch helpers chain Mongoose query-builder methods onto
 * ZeroDB's `find()`, which resolves to a plain array.
 *
 * `services/financialDataService.js`:
 *
 *   Transaction.find(filter).populate('companyId','name').sort({date:-1}).limit(n)
 *   FinancialReport.find(filter).populate('companyId','name').sort({period:-1}).limit(n)
 *   SPV.find(filter).populate('assets').populate('investors').limit(n)  -> spv.toObject()
 *
 * `ZeroDBModel.find()` is `async` and returns `rawData.map(...)` — a plain
 * array (models/base/ZeroDBModel.js:162-187). So `.populate` is being called on
 * the PROMISE the async call returns, which throws a TypeError before anything
 * resolves. Same family as #931 (SAFE.find().populate), #971 (custom report
 * preview) and #1164 (analyticsController).
 *
 * The mocks here resolve to plain arrays — exactly what the real adapter
 * returns — so the chaining cannot creep back without failing this file.
 *
 * SECOND DEFECT, FOUND WHILE FIXING THE FIRST AND NOT IN THE ISSUE'S REPRO.
 * `buildMongoFilter` emits Mongo range operators:
 *
 *   filter.date = { $gte: new Date(startDate), $lte: new Date(endDate) }
 *
 * and that object is handed straight to ZeroDB as an equality filter.
 * `zerodbService.queryTable` supports NO query operators (#972 implemented
 * UPDATE operators only) — the filter is JSON-serialised and substring-matched
 * remotely (#979). So a date-ranged export does not fail loudly; it matches
 * nothing and returns an EMPTY export. That is strictly worse than the 500: a
 * 200 with a plausible-looking empty CSV is indistinguishable from "this
 * company had no transactions in that period", which is a wrong answer to a
 * financial question rather than a visible outage. Date filtering therefore has
 * to happen in memory.
 */

jest.mock('../../../models/Transaction', () => ({ find: jest.fn() }));
jest.mock('../../../models/financialReport', () => ({ find: jest.fn() }));
jest.mock('../../../models/SPV', () => ({ find: jest.fn() }));
jest.mock('../../../models/Company', () => ({ find: jest.fn(), findById: jest.fn() }));
jest.mock('../../../middleware/securityAuditLogger', () => ({
  securityLogger: { logAuditEvent: jest.fn() },
}));

const Transaction = require('../../../models/Transaction');
const FinancialReport = require('../../../models/financialReport');
const SPV = require('../../../models/SPV');
const Company = require('../../../models/Company');

const financialDataService = require('../../../services/financialDataService');

const COMPANY = 'ainative-studio';

/**
 * Plain arrays, as ZeroDB actually returns. Deliberately NOT objects carrying
 * `.populate`/`.toObject`, because a double that offers those methods would let
 * the Mongoose chaining pass here while still 500ing in production — the exact
 * way this bug survived three previous sweeps of the same class.
 */
const TRANSACTIONS = [
  { row_id: 't1', companyId: COMPANY, date: '2026-03-15', description: 'Stripe payout', amount: 4200, type: 'income' },
  { row_id: 't2', companyId: COMPANY, date: '2026-01-05', description: 'AWS', amount: -900, type: 'expense' },
  { row_id: 't3', companyId: COMPANY, date: '2026-06-01', description: 'Consulting', amount: 15000, type: 'income' },
];

const REPORTS = [
  { row_id: 'r1', companyId: COMPANY, period: '2026-Q1', revenue: 50000, expenses: 20000 },
  { row_id: 'r2', companyId: COMPANY, period: '2026-Q3', revenue: 90000, expenses: 30000 },
  { row_id: 'r3', companyId: COMPANY, period: '2026-Q2', revenue: 70000, expenses: 25000 },
];

const SPVS = [
  { row_id: 's1', SPVID: 'SPV-1', ParentCompanyID: COMPANY, Name: 'Growth Fund I', totalCapital: 1000000 },
  { row_id: 's2', SPVID: 'SPV-2', ParentCompanyID: COMPANY, Name: 'Growth Fund II', totalCapital: 2500000 },
];

beforeEach(() => {
  jest.clearAllMocks();
  Transaction.find.mockResolvedValue(TRANSACTIONS.map((t) => ({ ...t })));
  FinancialReport.find.mockResolvedValue(REPORTS.map((r) => ({ ...r })));
  SPV.find.mockResolvedValue(SPVS.map((s) => ({ ...s })));
  Company.find.mockResolvedValue([]);
});

describe('#1185 fetchTransactionsForExport must not chain Mongoose methods', () => {
  it('resolves instead of throwing a TypeError', async () => {
    // THE BUG: pre-fix this rejected with
    // "Transaction.find(...).populate is not a function".
    await expect(
      financialDataService.fetchTransactionsForExport({ companyId: COMPANY })
    ).resolves.toBeDefined();
  });

  it('returns the rows', async () => {
    const rows = await financialDataService.fetchTransactionsForExport({ companyId: COMPANY });
    expect(Array.isArray(rows)).toBe(true);
    expect(rows).toHaveLength(3);
  });

  it('sorts by date descending, in memory', async () => {
    const rows = await financialDataService.fetchTransactionsForExport({ companyId: COMPANY });
    expect(rows.map((r) => r.date)).toEqual(['2026-06-01', '2026-03-15', '2026-01-05']);
  });

  it('applies the limit', async () => {
    const rows = await financialDataService.fetchTransactionsForExport({ companyId: COMPANY, limit: 2 });
    expect(rows).toHaveLength(2);
    // The limit must be applied AFTER the sort, or it truncates to an arbitrary
    // subset and then sorts that — silently dropping the newest rows, which is
    // the opposite of what a `date: -1` + `limit` pair means.
    expect(rows.map((r) => r.date)).toEqual(['2026-06-01', '2026-03-15']);
  });

  it('still passes the company term to the store', async () => {
    await financialDataService.fetchTransactionsForExport({ companyId: COMPANY });
    const [filter] = Transaction.find.mock.calls[0];
    expect(filter.companyId).toBe(COMPANY);
  });

  it('tolerates rows with a missing date rather than throwing in the comparator', async () => {
    Transaction.find.mockResolvedValue([
      { row_id: 'a', companyId: COMPANY, amount: 1 },
      { row_id: 'b', companyId: COMPANY, date: '2026-02-02', amount: 2 },
    ]);
    const rows = await financialDataService.fetchTransactionsForExport({ companyId: COMPANY });
    expect(rows).toHaveLength(2);
  });

  it('tolerates a nullish result from the store', async () => {
    Transaction.find.mockResolvedValue(null);
    await expect(
      financialDataService.fetchTransactionsForExport({ companyId: COMPANY })
    ).resolves.toEqual([]);
  });
});

describe('#1185 fetchFinancialReportsForExport must not chain Mongoose methods', () => {
  it('resolves instead of throwing a TypeError', async () => {
    await expect(
      financialDataService.fetchFinancialReportsForExport({ companyId: COMPANY })
    ).resolves.toBeDefined();
  });

  it('sorts by period descending, in memory', async () => {
    const rows = await financialDataService.fetchFinancialReportsForExport({ companyId: COMPANY });
    expect(rows.map((r) => r.period)).toEqual(['2026-Q3', '2026-Q2', '2026-Q1']);
  });

  it('applies the limit after the sort', async () => {
    const rows = await financialDataService.fetchFinancialReportsForExport({ companyId: COMPANY, limit: 1 });
    expect(rows.map((r) => r.period)).toEqual(['2026-Q3']);
  });

  it('still passes the company term to the store', async () => {
    await financialDataService.fetchFinancialReportsForExport({ companyId: COMPANY });
    const [filter] = FinancialReport.find.mock.calls[0];
    expect(filter.companyId).toBe(COMPANY);
  });
});

describe('#1185 fetchSPVPerformanceForExport must not chain, and must not call toObject', () => {
  it('resolves instead of throwing a TypeError', async () => {
    await expect(
      financialDataService.fetchSPVPerformanceForExport({ companyId: COMPANY })
    ).resolves.toBeDefined();
  });

  it('returns one row per SPV with the metrics attached', async () => {
    const rows = await financialDataService.fetchSPVPerformanceForExport({ companyId: COMPANY });
    expect(rows).toHaveLength(2);
    rows.forEach((r) => expect(r).toHaveProperty('performanceMetrics'));
  });

  it('preserves the SPV fields — the rows are already plain objects', async () => {
    const rows = await financialDataService.fetchSPVPerformanceForExport({ companyId: COMPANY });
    expect(rows.map((r) => r.Name).sort()).toEqual(['Growth Fund I', 'Growth Fund II']);
  });

  it('does not require a .toObject() method on the rows', async () => {
    // Pre-fix this threw "spv.toObject is not a function". A ZeroDB row is a
    // plain object and never has it.
    SPV.find.mockResolvedValue([{ row_id: 'x', SPVID: 'SPV-X', ParentCompanyID: COMPANY, Name: 'Plain' }]);
    const rows = await financialDataService.fetchSPVPerformanceForExport({ companyId: COMPANY });
    expect(rows[0].Name).toBe('Plain');
  });

  it('applies the limit', async () => {
    const rows = await financialDataService.fetchSPVPerformanceForExport({ companyId: COMPANY, limit: 1 });
    expect(rows).toHaveLength(1);
  });

  it('tolerates a nullish result from the store', async () => {
    SPV.find.mockResolvedValue(null);
    await expect(
      financialDataService.fetchSPVPerformanceForExport({ companyId: COMPANY })
    ).resolves.toEqual([]);
  });
});

describe('#1185 date-range filtering must not be handed to ZeroDB as $gte/$lte', () => {
  // THE SECOND DEFECT. ZeroDB supports no query operators, so a `{$gte,$lte}`
  // object in the filter does not fail — it matches nothing, and the caller
  // gets an empty export that reads as "no activity in this period".
  it('does not put Mongo range operators in the store filter', async () => {
    await financialDataService.fetchTransactionsForExport({
      companyId: COMPANY, startDate: '2026-02-01', endDate: '2026-05-01',
    });

    const [filter] = Transaction.find.mock.calls[0];
    const serialised = JSON.stringify(filter);
    expect(serialised).not.toMatch(/\$gte/);
    expect(serialised).not.toMatch(/\$lte/);
  });

  it('actually narrows to the requested window, in memory', async () => {
    const rows = await financialDataService.fetchTransactionsForExport({
      companyId: COMPANY, startDate: '2026-02-01', endDate: '2026-05-01',
    });
    // t2 (Jan) and t3 (Jun) are outside; only t1 (Mar) is inside.
    expect(rows.map((r) => r.row_id)).toEqual(['t1']);
  });

  it('honours an open-ended start', async () => {
    const rows = await financialDataService.fetchTransactionsForExport({
      companyId: COMPANY, startDate: '2026-04-01',
    });
    expect(rows.map((r) => r.row_id)).toEqual(['t3']);
  });

  it('honours an open-ended end', async () => {
    const rows = await financialDataService.fetchTransactionsForExport({
      companyId: COMPANY, endDate: '2026-02-01',
    });
    expect(rows.map((r) => r.row_id)).toEqual(['t2']);
  });

  it('returns everything when no window is given', async () => {
    const rows = await financialDataService.fetchTransactionsForExport({ companyId: COMPANY });
    expect(rows).toHaveLength(3);
  });

  it('does not silently drop rows whose date is unparseable', async () => {
    // A row the window cannot be evaluated against must not be dropped as
    // though it were outside the window — in an export that is a missing
    // financial record, not a filtered one.
    Transaction.find.mockResolvedValue([
      { row_id: 'bad', companyId: COMPANY, date: 'not-a-date', amount: 1 },
      { row_id: 'good', companyId: COMPANY, date: '2026-03-01', amount: 2 },
    ]);
    const rows = await financialDataService.fetchTransactionsForExport({
      companyId: COMPANY, startDate: '2026-01-01', endDate: '2026-12-31',
    });
    expect(rows.map((r) => r.row_id).sort()).toEqual(['bad', 'good']);
  });
});

describe('#1185 the whole export path must work end to end', () => {
  // The helpers are only reachable through exportFinancialData, which is what
  // GET /api/v1/export calls. A unit-level fix that leaves this 500ing has not
  // fixed the reported outage.
  ['transactions', 'financial_reports', 'spv_performance'].forEach((exportType) => {
    it(`exportFinancialData('${exportType}', 'json') resolves`, async () => {
      const out = await financialDataService.exportFinancialData(
        { companyId: COMPANY, limit: 100 }, 'json', { userId: 'u1', exportType }
      );
      const parsed = JSON.parse(out);
      expect(parsed.exportType).toBe(exportType);
      expect(Array.isArray(parsed.data)).toBe(true);
      expect(parsed.recordCount).toBe(parsed.data.length);
    });

    it(`exportFinancialData('${exportType}', 'csv') resolves`, async () => {
      const out = await financialDataService.exportFinancialData(
        { companyId: COMPANY, limit: 100 }, 'csv', { userId: 'u1', exportType }
      );
      expect(typeof out).toBe('string');
      expect(out.length).toBeGreaterThan(0);
    });
  });
});

describe('#1185 generateComplianceReport must not read every company', () => {
  // Flagged in the issue's "also noted in passing". `Company.find(query.companyFilter || {})`
  // is the "absent filter = return everything" shape fixed repeatedly
  // (#845/#846/#848/#849/#854/#856). It became reachable the moment the crash
  // above was fixed, so it is fixed in the same change rather than left as a
  // newly-live leak.
  it('scopes to the caller\'s company rather than querying unfiltered', async () => {
    await financialDataService.generateComplianceReport({ companyId: COMPANY });

    expect(Company.find).toHaveBeenCalled();
    const [filter] = Company.find.mock.calls[0];
    expect(filter).toBeDefined();
    expect(JSON.stringify(filter)).not.toBe('{}');
    // The company term must be the one the route resolved from the JWT, not a
    // `companyFilter` the caller could have supplied.
    expect(JSON.stringify(filter)).toContain(COMPANY);
  });

  it('honours an explicit companyFilter when one is supplied', async () => {
    // The parameter exists and is used by the route's platform-role path; this
    // fix must not remove the ability to pass one.
    await financialDataService.generateComplianceReport({ companyFilter: { companyId: 'other-co' } });

    const [filter] = Company.find.mock.calls[0];
    expect(JSON.stringify(filter)).toContain('other-co');
  });

  it('a cross-company report is only reachable deliberately, never by omission', async () => {
    // THE DEFECT. `Company.find(query.companyFilter || {})` made the
    // platform-wide read the DEFAULT for a caller who supplied neither a
    // companyFilter nor a companyId — the "absent filter = return everything"
    // shape. The route (#1069) deliberately omits companyId for a platform
    // operator, so an unscoped read is a legitimate OUTCOME; it must just not
    // be what happens when nothing was specified at all.
    //
    // So: an explicit opt-in still works, and a bare `{}` does not silently
    // become one.
    await financialDataService.generateComplianceReport({ allCompanies: true });
    expect(Company.find).toHaveBeenCalled();

    jest.clearAllMocks();
    Company.find.mockResolvedValue([]);

    await expect(
      financialDataService.generateComplianceReport({})
    ).rejects.toThrow(/scope/i);
    expect(Company.find).not.toHaveBeenCalled();
  });

  it('treats an empty companyFilter as no scope, not as every company', async () => {
    // `{}` is the literal value the old `query.companyFilter || {}` fell back
    // to, so an explicitly-empty object must not be a way back to the
    // platform-wide default.
    await expect(
      financialDataService.generateComplianceReport({ companyFilter: {} })
    ).rejects.toThrow(/scope/i);
    expect(Company.find).not.toHaveBeenCalled();
  });

  it('reads the company id from row_id when there is no _id (#1178)', async () => {
    Company.find.mockResolvedValue([{ row_id: 'rid-1', name: 'AINative' }]);
    const reports = await financialDataService.generateComplianceReport({ companyId: COMPANY });

    expect(reports).toHaveLength(1);
    expect(reports[0].companyId).toBe('rid-1');
    expect(reports[0].companyName).toBe('AINative');
  });
});

describe('#1185 the export route must not let a client ask for every company', () => {
  // `allCompanies` is the flag the route sets after its own isPlatformRole
  // check passes. If it were readable from the query string it would be a
  // one-parameter cross-tenant dump of every company's financials — strictly
  // worse than the bug being fixed. The route builds `query` field by field
  // from named params and never spreads req.query, which is what makes the
  // flag unreachable from outside; this asserts that textually, since the
  // route needs a live app to exercise.
  const routeSource = require('fs').readFileSync(
    require('path').join(__dirname, '../../../routes/v1/financialDataRoutes.js'),
    'utf8'
  );
  const handler = routeSource.slice(routeSource.indexOf("router.get('/export'"));
  const body = handler.slice(0, handler.indexOf('\nrouter.'));

  it('never spreads req.query into the export query object', () => {
    expect(body).not.toMatch(/\.\.\.req\.query/);
  });

  it('does not destructure allCompanies out of req.query', () => {
    const destructure = body.slice(0, body.indexOf('req.query') + 'req.query'.length);
    expect(destructure).not.toMatch(/allCompanies/);
  });

  it('sets allCompanies only in the branch where no company resolved', () => {
    // i.e. behind the isPlatformRole guard, which is the only way
    // targetCompanyId can be absent without a 403 having already been sent.
    expect(body).toMatch(/isPlatformRole/);
    expect(body).toMatch(/query\.allCompanies\s*=\s*true/);
    const assignIdx = body.indexOf('query.allCompanies');
    const guardIdx = body.indexOf('isPlatformRole');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(assignIdx).toBeGreaterThan(guardIdx);
  });
});
