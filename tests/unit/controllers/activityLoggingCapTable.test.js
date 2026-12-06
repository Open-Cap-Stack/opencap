/**
 * Activity logging — cap-table controller wiring (Issue #2229)
 *
 * Wave-2 verification for the activity-log foundation shipped in #2237. The
 * mutation controllers in the cap-table group must call
 * activityLogService.logActivityFromReq AFTER a successful create/update/delete,
 * and must NOT call it on a validation-error/4xx/5xx path.
 *
 * The service is mocked so these tests assert the controllers' contract with it
 * (right activity type, called once, only on success) without touching ZeroDB.
 */

// Mock the activity-log service everywhere it is required.
jest.mock('../../../services/activityLogService', () => ({
  logActivityFromReq: jest.fn().mockResolvedValue({ activityId: 'act_test' }),
  logActivity: jest.fn().mockResolvedValue({ activityId: 'act_test' }),
}));

// --- model / dependency mocks -------------------------------------------------
jest.mock('../../../models/Stakeholder');
jest.mock('../../../services/stakeholderReferenceGuard', () => ({
  findReferences: jest.fn().mockResolvedValue({ blocked: false, references: [], unreadable: false }),
}));
jest.mock('../../../services/databaseAdapter');
jest.mock('../../../services/zerodbService');
jest.mock('../../../models/SAFE', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  updateOne: jest.fn(),
  findOneAndDelete: jest.fn(),
  canTransitionTo: jest.fn(),
  transitionTo: jest.fn(),
  getTotalFundedAmount: jest.fn(),
  getPendingConversion: jest.fn(),
}));
jest.mock('../../../models/SignatureRequest', () => ({ create: jest.fn() }));
jest.mock('../../../models/SAFEConversion');
jest.mock('../../../services/safeConversionService');
// securityIssuanceController destructures SECURITY_TYPES / EXEMPTION_TYPES /
// US_STATE_CODES from this model, so keep the real enum exports (the SAFE
// controller only needs find/findOne, which we add as spies).
jest.mock('../../../models/SecurityIssuance', () => {
  const actual = jest.requireActual('../../../models/SecurityIssuance');
  return { ...actual, find: jest.fn(), findOne: jest.fn() };
});

const { logActivityFromReq } = require('../../../services/activityLogService');
const Stakeholder = require('../../../models/Stakeholder');
const databaseAdapter = require('../../../services/databaseAdapter');
const zerodbService = require('../../../services/zerodbService');
const SAFE = require('../../../models/SAFE');

const stakeholderController = require('../../../controllers/stakeholderController');
const shareClassController = require('../../../controllers/shareClassController');
const securityIssuanceController = require('../../../controllers/securityIssuanceController');
const safeController = require('../../../controllers/safeController');

function makeReqRes(overrides = {}) {
  const req = {
    body: {},
    params: {},
    query: {},
    // super_admin keeps the tenancy helpers from short-circuiting to a 403 and
    // lets an admin target the body companyId where a handler reads it.
    user: { userId: 'user_1', _id: 'user_1', companyId: 'company_1', role: 'super_admin', email: 'dev@x.io' },
    ip: '127.0.0.1',
    get: jest.fn().mockReturnValue('jest'),
    ...overrides,
  };
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return { req, res };
}

describe('Issue #2229: activity logging on cap-table mutations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('stakeholderController', () => {
    it('logs StakeholderCreated once after a successful create', async () => {
      const { req, res } = makeReqRes();
      req.body = { name: 'Jane Doe', email: 'jane@example.com', role: 'founder', companyId: 'company_1' };
      Stakeholder.create.mockResolvedValue({ stakeholderId: 'STK-1', name: 'Jane Doe' });

      await stakeholderController.createStakeholder(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(logActivityFromReq).toHaveBeenCalledTimes(1);
      const [, payload] = logActivityFromReq.mock.calls[0];
      expect(payload.activityType).toBe('StakeholderCreated');
      expect(payload.changesMade).toContain('Jane Doe');
      expect(payload.relatedObjects).toContain('STK-1');
    });

    it('does NOT log when create fails validation (400)', async () => {
      const { req, res } = makeReqRes();
      req.body = { email: 'jane@example.com', role: 'founder' }; // missing name

      await stakeholderController.createStakeholder(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(Stakeholder.create).not.toHaveBeenCalled();
      expect(logActivityFromReq).not.toHaveBeenCalled();
    });

    it('logs StakeholderDeleted once after a successful delete', async () => {
      const { req, res } = makeReqRes();
      req.params = { id: 'STK-1' };
      const existing = { stakeholderId: 'STK-1', row_id: 'row_1', name: 'Jane Doe', companyId: 'company_1' };
      Stakeholder.findById.mockResolvedValue(existing);
      Stakeholder.findOneAndDelete.mockResolvedValue(existing);

      await stakeholderController.deleteStakeholderById(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(logActivityFromReq).toHaveBeenCalledTimes(1);
      expect(logActivityFromReq.mock.calls[0][1].activityType).toBe('StakeholderDeleted');
    });

    it('does NOT log when delete target is not found (404)', async () => {
      const { req, res } = makeReqRes();
      req.params = { id: 'missing' };
      Stakeholder.findById.mockResolvedValue(null);
      Stakeholder.findOne.mockResolvedValue(null);

      await stakeholderController.deleteStakeholderById(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(logActivityFromReq).not.toHaveBeenCalled();
    });
  });

  describe('shareClassController', () => {
    it('logs ShareClassUpdate once after a successful create', async () => {
      const { req, res } = makeReqRes();
      req.body = { name: 'Common Stock', classType: 'common' };
      databaseAdapter.create.mockResolvedValue({ shareClassId: 'SC-1', name: 'Common Stock' });

      await shareClassController.createShareClass(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(logActivityFromReq).toHaveBeenCalledTimes(1);
      const [, payload] = logActivityFromReq.mock.calls[0];
      expect(payload.activityType).toBe('ShareClassUpdate');
      expect(payload.changesMade).toContain('Common Stock');
    });

    it('does NOT log when create fails validation (400)', async () => {
      const { req, res } = makeReqRes();
      req.body = {}; // missing name

      await shareClassController.createShareClass(req, res);

      expect(databaseAdapter.create).not.toHaveBeenCalled();
      expect(logActivityFromReq).not.toHaveBeenCalled();
    });
  });

  describe('securityIssuanceController', () => {
    it('logs SecurityIssued once after a successful create', async () => {
      const { req, res } = makeReqRes();
      req.body = {
        securityType: 'common',
        stakeholderId: 'STK-1',
        numberOfShares: 1000,
        issuanceDate: '2026-01-01',
      };
      zerodbService.insertRow.mockResolvedValue({
        data: [{ row_id: 'row_iss_1', row_data: { issuanceId: 'ISS-1', securityType: 'common_stock' } }],
      });

      await securityIssuanceController.createSecurityIssuance(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(logActivityFromReq).toHaveBeenCalledTimes(1);
      expect(logActivityFromReq.mock.calls[0][1].activityType).toBe('SecurityIssued');
    });

    it('does NOT log when create fails validation (400)', async () => {
      const { req, res } = makeReqRes();
      req.body = { securityType: 'common' }; // missing required fields

      await securityIssuanceController.createSecurityIssuance(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
      expect(logActivityFromReq).not.toHaveBeenCalled();
    });
  });

  describe('safeController', () => {
    it('logs SAFEUpdate once after a successful create', async () => {
      const { req, res } = makeReqRes();
      req.body = { investorName: 'Seed Fund LLC', investmentAmount: 50000 };
      SAFE.create.mockResolvedValue({ safeId: 'SAFE-1', investorName: 'Seed Fund LLC' });

      await safeController.createSAFE(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(logActivityFromReq).toHaveBeenCalledTimes(1);
      const [, payload] = logActivityFromReq.mock.calls[0];
      expect(payload.activityType).toBe('SAFEUpdate');
      expect(payload.changesMade).toContain('Seed Fund LLC');
      expect(payload.relatedObjects).toContain('SAFE-1');
    });

    it('does NOT log when create fails (model throws)', async () => {
      const { req, res } = makeReqRes();
      req.body = { investorName: 'Seed Fund LLC' };
      SAFE.create.mockRejectedValue(new Error('validation failed'));

      await safeController.createSAFE(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(logActivityFromReq).not.toHaveBeenCalled();
    });
  });
});
