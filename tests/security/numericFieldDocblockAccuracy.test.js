'use strict';

/**
 * Issue #1973 — `numericField`'s fallback contract, and the docblock that
 * describes it.
 *
 * HISTORY. Until #1973 was decided, the fallback fired only when
 * `Number(value)` was NON-finite, so `null`, `''` and `[]` — which `Number()`
 * maps to a finite 0 — returned 0 instead of the fallback:
 *
 *     numericField(null, 48)  ->  0     (callers expected 48)
 *
 * #1973 catalogued six-plus callers who wrote `numericField(x, N)` believing it
 * meant "absent means N", and four different workarounds. #2134 made the
 * docblock honest about that and pinned the old behaviour here, saying this
 * file is the one to update when the decision lands.
 *
 * THE DECISION: option B. An ABSENT value — `undefined`, `null`, an empty or
 * whitespace-only string, an empty array — now returns the fallback. `0` and
 * `'0'` are values, not absences, and still return 0. That makes the
 * two-argument form mean what every caller already believed it meant.
 *
 * One-argument calls are unaffected by construction: their fallback is 0, and
 * `null`/`''`/`[]` returned 0 before and still do.
 *
 * Explicit `undefined` / `null` fallbacks DO change: `numericField(null,
 * undefined)` is now `undefined` (was 0). Every such caller was enumerated on
 * #1973's PR; all of them either pre-gate absence themselves or wanted
 * "absent stays absent" and were getting a silent 0 instead.
 */

const fs = require('fs');
const path = require('path');

const { numericField } = require('../../utils/numericField');

const SOURCE = path.join(__dirname, '..', '..', 'utils', 'numericField.js');

/** Every input class that counts as ABSENT under #1973's option B. */
const ABSENT = [
  ['undefined', undefined],
  ['null', null],
  ['an empty string', ''],
  ['a whitespace-only string', '   '],
  ['a tab/newline-only string', '\t\n'],
  ['an empty array', []]
];

/** Present but not a usable number: Number() is not finite. */
const UNUSABLE = [
  ['NaN', NaN],
  ['Infinity', Infinity],
  ['-Infinity', -Infinity],
  ['a non-numeric string', 'ninety'],
  ['a string with trailing garbage', '1e5abc'],
  ['an object', {}],
  ['a multi-element array', [1, 2]]
];

/** Genuine numbers, including the zeros that must NOT reach the fallback. */
const GENUINE = [
  ['zero', 0, 0],
  ['a string zero', '0', 0],
  ['a padded string zero', ' 0 ', 0],
  ['a decimal string zero', '0.00', 0],
  ['a number', 1234, 1234],
  ['a numeric string', '1234', 1234],
  ['a negative', -5, -5],
  ['a negative string', '-5', -5],
  ['a decimal string', '1.5', 1.5],
  ['an exponent string', '1e3', 1000],
  ['a single-element array', [7], 7]
];

describe('#1973 numericField: absent values reach the fallback', () => {
  for (const [label, value] of ABSENT) {
    it(`returns a non-zero fallback for ${label}`, () => {
      expect(numericField(value, 48)).toBe(48);
    });

    it(`returns 0 for ${label} with no fallback (one-argument form unchanged)`, () => {
      expect(numericField(value)).toBe(0);
    });

    it(`returns an explicit 0 fallback for ${label}`, () => {
      expect(numericField(value, 0)).toBe(0);
    });

    it(`honours an explicit undefined fallback for ${label}`, () => {
      // The arguments.length contract (#1779): "absent stays absent".
      expect(numericField(value, undefined)).toBeUndefined();
    });

    it(`honours an explicit null fallback for ${label}`, () => {
      expect(numericField(value, null)).toBeNull();
    });
  }

  it('agrees with (x || N) for the falsy absences, and beats it for the truthy ones', () => {
    // The equivalence callers assumed, for the shapes `||` handles...
    for (const value of [undefined, null, '']) {
      expect(numericField(value, 3)).toBe(value || 3);
    }
    // ...and the two absences `||` never handled, because they are truthy:
    // `'   ' || 3` is the string and `[] || 3` is the array.
    expect(numericField('   ', 3)).toBe(3);
    expect(numericField([], 3)).toBe(3);
  });
});

describe('#1973 numericField: unusable values reach the fallback (unchanged)', () => {
  for (const [label, value] of UNUSABLE) {
    it(`returns the fallback for ${label}`, () => {
      expect(numericField(value, 99)).toBe(99);
    });

    it(`returns 0 for ${label} with no fallback`, () => {
      expect(numericField(value)).toBe(0);
    });
  }

  it('honours explicit undefined and null fallbacks for unusable values', () => {
    expect(numericField('ninety', undefined)).toBeUndefined();
    expect(numericField(NaN, null)).toBeNull();
  });
});

describe('#1973 numericField: genuine numbers pass through, zero included', () => {
  for (const [label, value, expected] of GENUINE) {
    it(`returns ${label} as ${expected}, ignoring a non-zero fallback`, () => {
      expect(numericField(value, 99)).toBe(expected);
      expect(numericField(value)).toBe(expected);
    });
  }

  it('keeps a stored 0 distinct from absence — the difference from `|| N`', () => {
    // The whole reason option B is not simply `(x || N)`: a legitimate 0
    // (no cliff, nothing refunded yet) must survive.
    expect(numericField(0, 12)).toBe(0);
    expect(numericField('0', 12)).toBe(0);
    expect(numericField(null, 12)).toBe(12);
  });
});

describe('#1973 numericField: values deliberately left as before', () => {
  it('booleans are coerced by Number(), not treated as absent', () => {
    // Not an "empty" — a wrong-typed value. Out of #1973's scope; callers
    // that must refuse booleans (exerciseService, Form3921, riskAssessment)
    // already gate by typeof before calling.
    expect(numericField(false, 99)).toBe(0);
    expect(numericField(true, 99)).toBe(1);
  });

  it('a single-element array wrapping an empty is still Number()-coerced', () => {
    // [''] and [null] are not empty arrays; Number() maps them to 0. Recorded
    // so nobody reads the empty-array rule as recursive.
    expect(numericField([''], 99)).toBe(0);
    expect(numericField([null], 99)).toBe(0);
  });
});

describe('#1973 the docblock matches the implementation', () => {
  const src = fs.readFileSync(SOURCE, 'utf8');

  it('states that null, empty string and empty array reach the fallback', () => {
    expect(src).toMatch(/WHICH VALUES REACH THE FALLBACK/);
    expect(src).toMatch(/numericField\(null,\s+99\)\s+->\s+99/);
    expect(src).toMatch(/numericField\(0,\s+99\)\s+->\s+0/);
  });

  it('no longer claims the semantics are undecided', () => {
    // #2134's wording, true at the time and false after #1973's decision.
    expect(src).not.toMatch(/SEMANTICS ARE NOT CHANGED HERE/);
    expect(src).not.toMatch(/do NOT reach the fallback/);
  });

  it('records that a stored 0 does not reach the fallback', () => {
    // The residual hazard: a caller whose field cannot legitimately be 0
    // (a divisor, a retry ceiling) still needs its own guard.
    expect(src).toMatch(/A STORED 0 IS NOT ABSENT/);
  });

  it('still documents the arguments.length contract', () => {
    expect(src).toMatch(/THE FALLBACK IS NOT A DEFAULT PARAMETER/);
    expect(src).toMatch(/arguments\.length/);
  });
});
