'use strict';

/**
 * Refs #1973 — pins `numericField`'s REAL fallback behaviour, and pins the
 * docblock to match it.
 *
 * `utils/numericField.js`'s docblock previously said the finite check
 * "collapses `undefined`/`null`/`''`/`NaN`/`Infinity` to the fallback". Three
 * of those five do not:
 *
 *     numericField(undefined, 99)  ->  99     Number(undefined) is NaN
 *     numericField(NaN,       99)  ->  99     not finite
 *     numericField(Infinity,  99)  ->  99     not finite
 *     numericField(null,      99)  ->   0     Number(null) is 0, WHICH IS FINITE
 *     numericField('',        99)  ->   0     Number('')   is 0, WHICH IS FINITE
 *     numericField([],        99)  ->   0     Number([])   is 0, WHICH IS FINITE
 *
 * That line reads as a promise that `numericField(x, 48)` means "absent means
 * 48". It does not, and #1973 catalogues five instances where a caller believed
 * it did. #2117 is the sharpest: the calling file quoted this reasoning
 * CORRECTLY and still had the bug 30 lines below the quote, which is strong
 * evidence that the prose — not the caller's care — was the problem.
 *
 * THIS SUITE DOES NOT ASSERT WHAT THE BEHAVIOUR SHOULD BE. Whether
 * `null`/`''`/`[]` ought to reach the fallback is #1973's open decision, and
 * changing it would alter ~every call site in the repo. These tests pin what
 * the code DOES, so that:
 *
 *   1. the documented table cannot silently stop being true, and
 *   2. when #1973 is decided, the tests that must change are visible in one
 *      place rather than spread across the ~40 suites that call this helper.
 *
 * If #1973 resolves toward "absent means the fallback", this file is the one to
 * update, and the docblock section it mirrors is named in each test.
 */

const fs = require('fs');
const path = require('path');

const { numericField } = require('../../utils/numericField');

const SOURCE = path.join(__dirname, '..', '..', 'utils', 'numericField.js');

describe('#1973 numericField fallback behaviour, as documented', () => {
  describe('values that DO reach the fallback — Number() is not finite', () => {
    for (const [label, value] of [
      ['undefined', undefined],
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['-Infinity', -Infinity],
      ['a non-numeric string', 'ninety'],
      ['a string with trailing garbage', '1e5abc'],
      ['an object', {}],
      ['a multi-element array', [1, 2]]
    ]) {
      it(`returns the fallback for ${label}`, () => {
        expect(numericField(value, 99)).toBe(99);
      });
    }

    it('returns 0 for a non-finite value when no fallback is given', () => {
      expect(numericField(undefined)).toBe(0);
      expect(numericField(NaN)).toBe(0);
    });

    it('honours an explicit undefined fallback — the arguments.length contract', () => {
      // The docblock's "THE FALLBACK IS NOT A DEFAULT PARAMETER" section. Were
      // this written `(value, fallback = 0)`, an explicit `undefined` would
      // silently become 0 — which #1779 records as a $0 MFN cap for a company
      // whose SAFEs simply have no caps.
      expect(numericField(undefined, undefined)).toBeUndefined();
      expect(numericField('ninety', undefined)).toBeUndefined();
      expect(numericField(undefined, null)).toBeNull();
    });
  });

  describe('values that do NOT reach the fallback — Number() is a finite 0', () => {
    // The corrected half of the docblock. These are the #1973 trap.
    for (const [label, value] of [
      ['null', null],
      ['an empty string', ''],
      ['an empty array', []],
      ['a whitespace string', '   '],
      ['false', false]
    ]) {
      it(`returns 0, NOT the fallback, for ${label}`, () => {
        expect(numericField(value, 99)).toBe(0);
        expect(numericField(value, 99)).not.toBe(99);
      });
    }

    it('is why `numericField(x, 48)` cannot express "absent means 48"', () => {
      // The concrete shape from #2117: a stored null vesting period became a
      // 0-month period, which divides by zero.
      expect(numericField(null, 48)).toBe(0);
      // The two idioms that DO work, and when each applies.
      expect(numericField(null, 48) || 48).toBe(48);
      const presenceChecked = (v, d) => {
        const n = Number(v);
        return v !== undefined && v !== null && v !== '' && Number.isFinite(n) ? n : d;
      };
      expect(presenceChecked(null, 48)).toBe(48);
      // And the difference between them: the floor destroys a legitimate 0,
      // the presence check keeps it. #2113 needed the second for exactly this.
      expect(numericField(0, 48) || 48).toBe(48);
      expect(presenceChecked(0, 48)).toBe(0);
    });
  });

  describe('genuine numbers pass through unchanged', () => {
    for (const [label, value, expected] of [
      ['a number', 1234, 1234],
      ['a numeric string', '1234', 1234],
      ['zero', 0, 0],
      ['a string zero', '0', 0],
      ['a negative', -5, -5],
      ['a negative string', '-5', -5],
      ['a decimal string', '1.5', 1.5],
      ['an exponent string', '1e3', 1000],
      ['a single-element array', [7], 7]
    ]) {
      it(`returns ${label} as ${expected}`, () => {
        expect(numericField(value, 99)).toBe(expected);
      });
    }
  });

  describe('the docblock matches the implementation', () => {
    const src = fs.readFileSync(SOURCE, 'utf8');

    it('no longer claims null or empty string reach the fallback', () => {
      // The exact wording that was wrong. Pinned as an absence so the sentence
      // cannot come back — it is the one most likely to be "restored" by
      // someone simplifying the comment.
      expect(src).not.toMatch(/collapses\s+`undefined`\/`null`\/`''`/);
    });

    it('states that null, empty string and empty array return 0', () => {
      expect(src).toMatch(/WHICH ABSENT VALUES REACH THE FALLBACK/);
      expect(src).toMatch(/numericField\(null,\s+99\)\s+->\s+0/);
      expect(src).toMatch(/do NOT reach the fallback/);
    });

    it('names #1973 as the open decision rather than implying a fix', () => {
      // The semantics are deliberately unchanged here; the comment must say so,
      // otherwise the next reader assumes the trap was closed.
      expect(src).toMatch(/SEMANTICS ARE NOT CHANGED HERE/);
      expect(src).toMatch(/#1973/);
    });

    it('still documents the arguments.length contract', () => {
      // Must-not-regress: that section explains a real past bug (#1779) and is
      // the reason the signature is not `(value, fallback = 0)`.
      expect(src).toMatch(/THE FALLBACK IS NOT A DEFAULT PARAMETER/);
      expect(src).toMatch(/arguments\.length/);
    });
  });
});
