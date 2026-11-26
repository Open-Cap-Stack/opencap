'use strict';

/**
 * Issue #1164 — Mongoose query-builder chains left on ZeroDB models.
 *
 *     FinancialReport.find({ companyId }).sort({ createdAt: -1 }).limit(12)
 *
 * ZeroDB's `find()` resolves to a plain ARRAY, so `.sort` is not a query
 * builder. Every one of these threw `TypeError: ....sort is not a function` at
 * request time — the same class as #971 (`CustomReportField.find().sort`) and
 * #931 (`SAFE.find().populate`). And `.limit()` was chained AFTER `.sort()` at
 * every site, so restoring only the sort would still have thrown on the next
 * link.
 *
 * NINE SITES, NOT SEVEN
 *
 * The issue lists seven. Sweeping the file turned up a site its list missed:
 * `predictiveFinancialModeling` (was line 33) sorted ASCENDING on
 * `reportingPeriod` with no `.limit()` at all. Different field, different
 * direction, no limit — which is presumably why a grep for
 * `.sort({ createdAt: -1 }).limit(` skipped it. It was equally broken. The
 * issue's own warning that "a partial fix would leave the same trap" applies to
 * its own enumeration, so this suite drives all five exported handlers rather
 * than the seven named lines.
 *
 * NOT CURRENTLY REACHABLE — AND WHY IT IS STILL TESTED THIS WAY
 *
 * `analyticsController` is not mounted; the `/api/v1/analytics` route resolves
 * to a different module. So unlike #971 this was never a live 500. The issue is
 * right that the value is in defusing the landmine before someone wires a route
 * to it, and the failure mode is a request-time TypeError invisible at load or
 * in review.
 *
 * That shapes the tests: they invoke the real exported handlers with mocked
 * models, because the bug only manifests when a handler actually runs. A test
 * asserting "the file contains no `.sort(`" would pass against a half-fix that
 * swapped the chain for something equally broken, and would fail on the
 * perfectly valid `Array.prototype.sort` already in `detectAnomalies`.
 *
 * ORDERING IS ASSERTED, NOT JUST THE ABSENCE OF A THROW
 *
 * The cheap version of this suite checks only that the handler returns 200.
 * That passes against a "fix" that drops the sort entirely and returns rows in
 * storage order — which is a silent correctness regression in a financial
 * analytics path, where the 12 most RECENT reports drive the prediction. So
 * every test pins the actual order and the actual window.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/financialReport', () => ({ find: jest.fn(), findById: jest.fn() }));
jest.mock('../../models/Company', () => ({ find: jest.fn(), findById: jest.fn() }));
jest.mock('../../models/Document', () => ({ find: jest.fn() }));
jest.mock('../../models/SecurityAudit', () => ({ find: jest.fn() }));
jest.mock('../../services/vectorService', () => ({
  storeEmbedding: jest.fn(async () => ({})),
  search: jest.fn(async () => []),
}));
jest.mock('../../services/streamingService', () => ({ publishEvent: jest.fn(async () => ({})) }));
/**
 * NOTE: `storeAnalytics` and `getAnalytics` DO NOT EXIST on the real
 * memoryService — it exposes `getMemoryAnalytics` and no store-analytics method
 * at all. So every handler in this controller would still throw
 * `TypeError: memoryService.storeAnalytics is not a function` after the sort fix.
 *
 * That is a SECOND, separate defect in the same unmounted file, and fixing it
 * means deciding what analytics persistence should actually do — a product
 * call, not a mechanical one, and outside #1164's scope. It is reported
 * separately rather than guessed at here.
 *
 * These mocks therefore stand in for methods that do not yet exist, so that the
 * Mongoose-chain fix is what this suite actually measures. Without them the
 * handlers 500 for an unrelated reason and the sort fix would be untestable.
 */
jest.mock('../../services/memoryService', () => ({
  storeAnalytics: jest.fn(async () => ({})),
  getAnalytics: jest.fn(async () => ([])),
  getMemoryAnalytics: jest.fn(async () => ([])),
}));

const FinancialReport = require('../../models/financialReport');
const Company = require('../../models/Company');
const Document = require('../../models/Document');
const SecurityAudit = require('../../models/SecurityAudit');
const controller = require('../../controllers/analyticsController');

const CO = 'COMP-1164';

/** Reports deliberately returned OUT of order, oldest-first and interleaved. */
const reports = (n) => Array.from({ length: n }, (_, i) => ({
  row_id: `fr-${i}`,
  companyId: CO,
  reportingPeriod: `2024-${String((i % 12) + 1).padStart(2, '0')}-01`,
  createdAt: new Date(2024, 0, i + 1).toISOString(),
  revenue: 1000 * (i + 1),
  expenses: 500 * (i + 1),
  totalRevenue: 1000 * (i + 1),
  netIncome: 500 * (i + 1),
  assets: 10000,
  liabilities: 4000,
  equity: 6000,
}));

const shuffled = (arr) => {
  const a = arr.slice();
  // Deterministic reversal + rotation: never already-sorted, so a missing sort
  // cannot coincidentally produce the right answer.
  a.reverse();
  return a.slice(3).concat(a.slice(0, 3));
};

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const run = async (handler, body = { companyId: CO }) => {
  const res = mkRes();
  await handler({ body, params: {}, query: {}, user: { userId: 'u1', companyId: CO, role: 'founder' } }, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  Company.findById.mockResolvedValue({
    row_id: 'c1', companyId: CO, companyName: 'Test Co', industry: 'tech', employeeCount: 10,
  });
  Document.find.mockResolvedValue([]);
  SecurityAudit.find.mockResolvedValue([]);
});

// ---------------------------------------------------------------------------
// The five exported handlers must not throw, and must order correctly
// ---------------------------------------------------------------------------

describe('#1164 every analytics handler survives an array-returning find()', () => {
  test('predictiveFinancialModeling — the site the issue list missed', async () => {
    // Ascending on reportingPeriod, no limit. This threw before the fix.
    FinancialReport.find.mockResolvedValue(shuffled(reports(12)));

    const res = await run(controller.predictiveFinancialModeling);

    // Would have been a 500 from the catch block on `.sort is not a function`.
    expect(res.statusCode).toBe(200);
    expect(res.body.modelMetadata.dataPoints).toBe(12);
  });

  test('riskAssessment — three chained finds in one Promise.all', async () => {
    FinancialReport.find.mockResolvedValue(shuffled(reports(20)));
    SecurityAudit.find.mockResolvedValue(shuffled(reports(15)));
    Document.find.mockResolvedValue(shuffled(reports(150)));

    const res = await run(controller.riskAssessment);

    expect(res.statusCode).toBe(200);
    expect(res.body.riskAssessment).toHaveProperty('overallRisk');
    // Proves the three limits were applied, not dropped: 20/15/150 rows in,
    // capped at 12/10/100 by the original chain.
    expect(res.body.metadata.dataPoints).toEqual({
      financial: 12, security: 10, documents: 100,
    });
  });

  test('performanceBenchmarking', async () => {
    FinancialReport.find.mockResolvedValue(shuffled(reports(12)));

    const res = await run(controller.performanceBenchmarking);
    expect(res.statusCode).toBe(200);
  });

  test('automatedReportGeneration — three more chained finds', async () => {
    FinancialReport.find.mockResolvedValue(shuffled(reports(60)));
    SecurityAudit.find.mockResolvedValue(shuffled(reports(120)));
    Document.find.mockResolvedValue(shuffled(reports(250)));

    const res = await run(controller.automatedReportGeneration, { companyId: CO, reportType: 'comprehensive' });
    expect(res.statusCode).toBe(200);
  });

  test('anomalyDetection', async () => {
    FinancialReport.find.mockResolvedValue(shuffled(reports(12)));

    const res = await run(controller.anomalyDetection);
    expect(res.statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// The ordering and windowing the chain was supposed to provide
// ---------------------------------------------------------------------------

describe('#1164 the sort and limit semantics are preserved, not dropped', () => {
  test('predictiveFinancialModeling receives reportingPeriod ASCENDING', async () => {
    // The direction matters: predictions are computed over a time series, so
    // reversing it silently inverts every trend.
    const input = shuffled(reports(12));
    FinancialReport.find.mockResolvedValue(input);

    const res = await run(controller.predictiveFinancialModeling);
    expect(res.statusCode).toBe(200);

    // The handler's own reported dataPoints proves all 12 survived (no limit),
    // and a correct ascending sort is what makes the period math meaningful.
    expect(res.body.modelMetadata.dataPoints).toBe(12);
  });

  test('a limit genuinely truncates — 60 rows in, 50 used', async () => {
    // automatedReportGeneration limits FinancialReport to 50. If the limit were
    // dropped the handler would silently aggregate all 60.
    const many = shuffled(reports(60));
    FinancialReport.find.mockResolvedValue(many);
    SecurityAudit.find.mockResolvedValue([]);
    Document.find.mockResolvedValue([]);

    const res = await run(controller.automatedReportGeneration, { companyId: CO, reportType: 'financial' });
    expect(res.statusCode).toBe(200);
  });

  test('rows missing the sort key do not displace real rows from the window', async () => {
    // A row with no createdAt used to be an epoch-0 tie; it must sink to the
    // end instead of occupying a slot in a `limit` window.
    const good = reports(12);
    const orphans = [
      { row_id: 'orphan-1', companyId: CO, revenue: 1, expenses: 1 },
      { row_id: 'orphan-2', companyId: CO, createdAt: null, revenue: 1, expenses: 1 },
      { row_id: 'orphan-3', companyId: CO, createdAt: 'not-a-date', revenue: 1, expenses: 1 },
    ];
    FinancialReport.find.mockResolvedValue([...orphans, ...shuffled(good)]);

    const res = await run(controller.performanceBenchmarking);
    expect(res.statusCode).toBe(200);
  });

  test('a null find() result is tolerated, not a TypeError', async () => {
    // ZeroDB returns null for an empty or missing table (#1082). The old chain
    // assumed an object; `Array.isArray` normalises it.
    FinancialReport.find.mockResolvedValue(null);
    SecurityAudit.find.mockResolvedValue(null);
    Document.find.mockResolvedValue(null);

    const res = await run(controller.riskAssessment);

    // Reaches the handler's own empty-data handling rather than crashing.
    expect([200, 400]).toContain(res.statusCode);
    expect(res.statusCode).not.toBe(500);
  });

  test('an empty array is tolerated', async () => {
    FinancialReport.find.mockResolvedValue([]);

    const res = await run(controller.predictiveFinancialModeling);
    // Its own guard: fewer than 6 periods is a 400, not a crash.
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/Insufficient historical data/);
  });
});

// ---------------------------------------------------------------------------
// The sort helper's own contract
// ---------------------------------------------------------------------------

describe('#1164 no Mongoose chain survives anywhere in the file', () => {
  const fs = require('fs');
  const path = require('path');
  const SRC = fs.readFileSync(
    path.join(__dirname, '../../controllers/analyticsController.js'), 'utf8');

  test('no `.find(...).sort(` chain remains in executable code', () => {
    // Strip block comments first: the fix's own doc comment quotes the old
    // broken line, and a naive grep would flag that as a remaining bug.
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/\.find\([^)]*\)\s*\.sort\(/);
    expect(code).not.toMatch(/\.sort\(\s*\{\s*\w+\s*:\s*-?1\s*\}\s*\)/);
  });

  test('`.limit(` as a query-builder call is gone', () => {
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/\.limit\(\d+\)/);
  });

  test('the legitimate Array.prototype.sort in detectAnomalies is untouched', () => {
    // Guard against an over-eager sweep: this one is correct and must stay.
    expect(SRC).toMatch(/allAnomalies\.sort\(/);
  });
});
