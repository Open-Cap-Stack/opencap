'use strict';

/**
 * Issue #1940 — the fundraising runway was structurally 0 for every company
 * that has ever existed, and the endpoint then told every founder to raise
 * immediately.
 *
 * ============================================================
 * THE DEFECT
 * ============================================================
 *
 * `services/fundraisingAnalyticsService.js:153-156` (and again at :429-431):
 *
 *   burnRate = financials.monthlyBurnRate || 0;
 *   const currentCash = financials.currentCash || 0;
 *   runwayMonths = burnRate > 0 ? Math.floor(currentCash / burnRate) : 0;
 *
 * `models/financialReport.js` declares 15 fields and NEITHER name is among
 * them: `_id companyId reportingPeriod reportDate reportType revenue{...}
 * expenses{...} totalRevenue totalExpenses netIncome notes tags userId
 * lastModifiedBy createdAt updatedAt`.
 *
 * A write-site grep over controllers/ services/ models/ utils/ middleware/
 * jobs/ routes/ scripts/ packages/ finds ZERO write sites for either. The only
 * other `monthlyBurnRate` in the repo is `models/MaterialEvent.js:890`, where
 * it is a destructured FUNCTION PARAMETER — a caller-supplied argument, never a
 * stored field. That is the correct pattern, and it confirms these names only
 * ever existed as parameters.
 *
 * So `burnRate` was always 0, the ternary always took its else branch, and
 * `runwayMonths` was always 0. This is the #1906 family (a field name no schema
 * declares, which `|| 0` turns into a confident zero) — the fourth instance
 * after #1873, #1869 and #1913, and already listed as "LIKELY DEFECT" at
 * `tests/security/undeclaredFieldReadLedger.test.js:98-102` without ever being
 * filed.
 *
 * ============================================================
 * WHY THIS ONE IS WORSE THAN A SILENT ZERO
 * ============================================================
 *
 * The other members of the family report a wrong number. This one converts a
 * wrong number into FINANCIAL ADVICE carrying a `high` priority flag:
 *
 *   if (runwayMonths < 6) -> 'Runway is below 6 months. Begin fundraising
 *                            immediately.'  /  'Start investor outreach now'
 *
 * `0 < 6` is always true, so every company was always told it had under six
 * months of runway. The `< 12` and `else` branches, and the
 * `burnRate > 0 && currentCash > 0` burn-efficiency branch at :712, were all
 * DEAD CODE — unreachable for every possible input. `optimalRaiseTimeframe`
 * (:462) was always `'immediately'`.
 *
 * A founder with twelve months of runway who is told to start investor outreach
 * NOW is being pushed to raise from a position of weakness. And because the
 * alarm fired for everyone, it was indistinguishable from a working feature:
 * there was no company for which the page looked right, so nobody could notice
 * by comparison.
 *
 * ============================================================
 * WHAT THE FIX CAN AND CANNOT RECOVER — the load-bearing distinction
 * ============================================================
 *
 * BURN is derivable from declared fields: `totalExpenses - totalRevenue`,
 * normalised to a month via `reportType` (monthly 1, quarterly 3, annual 12).
 *
 * CASH IS NOT. No field in the entire FinancialReport schema represents a cash
 * balance. There is revenue, there are expenses, there is net income — there is
 * no balance sheet. So the honest answer for `currentCash` and therefore for
 * `runwayMonths` is UNAVAILABLE, and the tests below pin `null` rather than 0.
 *
 * Reporting 0 for an unknown cash balance is what produced the bug. Replacing
 * one fabricated number with a differently-fabricated number would be the
 * `numericField(x, null) -> 0` trap from #1809 in a new place: a confident
 * wrong answer is worse than an admitted gap, especially when the consumer
 * turns it into a priority-high instruction.
 *
 * Hence the recommendation is gated on AVAILABILITY, not just on the value, and
 * that gate is mutation-tested separately from the burn derivation (#1898 — a
 * producer fix masks a consumer gap).
 */

const databaseAdapter = require('../../services/databaseAdapter');
const fundraisingAnalyticsService = require('../../services/fundraisingAnalyticsService');

/**
 * A real, schema-legal FinancialReport. $200k/month of burn, expressed the only
 * way the declared schema allows: revenue and expenses for a quarter.
 */
const QUARTERLY_BURNING = {
  _id: 'fr-1940',
  companyId: 'COMP-1940',
  reportingPeriod: 'Q3-2026',
  reportDate: '2026-09-30',
  reportType: 'quarterly',
  revenue: { sales: 300000, services: 0, other: 0 },
  expenses: { salaries: 700000, marketing: 100000, operations: 100000, other: 0 },
  totalRevenue: 300000,
  totalExpenses: 900000,
  netIncome: -600000, // -$600k/quarter => $200k/month
  userId: 'u-1940',
};

const ROUNDS = [{
  roundId: 'R1', roundName: 'Seed', RoundType: 'Seed', companyId: 'COMP-1940',
  amountRaised: 2500000, equityGiven: 20, date: '2025-03-01',
}];

describe('#1940 fundraising runway must not fabricate a zero', () => {
  let financialRows;

  beforeEach(() => {
    financialRows = [QUARTERLY_BURNING];
    jest.restoreAllMocks();
    jest.spyOn(databaseAdapter, 'find').mockImplementation(async (model) => {
      if (model === 'FundraisingRound') return ROUNDS;
      if (model === 'FinancialReport') return financialRows;
      return [];
    });
    jest.spyOn(databaseAdapter, 'findOne').mockImplementation(async (model) => {
      if (model === 'FinancialReport') return financialRows[0] || null;
      return null;
    });
  });

  afterEach(() => jest.restoreAllMocks());

  describe('burn rate is derived from the fields that actually exist', () => {
    it('reports $200,000/month from a quarterly report, not 0', async () => {
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      expect(r.burnRate).toBeCloseTo(200000, 2);
    });

    it('normalises a monthly report by 1', async () => {
      financialRows = [{
        ...QUARTERLY_BURNING, reportType: 'monthly',
        totalRevenue: 100000, totalExpenses: 300000, netIncome: -200000,
      }];
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      expect(r.burnRate).toBeCloseTo(200000, 2);
    });

    it('normalises an annual report by 12', async () => {
      financialRows = [{
        ...QUARTERLY_BURNING, reportType: 'annual',
        totalRevenue: 1200000, totalExpenses: 3600000, netIncome: -2400000,
      }];
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      expect(r.burnRate).toBeCloseTo(200000, 2);
    });

    it('reports zero burn for a profitable company rather than a negative one', async () => {
      financialRows = [{
        ...QUARTERLY_BURNING,
        totalRevenue: 1200000, totalExpenses: 900000, netIncome: 300000,
      }];
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      expect(r.burnRate).toBe(0);
    });

    it('coerces ZeroDB string numerics', async () => {
      // #1220: stored numerics come back as strings, and `-` on two of them
      // happens to coerce, but an absent field would make this NaN.
      financialRows = [{
        ...QUARTERLY_BURNING, totalRevenue: '300000', totalExpenses: '900000',
      }];
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      expect(r.burnRate).toBeCloseTo(200000, 2);
    });
  });

  /**
   * THE HONESTY REQUIREMENT. No field in the schema is a cash balance, so the
   * runway is genuinely unknowable from stored data and must say so.
   */
  describe('runway is reported as unavailable, never as zero', () => {
    it('returns null rather than 0 for runwayMonths', async () => {
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      expect(r.runwayMonths).toBeNull();
      expect(r.runwayMonths).not.toBe(0);
    });

    it('returns null rather than 0 for currentCash', async () => {
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      expect(r.currentCash).toBeNull();
    });

    it('says why the runway is unavailable', async () => {
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      expect(r.runwayUnavailableReason).toMatch(/cash/i);
    });

    it('getKeyMetrics agrees with getProjections', async () => {
      const m = await fundraisingAnalyticsService.getKeyMetrics('COMP-1940');
      expect(m.runwayMonths).toBeNull();
      expect(m.burnRate).toBeCloseTo(200000, 2);
    });
  });

  /**
   * THE CONSUMER GATE — the half that makes the bug stop being dangerous.
   * Mutation-tested separately from the burn derivation above.
   */
  describe('the recommendation no longer fires on a fabricated zero', () => {
    const runwayRec = async () => {
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      return r.recommendations.find((x) => x.category === 'runway');
    };

    it('does NOT tell a company with unknown cash to raise immediately', async () => {
      const rec = await runwayRec();
      expect(rec.message).not.toMatch(/below 6 months/i);
      expect(rec.message).not.toMatch(/immediately/i);
    });

    it('does not flag an unknown runway as high priority', async () => {
      const rec = await runwayRec();
      expect(rec.priority).not.toBe('high');
    });

    it('says the runway is unknown and what would fix that', async () => {
      const rec = await runwayRec();
      expect(rec.message).toMatch(/unknown|unavailable|cannot/i);
      expect(rec.action).toMatch(/cash/i);
    });

    it('does not claim a raise is needed immediately', async () => {
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      expect(r.optimalRaiseTimeframe).not.toBe('immediately');
    });

    /**
     * ANTI-VACUITY. A fix that simply deleted the runway recommendation would
     * pass every assertion above. These pin that the advice still WORKS when a
     * runway is genuinely known — i.e. that the previously-dead `< 6`, `< 12`
     * and `else` branches are now reachable.
     */
    describe('and still works when a runway IS known', () => {
      const withCash = (cash) => fundraisingAnalyticsService.getProjections(
        'COMP-1940', { currentCash: cash }
      );

      it('warns at high priority on a genuinely short runway', async () => {
        // $600k cash at $200k/month = 3 months. This SHOULD alarm.
        const r = await withCash(600000);
        expect(r.runwayMonths).toBe(3);
        const rec = r.recommendations.find((x) => x.category === 'runway');
        expect(rec.priority).toBe('high');
        expect(rec.message).toMatch(/below 6 months/i);
        expect(r.optimalRaiseTimeframe).toBe('immediately');
      });

      it('gives the medium-priority advice between 6 and 12 months', async () => {
        // $1.8M at $200k/month = 9 months.
        const r = await withCash(1800000);
        expect(r.runwayMonths).toBe(9);
        expect(r.recommendations.find((x) => x.category === 'runway').priority)
          .toBe('medium');
      });

      it('reports a healthy runway at 12+ months', async () => {
        // $2.4M at $200k/month = 12 months — the case from the issue, which
        // pre-fix was told to raise immediately.
        const r = await withCash(2400000);
        expect(r.runwayMonths).toBe(12);
        const rec = r.recommendations.find((x) => x.category === 'runway');
        expect(rec.priority).toBe('low');
        expect(rec.message).toMatch(/healthy/i);
        expect(r.optimalRaiseTimeframe).not.toBe('immediately');
      });

      it('reaches the burn-efficiency branch that was dead code', async () => {
        const r = await withCash(1800000);
        expect(r.recommendations.some((x) => x.category === 'burn')).toBe(true);
      });
    });
  });

  /**
   * Defect 3 from the issue: even with the right field names, the report was an
   * arbitrary one. `databaseAdapter.findOne` resolves to `_findInZeroDB(table,
   * query, { limit: 1 })` with NO sort (services/databaseAdapter.js:253), so it
   * took whichever row storage returned first. Runway is a point-in-time
   * measure, so it must come from the LATEST period.
   */
  describe('burn comes from the latest report, not storage order', () => {
    it('uses the most recent reportDate when storage returns the oldest first', async () => {
      financialRows = [
        // Deliberately oldest-first, which is what the unsorted read gave.
        { ...QUARTERLY_BURNING, _id: 'old', reportDate: '2025-03-31',
          totalRevenue: 0, totalExpenses: 300000, netIncome: -300000 },
        { ...QUARTERLY_BURNING, _id: 'new', reportDate: '2026-09-30',
          totalRevenue: 300000, totalExpenses: 900000, netIncome: -600000 },
      ];
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      // Latest quarter: ($900k - $300k)/3 = $200k/mo.
      // Oldest quarter would give ($300k - $0)/3 = $100k/mo.
      expect(r.burnRate).toBeCloseTo(200000, 2);
    });
  });

  describe('a company with no financial report at all', () => {
    it('reports burn and runway as unavailable rather than zero', async () => {
      financialRows = [];
      const r = await fundraisingAnalyticsService.getProjections('COMP-1940');
      expect(r.runwayMonths).toBeNull();
      expect(r.burnRate).toBeNull();
      const rec = r.recommendations.find((x) => x.category === 'runway');
      expect(rec.priority).not.toBe('high');
    });
  });
});
