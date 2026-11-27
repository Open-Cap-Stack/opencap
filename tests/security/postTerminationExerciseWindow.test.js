'use strict';

/**
 * Issue #2113 — the post-termination exercise window never expires.
 *
 * `services/equityGrantService.validateExercise` is the ONLY guard blocking
 * exercise of a terminated employee's options (`controllers/
 * equityGrantController.js:494`, inside `exerciseGrant`, on a grant read from
 * the database). Two independent defects at one expression made it block
 * almost nothing:
 *
 *     exerciseDeadline.setDate(
 *       exerciseDeadline.getDate() + (grant.postTerminationExercisePeriodDays || 90)
 *     );
 *
 * DEFECT 1 — `getDate() + storedField` concatenates, and setDate accepts it.
 *
 * `models/EquityGrant.js:80` declares the field `{ type: 'number', default: 90 }`,
 * but the ZeroDB base model applies neither declared types nor defaults
 * (#1189), and real rows return numerics as STRINGS (#1220). So `getDate()`
 * returns a number, `+` concatenates, and `setDate` parses the numeric string
 * as a day-of-month offset:
 *
 *     term 2026-03-10, stored '90'   10 + '90' = "1090"
 *       deadline 2028-11-15   correct 2026-06-08    2.4 years late
 *     term 2026-03-01, stored '90'    1 + '90' = "190"
 *       deadline 2033-12-31   correct 2026-05-29    7.8 years late
 *
 * The error depends on the DAY OF MONTH the employee was terminated, which is
 * why it is not a constant offset anyone would spot in a single example.
 *
 * DEFECT 2 — `|| 90` is a truthiness guard, so a 0-day window becomes 80 days.
 *
 * A 0-day window is real: this service's own templates set it twice
 * (equityGrantService.js:48 and :70). But '0' is TRUTHY, so it passes the `||`
 * and then concatenates:
 *
 *     term 2026-03-10, stored '0'    10 + '0' = "100"
 *       deadline 2026-05-30   correct 2026-03-10    immediate expiry
 *
 * The two defects interact: with a genuine NUMBER 90 the result is correct, so
 * this is invisible to any fixture that uses numbers — which is what every
 * pre-existing test in this area does.
 *
 * THIRD SITE of the `setX(getX() + storedField)` family, and the one a sweep for
 * the first two could not match because it uses `setDate` rather than
 * `setMonth`: #2069 (vestingCalculatorService) and #2046
 * (equityPlanReportService) are the other two.
 */

const equityGrantService = require('../../services/equityGrantService');

/**
 * A terminated, active grant as ZeroDB returns it — every numeric a STRING.
 * `vestedShares` is well above the request so the share-count checks pass and
 * the only thing under test is the termination window.
 */
const terminatedGrant = (overrides = {}) => ({
  grantId: 'GRANT-1',
  companyId: 'COMP-1',
  status: 'active',
  numberOfShares: '10000',
  vestedShares: '10000',
  exercisedShares: '0',
  exercisePrice: '1.00',
  terminationDate: '2026-03-10T00:00:00.000Z',
  postTerminationExercisePeriodDays: '90',
  ...overrides
});

const windowError = 'Post-termination exercise period has expired';

describe('#2113 the post-termination exercise window is computed numerically', () => {
  describe('a stored string day-count, which is what production returns', () => {
    it('refuses an exercise one day after a 90-day window closes', () => {
      // Terminated 2026-03-10 + 90 days = 2026-06-08. 2026-06-09 is outside.
      const result = equityGrantService.validateExercise(
        terminatedGrant(), 1000, new Date('2026-06-09T00:00:00.000Z')
      );

      expect(result.errors).toContain(windowError);
      expect(result.valid).toBe(false);
    });

    it('still ALLOWS an exercise one day before the window closes', () => {
      // The fix must not close the window early — that would block a legitimate
      // exercise, which is the opposite failure and just as wrong.
      const result = equityGrantService.validateExercise(
        terminatedGrant(), 1000, new Date('2026-06-07T00:00:00.000Z')
      );

      expect(result.errors).not.toContain(windowError);
    });

    it('refuses an exercise 2 years out, which the concatenation permitted', () => {
      // The measured consequence: '1090' as a day offset pushed the deadline to
      // 2028-11-15, so this exercise was accepted.
      const result = equityGrantService.validateExercise(
        terminatedGrant(), 1000, new Date('2028-01-01T00:00:00.000Z')
      );

      expect(result.errors).toContain(windowError);
    });

    it('is not sensitive to the day of month of termination', () => {
      // Termination on the 1st gave `1 + '90'` = "190" -> deadline 2033-12-31,
      // a 7.8-year window. The deadline must depend only on the day COUNT.
      const grant = terminatedGrant({ terminationDate: '2026-03-01T00:00:00.000Z' });

      // 2026-03-01 + 90 days = 2026-05-30.
      expect(
        equityGrantService.validateExercise(grant, 1000, new Date('2026-05-29T00:00:00.000Z')).errors
      ).not.toContain(windowError);
      expect(
        equityGrantService.validateExercise(grant, 1000, new Date('2026-05-31T00:00:00.000Z')).errors
      ).toContain(windowError);
      // And emphatically not open until 2033.
      expect(
        equityGrantService.validateExercise(grant, 1000, new Date('2030-01-01T00:00:00.000Z')).errors
      ).toContain(windowError);
    });
  });

  describe('a genuine zero-day window, which `|| 90` treated as absent', () => {
    it('expires immediately at termination when the window is 0 days', () => {
      // Two of this service's own templates set 0 (equityGrantService.js:48,
      // :70), so this is a real configuration rather than a hypothetical.
      const grant = terminatedGrant({ postTerminationExercisePeriodDays: '0' });

      const result = equityGrantService.validateExercise(
        grant, 1000, new Date('2026-03-11T00:00:00.000Z')
      );

      // `'0'` is truthy, so it passed the `||` and then concatenated to "100",
      // leaving the grant exercisable until 2026-05-30.
      expect(result.errors).toContain(windowError);
    });

    it('treats numeric 0 the same as string 0', () => {
      const grant = terminatedGrant({ postTerminationExercisePeriodDays: 0 });

      expect(
        equityGrantService.validateExercise(grant, 1000, new Date('2026-03-11T00:00:00.000Z')).errors
      ).toContain(windowError);
    });

    it('allows an exercise ON the termination date with a 0-day window', () => {
      // 0 days means the deadline IS the termination moment, so exercising at
      // that instant is still permitted. Off-by-one in the other direction.
      const grant = terminatedGrant({ postTerminationExercisePeriodDays: '0' });

      expect(
        equityGrantService.validateExercise(grant, 1000, new Date('2026-03-10T00:00:00.000Z')).errors
      ).not.toContain(windowError);
    });
  });

  describe('an absent day-count falls back to 90, not to 0', () => {
    /**
     * This is the #1973 trap and the reason the fallback cannot be
     * `numericField(x, 90)` alone: `Number(null)` is 0 and FINITE, so
     * numericField's fallback never fires and an absent field would collapse to
     * a 0-day window — closing the window at termination for every grant whose
     * row omits the field. That is a worse bug than the one being fixed,
     * because it REFUSES legitimate exercises.
     *
     * 0 is also the legitimate stored value, so absence and zero genuinely have
     * to be distinguished rather than conflated by either `||` or numericField.
     */
    for (const [label, value] of [
      ['undefined', undefined],
      ['absent', Symbol.for('omit')],
      ['null', null],
      ['empty string', ''],
      ['non-numeric text', 'ninety'],
      ['NaN', NaN]
    ]) {
      it(`falls back to the 90-day default when the field is ${label}`, () => {
        const overrides = value === Symbol.for('omit')
          ? {}
          : { postTerminationExercisePeriodDays: value };
        const grant = terminatedGrant(overrides);
        if (value === Symbol.for('omit')) delete grant.postTerminationExercisePeriodDays;

        // Inside a 90-day window -> allowed.
        expect(
          equityGrantService.validateExercise(grant, 1000, new Date('2026-06-07T00:00:00.000Z')).errors
        ).not.toContain(windowError);
        // Outside it -> refused.
        expect(
          equityGrantService.validateExercise(grant, 1000, new Date('2026-06-09T00:00:00.000Z')).errors
        ).toContain(windowError);
      });
    }
  });

  describe('unrelated behaviour is unchanged', () => {
    it('does not apply a window to a grant with no termination date', () => {
      const grant = terminatedGrant();
      delete grant.terminationDate;

      expect(
        equityGrantService.validateExercise(grant, 1000, new Date('2030-01-01T00:00:00.000Z')).errors
      ).not.toContain(windowError);
    });

    it('still reports expiration separately from the termination window', () => {
      const grant = terminatedGrant({ expirationDate: '2026-04-01T00:00:00.000Z' });

      const result = equityGrantService.validateExercise(
        grant, 1000, new Date('2026-05-01T00:00:00.000Z')
      );

      // Expired, but still inside the 90-day post-termination window — the two
      // checks are independent and must stay so.
      expect(result.errors).toContain('Grant has expired');
      expect(result.errors).not.toContain(windowError);
    });

    it('still refuses a non-numeric share request (#1816 regression)', () => {
      const result = equityGrantService.validateExercise(
        terminatedGrant(), 'abc', new Date('2026-04-01T00:00:00.000Z')
      );

      expect(result.valid).toBe(false);
    });
  });
});
