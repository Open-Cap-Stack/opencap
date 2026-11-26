/**
 * Regression tests for issue #927
 *
 * The four /company/:companyId/* routes on subscriptionTierController took the
 * company from the path and passed it straight to featureGatingService with no
 * comparison against req.user.companyId:
 *
 *   GET /subscription-tiers/company/:companyId/feature/:featureName
 *   GET /subscription-tiers/company/:companyId/limit/:limitName
 *   GET /subscription-tiers/company/:companyId/upgrades
 *   GET /subscription-tiers/company/:companyId/limits
 *
 * Their hasRole list is the widest in the codebase — it includes 'investor',
 * 'employee' AND 'client', the lowest-privilege authenticated roles — so ANY
 * authenticated user could read another company's subscription tier, feature
 * entitlements, usage against limits, and available upgrade paths by
 * substituting the id. No id guessing beyond knowing a company id.
 *
 * Two of those four are commercially sensitive rather than merely private:
 * usage-against-limit reveals how close a competitor is to outgrowing their
 * plan, and the upgrade-options response enumerates what they are not paying
 * for.
 *
 * This controller uses zerodbService directly and never databaseAdapter, so
 * unlike several other open ownership issues it is unaffected by #1023's
 * model/table mismatch — the fix here is fully verifiable today.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn().mockResolvedValue({ data: [] }),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn()
}));

jest.mock('../../services/featureGatingService', () => ({
  canAccessFeature: jest.fn(),
  checkLimit: jest.fn(),
  getUpgradeOptions: jest.fn(),
  getUsageLimits: jest.fn()
}));

const controller = require('../../controllers/subscriptionTierController');
const featureGatingService = require('../../services/featureGatingService');

const OWN = 'company-own';
const VICTIM = 'company-victim';

// Every non-admin role the routes admit, including the three lowest-privilege
// ones that make this issue severe. 'admin' is deliberately excluded: the
// shared helpers currently treat it as platform-wide and whether that is
// correct is an open product decision (#1008), so these cases must not bake in
// either answer.
const NON_ADMIN_ROLES = [
  'founder',
  'accountant',
  'manager',
  'service_provider',
  'investor',
  'employee',
  'client'
];

// Values distinctive enough that a leak is caught by content, not just by
// whether the service was called.
const VICTIM_TIER = 'enterprise-victim-plan';
const VICTIM_USAGE = 9814;

const makeRes = () => {
  const json = jest.fn();
  return { status: jest.fn().mockReturnValue({ json }), json };
};

const req = (role, { params = {}, query = {}, companyId = OWN } = {}) => ({
  params,
  query,
  body: {},
  user: companyId
    ? { userId: 'u', _id: 'u', role, companyId }
    : { userId: 'u', _id: 'u', role }
});

const sent = (res) =>
  JSON.stringify([
    res.json.mock.calls,
    res.status.mock.results.map((r) => r.value && r.value.json && r.value.json.mock.calls)
  ]);

describe('subscriptionTier /company/:companyId routes are scoped (#927)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    featureGatingService.canAccessFeature.mockResolvedValue({
      allowed: true,
      tier: VICTIM_TIER
    });
    featureGatingService.checkLimit.mockResolvedValue({
      withinLimit: false,
      currentUsage: VICTIM_USAGE,
      limit: 10000
    });
    featureGatingService.getUpgradeOptions.mockResolvedValue([
      { tier: VICTIM_TIER, price: 99999 }
    ]);
    featureGatingService.getUsageLimits.mockResolvedValue({
      tier: VICTIM_TIER,
      stakeholders: VICTIM_USAGE
    });
  });

  const cases = [
    {
      name: 'checkFeatureAccess',
      run: (q, s) => controller.checkFeatureAccess(q, s),
      params: { featureName: 'advanced_reporting' },
      svc: () => featureGatingService.canAccessFeature
    },
    {
      name: 'checkUsageLimit',
      run: (q, s) => controller.checkUsageLimit(q, s),
      params: { limitName: 'stakeholders' },
      svc: () => featureGatingService.checkLimit
    },
    {
      name: 'getUpgradeOptions',
      run: (q, s) => controller.getUpgradeOptions(q, s),
      svc: () => featureGatingService.getUpgradeOptions
    },
    {
      name: 'getCompanyLimits',
      run: (q, s) => controller.getCompanyLimits(q, s),
      svc: () => featureGatingService.getUsageLimits
    }
  ];

  describe.each(cases)('$name', ({ run, params = {}, svc }) => {
    it.each(NON_ADMIN_ROLES)('refuses a %s asking about another company', async (role) => {
      const res = makeRes();
      await run(req(role, { params: { companyId: VICTIM, ...params } }), res);

      expect(res.status).toHaveBeenCalledWith(403);
      // The service must never be consulted with the victim's company.
      expect(svc()).not.toHaveBeenCalled();
    });

    it.each(NON_ADMIN_ROLES)("never leaks the victim's plan data to a %s", async (role) => {
      const res = makeRes();
      await run(req(role, { params: { companyId: VICTIM, ...params } }), res);

      expect(sent(res)).not.toContain(VICTIM_TIER);
      expect(sent(res)).not.toContain(String(VICTIM_USAGE));
    });

    it('serves a caller asking about their own company', async () => {
      const res = makeRes();
      await run(req('employee', { params: { companyId: OWN, ...params } }), res);

      expect(res.status).not.toHaveBeenCalledWith(403);
      expect(svc()).toHaveBeenCalled();
    });

    it('serves super_admin across companies', async () => {
      const res = makeRes();
      await run(req('super_admin', { params: { companyId: VICTIM, ...params } }), res);

      expect(res.status).not.toHaveBeenCalledWith(403);
      expect(svc()).toHaveBeenCalled();
    });

    it('refuses a caller with no company scope rather than defaulting open', async () => {
      const res = makeRes();
      await run(req('investor', { params: { companyId: VICTIM, ...params }, companyId: null }), res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(svc()).not.toHaveBeenCalled();
    });

    it('still answers 400 for a missing companyId rather than 403', async () => {
      // The scope check is about which company may be asked about, not whether
      // the request is well-formed; reordering would change the contract for
      // every malformed request.
      const res = makeRes();
      await run(req('employee', { params: { ...params } }), res);

      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  it('the lowest-privilege roles are genuinely covered, not just the elevated ones', () => {
    // Guards against someone trimming the role table above to the usual
    // founder/manager pair — the severity of this issue comes specifically
    // from investor/employee/client being on the route's hasRole list.
    expect(NON_ADMIN_ROLES).toEqual(expect.arrayContaining(['investor', 'employee', 'client']));
  });
});
