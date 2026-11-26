'use strict';

/**
 * Issues #1118, #1181, #1191 — four shared-infrastructure controllers gated
 * platform-wide destructive actions behind the company-scoped `admin` role.
 *
 * Per this repo's resolved #1007/#1008 decision, `admin` is a PER-COMPANY role;
 * only `super_admin` is platform-wide (`isPlatformRole`). But every route in
 * `cacheRoutes`, `apiMetricsRoutes`, `monitoringRoutes` and
 * `dataProcessingRoutes` was gated `hasRole(['super_admin', 'admin'])`, and the
 * services behind them carry **no tenant dimension at all** — one process-wide
 * cache, one in-memory metrics store, one shared ETL/batch queue. So any single
 * company's own admin could flush every tenant's cache, wipe every tenant's API
 * metrics, cancel another tenant's running ETL pipeline, or pause the shared
 * batch queue for the entire platform.
 *
 * THE PART THE ISSUES DID NOT CATCH
 *
 * The four in-handler checks were worse than "too permissive" — they were
 * inverted. All four read:
 *
 *     if (req.user.role !== 'admin') return 403;        // cacheController x3
 *     if (!req.user || req.user.role !== 'admin') ...   // apiMetricsController
 *
 * A bare `!==` admits exactly one literal, and `super_admin` is not it. So the
 * genuine platform operator was REFUSED while the company-scoped admin was
 * ADMITTED — precisely backwards. #1181 described this as "redundant with, and
 * no stricter than, the route gate"; it was in fact *mutually exclusive* with
 * the route gate's intent. A test asserting only "admin is denied" would pass
 * against a handler that also denies super_admin, so every denial test below is
 * paired with an allow test for the platform role. That pairing is the point.
 *
 * The bare property read on `req.user.role` would also throw a TypeError on an
 * absent `req.user` (a 500 where a 403 belongs); `isPlatformRole` tolerates it.
 *
 * WHAT STAYS AT `admin`, DELIBERATELY
 *
 * The read-only aggregate GETs — `/cache/stats`, `/metrics/dashboard`,
 * `/monitoring/health` and friends — keep `admin`, which is what #1181 and
 * #1118 both proposed ("shared infra visibility"). They expose no per-tenant
 * row and no enumerable id. The cache *key* routes are the exception and were
 * narrowed: `GET /cache/keys` and `GET /cache/keys/:key` return other tenants'
 * cached payloads by name, which is a cross-tenant data read, not visibility.
 * The last describe block pins that boundary so a later sweep does not
 * "consistently" narrow the harmless GETs or widen the dangerous ones.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const { isPlatformRole } = require('../../middleware/companyScope');
const { hasRole } = require('../../middleware/rbacMiddleware');

const COMPANY_ADMIN = { userId: 'u-admin', role: 'admin', companyId: 'COMP-1118' };
const SUPER_ADMIN = { userId: 'u-super', role: 'super_admin', companyId: 'COMP-OTHER' };
const SUPERADMIN_ALT = { userId: 'u-super2', role: 'superadmin', companyId: null };
const SUPER_MIXED_CASE = { userId: 'u-super3', role: 'Super_Admin', companyId: null };
const FOUNDER = { userId: 'u-f', role: 'founder', companyId: 'COMP-1118' };

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  res.setHeader = jest.fn();
  return res;
};

// ---------------------------------------------------------------------------
// 1. The route gates, exercised through the real hasRole middleware
// ---------------------------------------------------------------------------

/**
 * Read the actual gate a route file declares, rather than asserting against a
 * hand-copied list. If someone widens a gate back to `admin`, this sees it.
 */
const fs = require('fs');
const path = require('path');

const gateFor = (routeFile, method, routePath) => {
  const src = fs.readFileSync(path.join(__dirname, '../../routes/v1', routeFile), 'utf8');
  const line = src.split('\n').find((l) =>
    l.includes(`router.${method}('${routePath}'`));
  if (!line) throw new Error(`route not found: ${method} ${routePath} in ${routeFile}`);
  const m = line.match(/hasRole\((\[[^\]]*\])\)/);
  if (!m) throw new Error(`no hasRole gate on ${method} ${routePath}`);
  // eslint-disable-next-line no-eval
  return eval(m[1]);
};

/** Run the real hasRole middleware for a gate and report whether it passed. */
const gateAdmits = (roles, user) => {
  const res = mkRes();
  let passed = false;
  hasRole(roles)({ user }, res, () => { passed = true; });
  return { passed, statusCode: res.statusCode };
};

const DESTRUCTIVE_ROUTES = [
  // #1118 — shared process-wide cache
  ['cacheRoutes.js', 'post', '/flush'],
  ['cacheRoutes.js', 'post', '/invalidate'],
  ['cacheRoutes.js', 'post', '/warm'],
  ['cacheRoutes.js', 'post', '/keys'],
  ['cacheRoutes.js', 'delete', '/keys/:key'],
  ['cacheRoutes.js', 'get', '/keys'],
  ['cacheRoutes.js', 'get', '/keys/:key'],
  ['cacheRoutes.js', 'get', '/performance-report'],
  // #1181 — shared in-memory metrics store
  ['apiMetricsRoutes.js', 'post', '/reset'],
  // #1118 — monitoring mutations/exports
  ['monitoringRoutes.js', 'post', '/alerts/:alertId/acknowledge'],
  ['monitoringRoutes.js', 'post', '/performance/export'],
  ['monitoringRoutes.js', 'post', '/zerodb/export'],
  ['monitoringRoutes.js', 'post', '/zerodb/reset'],
  // #1191 — shared ETL / batch / stream engine
  ['dataProcessingRoutes.js', 'post', '/etl/run'],
  ['dataProcessingRoutes.js', 'post', '/etl/:pipelineId/cancel'],
  ['dataProcessingRoutes.js', 'post', '/batch/schedule'],
  ['dataProcessingRoutes.js', 'post', '/batch/:jobId/cancel'],
  ['dataProcessingRoutes.js', 'post', '/batch/queue/:action'],
  ['dataProcessingRoutes.js', 'get', '/etl/running'],
  ['dataProcessingRoutes.js', 'get', '/etl/:pipelineId/status'],
  ['dataProcessingRoutes.js', 'get', '/batch/jobs'],
  ['dataProcessingRoutes.js', 'get', '/batch/stats'],
  ['dataProcessingRoutes.js', 'get', '/batch/:jobId/status'],
  ['dataProcessingRoutes.js', 'get', '/stream/metrics'],
  ['dataProcessingRoutes.js', 'get', '/stream/dlq'],
  ['dataProcessingRoutes.js', 'post', '/quality/validate'],
  ['dataProcessingRoutes.js', 'post', '/quality/completeness'],
  ['dataProcessingRoutes.js', 'post', '/quality/anomalies'],
  ['dataProcessingRoutes.js', 'post', '/quality/report'],
  ['dataProcessingRoutes.js', 'post', '/quality/profile'],
];

describe('#1118/#1181/#1191 platform-wide routes refuse a company-scoped admin', () => {
  test.each(DESTRUCTIVE_ROUTES)('%s %s %s is not reachable by `admin`', (file, method, route) => {
    const roles = gateFor(file, method, route);
    expect(roles).not.toContain('admin');
    expect(gateAdmits(roles, COMPANY_ADMIN).passed).toBe(false);
    expect(gateAdmits(roles, COMPANY_ADMIN).statusCode).toBe(403);
  });

  test.each(DESTRUCTIVE_ROUTES)('%s %s %s IS reachable by super_admin', (file, method, route) => {
    const roles = gateFor(file, method, route);
    // The inverse half. Narrowing a gate is only correct if the platform
    // operator still gets through — otherwise this is a lockout, not a fix.
    expect(gateAdmits(roles, SUPER_ADMIN).passed).toBe(true);
  });

  test('every narrowed gate also admits the alternate `superadmin` spelling', () => {
    // hasRole defers to isPlatformRole for the platform tier (#1252), so the
    // no-underscore spelling must work wherever super_admin does.
    for (const [file, method, route] of DESTRUCTIVE_ROUTES) {
      const roles = gateFor(file, method, route);
      expect(gateAdmits(roles, SUPERADMIN_ALT).passed).toBe(true);
      expect(gateAdmits(roles, SUPER_MIXED_CASE).passed).toBe(true);
    }
  });

  test('a founder is refused everywhere, as before', () => {
    for (const [file, method, route] of DESTRUCTIVE_ROUTES) {
      expect(gateAdmits(gateFor(file, method, route), FOUNDER).passed).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. The inverted in-handler checks
// ---------------------------------------------------------------------------

jest.mock('../../services/cacheService', () => ({
  flush: jest.fn(),
  getStats: jest.fn(() => ({ hits: 1 })),
  del: jest.fn(),
  keys: jest.fn(() => []),
}));
jest.mock('../../services/queryCacheService', () => ({
  warmCache: jest.fn(async () => ({ warmed: 0 })),
  getStats: jest.fn(() => ({})),
  invalidatePattern: jest.fn(() => 0),
}));
jest.mock('../../services/databaseMetricsService', () => ({
  generatePerformanceReport: jest.fn(async () => ({ ok: true })),
  getMetrics: jest.fn(() => ({})),
  getHealthStatus: jest.fn(() => ({})),
}));

describe('#1118 cacheController in-handler gates were inverted', () => {
  const cacheController = require('../../controllers/cacheController');
  const cacheService = require('../../services/cacheService');

  beforeEach(() => jest.clearAllMocks());

  test('flush refuses a company admin and does not touch the shared cache', async () => {
    const res = mkRes();
    await cacheController.flush({ user: COMPANY_ADMIN, body: {}, query: {} }, res);

    expect(res.statusCode).toBe(403);
    // The assertion that matters: the side effect did not happen.
    expect(cacheService.flush).not.toHaveBeenCalled();
  });

  test('flush ADMITS super_admin — the half the bare `!==` broke', async () => {
    const res = mkRes();
    await cacheController.flush({ user: SUPER_ADMIN, body: {}, query: {} }, res);

    expect(res.statusCode).toBe(200);
    expect(cacheService.flush).toHaveBeenCalled();
  });

  test('flush admits the mixed-case platform spelling', async () => {
    const res = mkRes();
    await cacheController.flush({ user: SUPER_MIXED_CASE, body: {}, query: {} }, res);
    expect(res.statusCode).toBe(200);
  });

  test('flush answers 403, not a 500, when there is no user at all', async () => {
    // The old `req.user.role` read threw a TypeError here.
    const res = mkRes();
    await cacheController.flush({ body: {}, query: {} }, res);
    expect(res.statusCode).toBe(403);
    expect(cacheService.flush).not.toHaveBeenCalled();
  });

  test('warmCache refuses a company admin but admits super_admin', async () => {
    const denied = mkRes();
    await cacheController.warmCache({ user: COMPANY_ADMIN, body: { queries: [] }, query: {} }, denied);
    expect(denied.statusCode).toBe(403);

    const allowed = mkRes();
    await cacheController.warmCache({ user: SUPER_ADMIN, body: { queries: [] }, query: {} }, allowed);
    expect(allowed.statusCode).not.toBe(403);
  });

  test('generatePerformanceReport refuses a company admin but admits super_admin', async () => {
    const denied = mkRes();
    await cacheController.generatePerformanceReport({ user: COMPANY_ADMIN, body: {}, query: {} }, denied);
    expect(denied.statusCode).toBe(403);

    const allowed = mkRes();
    await cacheController.generatePerformanceReport({ user: SUPER_ADMIN, body: {}, query: {} }, allowed);
    expect(allowed.statusCode).not.toBe(403);
  });
});

describe('#1181 apiMetricsController.resetMetrics was inverted too', () => {
  // The module exports the CLASS; routes/v1/apiMetricsRoutes.js does
  // `new ApiMetricsController()`. Instantiate it the same way and swap in a
  // spy service, so the handler under test is the real prototype method.
  const ApiMetricsController = require('../../controllers/apiMetricsController');

  const mkCtl = () => {
    const svc = { reset: jest.fn(), clearEndpoint: jest.fn() };
    const ctl = new ApiMetricsController();
    ctl.metricsService = svc;
    return { ctl, svc };
  };

  test('a company admin cannot wipe every tenant\'s metrics', async () => {
    const { ctl, svc } = mkCtl();
    const res = mkRes();
    await ctl.resetMetrics({ user: COMPANY_ADMIN, body: {} }, res);

    expect(res.statusCode).toBe(403);
    expect(svc.reset).not.toHaveBeenCalled();
    expect(svc.clearEndpoint).not.toHaveBeenCalled();
  });

  test('super_admin CAN reset — previously refused by the bare `!== admin`', async () => {
    const { ctl, svc } = mkCtl();
    const res = mkRes();
    await ctl.resetMetrics({ user: SUPER_ADMIN, body: {} }, res);

    expect(res.statusCode).toBe(200);
    expect(svc.reset).toHaveBeenCalled();
  });

  test('the selective clearEndpoint path is gated identically', async () => {
    const { ctl, svc } = mkCtl();
    const res = mkRes();
    await ctl.resetMetrics({ user: COMPANY_ADMIN, body: { endpoint: '/api/v1/stakeholders' } }, res);

    expect(res.statusCode).toBe(403);
    expect(svc.clearEndpoint).not.toHaveBeenCalled();
  });

  test('no user yields 403 rather than a thrown TypeError', async () => {
    const { ctl, svc } = mkCtl();
    const res = mkRes();
    await ctl.resetMetrics({ body: {} }, res);

    expect(res.statusCode).toBe(403);
    expect(svc.reset).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 3. The boundary: what deliberately stays at `admin`
// ---------------------------------------------------------------------------

describe('#1118/#1181 read-only infra visibility deliberately stays at admin', () => {
  const VISIBILITY_ROUTES = [
    ['cacheRoutes.js', 'get', '/stats'],
    ['cacheRoutes.js', 'get', '/query-stats'],
    ['cacheRoutes.js', 'get', '/metrics'],
    ['cacheRoutes.js', 'get', '/health'],
    ['apiMetricsRoutes.js', 'get', '/dashboard'],
    ['apiMetricsRoutes.js', 'get', '/report'],
    ['apiMetricsRoutes.js', 'get', '/errors'],
    ['apiMetricsRoutes.js', 'get', '/throughput'],
    ['apiMetricsRoutes.js', 'get', '/slowest'],
    ['apiMetricsRoutes.js', 'get', '/health'],
    ['monitoringRoutes.js', 'get', '/health'],
    ['monitoringRoutes.js', 'get', '/summary'],
    ['monitoringRoutes.js', 'get', '/alerts'],
    ['monitoringRoutes.js', 'get', '/metrics/system'],
  ];

  test.each(VISIBILITY_ROUTES)('%s %s %s still admits admin', (file, method, route) => {
    // These expose aggregate counters with no per-tenant row and no enumerable
    // id. Both issues proposed leaving them; narrowing them would be a
    // regression in operator usability with no security gain.
    expect(gateAdmits(gateFor(file, method, route), COMPANY_ADMIN).passed).toBe(true);
  });

  test('cache KEY reads are not treated as mere visibility', () => {
    // The exception. `GET /cache/keys/:key` returns another tenant's cached
    // payload by name — a cross-tenant data read, so it narrowed.
    for (const route of ['/keys', '/keys/:key']) {
      expect(gateAdmits(gateFor('cacheRoutes.js', 'get', route), COMPANY_ADMIN).passed).toBe(false);
    }
  });

  test('isPlatformRole remains the single definition of the platform tier', () => {
    expect(isPlatformRole('super_admin')).toBe(true);
    expect(isPlatformRole('superadmin')).toBe(true);
    expect(isPlatformRole('Super_Admin')).toBe(true);
    expect(isPlatformRole('admin')).toBe(false);
    expect(isPlatformRole('founder')).toBe(false);
    expect(isPlatformRole(undefined)).toBe(false);
    expect(isPlatformRole(null)).toBe(false);
  });
});
