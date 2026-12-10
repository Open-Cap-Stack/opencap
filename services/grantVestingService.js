'use strict';

/**
 * Grant Vesting Service — Issue #2270
 *
 * Computes the ACTUAL vested amount of an equity grant from its grant/vesting
 * start date up to a reference date (normally "now"), returning the numbers the
 * product surfaces everywhere vesting is shown:
 *
 *   { vestedShares, vestedPercentage, unvestedShares, monthsElapsed, cliffReached }
 *
 * WHY THIS EXISTS. Before #2270 a grant three years into a 4yr/1yr-cliff
 * schedule reported `vestedShares: null`, `vestedPercentage: null`,
 * `monthsElapsed: null` on both GET /api/v1/equity-grants and
 * GET /api/v1/me/equity — i.e. 0% on the /vesting bar and the Employee Equity
 * tiles — despite being ~75% vested. Two distinct causes, both fixed here:
 *
 *   1. SHAPE MISMATCH. Real grant rows store the schedule as TOP-LEVEL fields
 *      `cliff` (months), `vestingDuration` (months), `grantDate`,
 *      `numberOfShares`, with `vestingSchedule` holding a STRING LABEL
 *      ("4yr-1yr-cliff") — measured live on prod 2026-12-10. The previous
 *      `equityGrantService.calculateVestedShares` destructured
 *      `vestingSchedule.{vestingPeriodMonths, cliffMonths}`, so against a string
 *      label those were `undefined`: `monthsElapsed < undefined` and
 *      `monthsElapsed >= undefined` are both false, and the straight-line math
 *      then divided by `undefined`, yielding `NaN` — which is `null` through
 *      JSON.stringify. Some rows instead carry an OBJECT
 *      `{ type, cliffMonths, durationMonths }`; both shapes are handled here.
 *
 *   2. UTC DATE-ONLY OFF-BY-ONE. `grantDate` is a date-only ISO string
 *      ("2023-12-01"). `new Date("2023-12-01")` parses as UTC midnight, but
 *      `.getFullYear()/.getMonth()/.getDate()` read it in LOCAL time — so on a
 *      host west of UTC that date reads back as 2023-11-30 (verified: on a
 *      UTC-8 box `new Date("2023-12-01").getDate()` is 30, `.getMonth()` is 10).
 *      Month arithmetic off those local getters is then one month short for
 *      roughly a third of the planet. This repo has shipped that family of bug
 *      repeatedly (#2069, #2046, #2113 all cite `new Date("YYYY-MM-DD")` /
 *      `setMonth` hazards). We therefore parse a date-only string on its
 *      explicit Y/M/D components and compare Y/M/D integers directly — never via
 *      a parsed Date's local getters.
 *
 * ALGORITHM (standard cliff + straight-line monthly, per the issue):
 *   - before the cliff date            -> 0 vested
 *   - on/after the cliff               -> straight-line fraction monthsElapsed /
 *                                         durationMonths of the shares. At
 *                                         exactly `cliff` months this equals the
 *                                         cliff portion (cliff/duration), so the
 *                                         cliff "jump" falls out of the same
 *                                         line rather than being special-cased.
 *   - on/after the end date            -> 100% vested
 *
 * All share/month inputs are coerced via numericField because ZeroDB returns
 * declared-numeric fields as strings (#1220/#1189).
 */

const { numericField } = require('../utils/numericField');

/**
 * Parse a value into explicit UTC Y/M/D integer components, WITHOUT ever reading
 * a Date's local getters.
 *
 * - A date-only string "YYYY-MM-DD" (optionally with a time part) is split on
 *   its own text, so the calendar day is exactly what was written — no timezone
 *   shift can move it.
 * - A Date instance (what the existing unit tests pass) is read via its UTC
 *   getters, because `new Date('2024-01-15')` is UTC midnight and the day we
 *   want back is the UTC day, not the host-local one.
 * - Anything else is funnelled through `new Date(...)` then UTC getters as a
 *   last resort.
 *
 * @param {string|Date|number} value
 * @returns {{y:number,m:number,d:number}|null} 1-based month; null if unparseable
 */
function toYMD(value) {
  if (value === undefined || value === null || value === '') return null;

  if (typeof value === 'string') {
    // Match a leading calendar date; ignore any trailing time/zone.
    const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) {
      return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
    }
    // Non ISO-date string — fall through to Date parsing.
  }

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  // UTC getters so a Date built from a date-only string (UTC midnight) reports
  // the day it was written, not the host-local day.
  return {
    y: date.getUTCFullYear(),
    m: date.getUTCMonth() + 1, // 1-based to match the string branch
    d: date.getUTCDate()
  };
}

/**
 * Whole months between two Y/M/D points, counting a month as complete only once
 * the day-of-month is reached (so a grant made on the 15th completes month N on
 * the 15th, not the 1st). Negative spans clamp to 0.
 *
 * Pure integer arithmetic on the components — no Date, no local getters, so it
 * is timezone-invariant by construction.
 */
function monthsBetweenYMD(start, end) {
  if (!start || !end) return 0;
  let months = (end.y - start.y) * 12 + (end.m - start.m);
  if (end.d < start.d) months -= 1;
  return Math.max(0, months);
}

/**
 * Normalise an equity grant's vesting inputs from whichever shape the row
 * carries. Returns numbers (never strings) and a parsed start date.
 *
 * Field precedence mirrors what real rows store (#2270, measured live):
 *   start    -> grant.vestingStartDate, else nested vestingSchedule.vestingStartDate,
 *               else grant.grantDate.
 *   duration -> grant.vestingDuration (top level), else nested
 *               vestingSchedule.{durationMonths|vestingPeriodMonths|totalMonths}.
 *   cliff    -> grant.cliff (top level), else nested vestingSchedule.cliffMonths.
 *
 * `vestingSchedule` may be a STRING label ("4yr-1yr-cliff") — in which case it
 * contributes no numeric fields and the top-level fields are used.
 *
 * @param {Object} grant
 * @returns {{startYMD, durationMonths:number, cliffMonths:number,
 *            numberOfShares:number, frequency:string}}
 */
function normalizeVestingInputs(grant) {
  const sched = grant && typeof grant.vestingSchedule === 'object' && grant.vestingSchedule !== null
    ? grant.vestingSchedule
    : {};

  const startRaw = grant.vestingStartDate
    || sched.vestingStartDate
    || grant.grantDate;

  // Duration: 0 or absent is not a usable schedule (it is the divisor), so a
  // trailing floor sends an absent/zero duration to the 48-month default — the
  // same reasoning as vestingCalculatorService's vestingPeriodMonths (#2117).
  const durationMonths = numericField(
    grant.vestingDuration ?? sched.durationMonths ?? sched.vestingPeriodMonths ?? sched.totalMonths,
    48
  ) || 48;

  // Cliff: 0 is a LEGITIMATE value meaning "no cliff", so it takes no `|| N`
  // floor — absent means "no explicit cliff", which we read as 0 here. (The
  // demo data always carries an explicit cliff of 12.)
  const cliffMonths = numericField(grant.cliff ?? sched.cliffMonths, 0);

  const numberOfShares = numericField(grant.numberOfShares, 0);

  const frequency = grant.vestingFrequency || sched.vestingFrequency || 'monthly';

  return {
    startYMD: toYMD(startRaw),
    durationMonths,
    cliffMonths,
    numberOfShares,
    frequency
  };
}

/**
 * How many months' worth of vesting have accrued at `monthsElapsed`, given the
 * vesting frequency. Monthly is straight-line; quarterly/annually round down to
 * the last completed period boundary.
 */
function vestedMonthsForFrequency(monthsElapsed, durationMonths, frequency) {
  let vested;
  switch (frequency) {
    case 'quarterly':
      vested = Math.floor(monthsElapsed / 3) * 3;
      break;
    case 'annually':
      vested = Math.floor(monthsElapsed / 12) * 12;
      break;
    case 'monthly':
    default:
      vested = monthsElapsed;
  }
  return Math.min(vested, durationMonths);
}

/**
 * Compute the actual vested position of a grant as of `asOfDate`.
 *
 * @param {Object} grant - an equity grant row (either field shape)
 * @param {Date|string|number} [asOfDate=now] - reference date
 * @returns {{vestedShares:number, vestedPercentage:number,
 *            unvestedShares:number, monthsElapsed:number, cliffReached:boolean}}
 */
function computeGrantVesting(grant, asOfDate = new Date()) {
  const { startYMD, durationMonths, cliffMonths, numberOfShares, frequency } =
    normalizeVestingInputs(grant || {});

  const asOfYMD = toYMD(asOfDate) || toYMD(new Date());

  // No parseable start date -> we cannot compute a timeline. Report nothing
  // vested rather than NaN; monthsElapsed 0 is honest about "unknown start".
  if (!startYMD) {
    return {
      vestedShares: 0,
      vestedPercentage: 0,
      unvestedShares: numberOfShares,
      monthsElapsed: 0,
      cliffReached: false
    };
  }

  const monthsElapsed = monthsBetweenYMD(startYMD, asOfYMD);
  const cliffReached = monthsElapsed >= cliffMonths;

  // Before the cliff: nothing vests.
  if (!cliffReached) {
    return {
      vestedShares: 0,
      vestedPercentage: 0,
      unvestedShares: numberOfShares,
      monthsElapsed,
      cliffReached: false
    };
  }

  // At or past the end of the vesting period: fully vested.
  if (monthsElapsed >= durationMonths) {
    return {
      vestedShares: numberOfShares,
      vestedPercentage: 100,
      unvestedShares: 0,
      monthsElapsed,
      cliffReached: true
    };
  }

  // Between cliff and end: straight-line by completed (frequency-aligned) months.
  const vestedMonths = vestedMonthsForFrequency(monthsElapsed, durationMonths, frequency);
  const rawPercentage = (vestedMonths / durationMonths) * 100;
  const vestedShares = Math.floor((vestedMonths / durationMonths) * numberOfShares);

  return {
    vestedShares,
    // Rounded to 2 dp for display stability; raw fraction drives the shares.
    vestedPercentage: Math.round(rawPercentage * 100) / 100,
    unvestedShares: numberOfShares - vestedShares,
    monthsElapsed,
    cliffReached: true
  };
}

module.exports = {
  computeGrantVesting,
  // Exported for focused unit tests and reuse; not part of the public contract.
  _toYMD: toYMD,
  _monthsBetweenYMD: monthsBetweenYMD,
  _normalizeVestingInputs: normalizeVestingInputs
};
