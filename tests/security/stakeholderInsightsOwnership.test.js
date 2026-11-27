'use strict';

/**
 * Issue #1942 — `GET /api/v1/analytics/stakeholder-insights/:companyId` read
 * `stakeholder.equityHoldings` in SEVEN places. `models/Stakeholder.js` declares
 * 41 fields and `equityHoldings` is not one of them, and no write path in the
 * repo ever stores it.
 *
 * Every occurrence was a READ. Zero assignments, zero object-literal keys. The
 * source comment at :56 called it a "legacy field", which is the tell: it is
 * not legacy, it is a name that was never written at all, so there is no
 * migration to look for. `services/similarityService.js:72,131` is the one
 * honest consumer — it guards on `!== undefined` and omits the field rather
 * than coercing it to 0.
 *
 * ============================================================
 * WHAT WAS STRUCTURALLY BROKEN
 * ============================================================
 *
 * :304  totalEquity = sum of the undeclared field            -> always 0
 * :306  `if (totalEquity > 0)` never opened                  -> HHI stays 0
 * :315  'high' (> 0.5) and 'moderate' (> 0.25) were DEAD     -> always 'low'
 * :321  `maxHolder.equityHoldings > 80` is `undefined > 80`   -> risk unreachable
 * :300  `.sort()` on an all-undefined key is a no-op          -> storage order
 * :740  cohort totalEquity                                   -> always 0
 *
 * Measured on a real three-person cap table stored the way the schema
 * prescribes (`totalGrantedShares`): Founder A 4,000,000 · Founder B 1,000,000 ·
 * Employee C 50,000. Founder A holds 79.2%, HHI 0.6667 -> 'high':
 *
 *   roleDistribution   : {"founder":0,"employee":0}   (truth: 5,000,000 / 50,000)
 *   concentrationIndex : 0                            (truth: ~0.6667)
 *   concentrationLevel : "low"                        (truth: "high")
 *   topStakeholders    : storage order                (truth: a real ranking)
 *
 * The key-person risk does not fire for THIS table — 4,000,000 of 5,050,000 is
 * 79.21%, just under the 80% bar — but it could never fire for any table,
 * because `undefined > 80` is false for every input. A separate fixture at 90%
 * pins that it now does.
 *
 * `topStakeholders` is the subtler half, and worth its own tests: the response
 * still contained three plausible names in a confident "top stakeholders"
 * field. Unlike the zeros there was no zero to notice. In the measured case it
 * happened to coincide with the true ranking; with any other insertion order
 * it silently would not.
 *
 * ============================================================
 * THE UNIT MISMATCH, which is why this is not a one-line rename
 * ============================================================
 *
 * The two consumers of this one field disagreed about its unit:
 *
 *   :308  `(sh.equityHoldings || 0) / totalEquity`  -> expects SHARE COUNTS
 *   :321  `maxHolder.equityHoldings > 80`           -> expects PERCENT
 *
 * So even had the field been populated, one of the two was wrong by
 * construction — the HHI would be right only for percentages, and the
 * key-person check only if holding 81 *shares* were a risk. The fix therefore
 * computes a share count from the declared field and derives the percentage
 * explicitly where a percentage is meant, rather than letting one field carry
 * two meanings. Tests pin both ends independently.
 *
 * `totalGrantedShares` is unambiguously a share count: it is what
 * `controllers/stakeholderController.js:53` exposes as `sharesHeld`/`shares`
 * and what `controllers/exportController.js:60` reads first for the `granted`
 * group.
 */

const Stakeholder = require('../../models/Stakeholder');
const analytics = require('../../services/advancedAnalyticsService');

/**
 * A real cap table, stored the way models/Stakeholder.js declares.
 * Deliberately NOT in descending order, so a no-op comparator cannot pass
 * storage order off as a correct ranking.
 */
const CAP_TABLE = [
  { stakeholderId: 'SH2', companyId: 'C1', name: 'Founder B', email: 'b@x.com',
    role: 'founder', status: 'active', totalGrantedShares: 1000000,
    createdAt: '2024-01-10' },
  { stakeholderId: 'SH3', companyId: 'C1', name: 'Employee C', email: 'c@x.com',
    role: 'employee', status: 'active', totalGrantedShares: 50000,
    createdAt: '2025-06-01' },
  { stakeholderId: 'SH1', companyId: 'C1', name: 'Founder A', email: 'a@x.com',
    role: 'founder', status: 'active', totalGrantedShares: 4000000,
    createdAt: '2024-01-10' },
];

// 4,000,000 / 1,000,000 / 50,000 of 5,050,000 total.
const TOTAL = 5050000;
const EXPECTED_HHI =
  (4000000 / TOTAL) ** 2 + (1000000 / TOTAL) ** 2 + (50000 / TOTAL) ** 2;

describe('#1942 stakeholder insights must read the declared share field', () => {
  const useRows = (rows) => jest.spyOn(Stakeholder, 'find').mockResolvedValue(rows);

  beforeEach(() => {
    jest.restoreAllMocks();
    analytics.cache.clear();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('concentration is computed from real holdings', () => {
    it('reports the true HHI rather than 0', async () => {
      useRows(CAP_TABLE);
      const r = await analytics.getStakeholderInsights('C1');
      // ~0.6667 for this cap table.
      expect(r.concentrationIndex).toBeCloseTo(EXPECTED_HHI, 6);
      expect(r.concentrationIndex).toBeGreaterThan(0.5);
    });

    it('classifies this cap table as high concentration, not low', async () => {
      useRows(CAP_TABLE);
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.concentrationLevel).toBe('high');
    });

    it('reaches the moderate branch, which was dead code', async () => {
      // Four roughly equal holders: HHI ~0.25-0.5.
      useRows([
        { stakeholderId: 'A', companyId: 'C1', name: 'A', email: 'a@x', role: 'founder', status: 'active', totalGrantedShares: 400000, createdAt: '2024-01-01' },
        { stakeholderId: 'B', companyId: 'C1', name: 'B', email: 'b@x', role: 'founder', status: 'active', totalGrantedShares: 300000, createdAt: '2024-01-01' },
        { stakeholderId: 'C', companyId: 'C1', name: 'C', email: 'c@x', role: 'employee', status: 'active', totalGrantedShares: 200000, createdAt: '2024-01-01' },
        { stakeholderId: 'D', companyId: 'C1', name: 'D', email: 'd@x', role: 'employee', status: 'active', totalGrantedShares: 100000, createdAt: '2024-01-01' },
      ]);
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.concentrationLevel).toBe('moderate');
    });

    it('still reports low concentration for a genuinely dispersed table', async () => {
      // Anti-vacuity: a fix that always said 'high' would pass the above.
      const rows = Array.from({ length: 40 }, (_, i) => ({
        stakeholderId: `S${i}`, companyId: 'C1', name: `S${i}`,
        email: `s${i}@x`, role: 'employee', status: 'active',
        totalGrantedShares: 100000, createdAt: '2024-01-01',
      }));
      useRows(rows);
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.concentrationLevel).toBe('low');
    });

    it('reports an HHI of 0 for a company with no granted shares', async () => {
      useRows([{ stakeholderId: 'A', companyId: 'C1', name: 'A', email: 'a@x',
        role: 'founder', status: 'active', totalGrantedShares: 0,
        createdAt: '2024-01-01' }]);
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.concentrationIndex).toBe(0);
      expect(r.concentrationLevel).toBe('low');
    });
  });

  /**
   * THE UNIT HALF. The key-person check means a PERCENTAGE, so it must be
   * derived, not read off a share count. Pinned separately from the HHI so a
   * fix to one cannot silently paper over the other.
   */
  describe('the key-person risk is evaluated as a percentage', () => {
    it('fires for a founder holding 90% of the cap table', async () => {
      // 4,500,000 of 5,000,000 = 90%, clearly over the 80% bar.
      useRows([
        { stakeholderId: 'A', companyId: 'C1', name: 'Dominant', email: 'a@x', role: 'founder', status: 'active', totalGrantedShares: 4500000, createdAt: '2024-01-01' },
        { stakeholderId: 'B', companyId: 'C1', name: 'Minor', email: 'b@x', role: 'employee', status: 'active', totalGrantedShares: 500000, createdAt: '2024-01-01' },
      ]);
      const r = await analytics.getStakeholderInsights('C1');
      const risk = r.risks.find((x) => x.type === 'key_person_dependency');
      expect(risk).toBeDefined();
      expect(risk.severity).toBe('high');
    });

    it('does NOT fire at 79.2%, just under the threshold', async () => {
      // The headline CAP_TABLE: 4,000,000 of 5,050,000 is 79.21%. Concentrated
      // enough for a 'high' HHI, but below the 80% key-person bar — so this
      // pins that the percentage is computed rather than approximated, and
      // that the two signals are independent.
      useRows(CAP_TABLE);
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.concentrationLevel).toBe('high');
      expect(r.risks.find((x) => x.type === 'key_person_dependency')).toBeUndefined();
    });

    it('does NOT fire for a holder of 81 shares out of millions', async () => {
      // The defect the old `> 80` had by construction: it compared a SHARE
      // COUNT against 80, so 81 shares — 0.002% of this table — would have
      // tripped the key-person alarm.
      useRows([
        { stakeholderId: 'A', companyId: 'C1', name: 'Tiny', email: 'a@x', role: 'employee', status: 'active', totalGrantedShares: 81, createdAt: '2024-01-01' },
        { stakeholderId: 'B', companyId: 'C1', name: 'Big', email: 'b@x', role: 'founder', status: 'active', totalGrantedShares: 4000000, createdAt: '2024-01-01' },
      ]);
      const r = await analytics.getStakeholderInsights('C1');
      // Tiny is not the top holder, so it is not what the risk is evaluated on.
      expect(r.topStakeholders[0].name).toBe('Big');
      // And the risk that fires is about Big (99.998%), correctly.
      const risk = r.risks.find((x) => x.type === 'key_person_dependency');
      expect(risk).toBeDefined();
      // Exactly one risk: Tiny's 81 shares contributed none of its own.
      expect(r.risks.filter((x) => x.type === 'key_person_dependency')).toHaveLength(1);
    });

    it('does not fire on a 75/25 split', async () => {
      useRows([
        { stakeholderId: 'A', companyId: 'C1', name: 'A', email: 'a@x', role: 'founder', status: 'active', totalGrantedShares: 750000, createdAt: '2024-01-01' },
        { stakeholderId: 'B', companyId: 'C1', name: 'B', email: 'b@x', role: 'founder', status: 'active', totalGrantedShares: 250000, createdAt: '2024-01-01' },
      ]);
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.risks.find((x) => x.type === 'key_person_dependency')).toBeUndefined();
    });
  });

  /**
   * THE SILENT HALF. No zero to notice — a confident "top stakeholders" list
   * that was really storage order.
   */
  describe('topStakeholders is ranked, not storage order', () => {
    it('ranks by holdings even when storage returns them unsorted', async () => {
      useRows(CAP_TABLE); // stored B, C, A
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.topStakeholders.map((s) => s.name))
        .toEqual(['Founder A', 'Founder B', 'Employee C']);
    });

    it('ranks correctly for a reversed storage order too', async () => {
      useRows([...CAP_TABLE].reverse());
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.topStakeholders.map((s) => s.name))
        .toEqual(['Founder A', 'Founder B', 'Employee C']);
    });
  });

  describe('roleDistribution aggregates real share counts', () => {
    it('sums holdings per role rather than reporting zeros', async () => {
      useRows(CAP_TABLE);
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.roleDistribution.founder).toBe(5000000);
      expect(r.roleDistribution.employee).toBe(50000);
    });
  });

  describe('getStakeholderCohorts aggregates real share counts', () => {
    it('reports per-year totalEquity rather than 0', async () => {
      useRows(CAP_TABLE);
      const r = await analytics.getStakeholderCohorts('C1');
      expect(r.cohorts['2024'].totalEquity).toBe(5000000);
      expect(r.cohorts['2025'].totalEquity).toBe(50000);
    });
  });

  /**
   * #1220: ZeroDB returns stored numerics as STRINGS for real rows, and `+` on
   * two of them CONCATENATES. Without coercion the sums here would be
   * '04000000' style digit-soup and every ratio would be wrong.
   */
  describe('ZeroDB string numerics', () => {
    it('sums string share counts arithmetically, not by concatenation', async () => {
      useRows(CAP_TABLE.map((s) => ({
        ...s, totalGrantedShares: String(s.totalGrantedShares),
      })));
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.roleDistribution.founder).toBe(5000000);
      expect(r.concentrationIndex).toBeCloseTo(EXPECTED_HHI, 6);
      expect(r.concentrationLevel).toBe('high');
    });

    it('ranks string share counts numerically, not lexicographically', async () => {
      // '900000' > '1000000' is TRUE lexicographically — the #1220 bias.
      useRows([
        { stakeholderId: 'A', companyId: 'C1', name: 'Nine', email: 'a@x', role: 'founder', status: 'active', totalGrantedShares: '900000', createdAt: '2024-01-01' },
        { stakeholderId: 'B', companyId: 'C1', name: 'Ten', email: 'b@x', role: 'founder', status: 'active', totalGrantedShares: '1000000', createdAt: '2024-01-01' },
      ]);
      const r = await analytics.getStakeholderInsights('C1');
      expect(r.topStakeholders[0].name).toBe('Ten');
    });
  });

  /**
   * The dead disjunct in getCapTableSummary's ownership filter (:62). It was
   * permanently false, so it contributed nothing — benign only because the
   * other two disjuncts carried the test. Removing it means a reader cannot
   * mistake it for working coverage.
   */
  describe('the cap-table ownership filter', () => {
    it('still includes a holder with granted shares', async () => {
      jest.spyOn(Stakeholder, 'find').mockResolvedValue(CAP_TABLE);
      const ShareClass = require('../../models/ShareClass');
      jest.spyOn(ShareClass, 'find').mockResolvedValue([]);
      const r = await analytics.getCapTableSummary('C1');
      expect(r.stakeholders).toHaveLength(3);
    });

    it('still excludes a stakeholder with no equity position at all', async () => {
      jest.spyOn(Stakeholder, 'find').mockResolvedValue([
        { stakeholderId: 'Z', companyId: 'C1', name: 'No Equity', email: 'z@x',
          role: 'employee', status: 'active', totalGrantedShares: 0,
          equityGrantIds: [], createdAt: '2024-01-01' },
      ]);
      const ShareClass = require('../../models/ShareClass');
      jest.spyOn(ShareClass, 'find').mockResolvedValue([]);
      const r = await analytics.getCapTableSummary('C1');
      expect(r.stakeholders).toHaveLength(0);
    });
  });
});
