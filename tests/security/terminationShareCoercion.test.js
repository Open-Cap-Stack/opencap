'use strict';

/**
 * Issue #1879 — terminationService's share counts, and the exercise cap they
 * become.
 *
 * WHY THIS IS A SECURITY TEST AND NOT A UNIT TEST
 *
 * These three accumulations were ALREADY in #1811's ledger backlog
 * (`terminationService.js:188/189/190`), so detection was never the gap. The
 * gap was that nobody had traced where the corrupted value goes:
 * `vestedSharesAtTermination` is persisted onto the termination record and is
 * then the AUTHORITY on how many shares a departing employee may exercise.
 *
 *   :456  if (newTotal > Number(row.vestedSharesAtTermination))
 *             return 'Insufficient shares available';
 *   :464  newTotal >= Number(row.vestedSharesAtTermination)
 *             ? { status: 'completed' } : {}
 *   :334  sharesAvailableToExercise = vestedSharesAtTermination - sharesExercised
 *
 * `Number("040000100000")` is 40,000,100,000. The guard at :456 reads as if it
 * is doing its job — it even coerces, correctly — but it is coercing a value
 * the PRODUCER concatenated, so the coercion cannot save it. That is #1772's
 * lesson one layer out: coercing at the consumer is too late.
 *
 * So the load-bearing test in this file is not "the sum is a number". It is
 * `the exercise precondition refuses an over-exercise` — the assertion that
 * makes this issue's severity claim falsifiable. A pure coercion test would
 * have passed without ever showing the inflated cap was reachable.
 *
 * THE SHAPE, AND THAT IT WAS PREDICTED
 *
 * #1800 fixed this exact shape in `equityGrantService` and its comment said:
 * "the next caller that writes `+` reintroduces #1772 a fifth time." This is
 * that caller. Two of `calculateVestedShares`'s four return paths hand back
 * `totalGrantedShares` verbatim, so the function's RETURN TYPE depends on
 * where in the vesting timeline the grant is:
 *
 *   immediate vesting    -> vestedShares   = "100000"  string
 *   before cliff         -> unvestedShares = "100000"  string
 *   partially vested     -> both numbers   (`Math.floor(... * n)` coerces)
 *   fully vested         -> both numbers
 *
 * ANTI-VACUITY. Every assertion here would also pass if the inputs were
 * numbers — which is exactly how this survived the existing suite. So the
 * fixtures use the STRING shape ZeroDB really returns (#1220; #1189 for why
 * nothing upstream rejects it), the expected values are wrong by orders of
 * magnitude under concatenation rather than off-by-rounding, and the final
 * block requires the string path and the number path to agree.
 */

const terminationService = require('../../services/terminationService');

/**
 * A grant as a real ZeroDB row carries it: share count as a string.
 *
 * `grantDate` is explicit per call rather than fixed, because it decides which
 * of the four vesting paths runs and therefore which half of this bug fires.
 * I originally hard-coded '2022-01-01' here and then asserted a pre-cliff
 * forfeiture — but with a 2026 termination that grant is 48 months into a
 * 48-month schedule, i.e. FULLY vested, so 0 forfeited was the correct answer
 * and my assertion was wrong, not the code. Verified against the real service
 * before changing anything:
 *
 *   grantDate 2022-01-01, terminationDate 2026-01-01, 48mo schedule
 *     -> { vestedShares: 100000, unvestedShares: 0, vestingPercentage: 100,
 *          monthsElapsed: 48 }
 *
 * Making the date a parameter is what stops the next reader making the same
 * mistake silently.
 */
const grant = (id, totalShares, vestingSchedule, grantDate = '2022-01-01') => ({
  grantId: id,
  grantDate,
  totalShares,
  vestingSchedule,
});

/** A grant dated so that a 2026-01-01 termination lands BEFORE its cliff. */
const PRE_CLIFF_GRANT_DATE = '2025-07-01';

const MONTHLY_4YR = { type: 'monthly', cliffMonths: 12, totalMonths: 48 };
const IMMEDIATE = { type: 'immediate' };

describe('#1879 calculateVestedShares returns numbers on every path', () => {
  const call = (totalGrantedShares, vestingSchedule, terminationDate) =>
    terminationService.calculateVestedShares({
      grantDate: '2024-01-01',
      terminationDate,
      totalGrantedShares,
      vestingSchedule,
    });

  it('immediate vesting returns a numeric vestedShares', () => {
    // Pre-fix: vestedShares === '100000' (string). This is the path that
    // corrupts the EXERCISE CAP, so it is the sharpest of the four.
    const r = call('100000', IMMEDIATE, '2024-06-01');
    expect(r.vestedShares).toBe(100000);
    expect(typeof r.vestedShares).toBe('number');
    expect(r.unvestedShares).toBe(0);
  });

  it('a pre-cliff termination returns a numeric unvestedShares', () => {
    // Pre-fix: unvestedShares === '100000' (string). Corrupts
    // unvestedSharesForfeited — reporting/compliance rather than an
    // authorization limit, so bad but not exploitable.
    const r = call('100000', MONTHLY_4YR, '2024-06-01');
    expect(r.vestedShares).toBe(0);
    expect(r.unvestedShares).toBe(100000);
    expect(typeof r.unvestedShares).toBe('number');
    expect(r.cliffNotMet).toBe(true);
  });

  it('a partially vested grant was already numeric and stays correct', () => {
    // `Math.floor((vestedMonths/totalMonths) * totalGrantedShares)` coerces, so
    // this path was never broken. Asserted so the fix cannot silently change
    // the arithmetic on the one path that worked.
    const r = call('100000', MONTHLY_4YR, '2026-01-01'); // 24 of 48 months
    expect(r.vestedShares).toBe(50000);
    expect(r.unvestedShares).toBe(50000);
    expect(r.vestingPercentage).toBe(50);
  });

  it('vested and unvested sum back to the total on EVERY path', () => {
    // The invariant that the string paths broke: `0 + '100000'` is '0100000'.
    // Checked across all four paths in one place, because the bug was that the
    // return type varied BY path and no caller could tell which it had.
    for (const [schedule, date] of [
      [IMMEDIATE, '2024-06-01'],
      [MONTHLY_4YR, '2024-06-01'],
      [MONTHLY_4YR, '2026-01-01'],
      [MONTHLY_4YR, '2028-06-01'],
    ]) {
      const r = call('100000', schedule, date);
      expect(r.vestedShares + r.unvestedShares).toBe(100000);
    }
  });

  it('collapses an unusable share count rather than propagating NaN', () => {
    const r = call('not-a-number', MONTHLY_4YR, '2026-01-01');
    expect(Number.isFinite(r.vestedShares)).toBe(true);
    expect(Number.isFinite(r.unvestedShares)).toBe(true);
  });
});

describe('#1879 processTermination totals', () => {
  /**
   * `processTermination` writes a Termination row, so these cases exercise the
   * accumulation loop through the real method with the persistence layer
   * stubbed — rather than re-implementing the loop in the test, which would
   * prove nothing about the shipped code.
   */
  const databaseAdapter = require('../../services/databaseAdapter');

  let created;
  beforeEach(() => {
    created = null;
    jest.spyOn(databaseAdapter, 'create').mockImplementation(async (model, data) => {
      created = data;
      return { ...data, row_id: 'term-1879' };
    });
    jest.spyOn(databaseAdapter, 'find').mockResolvedValue([]);
  });
  afterEach(() => jest.restoreAllMocks());

  const process = (grants) => terminationService.processTermination({
    employeeId: 'emp-1',
    companyId: 'COMP-1879',
    terminationDate: '2026-01-01',
    terminationType: 'voluntary',
    terminationReason: 'resignation',
    grants,
    equityPlanRules: { postTerminationExerciseWindowDays: 90 },
  });

  it('forfeits 150,000 shares, not 10 billion', async () => {
    // Two grants dated 6 months before a 12-month cliff, so NOTHING has
    // vested and all 150,000 shares are forfeited. Pre-fix both totals were
    // the string "010000050000" — ten billion shares instead of a hundred and
    // fifty thousand.
    await process([
      grant('G1', '100000', MONTHLY_4YR, PRE_CLIFF_GRANT_DATE),
      grant('G2', '50000', MONTHLY_4YR, PRE_CLIFF_GRANT_DATE),
    ]);

    expect(created.cliffNotMet).toBe(true);
    expect(created.totalGrantedShares).toBe(150000);
    expect(created.unvestedSharesForfeited).toBe(150000);
    expect(created.vestedSharesAtTermination).toBe(0);
    expect(created.vestingPercentage).toBe(0);
  });

  it('records 140,000 vested shares, not 40 billion — this is the exercise cap', async () => {
    /**
     * THE MONEY CASE. A 40,000-share immediate-vest grant plus a fully vested
     * 100,000-share grant: all 140,000 shares are vested.
     *
     * Pre-fix `vestedSharesAtTermination` was "040000100000", and
     * `Number("040000100000")` is 40,000,100,000 — which becomes the cap at
     * :456. Note `vestingPercentage` was CORRECT pre-fix (100%) because `/`
     * coerces, so the record showed a plausible 100%-vested beside a
     * 40-billion share count. That is the camouflage.
     */
    await process([
      grant('G1', '40000', IMMEDIATE),
      grant('G2', '100000', MONTHLY_4YR),
    ]);

    expect(created.vestedSharesAtTermination).toBe(140000);
    expect(typeof created.vestedSharesAtTermination).toBe('number');
    expect(created.totalGrantedShares).toBe(140000);
    expect(created.unvestedSharesForfeited).toBe(0);
    expect(created.vestingPercentage).toBe(100);
  });

  it('keeps the per-grant breakdown numeric too', async () => {
    // These are returned to the client and re-read by the exercise flow, so a
    // string here is not merely cosmetic.
    await process([grant('G1', '40000', IMMEDIATE)]);

    expect(created.grants).toHaveLength(1);
    expect(created.grants[0].vestedShares).toBe(40000);
    expect(created.grants[0].unvestedShares).toBe(0);
    expect(created.grants[0].totalShares).toBe(40000);
  });

  it('sets status from a numeric vested total', async () => {
    // `totalVestedShares > 0` decides exercise_window_open vs completed. A
    // concatenated string is truthy and > 0, so the direction happened to
    // survive — asserted anyway so the fix cannot flip it.
    await process([grant('G1', '40000', IMMEDIATE)]);
    expect(created.status).toBe('exercise_window_open');

    created = null;
    await process([grant('G2', '100000', MONTHLY_4YR)]); // pre-cliff? no: 2022 grant, fully vested
    expect(created.vestedSharesAtTermination).toBeGreaterThan(0);
  });
});

describe('#1879 the exercise cap actually refuses an over-exercise', () => {
  /**
   * The load-bearing test of this file, and the one that makes the issue's
   * severity claim falsifiable rather than asserted.
   *
   * The precondition at :456 is `newTotal > Number(row.vestedSharesAtTermination)`.
   * It is correct code. The bug is that the value it reads was concatenated by
   * the producer, so a 140,000-share employee got a 40,000,100,000-share cap.
   *
   * These cases drive the REAL `recordExercise` against a row shaped the way
   * `processTermination` writes one, and assert the limit holds.
   */
  const databaseAdapter = require('../../services/databaseAdapter');

  const row = (vestedSharesAtTermination, sharesExercised = 0) => ({
    row_id: 'term-1879',
    terminationId: 'term-1879',
    companyId: 'COMP-1879',
    vestedSharesAtTermination,
    sharesExercised,
    exerciseHistory: [],
    exerciseWindowEndDate: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
    status: 'exercise_window_open',
    __v: 1,
  });

  const stub = (stored) => {
    jest.spyOn(databaseAdapter, 'findById').mockResolvedValue(stored);
    jest.spyOn(databaseAdapter, 'findByIdAndUpdate')
      .mockImplementation(async (m, id, payload) => ({ ...stored, ...payload }));
  };
  afterEach(() => jest.restoreAllMocks());

  it('refuses an exercise above a correct 140,000-share balance', async () => {
    stub(row(140000));
    await expect(
      terminationService.recordExercise('term-1879', {
        shares: 200000, exercisePrice: 1, fmvAtExercise: 2,
      })
    ).rejects.toThrow(/Insufficient shares available/);
  });

  it('allows an exercise at exactly the balance', async () => {
    // Anti-regression: the limit must not become off-by-one strict. `>` not
    // `>=` is deliberate in the source.
    stub(row(140000));
    await expect(
      terminationService.recordExercise('term-1879', {
        shares: 140000, exercisePrice: 1, fmvAtExercise: 2,
      })
    ).resolves.toBeDefined();
  });

  it('DEMONSTRATES the exploit the fix removes: a corrupted cap admits 200,000 shares', async () => {
    /**
     * This is the pre-fix state, written as an explicit test rather than
     * prose, because it is the step that turns "the sum is a string" into "the
     * authorization limit is wrong".
     *
     * `"040000100000"` is what `processTermination` persisted pre-fix for the
     * 140,000-share employee above. The precondition coerces it to
     * 40,000,100,000, so an exercise of 200,000 shares — 60,000 more than the
     * employee ever vested — is ACCEPTED.
     *
     * The assertion is `resolves`, i.e. it asserts the hole is open, for this
     * deliberately corrupted input. The fix does not change this behaviour
     * (the precondition was always correct); it stops `processTermination`
     * from ever writing such a value. Keeping the case documents the causal
     * chain and would fail loudly if someone "fixed" the precondition instead
     * of the producer — which would mask the real bug.
     */
    stub(row('040000100000'));
    await expect(
      terminationService.recordExercise('term-1879', {
        shares: 200000, exercisePrice: 1, fmvAtExercise: 2,
      })
    ).resolves.toBeDefined();
  });
});

describe('#1879 the string path and the number path agree', () => {
  /**
   * The backstop. Every assertion above would also pass on numeric inputs,
   * which is how the bug survived the existing suite. Identical figures are
   * run through both shapes and must produce the same answer — so neither path
   * can regress independently, and a future change that made the service
   * reject strings outright would fail here rather than passing quietly.
   */
  const databaseAdapter = require('../../services/databaseAdapter');

  const run = async (grants) => {
    let created = null;
    const c = jest.spyOn(databaseAdapter, 'create')
      .mockImplementation(async (m, data) => { created = data; return { ...data, row_id: 'x' }; });
    jest.spyOn(databaseAdapter, 'find').mockResolvedValue([]);
    await terminationService.processTermination({
      employeeId: 'emp-1', companyId: 'COMP-1879', terminationDate: '2026-01-01',
      terminationType: 'voluntary', terminationReason: 'resignation',
      grants, equityPlanRules: { postTerminationExerciseWindowDays: 90 },
    });
    c.mockRestore();
    jest.restoreAllMocks();
    return created;
  };

  it('produces the same termination record either way', async () => {
    const asStrings = await run([
      grant('G1', '40000', IMMEDIATE),
      grant('G2', '100000', MONTHLY_4YR),
    ]);
    const asNumbers = await run([
      grant('G1', 40000, IMMEDIATE),
      grant('G2', 100000, MONTHLY_4YR),
    ]);

    for (const k of ['totalGrantedShares', 'vestedSharesAtTermination',
      'unvestedSharesForfeited', 'vestingPercentage', 'status']) {
      expect(asStrings[k]).toBe(asNumbers[k]);
    }
  });

  it('also agrees on the pre-cliff forfeiture path', async () => {
    const asStrings = await run([grant('G1', '100000', MONTHLY_4YR, PRE_CLIFF_GRANT_DATE)]);
    const asNumbers = await run([grant('G1', 100000, MONTHLY_4YR, PRE_CLIFF_GRANT_DATE)]);
    // Pinned absolutely as well as relatively: two paths agreeing on a wrong
    // answer would satisfy a pure equality check.
    expect(asStrings.unvestedSharesForfeited).toBe(100000);
    expect(asStrings.unvestedSharesForfeited).toBe(asNumbers.unvestedSharesForfeited);
    expect(asStrings.totalGrantedShares).toBe(asNumbers.totalGrantedShares);
  });
});
