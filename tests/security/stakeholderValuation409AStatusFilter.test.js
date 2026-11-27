'use strict';

/**
 * Issue #2077 — the stakeholder valuation report priced equity off a CANCELLED
 * 409A whenever that row happened to carry the newest `effectiveDate`.
 *
 * `services/stakeholderReportService.js:1028` read:
 *
 *     const fetched = await Valuation409A.find({ companyId });
 *
 * with no `status` term. #2062/PR #2064 fixed the ORDERING (an arbitrary,
 * non-chronological row was being picked) and deliberately left the status
 * question open as a product decision.
 *
 * WHY IT IS NOT ACTUALLY A PRODUCT DECISION, which is what unblocked it. The
 * model's own transition map (`models/Valuation409A.js:196-204`) settles it:
 *
 *     requested:      ['in_progress', 'cancelled']
 *     in_progress:    ['draft_received', 'cancelled']
 *     draft_received: ['under_review', 'cancelled']
 *     under_review:   ['approved', 'draft_received', 'cancelled']
 *     approved:       ['expired']
 *     expired:        []
 *     cancelled:      []
 *
 * `cancelled` is reachable from every PRE-approval state and from `under_review`
 * — but NOT from `approved`. So a cancelled valuation **never became an approved
 * price**; it was abandoned before it was one. Pricing off it is not a policy
 * choice, it is using a number that was never valid.
 *
 * `expired` is the opposite case and is treated differently here: it is
 * reachable ONLY from `approved`, so an expired valuation WAS a real price that
 * has since lapsed. Excluding it as well is a judgement call, so this fix does
 * NOT exclude it — see the test that pins that, and the issue comment.
 *
 * THE CITED BLOCKER DOES NOT EXIST. PR #2064 deferred on
 * `tests/security/stakeholderReportFieldNames.test.js:349-364`, reading it as
 * "a draft row IS used when it is the only one". Read in full, that test's
 * fixture carries **no `fairMarketValue` at all** and it asserts
 * `currentEquityValue === null`. It is about FMV ABSENCE (#1394's rule), not
 * about status eligibility — so it does not constrain this at all. Verified by
 * reading the fixture, not by taking the PR's summary.
 *
 * MEASURED, from #2062's own filing: a cancelled 409A at $0.75 with a newer
 * effectiveDate beat an approved one at $187.50, giving a `currentEquityValue`
 * understated 250x.
 *
 * PRECEDENT: `models/Valuation409A.js` already constrains `status: 'approved'`
 * at three sites — `:748` (findCurrentValuation), `:770`, `:785`. The model
 * layer had answered this question one way while this service answered it
 * another.
 */

const service = require('../../services/stakeholderReportService');
const Valuation409A = require('../../models/Valuation409A');
const EquityGrant = require('../../models/EquityGrant');
const Stakeholder = require('../../models/Stakeholder');

jest.mock('../../models/Valuation409A');
jest.mock('../../models/EquityGrant');
jest.mock('../../models/Stakeholder');
// `create` must ECHO the record back: the service returns what it persisted,
// so `r.data` is the rendered report. A mock resolving `{}` leaves `r.data`
// undefined and every assertion below fails for the wrong reason.
jest.mock('../../models/StakeholderReport', () => ({
  create: jest.fn(async (r) => r),
  getStakeholderReports: jest.fn().mockResolvedValue([])
}));
// `generateValuationsReport` calls `ensureTables` (:1002 -> :166), which issues
// a real `createTable` against ZeroDB and 401s without a credential. Stubbed so
// this suite exercises the valuation SELECTION rather than the table plumbing.
jest.mock('../../services/zerodbService', () => ({
  createTable: jest.fn().mockResolvedValue({}),
  queryTable: jest.fn().mockResolvedValue({ data: [] }),
  insertRow: jest.fn().mockResolvedValue({}),
  initialized: true
}));
jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn().mockResolvedValue(null),
  create: jest.fn().mockResolvedValue({})
}));

const CO = 'COMP-1';
const STK = 'STK-1';

/** 75,000 real shares, so the price is the only variable. */
const GRANTS = [{ employeeId: STK, companyId: CO, numberOfShares: '75000' }];

const valuation = (overrides) => ({
  companyId: CO,
  ...overrides
});

describe('#2077 the stakeholder valuation report ignores cancelled 409As', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Stakeholder.findOne = jest.fn().mockResolvedValue({
      stakeholderId: STK, companyId: CO, name: 'Test Holder'
    });
    EquityGrant.find = jest.fn().mockResolvedValue(GRANTS);
  });

  it('prices off the approved 409A even when a cancelled one is newer', async () => {
    // #2062's exact scenario. The cancelled row is newer AND cheaper, so
    // picking it understates the holding 250x.
    Valuation409A.find = jest.fn().mockResolvedValue([
      valuation({ valuationId: 'V-OK', effectiveDate: '2026-01-01', status: 'approved', fairMarketValue: '2.50' }),
      valuation({ valuationId: 'V-CANCELLED', effectiveDate: '2026-06-01', status: 'cancelled', fairMarketValue: '0.01' })
    ]);

    const r = await service.generateValuationsReport(STK, CO);

    // 75,000 * $2.50
    expect(r.data.summary.latestPricePerShare).toBeCloseTo(2.5, 6);
    expect(r.data.currentEquityValue).toBeCloseTo(187500, 2);
  });

  it('reports null rather than falling back to a cancelled 409A', async () => {
    // When the ONLY valuation is cancelled there is no price. null says
    // "unknown"; using $0.01 would be a figure someone may act on, and
    // silently reporting the cancelled price is what this issue is about.
    // #1394 settled the same question for a released 409A with no FMV.
    Valuation409A.find = jest.fn().mockResolvedValue([
      valuation({ valuationId: 'V-CANCELLED', effectiveDate: '2026-06-01', status: 'cancelled', fairMarketValue: '0.01' })
    ]);

    const r = await service.generateValuationsReport(STK, CO);

    expect(r.data.summary.latestPricePerShare).toBeNull();
    expect(r.data.currentEquityValue).toBeNull();
    // The share count is still known and must still be reported — #1873's rule.
    expect(r.data.summary.totalShares).toBe(75000);
  });

  it('ignores a cancelled 409A at every pre-approval origin state', async () => {
    // `cancelled` is reachable from requested, in_progress, draft_received and
    // under_review. The stored row carries only `status: 'cancelled'`, so all
    // four look identical here — but the test states the coverage so the
    // reasoning is on the record rather than implied by one fixture.
    Valuation409A.find = jest.fn().mockResolvedValue([
      valuation({ valuationId: 'V-OK', effectiveDate: '2025-01-01', status: 'approved', fairMarketValue: '10.00' }),
      valuation({ valuationId: 'V-C1', effectiveDate: '2026-01-01', status: 'cancelled', fairMarketValue: '1.00' }),
      valuation({ valuationId: 'V-C2', effectiveDate: '2026-02-01', status: 'cancelled', fairMarketValue: '2.00' })
    ]);

    const r = await service.generateValuationsReport(STK, CO);

    expect(r.data.summary.latestPricePerShare).toBeCloseTo(10, 6);
    expect(r.data.currentEquityValue).toBeCloseTo(750000, 2);
  });

  describe('expired valuations are deliberately NOT excluded', () => {
    it('still prices off an expired 409A when it is the newest', async () => {
      // The asymmetry, pinned as a decision rather than left implicit.
      //
      // `expired` is reachable ONLY from `approved` (transition map :201), so an
      // expired valuation WAS a real, board-approved price that has since
      // lapsed. A cancelled one never was. Excluding expired valuations too
      // would mean a company whose 409A lapsed last month reports null equity
      // value for every stakeholder — a bigger behaviour change than this
      // issue asks for, and a genuine product call about whether a stale price
      // is better than no price.
      //
      // This fix excludes only what was never valid. If the owner later decides
      // expired should also be excluded, this test is the one to change, and it
      // says so.
      Valuation409A.find = jest.fn().mockResolvedValue([
        valuation({ valuationId: 'V-OLD', effectiveDate: '2024-01-01', status: 'approved', fairMarketValue: '1.00' }),
        valuation({ valuationId: 'V-EXPIRED', effectiveDate: '2026-01-01', status: 'expired', fairMarketValue: '5.00' })
      ]);

      const r = await service.generateValuationsReport(STK, CO);

      expect(r.data.summary.latestPricePerShare).toBeCloseTo(5, 6);
      expect(r.data.currentEquityValue).toBeCloseTo(375000, 2);
    });
  });

  describe('in-flight valuations keep their existing treatment', () => {
    for (const status of ['draft_received', 'under_review', 'in_progress', 'requested']) {
      it(`still uses a ${status} valuation that carries an FMV`, async () => {
        // These are pre-approval states that have NOT been abandoned, and the
        // pre-existing behaviour is to use them. Changing that is outside this
        // issue — it would mean a company mid-409A reports null. Pinned so the
        // status filter cannot quietly widen into them.
        Valuation409A.find = jest.fn().mockResolvedValue([
          valuation({ valuationId: 'V-INFLIGHT', effectiveDate: '2026-06-01', status, fairMarketValue: '3.00' })
        ]);

        const r = await service.generateValuationsReport(STK, CO);

        expect(r.data.summary.latestPricePerShare).toBeCloseTo(3, 6);
      });
    }
  });

  it('keeps #1394 behaviour: a usable-status row with no FMV reports null', async () => {
    // The test PR #2064 cited as a blocker, restated here so the two concerns
    // stay visibly separate. This row is `draft_received` — a usable status —
    // and carries no `fairMarketValue`, so the answer is null because the PRICE
    // is absent, not because the status is ineligible.
    Valuation409A.find = jest.fn().mockResolvedValue([
      valuation({ valuationId: 'V-NOFMV', effectiveDate: '2026-03-01', status: 'draft_received' })
    ]);

    const r = await service.generateValuationsReport(STK, CO);

    expect(r.data.summary.latestPricePerShare).toBeNull();
    expect(r.data.currentEquityValue).toBeNull();
    expect(r.data.summary.totalShares).toBe(75000);
  });

  it('omits cancelled valuations from the listing and the count', async () => {
    // A visible side effect of filtering before the sort, pinned deliberately
    // rather than left to be discovered: `valuations` and
    // `summary.valuationCount` now describe the USABLE set.
    //
    // That is the right call for this report — it is priced off these rows, and
    // listing a cancelled valuation beside a price derived from a different one
    // invites exactly the misreading this issue is about. A caller that wants
    // the full history including abandoned attempts should read the 409A
    // endpoints, which is where that audit view belongs.
    Valuation409A.find = jest.fn().mockResolvedValue([
      valuation({ valuationId: 'V-OK', effectiveDate: '2026-01-01', status: 'approved', fairMarketValue: '2.50' }),
      valuation({ valuationId: 'V-CANCELLED', effectiveDate: '2026-06-01', status: 'cancelled', fairMarketValue: '0.01' })
    ]);

    const r = await service.generateValuationsReport(STK, CO);

    expect(r.data.summary.valuationCount).toBe(1);
    expect(r.data.valuations).toHaveLength(1);
    expect(r.data.valuations[0].status).toBe('approved');
    expect(r.data.valuations.map((v) => v.status)).not.toContain('cancelled');
  });

  it('keeps #2062 ordering: the newest usable valuation still wins', async () => {
    // The status filter must not disturb the chronological ordering #2064 fixed.
    Valuation409A.find = jest.fn().mockResolvedValue([
      valuation({ valuationId: 'V-A', effectiveDate: '2025-01-01', status: 'approved', fairMarketValue: '1.00' }),
      valuation({ valuationId: 'V-C', effectiveDate: '2026-06-01', status: 'approved', fairMarketValue: '3.00' }),
      valuation({ valuationId: 'V-B', effectiveDate: '2025-06-01', status: 'approved', fairMarketValue: '2.00' })
    ]);

    const r = await service.generateValuationsReport(STK, CO);

    expect(r.data.summary.latestPricePerShare).toBeCloseTo(3, 6);
  });

  it('keeps #2075 behaviour: an unparseable date never wins', async () => {
    // Pinned because the filter runs alongside the sort, and a row excluded for
    // one reason must not change how another is ordered.
    Valuation409A.find = jest.fn().mockResolvedValue([
      valuation({ valuationId: 'V-OK', effectiveDate: '2026-01-01', status: 'approved', fairMarketValue: '4.00' }),
      valuation({ valuationId: 'V-BAD', effectiveDate: 'not a date', status: 'approved', fairMarketValue: '99.00' })
    ]);

    const r = await service.generateValuationsReport(STK, CO);

    expect(r.data.summary.latestPricePerShare).toBeCloseTo(4, 6);
  });
});
