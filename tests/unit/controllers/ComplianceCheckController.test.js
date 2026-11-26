/**
 * ComplianceCheck Controller Unit Tests
 * Issue #20: Migrate remaining controllers to ZeroDB (Batch 1)
 * TDD Red Phase: Tests written before migration
 */
process.env.SKIP_DB_SETUP = 'true';

// Mock must be before any requires
jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findOneAndDelete: jest.fn(),
  aggregate: jest.fn()
}));

const httpMocks = require('node-mocks-http');
const complianceCheckController = require('../../../controllers/ComplianceCheck');
const databaseAdapter = require('../../../services/databaseAdapter');

// Issue #1203: this suite drove the handlers with NO req.user at all, so a
// create path that read `req.user?.companyId || req.body.companyId` — i.e. that
// let the body name the tenant — passed every test here. The fixture now
// carries the authenticated, company-scoped caller that any mounted route would
// supply.
//
// (This controller is dead code — no route file requires it, see the fix
// comment in controllers/ComplianceCheck.js and the assertion in
// tests/security/companyIdFallbackSweep.test.js. Its tests are kept working
// rather than deleted, because #1012 proposes deciding the file's fate
// separately and a red suite would obscure that decision.)
const TEST_COMPANY = 'ainative-studio';

describe('ComplianceCheck Controller', () => {
  let req, res;

  beforeEach(() => {
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    req.user = {
      userId: 'u-1',
      _id: 'u-1',
      role: 'admin',
      companyId: TEST_COMPANY,
    };
    jest.clearAllMocks();
  });

  describe('createComplianceCheck', () => {
    const validComplianceData = {
      CheckID: 'CHECK001',
      SPVID: 'SPV001',
      RegulationType: 'SEC',
      Status: 'Passed',
      Details: 'Compliance check passed successfully',
      Timestamp: '2024-01-15T10:00:00Z',
      LastCheckedBy: 'admin123'
    };

    it('should create a compliance check successfully', async () => {
      req.body = validComplianceData;
      const mockSavedCheck = { _id: 'check123', ...validComplianceData };
      databaseAdapter.create.mockResolvedValue(mockSavedCheck);

      await complianceCheckController.createComplianceCheck(req, res);

      expect(databaseAdapter.create).toHaveBeenCalledWith('ComplianceCheck', expect.objectContaining({
        CheckID: 'CHECK001',
        SPVID: 'SPV001',
        RegulationType: 'SEC'
      }));
      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res._getData())).toEqual(mockSavedCheck);
    });

    it('should return 400 when CheckID is missing', async () => {
      req.body = { ...validComplianceData, CheckID: undefined };

      await complianceCheckController.createComplianceCheck(req, res);

      expect(res.statusCode).toBe(400);
      const response = JSON.parse(res._getData());
      expect(response).toHaveProperty('message', 'Failed to create compliance check');
      expect(response.error).toContain('CheckID');
    });

    it('should return 400 when SPVID is missing', async () => {
      req.body = { ...validComplianceData, SPVID: undefined };

      await complianceCheckController.createComplianceCheck(req, res);

      expect(res.statusCode).toBe(400);
      const response = JSON.parse(res._getData());
      expect(response.error).toContain('SPVID');
    });

    it('should return 400 when multiple fields are missing', async () => {
      req.body = { CheckID: 'CHECK001' };

      await complianceCheckController.createComplianceCheck(req, res);

      expect(res.statusCode).toBe(400);
      const response = JSON.parse(res._getData());
      expect(response).toHaveProperty('message', 'Failed to create compliance check');
    });

    it('should return 500 on database error', async () => {
      req.body = validComplianceData;
      databaseAdapter.create.mockRejectedValue(new Error('Database error'));

      await complianceCheckController.createComplianceCheck(req, res);

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Failed to create compliance check');
    });
  });

  describe('getComplianceChecks', () => {
    // Issue #1203: this asserted `find('ComplianceCheck', {})` — an UNSCOPED
    // query returning every tenant's rows. That assertion only held because
    // the fixture supplied no req.user, so the handler's
    // `if (companyId) query.companyId = companyId` took its falsy branch and
    // dropped the filter entirely — the #845/#846/#848/#849
    // "absent filter means all tenants" shape, pinned in place by a test
    // asserting the buggy output.
    //
    // With a company-scoped caller the filter is applied, which is the correct
    // behaviour and what this now asserts. The handler's falsy-fallback is
    // still wrong for a scopeless caller; it is left alone because this whole
    // file is unreachable (see the fix comment in
    // controllers/ComplianceCheck.js) and #1012 proposes deleting it. Noted
    // rather than fixed, so the dead-code decision stays separable.
    it('scopes the query to the caller\'s company', async () => {
      const mockChecks = [
        { _id: 'check1', CheckID: 'CHECK001', Status: 'Passed' },
        { _id: 'check2', CheckID: 'CHECK002', Status: 'Failed' }
      ];
      databaseAdapter.find.mockResolvedValue(mockChecks);

      await complianceCheckController.getComplianceChecks(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('ComplianceCheck', {
        companyId: TEST_COMPANY
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual({ complianceChecks: mockChecks });
    });

    it('should return empty array when no checks exist', async () => {
      databaseAdapter.find.mockResolvedValue([]);

      await complianceCheckController.getComplianceChecks(req, res);

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual({ complianceChecks: [] });
    });

    it('should return 500 on database error', async () => {
      databaseAdapter.find.mockRejectedValue(new Error('Database error'));

      await complianceCheckController.getComplianceChecks(req, res);

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Failed to retrieve compliance checks');
    });
  });

  describe('deleteComplianceCheck', () => {
    it('should delete compliance check successfully', async () => {
      req.params = { id: 'check123' };
      const mockDeletedCheck = { _id: 'check123', CheckID: 'CHECK001' };
      databaseAdapter.findByIdAndDelete.mockResolvedValue(mockDeletedCheck);

      await complianceCheckController.deleteComplianceCheck(req, res);

      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('ComplianceCheck', 'check123');
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Compliance check deleted');
    });

    it('should return 404 when compliance check not found', async () => {
      req.params = { id: 'nonexistent' };
      databaseAdapter.findByIdAndDelete.mockResolvedValue(null);

      await complianceCheckController.deleteComplianceCheck(req, res);

      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Compliance check not found');
    });

    it('should return 500 on database error', async () => {
      req.params = { id: 'check123' };
      databaseAdapter.findByIdAndDelete.mockRejectedValue(new Error('Database error'));

      await complianceCheckController.deleteComplianceCheck(req, res);

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Failed to delete compliance check');
    });
  });
});
