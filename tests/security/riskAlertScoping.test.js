/**
 * Regression tests for issues #1011 and #1017.
 *
 * SEVERITY CONTEXT, so these are not mistaken for a critical cross-tenant hole:
 * both controllers take the company as a singular `companyId` from params or
 * body, and `app.js:719` applies a global `verifyCompanyAccess()` to all of
 * `/api/v1` which reads exactly those keys and 403s on mismatch. Neither
 * router is on its skip-list. So the "no company-ownership check anywhere"
 * reading in both issues is accurate about the controllers and wrong about the
 * reachable impact — those handlers were already protected for every role
 * except `admin` (which is #1007/#1008's decision, claimed elsewhere).
 *
 * THE ONE GENUINELY EXPLOITABLE HANDLER IS resolveAlert, and no issue names it.
 *
 * `POST /api/v1/risk/alerts/:alertId/resolve` carries NO company field at all —
 * not in params, not in body, not in query. So extractRequestCompanyId
 * (middleware/companyAuth.js:16) resolves null, the global gate takes its
 * "no company in the request" branch and allows the call, and the service
 * wrote straight to the alert by id. That is a cross-tenant WRITE: resolving
 * another company's risk alert, which suppresses a genuine signal for them.
 *
 * This is the same class as #1019's batchGetMetrics, found the same way: in
 * both reports the named handlers were already covered and the real bug was a
 * handler whose company the shared resolver cannot see. Twice now, which is
 * why the pattern is worth a test that states it rather than just a fix.
 *
 * The fix lives in the SERVICE, not only the controller — any other caller of
 * resolveAlert() would bypass a controller-only guard. That is #973's lesson,
 * where I closed an issue having guarded the controller and left the service
 * open, and it was correctly re-opened.
 */

process.env.SKIP_DB_SETUP = 'true';

const { PLATFORM_SCOPE } = require('../../middleware/companyScope');

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  create: jest.fn(),
  count: jest.fn().mockResolvedValue(0)
}));

const service = require('../../services/riskAssessmentService');
const databaseAdapter = require('../../services/databaseAdapter');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

describe('riskAssessmentService.resolveAlert is company-scoped (#1011)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ alertId: 'AL-1', status: 'resolved' });
  });

  it("refuses to resolve another company's alert", async () => {
    databaseAdapter.findById.mockResolvedValue({ alertId: 'AL-VICTIM', companyId: VICTIM });

    await expect(service.resolveAlert('AL-VICTIM', { notes: 'x' }, OWN)).rejects.toThrow(
      'Alert not found'
    );
    // The write must not happen — a status code alone would not show this.
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('answers not-found rather than forbidden, so ids cannot be enumerated', async () => {
    // A distinguishable 403 would confirm the alert exists at another tenant.
    databaseAdapter.findById.mockResolvedValue({ alertId: 'AL-VICTIM', companyId: VICTIM });

    await expect(service.resolveAlert('AL-VICTIM', {}, OWN)).rejects.toThrow('Alert not found');

    databaseAdapter.findById.mockResolvedValue(null);
    await expect(service.resolveAlert('AL-NOSUCH', {}, OWN)).rejects.toThrow('Alert not found');
  });

  it("resolves the caller's own alert", async () => {
    databaseAdapter.findById.mockResolvedValue({ alertId: 'AL-OWN', companyId: OWN });

    const result = await service.resolveAlert('AL-OWN', { notes: 'handled' }, OWN);

    expect(result).toBeDefined();
    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('still allows a platform caller to resolve any alert, via the sentinel', async () => {
    // Narrowing access is the goal, not breaking platform administration.
    //
    // Issue #1060 CHANGED THE CONVENTION here, deliberately. This used to pass
    // `null`, and the service guarded with `if (companyId)` — so `null` meant
    // "platform caller" AND "argument omitted" AND "caller has no company",
    // three different things collapsed into one falsy value. Any new caller
    // that simply did not know to pass a third argument therefore inherited
    // platform-level access silently.
    //
    // Platform access is now an explicit Symbol, so it stays expressible while
    // omission becomes refusable. A Symbol specifically because no companyId,
    // JSON payload or env var can produce one by accident.
    databaseAdapter.findById.mockResolvedValue({ alertId: 'AL-VICTIM', companyId: VICTIM });

    await service.resolveAlert('AL-VICTIM', {}, PLATFORM_SCOPE);

    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('REFUSES a caller that omits the scope argument entirely (#1060)', async () => {
    // The gap the convention change closes: previously this resolved another
    // company's alert with no error at all.
    databaseAdapter.findById.mockResolvedValue({ alertId: 'AL-VICTIM', companyId: VICTIM });

    await expect(service.resolveAlert('AL-VICTIM', {})).rejects.toThrow();

    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('still refuses a missing alertId outright', async () => {
    await expect(service.resolveAlert('', {}, OWN)).rejects.toThrow('Alert ID is required');
    expect(databaseAdapter.findById).not.toHaveBeenCalled();
  });
});

describe('riskAssessmentController.resolveAlert refuses a scopeless caller (#1011)', () => {
  let controller;
  let svc;

  beforeAll(() => {
    jest.resetModules();
    svc = {
      getRiskScore: jest.fn().mockResolvedValue({}),
      calculateRiskScore: jest.fn().mockResolvedValue({}),
      getAnomalies: jest.fn().mockResolvedValue({}),
      detectAnomalies: jest.fn().mockResolvedValue({}),
      createAlert: jest.fn().mockResolvedValue({}),
      getAlerts: jest.fn().mockResolvedValue({}),
      resolveAlert: jest.fn().mockResolvedValue({}),
      getRiskSummary: jest.fn().mockResolvedValue({})
    };
    jest.doMock('../../services/riskAssessmentService', () => svc);
    controller = require('../../controllers/riskAssessmentController');
  });

  const makeRes = () => ({
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  });

  beforeEach(() => jest.clearAllMocks());

  it('refuses a non-platform caller with no company of their own', async () => {
    // Without this the controller would pass `undefined` downstream, and the
    // service only enforces when it receives a concrete company — so the
    // check would silently not happen. Pinning is not refusing (#1030).
    const res = makeRes();
    await controller.resolveAlert(
      { params: { alertId: 'AL-1' }, body: {}, query: {}, user: { userId: 'u', role: 'manager' } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(svc.resolveAlert).not.toHaveBeenCalled();
  });

  it('passes the caller\'s company down for a scoped caller', async () => {
    await controller.resolveAlert(
      {
        params: { alertId: 'AL-1' },
        body: {},
        query: {},
        user: { userId: 'u', role: 'manager', companyId: OWN }
      },
      makeRes()
    );

    expect(svc.resolveAlert).toHaveBeenCalledWith('AL-1', expect.any(Object), OWN);
  });

  it('passes the explicit sentinel for a platform caller, preserving cross-company resolution', async () => {
    await controller.resolveAlert(
      {
        params: { alertId: 'AL-1' },
        body: {},
        query: {},
        user: { userId: 'u', role: 'super_admin' }
      },
      makeRes()
    );

    // #1060: the sentinel, not null — see the service-level test above for why.
    expect(svc.resolveAlert).toHaveBeenCalledWith('AL-1', expect.any(Object), PLATFORM_SCOPE);
  });

  it('still answers 400 for a missing alertId rather than 403', async () => {
    const res = makeRes();
    await controller.resolveAlert(
      { params: {}, body: {}, query: {}, user: { userId: 'u', role: 'manager' } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('the gate blind spot, recorded as an executable fact', () => {
  it('extractRequestCompanyId sees nothing in a resolveAlert request', () => {
    // Reproduces middleware/companyAuth.js:16. This is why resolveAlert was
    // reachable while its sibling handlers were not, and why any future
    // handler keyed only on a record id needs its own check.
    const extract = (r) =>
      r.body?.companyId || r.params?.companyId || r.query?.companyId || null;

    expect(extract({ params: { alertId: 'AL-1' }, body: {}, query: {} })).toBeNull();
    expect(extract({ params: { companyId: OWN } })).toBe(OWN);
  });
});
