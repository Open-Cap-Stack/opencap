'use strict';

/**
 * Issue #2128 — `VestingSchedule.beforeCreate` PERSISTS corrupt cliff and
 * vesting-end dates when the period arrives as a string.
 *
 * `models/VestingSchedule.js:138` and `:146`:
 *
 *     cliffDate.setMonth(cliffDate.getMonth() + (data.cliffPeriodMonths || 12));
 *     endDate.setMonth(endDate.getMonth() + (data.vestingPeriodMonths || 48));
 *
 * `:57-58` declare both `{ type: 'number' }` with non-zero defaults, but the
 * `|| N` guards ABSENCE, not type, and the ZeroDB base model enforces neither
 * declared types nor defaults (#1189). `createVestingSchedule` spreads
 * `...req.body` raw (`controllers/vestingScheduleController.js:136-143`), so a
 * JSON client sending `"cliffPeriodMonths": "12"` reaches `beforeCreate`
 * verbatim — and `setMonth` ACCEPTS the concatenated numeric string as a month
 * offset.
 *
 * MEASURED — standard 1-year cliff, 4-year vest:
 *
 *   start       getMonth  cliffDate stored  correct     endDate stored  correct
 *   2026-01-15  0         2027-01-15        2027-01-15  2030-01-15      2030-01-15  OK
 *   2026-03-15  2         2043-09-15        2027-03-15  2046-09-15      2030-03-15  WRONG
 *   2026-06-15  5         2068-09-15        2027-06-15  2071-09-15      2030-06-15  WRONG
 *   2026-11-15  10        2110-05-14        2027-11-15  2113-05-14      2030-11-15  WRONG
 *
 * JANUARY STARTS ARE ACCIDENTALLY CORRECT, because `getMonth()` is 0 and
 * `0 + '12'` is `'012'`, which parses back to 12. That is almost certainly why
 * this survived: anyone testing with a Jan 1 start sees the right answer. The
 * error is a function of the start MONTH, so it is not a constant offset either
 * — the same camouflage as #2113.
 *
 * WHY THIS IS WORSE THAN THE USUAL INSTANCE OF THIS FAMILY. These values are
 * WRITTEN TO THE DATABASE, not computed per response. No employee on an
 * affected schedule ever reaches cliff, and the corrupt `vestingEndDate` feeds
 * the vesting forecast and report event generation. Fixing the model stops new
 * corruption and does NOT repair existing rows — see the issue.
 *
 * DISTINCT FROM #2117, which fixed the same two fields on the READ side in
 * `vestingCalculatorService.withNumericPeriods`. That makes the calculator
 * robust against whatever is stored; this determines what gets stored. Neither
 * fixes the other.
 */

const zerodbService = require('../../services/zerodbService');

jest.mock('../../services/zerodbService');

const VestingSchedule = require('../../models/VestingSchedule');

const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

/** The payload shape `createVestingSchedule` hands to the model. */
const payload = (overrides = {}) => ({
  scheduleId: 'VS-TEST',
  companyId: 'COMP-1',
  stakeholderId: 'SH-1',
  totalShares: 100000,
  vestingStartDate: '2026-11-15T00:00:00.000Z',
  vestingFrequency: 'monthly',
  cliffPeriodMonths: '12',
  vestingPeriodMonths: '48',
  status: 'active',
  ...overrides
});

/** Months between two ISO dates, rounded — the unit the periods are expressed in. */
const monthsBetween = (fromIso, toIso) => {
  const a = new Date(fromIso);
  const b = new Date(toIso);
  return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
};

describe('#2128 VestingSchedule stores dates computed from numbers', () => {
  let written;

  beforeEach(() => {
    jest.clearAllMocks();
    written = undefined;
    // Capture the row the model hands the storage layer. Asserting on what is
    // WRITTEN is the whole point — these dates are persisted, not computed per
    // response, so a test against a return value would miss the harm.
    zerodbService.insertRow = jest.fn((table, row) => {
      written = row;
      return Promise.resolve({ row_id: 'row_1', row_data: row });
    });
    zerodbService.initialized = true;
  });

  /** Run the real create path and return the row it tried to persist. */
  const storedRow = async (data) => {
    await VestingSchedule.create({ ...data });
    expect(written).toBeDefined();
    return written;
  };

  it('writes through a path this test actually exercises', async () => {
    // Guard against the test silently measuring nothing — the #1930 lesson
    // about a harness that cannot fail. If the write path changes shape, this
    // fails loudly instead of every assertion below passing vacuously.
    const row = await storedRow(payload());
    expect(row.cliffDate).toBeDefined();
    expect(row.vestingEndDate).toBeDefined();
  });

  describe('string periods, which is what a JSON client sends', () => {
    // Every month of the year: the defect is month-dependent, so a single
    // fixture proves almost nothing. January is the accidental pass.
    const starts = [
      '2026-01-15', '2026-02-15', '2026-03-15', '2026-04-15',
      '2026-05-15', '2026-06-15', '2026-07-15', '2026-08-15',
      '2026-09-15', '2026-10-15', '2026-11-15', '2026-12-15'
    ];

    for (const start of starts) {
      it(`puts the cliff 12 months after a ${start} start`, async () => {
        const row = await storedRow(payload({
          vestingStartDate: `${start}T00:00:00.000Z`,
          cliffPeriodMonths: '12'
        }));

        expect(monthsBetween(row.vestingStartDate, row.cliffDate)).toBe(12);
      });

      it(`puts vesting end 48 months after a ${start} start`, async () => {
        const row = await storedRow(payload({
          vestingStartDate: `${start}T00:00:00.000Z`,
          vestingPeriodMonths: '48'
        }));

        expect(monthsBetween(row.vestingStartDate, row.vestingEndDate)).toBe(48);
      });
    }

    it('never stores a cliff decades out, the measured symptom', async () => {
      // 2026-11-15 stored 2110-05-14 — 84 years. Asserted as an absolute bound
      // as well as the exact month count above, because this is the shape that
      // would show up in a production row and the one worth naming.
      const row = await storedRow(payload({ vestingStartDate: '2026-11-15T00:00:00.000Z' }));

      const cliffYears = (new Date(row.cliffDate) - new Date(row.vestingStartDate)) / YEAR_MS;
      const endYears = (new Date(row.vestingEndDate) - new Date(row.vestingStartDate)) / YEAR_MS;

      expect(cliffYears).toBeLessThan(3);
      expect(endYears).toBeLessThan(10);
      expect(new Date(row.cliffDate).getUTCFullYear()).toBe(2027);
      expect(new Date(row.vestingEndDate).getUTCFullYear()).toBe(2030);
    });
  });

  describe('numeric periods keep working', () => {
    it('is a no-op for an already-numeric period', async () => {
      // Which is what every pre-existing fixture uses, and the reason this was
      // invisible to them.
      const row = await storedRow(payload({
        vestingStartDate: '2026-11-15T00:00:00.000Z',
        cliffPeriodMonths: 12,
        vestingPeriodMonths: 48
      }));

      expect(monthsBetween(row.vestingStartDate, row.cliffDate)).toBe(12);
      expect(monthsBetween(row.vestingStartDate, row.vestingEndDate)).toBe(48);
    });

    it('honours a non-default numeric period', async () => {
      const row = await storedRow(payload({
        vestingStartDate: '2026-11-15T00:00:00.000Z',
        cliffPeriodMonths: 24,
        vestingPeriodMonths: 36
      }));

      expect(monthsBetween(row.vestingStartDate, row.cliffDate)).toBe(24);
      expect(monthsBetween(row.vestingStartDate, row.vestingEndDate)).toBe(36);
    });

    it('honours a non-default STRING period', async () => {
      const row = await storedRow(payload({
        vestingStartDate: '2026-11-15T00:00:00.000Z',
        cliffPeriodMonths: '24',
        vestingPeriodMonths: '36'
      }));

      expect(monthsBetween(row.vestingStartDate, row.cliffDate)).toBe(24);
      expect(monthsBetween(row.vestingStartDate, row.vestingEndDate)).toBe(36);
    });
  });

  describe('a zero cliff means "no cliff", per #2117', () => {
    it('sets cliffDate to the vesting start for a numeric 0', async () => {
      const row = await storedRow(payload({
        vestingStartDate: '2026-11-15T00:00:00.000Z',
        cliffPeriodMonths: 0
      }));

      expect(new Date(row.cliffDate).toISOString()).toBe(
        new Date(row.vestingStartDate).toISOString()
      );
    });

    it('sets cliffDate to the vesting start for a STRING 0', async () => {
      // `if (data.cliffPeriodMonths > 0)` is itself a string comparison today:
      // `'0' > 0` is false, so a string zero took the no-cliff branch BY
      // ACCIDENT. The coercion makes that correct by construction rather than
      // by luck, and this pins it either way.
      const row = await storedRow(payload({
        vestingStartDate: '2026-11-15T00:00:00.000Z',
        cliffPeriodMonths: '0'
      }));

      expect(new Date(row.cliffDate).toISOString()).toBe(
        new Date(row.vestingStartDate).toISOString()
      );
    });
  });

  describe('absent periods take the documented defaults', () => {
    for (const [label, value] of [['undefined', undefined], ['null', null], ['empty string', '']]) {
      it(`defaults the vesting period to 48 months when ${label}`, async () => {
        // The #1973 trap in reverse: the fix must not let an absent period
        // become 0, which would set vestingEndDate equal to the start and mark
        // every grant instantly fully vested.
        const p = payload({ vestingStartDate: '2026-11-15T00:00:00.000Z' });
        if (value === undefined) delete p.vestingPeriodMonths;
        else p.vestingPeriodMonths = value;

        const row = await storedRow(p);

        expect(monthsBetween(row.vestingStartDate, row.vestingEndDate)).toBe(48);
      });
    }

    it('never stores a vestingEndDate equal to the start', async () => {
      const p = payload({ vestingStartDate: '2026-11-15T00:00:00.000Z' });
      delete p.vestingPeriodMonths;

      const row = await storedRow(p);

      expect(new Date(row.vestingEndDate).getTime())
        .toBeGreaterThan(new Date(row.vestingStartDate).getTime());
    });
  });

  it('defaults an ABSENT cliff to exactly 12 months', async () => {
    // The cliff default constant is observable ONLY when the field is
    // `undefined` — null/''/[] all coerce to 0, which legitimately means "no
    // cliff" whatever the stated fallback is. A mutant changing 12 to 6
    // survived until this test existed.
    const p = payload({ vestingStartDate: '2026-11-15T00:00:00.000Z' });
    delete p.cliffPeriodMonths;

    const row = await storedRow(p);

    expect(monthsBetween(row.vestingStartDate, row.cliffDate)).toBe(12);
    expect(new Date(row.cliffDate).getUTCFullYear()).toBe(2027);
  });

  it('decides the no-cliff branch on the COERCED value, not the raw field', async () => {
    // `if (data.cliffPeriodMonths > 0)` was a comparison against the raw field,
    // and reverting to it survived every fixture above — because JS coerces
    // numeric strings for `>`, so '12' > 0 and '0' > 0 are both already right.
    // My first attempt at a discriminator ('+12') was wrong for exactly that
    // reason, and I measured rather than assumed before settling on this one.
    //
    // The values that actually separate the two guards are the ones where
    // Number() is NaN — so the declared default applies and the branch should
    // be taken — while the raw comparison is false and it would not be:
    //
    //            Number(x)   coerced > 0   raw x > 0
    //   undefined  NaN -> 12   true          false
    //   'abc'      NaN -> 12   true          false
    //
    // An unreadable cliff must fall back to the declared 12-month default, not
    // silently become "no cliff" — that would vest shares immediately that the
    // grant intends to withhold, which is the costlier direction to be wrong in.
    const row = await storedRow(payload({
      vestingStartDate: '2026-11-15T00:00:00.000Z',
      cliffPeriodMonths: 'abc'
    }));

    expect(monthsBetween(row.vestingStartDate, row.cliffDate)).toBe(12);
    expect(new Date(row.cliffDate).toISOString())
      .not.toBe(new Date(row.vestingStartDate).toISOString());
  });

  it('stores nothing when there is no vesting start date', async () => {
    const p = payload();
    delete p.vestingStartDate;

    const row = await storedRow(p);

    expect(row.cliffDate).toBeUndefined();
    expect(row.vestingEndDate).toBeUndefined();
  });
});
