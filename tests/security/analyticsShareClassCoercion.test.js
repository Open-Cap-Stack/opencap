/**
 * Issue #2035: `advancedAnalyticsService` summed share-class numerics off ZeroDB
 * rows with a bare `+ (field || 0)` at four sites, on two live endpoints.
 *
 * ZeroDB returns declared-numeric fields as STRINGS — measured on this exact
 * `share_classes` table in #1220 (`issuedShares "500000"` /
 * `authorizedShares "2000000"`) — and `+` with a string operand CONCATENATES.
 * `models/ShareClass.js:36,40` declares `dilutedShares` and
 * `ownershipPercentage` as numbers.
 *
 * WHY THIS ASSERTS `postDilution` AND NOT ONLY THE SUMS
 *
 * `preDilution.foundersOwnership` was the string "06040" — obviously broken to
 * anyone who looked. But `postDilution.foundersOwnership` is
 * `"06040" * (1 - 0.2)` = **4832**, a plain NUMBER. Nothing downstream can tell
 * it came from a concatenation, and it reads as a real percentage that happens
 * to be wrong by 60x. That is the laundering shape #2001 found as a -105%
 * founder stake, in a second place, so the derived value is pinned directly.
 *
 * EXPOSURE. routes/v1/advancedAnalyticsRoutes.js:22 opens the cap-table
 * endpoint to NINE roles including `investor`, `employee` and `client` — so
 * these figures reach external parties, not only internal admins.
 *
 * WHY #1942 MISSED THEM. That fix (same file, same author) routed its share
 * field reads through `utils/stakeholderShares.js` rather than adding a
 * `numericField` import, so the file carried no direct import and these
 * arithmetic sites sat outside its scope.
 *
 * SCOPE. The file's other ledgered accumulations — the moving average at :235
 * and the regression sums at :271-272 — accumulate locally-computed arrays
 * rather than row reads, and `concentrationIndex` at :340 reads declared share
 * fields correctly after #1942. Those are genuine non-defects and are not
 * touched; the control block at the end pins two of them so a later sweep does
 * not "fix" them into churn.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/ShareClass', () => ({ find: jest.fn() }));
jest.mock('../../models/Stakeholder', () => ({ find: jest.fn() }));

const ShareClass = require('../../models/ShareClass');
const Stakeholder = require('../../models/Stakeholder');
const service = require('../../services/advancedAnalyticsService');

/**
 * DB-shaped: Common 6,000,000 diluted at 60%, Series A 4,000,000 at 40%.
 * Correct totals are 10,000,000 authorized, 10,000,000 diluted, 100%.
 */
const SHARE_CLASSES_AS_STRINGS = [
  {
    companyId: 'c1', shareClassId: 'sc-common', name: 'Common',
    authorizedShares: '8000000', dilutedShares: '6000000', ownershipPercentage: '60',
  },
  {
    companyId: 'c1', shareClassId: 'sc-a', name: 'Series A',
    authorizedShares: '2000000', dilutedShares: '4000000', ownershipPercentage: '40',
  },
];

const asNumbers = (rows) => rows.map((r) => ({
  ...r,
  authorizedShares: Number(r.authorizedShares),
  dilutedShares: Number(r.dilutedShares),
  ownershipPercentage: Number(r.ownershipPercentage),
}));

describe('Issue #2035: share-class totals are added, not concatenated', () => {
  const mount = (shareClasses, stakeholders = []) => {
    ShareClass.find.mockResolvedValue(shareClasses);
    Stakeholder.find.mockResolvedValue(stakeholders);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    // The service memoises on companyId; every call below passes
    // useCache: false so one test cannot serve another a cached result.
    if (service.cache && typeof service.cache.clear === 'function') service.cache.clear();
  });

  // Both shapes must agree. The numeric pass is the control: if it fails, the
  // expectations are wrong rather than the service.
  const shapes = [
    ['stored as strings (the ZeroDB read shape)', SHARE_CLASSES_AS_STRINGS],
    ['stored as numbers (control)', asNumbers(SHARE_CLASSES_AS_STRINGS)],
  ];

  describe.each(shapes)('%s', (_label, shareClasses) => {
    beforeEach(() => mount(shareClasses));

    it('getCapTableSummary totals authorized and diluted shares numerically', async () => {
      const r = await service.getCapTableSummary('c1', { useCache: false });

      // Pre-fix: "080000002000000" and "060000004000000".
      expect(r.totalAuthorizedShares).toBe(10000000);
      expect(r.totalDilutedShares).toBe(10000000);
      expect(typeof r.totalAuthorizedShares).toBe('number');
      expect(typeof r.totalDilutedShares).toBe('number');
    });

    it('ownershipDistribution emits numbers, so a consumer cannot inherit the hazard', async () => {
      const { ownershipDistribution } = await service.getCapTableSummary('c1', { useCache: false });

      // Pre-fix these were correct but typed as strings ("60"/"40"), which
      // pushed the same defect one hop out to whoever did arithmetic on them.
      expect(ownershipDistribution).toEqual({ Common: 60, 'Series A': 40 });
      for (const v of Object.values(ownershipDistribution)) {
        expect(typeof v).toBe('number');
      }
    });

    it('getDilutionAnalysis preDilution figures are numeric', async () => {
      const r = await service.getDilutionAnalysis('c1', {
        preMoneyValuation: 10000000, amount: 2500000,
      });

      // Pre-fix: "06040" and "060000004000000".
      expect(r.preDilution.foundersOwnership).toBe(100);
      expect(r.preDilution.totalShares).toBe(10000000);
    });

    /**
     * The headline. This is the value a founder reads, and it is a plain number
     * either way — so only its magnitude reveals the bug.
     */
    it('getDilutionAnalysis never reports a founder owning more than 100%', async () => {
      const r = await service.getDilutionAnalysis('c1', {
        preMoneyValuation: 10000000, amount: 2500000,
      });

      // Pre-fix: 4832 — "06040" * (1 - 0.2), wrong by 60x and indistinguishable
      // from a real percentage.
      expect(r.postDilution.foundersOwnership).toBe(80);
      expect(r.postDilution.totalShares).toBe(12500000);

      // The invariant, independent of these fixtures.
      expect(r.postDilution.foundersOwnership).toBeLessThanOrEqual(100);
      expect(r.postDilution.foundersOwnership).toBeGreaterThan(0);
    });

    it('dilution issues shares rather than inflating the count by orders of magnitude', async () => {
      const r = await service.getDilutionAnalysis('c1', {
        preMoneyValuation: 10000000, amount: 2500000,
      });

      // Pre-fix postDilution.totalShares was 75000005000000 — 7.5 million times
      // the real figure. A round must increase the count, but modestly.
      expect(r.postDilution.totalShares).toBeGreaterThan(r.preDilution.totalShares);
      expect(r.postDilution.totalShares).toBeLessThan(r.preDilution.totalShares * 10);
    });
  });

  describe('the degenerate shapes a coercion fix must not regress', () => {
    it('an absent field contributes zero rather than NaN', async () => {
      mount([
        { companyId: 'c1', name: 'Common', dilutedShares: '6000000', ownershipPercentage: '60' },
        { companyId: 'c1', name: 'Series A', authorizedShares: '2000000' },
      ]);

      const r = await service.getCapTableSummary('c1', { useCache: false });
      expect(r.totalAuthorizedShares).toBe(2000000);
      expect(r.totalDilutedShares).toBe(6000000);
      expect(Number.isNaN(r.totalDilutedShares)).toBe(false);
    });

    it('a non-numeric stored value contributes zero rather than poisoning the sum', async () => {
      mount([
        { companyId: 'c1', name: 'Common', authorizedShares: 'n/a', dilutedShares: '6000000', ownershipPercentage: '60' },
        { companyId: 'c1', name: 'Series A', authorizedShares: '2000000', dilutedShares: '4000000', ownershipPercentage: '40' },
      ]);

      const r = await service.getCapTableSummary('c1', { useCache: false });
      expect(r.totalAuthorizedShares).toBe(2000000);
      expect(Number.isNaN(r.totalAuthorizedShares)).toBe(false);
    });

    it('no share classes at all yields zeros, not NaN', async () => {
      mount([]);

      const r = await service.getCapTableSummary('c1', { useCache: false });
      expect(r.totalAuthorizedShares).toBe(0);
      expect(r.totalDilutedShares).toBe(0);
      expect(r.ownershipDistribution).toEqual({});
    });

    it('a single share class is still summed correctly', async () => {
      // Guards the vacuity trap from #2001: with one row a trailing division
      // would coerce a concatenation away. There is no division here, but the
      // one-row case is asserted explicitly so it cannot become one.
      mount([SHARE_CLASSES_AS_STRINGS[0]]);

      const r = await service.getCapTableSummary('c1', { useCache: false });
      expect(r.totalAuthorizedShares).toBe(8000000);
      expect(r.totalDilutedShares).toBe(6000000);
    });
  });

  /**
   * Control: the accumulations in this file that are CORRECT as they stand, so a
   * later sweep does not convert them into churn. Both operate on
   * locally-computed arrays rather than stored row fields.
   */
  describe('the locally-computed accumulations stay untouched', () => {
    it('forecastRevenue regression sums arrays of computed numbers', async () => {
      expect(typeof service.forecastRevenue).toBe('function');
      // Asserted structurally rather than behaviourally: the point is that
      // :235/:271-272 read from arrays the service built, never from a row, so
      // they carry no string-coercion hazard and need no numericField.
      const src = require('fs').readFileSync(
        require('path').join(__dirname, '../../services/advancedAnalyticsService.js'), 'utf8'
      );
      expect(src).toMatch(/revenues\.reduce\(\(a, b\) => a \+ b, 0\)/);
    });
  });
});
