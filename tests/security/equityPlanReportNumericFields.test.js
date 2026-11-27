'use strict';

/**
 * Issue #1811, the FILE half: `services/equityPlanReportService.js` had fifteen
 * uncoerced accumulations over fields ZeroDB returns as strings. It is the top
 * hit of that issue's sweep and had never been touched by any numeric-family
 * fix (its git history is only #1268's CSV-injection work plus the original
 * feature commit).
 *
 * `|| 0` is on every one of those sites and is the reason they read as safe.
 * The idiom guards ABSENCE, not TYPE: `'1000000' || 0` is the string. That is
 * the single most important thing to pin here, because the natural "cleanup"
 * of a `numericField(x)` call is to write it back as `x || 0`.
 *
 * MEASURED against the real service before changing anything.
 * `generateOptionPoolSummary`, two grants of 1,000,000 and 4,000,000 shares,
 * two share classes of 2,000,000/3,000,000 diluted and 10,000,000/5,000,000
 * authorised:
 *
 *   totalPoolShares        "020000003000000"   should be  5000000
 *   totalAuthorizedShares  "0100000005000000"  should be 15000000
 *   grantedShares          "010000004000000"   should be  5000000
 *   exercisedShares        "000"               should be        0
 *   availableShares         9999999000000      should be        0
 *   utilizationRate        "50.00"             should be  "100.00"
 *
 * WHY THE LAST TWO ARE THE POINT. `availableShares` is
 * `totalPoolShares - totalGrantedShares`, and `utilizationRate` is a division
 * — both operators COERCE, so each launders the concatenated garbage into a
 * clean, finite, plausible-looking figure. The pool in that fixture is exactly
 * fully consumed, and the report said **50% utilised with 9.9 trillion shares
 * available**. A board reading it concludes it has room to grant when it has
 * none.
 *
 * So these tests assert EXACT VALUES. A `typeof === 'number'` check passes on
 * 9999999000000, and `not.toBeNaN()` passes on every single wrong figure here.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter');

const databaseAdapter = require('../../services/databaseAdapter');
const service = require('../../services/equityPlanReportService');

const COMPANY = 'COMP-1811';

/**
 * Grants and share classes with STRING numerics, which is what ZeroDB hands
 * back for a real row (#1220 measured this on live data). Everything else is
 * well-formed, so a failure is attributable to the numeric type rather than to
 * a malformed fixture.
 *
 * The fixture is chosen so the pool is EXACTLY consumed: granted 5,000,000
 * against a diluted pool of 5,000,000. That makes availableShares 0 and
 * utilizationRate 100.00 — two values that are unmistakable when wrong, rather
 * than two values that could be confused with a rounding difference.
 *
 * Issue #1920: both grants used to carry `shareClassId: 'sc1'`, which no real
 * grant row has — see the note on the share-class test near the bottom of this
 * file. Removed so the fixture matches what the three real grant write paths
 * actually produce.
 */
const GRANTS = [
  {
    grantId: 'G-1', grantType: 'ISO', status: 'active',
    employeeId: 'e1', numberOfShares: '1000000', exercisedShares: '0',
    strikePrice: '0.50', grantDate: '2024-01-01',
  },
  {
    grantId: 'G-2', grantType: 'ISO', status: 'active',
    employeeId: 'e2', numberOfShares: '4000000', exercisedShares: '0',
    strikePrice: '0.50', grantDate: '2024-01-01',
  },
];

const SHARE_CLASSES = [
  { shareClassId: 'sc1', name: 'Common', dilutedShares: '2000000', authorizedShares: '10000000', ownershipPercentage: '40' },
  { shareClassId: 'sc2', name: 'Preferred', dilutedShares: '3000000', authorizedShares: '5000000', ownershipPercentage: '60' },
];

const mockFind = (grants = GRANTS, shareClasses = SHARE_CLASSES) => {
  databaseAdapter.find = jest.fn((model) =>
    Promise.resolve(model === 'ShareClass' ? shareClasses : grants));
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#1811 generateOptionPoolSummary sums share counts instead of concatenating', () => {
  it('reports the real granted total', async () => {
    mockFind();

    const r = await service.generateOptionPoolSummary(COMPANY);

    expect(r.grantedShares).toBe(5000000);
  });

  it('reports the real pool and authorised totals', async () => {
    mockFind();

    const r = await service.generateOptionPoolSummary(COMPANY);

    expect(r.totalPoolShares).toBe(5000000);
    expect(r.totalAuthorizedShares).toBe(15000000);
  });

  it('availableShares is not the laundered concatenation', async () => {
    mockFind();

    const r = await service.generateOptionPoolSummary(COMPANY);

    // `-` coerces, so pre-fix this was a clean 9999999000000 rather than a
    // visibly broken string. The pool is exactly consumed in this fixture.
    expect(r.availableShares).toBe(0);
    expect(r.availableShares).not.toBe(9999999000000);
  });

  it('utilizationRate is not a plausible number derived from garbage', async () => {
    mockFind();

    const r = await service.generateOptionPoolSummary(COMPANY);

    // The worst single value in the pre-fix report: a fully consumed pool
    // reported as 50% utilised, because division coerced the concatenation.
    expect(r.utilizationRate).toBe('100.00');
    expect(r.utilizationRate).not.toBe('50.00');
  });

  it('exercisedShares sums rather than concatenating zeroes', async () => {
    mockFind();

    const r = await service.generateOptionPoolSummary(COMPANY);

    // Pre-fix this was the string "000" — three zeroes, one per grant plus the
    // initialiser, which is the clearest possible signature of the bug.
    expect(r.exercisedShares).toBe(0);
    expect(r.exercisedShares).not.toBe('000');
  });

  it('unvestedShares is derived from the corrected totals', async () => {
    mockFind([
      { ...GRANTS[0], exercisedShares: '250000' },
      { ...GRANTS[1], exercisedShares: '500000' },
    ]);

    const r = await service.generateOptionPoolSummary(COMPANY);

    expect(r.exercisedShares).toBe(750000);
    expect(r.unvestedShares).toBe(4250000);
  });

  it('the by-type breakdown sums rather than concatenating', async () => {
    mockFind();

    const r = await service.generateOptionPoolSummary(COMPANY);

    expect(r.byGrantType.ISO.totalShares).toBe(5000000);
    expect(r.byGrantType.ISO.exercisedShares).toBe(0);
    expect(r.byGrantType.ISO.grantCount).toBe(2);
  });

  /**
   * Issue #1920: this used to assert that `byShareClass.sc1` summed rather than
   * concatenated. The breakdown is gone, and HOW that test passed is the part
   * worth keeping.
   *
   * It passed because this file's own fixture put `shareClassId: 'sc1'` on both
   * grants. No real grant row carries that field — `EquityGrant`'s schema does
   * not declare it and none of the three grant write paths sets it — so the
   * fixture was the only reason the grouping ever produced a bucket to coerce.
   * #1811 was a sweep for numeric TYPES, not field NAMES, so it correctly
   * coerced the values of a read whose key never resolves on real data, and the
   * fixture made that invisible.
   *
   * The general caution, which is why this is a comment and not a silent
   * deletion: a fixture supplying a field production never writes turns an
   * unreachable code path into a covered one. The coverage is real; the path is
   * not. `byGrantType` above exercises the identical coercion on `grantType`, a
   * field that IS written, so dropping this loses no numeric assurance.
   */
  it('reports no share-class breakdown, because no grant carries a share class', async () => {
    mockFind();

    const r = await service.generateOptionPoolSummary(COMPANY);

    expect(Object.prototype.hasOwnProperty.call(r, 'byShareClass')).toBe(false);
  });

  it('the echoed share-class rows are numbers, not strings', async () => {
    // Fixing the totals while echoing raw strings in the payload moves the bug
    // one layer out, to whatever does arithmetic on the response — which is
    // harder to find, not fixed.
    mockFind();

    const r = await service.generateOptionPoolSummary(COMPANY);

    const common = r.shareClasses.find((sc) => sc.name === 'Common');
    expect(common.dilutedShares).toBe(2000000);
    expect(common.authorizedShares).toBe(10000000);
    expect(common.ownershipPercentage).toBe(40);
  });

  it('all-numeric input is unaffected', async () => {
    // Behaviour-preservation control: passes pre-fix and post-fix, so the
    // assertions above are not merely detecting that the code changed.
    mockFind(
      [{ ...GRANTS[0], numberOfShares: 1000000, exercisedShares: 0 },
        { ...GRANTS[1], numberOfShares: 4000000, exercisedShares: 0 }],
      [{ ...SHARE_CLASSES[0], dilutedShares: 2000000, authorizedShares: 10000000 },
        { ...SHARE_CLASSES[1], dilutedShares: 3000000, authorizedShares: 5000000 }]
    );

    const r = await service.generateOptionPoolSummary(COMPANY);

    expect(r.grantedShares).toBe(5000000);
    expect(r.totalPoolShares).toBe(5000000);
    expect(r.utilizationRate).toBe('100.00');
  });

  it('an absent share count contributes 0 rather than NaN', async () => {
    // Containment: one unreadable row must not make every good grant's
    // contribution unreadable too.
    mockFind([GRANTS[0], { ...GRANTS[1], numberOfShares: undefined }]);

    const r = await service.generateOptionPoolSummary(COMPANY);

    expect(Number.isNaN(r.grantedShares)).toBe(false);
    expect(r.grantedShares).toBe(1000000);
  });

  it('a non-numeric share count contributes 0 rather than NaN', async () => {
    mockFind([GRANTS[0], { ...GRANTS[1], numberOfShares: 'corrupt' }]);

    const r = await service.generateOptionPoolSummary(COMPANY);

    expect(Number.isNaN(r.grantedShares)).toBe(false);
    expect(r.grantedShares).toBe(1000000);
  });

  it('`|| 0` would not satisfy these tests — the idiom guards absence, not type', () => {
    // Pinned as an executable note, because the natural "simplification" of a
    // numericField call is to write it back as `x || 0`, and that reintroduces
    // the bug while looking like a tidy-up.
    expect('1000000' || 0).toBe('1000000');
    expect(0 + ('1000000' || 0)).toBe('01000000');
    expect(undefined || 0).toBe(0);
  });
});

describe('#1811 generateGrantStatusReport', () => {
  it('summary totals sum rather than concatenating', async () => {
    mockFind();

    const r = await service.generateGrantStatusReport(COMPANY);

    expect(r.summary.totalShares).toBe(5000000);
    expect(r.summary.totalExercised).toBe(0);
  });

  it('the per-grant rows carry numbers, not strings', async () => {
    mockFind();

    const r = await service.generateGrantStatusReport(COMPANY);

    const g1 = r.grants.find((g) => g.grantId === 'G-1');
    expect(g1.numberOfShares).toBe(1000000);
    expect(g1.exercisedShares).toBe(0);
  });

  it('still reports the grant count and groupings', async () => {
    mockFind();

    const r = await service.generateGrantStatusReport(COMPANY);

    expect(r.summary.totalGrants).toBe(2);
    expect(r.summary.byGrantType.ISO).toBe(2);
    expect(r.summary.byStatus.active).toBe(2);
  });
});

describe('#1811 generateDilutionAnalysis', () => {
  it('issuedShares sums the diluted share counts', async () => {
    mockFind();

    const r = await service.generateDilutionAnalysis(COMPANY);

    expect(r.issuedShares).toBe(5000000);
  });

  it('the ownership table carries numeric share counts', async () => {
    mockFind();

    const r = await service.generateDilutionAnalysis(COMPANY);

    const common = r.ownershipTable.find((o) => o.name === 'Common');
    expect(common.shares).toBe(2000000);
  });

  it('fullyDilutedShares is a number, not a concatenation', async () => {
    mockFind();

    const r = await service.generateDilutionAnalysis(COMPANY);

    expect(typeof r.fullyDilutedShares).toBe('number');
    expect(Number.isNaN(r.fullyDilutedShares)).toBe(false);
    // issued 5,000,000 + outstanding options (5,000,000 granted, none
    // exercised) = 10,000,000.
    expect(r.fullyDilutedShares).toBe(10000000);
  });

  it('the exercised-options figure sums rather than concatenating', async () => {
    // Reached as `dilutionBreakdown.options.exercised`, not a top-level field.
    // My first version of this test asserted `r.exercisedOptions` and failed
    // with `undefined` — a reminder that asserting a field name from reading
    // the accumulator rather than the return statement tests nothing.
    mockFind([
      { ...GRANTS[0], exercisedShares: '250000' },
      { ...GRANTS[1], exercisedShares: '500000' },
    ]);

    const r = await service.generateDilutionAnalysis(COMPANY);

    expect(r.dilutionBreakdown.options.exercised).toBe(750000);
  });
});

describe('#1811 generateVestingScheduleReport', () => {
  /**
   * This report reads the VestingSchedule model, NOT EquityGrant — which my
   * first version of this test got wrong, mocking only grants and so exercising
   * an empty schedule list. A suite that passes against zero rows proves
   * nothing, which is the #1494 "green tests guarding unloadable code" shape,
   * so the fixture is named explicitly rather than falling out of a default.
   */
  const SCHEDULES = [
    {
      scheduleId: 'VS-1', stakeholderId: 'sh1', status: 'active',
      totalShares: '1000000', vestedShares: '250000', unvestedShares: '750000',
      vestingStartDate: '2024-01-01', vestingEndDate: '2028-01-01',
      vestingFrequency: 'monthly',
    },
    {
      scheduleId: 'VS-2', stakeholderId: 'sh2', status: 'active',
      totalShares: '4000000', vestedShares: '1000000', unvestedShares: '3000000',
      vestingStartDate: '2024-01-01', vestingEndDate: '2028-01-01',
      vestingFrequency: 'monthly',
    },
  ];

  const mockSchedules = (schedules = SCHEDULES) => {
    databaseAdapter.find = jest.fn((model) =>
      Promise.resolve(model === 'VestingSchedule' ? schedules : []));
  };

  it('scans a non-empty schedule list', async () => {
    // Anti-vacuity for the two tests below.
    mockSchedules();

    const r = await service.generateVestingScheduleReport(COMPANY);

    expect(r.summary.totalSchedules).toBe(2);
  });

  it('vested, unvested and total sum rather than concatenating', async () => {
    mockSchedules();

    const r = await service.generateVestingScheduleReport(COMPANY);

    expect(r.summary.totalShares).toBe(5000000);
    expect(r.summary.totalVested).toBe(1250000);
    expect(r.summary.totalUnvested).toBe(3750000);
    expect(r.summary.totalVested + r.summary.totalUnvested).toBe(5000000);
  });

  it('vestingPercentage is not a plausible figure derived from garbage', async () => {
    // Division coerces, so this was a clean-looking percentage computed from
    // two concatenated strings — the same laundering as utilizationRate.
    mockSchedules();

    const r = await service.generateVestingScheduleReport(COMPANY);

    expect(r.summary.vestingPercentage).toBe('25.00');
  });

  it('the echoed schedule rows carry numbers, not strings', async () => {
    mockSchedules();

    const r = await service.generateVestingScheduleReport(COMPANY);

    const vs1 = r.schedules.find((s) => s.scheduleId === 'VS-1');
    expect(vs1.totalShares).toBe(1000000);
    expect(vs1.vestedShares).toBe(250000);
    expect(vs1.unvestedShares).toBe(750000);
  });

  it('all-numeric schedules are unaffected', async () => {
    mockSchedules([
      { ...SCHEDULES[0], totalShares: 1000000, vestedShares: 250000, unvestedShares: 750000 },
      { ...SCHEDULES[1], totalShares: 4000000, vestedShares: 1000000, unvestedShares: 3000000 },
    ]);

    const r = await service.generateVestingScheduleReport(COMPANY);

    expect(r.summary.totalShares).toBe(5000000);
    expect(r.summary.vestingPercentage).toBe('25.00');
  });
});

/**
 * THE SIXTEENTH SITE — `_calculateUpcomingVestingEvents`, missed by #1811's
 * sweep of this same file.
 *
 * #1811 fixed fifteen accumulations here; this was not one of them. It is the
 * only numeric site in the file that is a `Date` mutation rather than an
 * accumulation, so a sweep grepping for `+=` and `reduce` does not see it:
 *
 *     currentDate.setMonth(currentDate.getMonth() + cliffMonths);
 *
 * `getMonth()` returns a NUMBER and `cliffMonths` is a raw row field, so
 * `number + string` CONCATENATES rather than adds. For a January start
 * `getMonth()` is 0, so `0 + '12'` is `'012'` → month 12. For any other start
 * month it detonates: a November start gives `10 + '12'` = `'1012'` → month
 * 1012 → the year 2100.
 *
 * The loop is bounded by `currentDate <= endDate`, so a cliff date in the next
 * century fails on the first iteration and `upcomingVestingEvents` returns
 * EMPTY.
 *
 * MEASURED against the real service before changing anything. One schedule,
 * `{vestingStartDate: '2024-01-01', cliffPeriodMonths, vestingPeriodMonths,
 * totalShares: '1000000'}`, 12-month forecast window:
 *
 *   numeric row (what a fixture supplies)  12 events, first 2026-12-04
 *   string row  (what ZeroDB returns)       0 events
 *
 * WHY THIS IS WORSE THAN AN ERROR. Every other figure in the same response is
 * `numericField`-coerced by #1811 and therefore correct. So the report states,
 * with authority: "1 active schedule, 1,000,000 shares, 750,000 unvested — and
 * nothing vesting in the next 12 months." No error, no NaN, and no internal
 * contradiction to notice. A founder planning dilution, or an employee
 * checking their next tranche, reads a confident zero.
 *
 * WHY THE SUITE ABOVE IS GREEN. Its `SCHEDULES` fixture declares neither
 * `cliffPeriodMonths` nor `vestingPeriodMonths`, so `|| 0` and `|| 48` supply
 * NUMERIC defaults and the concatenation never happens. A fixture omitting
 * exactly the two fields that carry the bug is the fixture-shaped blind spot
 * this file's own header warns about — so these tests set them explicitly, as
 * strings, which is what a real row carries (#1220).
 *
 * Live and customer-facing: `routes/v1/equityPlanReportRoutes.js:24`
 * POST /generate/vesting-schedule, open to super_admin/admin/founder/manager.
 */
describe('generateVestingScheduleReport upcoming vesting events', () => {
  /**
   * Standard grant: monthly, 48-month term, 12-month cliff. Vesting starts
   * 2024-01-01 so the cliff (2025-01-01) is already past, which puts a
   * forecast window starting today in the middle of the vesting term — where
   * twelve monthly events must exist.
   */
  const WITH_CLIFF = [
    {
      scheduleId: 'VS-1', stakeholderId: 'sh1', status: 'active',
      totalShares: '1000000', vestedShares: '250000', unvestedShares: '750000',
      vestingStartDate: '2024-01-01', vestingEndDate: '2032-01-01',
      vestingFrequency: 'monthly',
      cliffPeriodMonths: '12', vestingPeriodMonths: '48',
    },
  ];

  /** A November start, where the concatenation is unmistakable. */
  const NOV_START = [
    { ...WITH_CLIFF[0], scheduleId: 'VS-NOV', vestingStartDate: '2024-11-01' },
  ];

  const mockSchedules = (schedules) => {
    databaseAdapter.find = jest.fn((model) =>
      Promise.resolve(model === 'VestingSchedule' ? schedules : []));
  };

  it('POSITIVE CONTROL: numeric cliff/period fields do produce events', async () => {
    // Without this, "0 events" below could mean the bug OR a fixture that
    // cannot produce events at all (wrong model name, inactive status, a
    // window outside the vesting term). This pins that the ONLY difference
    // between producing twelve events and producing none is the TYPE of the
    // two fields.
    mockSchedules([
      { ...WITH_CLIFF[0], cliffPeriodMonths: 12, vestingPeriodMonths: 48 },
    ]);

    const r = await service.generateVestingScheduleReport(COMPANY);

    expect(r.upcomingVestingEvents.length).toBe(12);
  });

  it('a string cliffPeriodMonths still produces the forecast', async () => {
    // The defect: identical fixture, two fields as strings, zero events.
    mockSchedules(WITH_CLIFF);

    const r = await service.generateVestingScheduleReport(COMPANY);

    expect(r.upcomingVestingEvents.length).toBe(12);
  });

  it('a non-January vesting start does not throw the cliff into the next century', async () => {
    // Asserted separately from the January case because January is the one
    // month where the concatenation yields a merely wrong date ('012' → month
    // 12) rather than an absurd one, so a test written only against January
    // understates the bug.
    mockSchedules(NOV_START);

    const r = await service.generateVestingScheduleReport(COMPANY);

    expect(r.upcomingVestingEvents.length).toBe(12);
    for (const ev of r.upcomingVestingEvents) {
      expect(new Date(ev.vestingDate).getFullYear()).toBeLessThan(2100);
    }
  });

  it('the events carry a real share count, not a concatenated one', async () => {
    // 1,000,000 over (48 - 12) / 1 = 36 monthly events = 27,777 each. `-` and
    // `/` coerce, so this figure was already right before the fix — pinned so
    // that a fix which repairs the date but not the arithmetic, or vice versa,
    // cannot pass.
    mockSchedules(WITH_CLIFF);

    const r = await service.generateVestingScheduleReport(COMPANY);

    expect(r.upcomingVestingEvents.length).toBeGreaterThan(0);
    for (const ev of r.upcomingVestingEvents) {
      expect(typeof ev.sharesVesting).toBe('number');
      expect(ev.sharesVesting).toBe(27777);
    }
  });

  it('the forecast agrees with the summary it is printed beside', async () => {
    // The whole point. The summary was always right, which is what made the
    // empty forecast credible. These two halves of one response must not be
    // able to disagree again.
    mockSchedules(WITH_CLIFF);

    const r = await service.generateVestingScheduleReport(COMPANY);

    expect(r.summary.totalSchedules).toBe(1);
    expect(r.summary.totalUnvested).toBe(750000);
    // A schedule with 750,000 unvested shares mid-term cannot have nothing
    // vesting in the next twelve months.
    expect(r.upcomingVestingEvents.length).toBeGreaterThan(0);
  });

  it('a genuinely absent cliff is still treated as no cliff, not as a default', async () => {
    // `|| 0` guarded ABSENCE and must keep doing so. A fix written as
    // `numericField(x, 12)` would invent a twelve-month cliff nobody recorded.
    //
    // The vesting start is deliberately RECENT (3 months ago) rather than
    // WITH_CLIFF's 2024 date. My first version of this test reused the 2024
    // start and a `numericField(x, 12)` mutant SURVIVED it: with a start two
    // years back, a 0-month and a 12-month cliff are both already past, so
    // both yield twelve events and the assertion could not tell them apart —
    // it was making a claim it did not verify.
    //
    // With a start 3 months ago, no cliff means vesting is already underway
    // (events inside the window), whereas an invented 12-month cliff would
    // push the first event 9 months out and yield only 4.
    const start = new Date();
    start.setMonth(start.getMonth() - 3);

    mockSchedules([
      {
        ...WITH_CLIFF[0],
        vestingStartDate: start.toISOString().slice(0, 10),
        cliffPeriodMonths: undefined,
      },
    ]);

    const r = await service.generateVestingScheduleReport(COMPANY);

    // 12-month window, monthly, no cliff, vesting already 3 months in.
    expect(r.upcomingVestingEvents.length).toBe(12);
  });

  it('an unparseable cliff does not silently become month NaN', async () => {
    // `setMonth(NaN)` yields an Invalid Date, whose every comparison is false
    // — the same empty-forecast outcome by a different route. Degrading to
    // "no cliff" is the honest reading of an unusable value.
    mockSchedules([
      { ...WITH_CLIFF[0], cliffPeriodMonths: 'not a number' },
    ]);

    const r = await service.generateVestingScheduleReport(COMPANY);

    for (const ev of r.upcomingVestingEvents) {
      expect(Number.isNaN(new Date(ev.vestingDate).getTime())).toBe(false);
    }
  });
});
