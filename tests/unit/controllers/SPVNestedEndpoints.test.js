/**
 * SPV Nested Endpoints Unit Tests
 * Issue #123: Add SPV Nested Endpoints
 */

// Issue #2033: the enums, maps and validators are the CONTRACT these handlers
// read, not I/O to be stubbed — the controller derives the status it writes
// from SPV.LEGACY_STATUS_MAP and validates the asset status against
// SPVAssetModel.validators. Mocking them away is what let two undeclared
// status values ('Closed', 'liquidated') live in the controller while this
// file asserted them back as correct. Only the I/O methods are mocked now.
jest.mock('../../../models/SPV', () => {
  const actual = jest.requireActual('../../../models/SPV');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    LEGACY_STATUS_MAP: actual.LEGACY_STATUS_MAP,
    TRANSITION_RULES: actual.TRANSITION_RULES,
    WOUND_UP_STATUS: actual.WOUND_UP_STATUS,
    validateTransition: actual.validateTransition,
    normalizeStatus: actual.normalizeStatus,
    findById: jest.fn(),
    findOne: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    findOneAndUpdate: jest.fn(),
    // Issue #2079: liquidateSPV claims the liquidation through a
    // version-asserted transition before marking any asset, so this is part
    // of the contract the handler reads. Omitting it makes it 500.
    transitionTo: jest.fn()
  };
});

jest.mock('../../../models/SPVAssetModel', () => {
  const actual = jest.requireActual('../../../models/SPVAssetModel');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    validators: actual.validators,
    find: jest.fn(),
    updateMany: jest.fn()
  };
});

jest.mock('../../../models/SPVInvestment', () => ({
  find: jest.fn()
}));

const httpMocks = require('node-mocks-http');
const spvNestedController = require('../../../controllers/SPVNested');
const SPV = require('../../../models/SPV');
const SPVAsset = require('../../../models/SPVAssetModel');
const SPVInvestment = require('../../../models/SPVInvestment');

describe('SPV Nested Endpoints', () => {
  let req, res;

  beforeEach(() => {
    req = httpMocks.createRequest();
    // Issue #1085: this request had NO `user` at all, so every test exercised
    // an effectively unauthenticated call. That passed only because the
    // controller had no company-ownership check — it now correctly refuses a
    // caller who does not own the SPV. mockSPV carries
    // ParentCompanyID 'COMPANY001' (SPV tenancy is that field, not companyId —
    // the #970 alias), so the caller is given that company.
    //
    // authenticateToken guarantees req.user on every one of these routes, so a
    // fixture without it does not describe a reachable request. Cross-company,
    // scopeless and platform cases live in
    // tests/security/spvNestedOwnership.test.js.
    req.user = { userId: 'user_1', role: 'founder', companyId: 'COMPANY001' };
    res = httpMocks.createResponse();
    jest.clearAllMocks();
    // Issue #2079: faithful stand-in for the version-asserted transition —
    // re-read, evaluate the caller's precondition against THAT row, apply.
    // Stubbing it as an unconditional success would make the
    // already-liquidated case below stop testing anything.
    SPV.transitionTo.mockImplementation(
      async (spvId, nextStatus, precondition, fields = {}) => {
        const fresh = await SPV.findById(spvId) || await SPV.findOne({ SPVID: spvId });
        if (!fresh) throw new Error('SPV not found');
        if (typeof precondition === 'function') {
          const refusal = precondition(fresh);
          if (refusal) throw new Error(refusal);
        }
        return { ...fresh, ...fields, Status: nextStatus };
      }
    );
  });

  const mockSPV = {
    _id: '507f1f77bcf86cd799439011',
    SPVID: 'SPV001',
    Name: 'Test SPV',
    Purpose: 'Investment vehicle',
    CreationDate: new Date('2024-01-15'),
    // Issue #2033: was 'Active', which is not a member of
    // SPV.VALID_STATUSES either. A fixture outside the enum cannot exercise
    // the lifecycle guards it is meant to stand in for. 'raising' is a real
    // state and is open, which is what every case here assumes.
    Status: 'raising',
    ParentCompanyID: 'COMPANY001',
    ComplianceStatus: 'Compliant'
  };

  const mockInvestments = [
    { _id: 'inv001', spvId: '507f1f77bcf86cd799439011', investorId: 'INV001', investorName: 'John Doe', investmentAmount: 100000, investmentDate: new Date('2024-02-01'), equityPercentage: 10, status: 'active' },
    { _id: 'inv002', spvId: '507f1f77bcf86cd799439011', investorId: 'INV002', investorName: 'Jane Smith', investmentAmount: 250000, investmentDate: new Date('2024-02-15'), equityPercentage: 25, status: 'active' }
  ];

  const mockAssets = [
    { _id: 'asset001', spvId: '507f1f77bcf86cd799439011', name: 'Real Estate Property A', type: 'real_estate', acquisitionCost: 500000, currentValue: 550000, acquisitionDate: new Date('2024-01-20'), status: 'active', annualReturn: 12.5, irr: 15.2, multiple: 1.1 },
    { _id: 'asset002', spvId: '507f1f77bcf86cd799439011', name: 'Startup Equity', type: 'venture_capital', acquisitionCost: 200000, currentValue: 300000, acquisitionDate: new Date('2024-02-01'), status: 'active', annualReturn: 25.0, irr: 30.5, multiple: 1.5 }
  ];

  describe('getSPVInvestments', () => {
    it('should return all investments for a valid SPV', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVInvestment.find.mockResolvedValue(mockInvestments);
      await spvNestedController.getSPVInvestments(req, res);
      expect(res.statusCode).toBe(200);
      const responseData = JSON.parse(res._getData());
      expect(responseData.investments).toHaveLength(2);
      expect(responseData.totalInvested).toBe(350000);
    });

    it('should return empty array when SPV has no investments', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVInvestment.find.mockResolvedValue([]);
      await spvNestedController.getSPVInvestments(req, res);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData()).totalInvested).toBe(0);
    });

    it('should return 404 when SPV not found', async () => {
      req.params = { id: 'nonexistent' };
      SPV.findById.mockResolvedValue(null);
      SPV.findOne.mockResolvedValue(null);
      await spvNestedController.getSPVInvestments(req, res);
      expect(res.statusCode).toBe(404);
    });

    it('should return 400 for invalid SPV ID format', async () => {
      req.params = { id: '123456789012345678901234' };
      await spvNestedController.getSPVInvestments(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('should return 500 on database error', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      SPV.findById.mockRejectedValue(new Error('Database error'));
      await spvNestedController.getSPVInvestments(req, res);
      expect(res.statusCode).toBe(500);
    });
  });

  describe('getSPVPerformance', () => {
    it('should return performance metrics for a valid SPV', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVAsset.find.mockResolvedValue(mockAssets);
      await spvNestedController.getSPVPerformance(req, res);
      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res._getData());
      expect(data).toHaveProperty('nav');
      expect(data).toHaveProperty('roi');
    });

    it('should calculate correct NAV from assets', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVAsset.find.mockResolvedValue(mockAssets);
      await spvNestedController.getSPVPerformance(req, res);
      const data = JSON.parse(res._getData());
      expect(data.nav).toBe(850000);
      expect(data.totalInvestment).toBe(700000);
    });

    it('should return 404 when SPV not found', async () => {
      req.params = { id: 'nonexistent' };
      SPV.findById.mockResolvedValue(null);
      SPV.findOne.mockResolvedValue(null);
      await spvNestedController.getSPVPerformance(req, res);
      expect(res.statusCode).toBe(404);
    });

    it('should return zero values when no assets', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVAsset.find.mockResolvedValue([]);
      await spvNestedController.getSPVPerformance(req, res);
      expect(JSON.parse(res._getData()).nav).toBe(0);
    });

    it('should return 500 on database error', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      SPV.findById.mockRejectedValue(new Error('Database error'));
      await spvNestedController.getSPVPerformance(req, res);
      expect(res.statusCode).toBe(500);
    });
  });

  describe('getSPVReport', () => {
    it('should generate summary report', async () => {
      req.params = { id: '507f1f77bcf86cd799439011', type: 'summary' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVAsset.find.mockResolvedValue(mockAssets);
      SPVInvestment.find.mockResolvedValue(mockInvestments);
      await spvNestedController.getSPVReport(req, res);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData()).reportType).toBe('summary');
    });

    it('should generate detailed report', async () => {
      req.params = { id: '507f1f77bcf86cd799439011', type: 'detailed' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVAsset.find.mockResolvedValue(mockAssets);
      SPVInvestment.find.mockResolvedValue(mockInvestments);
      await spvNestedController.getSPVReport(req, res);
      const data = JSON.parse(res._getData());
      expect(data.reportType).toBe('detailed');
      expect(data).toHaveProperty('assets');
    });

    it('should generate tax report', async () => {
      req.params = { id: '507f1f77bcf86cd799439011', type: 'tax' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVAsset.find.mockResolvedValue(mockAssets);
      SPVInvestment.find.mockResolvedValue(mockInvestments);
      await spvNestedController.getSPVReport(req, res);
      expect(JSON.parse(res._getData()).reportType).toBe('tax');
    });

    it('should return 400 for invalid report type', async () => {
      req.params = { id: '507f1f77bcf86cd799439011', type: 'invalid' };
      await spvNestedController.getSPVReport(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('should return 404 when SPV not found', async () => {
      req.params = { id: 'nonexistent', type: 'summary' };
      SPV.findById.mockResolvedValue(null);
      SPV.findOne.mockResolvedValue(null);
      await spvNestedController.getSPVReport(req, res);
      expect(res.statusCode).toBe(404);
    });

    it('should return 500 on database error', async () => {
      req.params = { id: '507f1f77bcf86cd799439011', type: 'summary' };
      SPV.findById.mockRejectedValue(new Error('Database error'));
      await spvNestedController.getSPVReport(req, res);
      expect(res.statusCode).toBe(500);
    });
  });

  describe('closeSPV', () => {
    it('should wind up a wired SPV without active assets', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      req.body = { reason: 'Investment objectives met' };
      // Issue #2066: only `wired -> wound_up` is a lifecycle edge, and the
      // write goes through the version-asserted transitionTo (stubbed in
      // beforeEach to re-read via findOne/findById).
      const wired = { ...mockSPV, Status: 'wired' };
      SPV.findById.mockResolvedValue(wired);
      SPV.findOne.mockResolvedValue(wired);
      SPVAsset.find.mockResolvedValue([]);
      await spvNestedController.closeSPV(req, res);
      expect(res.statusCode).toBe(200);
      const persisted = JSON.parse(res._getData()).spv.Status;
      expect(SPV.VALID_STATUSES).toContain(persisted);
      expect(persisted).toBe(SPV.WOUND_UP_STATUS);
    });

    it('should return 400 when trying to close an SPV that was liquidated', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      req.body = { reason: 'Already closed' };
      // Issue #2033: was Status 'Closed' — a value only this controller's own
      // buggy write produced, so the case proved nothing about a real row.
      // The state a liquidation actually leaves behind is the model's
      // LEGACY_STATUS_MAP.liquidated.
      SPV.findById.mockResolvedValue({
        ...mockSPV,
        Status: SPV.LEGACY_STATUS_MAP.liquidated
      });
      await spvNestedController.closeSPV(req, res);
      expect(res.statusCode).toBe(400);
      expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('should return 400 when SPV has active assets', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      req.body = { reason: 'Testing' };
      SPV.findById.mockResolvedValue({ ...mockSPV, Status: 'wired' });
      SPVAsset.find.mockResolvedValue(mockAssets);
      await spvNestedController.closeSPV(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('should return 404 when SPV not found', async () => {
      req.params = { id: 'nonexistent' };
      req.body = { reason: 'Testing' };
      SPV.findById.mockResolvedValue(null);
      SPV.findOne.mockResolvedValue(null);
      await spvNestedController.closeSPV(req, res);
      expect(res.statusCode).toBe(404);
    });

    it('should return 500 on database error', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      req.body = { reason: 'Testing' };
      SPV.findById.mockRejectedValue(new Error('Database error'));
      await spvNestedController.closeSPV(req, res);
      expect(res.statusCode).toBe(500);
    });
  });

  describe('liquidateSPV', () => {
    it('should liquidate an active SPV with assets', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      req.body = { distributionMethod: 'proportional' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVAsset.find.mockResolvedValue(mockAssets);
      SPVAsset.updateMany.mockResolvedValue({ modifiedCount: 2 });
      SPVInvestment.find.mockResolvedValue(mockInvestments);
      // Issue #2033: mirrors the real write instead of pinning 'Closed'.
      SPV.findByIdAndUpdate.mockImplementation(async (_id, update) => ({
        ...mockSPV,
        ...update
      }));
      await spvNestedController.liquidateSPV(req, res);
      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res._getData());
      expect(data.liquidationSummary.totalValue).toBe(850000);
      // The assets must be marked with a status the asset model declares —
      // this wrote the undeclared 'liquidated'.
      const assetUpdate = SPVAsset.updateMany.mock.calls[0][1];
      expect(SPVAsset.VALID_STATUSES).toContain(assetUpdate.status);
    });

    it('should return 400 when SPV has already been liquidated', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      req.body = { distributionMethod: 'proportional' };
      // Issue #2033: THE DOUBLE-PAYOUT CASE. Was Status 'Closed', which no
      // lifecycle path produces, so the guard this case claims to cover was
      // unreachable for every real SPV and a second POST /liquidate re-ran the
      // distribution. Now uses the state liquidation actually writes.
      SPV.findById.mockResolvedValue({
        ...mockSPV,
        Status: SPV.LEGACY_STATUS_MAP.liquidated
      });
      SPVAsset.find.mockResolvedValue(mockAssets);
      SPVInvestment.find.mockResolvedValue(mockInvestments);
      await spvNestedController.liquidateSPV(req, res);
      expect(res.statusCode).toBe(400);
      // A 400 returned after the assets were re-marked is not a refusal.
      expect(SPVAsset.updateMany).not.toHaveBeenCalled();
      expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('should return 400 when no assets to liquidate', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      req.body = { distributionMethod: 'proportional' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVAsset.find.mockResolvedValue([]);
      await spvNestedController.liquidateSPV(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('should return 400 for invalid distribution method', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      req.body = { distributionMethod: 'invalid' };
      await spvNestedController.liquidateSPV(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('should return 404 when SPV not found', async () => {
      req.params = { id: 'nonexistent' };
      req.body = { distributionMethod: 'proportional' };
      SPV.findById.mockResolvedValue(null);
      SPV.findOne.mockResolvedValue(null);
      await spvNestedController.liquidateSPV(req, res);
      expect(res.statusCode).toBe(404);
    });

    it('should return 500 on database error', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      req.body = { distributionMethod: 'proportional' };
      SPV.findById.mockRejectedValue(new Error('Database error'));
      await spvNestedController.liquidateSPV(req, res);
      expect(res.statusCode).toBe(500);
    });

    it('should calculate equal distributions when method is equal', async () => {
      req.params = { id: '507f1f77bcf86cd799439011' };
      req.body = { distributionMethod: 'equal' };
      SPV.findById.mockResolvedValue(mockSPV);
      SPVAsset.find.mockResolvedValue(mockAssets);
      SPVAsset.updateMany.mockResolvedValue({ modifiedCount: 2 });
      SPVInvestment.find.mockResolvedValue(mockInvestments);
      SPV.findByIdAndUpdate.mockImplementation(async (_id, update) => ({
        ...mockSPV,
        ...update
      }));
      await spvNestedController.liquidateSPV(req, res);
      const data = JSON.parse(res._getData());
      expect(data.liquidationSummary.distributions[0].distributionAmount).toBe(425000);
    });
  });
});
