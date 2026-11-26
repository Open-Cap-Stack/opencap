/**
 * SecurityIssuance Controller Test Suite
 * Issue #76: Implement Security Issuances Register
 *
 * Tests for the SecurityIssuance API controller including:
 * - CRUD operations
 * - Compliance checking
 * - State filing management
 * - Deadline tracking
 */

const zerodbService = require('../../../services/zerodbService');

// Mock ZeroDB service
jest.mock('../../../services/zerodbService');

// Import controller after mocking
const securityIssuanceController = require('../../../controllers/securityIssuanceController');

describe('SecurityIssuance Controller', () => {
  let mockReq;
  let mockRes;

  beforeEach(() => {
    jest.clearAllMocks();

    // Requests reaching this controller are always authenticated and
    // company-scoped. Without a companyId the list handler now correctly
    // returns nothing rather than querying every company (#858).
    mockReq = {
      body: {},
      params: {},
      query: {},
      user: { userId: 'test-user', role: 'admin', companyId: 'COMP-001' }
    };

    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };

    // Reset ZeroDB service mocks
    zerodbService.insertRow = jest.fn();
    zerodbService.queryTable = jest.fn();
    zerodbService.updateRows = jest.fn();
    zerodbService.deleteRows = jest.fn();
  });

  describe('createSecurityIssuance', () => {
    const validIssuanceData = {
      issuanceId: 'ISS-2024-001',
      companyId: 'COMP-001',
      securityType: 'common_stock',
      shareClassId: 'SC-001',
      stakeholderId: 'STK-001',
      numberOfShares: 10000,
      pricePerShare: 1.50,
      issuanceDate: '2024-01-15',
      exemptionType: 'rule_701',
      status: 'issued'
    };

    it('should create a new security issuance successfully', async () => {
      mockReq.body = validIssuanceData;

      const mockCreatedIssuance = {
        id: 'zerodb-id-123',
        ...validIssuanceData,
        createdAt: new Date().toISOString()
      };

      zerodbService.insertRow.mockResolvedValue({
        rows: [mockCreatedIssuance]
      });

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'security_issuances',
        expect.objectContaining({
          issuanceId: 'ISS-2024-001',
          companyId: 'COMP-001',
          securityType: 'common_stock'
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: mockCreatedIssuance
      });
    });

    it('derives a real issuanceId when the caller omits it (#814 — the real frontend form never sends one)', async () => {
      const { issuanceId, ...incompleteData } = validIssuanceData;
      mockReq.body = incompleteData;

      zerodbService.insertRow.mockResolvedValue({ rows: [{ ...incompleteData }] });

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'security_issuances',
        expect.objectContaining({ issuanceId: expect.stringMatching(/^ISS-/) })
      );
    });

    it('derives companyId from req.user when the caller omits it (#814 — the real frontend form never sends one)', async () => {
      const { companyId, ...incompleteData } = validIssuanceData;
      mockReq.body = incompleteData;
      mockReq.user = { companyId: 'COMP-FROM-SESSION' };

      zerodbService.insertRow.mockResolvedValue({ rows: [{ ...incompleteData }] });

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'security_issuances',
        expect.objectContaining({ companyId: 'COMP-FROM-SESSION' })
      );
    });

    it('still 400s when a genuinely required field (stakeholderId) is missing, listing only the real gap', async () => {
      const { stakeholderId, ...incompleteData } = validIssuanceData;
      mockReq.body = incompleteData;

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Missing required fields: stakeholderId'
      });
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });

    it('accepts the real production form payload shape (shares/issuedDate/short type labels, no pricePerShare) — issue #814', async () => {
      mockReq.body = {
        name: 'QA TEST security',
        securityType: 'option',
        shares: 1000,
        status: 'active',
        issuedDate: '2026-11-25',
        stakeholderId: 'STK-001',
        notes: ''
      };
      mockReq.user = { companyId: 'COMP-001' };

      zerodbService.insertRow.mockResolvedValue({ rows: [{ id: 'x' }] });

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'security_issuances',
        expect.objectContaining({
          securityType: 'option',
          numberOfShares: 1000,
          issuanceDate: '2026-11-25',
          pricePerShare: 0,
          companyId: 'COMP-001'
        })
      );
    });

    it('normalizes short securityType labels (common/preferred/convertible) to the canonical enum — issue #814', async () => {
      mockReq.body = { ...validIssuanceData, securityType: 'common' };
      delete mockReq.body.issuanceId;

      zerodbService.insertRow.mockResolvedValue({ rows: [{ id: 'x' }] });

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'security_issuances',
        expect.objectContaining({ securityType: 'common_stock' })
      );
    });

    it('should return 400 when securityType is invalid', async () => {
      mockReq.body = { ...validIssuanceData, securityType: 'invalid_type' };

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: expect.stringContaining('Invalid security type')
      });
    });

    it('should return 400 when numberOfShares is negative', async () => {
      mockReq.body = { ...validIssuanceData, numberOfShares: -100 };

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: expect.stringContaining('Number of shares must be positive')
      });
    });

    it('should return 400 when pricePerShare is negative', async () => {
      mockReq.body = { ...validIssuanceData, pricePerShare: -1.50 };

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: expect.stringContaining('Price per share must be non-negative')
      });
    });

    it('should return 500 when ZeroDB insert fails', async () => {
      mockReq.body = validIssuanceData;
      zerodbService.insertRow.mockRejectedValue(new Error('ZeroDB connection error'));

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Error creating security issuance'
      });
    });

    it('should calculate totalConsideration automatically', async () => {
      mockReq.body = validIssuanceData;
      zerodbService.insertRow.mockResolvedValue({
        rows: [{ id: '123', ...validIssuanceData, totalConsideration: 15000 }]
      });

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'security_issuances',
        expect.objectContaining({
          totalConsideration: 15000
        })
      );
    });
  });

  describe('getAllSecurityIssuances', () => {
    it('should return all security issuances successfully', async () => {
      const mockIssuances = [
        { id: '1', issuanceId: 'ISS-001', companyId: 'COMP-001', securityType: 'common_stock' },
        { id: '2', issuanceId: 'ISS-002', companyId: 'COMP-001', securityType: 'preferred_stock' }
      ];

      zerodbService.queryTable.mockResolvedValue(mockIssuances);

      await securityIssuanceController.getAllSecurityIssuances(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('security_issuances', { filter: { companyId: 'COMP-001' } });
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: mockIssuances,
        count: 2
      });
    });

    it('should return empty array when no issuances exist', async () => {
      zerodbService.queryTable.mockResolvedValue([]);

      await securityIssuanceController.getAllSecurityIssuances(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: [],
        count: 0
      });
    });

    it('should filter by companyId when provided', async () => {
      mockReq.query.companyId = 'COMP-001';
      zerodbService.queryTable.mockResolvedValue([]);

      await securityIssuanceController.getAllSecurityIssuances(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('security_issuances', {
        filter: { companyId: 'COMP-001' }
      });
    });

    it('should filter by securityType when provided', async () => {
      mockReq.query.securityType = 'common_stock';
      zerodbService.queryTable.mockResolvedValue([]);

      await securityIssuanceController.getAllSecurityIssuances(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('security_issuances', {
        filter: { companyId: 'COMP-001', securityType: 'common_stock' }
      });
    });

    it('should filter by exemptionType when provided', async () => {
      mockReq.query.exemptionType = 'rule_701';
      zerodbService.queryTable.mockResolvedValue([]);

      await securityIssuanceController.getAllSecurityIssuances(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('security_issuances', {
        filter: { companyId: 'COMP-001', exemptionType: 'rule_701' }
      });
    });

    it('should return 500 when ZeroDB query fails', async () => {
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB query error'));

      await securityIssuanceController.getAllSecurityIssuances(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Error fetching security issuances'
      });
    });
  });

  describe('getSecurityIssuanceById', () => {
    it('should return a security issuance by id successfully', async () => {
      const issuanceId = 'zerodb-id-123';
      mockReq.params.id = issuanceId;

      const mockIssuance = {
        id: issuanceId,
        issuanceId: 'ISS-001',
        companyId: 'COMP-001',
        securityType: 'common_stock'
      };

      zerodbService.queryTable.mockResolvedValue([mockIssuance]);

      await securityIssuanceController.getSecurityIssuanceById(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('security_issuances', {
        filter: { id: issuanceId }
      });
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: mockIssuance
      });
    });

    it('should return 404 when issuance is not found', async () => {
      mockReq.params.id = 'non-existent-id';
      zerodbService.queryTable.mockResolvedValue([]);

      await securityIssuanceController.getSecurityIssuanceById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Security issuance not found'
      });
    });

    it('should return 500 when ZeroDB query fails', async () => {
      mockReq.params.id = 'zerodb-id-123';
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB query error'));

      await securityIssuanceController.getSecurityIssuanceById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Error fetching security issuance'
      });
    });
  });

  describe('updateSecurityIssuanceById', () => {
    it('should update a security issuance successfully', async () => {
      const issuanceId = 'zerodb-id-123';
      mockReq.params.id = issuanceId;
      mockReq.body = {
        status: 'transferred',
        complianceNotes: 'Transfer completed'
      };

      const mockUpdatedIssuance = {
        id: issuanceId,
        issuanceId: 'ISS-001',
        status: 'transferred',
        complianceNotes: 'Transfer completed'
      };

      // The URL id must first be resolved to a real row_id — these rows have
      // no top-level `id` field at all (#829).
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: issuanceId, row_data: { issuanceId: 'ISS-001', companyId: 'COMP-001' } }]
      });
      zerodbService.updateRows.mockResolvedValue({
        modified_count: 1,
        rows: [mockUpdatedIssuance]
      });

      await securityIssuanceController.updateSecurityIssuanceById(mockReq, mockRes);

      expect(zerodbService.updateRows).toHaveBeenCalledWith(
        'security_issuances',
        {
          filter: { row_id: issuanceId },
          update: expect.objectContaining({
            status: 'transferred',
            complianceNotes: 'Transfer completed'
          })
        }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: mockUpdatedIssuance
      });
    });

    it('should return 404 when issuance to update is not found', async () => {
      mockReq.params.id = 'non-existent-id';
      mockReq.body = { status: 'transferred' };

      zerodbService.updateRows.mockResolvedValue({
        modifiedCount: 0,
        rows: []
      });

      await securityIssuanceController.updateSecurityIssuanceById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Security issuance not found'
      });
    });

    it('should return 400 when trying to update issuanceId', async () => {
      mockReq.params.id = 'zerodb-id-123';
      mockReq.body = { issuanceId: 'ISS-NEW-001' };

      await securityIssuanceController.updateSecurityIssuanceById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Cannot update issuanceId'
      });
    });

    it('should return 500 when ZeroDB update fails', async () => {
      mockReq.params.id = 'zerodb-id-123';
      mockReq.body = { status: 'transferred' };

      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'zerodb-id-123', row_data: { issuanceId: 'ISS-001', companyId: 'COMP-001' } }]
      });
      zerodbService.updateRows.mockRejectedValue(new Error('ZeroDB update error'));

      await securityIssuanceController.updateSecurityIssuanceById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Error updating security issuance'
      });
    });
  });

  describe('deleteSecurityIssuanceById', () => {
    it('should delete a security issuance successfully', async () => {
      const issuanceId = 'zerodb-id-123';
      mockReq.params.id = issuanceId;

      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: issuanceId, row_data: { issuanceId: 'ISS-001', companyId: 'COMP-001' } }]
      });
      zerodbService.deleteRows.mockResolvedValue({
        deleted_count: 1
      });

      await securityIssuanceController.deleteSecurityIssuanceById(mockReq, mockRes);

      expect(zerodbService.deleteRows).toHaveBeenCalledWith(
        'security_issuances',
        { filter: { row_id: issuanceId } }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        message: 'Security issuance deleted successfully'
      });
    });

    it('should return 404 when issuance to delete is not found', async () => {
      mockReq.params.id = 'non-existent-id';

      zerodbService.deleteRows.mockResolvedValue({
        deletedCount: 0
      });

      await securityIssuanceController.deleteSecurityIssuanceById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Security issuance not found'
      });
    });

    it('should return 500 when ZeroDB delete fails', async () => {
      mockReq.params.id = 'zerodb-id-123';

      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'zerodb-id-123', row_data: { issuanceId: 'ISS-001', companyId: 'COMP-001' } }]
      });
      zerodbService.deleteRows.mockRejectedValue(new Error('ZeroDB delete error'));

      await securityIssuanceController.deleteSecurityIssuanceById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Error deleting security issuance'
      });
    });
  });

  describe('getComplianceStatus', () => {
    it('should return compliance status for all issuances', async () => {
      mockReq.query.companyId = 'COMP-001';

      const mockIssuances = [
        { id: '1', complianceStatus: 'compliant', federalFilingStatus: 'filed' },
        { id: '2', complianceStatus: 'pending_review', federalFilingStatus: 'pending' },
        { id: '3', complianceStatus: 'non_compliant', federalFilingStatus: 'overdue' }
      ];

      zerodbService.queryTable.mockResolvedValue(mockIssuances);

      await securityIssuanceController.getComplianceStatus(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: {
          totalIssuances: 3,
          compliant: 1,
          pendingReview: 1,
          nonCompliant: 1,
          federalFilingStatus: {
            filed: 1,
            pending: 1,
            overdue: 1
          },
          issuances: mockIssuances
        }
      });
    });

    it('falls back to the caller own company when no companyId is supplied', async () => {
      // Issue #1006: this previously asserted 400. That was pinning the
      // handler's dependence on a CLIENT-supplied companyId — the defect, not
      // a requirement. The company now comes from the JWT, so a request with
      // no param is an ordinary "my own compliance status" call and must
      // succeed. mockReq.user.companyId is 'COMP-001'.
      zerodbService.queryTable.mockResolvedValue([]);

      await securityIssuanceController.getComplianceStatus(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(zerodbService.queryTable).toHaveBeenCalledWith('security_issuances', {
        filter: { companyId: 'COMP-001' }
      });
    });

    it('still 400s a caller with no resolvable company at all', async () => {
      // The 400 branch is retained for the genuinely scopeless caller, which
      // is the only case where "companyId is required" was ever a true
      // statement about this handler.
      mockReq.user = { userId: 'test-user', role: 'founder' };

      await securityIssuanceController.getComplianceStatus(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });
  });

  describe('getOverdueFilings', () => {
    it('should return all overdue filings', async () => {
      mockReq.query.companyId = 'COMP-001';

      const mockOverdueIssuances = [
        {
          id: '1',
          issuanceId: 'ISS-001',
          federalFilingStatus: 'overdue',
          federalFilingDeadline: '2024-01-01'
        }
      ];

      zerodbService.queryTable.mockResolvedValue(mockOverdueIssuances);

      await securityIssuanceController.getOverdueFilings(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('security_issuances', {
        filter: {
          companyId: 'COMP-001',
          $or: [
            { federalFilingStatus: 'overdue' },
            { 'stateFilings.filingStatus': 'overdue' }
          ]
        }
      });
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: mockOverdueIssuances,
        count: 1
      });
    });
  });

  describe('addStateFiling', () => {
    it('should add a state filing to an issuance', async () => {
      const issuanceId = 'zerodb-id-123';
      mockReq.params.id = issuanceId;
      mockReq.body = {
        stateCode: 'CA',
        filingStatus: 'pending',
        filingDeadline: '2024-03-15',
        exemptionClaimed: 'Section 25102(f)'
      };

      const mockUpdatedIssuance = {
        id: issuanceId,
        stateFilings: [mockReq.body]
      };

      // Real ZeroDB rows carry row_id, which is the key the write must use
      // (#829) — the handler resolves it before updating.
      //
      // Issue #1342: the row gained `companyId`. PR #1307 added
      // assertIssuanceOwnership to addStateFiling (#1204), and this fixture's
      // row carried no tenancy at all while mockReq.user is at COMP-001 — so
      // the check correctly denied the write and these assertions never fired.
      //
      // Note `role: 'admin'` does NOT bypass it: ADMIN_ROLES is
      // {super_admin, superadmin} only, because `admin` is company-scoped
      // rather than platform-wide (#1007/#1008). So the row must genuinely
      // belong to the caller's company, which is what the sibling
      // tests/security/securityIssuanceOwnership.test.js already does.
      zerodbService.queryTable.mockResolvedValue({
        data: [{
          row_id: issuanceId,
          row_data: { issuanceId: 'ISS-1', companyId: 'COMP-001', stateFilings: [] }
        }]
      });

      zerodbService.updateRows.mockResolvedValue({
        modified_count: 1,
        rows: [mockUpdatedIssuance]
      });

      await securityIssuanceController.addStateFiling(mockReq, mockRes);

      // Read-modify-write, but keyed on row_id and passed as one options
      // object — three positional args left options.filter undefined (#844).
      expect(zerodbService.updateRows).toHaveBeenCalledWith(
        'security_issuances',
        {
          filter: { row_id: issuanceId },
          update: expect.objectContaining({
            stateFilings: expect.arrayContaining([
              expect.objectContaining({ stateCode: 'CA' })
            ])
          })
        }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: mockUpdatedIssuance
      });
    });

    it('should return 400 when stateCode is missing', async () => {
      mockReq.params.id = 'zerodb-id-123';
      mockReq.body = {
        filingStatus: 'pending'
      };

      await securityIssuanceController.addStateFiling(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'stateCode is required'
      });
    });

    it('should return 400 when stateCode is invalid', async () => {
      mockReq.params.id = 'zerodb-id-123';
      mockReq.body = {
        stateCode: 'INVALID',
        filingStatus: 'pending'
      };

      await securityIssuanceController.addStateFiling(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Invalid state code'
      });
    });
  });

  describe('updateStateFiling', () => {
    it('should update a state filing', async () => {
      const issuanceId = 'zerodb-id-123';
      mockReq.params.id = issuanceId;
      mockReq.params.stateCode = 'CA';
      mockReq.body = {
        filingStatus: 'filed',
        filingDate: '2024-02-01'
      };

      const mockUpdatedIssuance = {
        id: issuanceId,
        stateFilings: [{
          stateCode: 'CA',
          filingStatus: 'filed',
          filingDate: '2024-02-01'
        }]
      };

      // Real ZeroDB rows carry row_id, which the write must key on (#829).
      // Issue #1342: `companyId` added — see the note in the addStateFiling
      // test above. PR #1307's assertIssuanceOwnership (#1204) denies a write
      // against a row with no tenancy, and `admin` is not a platform role.
      zerodbService.queryTable.mockResolvedValue({
        data: [{
          row_id: issuanceId,
          row_data: {
            issuanceId: 'ISS-1',
            companyId: 'COMP-001',
            stateFilings: [{ stateCode: 'CA', filingStatus: 'pending' }]
          }
        }]
      });

      zerodbService.updateRows.mockResolvedValue({
        modified_count: 1,
        rows: [mockUpdatedIssuance]
      });

      await securityIssuanceController.updateStateFiling(mockReq, mockRes);

      // One options object keyed on row_id (#844).
      expect(zerodbService.updateRows).toHaveBeenCalledWith(
        'security_issuances',
        {
          filter: { row_id: issuanceId },
          update: expect.objectContaining({
            stateFilings: expect.arrayContaining([
              expect.objectContaining({ stateCode: 'CA', filingStatus: 'filed' })
            ])
          })
        }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: mockUpdatedIssuance
      });
    });
  });

  describe('getStateFilingRequirements', () => {
    it('should return state filing requirements for an exemption type', async () => {
      mockReq.query.exemptionType = 'regulation_d_506b';
      mockReq.query.states = 'CA,NY,TX';

      await securityIssuanceController.getStateFilingRequirements(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: expect.objectContaining({
          exemptionType: 'regulation_d_506b',
          states: expect.arrayContaining([
            expect.objectContaining({ stateCode: 'CA' }),
            expect.objectContaining({ stateCode: 'NY' }),
            expect.objectContaining({ stateCode: 'TX' })
          ])
        })
      });
    });

    it('should return 400 when exemptionType is not provided', async () => {
      await securityIssuanceController.getStateFilingRequirements(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'exemptionType is required'
      });
    });
  });

  describe('getUpcomingDeadlines', () => {
    it('should return upcoming filing deadlines', async () => {
      mockReq.query.companyId = 'COMP-001';
      mockReq.query.daysAhead = '30';

      const mockIssuances = [
        {
          id: '1',
          issuanceId: 'ISS-001',
          federalFilingDeadline: '2024-02-15',
          federalFilingStatus: 'pending'
        }
      ];

      zerodbService.queryTable.mockResolvedValue(mockIssuances);

      await securityIssuanceController.getUpcomingDeadlines(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: expect.objectContaining({
          deadlines: expect.any(Array)
        })
      });
    });

    it('should use default 30 days when daysAhead is not provided', async () => {
      mockReq.query.companyId = 'COMP-001';

      zerodbService.queryTable.mockResolvedValue([]);

      await securityIssuanceController.getUpcomingDeadlines(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
    });
  });

  describe('getByExemptionType', () => {
    it('should return issuances filtered by exemption type', async () => {
      mockReq.query.exemptionType = 'rule_701';

      const mockIssuances = [
        { id: '1', issuanceId: 'ISS-001', exemptionType: 'rule_701' },
        { id: '2', issuanceId: 'ISS-002', exemptionType: 'rule_701' }
      ];

      zerodbService.queryTable.mockResolvedValue(mockIssuances);

      await securityIssuanceController.getByExemptionType(mockReq, mockRes);

      // Issue #1230: this previously asserted `filter: { exemptionType }` with
      // NO companyId — it was pinning the cross-tenant leak as the correct
      // behaviour. An exemption type is a low-cardinality enum, so that filter
      // returned most of the table across every tenant. The company is now
      // always present, sourced from the JWT.
      expect(zerodbService.queryTable).toHaveBeenCalledWith('security_issuances', {
        filter: { exemptionType: 'rule_701', companyId: 'COMP-001' }
      });
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: mockIssuances,
        count: 2
      });
    });

    it('should return 400 when exemptionType is not provided', async () => {
      await securityIssuanceController.getByExemptionType(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'exemptionType is required'
      });
    });

    it('should return 400 when exemptionType is invalid', async () => {
      mockReq.query.exemptionType = 'invalid_exemption';

      await securityIssuanceController.getByExemptionType(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: expect.stringContaining('Invalid exemption type')
      });
    });
  });

  describe('Input Validation Edge Cases', () => {
    it('should handle empty request body gracefully', async () => {
      mockReq.body = {};

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });

    it('should handle null values in request body', async () => {
      mockReq.body = {
        issuanceId: null,
        companyId: 'COMP-001'
      };

      await securityIssuanceController.createSecurityIssuance(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });

    it('should handle undefined params', async () => {
      mockReq.params = {};

      await securityIssuanceController.getSecurityIssuanceById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'id parameter is required'
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Issue #829 — update and delete both 500'd on a real, valid security
// ---------------------------------------------------------------------------

/**
 * Two independent defects made PUT and DELETE /api/v1/securities/:id fail on a
 * record that GET returned correctly:
 *
 * 1. Both handlers filtered on `{ id }`, but these ZeroDB rows have no
 *    top-level `id` field — only `row_id` (and `issuanceId`, a separate
 *    business id). queryTable happens to resolve `{ id }` for reads, which is
 *    why the read path looked healthy while writes matched nothing.
 * 2. zerodbService returns snake_case counts (`modified_count`,
 *    `deleted_count`), but the handlers checked camelCase. Even with the right
 *    row_id, a successful write read as `undefined` and returned 404.
 */
describe('SecurityIssuance id resolution and result counts (#829)', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    // Issue #876: these routes sit behind authenticateToken, so req.user is
    // always present in production. Omitting it stopped reflecting reality once
    // the write paths gained a company-ownership check — a request with no
    // caller company is now correctly refused rather than allowed to mutate
    // another tenant's record. An admin is used here because these cases are
    // about id resolution and result-count parsing, not about authorization.
    req = {
      params: {}, body: {}, query: {},
      user: { userId: 'test-user', role: 'admin', companyId: 'COMP-001' }
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
  });

  // Issue #1007: these fixtures carried no companyId. Under #970's rule a row
  // whose tenancy cannot be determined is refused rather than served, so an
  // untenanted fixture no longer describes a reachable record. The caller is
  // COMP-001, so the row belongs to COMP-001.
  const rowFor = (rowId, data = {}) => ({
    data: [{ row_id: rowId, row_data: { issuanceId: 'ISS-0D50FD31', companyId: 'COMP-001', ...data } }],
  });

  describe('update', () => {
    it('resolves a row_id-shaped URL id and writes by row_id, never by id', async () => {
      req.params.id = '9ea7bf42-56ed-42eb-846c-b64f3a1903f5';
      req.body = { notes: 'qa edit test' };
      zerodbService.queryTable.mockResolvedValue(rowFor(req.params.id));
      zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });

      await securityIssuanceController.updateSecurityIssuanceById(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      // updateRows takes (tableName, { filter, update }) — not three
      // positional args, which is what made this 500 (#829).
      const opts = zerodbService.updateRows.mock.calls[0][1];
      expect(opts.filter).toEqual({ row_id: req.params.id });
      expect(opts.filter).not.toHaveProperty('id');
      expect(opts.update).toBeDefined();
    });

    it('accepts a snake_case modified_count as success', async () => {
      req.params.id = 'row-1';
      req.body = { notes: 'x' };
      zerodbService.queryTable.mockResolvedValue(rowFor('row-1'));
      zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });

      await securityIssuanceController.updateSecurityIssuanceById(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('resolves a record addressable only by its issuanceId', async () => {
      req.params.id = 'ISS-0D50FD31';
      req.body = { notes: 'x' };
      zerodbService.queryTable
        .mockResolvedValueOnce({ data: [] })   // row_id: no match
        .mockResolvedValueOnce({ data: [] })   // id: no match
        .mockResolvedValueOnce(rowFor('real-row-99')); // issuanceId: match
      zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });

      await securityIssuanceController.updateSecurityIssuanceById(req, res);

      expect(zerodbService.updateRows.mock.calls[0][1].filter).toEqual({ row_id: 'real-row-99' });
    });

    it('404s and never writes when the id resolves to nothing', async () => {
      req.params.id = 'does-not-exist';
      req.body = { notes: 'x' };
      zerodbService.queryTable.mockResolvedValue({ data: [] });

      await securityIssuanceController.updateSecurityIssuanceById(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      // Must never reach the write with an unresolved key — an undefined
      // filter value is treated as "match every row" downstream (#818).
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it('resolves the URL id and deletes by row_id, never by id', async () => {
      req.params.id = '9ea7bf42-56ed-42eb-846c-b64f3a1903f5';
      zerodbService.queryTable.mockResolvedValue(rowFor(req.params.id));
      zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });

      await securityIssuanceController.deleteSecurityIssuanceById(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      // deleteRows takes (tableName, { filter }) — passing the filter
      // directly as the second arg left options.filter undefined (#829).
      const opts = zerodbService.deleteRows.mock.calls[0][1];
      expect(opts.filter).toEqual({ row_id: req.params.id });
      expect(opts.filter).not.toHaveProperty('id');
    });

    it('accepts a snake_case deleted_count as success', async () => {
      req.params.id = 'row-1';
      zerodbService.queryTable.mockResolvedValue(rowFor('row-1'));
      zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });

      await securityIssuanceController.deleteSecurityIssuanceById(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('404s and never deletes when the id resolves to nothing', async () => {
      req.params.id = 'does-not-exist';
      zerodbService.queryTable.mockResolvedValue({ data: [] });

      await securityIssuanceController.deleteSecurityIssuanceById(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });
  });
});
