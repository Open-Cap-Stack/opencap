/**
 * Activity Controller Tests
 *
 * Issue #20: Migrate remaining controllers to ZeroDB (Batch 2)
 *
 * Tests for the activity controller using DatabaseAdapter for ZeroDB migration
 * Follows TDD pattern: Red -> Green -> Refactor
 */

const httpMocks = require('node-mocks-http');
const activityController = require('../../../controllers/activityController');
const databaseAdapter = require('../../../services/databaseAdapter');
const Activity = require('../../../models/Activity');

// Mock the database adapter (still used by the write handlers)
jest.mock('../../../services/databaseAdapter');

// Issue #2229: the read handlers go through the Activity model now.
jest.mock('../../../models/Activity', () => ({
  find: jest.fn(),
  countDocuments: jest.fn(),
  findByActivityId: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

describe('ActivityController', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    // Issue #893: these routes sit behind authenticateToken, so req.user is
    // always present in production. Omitting it stopped reflecting reality once
    // the company scope became auth-derived — an absent user now correctly
    // matches nothing rather than every tenant's rows. An admin is used so the
    // companyId query param (the behaviour issue #124 specified) still applies.
    req.user = { userId: 'admin-1', role: 'super_admin', companyId: 'COMP-001' };
    res = httpMocks.createResponse();
  });

  describe('createActivity', () => {
    it('should create an activity successfully', async () => {
      const activityData = {
        ActivityID: 'ACT-001',
        Type: 'EQUITY_GRANT',
        Description: 'New equity grant issued',
        Timestamp: new Date().toISOString(),
        UserId: 'USER-001',
        CompanyId: 'COMP-001'
      };

      req.body = activityData;
      // Issue #1305: this fixture carried NO req.user, so it asserted that an
      // unauthenticated caller may write an activity naming any tenant — the
      // defect #1305 reports. createActivity now pins companyId from the JWT.
      // (Near-duplicate of the same case in activityController.test.js; both
      // needed the same correction, which is itself why the original defect
      // survived two suites.)
      req.user = { userId: 'USER-001', role: 'founder', companyId: 'COMP-001' };

      const mockCreatedActivity = {
        _id: 'mongo_123',
        ...activityData
      };

      databaseAdapter.create.mockResolvedValue(mockCreatedActivity);

      await activityController.createActivity(req, res);

      expect(res.statusCode).toBe(201);
      // objectContaining plus an explicit companyId check: the assertion is
      // about the TENANCY contract, not a verbatim payload, so it does not
      // re-break on the next field added to an activity. `CompanyId` (capital
      // C) survives because it is not one of COMPANY_ID_ALIASES and
      // resourceCompanyId returns null for it — an inert fixture field, not a
      // tenancy spelling.
      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'Activity',
        expect.objectContaining({ ...activityData, companyId: 'COMP-001' })
      );
    });

    it('should return 400 when activity data is invalid', async () => {
      req.body = {}; // Empty body
      // Issue #1305: authenticated, so this still reaches the data layer and
      // tests the validation path it is named for rather than the scope gate.
      req.user = { userId: 'USER-001', role: 'founder', companyId: 'COMP-001' };

      databaseAdapter.create.mockRejectedValue(new Error('Validation error'));

      await activityController.createActivity(req, res);

      expect(res.statusCode).toBe(400);
    });
  });

  describe('getActivities', () => {
    it('should return all activities', async () => {
      const mockActivities = [
        { _id: 'mongo_1', ActivityID: 'ACT-001', Type: 'EQUITY_GRANT' },
        { _id: 'mongo_2', ActivityID: 'ACT-002', Type: 'SHARE_TRANSFER' }
      ];

      Activity.find.mockResolvedValue(mockActivities);
      Activity.countDocuments.mockResolvedValue(mockActivities.length);

      await activityController.getActivities(req, res);

      expect(res.statusCode).toBe(200);
      // Issue #2229: read through the model; no model-name argument.
      expect(Activity.find).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'COMP-001' }), expect.any(Object));
    });

    it('should support pagination', async () => {
      req.query = { page: 2, limit: 10 };
      const mockActivities = [{ _id: 'mongo_1', ActivityID: 'ACT-001' }];

      Activity.find.mockResolvedValue(mockActivities);
      Activity.countDocuments.mockResolvedValue(15);

      await activityController.getActivities(req, res);

      expect(Activity.find).toHaveBeenCalledWith(
        // Issue #893: the read is now always company-scoped, never an empty filter.
        expect.objectContaining({ companyId: 'COMP-001' }),
        expect.objectContaining({ skip: 10, limit: 10 })
      );
    });
  });

  describe('getActivityById', () => {
    it('should return activity by ID', async () => {
      req.params = { id: 'mongo_123' };
      const mockActivity = {
        _id: 'mongo_123',
        ActivityID: 'ACT-001',
        Type: 'EQUITY_GRANT'
      };

      // Issue #2229: resolved through the model — business id first, then _id.
      Activity.findByActivityId.mockResolvedValue(null);
      Activity.findById.mockResolvedValue(mockActivity);

      await activityController.getActivityById(req, res);

      expect(res.statusCode).toBe(200);
      expect(Activity.findById).toHaveBeenCalledWith('mongo_123');
    });

    it('should return 404 when activity not found', async () => {
      req.params = { id: 'nonexistent_id' };

      Activity.findByActivityId.mockResolvedValue(null);
      Activity.findById.mockResolvedValue(null);

      await activityController.getActivityById(req, res);

      expect(res.statusCode).toBe(404);
    });
  });

  describe('updateActivity', () => {
    it('should update an activity successfully', async () => {
      req.params = { id: 'mongo_123' };
      req.body = { Description: 'Updated description' };

      const mockUpdatedActivity = {
        _id: 'mongo_123',
        ActivityID: 'ACT-001',
        Description: 'Updated description'
      };

      // Issue #904: update now resolves and authorizes the record first.

      databaseAdapter.findById.mockResolvedValue({ _id: req.params.id, companyId: 'COMP-001' });

      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockUpdatedActivity);

      await activityController.updateActivity(req, res);

      expect(res.statusCode).toBe(200);
      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'Activity',
        'mongo_123',
        req.body,
        expect.any(Object)
      );
    });

    it('should return 404 when activity to update not found', async () => {
      req.params = { id: 'nonexistent_id' };
      req.body = { Description: 'Updated description' };

      // Issue #904: the pre-read is what establishes existence now.
      databaseAdapter.findById.mockResolvedValue(null);
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);

      await activityController.updateActivity(req, res);

      expect(res.statusCode).toBe(404);
      // And nothing may be written for a record that does not exist.
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('deleteActivity', () => {
    it('should delete an activity successfully', async () => {
      req.params = { id: 'mongo_123' };

      // Issue #904: delete now resolves and authorizes the record first.

      databaseAdapter.findById.mockResolvedValue({ _id: req.params.id, companyId: 'COMP-001' });

      databaseAdapter.findByIdAndDelete.mockResolvedValue({ _id: 'mongo_123' });

      await activityController.deleteActivity(req, res);

      expect(res.statusCode).toBe(200);
      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('Activity', 'mongo_123');
    });
  });
});
