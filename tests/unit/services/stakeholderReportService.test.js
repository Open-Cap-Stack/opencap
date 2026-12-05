/**
 * StakeholderReportService Unit Tests
 * Issue #198: Enhance Stakeholder Report Generation
 *
 * TDD tests for stakeholder report service
 */

// Mock dependencies before importing
jest.mock('../../../models/StakeholderReport');
jest.mock('../../../models/Stakeholder');
jest.mock('../../../models/EquityGrant', () => ({
  find: jest.fn()
}));
jest.mock('../../../models/Valuation409A', () => ({
  find: jest.fn()
}));
jest.mock('../../../services/zerodbService', () => ({
  createTable: jest.fn().mockResolvedValue({ success: true })
}));

/**
 * Issue #1910: activity rows now arrive via `databaseAdapter.find('Activity', …)`
 * instead of `models/Activity`. The model binds to `audit_logs` while the
 * adapter maps 'Activity' to `activities`, and every writer in the repo uses
 * the adapter — so the model-based read could never return a row this
 * application wrote. The service no longer requires the model.
 *
 * `Activity` below is a shim over the adapter mock, exposing the two methods
 * this file uses, so the existing cases (including the error-resilience block
 * that asserts a throwing activity read does not break the report) keep their
 * original meaning without being rewritten.
 *
 * Deliberately NOT kept as a `models/Activity` mock: mocking a module the
 * service no longer requires leaves the suite green while exercising nothing —
 * #1512's failure shape, and the reason the 6 failures this replaced were
 * worth reading rather than silencing.
 */
jest.mock('../../../services/databaseAdapter', () => ({ find: jest.fn() }));
const databaseAdapter = require('../../../services/databaseAdapter');
const Activity = {
  find: {
    mockResolvedValue: (rows) => databaseAdapter.find.mockImplementation(
      async (model) => (model === 'Activity' ? rows : [])
    ),
    mockRejectedValue: (err) => databaseAdapter.find.mockImplementation(
      async (model) => { if (model === 'Activity') throw err; return []; }
    ),
  },
};

const StakeholderReport = require('../../../models/StakeholderReport');
const Stakeholder = require('../../../models/Stakeholder');
const EquityGrant = require('../../../models/EquityGrant');
const Valuation409A = require('../../../models/Valuation409A');
const zerodbService = require('../../../services/zerodbService');
const stakeholderReportService = require('../../../services/stakeholderReportService');

describe('StakeholderReportService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    stakeholderReportService._resetTablesEnsured();
  });

  describe('getStakeholderReports', () => {
    it('should return reports for a stakeholder', async () => {
      const mockReports = [
        { reportId: 'SR-001', stakeholderId: 'STK-001', reportType: 'holdings' },
        { reportId: 'SR-002', stakeholderId: 'STK-001', reportType: 'transactions' }
      ];

      StakeholderReport.getStakeholderReports.mockResolvedValue(mockReports);

      const result = await stakeholderReportService.getStakeholderReports('STK-001');

      expect(result).toEqual(mockReports);
      expect(StakeholderReport.getStakeholderReports).toHaveBeenCalledWith('STK-001', {});
    });

    it('should apply filters when provided', async () => {
      StakeholderReport.getStakeholderReports.mockResolvedValue([]);

      await stakeholderReportService.getStakeholderReports('STK-001', {
        reportType: 'holdings',
        status: 'completed'
      });

      expect(StakeholderReport.getStakeholderReports).toHaveBeenCalledWith('STK-001', {
        reportType: 'holdings',
        status: 'completed'
      });
    });
  });

  describe('getReportById', () => {
    it('should return a report by ID', async () => {
      const mockReport = {
        reportId: 'SR-12345678',
        stakeholderId: 'STK-001',
        reportType: 'holdings'
      };

      StakeholderReport.findByReportId.mockResolvedValue(mockReport);

      const result = await stakeholderReportService.getReportById('SR-12345678');

      expect(result).toEqual(mockReport);
    });

    it('should return null for non-existent report', async () => {
      StakeholderReport.findByReportId.mockResolvedValue(null);

      const result = await stakeholderReportService.getReportById('INVALID-ID');

      expect(result).toBeNull();
    });
  });

  describe('generateHoldingsReport', () => {
    const mockStakeholder = {
      stakeholderId: 'STK-001',
      companyId: 'COMP-001',
      name: 'John Doe',
      email: 'john@example.com',
      type: 'investor'
    };

    /**
     * Issue #1873: these fixtures previously used `shares`, `shareClass`,
     * `vestedShares` and `unvestedShares` — field names `models/EquityGrant`
     * does NOT declare. That is why the bug survived: the fixtures were built
     * to match the reader rather than the schema, so the test and the code
     * shared the same wrong assumption and agreed with each other.
     *
     * Now shaped like real rows: declared names only, and the numeric fields as
     * STRINGS, which is what ZeroDB returns for `type: 'number'` (#1784). The
     * string form is deliberate — with the names corrected but no coercion,
     * `totalShares` would be "01000050000" rather than 15000, and the
     * assertion below is what distinguishes those two outcomes.
     */
    const mockEquities = [
      {
        grantId: 'EQ-001',
        employeeId: 'STK-001',
        companyId: 'COMP-001',
        grantType: 'ISO',
        numberOfShares: '10000',
        strikePrice: '0.25',
        exercisedShares: '0',
        grantDate: '2024-01-15'
      },
      {
        grantId: 'EQ-002',
        employeeId: 'STK-001',
        companyId: 'COMP-001',
        grantType: 'NSO',
        numberOfShares: '5000',
        strikePrice: '1.00',
        exercisedShares: '0',
        grantDate: '2024-01-15'
      }
    ];

    beforeEach(() => {
      Stakeholder.findOne.mockResolvedValue(mockStakeholder);
      EquityGrant.find.mockResolvedValue(mockEquities);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({
        ...data,
        reportId: data.reportId || 'SR-12345678'
      }));
    });

    it('should generate a holdings report successfully', async () => {
      const result = await stakeholderReportService.generateHoldingsReport(
        'STK-001',
        'COMP-001',
        { format: 'pdf' }
      );

      expect(result).toBeDefined();
      expect(result.reportType).toBe('holdings');
      expect(result.status).toBe('completed');
      expect(result.generatedAt).toBeDefined();
      expect(new Date(result.generatedAt).toISOString()).toBe(result.generatedAt);
      expect(result.fileName).toContain('holdings');
      expect(result.fileName).toContain('pdf');
      expect(result.fileSize).toBeGreaterThan(0);
      expect(result.downloadCount).toBe(0);
    });

    it('should throw error if stakeholder not found', async () => {
      Stakeholder.findOne.mockResolvedValue(null);

      await expect(
        stakeholderReportService.generateHoldingsReport('INVALID-STK', 'COMP-001')
      ).rejects.toThrow('Stakeholder not found');
    });

    it('should aggregate holdings correctly', async () => {
      const result = await stakeholderReportService.generateHoldingsReport(
        'STK-001',
        'COMP-001'
      );

      expect(result.data.summary.totalShares).toBe(15000);
      // Issue #1873: the type assertion is the load-bearing half. `toBe(15000)`
      // alone would also pass for a value that merely compares equal, and the
      // failure mode being guarded here is CONCATENATION — with the field names
      // corrected but no numericField coercion, this is the string
      // "01000050000". A string never equals 15000, but asserting the type
      // states the intent so a later refactor cannot reintroduce it.
      expect(typeof result.data.summary.totalShares).toBe('number');
      expect(result.data.summary.holdingsCount).toBe(2);
    });

    it('should include stakeholder info in report', async () => {
      const result = await stakeholderReportService.generateHoldingsReport(
        'STK-001',
        'COMP-001'
      );

      expect(result.data.stakeholder.name).toBe('John Doe');
      expect(result.data.stakeholder.email).toBe('john@example.com');
    });

    it('should use default format when not specified', async () => {
      const result = await stakeholderReportService.generateHoldingsReport(
        'STK-001',
        'COMP-001',
        {}
      );

      expect(result.format).toBe('pdf');
    });
  });

  describe('generateTransactionsReport', () => {
    const mockStakeholder = {
      stakeholderId: 'STK-001',
      companyId: 'COMP-001',
      name: 'John Doe',
      email: 'john@example.com',
      // Issue #1910 piece B: a stakeholder's activity is now found by the
      // identity the WRITERS store on the row (`userInvolved` / `userId` /
      // `relatedObjects`), not by a `stakeholderId` term nothing writes.
      // `models/Stakeholder.js` declares `userId` as the link to a user
      // account, and the fixtures below carry it as `userInvolved`.
      userId: 'USER-STK-001'
    };

    /**
     * Issue #1910 piece B: rebuilt from what an activity row ACTUALLY carries.
     *
     * These were written from the reader's assumptions rather than the schema —
     * `type`, `date`, `shares` and `pricePerShare` are names
     * `models/Activity.js` declares NONE of (#1873 removed the money fields
     * from the projection for exactly that reason), and `stakeholderId` is the
     * field no write path has ever stored, which is piece B's whole defect. So
     * these rows matched only because the predicate filtered on the one key
     * that was equally fictional on both sides — fixture and code sharing a
     * wrong assumption and agreeing with each other.
     *
     * They now use the declared names and are linked the way the two real
     * writers link them.
     */
    const mockActivities = [
      {
        activityId: 'ACT-001',
        companyId: 'COMP-001',
        activityType: 'StakeholderUpdate',
        userInvolved: 'USER-STK-001',
        changesMade: 'Shares purchased',
        timestamp: '2023-06-15T00:00:00.000Z'
      },
      {
        activityId: 'ACT-002',
        companyId: 'COMP-001',
        activityType: 'StakeholderUpdate',
        userInvolved: 'USER-STK-001',
        changesMade: 'Grant recorded',
        timestamp: '2023-03-01T00:00:00.000Z'
      }
    ];

    beforeEach(() => {
      Stakeholder.findOne.mockResolvedValue(mockStakeholder);
      Activity.find.mockResolvedValue(mockActivities);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({
        ...data,
        reportId: data.reportId || 'SR-12345678'
      }));
    });

    it('should generate a transactions report successfully', async () => {
      const result = await stakeholderReportService.generateTransactionsReport(
        'STK-001',
        'COMP-001',
        {}
      );

      expect(result).toBeDefined();
      expect(result.reportType).toBe('transactions');
      expect(result.status).toBe('completed');
      expect(result.generatedAt).toBeDefined();
      expect(new Date(result.generatedAt).toISOString()).toBe(result.generatedAt);
      expect(result.fileName).toContain('transactions');
      expect(result.fileName).toContain('pdf');
      expect(result.fileSize).toBeGreaterThan(0);
      expect(result.downloadCount).toBe(0);
    });

    it('should throw error if stakeholder not found', async () => {
      Stakeholder.findOne.mockResolvedValue(null);

      await expect(
        stakeholderReportService.generateTransactionsReport('INVALID-STK', 'COMP-001')
      ).rejects.toThrow('Stakeholder not found');
    });

    it('should filter transactions by date range', async () => {
      const result = await stakeholderReportService.generateTransactionsReport(
        'STK-001',
        'COMP-001',
        {
          startDate: '2023-01-01',
          endDate: '2023-12-31'
        }
      );

      expect(result.data.summary.dateRange.start).toBe('2023-01-01');
      expect(result.data.summary.dateRange.end).toBe('2023-12-31');
    });

    it('should include transaction count in summary', async () => {
      const result = await stakeholderReportService.generateTransactionsReport(
        'STK-001',
        'COMP-001'
      );

      expect(result.data.summary.totalTransactions).toBe(2);
    });
  });

  describe('generateValuationsReport', () => {
    const mockStakeholder = {
      stakeholderId: 'STK-001',
      companyId: 'COMP-001',
      name: 'John Doe',
      email: 'john@example.com'
    };

    /**
     * Issue #1873: same correction as the holdings fixtures above. These used
     * `shares` on the grant and `pricePerShare`/`totalValuation`/`valuationDate`
     * on the valuation — none of which either model declares. `fairMarketValue`
     * is the price a Valuation409A actually carries, and `effectiveDate` is its
     * date. Numeric fields are strings, as ZeroDB returns them (#1784), which
     * matters doubly here: `currentEquityValue` multiplies two of them, and the
     * old code zeroed it from BOTH operands independently.
     */
    const mockEquities = [
      {
        grantId: 'EQ-010',
        employeeId: 'STK-001',
        companyId: 'COMP-001',
        numberOfShares: '10000',
        strikePrice: '0.10',
        exercisedShares: '0'
      }
    ];

    const mockValuations = [
      {
        valuationId: 'VAL-002',
        companyId: 'COMP-001',
        effectiveDate: '2023-12-01',
        fairMarketValue: '7.50',
        status: 'approved',
        valuationMethod: 'income'
      },
      {
        valuationId: 'VAL-001',
        companyId: 'COMP-001',
        effectiveDate: '2023-06-01',
        fairMarketValue: '5.00',
        status: 'approved',
        valuationMethod: 'market'
      }
    ];

    beforeEach(() => {
      Stakeholder.findOne.mockResolvedValue(mockStakeholder);
      EquityGrant.find.mockResolvedValue(mockEquities);
      Valuation409A.find.mockResolvedValue(mockValuations);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({
        ...data,
        reportId: data.reportId || 'SR-12345678'
      }));
    });

    it('should generate a valuations report successfully', async () => {
      const result = await stakeholderReportService.generateValuationsReport(
        'STK-001',
        'COMP-001'
      );

      expect(result).toBeDefined();
      expect(result.reportType).toBe('valuations');
      expect(result.status).toBe('completed');
      expect(result.generatedAt).toBeDefined();
      expect(new Date(result.generatedAt).toISOString()).toBe(result.generatedAt);
      expect(result.fileName).toContain('valuations');
      expect(result.fileName).toContain('pdf');
      expect(result.fileSize).toBeGreaterThan(0);
      expect(result.downloadCount).toBe(0);
    });

    it('should throw error if stakeholder not found', async () => {
      Stakeholder.findOne.mockResolvedValue(null);

      await expect(
        stakeholderReportService.generateValuationsReport('INVALID-STK', 'COMP-001')
      ).rejects.toThrow('Stakeholder not found');
    });

    it('should calculate current equity value correctly', async () => {
      const result = await stakeholderReportService.generateValuationsReport(
        'STK-001',
        'COMP-001'
      );

      // 10000 shares * 7.50 (latest valuation FMV) = 75000
      expect(result.data.currentEquityValue).toBe(75000);
      // Issue #1873: both operands arrive as ZeroDB strings, so without
      // coercion this is "10000" * "7.50" — which JS happily evaluates to
      // 75000 by implicit conversion. That is why the product alone is a WEAK
      // assertion here, and the summed total below is the real guard: `+` on
      // strings concatenates where `*` coerces.
      expect(typeof result.data.currentEquityValue).toBe('number');
      expect(result.data.summary.totalShares).toBe(10000);
      expect(typeof result.data.summary.totalShares).toBe('number');
      expect(result.data.summary.latestPricePerShare).toBe(7.5);
    });

    it('should include valuation history', async () => {
      const result = await stakeholderReportService.generateValuationsReport(
        'STK-001',
        'COMP-001'
      );

      expect(result.data.valuations.length).toBe(2);
    });
  });

  describe('generateTaxReport', () => {
    const mockStakeholder = {
      stakeholderId: 'STK-001',
      companyId: 'COMP-001',
      name: 'John Doe',
      email: 'john@example.com'
    };

    const mockActivities = [
      {
        activityId: 'ACT-001',
        stakeholderId: 'STK-001',
        companyId: 'COMP-001',
        type: 'purchase',
        date: '2023-06-15',
        shares: 1000,
        pricePerShare: 10.00
      }
    ];

    beforeEach(() => {
      Stakeholder.findOne.mockResolvedValue(mockStakeholder);
      Activity.find.mockResolvedValue(mockActivities);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({
        ...data,
        reportId: data.reportId || 'SR-12345678'
      }));
    });

    it('should generate a tax report successfully', async () => {
      const result = await stakeholderReportService.generateTaxReport(
        'STK-001',
        'COMP-001',
        { taxYear: 2023 }
      );

      expect(result).toBeDefined();
      expect(result.reportType).toBe('tax');
      expect(result.status).toBe('completed');
      expect(result.generatedAt).toBeDefined();
      expect(new Date(result.generatedAt).toISOString()).toBe(result.generatedAt);
      expect(result.fileName).toContain('tax');
      expect(result.fileName).toContain('pdf');
      expect(result.fileSize).toBeGreaterThan(0);
      expect(result.downloadCount).toBe(0);
    });

    it('should throw error for invalid tax year', async () => {
      await expect(
        stakeholderReportService.generateTaxReport('STK-001', 'COMP-001', { taxYear: 'invalid' })
      ).rejects.toThrow('Invalid tax year');
    });

    it('should throw error for missing tax year', async () => {
      await expect(
        stakeholderReportService.generateTaxReport('STK-001', 'COMP-001', {})
      ).rejects.toThrow('Invalid tax year');
    });

    it('should throw error if stakeholder not found', async () => {
      Stakeholder.findOne.mockResolvedValue(null);

      await expect(
        stakeholderReportService.generateTaxReport('INVALID-STK', 'COMP-001', { taxYear: 2023 })
      ).rejects.toThrow('Stakeholder not found');
    });

    it('should include cost basis calculation', async () => {
      const result = await stakeholderReportService.generateTaxReport(
        'STK-001',
        'COMP-001',
        { taxYear: 2023 }
      );

      expect(result.data.costBasis).toBeDefined();
      expect(result.data.costBasis.totalCost).toBeDefined();
    });

    it('should include tax year in report', async () => {
      const result = await stakeholderReportService.generateTaxReport(
        'STK-001',
        'COMP-001',
        { taxYear: 2023 }
      );

      expect(result.data.taxYear).toBe(2023);
    });
  });

  describe('downloadReport', () => {
    it('should return download info for completed report', async () => {
      const mockReport = {
        reportId: 'SR-12345678',
        status: 'completed',
        format: 'pdf',
        fileUrl: '/files/reports/SR-12345678.pdf',
        generatedAt: '2023-12-01T10:00:00Z'
      };

      StakeholderReport.findByReportId.mockResolvedValue(mockReport);

      const result = await stakeholderReportService.downloadReport('SR-12345678');

      expect(result.reportId).toBe('SR-12345678');
      expect(result.fileUrl).toBe('/files/reports/SR-12345678.pdf');
      expect(result.format).toBe('pdf');
    });

    it('should throw error if report not found', async () => {
      StakeholderReport.findByReportId.mockResolvedValue(null);

      await expect(
        stakeholderReportService.downloadReport('INVALID-ID')
      ).rejects.toThrow('Report not found');
    });

    it('should throw error if report not ready', async () => {
      const mockReport = {
        reportId: 'SR-12345678',
        status: 'pending'
      };

      StakeholderReport.findByReportId.mockResolvedValue(mockReport);

      await expect(
        stakeholderReportService.downloadReport('SR-12345678')
      ).rejects.toThrow('Report is not ready for download');
    });

    it('should allow download for delivered reports', async () => {
      const mockReport = {
        reportId: 'SR-12345678',
        status: 'delivered',
        format: 'pdf',
        fileUrl: '/files/reports/SR-12345678.pdf'
      };

      StakeholderReport.findByReportId.mockResolvedValue(mockReport);

      const result = await stakeholderReportService.downloadReport('SR-12345678');

      expect(result.reportId).toBe('SR-12345678');
    });
  });

  describe('scheduleAutomatedDelivery', () => {
    beforeEach(() => {
      StakeholderReport.create.mockImplementation(data => Promise.resolve({
        ...data,
        reportId: data.reportId || 'SR-12345678'
      }));
    });

    it('should create a delivery schedule successfully', async () => {
      const scheduleData = {
        stakeholderId: 'STK-001',
        companyId: 'COMP-001',
        reportType: 'holdings',
        schedule: '0 9 1 * *',
        recipients: ['investor@example.com'],
        format: 'pdf'
      };

      const result = await stakeholderReportService.scheduleAutomatedDelivery(scheduleData);

      expect(result.reportId).toBeDefined();
      expect(result.status).toBe('scheduled');
      expect(result.schedule).toBe('0 9 1 * *');
    });

    it('should throw error for invalid cron expression', async () => {
      const scheduleData = {
        stakeholderId: 'STK-001',
        companyId: 'COMP-001',
        reportType: 'holdings',
        schedule: 'invalid-cron',
        recipients: ['investor@example.com']
      };

      await expect(
        stakeholderReportService.scheduleAutomatedDelivery(scheduleData)
      ).rejects.toThrow('Invalid schedule format');
    });

    it('should throw error for missing recipients', async () => {
      const scheduleData = {
        stakeholderId: 'STK-001',
        companyId: 'COMP-001',
        reportType: 'holdings',
        schedule: '0 9 1 * *',
        recipients: []
      };

      await expect(
        stakeholderReportService.scheduleAutomatedDelivery(scheduleData)
      ).rejects.toThrow('At least one recipient is required');
    });

    it('should throw error for invalid email format', async () => {
      const scheduleData = {
        stakeholderId: 'STK-001',
        companyId: 'COMP-001',
        reportType: 'holdings',
        schedule: '0 9 1 * *',
        recipients: ['invalid-email']
      };

      await expect(
        stakeholderReportService.scheduleAutomatedDelivery(scheduleData)
      ).rejects.toThrow('Invalid email format');
    });

    it('should accept multiple valid recipients', async () => {
      const scheduleData = {
        stakeholderId: 'STK-001',
        companyId: 'COMP-001',
        reportType: 'holdings',
        schedule: '0 9 1 * *',
        recipients: ['investor1@example.com', 'investor2@example.com']
      };

      const result = await stakeholderReportService.scheduleAutomatedDelivery(scheduleData);

      expect(result.status).toBe('scheduled');
    });

    /**
     * Issue #2067 rewrote this test, and the way it was wrong is the point.
     *
     * It was titled "should calculate next delivery time" and asserted only
     *
     *     expect(result.nextDeliveryAt).toBeDefined();
     *
     * which passes for ANY value — including the hardcoded "top of the next
     * hour" that `_calculateNextDelivery` returned while ignoring its cron
     * argument entirely. Three materially different crons produced one
     * identical timestamp, and this test stayed green throughout. The name
     * claimed a behaviour the assertion could not check, so coverage existed,
     * read as green, and certified the bug — #1635's vacuity shape.
     *
     * There is no scheduler (`grep -rln StakeholderReport jobs/` is empty) and
     * `nextDeliveryAt` was persisted nowhere, so the honest assertion is that
     * no delivery time is claimed. Whether to BUILD the scheduler is #2067's
     * open product decision; the full contract is pinned in
     * tests/security/stakeholderReportHonestDelivery.test.js.
     */
    it('does not claim a next delivery time, because nothing delivers', async () => {
      const scheduleData = {
        stakeholderId: 'STK-001',
        companyId: 'COMP-001',
        reportType: 'holdings',
        schedule: '0 9 1 * *',
        recipients: ['investor@example.com']
      };

      const result = await stakeholderReportService.scheduleAutomatedDelivery(scheduleData);

      expect(result.nextDeliveryAt).toBeNull();
      expect(result.deliveryScheduled).toBe(false);
      expect(result.deliveryUnavailableReason).toMatch(/scheduler/i);
      // The schedule itself is still recorded, so withdrawing or implementing
      // the endpoint both remain open.
      expect(result.schedule).toBe('0 9 1 * *');
    });
  });

  describe('Cron Expression Validation', () => {
    it('should validate valid cron expressions', async () => {
      const validExpressions = [
        '0 9 1 * *',      // First of month at 9 AM
        '* * * * *',      // Every minute
        '0 0 * * 0',      // Weekly on Sunday
        '30 14 1 * *'     // Monthly on 1st at 2:30 PM
      ];

      for (const expression of validExpressions) {
        StakeholderReport.create.mockImplementation(data => Promise.resolve({
          ...data,
          reportId: 'SR-12345678'
        }));

        const result = await stakeholderReportService.scheduleAutomatedDelivery({
          stakeholderId: 'STK-001',
          companyId: 'COMP-001',
          reportType: 'holdings',
          schedule: expression,
          recipients: ['test@example.com']
        });

        expect(result.status).toBe('scheduled');
      }
    });

    it('should reject invalid cron expressions', async () => {
      const invalidExpressions = [
        'invalid',
        '60 9 1 * *',     // Invalid minute (60)
        '0 25 1 * *',     // Invalid hour (25)
        '0 9 32 * *',     // Invalid day (32)
        '0 9 1 13 *',     // Invalid month (13)
        '0 9 1 * 7'       // Invalid weekday (7)
      ];

      for (const expression of invalidExpressions) {
        await expect(
          stakeholderReportService.scheduleAutomatedDelivery({
            stakeholderId: 'STK-001',
            companyId: 'COMP-001',
            reportType: 'holdings',
            schedule: expression,
            recipients: ['test@example.com']
          })
        ).rejects.toThrow('Invalid schedule format');
      }
    });
  });

  describe('ensureTables', () => {
    it('should call createTable for equity_grants and stakeholder_reports', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com', type: 'investor' });
      EquityGrant.find.mockResolvedValue([]);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      await stakeholderReportService.generateHoldingsReport('STK-001', 'COMP-001');

      expect(zerodbService.createTable).toHaveBeenCalledWith('equity_grants', { fields: {} });
      expect(zerodbService.createTable).toHaveBeenCalledWith('stakeholder_reports', { fields: {} });
    });

    it('should only call createTable once across multiple report generations', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com', type: 'investor' });
      EquityGrant.find.mockResolvedValue([]);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      await stakeholderReportService.generateHoldingsReport('STK-001', 'COMP-001');
      await stakeholderReportService.generateHoldingsReport('STK-001', 'COMP-001');

      // Should only be called twice total (once for each table), not four times
      expect(zerodbService.createTable).toHaveBeenCalledTimes(2);
    });

    it('should handle table already exists error gracefully', async () => {
      zerodbService.createTable.mockRejectedValue(new Error('Table already exists'));
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com', type: 'investor' });
      EquityGrant.find.mockResolvedValue([]);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      const result = await stakeholderReportService.generateHoldingsReport('STK-001', 'COMP-001');
      expect(result).toBeDefined();
    });

    it('should handle 409 status response as already exists', async () => {
      const err409 = new Error('Conflict');
      err409.response = { status: 409 };
      zerodbService.createTable.mockRejectedValue(err409);
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com', type: 'investor' });
      EquityGrant.find.mockResolvedValue([]);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      const result = await stakeholderReportService.generateHoldingsReport('STK-001', 'COMP-001');
      expect(result).toBeDefined();
    });

    it('should retry ensureTables on next call if previous call failed', async () => {
      // First call: createTable fails with a non-409 error
      zerodbService.createTable.mockRejectedValue(new Error('Network error'));
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com', type: 'investor' });
      EquityGrant.find.mockResolvedValue([]);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      await stakeholderReportService.generateHoldingsReport('STK-001', 'COMP-001');
      // createTable was called 2 times (once for each table)
      expect(zerodbService.createTable).toHaveBeenCalledTimes(2);

      // Second call: createTable succeeds now
      zerodbService.createTable.mockResolvedValue({ success: true });
      jest.clearAllMocks();
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com', type: 'investor' });
      EquityGrant.find.mockResolvedValue([]);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      await stakeholderReportService.generateHoldingsReport('STK-001', 'COMP-001');
      // Should retry createTable since previous call failed
      expect(zerodbService.createTable).toHaveBeenCalledTimes(2);
    });
  });

  describe('empty equity grants handling', () => {
    it('should generate holdings report with empty holdings when no equity grants exist', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com', type: 'investor' });
      EquityGrant.find.mockResolvedValue([]);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      const result = await stakeholderReportService.generateHoldingsReport('STK-001', 'COMP-001');

      expect(result.data.holdings).toEqual([]);
      expect(result.data.summary.totalShares).toBe(0);
      expect(result.data.summary.holdingsCount).toBe(0);
    });

    it('should generate valuations report with zero value when no equity grants exist', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com' });
      EquityGrant.find.mockResolvedValue([]);
      // Issue #1873: declared names (`fairMarketValue`, `effectiveDate`), not
      // the `pricePerShare`/`valuationDate` spellings the model never had.
      Valuation409A.find.mockResolvedValue([{ valuationId: 'VAL-E', companyId: 'COMP-001', fairMarketValue: '10', effectiveDate: '2023-01-01', status: 'approved' }]);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      const result = await stakeholderReportService.generateValuationsReport('STK-001', 'COMP-001');

      expect(result.data.currentEquityValue).toBe(0);
      expect(result.data.summary.totalShares).toBe(0);
    });
  });

  describe('EquityGrant.find error resilience', () => {
    it('should generate holdings report with empty holdings when EquityGrant.find throws', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com', type: 'investor' });
      EquityGrant.find.mockRejectedValue(new Error('Table not found'));
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      const result = await stakeholderReportService.generateHoldingsReport('STK-001', 'COMP-001');

      expect(result).toBeDefined();
      expect(result.data.holdings).toEqual([]);
      expect(result.data.summary.totalShares).toBe(0);
      expect(result.data.summary.holdingsCount).toBe(0);
    });

    it('should generate valuations report with zero equity value when EquityGrant.find throws', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com' });
      EquityGrant.find.mockRejectedValue(new Error('Table not found'));
      // Issue #1873: declared names (`fairMarketValue`, `effectiveDate`), not
      // the `pricePerShare`/`valuationDate` spellings the model never had.
      Valuation409A.find.mockResolvedValue([{ valuationId: 'VAL-E', companyId: 'COMP-001', fairMarketValue: '10', effectiveDate: '2023-01-01', status: 'approved' }]);
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      const result = await stakeholderReportService.generateValuationsReport('STK-001', 'COMP-001');

      expect(result).toBeDefined();
      expect(result.data.currentEquityValue).toBe(0);
      expect(result.data.summary.totalShares).toBe(0);
    });
  });

  describe('Activity.find error resilience', () => {
    it('should generate transactions report with empty transactions when Activity.find throws', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com' });
      Activity.find.mockRejectedValue(new Error('Table not found'));
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      const result = await stakeholderReportService.generateTransactionsReport('STK-001', 'COMP-001');

      expect(result).toBeDefined();
      expect(result.data.transactions).toEqual([]);
      expect(result.data.summary.totalTransactions).toBe(0);
    });

    it('should generate tax report with empty transactions when Activity.find throws', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com' });
      Activity.find.mockRejectedValue(new Error('Network error'));
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      const result = await stakeholderReportService.generateTaxReport('STK-001', 'COMP-001', { taxYear: 2023 });

      expect(result).toBeDefined();
      expect(result.data.costBasis).toBeDefined();
      /**
       * Issue #1873: this asserted `totalCost === 0`, and the report really did
       * return 0 — for every stakeholder, in every tax year, whether or not
       * Activity.find threw. Two independent reasons, either fatal:
       *
       *  - it summed `tx.totalValue` and `tx.shares`, which `models/Activity`
       *    does not declare and from which nothing on the row can derive them;
       *  - it filtered `tx.type` for 'purchase'/'grant'/'exercise', while
       *    Activity's complete enum is DocumentUpload, StakeholderUpdate,
       *    FinancialReportCreated, UserLogin, SystemUpdate — so the loop body
       *    was unreachable regardless.
       *
       * The resilience property this case exists for still holds: a thrown
       * Activity.find does not break the report. What changed is that the
       * cost basis now says it is unavailable instead of claiming $0 on a TAX
       * document. Pinning `available: false` rather than a number, so a later
       * change that quietly reintroduces a fabricated zero fails here.
       *
       * Issue #1909: the reason-string pin is relaxed, deliberately, and the
       * value assertions are tightened to compensate.
       *
       * Cost basis is now computed from `EquityGrant.exerciseHistory`, so this
       * report consults TWO reads and either can fail independently. This
       * suite's shared mocks leave `EquityGrant.find` rejecting here too, so
       * the honest reason is now about the grant read rather than about
       * Activity — and which read failed is incidental to the property under
       * test. Pinning the exact wording made this case fail for a reason with
       * nothing to do with resilience, so it asserts the behaviour that
       * matters instead: unavailable, never a number, and a reason present.
       */
      expect(result.data.costBasis.available).toBe(false);
      expect(result.data.costBasis.totalCost).toBeNull();
      expect(result.data.costBasis.averageCostPerShare).toBeNull();
      // The assertion with the filing consequence: never a fabricated zero.
      expect(result.data.costBasis.totalCost).not.toBe(0);
      expect(result.data.costBasis.averageCostPerShare).not.toBe(0);
      // A reason is still REQUIRED — an unexplained "unavailable" is not
      // actionable, which is the thing #1902 set out to fix.
      expect(String(result.data.costBasis.reason)).toMatch(/\S/);
    });
  });

  describe('Valuation409A.find error resilience', () => {
    it('should generate valuations report with empty valuations when Valuation409A.find throws', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com' });
      EquityGrant.find.mockResolvedValue([{ shares: 1000 }]);
      Valuation409A.find.mockRejectedValue(new Error('Table not found'));
      StakeholderReport.create.mockImplementation(data => Promise.resolve({ ...data }));

      const result = await stakeholderReportService.generateValuationsReport('STK-001', 'COMP-001');

      expect(result).toBeDefined();
      expect(result.data.valuations).toEqual([]);
      expect(result.data.currentEquityValue).toBe(0);
    });
  });

  describe('StakeholderReport.create error resilience', () => {
    it('should return report data even when StakeholderReport.create fails for holdings', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com', type: 'investor' });
      EquityGrant.find.mockResolvedValue([]);
      StakeholderReport.create.mockRejectedValue(new Error('Insert failed'));

      const result = await stakeholderReportService.generateHoldingsReport('STK-001', 'COMP-001');

      expect(result).toBeDefined();
      expect(result.reportType).toBe('holdings');
      expect(result.status).toBe('completed');
      expect(result.data).toBeDefined();
    });

    it('should return report data even when StakeholderReport.create fails for transactions', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com' });
      Activity.find.mockResolvedValue([]);
      StakeholderReport.create.mockRejectedValue(new Error('Insert failed'));

      const result = await stakeholderReportService.generateTransactionsReport('STK-001', 'COMP-001');

      expect(result).toBeDefined();
      expect(result.reportType).toBe('transactions');
      expect(result.status).toBe('completed');
    });

    it('should return report data even when StakeholderReport.create fails for valuations', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com' });
      EquityGrant.find.mockResolvedValue([]);
      Valuation409A.find.mockResolvedValue([]);
      StakeholderReport.create.mockRejectedValue(new Error('Insert failed'));

      const result = await stakeholderReportService.generateValuationsReport('STK-001', 'COMP-001');

      expect(result).toBeDefined();
      expect(result.reportType).toBe('valuations');
      expect(result.status).toBe('completed');
    });

    it('should return report data even when StakeholderReport.create fails for tax', async () => {
      Stakeholder.findOne.mockResolvedValue({ stakeholderId: 'STK-001', companyId: 'COMP-001', name: 'Test', email: 'test@test.com' });
      Activity.find.mockResolvedValue([]);
      StakeholderReport.create.mockRejectedValue(new Error('Insert failed'));

      const result = await stakeholderReportService.generateTaxReport('STK-001', 'COMP-001', { taxYear: 2023 });

      expect(result).toBeDefined();
      expect(result.reportType).toBe('tax');
      expect(result.status).toBe('completed');
    });
  });

  describe('Email Validation', () => {
    it('should validate correct email formats', async () => {
      const validEmails = [
        'test@example.com',
        'user.name@domain.org',
        'user+tag@company.co'
      ];

      for (const email of validEmails) {
        StakeholderReport.create.mockImplementation(data => Promise.resolve({
          ...data,
          reportId: 'SR-12345678'
        }));

        const result = await stakeholderReportService.scheduleAutomatedDelivery({
          stakeholderId: 'STK-001',
          companyId: 'COMP-001',
          reportType: 'holdings',
          schedule: '0 9 1 * *',
          recipients: [email]
        });

        expect(result.status).toBe('scheduled');
      }
    });

    it('should reject invalid email formats', async () => {
      const invalidEmails = [
        'invalid',
        '@example.com',
        'user@',
        'user@.com',
        'user example.com'
      ];

      for (const email of invalidEmails) {
        await expect(
          stakeholderReportService.scheduleAutomatedDelivery({
            stakeholderId: 'STK-001',
            companyId: 'COMP-001',
            reportType: 'holdings',
            schedule: '0 9 1 * *',
            recipients: [email]
          })
        ).rejects.toThrow('Invalid email format');
      }
    });
  });
});
