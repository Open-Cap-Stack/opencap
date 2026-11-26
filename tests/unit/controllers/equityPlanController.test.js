/**
 * EquityPlan Controller Unit Tests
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
const equityPlanController = require('../../../controllers/equityPlanController');
const databaseAdapter = require('../../../services/databaseAdapter');

describe('EquityPlan Controller', () => {
  let req, res;

  beforeEach(() => {
    req = httpMocks.createRequest();

    // Issue #894: httpMocks.createRequest() produces NO `req.user`, so every
    // request in this suite was unauthenticated — a shape that cannot occur
    // behind authenticateToken. That absence is exactly why the client-trusting
    // behaviour read as correct: with no JWT to compare against, taking
    // req.body.companyId has no tell. 'company_123' matches the fixtures used
    // by the already-scoped list tests below.
    req.user = { _id: 'u1', userId: 'u1', id: 'u1', role: 'founder', companyId: 'company_123' };

    res = httpMocks.createResponse();

    // clearAllMocks MUST precede the default stub: it resets implementations,
    // so stub-then-clear leaves an undefined-returning mock and every by-ID
    // handler 404s.
    jest.clearAllMocks();

    // The by-ID handlers now resolve-then-authorize, so findById is on the path
    // of update and delete too — those previously stubbed only the mutator,
    // because the old code wrote first and never read.
    databaseAdapter.findById.mockResolvedValue({
      _id: 'plan_123',
      planId: 'plan_123',
      companyId: 'company_123',
      name: 'Test Plan'
    });
  });

  describe('createEquityPlan', () => {
    const validPlanData = {
      planName: 'Employee Stock Option Plan',
      planType: 'ISO',
      totalShares: 1000000,
      vestingSchedule: '4 years with 1 year cliff',
      startDate: '2024-01-01'
    };

    it('should create an equity plan successfully', async () => {
      req.body = validPlanData;
      const mockSavedPlan = { _id: 'plan123', ...validPlanData };
      databaseAdapter.create.mockResolvedValue(mockSavedPlan);

      await equityPlanController.createEquityPlan(req, res);

      expect(databaseAdapter.create).toHaveBeenCalledWith('EquityPlan', validPlanData);
      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res._getData())).toEqual(mockSavedPlan);
    });

    it('should return 400 on validation error', async () => {
      req.body = validPlanData;
      databaseAdapter.create.mockRejectedValue(new Error('Validation error'));

      await equityPlanController.createEquityPlan(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });

  describe('getEquityPlans', () => {
    it('should return all equity plans', async () => {
      req = httpMocks.createRequest({ user: { companyId: 'company_123' } });
      res = httpMocks.createResponse();
      const mockPlans = [
        { _id: 'plan1', planName: 'Plan A', totalShares: 1000000 },
        { _id: 'plan2', planName: 'Plan B', totalShares: 2000000 }
      ];
      databaseAdapter.find.mockResolvedValue(mockPlans);

      await equityPlanController.getEquityPlans(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('EquityPlan', { companyId: 'company_123' });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual(mockPlans);
    });

    it('should return empty array when no plans exist', async () => {
      databaseAdapter.find.mockResolvedValue([]);

      await equityPlanController.getEquityPlans(req, res);

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual([]);
    });

    it('should return 500 on database error', async () => {
      req = httpMocks.createRequest({ user: { companyId: 'company_123' } });
      res = httpMocks.createResponse();
      databaseAdapter.find.mockRejectedValue(new Error('Database error'));

      await equityPlanController.getEquityPlans(req, res);

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });

  describe('getEquityPlanById', () => {
    it('should return equity plan by ID', async () => {
      const mockPlan = { _id: 'plan123', companyId: 'company_123', planName: 'Plan A', totalShares: 1000000 };
      req.params = { id: 'plan123' };
      databaseAdapter.findById.mockResolvedValue(mockPlan);

      await equityPlanController.getEquityPlanById(req, res);

      expect(databaseAdapter.findById).toHaveBeenCalledWith('EquityPlan', 'plan123');
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual(mockPlan);
    });

    it('should return 404 when plan not found', async () => {
      req.params = { id: 'nonexistent' };
      databaseAdapter.findById.mockResolvedValue(null);

      await equityPlanController.getEquityPlanById(req, res);

      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Equity plan not found');
    });

    it('should return 500 on database error', async () => {
      req.params = { id: 'plan123' };
      databaseAdapter.findById.mockRejectedValue(new Error('Database error'));

      await equityPlanController.getEquityPlanById(req, res);

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });

  describe('updateEquityPlan', () => {
    it('should update equity plan successfully', async () => {
      req.params = { id: 'plan123' };
      req.body = { planName: 'Updated Plan Name', totalShares: 1500000 };
      const mockUpdatedPlan = { _id: 'plan123', planName: 'Updated Plan Name', totalShares: 1500000 };
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockUpdatedPlan);

      await equityPlanController.updateEquityPlan(req, res);

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith('EquityPlan', 'plan123', req.body, { new: true });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual(mockUpdatedPlan);
    });

    it('should return 404 when plan not found', async () => {
      req.params = { id: 'nonexistent' };
      req.body = { planName: 'Updated Plan Name' };
      // Issue #894: this stubbed the MUTATOR to null and expected a 404, but
      // databaseAdapter's findByIdAndUpdate/Delete return the raw ZeroDB result
      // (a count object), always truthy — so `if (!plan)` was dead code and
      // acting on a nonexistent id reported success. Now driven from findById,
      // which runs before the write, so the 404 is real for the first time.
      databaseAdapter.findById.mockResolvedValue(null);

      await equityPlanController.updateEquityPlan(req, res);

      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Equity plan not found');
    });

    it('should return 400 on validation error', async () => {
      req.params = { id: 'plan123' };
      req.body = { totalShares: -1000 };
      databaseAdapter.findByIdAndUpdate.mockRejectedValue(new Error('Validation error'));

      await equityPlanController.updateEquityPlan(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });

  describe('deleteEquityPlan', () => {
    it('should delete equity plan successfully', async () => {
      req.params = { id: 'plan123' };
      const mockDeletedPlan = { _id: 'plan123', planName: 'Plan A' };
      databaseAdapter.findByIdAndDelete.mockResolvedValue(mockDeletedPlan);

      await equityPlanController.deleteEquityPlan(req, res);

      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('EquityPlan', 'plan123');
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Equity plan deleted');
    });

    it('should return 404 when plan not found', async () => {
      req.params = { id: 'nonexistent' };
      // Issue #894: this stubbed the MUTATOR to null and expected a 404, but
      // databaseAdapter's findByIdAndUpdate/Delete return the raw ZeroDB result
      // (a count object), always truthy — so `if (!plan)` was dead code and
      // acting on a nonexistent id reported success. Now driven from findById,
      // which runs before the write, so the 404 is real for the first time.
      databaseAdapter.findById.mockResolvedValue(null);

      await equityPlanController.deleteEquityPlan(req, res);

      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Equity plan not found');
    });

    it('should return 500 on database error', async () => {
      req.params = { id: 'plan123' };
      databaseAdapter.findByIdAndDelete.mockRejectedValue(new Error('Database error'));

      await equityPlanController.deleteEquityPlan(req, res);

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });
});
