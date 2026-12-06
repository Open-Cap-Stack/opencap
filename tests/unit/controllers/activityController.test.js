/**
 * Activity Controller Tests
 *
 * Issue #20: Migrate remaining controllers to ZeroDB (Batch 2)
 * Issue #124: Updated for new filtering response format
 *
 * Tests for the activity controller using DatabaseAdapter for ZeroDB migration
 * Follows TDD pattern: Red -> Green -> Refactor
 */

const httpMocks = require('node-mocks-http');
const activityController = require('../../../controllers/activityController');
const databaseAdapter = require('../../../services/databaseAdapter');
const Activity = require('../../../models/Activity');

// Mock the database adapter (still used by the write handlers)
jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  count: jest.fn()
}));

// Issue #2229: the READ handlers (getActivities, getActivityById) now go
// through the Activity model (audit_logs + isActivityRow discriminator), so
// their collaborators are mocked here. The write handlers still use the adapter.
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
      // Issue #1305: this fixture carried NO req.user, so it was asserting
      // that an unauthenticated caller may write an activity naming any
      // tenant — the exact defect #1305 reports. createActivity now pins
      // companyId from the JWT and refuses a caller with no company scope, so
      // the test needs an authenticated caller to exercise the happy path.
      req.user = { userId: 'USER-001', role: 'founder', companyId: 'COMP-001' };

      const mockCreatedActivity = {
        _id: 'mongo_123',
        ...activityData
      };

      databaseAdapter.create.mockResolvedValue(mockCreatedActivity);

      await activityController.createActivity(req, res);

      expect(res.statusCode).toBe(201);
      // Issue #1305: `companyId` is now pinned from the JWT rather than taken
      // from the body. Asserted with objectContaining plus an explicit
      // companyId check rather than a verbatim payload match, so the
      // assertion is about the TENANCY contract and does not re-break on the
      // next unrelated field added to an activity.
      //
      // Note `CompanyId` (capital C) survives: it is NOT one of
      // COMPANY_ID_ALIASES and resourceCompanyId returns null for it, so it is
      // an inert field in this fixture rather than a tenancy spelling. Left
      // through deliberately — stripping it would be the over-broad removal
      // that silently drops real payload.
      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'Activity',
        expect.objectContaining({ ...activityData, companyId: 'COMP-001' })
      );
    });

    it('should return 400 when activity data is invalid', async () => {
      req.body = {}; // Empty body
      // Issue #1305: an authenticated caller, so this still reaches the data
      // layer and exercises the 400 path. Without a user it would now answer
      // 403 before validation ever ran, and this case would be testing the
      // scope gate instead of the validation it is named for.
      req.user = { userId: 'USER-001', role: 'founder', companyId: 'COMP-001' };

      databaseAdapter.create.mockRejectedValue(new Error('Validation error'));

      await activityController.createActivity(req, res);

      expect(res.statusCode).toBe(400);
    });

    it('should handle database errors gracefully', async () => {
      req.body = {
        ActivityID: 'ACT-001',
        Type: 'EQUITY_GRANT'
      };

      databaseAdapter.create.mockRejectedValue(new Error('Database connection failed'));

      await activityController.createActivity(req, res);

      expect(res.statusCode).toBe(400);
    });
  });

  describe('getActivities', () => {
    it('should return all activities with pagination info', async () => {
      const mockActivities = [
        { _id: 'mongo_1', ActivityID: 'ACT-001', Type: 'EQUITY_GRANT' },
        { _id: 'mongo_2', ActivityID: 'ACT-002', Type: 'SHARE_TRANSFER' }
      ];

      Activity.find.mockResolvedValue(mockActivities);
      Activity.countDocuments.mockResolvedValue(2);

      await activityController.getActivities(req, res);

      expect(res.statusCode).toBe(200);
      // Issue #893: this used to assert an empty `{}` filter — i.e. that the
      // query was unconstrained and returned EVERY tenant's activities. That
      // was the leak. The read is now always company-scoped.
      // Issue #2229: the read now goes through the Activity model, so the
      // model-name argument is gone from the call.
      expect(Activity.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: 'COMP-001' }), expect.any(Object)
      );
      const data = JSON.parse(res._getData());
      expect(data).toHaveProperty('activities');
      expect(data).toHaveProperty('total');
      expect(data).toHaveProperty('hasMore');
    });

    it('should return empty array when no activities exist', async () => {
      Activity.find.mockResolvedValue([]);
      Activity.countDocuments.mockResolvedValue(0);

      await activityController.getActivities(req, res);

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res._getData());
      expect(data.activities).toEqual([]);
      expect(data.total).toBe(0);
      expect(data.hasMore).toBe(false);
    });

    it('should handle database errors', async () => {
      Activity.find.mockRejectedValue(new Error('Database error'));

      await activityController.getActivities(req, res);

      expect(res.statusCode).toBe(500);
    });

    it('should support pagination with page parameter', async () => {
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

      // Issue #2229: getActivityById resolves through the model —
      // findByActivityId (business id) first, then findById (_id/row_id). For a
      // bare _id lookup the business-id finder misses and the _id finder hits.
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

    it('should handle invalid ID format', async () => {
      req.params = { id: 'invalid-id' };

      Activity.findByActivityId.mockRejectedValue(new Error('Invalid ID format'));

      await activityController.getActivityById(req, res);

      expect(res.statusCode).toBe(500);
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

    it('should handle validation errors during update', async () => {
      req.params = { id: 'mongo_123' };
      req.body = { Type: 'INVALID_TYPE' };

      databaseAdapter.findById.mockResolvedValue({ _id: 'mongo_123', companyId: 'COMP-001' });
      databaseAdapter.findByIdAndUpdate.mockRejectedValue(new Error('Validation error'));

      await activityController.updateActivity(req, res);

      expect(res.statusCode).toBe(400);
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

    // Issue #904: this previously asserted that DELETE reported success for an
    // id that was never there — it deleted unconditionally with no existence or
    // ownership check. A missing record is now a 404 and no delete is attempted.
    it('should return 404 when the activity does not exist', async () => {
      req.params = { id: 'nonexistent_id' };

      databaseAdapter.findById.mockResolvedValue(null);

      await activityController.deleteActivity(req, res);

      expect(res.statusCode).toBe(404);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('should handle database errors during delete', async () => {
      req.params = { id: 'mongo_123' };

      databaseAdapter.findById.mockResolvedValue({ _id: 'mongo_123', companyId: 'COMP-001' });
      databaseAdapter.findByIdAndDelete.mockRejectedValue(new Error('Database error'));

      await activityController.deleteActivity(req, res);

      expect(res.statusCode).toBe(500);
    });
  });

  describe('ZeroDB Migration Specific Tests', () => {
    it('should work in zerodb-only mode', async () => {
      // Verify that the controller works when databaseAdapter is in zerodb-only mode
      req.body = {
        ActivityID: 'ACT-001',
        Type: 'EQUITY_GRANT'
      };

      const zerodbResult = {
        id: 'zero_123',
        ActivityID: 'ACT-001',
        Type: 'EQUITY_GRANT'
      };

      databaseAdapter.create.mockResolvedValue(zerodbResult);

      await activityController.createActivity(req, res);

      expect(res.statusCode).toBe(201);
    });

    it('should handle parallel mode consistency', async () => {
      req.params = { id: 'mongo_123' };

      // Simulate parallel mode returning MongoDB result
      const parallelResult = {
        _id: 'mongo_123',
        ActivityID: 'ACT-001'
      };

      // Issue #2229: resolved through the model now.
      Activity.findByActivityId.mockResolvedValue(null);
      Activity.findById.mockResolvedValue(parallelResult);

      await activityController.getActivityById(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getData();
      // Handle both string and object response
      const activity = typeof data === 'string' ? JSON.parse(data) : data;
      expect(activity.ActivityID).toBe('ACT-001');
    });
  });
});
