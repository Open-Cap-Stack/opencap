/**
 * Investment Tracker Controller ZeroDB Migration Tests
 * Issue #20 - Batch 3 Controllers
 */

/**
 * Issue #1994: repointed from `databaseAdapter` to `models/investmentTrackerModel`.
 * The controller wrote through `databaseAdapter.create('InvestmentTracker', ...)`,
 * which resolved to a singular `investment_tracker` table nothing reads —
 * bypassing the model's validation, uniqueness pre-check and `_type` stamp.
 * The call is now one argument, not two: the model is bound to its own table.
 */
const investmentTrackerModel = require('../../../models/investmentTrackerModel');

jest.mock('../../../models/investmentTrackerModel', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

// Import controller after mocking
const { trackInvestment } = require('../../../controllers/investmentTrackerController');

describe('Investment Tracker Controller - ZeroDB Migration', () => {
  let req;
  let res;
  let next;

  // Issue #1013: trackInvestment now pins the caller's company server-side and
  // actually persists it. These fixtures previously built `req` with no `user`
  // at all — a shape that cannot occur behind authenticateToken, and exactly
  // why a dropped companyId went unnoticed here. The two assertions comparing
  // `create`'s argument to the bare four-field body were encoding the
  // company-less write as the expected contract; they now expect the company.
  const CALLER_COMPANY = 'company-123';

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      body: {},
      params: {},
      user: {
        userId: 'user-123',
        role: 'founder',
        companyId: CALLER_COMPANY,
      },
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    next = jest.fn();
  });

  describe('trackInvestment', () => {
    it('should create an investment tracking record successfully', async () => {
      const investmentData = {
        TrackID: 'TRACK001',
        Company: 'TechStartup Inc',
        EquityPercentage: 15.5,
        CurrentValue: 500000,
      };
      req.body = investmentData;

      const mockSavedInvestment = {
        _id: 'investment123',
        ...investmentData,
      };

      investmentTrackerModel.create.mockResolvedValue(mockSavedInvestment);

      await trackInvestment(req, res, next);

      // Issue #1013: the record must carry the caller's company.
      expect(investmentTrackerModel.create).toHaveBeenCalledWith({
        ...investmentData,
        companyId: CALLER_COMPANY,
      });
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(mockSavedInvestment);
    });

    it('should return 400 if TrackID is missing', async () => {
      req.body = {
        Company: 'TechStartup Inc',
        EquityPercentage: 15.5,
        CurrentValue: 500000,
      };

      await trackInvestment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: 'Missing required fields' });
    });

    it('should return 400 if Company is missing', async () => {
      req.body = {
        TrackID: 'TRACK001',
        EquityPercentage: 15.5,
        CurrentValue: 500000,
      };

      await trackInvestment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: 'Missing required fields' });
    });

    it('should return 400 if EquityPercentage is missing', async () => {
      req.body = {
        TrackID: 'TRACK001',
        Company: 'TechStartup Inc',
        CurrentValue: 500000,
      };

      await trackInvestment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: 'Missing required fields' });
    });

    it('should return 400 if CurrentValue is missing', async () => {
      req.body = {
        TrackID: 'TRACK001',
        Company: 'TechStartup Inc',
        EquityPercentage: 15.5,
      };

      await trackInvestment(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: 'Missing required fields' });
    });

    it('should call next() on database error', async () => {
      req.body = {
        TrackID: 'TRACK001',
        Company: 'TechStartup Inc',
        EquityPercentage: 15.5,
        CurrentValue: 500000,
      };

      const dbError = new Error('Database connection failed');
      investmentTrackerModel.create.mockRejectedValue(dbError);

      await trackInvestment(req, res, next);

      expect(next).toHaveBeenCalledWith(dbError);
    });

    it('should handle large numeric values', async () => {
      const investmentData = {
        TrackID: 'TRACK002',
        Company: 'BigCorp Ltd',
        EquityPercentage: 99.99,
        CurrentValue: 1000000000,
      };
      req.body = investmentData;

      const mockSavedInvestment = {
        _id: 'investment456',
        ...investmentData,
      };

      investmentTrackerModel.create.mockResolvedValue(mockSavedInvestment);

      await trackInvestment(req, res, next);

      expect(investmentTrackerModel.create).toHaveBeenCalledWith({
        ...investmentData,
        companyId: CALLER_COMPANY,
      });
      expect(res.status).toHaveBeenCalledWith(201);
    });
  });
});
