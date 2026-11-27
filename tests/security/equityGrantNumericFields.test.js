'use strict';

/**
 * Issue #1800 — the fourth file to hit #1772's bug, and the worst-presenting
 * one so far.
 *
 * `getGrantSummary` accumulated share counts with `+=`. ZeroDB returns
 * `numberOfShares` as a STRING for real rows (measured on live data in #1220),
 * and `+` on strings CONCATENATES, so two grants of 1,000,000 and 4,000,000
 * summed to `"010000004000000"` instead of 5,000,000.
 *
 * WHY THIS WAS WORSE THAN #1772. The concatenated string did not stay visibly
 * a string:
 *
 *     summary.totalUnexercised = summary.totalShares - summary.totalExercised;
 *
 * `-` coerces, so the garbage was LAUNDERED into a clean, finite,
 * plausible-looking number — 10,000,004,000,000 for an employee holding
 * 5,000,000. Roughly two million times too many, as a tidy integer, on the
 * endpoint that tells an employee what they own. Nothing in the response
 * suggests it is wrong, which is why a status-code or shape assertion passes
 * against it.
 *
 * SO THESE TESTS ASSERT VALUES AND TYPES, never a status. A `typeof` check is
 * load-bearing here and not pedantry: a string that happens to render the
 * right digits is still a landmine for the next `+`.
 */

const EMP = 'emp-1800';
const COMPANY = 'COMP-1800';

/** The row shape ZeroDB really returns: numerics as strings. */
const grant = (over = {}) => ({
  grantId: 'g1',
  grantType: 'ISO',
  status: 'active',
  numberOfShares: '1000000',
  exercisedShares: 0,
  strikePrice: '0.50',
  vestingSchedule: null,
  ...over,
});

let service;
let adapter;

const withGrants = (rows) => {
  jest.resetModules();
  adapter = require('../../services/databaseAdapter');
  adapter.find = jest.fn(async () => rows);
  service = require('../../services/equityGrantService');
  return service;
};

describe('#1800 string share counts are summed, not concatenated', () => {
  it('sums two string grants to the right total, as a NUMBER', async () => {
    // The headline reproduction. Pre-fix: "010000004000000".
    const svc = withGrants([
      grant({ grantId: 'g1', numberOfShares: '1000000' }),
      grant({ grantId: 'g2', numberOfShares: '4000000' }),
    ]);

    const s = await svc.getGrantSummary(EMP, COMPANY);

    expect(s.totalShares).toBe(5000000);
    expect(typeof s.totalShares).toBe('number');
  });

  it('does not launder the concatenation into a plausible number', async () => {
    /**
     * THE case that makes this issue worse than #1772. `totalUnexercised` is
     * computed with `-`, which coerces — so pre-fix it was 10000004000000: a
     * real, finite, clean integer that no type check or sanity check catches.
     */
    const svc = withGrants([
      grant({ grantId: 'g1', numberOfShares: '1000000' }),
      grant({ grantId: 'g2', numberOfShares: '4000000' }),
    ]);

    const s = await svc.getGrantSummary(EMP, COMPANY);

    expect(s.totalUnexercised).toBe(5000000);
    // Pin the specific wrong value, so a future regression is recognisable
    // rather than merely "not 5000000".
    expect(s.totalUnexercised).not.toBe(10000004000000);
  });

  it('sums the by-type and by-status groupings too', async () => {
    // Three separate `+=` sites; fixing one and missing the others would leave
    // the headline total right and the breakdown wrong, which is harder to spot.
    const svc = withGrants([
      grant({ grantId: 'g1', grantType: 'ISO', status: 'active', numberOfShares: '1000000' }),
      grant({ grantId: 'g2', grantType: 'ISO', status: 'active', numberOfShares: '4000000' }),
    ]);

    const s = await svc.getGrantSummary(EMP, COMPANY);

    expect(s.grantsByType.ISO.totalShares).toBe(5000000);
    expect(s.grantsByStatus.active.totalShares).toBe(5000000);
    expect(typeof s.grantsByType.ISO.totalShares).toBe('number');
    expect(typeof s.grantsByStatus.active.totalShares).toBe('number');
  });

  it('coerces exercisedShares as well', async () => {
    const svc = withGrants([
      grant({ numberOfShares: '1000000', exercisedShares: '250000' }),
    ]);

    const s = await svc.getGrantSummary(EMP, COMPANY);

    expect(s.totalExercised).toBe(250000);
    expect(s.totalUnexercised).toBe(750000);
  });

  it('returns NUMBERS in the per-grant payload the client receives', async () => {
    // These reach the client verbatim. A string here means the UI does the
    // arithmetic on a string instead — the same bug one layer out, where it is
    // harder to find.
    const svc = withGrants([grant({ numberOfShares: '1000000', exercisedShares: '1000' })]);

    const s = await svc.getGrantSummary(EMP, COMPANY);

    expect(s.grants[0].numberOfShares).toBe(1000000);
    expect(s.grants[0].exercisedShares).toBe(1000);
    expect(typeof s.grants[0].vestedShares).toBe('number');
  });

  it('CONTROL: already-numeric rows are unchanged', async () => {
    // The fix must be a no-op for well-formed data, which is most of it.
    const svc = withGrants([
      grant({ grantId: 'g1', numberOfShares: 1000000, exercisedShares: 0 }),
      grant({ grantId: 'g2', numberOfShares: 4000000, exercisedShares: 0 }),
    ]);

    const s = await svc.getGrantSummary(EMP, COMPANY);

    expect(s.totalShares).toBe(5000000);
    expect(s.totalGrants).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// The fallback decision #1800 asked to be made deliberately
// ---------------------------------------------------------------------------

describe('#1800 an unreadable share count is reported, not silently zeroed', () => {
  /**
   * #1800 raised this and was right that neither obvious option works.
   * Measured both before choosing:
   *
   *   fallback 0          -> the grant contributes nothing and the employee is
   *                          quietly undercounted.
   *   fallback undefined  -> the TOTAL becomes NaN, destroying every GOOD
   *                          grant's contribution as well.
   *
   * So: count it as 0 so the arithmetic stays sound for the grants that are
   * fine, AND list the bad rows, so a consumer can tell "you hold 0" from
   * "we could not read one of your grants".
   */
  it('still totals the readable grants correctly', async () => {
    const svc = withGrants([
      grant({ grantId: 'g_ok', numberOfShares: '1000000' }),
      grant({ grantId: 'g_bad', numberOfShares: undefined }),
    ]);

    const s = await svc.getGrantSummary(EMP, COMPANY);

    // NOT NaN — the good grant survives.
    expect(s.totalShares).toBe(1000000);
    expect(Number.isNaN(s.totalShares)).toBe(false);
  });

  it('names the grant whose share count could not be read', async () => {
    // The distinction the silent-0 option destroys.
    const svc = withGrants([
      grant({ grantId: 'g_ok', numberOfShares: '1000000' }),
      grant({ grantId: 'g_bad', numberOfShares: undefined }),
      grant({ grantId: 'g_junk', numberOfShares: 'not-a-number' }),
    ]);

    const s = await svc.getGrantSummary(EMP, COMPANY);

    expect(s.unreadableShareCounts).toEqual(['g_bad', 'g_junk']);
  });

  it('reports an EMPTY list when every grant is readable', async () => {
    // Otherwise a consumer could not distinguish "no problems" from "this
    // field is not populated", and would learn to ignore it.
    const svc = withGrants([grant({ numberOfShares: '1000000' })]);

    const s = await svc.getGrantSummary(EMP, COMPANY);

    expect(s.unreadableShareCounts).toEqual([]);
  });

  it('a legitimate ZERO is not reported as unreadable', async () => {
    // The guard against over-correcting: 0 shares is a real value, and
    // conflating it with "unreadable" would make the field cry wolf.
    const svc = withGrants([grant({ grantId: 'g_zero', numberOfShares: 0 })]);

    const s = await svc.getGrantSummary(EMP, COMPANY);

    expect(s.unreadableShareCounts).toEqual([]);
    expect(s.totalShares).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// calculateVestedShares: one return type, not four
// ---------------------------------------------------------------------------

describe('#1800 calculateVestedShares returns a number on every path', () => {
  /**
   * Pre-fix, the return TYPE depended on where in the vesting timeline the
   * grant was — string on three paths, number on the fourth (because `*`
   * coerces). No caller could tell which it was getting.
   *
   * It produced no wrong number only because both in-repo consumers happen to
   * use coercing operators. That is luck: the next caller that writes `+`
   * reintroduces #1772 a fifth time. These tests pin the TYPE so that cannot
   * happen silently.
   */
  const svc = () => {
    jest.resetModules();
    return require('../../services/equityGrantService');
  };

  /**
   * The REAL field names, which matter: the service reads
   * `vestingStartDate` and `vestingPeriodMonths || totalMonths`, not
   * `startDate`/`vestingMonths`. My first fixtures used the latter, so
   * `effectiveVestingMonths` was `undefined`, `monthsElapsed < undefined` was
   * false, and `monthsElapsed >= undefined` was false too — every case fell
   * through to the partial-vesting path and computed NaN. A fixture that names
   * fields the code does not read sends every test down one branch silently,
   * which is how a four-path suite becomes a one-path suite.
   */
  const ONE_YEAR_AGO = new Date(Date.now() - 400 * 24 * 3600 * 1000).toISOString();
  const YESTERDAY = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

  it('path 1 — no vestingSchedule', () => {
    const v = svc().calculateVestedShares(grant({ numberOfShares: '1000000' }));
    expect(v.vestedShares).toBe(1000000);
    expect(typeof v.vestedShares).toBe('number');
  });

  it('path 2 — before cliff leaks no string into unvestedShares', () => {
    const v = svc().calculateVestedShares(grant({
      numberOfShares: '1000000',
      vestingSchedule: { vestingStartDate: YESTERDAY, cliffMonths: 12, vestingPeriodMonths: 48 },
    }));
    expect(typeof v.unvestedShares).toBe('number');
    expect(v.unvestedShares).toBe(1000000);
  });

  it('path 3 — fully vested', () => {
    const v = svc().calculateVestedShares(grant({
      numberOfShares: '1000000',
      vestingSchedule: { vestingStartDate: ONE_YEAR_AGO, cliffMonths: 0, vestingPeriodMonths: 1 },
    }));
    expect(typeof v.vestedShares).toBe('number');
    expect(v.vestedShares).toBe(1000000);
  });

  it('path 4 — partially vested was ALREADY a number, and still is', () => {
    // The control. This path was correct pre-fix because `*` coerces, so it
    // must not change — a "fix" that altered it would be a regression.
    const v = svc().calculateVestedShares(grant({
      numberOfShares: '1000000',
      vestingSchedule: { vestingStartDate: ONE_YEAR_AGO, cliffMonths: 0, vestingPeriodMonths: 48 },
    }));
    expect(typeof v.vestedShares).toBe('number');
    expect(v.vestedShares).toBeGreaterThan(0);
    expect(v.vestedShares).toBeLessThan(1000000);
  });

  it('every path agrees on the type, which is the actual contract', () => {
    // The property, asserted directly rather than inferred from four cases:
    // the return type must not depend on the timeline position.
    const s = svc();
    const schedules = [
      null,
      { vestingStartDate: YESTERDAY, cliffMonths: 12, vestingPeriodMonths: 48 },
      { vestingStartDate: ONE_YEAR_AGO, cliffMonths: 0, vestingPeriodMonths: 1 },
      { vestingStartDate: ONE_YEAR_AGO, cliffMonths: 0, vestingPeriodMonths: 48 },
    ];

    for (const vestingSchedule of schedules) {
      const v = s.calculateVestedShares(grant({ numberOfShares: '1000000', vestingSchedule }));
      expect(typeof v.vestedShares).toBe('number');
      expect(typeof v.unvestedShares).toBe('number');
    }
  });
});

// ---------------------------------------------------------------------------
// calculateTotalEquityValue: correct arithmetic, string in the payload
// ---------------------------------------------------------------------------

describe('#1800 calculateTotalEquityValue returns a numeric strikePrice', () => {
  const svc = () => {
    jest.resetModules();
    return require('../../services/equityGrantService');
  };

  it('coerces strikePrice in the response, not just in the arithmetic', () => {
    /**
     * The arithmetic here was already right by accident — `-` and `*` coerce.
     * But `strikePrice` was returned RAW, so a stored `"0.50"` reached the
     * client as a string inside an otherwise all-numeric payload. A consumer
     * summing or comparing it gets #1772 one layer out.
     */
    const v = svc().calculateTotalEquityValue(
      grant({ numberOfShares: '1000000', exercisedShares: 0, strikePrice: '0.50' }),
      2
    );

    expect(v.strikePrice).toBe(0.5);
    expect(typeof v.strikePrice).toBe('number');
    expect(v.remainingShares).toBe(1000000);
    expect(v.totalValue).toBe(2000000);
    expect(v.exerciseCost).toBe(500000);
    expect(v.netValue).toBe(1500000);
    expect(v.spreadPerShare).toBe(1.5);
    expect(v.inTheMoney).toBe(true);
  });

  it('a missing currentPrice yields 0, not NaN across every figure', () => {
    // Previously an absent argument turned every number in this payload into
    // NaN silently.
    const v = svc().calculateTotalEquityValue(grant({ numberOfShares: '1000' }), undefined);

    expect(Number.isNaN(v.totalValue)).toBe(false);
    expect(v.currentPrice).toBe(0);
    expect(v.inTheMoney).toBe(false);
  });
});
