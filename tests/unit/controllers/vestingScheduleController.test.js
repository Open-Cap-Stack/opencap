/**
 * VestingSchedule Controller Unit Tests
 * Issue #78: Implement Automated Vesting Schedules
 * TDD Red Phase: Tests written before implementation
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

jest.mock('../../../services/vestingCalculatorService', () => ({
  calculateVestedShares: jest.fn(),
  calculateAcceleration: jest.fn(),
  getNextVestingEvent: jest.fn(),
  generateVestingTimeline: jest.fn(),
  getVisualizationData: jest.fn()
}));

// Issue #1428: accelerate/pause/resume/terminate no longer write through
// databaseAdapter — they delegate to the model, which version-asserts the
// write. Mocked so these stay controller-level cases; the concurrency
// behaviour itself is covered by tests/unit/models/vestingScheduleRace.test.js.
jest.mock('../../../models/VestingSchedule', () => ({
  accelerateGuarded: jest.fn(),
  pauseGuarded: jest.fn(),
  resumeGuarded: jest.fn(),
  terminateGuarded: jest.fn()
}));

const httpMocks = require('node-mocks-http');
const vestingScheduleController = require('../../../controllers/vestingScheduleController');
const databaseAdapter = require('../../../services/databaseAdapter');
const VestingScheduleModel = require('../../../models/VestingSchedule');
const VestingCalculatorService = require('../../../services/vestingCalculatorService');

/**
 * Issue #908: every request in this suite is now authenticated, and every
 * schedule fixture carries the SAME companyId the caller has.
 *
 * `httpMocks.createRequest()` yields no `req.user` at all, so before #908 this
 * whole suite exercised the controller as an anonymous, company-less caller —
 * which is a large part of why it passed while every by-id handler was missing
 * its company-ownership check. A fixture with no tenancy and a caller with no
 * company cannot disagree about tenancy, so there was nothing for the absent
 * check to have caught.
 *
 * The cross-tenant refusals live in
 * tests/security/vestingScheduleOwnership.test.js; this suite's job is the
 * happy path, so it is given a caller who legitimately owns the records.
 */
const TEST_COMPANY_ID = 'COMP-test-vesting';
const TEST_USER = {
  _id: 'user-1',
  userId: 'user-1',
  role: 'founder',
  companyId: TEST_COMPANY_ID
};

describe('VestingSchedule Controller', () => {
  let req, res;

  beforeEach(() => {
    req = httpMocks.createRequest();
    req.user = { ...TEST_USER };
    res = httpMocks.createResponse();
    jest.clearAllMocks();

    // Issue #1428: the guarded model writes resolve to the post-write row.
    // Individual cases override these where they assert on the payload.
    VestingScheduleModel.accelerateGuarded.mockResolvedValue({ scheduleId: 'VS-1', status: 'active' });
    VestingScheduleModel.pauseGuarded.mockResolvedValue({ scheduleId: 'VS-1', status: 'paused' });
    VestingScheduleModel.resumeGuarded.mockResolvedValue({ scheduleId: 'VS-1', status: 'active' });
    VestingScheduleModel.terminateGuarded.mockResolvedValue({ scheduleId: 'VS-1', status: 'terminated' });
  });

  describe('createVestingSchedule', () => {
    const validScheduleData = {
      equityPlanId: 'plan123',
      stakeholderId: 'stakeholder123',
      totalShares: 10000,
      grantDate: '2023-01-01',
      vestingStartDate: '2023-01-01',
      cliffPeriodMonths: 12,
      vestingPeriodMonths: 48,
      vestingFrequency: 'monthly'
    };

    it('should create a vesting schedule successfully', async () => {
      req.body = validScheduleData;
      const mockSavedSchedule = { _id: 'schedule123', ...validScheduleData };
      databaseAdapter.create.mockResolvedValue(mockSavedSchedule);

      await vestingScheduleController.createVestingSchedule(req, res);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'VestingSchedule',
        expect.objectContaining({
          ...validScheduleData,
          vestedShares: 0,
          unvestedShares: 10000,
          status: 'active'
        })
      );
      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res._getData())).toHaveProperty('_id', 'schedule123');
    });

    it('should return 400 on validation error', async () => {
      req.body = { ...validScheduleData, totalShares: -1000 };
      databaseAdapter.create.mockRejectedValue(new Error('Validation error'));

      await vestingScheduleController.createVestingSchedule(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });

    it('should auto-generate scheduleId if not provided', async () => {
      req.body = validScheduleData;
      databaseAdapter.create.mockResolvedValue({ _id: 'schedule123', scheduleId: 'VS-123' });

      await vestingScheduleController.createVestingSchedule(req, res);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'VestingSchedule',
        expect.objectContaining({
          scheduleId: expect.stringMatching(/^VS-/)
        })
      );
    });
  });

  describe('getVestingSchedules', () => {
    it('should return all vesting schedules', async () => {
      const mockSchedules = [
        { _id: 'schedule1', totalShares: 10000 },
        { _id: 'schedule2', totalShares: 20000 }
      ];
      databaseAdapter.find.mockResolvedValue(mockSchedules);

      await vestingScheduleController.getVestingSchedules(req, res);

      // The list query is scoped to the caller's company (#1126), so the
      // filter is no longer empty even with no query params.
      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'VestingSchedule',
        { companyId: TEST_COMPANY_ID }
      );
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual(mockSchedules);
    });

    it('should filter by stakeholderId', async () => {
      req.query = { stakeholderId: 'stakeholder123' };
      databaseAdapter.find.mockResolvedValue([]);

      await vestingScheduleController.getVestingSchedules(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'VestingSchedule',
        { companyId: TEST_COMPANY_ID, stakeholderId: 'stakeholder123' }
      );
    });

    it('should filter by status', async () => {
      req.query = { status: 'active' };
      databaseAdapter.find.mockResolvedValue([]);

      await vestingScheduleController.getVestingSchedules(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'VestingSchedule',
        { companyId: TEST_COMPANY_ID, status: 'active' }
      );
    });

    it('should return 500 on database error', async () => {
      databaseAdapter.find.mockRejectedValue(new Error('Database error'));

      await vestingScheduleController.getVestingSchedules(req, res);

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });

  describe('getVestingScheduleById', () => {
    it('should return vesting schedule by ID', async () => {
      const mockSchedule = { _id: 'schedule123', companyId: TEST_COMPANY_ID, totalShares: 10000 };
      req.params = { id: 'schedule123' };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);

      await vestingScheduleController.getVestingScheduleById(req, res);

      expect(databaseAdapter.findById).toHaveBeenCalledWith('VestingSchedule', 'schedule123');
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual(mockSchedule);
    });

    it('should return 404 when schedule not found', async () => {
      req.params = { id: 'nonexistent' };
      databaseAdapter.findById.mockResolvedValue(null);

      await vestingScheduleController.getVestingScheduleById(req, res);

      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Vesting schedule not found');
    });
  });

  describe('updateVestingSchedule', () => {
    it('should update vesting schedule successfully', async () => {
      req.params = { id: 'schedule123' };
      req.body = { cliffPeriodMonths: 6 };
      const mockUpdatedSchedule = { _id: 'schedule123', companyId: TEST_COMPANY_ID, cliffPeriodMonths: 6 };
      // #908: the handler now resolves the record and checks ownership BEFORE
      // writing, so the read has to be mocked too.
      databaseAdapter.findById.mockResolvedValue({
        _id: 'schedule123',
        companyId: TEST_COMPANY_ID,
        cliffPeriodMonths: 12
      });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockUpdatedSchedule);

      await vestingScheduleController.updateVestingSchedule(req, res);

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'VestingSchedule',
        'schedule123',
        // Tenancy fields are stripped from the payload for company-scoped
        // callers (#908), so the body is no longer passed through verbatim.
        expect.objectContaining({ cliffPeriodMonths: 6 }),
        { new: true }
      );
      expect(res.statusCode).toBe(200);
    });

    it('should return 404 when schedule not found', async () => {
      req.params = { id: 'nonexistent' };
      req.body = { cliffPeriodMonths: 6 };
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);

      await vestingScheduleController.updateVestingSchedule(req, res);

      expect(res.statusCode).toBe(404);
    });
  });

  describe('deleteVestingSchedule', () => {
    it('should delete vesting schedule successfully', async () => {
      req.params = { id: 'schedule123' };
      const mockDeletedSchedule = { _id: 'schedule123', companyId: TEST_COMPANY_ID };
      // #908: ownership is resolved before the destructive call.
      databaseAdapter.findById.mockResolvedValue(mockDeletedSchedule);
      databaseAdapter.findByIdAndDelete.mockResolvedValue(mockDeletedSchedule);

      await vestingScheduleController.deleteVestingSchedule(req, res);

      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('VestingSchedule', 'schedule123');
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Vesting schedule deleted');
    });

    it('should return 404 when schedule not found', async () => {
      req.params = { id: 'nonexistent' };
      databaseAdapter.findByIdAndDelete.mockResolvedValue(null);

      await vestingScheduleController.deleteVestingSchedule(req, res);

      expect(res.statusCode).toBe(404);
    });
  });

  describe('calculateVesting', () => {
    it('should calculate current vesting status', async () => {
      req.params = { id: 'schedule123' };
      const mockSchedule = {
        _id: 'schedule123',
        companyId: TEST_COMPANY_ID,
        totalShares: 10000,
        grantDate: new Date('2023-01-01'),
        vestingStartDate: new Date('2023-01-01'),
        cliffPeriodMonths: 12,
        vestingPeriodMonths: 48,
        vestingFrequency: 'monthly'
      };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingCalculatorService.calculateVestedShares.mockReturnValue({
        vestedShares: 2500,
        unvestedShares: 7500,
        vestingPercentage: 25
      });

      await vestingScheduleController.calculateVesting(req, res);

      expect(VestingCalculatorService.calculateVestedShares).toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      const response = JSON.parse(res._getData());
      expect(response).toHaveProperty('vestedShares', 2500);
      expect(response).toHaveProperty('unvestedShares', 7500);
    });

    it('should allow calculation for specific date', async () => {
      req.params = { id: 'schedule123' };
      req.query = { date: '2024-06-01' };
      const mockSchedule = { _id: 'schedule123', companyId: TEST_COMPANY_ID, totalShares: 10000 };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingCalculatorService.calculateVestedShares.mockReturnValue({
        vestedShares: 3750,
        unvestedShares: 6250,
        vestingPercentage: 37.5
      });

      await vestingScheduleController.calculateVesting(req, res);

      expect(VestingCalculatorService.calculateVestedShares).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Date)
      );
    });
  });

  describe('applyAcceleration', () => {
    it('should apply acceleration to schedule', async () => {
      req.params = { id: 'schedule123' };
      req.body = {
        type: 'change_of_control',
        date: '2024-06-01'
      };
      const mockSchedule = {
        _id: 'schedule123',
        // Issue #1428: the write is keyed on the authorized schedule's own
        // business id now, not on req.params.id.
        scheduleId: 'VS-001',
        companyId: TEST_COMPANY_ID,
        totalShares: 10000,
        accelerationTerms: {
          singleTrigger: { enabled: true, accelerationPercentage: 100 }
        }
      };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingCalculatorService.calculateAcceleration.mockReturnValue({
        acceleratedShares: 10000,
        newVestedShares: 10000,
        previousVestedShares: 0,
        accelerationType: 'single_trigger'
      });
      VestingScheduleModel.accelerateGuarded.mockResolvedValue({
        ...mockSchedule,
        vestedShares: 10000,
        status: 'accelerated'
      });

      await vestingScheduleController.applyAcceleration(req, res);

      expect(VestingCalculatorService.calculateAcceleration).toHaveBeenCalled();
      // Issue #1428: unvestedShares and the accelerated/active decision are no
      // longer computed here from the stale snapshot — the model derives both
      // against totalShares as stored at write time — so the handler forwards
      // only the figures it is responsible for.
      expect(VestingScheduleModel.accelerateGuarded).toHaveBeenCalledWith(
        'VS-001',
        expect.objectContaining({
          vestedShares: 10000,
          accelerationType: 'single_trigger'
        })
      );
      expect(res.statusCode).toBe(200);
    });

    it('should return 400 if acceleration not applicable', async () => {
      req.params = { id: 'schedule123' };
      req.body = { type: 'change_of_control', date: '2024-06-01' };
      const mockSchedule = {
        _id: 'schedule123',
        companyId: TEST_COMPANY_ID,
        accelerationTerms: {
          singleTrigger: { enabled: false },
          doubleTrigger: { enabled: false }
        }
      };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingCalculatorService.calculateAcceleration.mockReturnValue({
        acceleratedShares: 0,
        accelerationType: null
      });

      await vestingScheduleController.applyAcceleration(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Acceleration not applicable');
    });
  });

  describe('getVestingTimeline', () => {
    it('should return vesting timeline', async () => {
      req.params = { id: 'schedule123' };
      const mockSchedule = { _id: 'schedule123', companyId: TEST_COMPANY_ID, totalShares: 10000 };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingCalculatorService.generateVestingTimeline.mockReturnValue([
        { eventDate: '2024-01-01', eventType: 'cliff', sharesToVest: 2500 },
        { eventDate: '2024-02-01', eventType: 'periodic', sharesToVest: 208 }
      ]);

      await vestingScheduleController.getVestingTimeline(req, res);

      expect(VestingCalculatorService.generateVestingTimeline).toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      const response = JSON.parse(res._getData());
      expect(response).toHaveProperty('timeline');
      expect(response.timeline.length).toBe(2);
    });
  });

  describe('getVisualizationData', () => {
    it('should return data for visualization', async () => {
      req.params = { id: 'schedule123' };
      const mockSchedule = { _id: 'schedule123', companyId: TEST_COMPANY_ID, totalShares: 10000 };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingCalculatorService.getVisualizationData.mockReturnValue({
        labels: ['Q1 2023', 'Q2 2023'],
        vestedData: [0, 0],
        unvestedData: [10000, 10000],
        milestones: [{ type: 'cliff', date: '2024-01-01' }]
      });

      await vestingScheduleController.getVisualizationData(req, res);

      expect(VestingCalculatorService.getVisualizationData).toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      const response = JSON.parse(res._getData());
      expect(response).toHaveProperty('labels');
      expect(response).toHaveProperty('vestedData');
      expect(response).toHaveProperty('unvestedData');
      expect(response).toHaveProperty('milestones');
    });
  });

  describe('pauseVestingSchedule', () => {
    it('should pause active vesting schedule', async () => {
      req.params = { id: 'schedule123' };
      // Issue #1428: scheduleId added — the write is keyed on the authorized
      // schedule's own business id now, not on req.params.id, so a fixture
      // without one is a shape production never produces.
      const mockSchedule = {
        _id: 'schedule123', scheduleId: 'VS-001', companyId: TEST_COMPANY_ID, status: 'active'
      };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingScheduleModel.pauseGuarded.mockResolvedValue({ ...mockSchedule, status: 'paused' });

      await vestingScheduleController.pauseVestingSchedule(req, res);

      expect(VestingScheduleModel.pauseGuarded).toHaveBeenCalledWith('VS-001');
      expect(res.statusCode).toBe(200);
    });

    it('should return 400 if schedule is not active', async () => {
      req.params = { id: 'schedule123' };
      const mockSchedule = { _id: 'schedule123', companyId: TEST_COMPANY_ID, status: 'completed' };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);

      await vestingScheduleController.pauseVestingSchedule(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Cannot pause a non-active schedule');
    });
  });

  describe('resumeVestingSchedule', () => {
    it('should resume paused vesting schedule', async () => {
      req.params = { id: 'schedule123' };
      const mockSchedule = { _id: 'schedule123', companyId: TEST_COMPANY_ID, status: 'paused' };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingScheduleModel.resumeGuarded.mockResolvedValue({ ...mockSchedule, status: 'active' });

      await vestingScheduleController.resumeVestingSchedule(req, res);

      // Issue #1428: the pausedDays arithmetic moved into the model, which
      // re-derives it from the freshly-read row.
      expect(VestingScheduleModel.resumeGuarded).toHaveBeenCalledWith(mockSchedule.scheduleId);
      expect(res.statusCode).toBe(200);
    });
  });

  describe('getUpcomingVestingEvents', () => {
    it('should return upcoming vesting events', async () => {
      req.params = { id: 'schedule123' };
      const mockSchedule = {
        _id: 'schedule123',
        companyId: TEST_COMPANY_ID,
        scheduleId: 'VS-001',
        totalShares: 10000,
        vestingStartDate: new Date('2023-01-01'),
        cliffPeriodMonths: 12,
        vestingPeriodMonths: 48,
        vestingFrequency: 'monthly'
      };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingCalculatorService.getUpcomingVestingEvents = jest.fn().mockReturnValue([
        { eventDate: new Date('2024-02-01'), eventType: 'periodic', sharesToVest: 208 },
        { eventDate: new Date('2024-03-01'), eventType: 'periodic', sharesToVest: 208 }
      ]);

      await vestingScheduleController.getUpcomingVestingEvents(req, res);

      expect(VestingCalculatorService.getUpcomingVestingEvents).toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      const response = JSON.parse(res._getData());
      expect(response).toHaveProperty('scheduleId', 'VS-001');
      expect(response).toHaveProperty('upcomingEvents');
      expect(response.upcomingEvents.length).toBe(2);
    });

    it('should respect count query parameter', async () => {
      req.params = { id: 'schedule123' };
      req.query = { count: '5' };
      const mockSchedule = { _id: 'schedule123', companyId: TEST_COMPANY_ID, scheduleId: 'VS-001', totalShares: 10000 };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingCalculatorService.getUpcomingVestingEvents = jest.fn().mockReturnValue([]);

      await vestingScheduleController.getUpcomingVestingEvents(req, res);

      expect(VestingCalculatorService.getUpcomingVestingEvents).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Date),
        5
      );
    });

    it('should return 404 when schedule not found', async () => {
      req.params = { id: 'nonexistent' };
      databaseAdapter.findById.mockResolvedValue(null);

      await vestingScheduleController.getUpcomingVestingEvents(req, res);

      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Vesting schedule not found');
    });
  });

  describe('terminateVestingSchedule', () => {
    it('should terminate vesting schedule successfully', async () => {
      req.params = { id: 'schedule123' };
      req.body = { terminationType: 'voluntary' };
      const mockSchedule = {
        _id: 'schedule123',
        // Issue #1428: see the note on the pause case.
        scheduleId: 'VS-001',
        companyId: TEST_COMPANY_ID,
        totalShares: 10000,
        status: 'active'
      };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);
      VestingCalculatorService.calculateVestedShares.mockReturnValue({
        vestedShares: 2500,
        unvestedShares: 7500
      });
      VestingScheduleModel.terminateGuarded.mockResolvedValue({
        ...mockSchedule,
        status: 'terminated'
      });

      await vestingScheduleController.terminateVestingSchedule(req, res);

      // Issue #1428: the final vested count is forwarded and the status plus
      // unvested complement are derived by the model from the re-read row.
      // Termination FREEZES the vested figure the cap table reads afterwards,
      // so a lost update here writes a wrong number nothing later corrects.
      expect(VestingScheduleModel.terminateGuarded).toHaveBeenCalledWith(
        'VS-001',
        expect.objectContaining({
          vestedShares: 2500,
          terminationType: 'voluntary'
        })
      );
      expect(res.statusCode).toBe(200);
    });

    it('should return 400 if already terminated', async () => {
      req.params = { id: 'schedule123' };
      const mockSchedule = { _id: 'schedule123', companyId: TEST_COMPANY_ID, status: 'terminated' };
      databaseAdapter.findById.mockResolvedValue(mockSchedule);

      await vestingScheduleController.terminateVestingSchedule(req, res);

      expect(res.statusCode).toBe(400);
    });
  });
});
