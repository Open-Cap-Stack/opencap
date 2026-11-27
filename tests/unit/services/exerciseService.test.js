/**
 * Exercise Service Tests
 * Feature: Issue #79 - Build Exercise Management System
 *
 * Updated for ZeroDB-compatible patterns (no Mongoose constructor/save)
 */

// Issue #1700: this mock's SHAPE was the reason this suite was 29/41 green
// against a defect that 404'd every by-id route in production.
//
// It declared `findById` as a bare `jest.fn()` and every fixture below fed it
// a row with `_id: 'request-id-123'` — a row shape the real adapter CANNOT
// produce, because ZeroDB rows carry `row_id` and never `_id` (CLAUDE.md
// lesson 1). So the suite asserted that a lookup which always returns null in
// production returns a record, and the service's six `{ _id: requestId }`
// writes were checked against a mock that accepted any filter at all.
//
// The mock now mirrors the real model's resolution behaviour: the business id
// (`exerciseRequestId`) and the ZeroDB `row_id` both resolve, and `findById`
// resolves NOTHING, exactly as `ZeroDBModel.findById` does on a row with no
// `_id`. That is what makes the by-id assertions below mean something.
//
// Per #1650's harness note: fixtures are repointed to the real row shape and
// no assertion is weakened — the behavioural expectations are unchanged.
const MOCK_ROW_ID = 'zr_request_row_123';
const MOCK_REQUEST_ID = 'exr_request-id-123';

jest.mock('../../../models/ExerciseRequest', () => {
  const mock = {
    create: jest.fn(),
    // Resolves nothing, like the real base model on an `_id`-less row. Kept
    // declared (rather than deleted) so that if the service regresses to
    // calling it, these tests fail loudly instead of throwing "not a function"
    // and being mistaken for a harness problem.
    findById: jest.fn().mockResolvedValue(null),
    findByExerciseRequestId: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn(),
    findOneAndUpdate: jest.fn(),
    getExerciseSummaryByGrant: jest.fn(),
    getISOExercisesForTaxYear: jest.fn(),
    findByEquityGrant: jest.fn(),
  };
  return mock;
});
jest.mock('../../../services/taxWithholdingService');
// Issue #936: exerciseService now loads the real EquityGrant to validate
// available shares. This suite never mocked that model, because the service
// never queried it — which is precisely why the self-referential validation
// went unnoticed for so long: "was findByIdAndUpdate called with this number"
// passes whether or not the number was ever checked against anything real.
jest.mock('../../../models/EquityGrant', () => ({
  findByGrantId: jest.fn(),
  recordExercise: jest.fn()
}));
jest.mock('../../../models/Form3921', () => {
  return {
    create: jest.fn(),
  };
});

const ExerciseRequest = require('../../../models/ExerciseRequest');
const TaxWithholdingService = require('../../../services/taxWithholdingService');
const Form3921 = require('../../../models/Form3921');
const EquityGrant = require('../../../models/EquityGrant');

describe('ExerciseService', () => {
  let ExerciseService;

  beforeAll(() => {
    ExerciseService = require('../../../services/exerciseService');
  });

  /**
   * Issue #1700: stage a request row the way ZeroDB really stores one, and
   * wire the finders that can actually reach it.
   *
   * Every call site below used to be
   * `ExerciseRequest.findById.mockResolvedValue({ _id: 'request-id-123', … })`.
   * This replaces that with a row carrying `row_id` and `exerciseRequestId`
   * and no `_id`, reachable by the two finders the real model exposes — so a
   * test author CANNOT express an `_id`-shaped row and re-pin the bug as the
   * expectation.
   *
   * @param {Object} fields - The request's domain fields
   * @returns {Object} The staged row, for assertions
   */
  const stageRequest = (fields) => {
    const row = {
      row_id: MOCK_ROW_ID,
      exerciseRequestId: MOCK_REQUEST_ID,
      ...fields,
    };
    ExerciseRequest.findByExerciseRequestId.mockImplementation(
      async (id) => (id === MOCK_REQUEST_ID ? { ...row } : null)
    );
    ExerciseRequest.findOne.mockImplementation(
      async (query = {}) => (query.row_id === MOCK_ROW_ID ? { ...row } : null)
    );
    return row;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    // #1700: default both finders to "not found", so a test that forgets to
    // stage a row gets a clean miss rather than inheriting a previous one.
    ExerciseRequest.findById.mockResolvedValue(null);
    ExerciseRequest.findByExerciseRequestId.mockResolvedValue(null);
    ExerciseRequest.findOne.mockResolvedValue(null);
    // Issue #936: default the authoritative grant to one with ample vested
    // shares, so the existing behavioural assertions exercise the success path.
    // Tests about the available-shares validation itself override this.
    EquityGrant.findByGrantId.mockResolvedValue({
      grantId: 'grant-789',
      companyId: 'company-123',
      numberOfShares: 100000,
      strikePrice: 1.0,
      exercisedShares: 0,
      vestingSchedule: {}
    });
    EquityGrant.recordExercise.mockResolvedValue({ modifiedCount: 1 });
  });

  describe('createExerciseRequest', () => {
    const validRequestData = {
      companyId: 'company-123',
      stakeholderId: 'stakeholder-456',
      equityGrantId: 'grant-789',
      optionType: 'ISO',
      sharesRequested: 1000,
      exercisePrice: 1.00,
      currentFMV: 10.00,
      paymentMethod: 'cash',
      employeeProfile: {
        filingStatus: 'single',
        stateCode: 'CA',
        additionalWithholding: 0,
        isSubjectToAMT: false
      },
      requestedBy: 'user-001'
    };

    it('should create an exercise request with pending status', async () => {
      const mockSavedRequest = {
        _id: 'request-id-123',
        ...validRequestData,
        status: 'pending',
        exerciseRequestId: 'exr_mock-uuid'
      };

      ExerciseRequest.create.mockResolvedValue(mockSavedRequest);

      const result = await ExerciseService.createExerciseRequest(validRequestData);

      expect(result).toBeDefined();
      expect(result.status).toBe('pending');
      expect(ExerciseRequest.create).toHaveBeenCalled();
    });

    it('should calculate exercise details automatically', async () => {
      const mockSavedRequest = {
        _id: 'request-id-123',
        ...validRequestData,
        status: 'pending',
        exerciseDetails: {
          spread: 9.00,
          totalSpread: 9000,
          totalExerciseCost: 1000
        }
      };

      ExerciseRequest.create.mockResolvedValue(mockSavedRequest);

      const result = await ExerciseService.createExerciseRequest(validRequestData);

      expect(result.exerciseDetails).toBeDefined();
    });

    it('should throw error for invalid shares requested', async () => {
      const invalidData = { ...validRequestData, sharesRequested: 0 };

      await expect(ExerciseService.createExerciseRequest(invalidData))
        .rejects.toThrow();
    });

    it('should throw error for negative exercise price', async () => {
      const invalidData = { ...validRequestData, exercisePrice: -1 };

      await expect(ExerciseService.createExerciseRequest(invalidData))
        .rejects.toThrow();
    });
  });

  describe('approveExerciseRequest', () => {
    it('should change status from pending to approved', async () => {
      const mockRequest = {
        status: 'pending'
      };

      stageRequest(mockRequest);
      ExerciseRequest.findOneAndUpdate.mockResolvedValue({
        _id: 'request-id-123',
        status: 'approved',
        approvedBy: 'admin-001',
        approvedAt: new Date().toISOString()
      });

      const result = await ExerciseService.approveExerciseRequest(MOCK_REQUEST_ID, 'admin-001');

      expect(result.status).toBe('approved');
      expect(result.approvedBy).toBe('admin-001');
    });

    it('should throw error if request not found', async () => {
      ExerciseRequest.findById.mockResolvedValue(null);

      await expect(ExerciseService.approveExerciseRequest('non-existent', 'admin-001'))
        .rejects.toThrow('Exercise request not found');
    });

    it('should throw error if status is not pending', async () => {
      const mockRequest = {
        status: 'processed'
      };

      stageRequest(mockRequest);

      await expect(ExerciseService.approveExerciseRequest(MOCK_REQUEST_ID, 'admin-001'))
        .rejects.toThrow('Can only approve pending requests');
    });
  });

  describe('rejectExerciseRequest', () => {
    it('should change status from pending to rejected', async () => {
      const mockRequest = {
        status: 'pending'
      };

      stageRequest(mockRequest);
      ExerciseRequest.findOneAndUpdate.mockResolvedValue({
        _id: 'request-id-123',
        status: 'rejected',
        rejectedBy: 'admin-001',
        rejectionReason: 'Insufficient vested shares'
      });

      const result = await ExerciseService.rejectExerciseRequest(MOCK_REQUEST_ID,
        'admin-001',
        'Insufficient vested shares'
      );

      expect(result.status).toBe('rejected');
      expect(result.rejectionReason).toBe('Insufficient vested shares');
    });

    it('should require rejection reason', async () => {
      const mockRequest = {
        status: 'pending'
      };

      stageRequest(mockRequest);

      await expect(ExerciseService.rejectExerciseRequest(MOCK_REQUEST_ID, 'admin-001', ''))
        .rejects.toThrow('Rejection reason is required');
    });
  });

  describe('processExerciseRequest', () => {
    it('should process approved request and calculate tax withholding', async () => {
      const mockRequest = {
        status: 'approved',
        optionType: 'NSO',
        exerciseDetails: {
          sharesRequested: 1000,
          exercisePrice: 1.00,
          currentFMV: 10.00
        },
        employeeProfile: {
          filingStatus: 'single',
          stateCode: 'CA',
          additionalWithholding: 0,
          isSubjectToAMT: false
        },
        paymentMethod: 'cash'
      };

      stageRequest(mockRequest);

      TaxWithholdingService.calculateNSOExerciseWithholding = jest.fn().mockReturnValue({
        income: { ordinaryIncome: 9000 },
        summary: {
          totalWithholding: 3000,
          federalWithholding: 1980,
          stateWithholding: 920,
          socialSecurityWithholding: 558,
          medicareWithholding: 130.5
        }
      });

      ExerciseRequest.findOneAndUpdate.mockResolvedValue({
        ...mockRequest,
        status: 'processed',
        processedAt: new Date().toISOString()
      });

      const result = await ExerciseService.processExerciseRequest(MOCK_REQUEST_ID, 'admin-001');

      expect(result.status).toBe('processed');
      expect(TaxWithholdingService.calculateNSOExerciseWithholding).toHaveBeenCalled();
    });

    it('should process ISO exercise without regular withholding', async () => {
      const mockRequest = {
        status: 'approved',
        optionType: 'ISO',
        exerciseDetails: {
          sharesRequested: 1000,
          exercisePrice: 1.00,
          currentFMV: 10.00
        },
        employeeProfile: {
          filingStatus: 'single',
          stateCode: 'CA',
          additionalWithholding: 0,
          isSubjectToAMT: true
        },
        paymentMethod: 'cash'
      };

      stageRequest(mockRequest);

      TaxWithholdingService.calculateISOExerciseWithholding = jest.fn().mockReturnValue({
        income: { amtIncome: 9000 },
        summary: {
          totalWithholding: 2340,
          federalWithholding: 0,
          stateWithholding: 0,
          socialSecurityWithholding: 0,
          medicareWithholding: 0
        }
      });

      ExerciseRequest.findOneAndUpdate.mockResolvedValue({
        ...mockRequest,
        status: 'processed',
        processedAt: new Date().toISOString()
      });

      const result = await ExerciseService.processExerciseRequest(MOCK_REQUEST_ID, 'admin-001');

      expect(result.status).toBe('processed');
      expect(TaxWithholdingService.calculateISOExerciseWithholding).toHaveBeenCalled();
    });

    it('should throw error if status is not approved', async () => {
      const mockRequest = {
        status: 'pending'
      };

      stageRequest(mockRequest);

      await expect(ExerciseService.processExerciseRequest(MOCK_REQUEST_ID, 'admin-001'))
        .rejects.toThrow('Can only process approved requests');
    });
  });

  describe('completeExerciseRequest', () => {
    it('should complete processed request and generate certificate data', async () => {
      const mockRequest = {
        status: 'processed',
        companyId: 'company-123',
        stakeholderId: 'stakeholder-456',
        exerciseDetails: {
          sharesRequested: 1000
        },
        paymentMethod: 'cash'
      };

      stageRequest(mockRequest);
      ExerciseRequest.findOneAndUpdate.mockResolvedValue({
        ...mockRequest,
        status: 'completed',
        completedAt: new Date().toISOString(),
        certificateData: {
          certificateNumber: 'CERT-001',
          sharesIssued: 1000,
          issueDate: expect.any(Date)
        }
      });

      const result = await ExerciseService.completeExerciseRequest(MOCK_REQUEST_ID, 'admin-001', {
        certificateNumber: 'CERT-001'
      });

      expect(result.status).toBe('completed');
      expect(result.certificateData).toBeDefined();
      expect(result.certificateData.certificateNumber).toBe('CERT-001');
    });

    it('should throw error if status is not processed', async () => {
      const mockRequest = {
        status: 'approved'
      };

      stageRequest(mockRequest);

      await expect(ExerciseService.completeExerciseRequest(MOCK_REQUEST_ID, 'admin-001', {}))
        .rejects.toThrow('Can only complete processed requests');
    });
  });

  describe('cancelExerciseRequest', () => {
    it('should cancel pending request', async () => {
      const mockRequest = {
        status: 'pending'
      };

      stageRequest(mockRequest);
      ExerciseRequest.findOneAndUpdate.mockResolvedValue({
        ...mockRequest,
        status: 'cancelled',
        cancelledAt: new Date().toISOString(),
        cancelledBy: 'user-001',
        cancellationReason: 'User requested cancellation'
      });

      const result = await ExerciseService.cancelExerciseRequest(MOCK_REQUEST_ID,
        'user-001',
        'User requested cancellation'
      );

      expect(result.status).toBe('cancelled');
    });

    it('should throw error if request is already processed', async () => {
      const mockRequest = {
        status: 'processed'
      };

      stageRequest(mockRequest);

      await expect(ExerciseService.cancelExerciseRequest(MOCK_REQUEST_ID, 'user-001', 'reason'))
        .rejects.toThrow('Cannot cancel processed or completed requests');
    });
  });

  describe('getExerciseRequestById', () => {
    it('should return exercise request by id', async () => {
      // #1700: the fixture used to carry its own `exerciseRequestId: 'exr_123'`
      // alongside an `_id`, which `stageRequest` would spread over the id the
      // row is actually staged under — making the row unreachable. The staged
      // row IS the fixture now, so the id the test looks up and the id the row
      // carries cannot drift apart.
      const staged = stageRequest({ status: 'pending' });

      const result = await ExerciseService.getExerciseRequestById(MOCK_REQUEST_ID);

      expect(result).toEqual(staged);
      expect(result.exerciseRequestId).toBe(MOCK_REQUEST_ID);
    });

    // #1700: the same record must also be reachable by its ZeroDB row_id, the
    // other id a caller can legitimately hold.
    it('should return exercise request by its ZeroDB row_id', async () => {
      const staged = stageRequest({ status: 'pending' });

      const result = await ExerciseService.getExerciseRequestById(MOCK_ROW_ID);

      expect(result).toEqual(staged);
    });

    it('should return null if not found', async () => {
      ExerciseRequest.findById.mockResolvedValue(null);

      const result = await ExerciseService.getExerciseRequestById('non-existent');

      expect(result).toBeNull();
    });
  });

  describe('getExerciseRequestsByStakeholder', () => {
    it('should return all exercise requests for a stakeholder', async () => {
      const mockRequests = [
        { _id: 'request-1', status: 'pending' },
        { _id: 'request-2', status: 'completed' }
      ];

      ExerciseRequest.find.mockResolvedValue(mockRequests);

      const result = await ExerciseService.getExerciseRequestsByStakeholder('stakeholder-456');

      expect(result).toHaveLength(2);
      expect(ExerciseRequest.find).toHaveBeenCalledWith(
        { stakeholderId: 'stakeholder-456' },
        { sort: { requestedAt: -1 } }
      );
    });
  });

  describe('getExerciseRequestsByCompany', () => {
    it('should return all exercise requests for a company', async () => {
      const mockRequests = [
        { _id: 'request-1', status: 'pending' },
        { _id: 'request-2', status: 'approved' }
      ];

      ExerciseRequest.find.mockResolvedValue(mockRequests);

      const result = await ExerciseService.getExerciseRequestsByCompany('company-123');

      expect(result).toHaveLength(2);
      expect(ExerciseRequest.find).toHaveBeenCalledWith(
        { companyId: 'company-123' },
        { sort: { requestedAt: -1 } }
      );
    });

    it('should filter by status if provided', async () => {
      const mockRequests = [
        { _id: 'request-1', status: 'pending' }
      ];

      ExerciseRequest.find.mockResolvedValue(mockRequests);

      const result = await ExerciseService.getExerciseRequestsByCompany('company-123', 'pending');

      expect(ExerciseRequest.find).toHaveBeenCalledWith(
        { companyId: 'company-123', status: 'pending' },
        { sort: { requestedAt: -1 } }
      );
    });
  });

  describe('checkExerciseWindow', () => {
    it('should return true if within exercise window', () => {
      const exerciseWindow = {
        windowStart: new Date(Date.now() - 86400000), // Yesterday
        windowEnd: new Date(Date.now() + 86400000), // Tomorrow
        windowType: 'open'
      };

      const result = ExerciseService.checkExerciseWindow(exerciseWindow);

      expect(result.isValid).toBe(true);
    });

    it('should return false if before exercise window', () => {
      const exerciseWindow = {
        windowStart: new Date(Date.now() + 86400000), // Tomorrow
        windowEnd: new Date(Date.now() + 172800000), // Day after tomorrow
        windowType: 'open'
      };

      const result = ExerciseService.checkExerciseWindow(exerciseWindow);

      expect(result.isValid).toBe(false);
      expect(result.reason).toContain('not yet open');
    });

    it('should return false if after exercise window', () => {
      const exerciseWindow = {
        windowStart: new Date(Date.now() - 172800000), // 2 days ago
        windowEnd: new Date(Date.now() - 86400000), // Yesterday
        windowType: 'open'
      };

      const result = ExerciseService.checkExerciseWindow(exerciseWindow);

      expect(result.isValid).toBe(false);
      expect(result.reason).toContain('closed');
    });

    it('should handle blackout periods', () => {
      const exerciseWindow = {
        windowStart: new Date(Date.now() - 86400000),
        windowEnd: new Date(Date.now() + 86400000),
        windowType: 'blackout'
      };

      const result = ExerciseService.checkExerciseWindow(exerciseWindow);

      expect(result.isValid).toBe(false);
      expect(result.reason).toContain('blackout');
    });
  });

  describe('calculateExerciseDetails', () => {
    it('should calculate spread and total costs correctly', () => {
      const params = {
        sharesRequested: 1000,
        exercisePrice: 1.00,
        currentFMV: 10.00
      };

      const result = ExerciseService.calculateExerciseDetails(params);

      expect(result.spread).toBe(9.00);
      expect(result.totalSpread).toBe(9000);
      expect(result.totalExerciseCost).toBe(1000);
      expect(result.totalValue).toBe(10000);
    });

    it('should handle zero spread (underwater options)', () => {
      const params = {
        sharesRequested: 1000,
        exercisePrice: 10.00,
        currentFMV: 5.00
      };

      const result = ExerciseService.calculateExerciseDetails(params);

      expect(result.spread).toBe(-5.00);
      expect(result.totalSpread).toBe(-5000);
      expect(result.isUnderwater).toBe(true);
    });
  });

  describe('generateCertificateData', () => {
    it('should generate certificate data with all required fields', () => {
      const exerciseRequest = {
        _id: 'request-123',
        companyId: 'company-123',
        stakeholderId: 'stakeholder-456',
        exerciseDetails: {
          sharesRequested: 1000
        }
      };

      const result = ExerciseService.generateCertificateData(exerciseRequest, 'CERT-001');

      expect(result.certificateNumber).toBe('CERT-001');
      expect(result.sharesIssued).toBe(1000);
      expect(result.issueDate).toBeDefined();
      expect(result.companyId).toBe('company-123');
      expect(result.holderId).toBe('stakeholder-456');
    });

    it('should subtract shares to withhold for sell-to-cover', () => {
      const exerciseRequest = {
        _id: 'request-123',
        companyId: 'company-123',
        stakeholderId: 'stakeholder-456',
        exerciseDetails: {
          sharesRequested: 1000
        },
        taxWithholding: {
          sharesToWithhold: 100
        }
      };

      const result = ExerciseService.generateCertificateData(exerciseRequest, 'CERT-001');

      expect(result.sharesIssued).toBe(900);
    });
  });

  describe('getExerciseSummaryByGrant', () => {
    it('should return exercise summary for a grant', async () => {
      const mockSummary = {
        totalExercisedShares: 2000,
        exerciseCount: 2,
        exercises: []
      };

      ExerciseRequest.getExerciseSummaryByGrant = jest.fn().mockResolvedValue(mockSummary);

      const result = await ExerciseService.getExerciseSummaryByGrant('grant-123');

      expect(result.totalExercisedShares).toBe(2000);
      expect(ExerciseRequest.getExerciseSummaryByGrant).toHaveBeenCalledWith('grant-123');
    });
  });

  describe('validatePartialExercise', () => {
    // Issue #936: the ceiling now comes from the GRANT, not from the
    // vestedShares argument. These cases therefore set up the grant rather
    // than passing the number they want validated against.
    it('should return valid when shares available', async () => {
      EquityGrant.findByGrantId.mockResolvedValue({
        grantId: 'grant-123',
        companyId: 'company-123',
        numberOfShares: 1000,
        // Issue #1234: strikePrice added. These partial-exercise fixtures
        // omitted it, which the new price check correctly refuses — a grant
        // with no strike price is now an error rather than something priced
        // from the request body. A fixture oversight (the schema declares
        // strikePrice required; #1189 is why that is not enforced at runtime),
        // not evidence that real grants lack one. These tests are about the
        // partial-exercise share math, so the price matches the request's
        // exercisePrice to keep them on that subject.
        strikePrice: 1.0,
        exercisedShares: 500,
        vestingSchedule: {}
      });

      const result = await ExerciseService.validatePartialExercise('grant-123', 300, 1000);

      expect(result.isValid).toBe(true);
      expect(result.availableShares).toBe(500);
      expect(result.remaining).toBe(200);
    });

    it('should return invalid when requesting more than available', async () => {
      EquityGrant.findByGrantId.mockResolvedValue({
        grantId: 'grant-123',
        companyId: 'company-123',
        numberOfShares: 1000,
        strikePrice: 1.0,   // Issue #1234 — see note above
        exercisedShares: 800,
        vestingSchedule: {}
      });

      const result = await ExerciseService.validatePartialExercise('grant-123', 300, 1000);

      expect(result.isValid).toBe(false);
      expect(result.availableShares).toBe(200);
      expect(result.message).toContain('Only 200 shares available');
    });

    it('ignores a vestedShares argument that exceeds the real grant', async () => {
      // The core #936 case at this entry point: claiming a huge vestedShares
      // used to raise the ceiling it was then validated against.
      EquityGrant.findByGrantId.mockResolvedValue({
        grantId: 'grant-123',
        companyId: 'company-123',
        numberOfShares: 1000,
        strikePrice: 1.0,   // Issue #1234 — see note above
        exercisedShares: 900,
        vestingSchedule: {}
      });

      const result = await ExerciseService.validatePartialExercise('grant-123', 500, 999999);

      expect(result.isValid).toBe(false);
      expect(result.availableShares).toBe(100);
    });
  });

  describe('createExerciseRequest with partial exercise', () => {
    it('should validate available shares when grant info provided', async () => {
      // Issue #936: the available-shares figure now comes from the grant.
      EquityGrant.findByGrantId.mockResolvedValue({
        grantId: 'grant-789',
        companyId: 'company-123',
        numberOfShares: 1000,
        strikePrice: 1.0,   // Issue #1234 — see note above
        exercisedShares: 800,
        vestingSchedule: {}
      });

      const requestData = {
        companyId: 'company-123',
        stakeholderId: 'stakeholder-456',
        equityGrantId: 'grant-789',
        optionType: 'ISO',
        sharesRequested: 300, // Only 200 available
        exercisePrice: 1.00,
        currentFMV: 10.00,
        requestedBy: 'user-001',
        grantTotalShares: 1000,
        vestedShares: 1000
      };

      await expect(ExerciseService.createExerciseRequest(requestData))
        .rejects.toThrow('Only 200 shares available');
    });

    it('should allow partial exercise when shares available', async () => {
      EquityGrant.findByGrantId.mockResolvedValue({
        grantId: 'grant-789',
        companyId: 'company-123',
        numberOfShares: 1000,
        strikePrice: 1.0,   // Issue #1234 — see note above
        exercisedShares: 500,
        vestingSchedule: {}
      });

      const mockSavedRequest = {
        _id: 'request-id-123',
        status: 'pending',
        exerciseDetails: {
          isPartialExercise: true,
          remainingExercisable: 200
        }
      };

      ExerciseRequest.create.mockResolvedValue(mockSavedRequest);

      const requestData = {
        companyId: 'company-123',
        stakeholderId: 'stakeholder-456',
        equityGrantId: 'grant-789',
        optionType: 'ISO',
        sharesRequested: 300,
        exercisePrice: 1.00,
        currentFMV: 10.00,
        requestedBy: 'user-001',
        grantTotalShares: 1000,
        vestedShares: 1000
      };

      const result = await ExerciseService.createExerciseRequest(requestData);

      expect(result.exerciseDetails.isPartialExercise).toBe(true);
    });
  });

  describe('generateForm3921', () => {
    it('should generate Form 3921 for ISO exercise', async () => {
      const exerciseRequest = {
        _id: 'request-123',
        optionType: 'ISO',
        companyId: 'company-123',
        stakeholderId: 'stakeholder-456',
        equityGrantId: 'grant-789',
        completedAt: new Date('2024-06-15'),
        exerciseDetails: {
          sharesRequested: 1000,
          exercisePrice: 1.00,
          currentFMV: 10.00
        }
      };

      const mockForm3921 = {
        _id: 'form-3921-123',
        formId: 'f3921_mock',
        taxYear: 2024
      };

      Form3921.create.mockResolvedValue(mockForm3921);

      const result = await ExerciseService.generateForm3921(
        exerciseRequest,
        'user-001',
        { companyName: 'Test Company', companyEIN: '12-3456789' }
      );

      expect(result).toBeDefined();
      expect(result.taxYear).toBe(2024);
    });

    it('should return null for non-ISO exercise', async () => {
      const exerciseRequest = {
        optionType: 'NSO'
      };

      const result = await ExerciseService.generateForm3921(exerciseRequest, 'user-001');

      expect(result).toBeNull();
    });
  });

  describe('getISOExercisesForTaxYear', () => {
    it('should call model method with correct params', async () => {
      const mockExercises = [
        { _id: 'ex-1', optionType: 'ISO' },
        { _id: 'ex-2', optionType: 'ISO' }
      ];

      ExerciseRequest.getISOExercisesForTaxYear = jest.fn().mockResolvedValue(mockExercises);

      const result = await ExerciseService.getISOExercisesForTaxYear('company-123', 2024);

      expect(result).toHaveLength(2);
      expect(ExerciseRequest.getISOExercisesForTaxYear).toHaveBeenCalledWith('company-123', 2024);
    });
  });

  describe('getExercisesByGrant', () => {
    it('should return exercises for a grant', async () => {
      const mockExercises = [
        { _id: 'ex-1', status: 'completed' },
        { _id: 'ex-2', status: 'pending' }
      ];

      ExerciseRequest.findByEquityGrant = jest.fn().mockResolvedValue(mockExercises);

      const result = await ExerciseService.getExercisesByGrant('grant-123');

      expect(result).toHaveLength(2);
      expect(ExerciseRequest.findByEquityGrant).toHaveBeenCalledWith('grant-123', null);
    });

    it('should filter by status when provided', async () => {
      ExerciseRequest.findByEquityGrant = jest.fn().mockResolvedValue([]);

      await ExerciseService.getExercisesByGrant('grant-123', 'completed');

      expect(ExerciseRequest.findByEquityGrant).toHaveBeenCalledWith('grant-123', 'completed');
    });
  });

  describe('updateExerciseRequest', () => {
    it('should update exercise request by ID', async () => {
      // Issue #1700: this assertion used to be
      // `toHaveBeenCalledWith({ _id: 'request-id-123' }, …)` — the suite
      // pinning the defect as the expected contract. An `_id` filter matches
      // NO ZeroDB row, so what it was really asserting is that the service
      // issues a write which can never apply.
      //
      // Corrected to the real contract: the write is keyed on the resolved
      // record's business id. Same behavioural intent (the update reaches the
      // record and the result comes back), nothing weakened.
      const staged = stageRequest({ status: 'pending' });

      const mockUpdated = {
        row_id: staged.row_id,
        exerciseRequestId: staged.exerciseRequestId,
        form3921Generated: true,
        form3921Id: 'form-123'
      };

      ExerciseRequest.findOneAndUpdate.mockResolvedValue(mockUpdated);

      const result = await ExerciseService.updateExerciseRequest(MOCK_REQUEST_ID, {
        form3921Generated: true,
        form3921Id: 'form-123'
      });

      expect(result.form3921Generated).toBe(true);
      expect(ExerciseRequest.findOneAndUpdate).toHaveBeenCalledWith(
        { exerciseRequestId: MOCK_REQUEST_ID },
        { form3921Generated: true, form3921Id: 'form-123' }
      );
    });
  });
});
