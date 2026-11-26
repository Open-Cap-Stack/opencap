/**
 * Regression tests for #849, #850, #852, #854, #856, #857, #858 —
 * cross-tenant list leaks.
 *
 * Same family as #832/#834/#845-#848. Each handler applied its company filter
 * only when the CALLER supplied `companyId` as a query param, leaving an
 * unconstrained query when it was absent — or, for the investor database,
 * hardcoded one tenant's id outright.
 *
 * All were reachable by a self-registered account: `founder` is the default
 * role, it satisfies these routes' gates, and the token carries
 * `companyId: null` (#851).
 *
 * #849 is the most severe — `GET /users` returned the entire platform's user
 * directory. #852 is the odd one out: not a falsy fallback but a hardcoded
 * 'ainative-studio', on a route with no role gate at all.
 *
 * The invariant: a caller with no company scope reads nothing, and the filter
 * is never built from the query param alone.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../models/User', () => ({ find: jest.fn(), findById: jest.fn() }));
jest.mock('../../../models/Task', () => ({ find: jest.fn() }));
jest.mock('../../../models/FundraisingModel', () => ({ find: jest.fn() }));
jest.mock('../../../models/SPVAsset', () => ({ find: jest.fn() }));
jest.mock('../../../models/ValuationPartner', () => ({ find: jest.fn() }));
jest.mock('../../../models/KYCVerification', () => ({ find: jest.fn() }));
jest.mock('../../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));

const User = require('../../../models/User');
const Task = require('../../../models/Task');
const FundraisingModel = require('../../../models/FundraisingModel');
const SPVAsset = require('../../../models/SPVAsset');
const ValuationPartner = require('../../../models/ValuationPartner');
const KYCVerification = require('../../../models/KYCVerification');
const zerodbService = require('../../../services/zerodbService');

const userController = require('../../../controllers/userController');
const taskController = require('../../../controllers/taskController');
const fundraiseModelController = require('../../../controllers/fundraiseModelController');
const spvAssetController = require('../../../controllers/SPVasset');
const valuationPartnerController = require('../../../controllers/valuationPartnerController');
const kycController = require('../../../controllers/kycController');
const investorDatabaseController = require('../../../controllers/investorDatabaseController');
const securityIssuanceController = require('../../../controllers/securityIssuanceController');

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

const UNSCOPED_USERS = [
  ['self-registered founder, companyId null', { userId: 'u1', role: 'founder', companyId: null }],
  ['user with undefined companyId', { userId: 'u1', role: 'founder' }],
  ['user with empty-string companyId', { userId: 'u1', role: 'founder', companyId: '' }],
  ['no user object at all', undefined],
];

const scoped = { userId: 'u1', role: 'founder', companyId: 'comp-1' };
const req = (user, query = {}) => ({ user, query, params: {}, body: {} });

describe('list endpoints must never query unscoped', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.find.mockResolvedValue([]);
    Task.find.mockResolvedValue([]);
    FundraisingModel.find.mockResolvedValue([]);
    SPVAsset.find.mockResolvedValue([]);
    ValuationPartner.find.mockResolvedValue([]);
    KYCVerification.find.mockResolvedValue([]);
    zerodbService.queryTable.mockResolvedValue({ data: [], total: 0 });
  });

  // Each entry: label, handler, the mock that must not be called, issue ref.
  const cases = [
    ['#849 getAllUsers', () => userController.getAllUsers, () => User.find],
    ['#856 getTasks', () => taskController.getTasks, () => Task.find],
    ['#854 getModels', () => fundraiseModelController.getModels, () => FundraisingModel.find],
    ['#858 getSPVAssets', () => spvAssetController.getSPVAssets, () => SPVAsset.find],
    ['#850 listPendingVerifications', () => kycController.listPendingVerifications, () => KYCVerification.find],
    ['#852 listInvestors', () => investorDatabaseController.listInvestors, () => zerodbService.queryTable],
    ['#852 countInvestors', () => investorDatabaseController.countInvestors, () => zerodbService.queryTable],
    ['#858 getAllSecurityIssuances', () => securityIssuanceController.getAllSecurityIssuances, () => zerodbService.queryTable],
  ];

  describe.each(cases)('%s', (_label, getHandler, getMock) => {
    it.each(UNSCOPED_USERS)('issues no query for a %s', async (_l, user) => {
      const res = makeRes();
      await getHandler()(req(user), res);

      expect(res.status).toHaveBeenCalledWith(200);
      // The strong assertion: nothing was read, so nothing could leak.
      expect(getMock()).not.toHaveBeenCalled();
    });
  });

  describe('scoped callers still get their own data', () => {
    it('#849 getAllUsers filters by the caller company', async () => {
      await userController.getAllUsers(req(scoped), makeRes());
      expect(User.find.mock.calls[0][0]).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });

    it('#849 ignores a cross-company override from a non-admin caller', async () => {
      await userController.getAllUsers(req(scoped, { companyId: 'victim-co' }), makeRes());
      expect(User.find.mock.calls[0][0].companyId).toBe('comp-1');
    });

    it('#856 getTasks filters by the caller company', async () => {
      await taskController.getTasks(req(scoped), makeRes());
      expect(Task.find.mock.calls[0][0]).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });

    it('#854 getModels filters by the caller company', async () => {
      await fundraiseModelController.getModels(req(scoped), makeRes());
      expect(FundraisingModel.find.mock.calls[0][0]).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });

    it('#858 getSPVAssets filters by the caller company', async () => {
      await spvAssetController.getSPVAssets(req(scoped), makeRes());
      expect(SPVAsset.find.mock.calls[0][0]).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });

    it('#852 listInvestors uses the caller company, never a hardcoded tenant', async () => {
      await investorDatabaseController.listInvestors(req(scoped), makeRes());
      const filter = zerodbService.queryTable.mock.calls[0][1].filter;
      expect(filter.companyId).toBe('comp-1');
      expect(filter.companyId).not.toBe('ainative-studio');
    });

    it('#858 getAllSecurityIssuances filters by the caller company', async () => {
      await securityIssuanceController.getAllSecurityIssuances(req(scoped), makeRes());
      expect(zerodbService.queryTable.mock.calls[0][1].filter).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });
  });

  describe('#857 getPartners', () => {
    // Unlike the rest of this family, companyId: null is legitimate here —
    // those are platform-wide partners available to every company. Only the
    // unscoped fallback is the bug.
    it('returns only global partners for an unscoped caller', async () => {
      await valuationPartnerController.getPartners(req({ userId: 'u1', role: 'founder' }), makeRes());

      for (const call of ValuationPartner.find.mock.calls) {
        expect(call[0].companyId).toBeNull();
      }
    });

    it('never runs an unconstrained find', async () => {
      await valuationPartnerController.getPartners(req(scoped), makeRes());

      expect(ValuationPartner.find).toHaveBeenCalled();
      for (const call of ValuationPartner.find.mock.calls) {
        // Every query must constrain companyId — to the caller's company or
        // to null for the genuinely global ones. Never absent.
        expect(Object.prototype.hasOwnProperty.call(call[0], 'companyId')).toBe(true);
      }
    });

    it('includes both the caller company and global partners when scoped', async () => {
      await valuationPartnerController.getPartners(req(scoped), makeRes());

      const scopes = ValuationPartner.find.mock.calls.map((c) => c[0].companyId);
      expect(scopes).toContain('comp-1');
      expect(scopes).toContain(null);
    });
  });
});
