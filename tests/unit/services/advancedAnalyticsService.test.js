/**
 * Advanced Analytics Service Test Suite
 *
 * [Feature] Issue #31: Implement advanced analytics with ZeroDB
 * Comprehensive test coverage for advanced analytics features including:
 * - Cap table analytics
 * - Investment trends
 * - Stakeholder insights
 * - Document analytics
 * - Vector-based predictions
 * - Time-series analysis
 * - Cohort analysis
 *
 * ---------------------------------------------------------------------------
 * Issue #1942: the stakeholder fixtures here used to carry `equityHoldings`,
 * expressed as a PERCENTAGE (25, 15, 80, 95...).
 *
 * `models/Stakeholder.js` declares 41 fields and `equityHoldings` is not one of
 * them; no write path in the repo ever set it. So these fixtures described rows
 * the database cannot produce, and that is precisely why the defect survived:
 * this suite asserted an HHI above 0.5 and a firing key-person risk, while the
 * live endpoint returned `concentrationIndex: 0`, `concentrationLevel: "low"`
 * and `risks: []` for every company on the platform.
 *
 * A fixture is evidence about the CODE's expectations, never about the DATA —
 * the lesson already recorded at
 * `tests/security/undeclaredFieldReadLedger.test.js:375-391`. Only a write site
 * or a production row is evidence of storage.
 *
 * Migrated to the declared `totalGrantedShares`, which is a share COUNT rather
 * than a percentage (it is what `controllers/stakeholderController.js:53`
 * exposes as `sharesHeld`). The old percentages were scaled by 1e6 so each
 * fixture's intended proportions — and therefore each original assertion about
 * concentration and ranking — stay intact; only the absolute totals changed.
 *
 * Full coverage of the share reading, the HHI, the percentage-based key-person
 * threshold and the ranking lives in
 * `tests/security/stakeholderInsightsOwnership.test.js`.
 */

const advancedAnalyticsService = require('../../../services/advancedAnalyticsService');
const zerodbService = require('../../../services/zerodbService');
const vectorService = require('../../../services/vectorService');
const databaseAdapter = require('../../../services/databaseAdapter');
const FinancialReport = require('../../../models/financialReport');
const ShareClass = require('../../../models/ShareClass');
const Stakeholder = require('../../../models/Stakeholder');
const Company = require('../../../models/Company');

// Mock external services
jest.mock('../../../services/zerodbService');
jest.mock('../../../services/vectorService');
jest.mock('../../../services/databaseAdapter');
jest.mock('../../../models/financialReport');
jest.mock('../../../models/ShareClass');
jest.mock('../../../models/Stakeholder');
jest.mock('../../../models/Company');

describe('Advanced Analytics Service', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    // Setup default mock responses
    vectorService.generateEmbedding = jest.fn().mockResolvedValue(new Array(768).fill(0.1));
    zerodbService.queryTable = jest.fn().mockResolvedValue([]);
    zerodbService.insertRows = jest.fn().mockResolvedValue({ success: true });
    zerodbService.searchVectors = jest.fn().mockResolvedValue({
      vectors: [],
      search_time_ms: 10
    });
    zerodbService.upsertVector = jest.fn().mockResolvedValue({ success: true });
    // #2228: the analytics summary reads share classes and documents through
    // databaseAdapter.find (the no-guard path the canonical endpoints use), not
    // through the model methods. Default to empty; summary tests override.
    databaseAdapter.find = jest.fn().mockResolvedValue([]);
  });

  describe('Cap Table Analytics', () => {
    describe('getCapTableSummary', () => {
      it('should return cap table summary for a company', async () => {
        const companyId = 'COMP001';

        ShareClass.find = jest.fn().mockResolvedValue([
          { shareClassId: 'SC001', name: 'Common', authorizedShares: 10000000, dilutedShares: 5000000, ownershipPercentage: 50 },
          { shareClassId: 'SC002', name: 'Preferred A', authorizedShares: 3000000, dilutedShares: 2000000, ownershipPercentage: 30 }
        ]);

        Stakeholder.find = jest.fn().mockResolvedValue([
          { stakeholderId: 'SH001', name: 'Founder 1', role: 'Founder', totalGrantedShares: 25000000 },
          { stakeholderId: 'SH002', name: 'Employee 1', role: 'Employee', totalGrantedShares: 15000000 }
        ]);

        const result = await advancedAnalyticsService.getCapTableSummary(companyId);

        expect(result).toBeDefined();
        expect(result.companyId).toBe(companyId);
        expect(result.totalAuthorizedShares).toBe(13000000);
        expect(result.totalDilutedShares).toBe(7000000);
        expect(result.shareClasses).toHaveLength(2);
        // Only stakeholders with equity positions and non-investor roles are included
        expect(result.stakeholders).toHaveLength(2);
      });

      it('should calculate ownership distribution correctly', async () => {
        const companyId = 'COMP002';

        ShareClass.find = jest.fn().mockResolvedValue([
          { shareClassId: 'SC001', name: 'Common', authorizedShares: 10000000, dilutedShares: 8000000, ownershipPercentage: 80 },
          { shareClassId: 'SC002', name: 'Options', authorizedShares: 2000000, dilutedShares: 2000000, ownershipPercentage: 20 }
        ]);

        Stakeholder.find = jest.fn().mockResolvedValue([]);

        const result = await advancedAnalyticsService.getCapTableSummary(companyId);

        expect(result.ownershipDistribution).toBeDefined();
        expect(result.ownershipDistribution.Common).toBe(80);
        expect(result.ownershipDistribution.Options).toBe(20);
      });

      it('should throw error for invalid company ID', async () => {
        await expect(advancedAnalyticsService.getCapTableSummary(null))
          .rejects.toThrow('Company ID is required');
      });

      it('should return empty summary when no share classes exist', async () => {
        const companyId = 'COMP003';

        ShareClass.find = jest.fn().mockResolvedValue([]);

        Stakeholder.find = jest.fn().mockResolvedValue([]);

        const result = await advancedAnalyticsService.getCapTableSummary(companyId);

        expect(result.totalAuthorizedShares).toBe(0);
        expect(result.totalDilutedShares).toBe(0);
        expect(result.shareClasses).toHaveLength(0);
      });
    });

    describe('getDilutionAnalysis', () => {
      it('should analyze dilution scenarios', async () => {
        const companyId = 'COMP001';
        const newInvestment = {
          amount: 1000000,
          preMoneyValuation: 10000000,
          shareClassName: 'Series A'
        };

        ShareClass.find = jest.fn().mockResolvedValue([
          { shareClassId: 'SC001', name: 'Common', authorizedShares: 10000000, dilutedShares: 10000000, ownershipPercentage: 100 }
        ]);

        const result = await advancedAnalyticsService.getDilutionAnalysis(companyId, newInvestment);

        expect(result).toBeDefined();
        expect(result.preDilution).toBeDefined();
        expect(result.postDilution).toBeDefined();
        expect(result.dilutionPercentage).toBeDefined();
        expect(result.newInvestorOwnership).toBeCloseTo(9.09, 1);
      });

      it('should handle multiple dilution rounds', async () => {
        const companyId = 'COMP002';
        const rounds = [
          { amount: 500000, preMoneyValuation: 5000000, shareClassName: 'Seed' },
          { amount: 2000000, preMoneyValuation: 15000000, shareClassName: 'Series A' }
        ];

        ShareClass.find = jest.fn().mockResolvedValue([
          { shareClassId: 'SC001', name: 'Common', authorizedShares: 5000000, dilutedShares: 5000000, ownershipPercentage: 100 }
        ]);

        const result = await advancedAnalyticsService.getMultiRoundDilution(companyId, rounds);

        expect(result).toBeDefined();
        expect(result.rounds).toHaveLength(2);
        expect(result.totalDilution).toBeDefined();
        expect(result.finalFounderOwnership).toBeDefined();
      });
    });
  });

  describe('Investment Trends', () => {
    describe('getInvestmentTrends', () => {
      it('should analyze investment trends over time', async () => {
        const companyId = 'COMP001';
        const timeRange = { start: new Date('2023-01-01'), end: new Date('2024-01-01') };

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportingPeriod: 'Q1-2023', totalRevenue: 100000, totalExpenses: 80000, netIncome: 20000, reportDate: new Date('2023-03-31') },
          { reportingPeriod: 'Q2-2023', totalRevenue: 120000, totalExpenses: 85000, netIncome: 35000, reportDate: new Date('2023-06-30') },
          { reportingPeriod: 'Q3-2023', totalRevenue: 150000, totalExpenses: 90000, netIncome: 60000, reportDate: new Date('2023-09-30') },
          { reportingPeriod: 'Q4-2023', totalRevenue: 180000, totalExpenses: 100000, netIncome: 80000, reportDate: new Date('2023-12-31') }
        ]);

        const result = await advancedAnalyticsService.getInvestmentTrends(companyId, timeRange);

        expect(result).toBeDefined();
        expect(result.trend).toBe('growing');
        expect(result.revenueGrowthRate).toBeGreaterThan(0);
        expect(result.quarterOverQuarter).toHaveLength(4);
      });

      it('should identify declining trends', async () => {
        const companyId = 'COMP002';
        const timeRange = { start: new Date('2023-01-01'), end: new Date('2024-01-01') };

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportingPeriod: 'Q1-2023', totalRevenue: 200000, totalExpenses: 100000, netIncome: 100000, reportDate: new Date('2023-03-31') },
          { reportingPeriod: 'Q2-2023', totalRevenue: 180000, totalExpenses: 100000, netIncome: 80000, reportDate: new Date('2023-06-30') },
          { reportingPeriod: 'Q3-2023', totalRevenue: 150000, totalExpenses: 100000, netIncome: 50000, reportDate: new Date('2023-09-30') },
          { reportingPeriod: 'Q4-2023', totalRevenue: 120000, totalExpenses: 100000, netIncome: 20000, reportDate: new Date('2023-12-31') }
        ]);

        const result = await advancedAnalyticsService.getInvestmentTrends(companyId, timeRange);

        expect(result.trend).toBe('declining');
        expect(result.revenueGrowthRate).toBeLessThan(0);
      });

      it('should calculate moving averages', async () => {
        const companyId = 'COMP003';
        const timeRange = { start: new Date('2023-01-01'), end: new Date('2024-01-01') };

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportingPeriod: 'Q1-2023', totalRevenue: 100000, reportDate: new Date('2023-03-31') },
          { reportingPeriod: 'Q2-2023', totalRevenue: 120000, reportDate: new Date('2023-06-30') },
          { reportingPeriod: 'Q3-2023', totalRevenue: 110000, reportDate: new Date('2023-09-30') },
          { reportingPeriod: 'Q4-2023', totalRevenue: 130000, reportDate: new Date('2023-12-31') }
        ]);

        const result = await advancedAnalyticsService.getInvestmentTrends(companyId, timeRange);

        expect(result.movingAverage).toBeDefined();
        expect(result.movingAverage.threeQuarter).toBeCloseTo(120000, -2);
      });
    });

    describe('forecastRevenue', () => {
      it('should forecast future revenue based on historical data', async () => {
        const companyId = 'COMP001';
        const periods = 4;

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportingPeriod: 'Q1-2023', totalRevenue: 100000, reportDate: new Date('2023-03-31') },
          { reportingPeriod: 'Q2-2023', totalRevenue: 120000, reportDate: new Date('2023-06-30') },
          { reportingPeriod: 'Q3-2023', totalRevenue: 144000, reportDate: new Date('2023-09-30') },
          { reportingPeriod: 'Q4-2023', totalRevenue: 172800, reportDate: new Date('2023-12-31') }
        ]);

        const result = await advancedAnalyticsService.forecastRevenue(companyId, periods);

        expect(result).toBeDefined();
        expect(result.forecasts).toHaveLength(periods);
        expect(result.forecasts[0].predictedRevenue).toBeGreaterThan(172800);
        expect(result.confidence).toBeDefined();
      });
    });
  });

  describe('Stakeholder Insights', () => {
    describe('getStakeholderInsights', () => {
      it('should provide stakeholder distribution analysis', async () => {
        const companyId = 'COMP001';

        Stakeholder.find = jest.fn().mockResolvedValue([
          { stakeholderId: 'SH001', name: 'Founder 1', role: 'Founder', totalGrantedShares: 40000000 },
          { stakeholderId: 'SH002', name: 'Founder 2', role: 'Founder', totalGrantedShares: 30000000 },
          { stakeholderId: 'SH003', name: 'Investor 1', role: 'Investor', totalGrantedShares: 15000000 },
          { stakeholderId: 'SH004', name: 'Employee 1', role: 'Employee', totalGrantedShares: 5000000 },
          { stakeholderId: 'SH005', name: 'Advisor 1', role: 'Advisor', totalGrantedShares: 2000000 }
        ]);

        const result = await advancedAnalyticsService.getStakeholderInsights(companyId);

        expect(result).toBeDefined();
        expect(result.roleDistribution).toBeDefined();
        expect(result.roleDistribution.Founder).toBe(70000000);
        expect(result.roleDistribution.Investor).toBe(15000000);
        expect(result.topStakeholders).toHaveLength(3);
      });

      it('should calculate concentration metrics', async () => {
        const companyId = 'COMP002';

        Stakeholder.find = jest.fn().mockResolvedValue([
          { stakeholderId: 'SH001', name: 'Major Holder', role: 'Founder', totalGrantedShares: 80000000 },
          { stakeholderId: 'SH002', name: 'Minor Holder', role: 'Investor', totalGrantedShares: 20000000 }
        ]);

        const result = await advancedAnalyticsService.getStakeholderInsights(companyId);

        expect(result.concentrationIndex).toBeDefined();
        expect(result.concentrationIndex).toBeGreaterThan(0.5);
        expect(result.concentrationLevel).toBe('high');
      });

      it('should identify stakeholder risks', async () => {
        const companyId = 'COMP003';

        Stakeholder.find = jest.fn().mockResolvedValue([
          { stakeholderId: 'SH001', name: 'Single Founder', role: 'Founder', totalGrantedShares: 95000000 }
        ]);

        const result = await advancedAnalyticsService.getStakeholderInsights(companyId);

        expect(result.risks).toBeDefined();
        expect(result.risks).toContainEqual(
          expect.objectContaining({ type: 'key_person_dependency' })
        );
      });
    });
  });

  describe('Analytics Summary (Issue #2228)', () => {
    describe('getAnalyticsSummary', () => {
      /**
       * #2228 value-accuracy: the summary now reads BOTH share classes and
       * documents through databaseAdapter.find (the no-guard path the canonical
       * GET /share-classes and GET /documents endpoints use), NOT through the
       * model methods. The model method ShareClass.find is bound to the base
       * model's guarded find (isShareClassRow requires a shareClassId that real
       * rows lack), which is exactly why the live sum was $0 — so these tests
       * drive databaseAdapter.find per model name, mirroring live row shapes.
       *
       * Helper: route databaseAdapter.find('ShareClass', ...) to `securities`
       * and databaseAdapter.find('Document', ...) to document reads
       * (companyId vs ownerCompany spellings unioned).
       */
      const wireAdapter = ({ securities = [], documents = [], documentsByOwnerCompany = [] } = {}) => {
        databaseAdapter.find = jest.fn().mockImplementation((modelName, query = {}) => {
          if (modelName === 'ShareClass') return Promise.resolve(securities);
          if (modelName === 'Document') {
            if ('ownerCompany' in query) return Promise.resolve(documentsByOwnerCompany);
            return Promise.resolve(documents);
          }
          return Promise.resolve([]);
        });
      };

      it('should return real stakeholder/equity/document aggregates for the company', async () => {
        const companyId = 'COMP001';

        // 3 stakeholders for the company.
        Stakeholder.find = jest.fn().mockResolvedValue([
          { stakeholderId: 'SH001', name: 'Founder 1', role: 'Founder', totalGrantedShares: 40000000 },
          { stakeholderId: 'SH002', name: 'Investor 1', role: 'Investor', totalGrantedShares: 15000000 },
          { stakeholderId: 'SH003', name: 'Employee 1', role: 'Employee', totalGrantedShares: 5000000 }
        ]);

        wireAdapter({
          // 2 documents, stored under `companyId` (documentController spelling).
          documents: [
            { row_id: 'DOC001', type: 'financial_report', companyId },
            { row_id: 'DOC002', type: 'cap_table', companyId }
          ],
          // LIVE-SHAPED share classes: NO shareClassId (the guard that broke the
          // model-method read), carrying ZeroDB's string numerics (#1220/#2035):
          //   Common:    1,000,000 issued @ $1.50 = $1,500,000
          //   Preferred:   500,000 issued @ $2.00 = $1,000,000
          //   Total issued equity value = $2,500,000
          securities: [
            { name: 'Common', classType: 'common', issuedShares: '1000000', pricePerShare: '1.5' },
            { name: 'Preferred', classType: 'preferred', issuedShares: '500000', pricePerShare: '2' }
          ]
        });

        const result = await advancedAnalyticsService.getAnalyticsSummary(companyId);

        expect(result.companyId).toBe(companyId);
        expect(result.totalStakeholders).toBe(3);
        expect(result.documentsCount).toBe(2);
        // Coerced then summed — proves string numerics were added, not concatenated.
        expect(result.totalEquityIssued).toBe(2500000);

        // Regression guard against the old `{}` stub: none of these are 0.
        expect(result.totalStakeholders).not.toBe(0);
        expect(result.documentsCount).not.toBe(0);
        expect(result.totalEquityIssued).not.toBe(0);
      });

      // #2228 (a): the EXACT production shape — share-class rows with NO
      // shareClassId (which the model-level isShareClassRow guard requires).
      // The old ShareClass.find read returned [] for these and summed $0; this
      // pins that the no-guard adapter read sums issuedShares*pricePerShare.
      it('should sum equity for live-shaped share classes that carry NO shareClassId', async () => {
        Stakeholder.find = jest.fn().mockResolvedValue([]);
        wireAdapter({
          // ainative-studio's real cap table (no shareClassId on any row):
          //   Series A Preferred: 1,500,000 @ $1.5    = 2,250,000
          //   Common:             6,000,000 @ $0.0001 =       600
          //   Total                                   = 2,250,600
          securities: [
            { name: 'Series A Preferred', classType: 'preferred', companyId: 'COMP-1796519087961', issuedShares: '1500000', pricePerShare: '1.5' },
            { name: 'Common Stock', classType: 'common', companyId: 'COMP-1796519087961', issuedShares: '6000000', pricePerShare: '0.0001' }
          ]
        });

        const result = await advancedAnalyticsService.getAnalyticsSummary('COMP-1796519087961');

        expect(result.totalEquityIssued).toBeCloseTo(2250600, 5);
        expect(result.totalEquityIssued).not.toBe(0);
      });

      // #2228 (c): the securities table is shared by FOUR models (#1398). A SAFE
      // / SAFE-conversion / equity-plan sibling row must NOT be miscounted as a
      // share class, so its value must not leak into totalEquityIssued.
      it('should not count SAFE / conversion / equity-plan siblings as share classes', async () => {
        Stakeholder.find = jest.fn().mockResolvedValue([]);
        wireAdapter({
          securities: [
            // genuine share class -> 100,000 @ $2 = 200,000
            { name: 'Common', classType: 'common', issuedShares: '100000', pricePerShare: '2' },
            // SAFE sibling: has a safeId and carries numerics that would inflate
            // the sum if miscounted. Must be excluded.
            { safeId: 'SAFE-1', safeType: 'post-money', issuedShares: '999999', pricePerShare: '999' },
            // SAFE-conversion sibling (carries conversionId AND shareClassId).
            { conversionId: 'CONV-1', shareClassId: 'SC-1', issuedShares: '888888', pricePerShare: '888' },
            // Equity-plan sibling.
            { planId: 'PLAN-1', _type: 'equity_plan', issuedShares: '777777', pricePerShare: '777' }
          ]
        });

        const result = await advancedAnalyticsService.getAnalyticsSummary('COMP001');

        // Only the genuine share class contributes.
        expect(result.totalEquityIssued).toBe(200000);
      });

      it('should throw when companyId is missing', async () => {
        await expect(advancedAnalyticsService.getAnalyticsSummary())
          .rejects.toThrow('Company ID is required');
      });

      it('should return zeroed equity when there are no share classes', async () => {
        Stakeholder.find = jest.fn().mockResolvedValue([]);
        wireAdapter({ securities: [], documents: [] });

        const result = await advancedAnalyticsService.getAnalyticsSummary('COMP001');

        expect(result.totalStakeholders).toBe(0);
        expect(result.documentsCount).toBe(0);
        expect(result.totalEquityIssued).toBe(0);
      });

      // #2228 (b) + follow-up to #2231: documents are stored under `companyId`
      // (camelCase), NOT `company_id`. The old read filtered on `company_id`
      // and counted 0. Also pins that a { data, total } wrapper is unwrapped
      // and does not 500.
      it('should count documents read by the companyId spelling, unwrapping a { data, total } wrapper', async () => {
        Stakeholder.find = jest.fn().mockResolvedValue([
          { stakeholderId: 'SH001', name: 'Founder 1', role: 'Founder', totalGrantedShares: 8000000 },
          { stakeholderId: 'SH002', name: 'Founder 2', role: 'Founder', totalGrantedShares: 2000000 },
          { stakeholderId: 'SH003', name: 'Investor 1', role: 'Investor', totalGrantedShares: 0 }
        ]);

        // One real document, returned as ZeroDB's wrapper object (not an array).
        databaseAdapter.find = jest.fn().mockImplementation((modelName, query = {}) => {
          if (modelName === 'Document') {
            if ('ownerCompany' in query) return Promise.resolve({ data: [], total: 0 });
            return Promise.resolve({ data: [{ row_id: 'DOC001', type: 'safe', companyId: 'COMP-1796519087961' }], total: 1 });
          }
          if (modelName === 'ShareClass') {
            return Promise.resolve([
              { name: 'Class A Common', classType: 'common', authorizedShares: '8000000' },
              { name: 'Class B Preferred', classType: 'preferred', authorizedShares: '2000000' }
            ]);
          }
          return Promise.resolve([]);
        });

        let result;
        await expect(
          (async () => { result = await advancedAnalyticsService.getAnalyticsSummary('COMP-1796519087961'); })()
        ).resolves.not.toThrow();

        expect(result.totalStakeholders).toBe(3);
        expect(result.documentsCount).toBe(1); // unwrapped from `.data`, not a throw
      });

      // Documents carry tenancy under TWO spellings (#1411): `companyId` and
      // `ownerCompany`. Both are unioned and de-duplicated by row id, so the
      // same row returned under both spellings is counted once.
      it('should union companyId and ownerCompany documents and de-duplicate by id', async () => {
        Stakeholder.find = jest.fn().mockResolvedValue([]);
        wireAdapter({
          securities: [],
          documents: [
            { row_id: 'DOC001', companyId: 'COMP001' },
            { row_id: 'DOC002', companyId: 'COMP001' }
          ],
          // DOC002 is the SAME row surfaced under the ownerCompany spelling;
          // DOC003 is Clerky-only. Result must be 3 distinct, not 4.
          documentsByOwnerCompany: [
            { row_id: 'DOC002', ownerCompany: 'COMP001' },
            { row_id: 'DOC003', ownerCompany: 'COMP001' }
          ]
        });

        const result = await advancedAnalyticsService.getAnalyticsSummary('COMP001');

        expect(result.documentsCount).toBe(3);
      });

      // The canonical /documents read drops soft-deleted rows before counting.
      it('should exclude soft-deleted documents from the count', async () => {
        Stakeholder.find = jest.fn().mockResolvedValue([]);
        wireAdapter({
          securities: [],
          documents: [
            { row_id: 'DOC001', companyId: 'COMP001', status: 'active' },
            { row_id: 'DOC002', companyId: 'COMP001', status: 'deleted' }
          ]
        });

        const result = await advancedAnalyticsService.getAnalyticsSummary('COMP001');

        expect(result.documentsCount).toBe(1);
      });

      // #2228 (a edge): share classes with NO issuedShares / pricePerShare
      // (real Class A Common / Class B Preferred carry only authorizedShares)
      // must yield totalEquityIssued:0, never NaN and never a 500.
      it('should report totalEquityIssued:0 for share classes lacking issuedShares/pricePerShare', async () => {
        Stakeholder.find = jest.fn().mockResolvedValue([]);
        wireAdapter({
          securities: [
            { name: 'Class A Common', classType: 'common', authorizedShares: '8000000' },
            { name: 'Class B Preferred', classType: 'preferred', authorizedShares: '2000000' }
          ]
        });

        const result = await advancedAnalyticsService.getAnalyticsSummary('COMP001');

        expect(result.totalEquityIssued).toBe(0);
        expect(Number.isNaN(result.totalEquityIssued)).toBe(false);
      });

      // One failing sub-aggregation must not take down the whole summary.
      it('should default a failed sub-aggregation to 0 rather than throwing', async () => {
        Stakeholder.find = jest.fn().mockRejectedValue(new Error('stakeholder store down'));
        databaseAdapter.find = jest.fn().mockImplementation((modelName, query = {}) => {
          if (modelName === 'Document') {
            if ('ownerCompany' in query) return Promise.resolve([]);
            return Promise.resolve([{ row_id: 'D1', companyId: 'COMP001' }]);
          }
          if (modelName === 'ShareClass') {
            return Promise.resolve([{ name: 'Common', classType: 'common', issuedShares: '1000000', pricePerShare: '1' }]);
          }
          return Promise.resolve([]);
        });

        const result = await advancedAnalyticsService.getAnalyticsSummary('COMP001');

        expect(result.totalStakeholders).toBe(0);     // failed → 0, not a throw
        expect(result.documentsCount).toBe(1);
        expect(result.totalEquityIssued).toBe(1000000);
      });
    });
  });

  describe('Document Analytics', () => {
    describe('getDocumentAnalytics', () => {
      it('should analyze document patterns using ZeroDB', async () => {
        const companyId = 'COMP001';

        zerodbService.queryTable.mockResolvedValue([
          { document_id: 'DOC001', type: 'financial_report', created_at: new Date('2023-01-15') },
          { document_id: 'DOC002', type: 'financial_report', created_at: new Date('2023-02-15') },
          { document_id: 'DOC003', type: 'compliance_doc', created_at: new Date('2023-03-15') },
          { document_id: 'DOC004', type: 'legal_agreement', created_at: new Date('2023-04-15') }
        ]);

        const result = await advancedAnalyticsService.getDocumentAnalytics(companyId);

        expect(result).toBeDefined();
        expect(result.totalDocuments).toBe(4);
        expect(result.documentsByType.financial_report).toBe(2);
        expect(result.documentsByType.compliance_doc).toBe(1);
      });

      it('should calculate document activity metrics', async () => {
        const companyId = 'COMP002';
        const now = new Date();
        const oneMonthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

        zerodbService.queryTable.mockResolvedValue([
          { document_id: 'DOC001', type: 'financial_report', created_at: now },
          { document_id: 'DOC002', type: 'financial_report', created_at: now },
          { document_id: 'DOC003', type: 'compliance_doc', created_at: oneMonthAgo }
        ]);

        const result = await advancedAnalyticsService.getDocumentAnalytics(companyId);

        expect(result.activityMetrics).toBeDefined();
        expect(result.activityMetrics.recentDocuments).toBe(2);
        expect(result.activityMetrics.averagePerMonth).toBeDefined();
      });
    });
  });

  describe('Vector-Based Predictions', () => {
    describe('getPredictiveInsights', () => {
      it('should generate predictions using vector embeddings', async () => {
        const companyId = 'COMP001';

        Company.findOne = jest.fn().mockResolvedValue({
          companyId: 'COMP001',
          CompanyName: 'TechCorp',
          CompanyType: 'startup',
          industry: 'Technology'
        });

        zerodbService.searchVectors.mockResolvedValue({
          vectors: [
            {
              vector_metadata: {
                company_id: 'COMP002',
                company_name: 'SimilarTech',
                growth_rate: 0.25,
                revenue: 5000000
              },
              similarity_score: 0.92
            },
            {
              vector_metadata: {
                company_id: 'COMP003',
                company_name: 'AnotherTech',
                growth_rate: 0.18,
                revenue: 3000000
              },
              similarity_score: 0.85
            }
          ],
          search_time_ms: 15
        });

        const result = await advancedAnalyticsService.getPredictiveInsights(companyId);

        expect(result).toBeDefined();
        expect(result.predictedGrowthRate).toBeDefined();
        expect(result.similarCompanies).toHaveLength(2);
        expect(result.confidenceScore).toBeGreaterThan(0);
      });

      it('should predict potential investment outcomes', async () => {
        const companyId = 'COMP001';
        const investmentScenario = {
          amount: 2000000,
          investmentType: 'Series A'
        };

        Company.findOne = jest.fn().mockResolvedValue({
          companyId: 'COMP001',
          CompanyName: 'TechCorp',
          CompanyType: 'startup',
          industry: 'Technology'
        });

        zerodbService.searchVectors.mockResolvedValue({
          vectors: [
            {
              vector_metadata: {
                company_id: 'COMP002',
                post_investment_growth: 0.35,
                exit_valuation: 50000000
              },
              similarity_score: 0.88
            }
          ],
          search_time_ms: 10
        });

        const result = await advancedAnalyticsService.predictInvestmentOutcome(companyId, investmentScenario);

        expect(result).toBeDefined();
        expect(result.predictedGrowth).toBeDefined();
        expect(result.expectedValuation).toBeDefined();
        expect(result.riskAssessment).toBeDefined();
      });
    });

    describe('findSimilarPerformingCompanies', () => {
      it('should find companies with similar performance patterns', async () => {
        const companyId = 'COMP001';

        Company.findOne = jest.fn().mockResolvedValue({
          companyId: 'COMP001',
          CompanyName: 'TechCorp',
          CompanyType: 'startup'
        });

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportingPeriod: 'Q1-2023', totalRevenue: 100000 },
          { reportingPeriod: 'Q2-2023', totalRevenue: 120000 }
        ]);

        zerodbService.searchVectors.mockResolvedValue({
          vectors: [
            {
              vector_metadata: { company_id: 'COMP002', company_name: 'SimilarCorp' },
              similarity_score: 0.90
            }
          ],
          search_time_ms: 12
        });

        const result = await advancedAnalyticsService.findSimilarPerformingCompanies(companyId, 5);

        expect(result).toBeDefined();
        expect(result.sourceCompanyId).toBe(companyId);
        expect(result.similarCompanies).toHaveLength(1);
      });
    });
  });

  describe('Time-Series Analysis', () => {
    describe('getTimeSeriesAnalysis', () => {
      it('should perform time-series decomposition', async () => {
        const companyId = 'COMP001';
        const metric = 'revenue';

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportingPeriod: 'Q1-2022', totalRevenue: 90000, reportDate: new Date('2022-03-31') },
          { reportingPeriod: 'Q2-2022', totalRevenue: 100000, reportDate: new Date('2022-06-30') },
          { reportingPeriod: 'Q3-2022', totalRevenue: 85000, reportDate: new Date('2022-09-30') },
          { reportingPeriod: 'Q4-2022', totalRevenue: 120000, reportDate: new Date('2022-12-31') },
          { reportingPeriod: 'Q1-2023', totalRevenue: 100000, reportDate: new Date('2023-03-31') },
          { reportingPeriod: 'Q2-2023', totalRevenue: 115000, reportDate: new Date('2023-06-30') },
          { reportingPeriod: 'Q3-2023', totalRevenue: 95000, reportDate: new Date('2023-09-30') },
          { reportingPeriod: 'Q4-2023', totalRevenue: 140000, reportDate: new Date('2023-12-31') }
        ]);

        const result = await advancedAnalyticsService.getTimeSeriesAnalysis(companyId, metric);

        expect(result).toBeDefined();
        expect(result.trend).toBeDefined();
        expect(result.seasonality).toBeDefined();
        expect(result.volatility).toBeDefined();
      });

      it('should detect seasonality patterns', async () => {
        const companyId = 'COMP002';
        const metric = 'revenue';

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportingPeriod: 'Q1-2022', totalRevenue: 100000, reportDate: new Date('2022-03-31') },
          { reportingPeriod: 'Q2-2022', totalRevenue: 110000, reportDate: new Date('2022-06-30') },
          { reportingPeriod: 'Q3-2022', totalRevenue: 105000, reportDate: new Date('2022-09-30') },
          { reportingPeriod: 'Q4-2022', totalRevenue: 150000, reportDate: new Date('2022-12-31') },
          { reportingPeriod: 'Q1-2023', totalRevenue: 115000, reportDate: new Date('2023-03-31') },
          { reportingPeriod: 'Q2-2023', totalRevenue: 125000, reportDate: new Date('2023-06-30') },
          { reportingPeriod: 'Q3-2023', totalRevenue: 120000, reportDate: new Date('2023-09-30') },
          { reportingPeriod: 'Q4-2023', totalRevenue: 170000, reportDate: new Date('2023-12-31') }
        ]);

        const result = await advancedAnalyticsService.getTimeSeriesAnalysis(companyId, metric);

        expect(result.seasonality.detected).toBe(true);
        expect(result.seasonality.peakQuarter).toBe('Q4');
      });

      it('should calculate year-over-year growth', async () => {
        const companyId = 'COMP003';
        const metric = 'revenue';

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportingPeriod: 'Q1-2022', totalRevenue: 100000, reportDate: new Date('2022-03-31') },
          { reportingPeriod: 'Q1-2023', totalRevenue: 130000, reportDate: new Date('2023-03-31') }
        ]);

        const result = await advancedAnalyticsService.getTimeSeriesAnalysis(companyId, metric);

        expect(result.yearOverYearGrowth).toBeDefined();
        expect(result.yearOverYearGrowth['Q1']).toBeCloseTo(30, 0);
      });
    });
  });

  describe('Cohort Analysis', () => {
    describe('getStakeholderCohorts', () => {
      it('should group stakeholders into cohorts by join date', async () => {
        const companyId = 'COMP001';

        Stakeholder.find = jest.fn().mockResolvedValue([
          { stakeholderId: 'SH001', name: 'Early Bird 1', role: 'Founder', createdAt: new Date('2020-01-15'), totalGrantedShares: 30000000 },
          { stakeholderId: 'SH002', name: 'Early Bird 2', role: 'Founder', createdAt: new Date('2020-02-15'), totalGrantedShares: 25000000 },
          { stakeholderId: 'SH003', name: 'Series A Investor', role: 'Investor', createdAt: new Date('2021-06-15'), totalGrantedShares: 15000000 },
          { stakeholderId: 'SH004', name: 'Late Employee', role: 'Employee', createdAt: new Date('2023-01-15'), totalGrantedShares: 2000000 }
        ]);

        const result = await advancedAnalyticsService.getStakeholderCohorts(companyId);

        expect(result).toBeDefined();
        expect(result.cohorts).toBeDefined();
        expect(result.cohorts['2020']).toBeDefined();
        expect(result.cohorts['2020'].count).toBe(2);
        expect(result.cohorts['2020'].totalEquity).toBe(55000000);
      });

      it('should analyze cohort retention', async () => {
        const companyId = 'COMP002';

        Stakeholder.find = jest.fn().mockResolvedValue([
          { stakeholderId: 'SH001', name: 'Active Founder', role: 'Founder', createdAt: new Date('2020-01-15'), status: 'active', totalGrantedShares: 30000000 },
          { stakeholderId: 'SH002', name: 'Former Employee', role: 'Employee', createdAt: new Date('2020-06-15'), status: 'inactive', totalGrantedShares: 0 },
          { stakeholderId: 'SH003', name: 'Active Investor', role: 'Investor', createdAt: new Date('2021-01-15'), status: 'active', totalGrantedShares: 15000000 }
        ]);

        const result = await advancedAnalyticsService.getStakeholderCohorts(companyId);

        expect(result.retentionByYear).toBeDefined();
        expect(result.retentionByYear['2020']).toBeCloseTo(50, 0);
        expect(result.retentionByYear['2021']).toBe(100);
      });
    });

    describe('getInvestmentCohorts', () => {
      it('should analyze investment cohorts', async () => {
        const companyId = 'COMP001';

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportDate: new Date('2022-03-31'), totalRevenue: 100000, netIncome: 20000 },
          { reportDate: new Date('2022-06-30'), totalRevenue: 120000, netIncome: 30000 },
          { reportDate: new Date('2023-03-31'), totalRevenue: 150000, netIncome: 45000 }
        ]);

        const result = await advancedAnalyticsService.getInvestmentCohorts(companyId);

        expect(result).toBeDefined();
        expect(result.cohorts).toBeDefined();
        expect(result.performanceByPeriod).toHaveLength(3);
      });
    });
  });

  describe('Custom Reports', () => {
    describe('generateCustomReport', () => {
      it('should generate a custom analytics report', async () => {
        const companyId = 'COMP001';
        const reportConfig = {
          metrics: ['revenue', 'stakeholders', 'dilution'],
          timeRange: { start: new Date('2023-01-01'), end: new Date('2023-12-31') },
          format: 'detailed'
        };

        ShareClass.find = jest.fn().mockResolvedValue([
          { shareClassId: 'SC001', name: 'Common', authorizedShares: 10000000, dilutedShares: 8000000, ownershipPercentage: 80 }
        ]);

        Stakeholder.find = jest.fn().mockResolvedValue([
          { stakeholderId: 'SH001', name: 'Founder', role: 'Founder', totalGrantedShares: 50000000 }
        ]);

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportingPeriod: 'Q1-2023', totalRevenue: 100000 }
        ]);

        const result = await advancedAnalyticsService.generateCustomReport(companyId, reportConfig);

        expect(result).toBeDefined();
        expect(result.report).toBeDefined();
        expect(result.report.revenue).toBeDefined();
        expect(result.report.stakeholders).toBeDefined();
        expect(result.report.dilution).toBeDefined();
        expect(result.generatedAt).toBeDefined();
      });

      it('should support export formats', async () => {
        const companyId = 'COMP001';
        const reportConfig = {
          metrics: ['revenue'],
          timeRange: { start: new Date('2023-01-01'), end: new Date('2023-12-31') },
          format: 'summary',
          exportFormat: 'json'
        };

        FinancialReport.find = jest.fn().mockResolvedValue([
          { reportingPeriod: 'Q1-2023', totalRevenue: 100000 }
        ]);

        const result = await advancedAnalyticsService.generateCustomReport(companyId, reportConfig);

        expect(result.exportable).toBe(true);
        expect(result.format).toBe('json');
      });
    });
  });

  describe('Analytics Query Optimization', () => {
    describe('optimizeQuery', () => {
      it('should cache frequently accessed analytics', async () => {
        const companyId = 'COMP001';

        ShareClass.find = jest.fn().mockResolvedValue([
          { shareClassId: 'SC001', name: 'Common', authorizedShares: 10000000, dilutedShares: 8000000, ownershipPercentage: 80 }
        ]);

        Stakeholder.find = jest.fn().mockResolvedValue([]);

        await advancedAnalyticsService.getCapTableSummary(companyId, { useCache: true });
        const result = await advancedAnalyticsService.getCapTableSummary(companyId, { useCache: true });

        expect(result).toBeDefined();
        expect(result.fromCache).toBe(true);
      });

      it('should batch ZeroDB queries for performance', async () => {
        const companyIds = ['COMP001', 'COMP002', 'COMP003'];

        zerodbService.queryTable.mockResolvedValue([
          { company_id: 'COMP001', metric: 'revenue', value: 100000 },
          { company_id: 'COMP002', metric: 'revenue', value: 150000 },
          { company_id: 'COMP003', metric: 'revenue', value: 200000 }
        ]);

        const result = await advancedAnalyticsService.batchGetMetrics(companyIds, 'revenue');

        expect(result).toBeDefined();
        expect(result).toHaveLength(3);
        expect(zerodbService.queryTable).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Store Analytics to ZeroDB', () => {
    describe('storeAnalyticsSnapshot', () => {
      it('should store analytics snapshot in ZeroDB', async () => {
        const companyId = 'COMP001';
        const analyticsData = {
          capTable: { totalShares: 10000000 },
          trends: { growth: 0.15 },
          timestamp: new Date()
        };

        const result = await advancedAnalyticsService.storeAnalyticsSnapshot(companyId, analyticsData);

        expect(result).toBeDefined();
        expect(result.success).toBe(true);
        expect(zerodbService.insertRows).toHaveBeenCalledWith(
          'analytics_snapshots',
          expect.arrayContaining([
            expect.objectContaining({
              company_id: companyId
            })
          ])
        );
      });

      it('should create vector embedding for analytics data', async () => {
        const companyId = 'COMP001';
        const analyticsData = {
          capTable: { totalShares: 10000000 },
          trends: { growth: 0.15 }
        };

        await advancedAnalyticsService.storeAnalyticsSnapshot(companyId, analyticsData);

        expect(vectorService.generateEmbedding).toHaveBeenCalled();
        expect(zerodbService.upsertVector).toHaveBeenCalledWith(
          expect.any(Array),
          'analytics',
          expect.objectContaining({ company_id: companyId }),
          expect.any(String),
          expect.stringContaining('analytics:COMP001')
        );
      });
    });
  });

  describe('Error Handling', () => {
    it('should handle ZeroDB connection errors gracefully', async () => {
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB connection failed'));

      const companyId = 'COMP001';

      await expect(advancedAnalyticsService.getDocumentAnalytics(companyId))
        .rejects.toThrow('ZeroDB connection failed');
    });

    it('should handle missing data gracefully', async () => {
      const companyId = 'COMP001';

      ShareClass.find = jest.fn().mockResolvedValue([]);

      Stakeholder.find = jest.fn().mockResolvedValue([]);

      const result = await advancedAnalyticsService.getCapTableSummary(companyId);

      expect(result).toBeDefined();
      expect(result.totalAuthorizedShares).toBe(0);
      expect(result.error).toBeUndefined();
    });

    it('should validate input parameters', async () => {
      await expect(advancedAnalyticsService.getCapTableSummary(null))
        .rejects.toThrow('Company ID is required');

      await expect(advancedAnalyticsService.getInvestmentTrends('COMP001', null))
        .rejects.toThrow('Time range is required');
    });
  });
});
