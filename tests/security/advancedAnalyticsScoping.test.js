/**
 * Regression tests for issue #1019.
 *
 * READ THIS BEFORE JUDGING SEVERITY. These routes already sit behind a global
 * `app.use('/api/v1', verifyCompanyAccess())` (app.js:719) which reads
 * `req.params.companyId` (middleware/companyAuth.js:16) and 403s on mismatch.
 * Neither `/analytics` nor `/fundraising` is on its skip-list. So for the
 * thirteen handlers taking a singular `companyId`, cross-tenant access was
 * ALREADY blocked for investor/employee/client/founder/manager/accountant/
 * service_provider — the issue's "any authenticated user can read any other
 * company's cap table" is not reachable today, and the controller checks added
 * alongside these tests are defence in depth.
 *
 * THE ONE GENUINELY EXPLOITABLE HANDLER IS batchGetMetrics.
 *
 * It takes `companyIds` — PLURAL — and extractRequestCompanyId reads only the
 * singular key:
 *
 *   req.body?.companyId || req.params?.companyId || req.query?.companyId || null
 *
 * So a body of `{ companyIds: ['victim-a','victim-b'], metric: '...' }`
 * resolves to null, the global gate takes its "no company in the request"
 * branch, and the call is allowed. POST /api/v1/analytics/batch-metrics is
 * gated hasRole([...,'manager']), so a manager could read metrics for an
 * arbitrary list of companies. That is the same field-name asymmetry as #1001:
 * a shared resolver is only as good as the key names it knows about.
 *
 * `admin` is treated as company-scoped here, per #1007/#1008 — rbacMiddleware
 * reserves platform:manage_tenants to super_admin alone. Only super_admin and
 * superadmin are exempt.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/advancedAnalyticsService', () => ({
  getCapTableSummary: jest.fn().mockResolvedValue({ shares: 1 }),
  getDilutionAnalysis: jest.fn().mockResolvedValue({}),
  getInvestmentTrends: jest.fn().mockResolvedValue({}),
  getStakeholderInsights: jest.fn().mockResolvedValue({}),
  getDocumentAnalytics: jest.fn().mockResolvedValue({}),
  getPredictiveInsights: jest.fn().mockResolvedValue({}),
  predictInvestmentOutcome: jest.fn().mockResolvedValue({}),
  getTimeSeriesAnalysis: jest.fn().mockResolvedValue({}),
  getStakeholderCohorts: jest.fn().mockResolvedValue({}),
  generateCustomReport: jest.fn().mockResolvedValue({}),
  forecastRevenue: jest.fn().mockResolvedValue({}),
  findSimilarPerformingCompanies: jest.fn().mockResolvedValue({}),
  storeAnalyticsSnapshot: jest.fn().mockResolvedValue({}),
  batchGetMetrics: jest.fn().mockResolvedValue({ metrics: [] })
}));

const controller = require('../../controllers/advancedAnalyticsController');
const service = require('../../services/advancedAnalyticsService');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

// Every non-platform role these routes admit. `admin` is INCLUDED, because
// #1007/#1008 decided it is company-scoped — it must be refused like the rest.
const SCOPED_ROLES = ['admin', 'founder', 'manager', 'accountant', 'service_provider'];

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis()
});

const req = (role, { params = {}, body = {}, query = {}, companyId = OWN } = {}) => ({
  params,
  body,
  query,
  user: companyId
    ? { _id: 'u', userId: 'u', id: 'u', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', role }
});

describe('batchGetMetrics — the plural key the global gate cannot see (#1019)', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(SCOPED_ROLES)('refuses a %s listing another company', async (role) => {
    const res = makeRes();
    await controller.batchGetMetrics(
      req(role, { body: { companyIds: [VICTIM], metric: 'valuation' } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(service.batchGetMetrics).not.toHaveBeenCalled();
  });

  it('refuses a list that MIXES the caller\'s own company with a foreign one', async () => {
    // The shape an attacker would actually send: hide the victim behind a
    // legitimate id so a naive "does it contain my company" check passes.
    const res = makeRes();
    await controller.batchGetMetrics(
      req('manager', { body: { companyIds: [OWN, VICTIM], metric: 'valuation' } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(service.batchGetMetrics).not.toHaveBeenCalled();
  });

  it('allows a list entirely within the caller\'s own company', async () => {
    await controller.batchGetMetrics(
      req('manager', { body: { companyIds: [OWN], metric: 'valuation' } }),
      makeRes()
    );

    expect(service.batchGetMetrics).toHaveBeenCalledWith([OWN], 'valuation');
  });

  it('refuses a caller with no company scope rather than allowing the list', async () => {
    const res = makeRes();
    await controller.batchGetMetrics(
      req('manager', { body: { companyIds: [VICTIM], metric: 'v' }, companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(service.batchGetMetrics).not.toHaveBeenCalled();
  });

  it('still allows super_admin to batch across companies', async () => {
    await controller.batchGetMetrics(
      req('super_admin', { body: { companyIds: [OWN, VICTIM], metric: 'v' }, companyId: null }),
      makeRes()
    );

    expect(service.batchGetMetrics).toHaveBeenCalled();
  });

  it('still answers 400 for a malformed body rather than 403', async () => {
    // The scope check is about which companies may be asked about, not whether
    // the request is well-formed.
    const res = makeRes();
    await controller.batchGetMetrics(req('manager', { body: {} }), res);

    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('the thirteen singular-companyId handlers (#1019, defence in depth)', () => {
  beforeEach(() => jest.clearAllMocks());

  // Each entry: handler name, where the company arrives, and the service fn
  // that must not be reached.
  const cases = [
    ['getCapTableSummary', 'params', 'getCapTableSummary'],
    ['getDilutionAnalysis', 'body', 'getDilutionAnalysis'],
    ['getInvestmentTrends', 'params', 'getInvestmentTrends'],
    ['getStakeholderInsights', 'params', 'getStakeholderInsights'],
    ['getDocumentAnalytics', 'params', 'getDocumentAnalytics'],
    ['getPredictiveInsights', 'body', 'getPredictiveInsights'],
    ['predictInvestmentOutcome', 'body', 'predictInvestmentOutcome'],
    ['getTimeSeriesAnalysis', 'params', 'getTimeSeriesAnalysis'],
    ['getStakeholderCohorts', 'params', 'getStakeholderCohorts'],
    ['generateCustomReport', 'body', 'generateCustomReport'],
    ['forecastRevenue', 'params', 'forecastRevenue'],
    ['findSimilarCompanies', 'params', 'findSimilarPerformingCompanies'],
    ['storeAnalyticsSnapshot', 'body', 'storeAnalyticsSnapshot']
  ];

  describe.each(cases)('%s (company from req.%s)', (handler, source, svcFn) => {
    const build = (role, companyId, scope) => {
      const payload = { companyId, newInvestment: 1, investmentScenario: {}, reportConfig: {}, analyticsData: {} };
      return source === 'params'
        ? req(role, { params: { companyId }, companyId: scope })
        : req(role, { body: payload, companyId: scope });
    };

    it.each(SCOPED_ROLES)('refuses a %s naming another company', async (role) => {
      const res = makeRes();
      await controller[handler](build(role, VICTIM, OWN), res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(service[svcFn]).not.toHaveBeenCalled();
    });

    it('serves the caller for their own company', async () => {
      await controller[handler](build('manager', OWN, OWN), makeRes());

      expect(service[svcFn]).toHaveBeenCalled();
    });

    it('serves super_admin across companies', async () => {
      await controller[handler](build('super_admin', VICTIM, null), makeRes());

      expect(service[svcFn]).toHaveBeenCalled();
    });
  });
});

describe('the gate asymmetry itself, recorded so it is not re-introduced', () => {
  it('extractRequestCompanyId reads only the singular key', () => {
    // Reproduces middleware/companyAuth.js:16 exactly. This is why
    // batchGetMetrics needed its own check while the other thirteen were
    // already covered by the global gate — and why any future handler taking
    // the company under another name (company_id, companyIds, a differently
    // named path param) will also be uncovered.
    const extract = (r) =>
      r.body?.companyId || r.params?.companyId || r.query?.companyId || null;

    expect(extract({ body: { companyId: OWN } })).toBe(OWN);
    expect(extract({ params: { companyId: OWN } })).toBe(OWN);
    expect(extract({ body: { companyIds: [OWN, VICTIM] } })).toBeNull();
    expect(extract({ body: { company_id: OWN } })).toBeNull();
  });
});
