'use strict';

/**
 * Issue #2117 — `withNumericPeriods` never applies its own documented defaults,
 * so a null cliff/period reports NaN vested shares and an empty timeline.
 *
 * `services/vestingCalculatorService.js:91-92`:
 *
 *     cliffPeriodMonths: numericField(schedule.cliffPeriodMonths, 12),
 *     vestingPeriodMonths: numericField(schedule.vestingPeriodMonths, 48)
 *
 * The comment 30 lines above says "THE DEFAULTS ARE LOAD-BEARING […] the
 * fallback must not be 0 […] a 0-month vesting period would divide by zero
 * while a 0-month cliff would vest everything immediately." The reasoning is
 * right; the code does not achieve it.
 *
 * `numericField`'s fallback fires only when `Number(value)` is NON-finite, and
 * `Number(null)`, `Number('')` and `Number([])` are all 0 — finite. Measured:
 *
 *     numericField(null, 12)      = 0     numericField(null, 48)      = 0
 *     numericField('',   12)      = 0     numericField('',   48)      = 0
 *     numericField([],   12)      = 0     numericField([],   48)      = 0
 *     numericField(undefined, 12) = 12    <- only `undefined` reaches it
 *
 * And `models/VestingSchedule.js:57-58` declares `default: 12` / `default: 48`,
 * which the ZeroDB base model never applies (#1189) — so a row genuinely can
 * carry an explicit `null`.
 *
 * MEASURED, 100,000 shares, 48-month schedule, 12-month cliff, start
 * 2026-01-01, measured 2028-01-01 — 24 months in, so exactly 50% vested:
 *
 *   CORRECT   vestedShares 50000, vestingPercentage 50, timeline 37 entries
 *   NULL/''   vestedShares null,  vestingPercentage null, timeline 0 entries
 *
 * `vestedShares: null` is NaN serialised. `cliffReached: true` and
 * `monthsElapsed: 24` are CORRECT in the same payload, which is what makes it
 * read as a rendering problem rather than a calculation failure.
 *
 * WHY A `|| N` FLOOR IS THE RIGHT FIX HERE, and why that is not a general rule:
 * 0 is not a legitimate value for either field — a 0-month vesting period
 * divides by zero, and the model declares a non-zero default. That differs from
 * #2113's `postTerminationExercisePeriodDays`, where 0 IS legitimate and
 * absence had to be distinguished from zero explicitly. Same trap, different
 * correct resolution. The idiom used here already exists in this repo at
 * `services/equityPlanReportService.js:665`, with its own explanation.
 */

const vestingCalculatorService = require('../../services/vestingCalculatorService');

/** A schedule as ZeroDB returns it — numerics as strings (#1220). */
const schedule = (overrides = {}) => ({
  scheduleId: 'VS-1',
  companyId: 'COMP-1',
  totalShares: '100000',
  vestingStartDate: '2026-01-01T00:00:00.000Z',
  vestingFrequency: 'monthly',
  cliffPeriodMonths: '12',
  vestingPeriodMonths: '48',
  ...overrides
});

// 24 months after the vesting start: exactly half of a 48-month schedule.
const HALFWAY = new Date('2028-01-01T00:00:00.000Z');

/** The absent-field values that `Number()` turns into a finite 0. */
const FINITE_ZERO_ABSENCES = [
  ['null', null],
  ['empty string', ''],
  ['empty array', []]
];

describe('#2117 vesting period defaults actually fire', () => {
  it('establishes the correct answer with explicit string periods', () => {
    // The control. If this ever changes, every expectation below is measuring
    // the wrong thing.
    const result = vestingCalculatorService.calculateVestedShares(schedule(), HALFWAY);

    expect(result.vestedShares).toBe(50000);
    expect(result.unvestedShares).toBe(50000);
    expect(result.vestingPercentage).toBe(50);
    expect(result.monthsElapsed).toBe(24);
    expect(result.cliffReached).toBe(true);
  });

  describe('calculateVestedShares', () => {
    for (const [label, value] of FINITE_ZERO_ABSENCES) {
      it(`defaults a ${label} vestingPeriodMonths to 48`, () => {
        const result = vestingCalculatorService.calculateVestedShares(
          schedule({ vestingPeriodMonths: value }), HALFWAY
        );

        // Was NaN -> serialises to null. An employee holding 50,000 vested
        // shares was reported as holding an unknown quantity.
        expect(result.vestedShares).toBe(50000);
        expect(result.vestingPercentage).toBe(50);
        expect(Number.isFinite(result.vestedShares)).toBe(true);
      });

      it(`reads a ${label} cliffPeriodMonths as "no cliff", finitely`, () => {
        // The cliff is deliberately NOT floored — 0 means "no cliff" and is a
        // legitimate configuration (see the asymmetry test below). What matters
        // for this issue is that the result stays FINITE and the share count
        // correct; an absent cliff must not corrupt the arithmetic.
        const result = vestingCalculatorService.calculateVestedShares(
          schedule({ cliffPeriodMonths: value }), HALFWAY
        );

        expect(result.vestedShares).toBe(50000);
        expect(Number.isFinite(result.vestedShares)).toBe(true);
      });

      it(`keeps the share count finite when BOTH are ${label}`, () => {
        const result = vestingCalculatorService.calculateVestedShares(
          schedule({ cliffPeriodMonths: value, vestingPeriodMonths: value }), HALFWAY
        );

        // The vesting period is floored to 48, so the halfway figure holds even
        // with no cliff — a cliff of 0 at 24 months vests on the same schedule.
        expect(result.vestedShares).toBe(50000);
        expect(result.vestingPercentage).toBe(50);
      });
    }

    it('still defaults an undefined period, which already worked', () => {
      // `undefined` is the one absence `numericField` already handled. Pinned so
      // the fix cannot regress the case that was correct.
      const s = schedule();
      delete s.vestingPeriodMonths;
      delete s.cliffPeriodMonths;

      const result = vestingCalculatorService.calculateVestedShares(s, HALFWAY);

      expect(result.vestedShares).toBe(50000);
      expect(result.vestingPercentage).toBe(50);
    });

    it('still honours a real non-default period', () => {
      // A 24-month schedule is fully vested at 24 months. The floor must not
      // override a genuine stored value with 48.
      const result = vestingCalculatorService.calculateVestedShares(
        schedule({ vestingPeriodMonths: '24' }), HALFWAY
      );

      expect(result.vestedShares).toBe(100000);
      expect(result.vestingPercentage).toBe(100);
    });

    it('still honours a real cliff that has NOT been reached', () => {
      // A 36-month cliff at 24 months means nothing has vested. The floor must
      // not quietly reduce a long cliff to 12.
      const result = vestingCalculatorService.calculateVestedShares(
        schedule({ cliffPeriodMonths: '36' }), HALFWAY
      );

      expect(result.cliffReached).toBe(false);
      expect(result.vestedShares).toBe(0);
    });

    it('preserves a genuine zero cliff as "no cliff", NOT as the default', () => {
      // The asymmetry between the two fields, pinned.
      //
      // `cliffPeriodMonths: 0` is LEGITIMATE and means "no cliff" —
      // `generateVestingTimeline:442` tests `cliffPeriodMonths > 0` precisely
      // to skip the cliff event, and this service's own suite encodes it three
      // times. So the cliff gets NO `|| N` floor, while `vestingPeriodMonths`
      // (a divisor, where 0 is an arithmetic impossibility) does.
      //
      // Measured at one month in, which is the case that distinguishes them: a
      // 0-month cliff vests immediately on the normal schedule, whereas the
      // 12-month default would withhold everything.
      const oneMonthIn = new Date('2026-02-01T00:00:00.000Z');

      const noCliff = vestingCalculatorService.calculateVestedShares(
        schedule({ cliffPeriodMonths: 0 }), oneMonthIn
      );
      expect(noCliff.cliffReached).toBe(true);
      expect(noCliff.vestedShares).toBeGreaterThan(0);

      // The 12-month cliff, same date, withholds everything — proving the two
      // are not interchangeable and a floor would change real behaviour.
      const withCliff = vestingCalculatorService.calculateVestedShares(
        schedule({ cliffPeriodMonths: '12' }), oneMonthIn
      );
      expect(withCliff.cliffReached).toBe(false);
      expect(withCliff.vestedShares).toBe(0);
    });

    it('never divides by zero, whatever the period holds', () => {
      for (const [, value] of FINITE_ZERO_ABSENCES.concat([['zero string', '0'], ['zero', 0]])) {
        const result = vestingCalculatorService.calculateVestedShares(
          schedule({ vestingPeriodMonths: value }), HALFWAY
        );
        expect(Number.isFinite(result.vestedShares)).toBe(true);
        expect(result.vestedShares).not.toBe(Infinity);
      }
    });
  });

  describe('generateVestingTimeline', () => {
    for (const [label, value] of FINITE_ZERO_ABSENCES) {
      it(`produces a full timeline for a ${label} vestingPeriodMonths`, () => {
        const timeline = vestingCalculatorService.generateVestingTimeline(
          schedule({ vestingPeriodMonths: value })
        );

        // Was []: `sharesPerPeriod` became Infinity and the loop guard
        // `1 <= 0` was false, so the timeline never ran at all.
        expect(Array.isArray(timeline)).toBe(true);
        expect(timeline.length).toBeGreaterThan(0);
        expect(timeline.length).toBe(
          vestingCalculatorService.generateVestingTimeline(schedule()).length
        );
      });

      it(`still produces a timeline for a ${label} cliffPeriodMonths`, () => {
        const timeline = vestingCalculatorService.generateVestingTimeline(
          schedule({ cliffPeriodMonths: value })
        );

        // A ${label} cliff coerces to 0, which legitimately means "no cliff" —
        // so `cliffPeriodMonths > 0` is false and there is correctly NO cliff
        // event. That is the intended reading, not the bug.
        //
        // The bug was that the TIMELINE ITSELF was empty, which came from the
        // vesting PERIOD collapsing to 0 and making `sharesPerPeriod` Infinity.
        // So what this pins is that the schedule is still generated, and that
        // the no-cliff reading does not take the timeline down with it.
        expect(timeline.length).toBeGreaterThan(0);
        expect(timeline.some((e) => JSON.stringify(e).toLowerCase().includes('cliff'))).toBe(false);
      });

      it(`keeps the cliff event when the cliff is real and the PERIOD is ${label}`, () => {
        // The cliff event must survive the period being absent — this is the
        // combination the empty-timeline bug destroyed.
        const timeline = vestingCalculatorService.generateVestingTimeline(
          schedule({ cliffPeriodMonths: '12', vestingPeriodMonths: value })
        );

        expect(timeline.length).toBeGreaterThan(0);
        expect(timeline.some((e) => JSON.stringify(e).toLowerCase().includes('cliff'))).toBe(true);
      });
    }

    it('every timeline entry carries a finite share count', () => {
      const timeline = vestingCalculatorService.generateVestingTimeline(
        schedule({ cliffPeriodMonths: null, vestingPeriodMonths: null })
      );

      expect(timeline.length).toBeGreaterThan(0);
      for (const entry of timeline) {
        for (const [key, v] of Object.entries(entry)) {
          if (typeof v === 'number') {
            expect(Number.isFinite(v)).toBe(true);
            expect(`${key}=${v}`).not.toMatch(/Infinity/);
          }
        }
      }
    });
  });

  describe('the file no longer claims a guarantee it does not provide', () => {
    it('totalShares keeps its 0 fallback, which is correct for it', () => {
      // Unlike the two period fields, 0 IS the right answer for an absent
      // share count — a schedule with no shares vests nothing. The fix must not
      // apply a floor here by symmetry.
      //
      // Asserted on BOTH halves of the output, and exactly: a `|| 1` floor here
      // would make unvestedShares 1 rather than 0, which a `toBe(0)` on
      // vestedShares alone cannot see (0 of 1 share still floors to 0). That is
      // the mutant that survived the first pass.
      for (const absent of [null, '', []]) {
        const result = vestingCalculatorService.calculateVestedShares(
          schedule({ totalShares: absent }), HALFWAY
        );

        expect(result.vestedShares).toBe(0);
        expect(result.unvestedShares).toBe(0);
        expect(Number.isFinite(result.vestedShares)).toBe(true);
      }
    });

    it('an ABSENT cliff takes exactly 12 months, not some other default', () => {
      // The cliff default constant is only observable when the field is
      // `undefined` — null/''/[] coerce to 0 ("no cliff") whatever the stated
      // fallback is. So pinning the constant needs the undefined case AND a
      // date that straddles month 12. A `6` default would vest at month 7;
      // `12` withholds until month 12. The mutant changing 12 -> 6 survived
      // until this test existed.
      const s = schedule();
      delete s.cliffPeriodMonths;

      // Month 7: past a 6-month cliff, short of a 12-month one.
      const atMonth7 = vestingCalculatorService.calculateVestedShares(
        s, new Date('2026-08-01T00:00:00.000Z')
      );
      expect(atMonth7.cliffReached).toBe(false);
      expect(atMonth7.vestedShares).toBe(0);

      // Month 13: past the 12-month cliff, so vesting has begun.
      const atMonth13 = vestingCalculatorService.calculateVestedShares(
        s, new Date('2027-02-01T00:00:00.000Z')
      );
      expect(atMonth13.cliffReached).toBe(true);
      expect(atMonth13.vestedShares).toBeGreaterThan(0);
    });
  });
});
