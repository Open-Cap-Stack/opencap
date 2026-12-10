/**
 * grantVestingService unit tests — Issue #2270
 *
 * Covers: pre-cliff (0%), at-cliff, mid-vesting straight-line, post-end (100%),
 * the live 36/48 example (~75%, 6000 of 8000), both grant field shapes, and the
 * UTC date-only off-by-one across a month boundary.
 */
process.env.SKIP_DB_SETUP = 'true';

const {
  computeGrantVesting,
  _toYMD,
  _monthsBetweenYMD,
  _normalizeVestingInputs
} = require('../../../services/grantVestingService');

describe('grantVestingService', () => {
  describe('_toYMD (UTC date-only safety)', () => {
    it('reads a date-only string by its written calendar day, with no TZ shift', () => {
      // The historic bug: new Date('2023-12-01').getDate() is 30 (Nov) on a
      // UTC-negative host. Parsing the string text must give Dec 1 regardless.
      expect(_toYMD('2023-12-01')).toEqual({ y: 2023, m: 12, d: 1 });
    });

    it('ignores a trailing time component on a date string', () => {
      expect(_toYMD('2024-06-15T00:00:00.000Z')).toEqual({ y: 2024, m: 6, d: 15 });
    });

    it('reads a Date instance via its UTC components', () => {
      expect(_toYMD(new Date('2024-01-15'))).toEqual({ y: 2024, m: 1, d: 15 });
    });

    it('returns null for empty/invalid input', () => {
      expect(_toYMD('')).toBeNull();
      expect(_toYMD(null)).toBeNull();
      expect(_toYMD('not-a-date')).toBeNull();
    });
  });

  describe('_monthsBetweenYMD', () => {
    it('counts whole months, completing a month on the day-of-month', () => {
      expect(_monthsBetweenYMD({ y: 2023, m: 12, d: 1 }, { y: 2026, m: 12, d: 1 })).toBe(36);
      expect(_monthsBetweenYMD({ y: 2024, m: 1, d: 15 }, { y: 2026, m: 1, d: 15 })).toBe(24);
    });

    it('does not count a month until the day-of-month is reached', () => {
      expect(_monthsBetweenYMD({ y: 2024, m: 1, d: 15 }, { y: 2024, m: 2, d: 14 })).toBe(0);
      expect(_monthsBetweenYMD({ y: 2024, m: 1, d: 15 }, { y: 2024, m: 2, d: 15 })).toBe(1);
    });

    it('clamps negative spans to 0', () => {
      expect(_monthsBetweenYMD({ y: 2026, m: 1, d: 1 }, { y: 2024, m: 1, d: 1 })).toBe(0);
    });
  });

  describe('_normalizeVestingInputs', () => {
    it('reads top-level cliff/vestingDuration with a string vestingSchedule label', () => {
      const grant = {
        grantDate: '2023-12-01',
        cliff: 12,
        vestingDuration: 48,
        numberOfShares: 8000,
        vestingSchedule: '4yr-1yr-cliff'
      };
      const n = _normalizeVestingInputs(grant);
      expect(n.cliffMonths).toBe(12);
      expect(n.durationMonths).toBe(48);
      expect(n.numberOfShares).toBe(8000);
      expect(n.startYMD).toEqual({ y: 2023, m: 12, d: 1 });
    });

    it('reads a nested vestingSchedule object (cliffMonths/durationMonths)', () => {
      const grant = {
        grantDate: '2026-01-15',
        numberOfShares: 10000,
        vestingSchedule: { type: '4yr-1yr-cliff', cliffMonths: 12, durationMonths: 48 }
      };
      const n = _normalizeVestingInputs(grant);
      expect(n.cliffMonths).toBe(12);
      expect(n.durationMonths).toBe(48);
    });

    it('coerces ZeroDB string numerics', () => {
      const n = _normalizeVestingInputs({
        grantDate: '2023-12-01', cliff: '12', vestingDuration: '48', numberOfShares: '8000'
      });
      expect(n.cliffMonths).toBe(12);
      expect(n.durationMonths).toBe(48);
      expect(n.numberOfShares).toBe(8000);
    });

    it('floors an absent/zero duration to 48 (divisor must not be 0)', () => {
      expect(_normalizeVestingInputs({ grantDate: '2024-01-01' }).durationMonths).toBe(48);
      expect(_normalizeVestingInputs({ grantDate: '2024-01-01', vestingDuration: 0 }).durationMonths).toBe(48);
    });
  });

  describe('computeGrantVesting', () => {
    const baseGrant = {
      grantDate: '2024-01-01',
      cliff: 12,
      vestingDuration: 48,
      numberOfShares: 48000,
      vestingSchedule: '4yr-1yr-cliff'
    };

    it('reports 0 vested before the cliff', () => {
      const r = computeGrantVesting(baseGrant, new Date('2024-07-01T12:00:00Z'));
      expect(r.vestedShares).toBe(0);
      expect(r.vestedPercentage).toBe(0);
      expect(r.unvestedShares).toBe(48000);
      expect(r.monthsElapsed).toBe(6);
      expect(r.cliffReached).toBe(false);
    });

    it('vests the cliff portion exactly at the cliff (12/48 = 25%)', () => {
      const r = computeGrantVesting(baseGrant, new Date('2025-01-01T12:00:00Z'));
      expect(r.monthsElapsed).toBe(12);
      expect(r.vestedPercentage).toBe(25);
      expect(r.vestedShares).toBe(12000);
      expect(r.unvestedShares).toBe(36000);
      expect(r.cliffReached).toBe(true);
    });

    it('vests straight-line monthly after the cliff (24/48 = 50%)', () => {
      const r = computeGrantVesting(baseGrant, new Date('2026-01-01T12:00:00Z'));
      expect(r.monthsElapsed).toBe(24);
      expect(r.vestedPercentage).toBe(50);
      expect(r.vestedShares).toBe(24000);
    });

    it('reports 100% at/after the end date', () => {
      const r = computeGrantVesting(baseGrant, new Date('2028-01-01T12:00:00Z'));
      expect(r.monthsElapsed).toBe(48);
      expect(r.vestedPercentage).toBe(100);
      expect(r.vestedShares).toBe(48000);
      expect(r.unvestedShares).toBe(0);
    });

    it('matches the live 36/48 example: ~75%, 6000 of 8000', () => {
      const grant = {
        grantDate: '2023-12-01',
        cliff: 12,
        vestingDuration: 48,
        numberOfShares: 8000,
        vestingSchedule: '4yr-1yr-cliff'
      };
      // 36 months after 2023-12-01 is 2026-12-01; any day on/after the 1st.
      const r = computeGrantVesting(grant, new Date('2026-12-10T12:00:00Z'));
      expect(r.monthsElapsed).toBe(36);
      expect(r.vestedPercentage).toBe(75);
      expect(r.vestedShares).toBe(6000);
      expect(r.unvestedShares).toBe(2000);
      expect(r.cliffReached).toBe(true);
    });

    it('is timezone-invariant for a date-only grant across a month boundary', () => {
      // Grant on the 1st; reference on the 1st exactly 36 months later. A local
      // -getter implementation on a UTC-negative host would read the start as
      // the prior month's last day and under-count by a month. The Y/M/D math
      // must give exactly 36 whatever the host TZ.
      const grant = { grantDate: '2023-12-01', cliff: 12, vestingDuration: 48, numberOfShares: 8000 };
      const r = computeGrantVesting(grant, '2026-12-01');
      expect(r.monthsElapsed).toBe(36);
      expect(r.vestedShares).toBe(6000);
    });

    it('handles the nested-object schedule shape', () => {
      const grant = {
        grantDate: '2024-01-01',
        numberOfShares: 48000,
        vestingSchedule: { type: '4yr-1yr-cliff', cliffMonths: 12, durationMonths: 48 }
      };
      const r = computeGrantVesting(grant, new Date('2026-01-01T12:00:00Z'));
      expect(r.vestedPercentage).toBe(50);
      expect(r.vestedShares).toBe(24000);
    });

    it('never returns null/NaN fields even with a string vestingSchedule and no start', () => {
      const grant = { cliff: 12, vestingDuration: 48, numberOfShares: 8000, vestingSchedule: '4yr-1yr-cliff' };
      const r = computeGrantVesting(grant, new Date('2026-12-10T12:00:00Z'));
      for (const k of ['vestedShares', 'vestedPercentage', 'unvestedShares', 'monthsElapsed']) {
        expect(r[k]).not.toBeNull();
        expect(Number.isNaN(r[k])).toBe(false);
      }
    });

    it('respects a zero cliff (no cliff) — vests from month one', () => {
      const grant = { grantDate: '2024-01-01', cliff: 0, vestingDuration: 48, numberOfShares: 48000 };
      const r = computeGrantVesting(grant, new Date('2024-07-01T12:00:00Z'));
      expect(r.cliffReached).toBe(true);
      expect(r.vestedShares).toBe(6000); // 6/48
    });

    it('rounds down to the last completed quarter for quarterly vesting', () => {
      const grant = {
        grantDate: '2024-01-01', cliff: 12, vestingDuration: 48,
        numberOfShares: 48000, vestingFrequency: 'quarterly'
      };
      // 14 months -> last completed quarter boundary is 12 -> 12/48 = 25%.
      const r = computeGrantVesting(grant, new Date('2025-03-01T12:00:00Z'));
      expect(r.monthsElapsed).toBe(14);
      expect(r.vestedShares).toBe(12000);
      expect(r.vestedPercentage).toBe(25);
    });

    it('rounds down to the last completed year for annual vesting', () => {
      const grant = {
        grantDate: '2024-01-01', cliff: 12, vestingDuration: 48,
        numberOfShares: 48000, vestingFrequency: 'annually'
      };
      // 30 months -> last completed year is 24 -> 24/48 = 50%.
      const r = computeGrantVesting(grant, new Date('2026-07-01T12:00:00Z'));
      expect(r.monthsElapsed).toBe(30);
      expect(r.vestedShares).toBe(24000);
      expect(r.vestedPercentage).toBe(50);
    });

    it('returns a safe zero result when no start date can be parsed', () => {
      const r = computeGrantVesting(
        { cliff: 12, vestingDuration: 48, numberOfShares: 8000 },
        new Date('2026-12-10T12:00:00Z')
      );
      expect(r.vestedShares).toBe(0);
      expect(r.vestedPercentage).toBe(0);
      expect(r.unvestedShares).toBe(8000);
      expect(r.monthsElapsed).toBe(0);
      expect(r.cliffReached).toBe(false);
    });
  });
});
