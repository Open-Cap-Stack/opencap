'use strict';

/**
 * Issue #1942: unit coverage for the shared share-reading helper.
 *
 * The behaviours below are not incidental — each one is a bug this repo has
 * actually paid for, so they are pinned here rather than left to the callers:
 *
 *   - a stored 0 must NOT fall through to the next alias (exportController's
 *     own reasoning: "holds zero shares" and "field absent" are different
 *     facts on a cap table);
 *   - a string must coerce (#1220: ZeroDB returns numerics as strings, and
 *     `'500000' > '2000000'` is true lexicographically);
 *   - the declared name must win over a legacy spelling;
 *   - `ownershipPercentage` is the ONLY way to get a percentage, because
 *     #1942's root defect was one field read as a count in one place and as a
 *     percent in another.
 */

const {
  GRANTED_SHARE_ALIASES,
  sharesHeld,
  totalShares,
  ownershipPercentage,
} = require('../../../utils/stakeholderShares');

describe('#1942 utils/stakeholderShares', () => {
  describe('sharesHeld', () => {
    it('reads the declared totalGrantedShares', () => {
      expect(sharesHeld({ totalGrantedShares: 4000000 })).toBe(4000000);
    });

    it('coerces a ZeroDB string', () => {
      expect(sharesHeld({ totalGrantedShares: '4000000' })).toBe(4000000);
    });

    it('prefers the declared name over a legacy spelling', () => {
      // A row carrying both must answer with the authoritative field.
      expect(sharesHeld({ totalGrantedShares: 100, sharesHeld: 999 })).toBe(100);
    });

    it.each(['sharesHeld', 'currentSharesHeld', 'shares'])(
      'falls back to the legacy %s when the declared field is absent',
      (alias) => {
        expect(sharesHeld({ [alias]: 250 })).toBe(250);
      }
    );

    it('treats a stored 0 as authoritative, not as absent', () => {
      // THE ONE THAT MATTERS. If 0 fell through, a holder of genuinely zero
      // shares would report a legacy alias's stale number instead.
      expect(sharesHeld({ totalGrantedShares: 0, sharesHeld: 999 })).toBe(0);
    });

    it('treats a stored "0" string as authoritative too', () => {
      expect(sharesHeld({ totalGrantedShares: '0', sharesHeld: 999 })).toBe(0);
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['empty string', ''],
    ])('skips an absent (%s) alias and tries the next', (_l, v) => {
      expect(sharesHeld({ totalGrantedShares: v, sharesHeld: 777 })).toBe(777);
    });

    it('treats a non-numeric value as absent rather than 0', () => {
      // numericField(x, undefined), not numericField(x, 0): a corrupt value
      // must not mask a good legacy one.
      expect(sharesHeld({ totalGrantedShares: 'abc', sharesHeld: 500 })).toBe(500);
    });

    it('returns 0 when no alias carries a number', () => {
      expect(sharesHeld({ name: 'No Equity' })).toBe(0);
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['a string', 'nope'],
      ['a number', 42],
    ])('returns 0 for %s instead of throwing', (_l, row) => {
      expect(sharesHeld(row)).toBe(0);
    });

    it('declares the aliases with the authoritative name first', () => {
      expect(GRANTED_SHARE_ALIASES[0]).toBe('totalGrantedShares');
    });
  });

  describe('totalShares', () => {
    it('sums arithmetically across rows', () => {
      expect(totalShares([
        { totalGrantedShares: 4000000 },
        { totalGrantedShares: 1000000 },
        { totalGrantedShares: 50000 },
      ])).toBe(5050000);
    });

    it('sums strings arithmetically rather than concatenating', () => {
      // #1784/#1811: `0 + '4000000' + '1000000'` is '040000001000000'.
      expect(totalShares([
        { totalGrantedShares: '4000000' },
        { totalGrantedShares: '1000000' },
      ])).toBe(5000000);
      expect(typeof totalShares([{ totalGrantedShares: '1' }])).toBe('number');
    });

    it('returns 0 for an empty list', () => {
      expect(totalShares([])).toBe(0);
    });

    it.each([['null', null], ['undefined', undefined], ['an object', {}]])(
      'returns 0 for %s instead of throwing', (_l, v) => {
        expect(totalShares(v)).toBe(0);
      }
    );
  });

  describe('ownershipPercentage', () => {
    it('converts a share count to a percentage of the total', () => {
      expect(ownershipPercentage({ totalGrantedShares: 4000000 }, 5050000))
        .toBeCloseTo(79.2079, 4);
    });

    it('returns 100 for a sole holder', () => {
      expect(ownershipPercentage({ totalGrantedShares: 500 }, 500)).toBe(100);
    });

    it('returns 0 rather than NaN or Infinity when the total is 0', () => {
      // A company with no granted shares reports 0%, not a division blow-up.
      const pct = ownershipPercentage({ totalGrantedShares: 0 }, 0);
      expect(pct).toBe(0);
      expect(Number.isFinite(pct)).toBe(true);
    });

    it('coerces a string total', () => {
      expect(ownershipPercentage({ totalGrantedShares: '250' }, '1000')).toBe(25);
    });

    it('does not treat a share count as if it were already a percentage', () => {
      // #1942's root defect: 81 shares of millions is ~0%, not 81%.
      expect(ownershipPercentage({ totalGrantedShares: 81 }, 4000081))
        .toBeLessThan(1);
    });
  });
});
