'use strict';

/**
 * Issue #1072 — financialMetricsController's path-param companyId was never
 * compared against the caller.
 *
 * All eight handlers read `companyId` from `req.params` and validated only that
 * it was a well-formed id (`isValidObjectId`) — `req.user` was not referenced
 * in a comparison anywhere in the file. The route gate is
 * `hasPermission('financialReports.view')`, which establishes that the caller
 * may view financial reports, not WHOSE.
 *
 * So any holder of that permission could read another company's profitability,
 * liquidity, solvency, efficiency, growth, valuation and comprehensive metrics,
 * plus the full dashboard, by substituting a different `:companyId` in the URL:
 * revenue, margins, debt ratios and cash position.
 *
 * WHY THE GLOBAL GATE DID NOT COVER THIS, and why that is the load-bearing
 * detail: per #1050, `app.use('/api/v1', verifyCompanyAccess())` reads
 * companyId from the BODY and QUERY only. Express does not populate
 * `req.params` for middleware mounted above the route that declares the param,
 * so a nested `:companyId` route gets nothing from it. These routes are
 * `/companies/:companyId/metrics/...`. The suite below drives the controller
 * directly, which is the same exposure a real request has.
 *
 * Two things found beyond the filing and pinned here:
 *
 *   1. `getFinancialDashboard` had NO validation at all — not even the
 *      `isValidObjectId` check its seven siblings share — so a raw path param
 *      went straight into the query filter.
 *   2. Three of the eight handlers (growth, valuation, comprehensive) are
 *      exported but NOT mounted by financialMetricsRoutes.js. They are covered
 *      anyway, for the #949/#1009 reason: an unscoped handler is a landmine
 *      that detonates when someone wires a route to it without re-auditing the
 *      body.
 *
 * The refusal assertions check that THE DATA LAYER WAS NEVER QUERIED, not just
 * that a 403 came back. A 403 returned after the foreign company's financial
 * reports have already been fetched would still have put that data in process
 * memory and in any logging on the path.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/financialReport', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../../models/Company', () => ({
  findById: jest.fn(),
  findByCompanyId: jest.fn(),
}));

const FinancialReport = require('../../models/financialReport');
const controller = require('../../controllers/v1/financialMetricsController');

// isValidObjectId accepts only UUIDs / 24-hex ObjectIds / prefix_uuid, so the
// fixtures use UUIDs: a business-style id like 'ainative-studio' would be
// rejected as malformed before any handler reached its query, and the
// legitimate-access tests would then pass for the wrong reason. (That the
// validator rejects this platform's REAL companyId format is itself a finding,
// filed separately — see the controller's helper comment.)
const OWN_CO = '11111111-1111-4111-8111-111111111111';
const VICTIM_CO = '22222222-2222-4222-8222-222222222222';

/** Every handler, with a request shape that would otherwise reach the query. */
const HANDLERS = [
  ['calculateProfitabilityMetrics', { period: '2024-Q1' }],
  ['calculateLiquidityMetrics', { period: '2024-Q1' }],
  ['calculateSolvencyMetrics', { period: '2024-Q1' }],
  ['calculateEfficiencyMetrics', { period: '2024-Q1' }],
  // Exported but not mounted — covered per #949/#1009.
  ['calculateGrowthMetrics', { period: '2024-Q1', compareWith: 'previous-year' }],
  ['calculateValuationMetrics', { period: '2024-Q1' }],
  ['calculateComprehensiveMetrics', { period: '2024-Q1' }],
  // No period param, and had no validation of any kind before this fix.
  ['getFinancialDashboard', {}],
];

const MOUNTED = new Set([
  'calculateProfitabilityMetrics',
  'calculateLiquidityMetrics',
  'calculateSolvencyMetrics',
  'calculateEfficiencyMetrics',
  'getFinancialDashboard',
]);

const EMPLOYEE = { userId: 'u-emp', role: 'employee', companyId: OWN_CO };
const ACCOUNTANT = { userId: 'u-acc', role: 'accountant', companyId: OWN_CO };
const FOUNDER = { userId: 'u-fnd', role: 'founder', companyId: OWN_CO };
const ADMIN = { userId: 'u-adm', role: 'admin', companyId: OWN_CO };
const SUPER_ADMIN = { userId: 'u-sa', role: 'super_admin', companyId: OWN_CO };
const SCOPELESS = { userId: 'u-none', role: 'admin', companyId: null };

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = (handler, user, companyId, query = {}) => {
  const res = mkRes();
  return Promise.resolve(
    controller[handler]({ params: { companyId }, query, body: {}, user }, res)
  ).then(() => res);
};

/** A victim report rich enough that a leak would be unmistakable. */
const VICTIM_REPORT = {
  companyId: VICTIM_CO,
  reportingPeriod: '2024-Q1',
  reportType: 'quarterly',
  totalRevenue: 7777777,
  totalExpenses: 3333333,
  netIncome: 4444444,
  revenue: { sales: 7000000, services: 700000, other: 77777 },
  expenses: { salaries: 2000000, marketing: 500000, operations: 800000, other: 33333 },
  assets: { current: { cash: 9999999 } },
};

beforeEach(() => {
  // resetAllMocks, not clearAllMocks: clearAllMocks keeps implementations, so a
  // mockResolvedValue from one test would leak forward and satisfy assertions
  // that never stubbed anything.
  jest.resetAllMocks();
});

describe('Issue #1072 — financialMetrics path-param company scope', () => {
  describe('every handler refuses a foreign :companyId', () => {
    beforeEach(() => {
      // Stubbed to return the victim's data, so a handler that reaches the
      // query would visibly leak rather than merely 404.
      FinancialReport.find.mockResolvedValue([VICTIM_REPORT]);
    });

    it.each(HANDLERS)('%s refuses and never queries', async (handler, query) => {
      const res = await call(handler, EMPLOYEE, VICTIM_CO, query);

      expect(res.statusCode).toBe(403);
      // Decisive: a 403 after the fetch would still have pulled the foreign
      // company's financials into memory and into anything logging on the path.
      expect(FinancialReport.find).not.toHaveBeenCalled();
      expect(FinancialReport.findOne).not.toHaveBeenCalled();
      // And none of the victim's figures may appear in the refusal body.
      expect(JSON.stringify(res.body)).not.toContain('7777777');
      expect(JSON.stringify(res.body)).not.toContain('4444444');
    });

    it.each([
      ['employee', EMPLOYEE],
      ['accountant', ACCOUNTANT],
      ['founder', FOUNDER],
      ['admin', ADMIN],
    ])('refuses %s, since the route gate is a permission not a tenancy check', async (_l, user) => {
      // financialReports.view establishes that the caller may read financial
      // reports — not whose. admin is included because post-#1007/#1008 it is
      // company-scoped; only super_admin crosses tenants.
      const res = await call('calculateProfitabilityMetrics', user, VICTIM_CO, { period: '2024-Q1' });

      expect(res.statusCode).toBe(403);
      expect(FinancialReport.find).not.toHaveBeenCalled();
    });

    it('refuses a scopeless caller rather than matching null against null', async () => {
      const res = await call('calculateProfitabilityMetrics', SCOPELESS, VICTIM_CO, { period: '2024-Q1' });

      expect(res.statusCode).toBe(403);
      expect(FinancialReport.find).not.toHaveBeenCalled();
    });

    it('refuses a scopeless caller even when the param is also empty', async () => {
      // Guards String(undefined) === String(undefined) passing as a match, and
      // the empty-param case reaching the query as an unfiltered read.
      const res = await call('calculateProfitabilityMetrics',
        { userId: 'x', role: 'employee', companyId: null }, '', { period: '2024-Q1' });

      expect([400, 403]).toContain(res.statusCode);
      expect(FinancialReport.find).not.toHaveBeenCalled();
    });

    it('refuses with no req.user at all', async () => {
      const res = await call('calculateProfitabilityMetrics', undefined, VICTIM_CO, { period: '2024-Q1' });

      expect(res.statusCode).toBe(403);
      expect(FinancialReport.find).not.toHaveBeenCalled();
    });
  });

  describe('the scope check precedes the other validations it must not leak around', () => {
    it('refuses a foreign company before the period is even parsed', async () => {
      // A caller probing with a deliberately bad period must not be able to
      // distinguish "your period was wrong" (400) from "not your company"
      // (403) — the latter has to win, or the 400 confirms the company is
      // addressable.
      FinancialReport.find.mockResolvedValue([VICTIM_REPORT]);

      const res = await call('calculateProfitabilityMetrics', EMPLOYEE, VICTIM_CO, { period: 'garbage' });

      expect(res.statusCode).toBe(403);
      expect(FinancialReport.find).not.toHaveBeenCalled();
    });

    it('does not let id FORMAT leak whether a foreign company is addressable', async () => {
      // The scope check deliberately runs BEFORE isValidObjectId, which is the
      // opposite of the usual validate-then-authorize order. isValidObjectId
      // accepts only UUIDs / 24-hex ObjectIds / prefix_uuid — NOT this
      // platform's real companyId format. With validation first, a foreign id
      // the validator disliked answered 400 while a well-formed foreign id
      // answered 403, making other tenants' id FORMATS probeable. Both must
      // now be 403: the answer to "may I see this company?" cannot depend on
      // how that company's identifier is spelled.
      const wellFormed = await call('calculateProfitabilityMetrics', EMPLOYEE,
        VICTIM_CO, { period: '2024-Q1' });
      const oddlyShaped = await call('calculateProfitabilityMetrics', EMPLOYEE,
        '../../etc/passwd', { period: '2024-Q1' });

      expect(wellFormed.statusCode).toBe(403);
      expect(oddlyShaped.statusCode).toBe(403);
      expect(FinancialReport.find).not.toHaveBeenCalled();
    });

    it("still reports 400 for the caller's OWN malformed id", async () => {
      // Scope-first must not swallow genuine input validation: a caller
      // mistyping their own company id should learn that, not get a 403.
      const res = await call('calculateProfitabilityMetrics',
        { userId: 'u', role: 'employee', companyId: 'not-an-object-id' },
        'not-an-object-id', { period: '2024-Q1' });

      expect(res.statusCode).toBe(400);
      expect(FinancialReport.find).not.toHaveBeenCalled();
    });

    it('treats an empty :companyId as a malformed request, not a tenancy question', async () => {
      // Nobody "owns" an empty id, so 403 would misreport the problem. More
      // importantly the real risk is an empty companyId reaching the query
      // filter as an UNSCOPED read (#1033: a missing filter value serialises
      // away and matches every tenant), so this must 400 and never query.
      const res = await call('calculateEfficiencyMetrics', EMPLOYEE, '', { period: '2024-Q1' });

      expect(res.statusCode).toBe(400);
      expect(FinancialReport.find).not.toHaveBeenCalled();
    });

    it('does not let an empty :companyId through for a platform-tier caller either', async () => {
      const res = await call('calculateEfficiencyMetrics', SUPER_ADMIN, '', { period: '2024-Q1' });

      expect(res.statusCode).toBe(400);
      expect(FinancialReport.find).not.toHaveBeenCalled();
    });

    it('getFinancialDashboard now validates the id at all', async () => {
      // This handler previously had NO validation — not even isValidObjectId —
      // so the raw path param went straight into the query filter.
      const res = await call('getFinancialDashboard',
        { userId: 'u', role: 'employee', companyId: 'not-an-object-id' },
        'not-an-object-id', {});

      expect(res.statusCode).toBe(400);
      expect(FinancialReport.find).not.toHaveBeenCalled();
    });
  });

  describe('legitimate access must survive', () => {
    // NOTE on what is asserted here. Not every handler reaches
    // FinancialReport.find: calculateValuationMetrics computes purely from
    // query params and touches no model at all, and
    // calculateComprehensiveMetrics resolves via Company.findById before
    // delegating to its siblings. So the assertion is "the SCOPE gate let this
    // through" (not 403), which is the property under test, rather than a
    // model call two of the eight legitimately never make.
    it.each(HANDLERS)('%s serves the caller its OWN company', async (handler, query) => {
      FinancialReport.find.mockResolvedValue([{ ...VICTIM_REPORT, companyId: OWN_CO }]);
      require('../../models/Company').findById.mockResolvedValue({ _id: OWN_CO, companyId: OWN_CO });

      const res = await call(handler, EMPLOYEE, OWN_CO, query);

      expect(res.statusCode).not.toBe(403);
    });

    it.each(HANDLERS)('%s keeps super_admin platform reach', async (handler, query) => {
      FinancialReport.find.mockResolvedValue([VICTIM_REPORT]);
      require('../../models/Company').findById.mockResolvedValue({ _id: VICTIM_CO, companyId: VICTIM_CO });

      const res = await call(handler, SUPER_ADMIN, VICTIM_CO, query);

      expect(res.statusCode).not.toBe(403);
    });

    it('the four mounted report-backed handlers do reach the data layer', async () => {
      // Keeps the above from passing vacuously: for the handlers that DO query,
      // confirm the scope gate is not silently short-circuiting them.
      for (const h of ['calculateProfitabilityMetrics', 'calculateLiquidityMetrics',
                       'calculateSolvencyMetrics', 'calculateEfficiencyMetrics']) {
        jest.resetAllMocks();
        FinancialReport.find.mockResolvedValue([{ ...VICTIM_REPORT, companyId: OWN_CO }]);

        await call(h, EMPLOYEE, OWN_CO, { period: '2024-Q1' });

        expect(FinancialReport.find).toHaveBeenCalled();
      }
    });

    it('still 404s an authorized request with no data for the period', async () => {
      // The pre-existing "no financial data" response must remain
      // distinguishable from a scope refusal — which is exactly why this
      // controller answers 403 rather than borrowing #1091's 404.
      FinancialReport.find.mockResolvedValue([]);

      const res = await call('calculateProfitabilityMetrics', EMPLOYEE, OWN_CO, { period: '2024-Q1' });

      expect(res.statusCode).toBe(404);
    });
  });

  describe('coverage of the module itself', () => {
    it('guards every exported handler, so a new one cannot be added unguarded', () => {
      // Asserts the fix is complete across the module rather than applied to
      // the handlers an issue happened to name — the recurring failure where a
      // fix patches only the cited example.
      const exported = Object.keys(controller).filter((k) => typeof controller[k] === 'function');
      const covered = HANDLERS.map(([h]) => h);

      expect(exported.sort()).toEqual(covered.sort());
    });

    it('records which handlers are not yet mounted', () => {
      // Documents the #949/#1009 landmine rather than leaving it implicit:
      // these three are fixed despite being currently unreachable.
      const unmounted = HANDLERS.map(([h]) => h).filter((h) => !MOUNTED.has(h));

      expect(unmounted).toEqual([
        'calculateGrowthMetrics',
        'calculateValuationMetrics',
        'calculateComprehensiveMetrics',
      ]);
    });
  });
});
