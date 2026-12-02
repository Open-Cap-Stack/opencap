'use strict';

/**
 * Issue #1809 — `Number.isFinite` on a ZeroDB string `strikePrice` is always
 * false, so every exercise of an affected grant threw a 500.
 *
 * `models/EquityGrant.js::_attemptRecordExercise` (pre-fix):
 *
 *   const grantStrikePrice = Number.isFinite(grant.strikePrice) ? grant.strikePrice : null;
 *   if (grantStrikePrice === null) {
 *     throw new Error(`Grant ${grantId} has no usable strike price; cannot record an exercise`);
 *   }
 *
 * `Number.isFinite` does NOT coerce. On a string it is always `false`, whatever
 * the string holds — `Number.isFinite('0.50')` is false, not true. ZeroDB
 * returns numeric fields as STRINGS for real rows (#1220 measured it against
 * live production data) and the model's declared `type: 'number'` is never
 * enforced (#1189), so a string strike price is the NORMAL case for a real
 * grant rather than an edge case.
 *
 * `recordExercise` is the single write path (#1261) behind
 * `POST /api/v1/equity-grants/:id/exercise`, and the controller's catch
 * special-cases only the overshoot and `VERSION_CONFLICT` shapes — so this
 * error fell through to a 500 whose log line claimed the grant had no strike
 * price when it plainly had one. No workaround was available to the caller.
 *
 * WHY THE GUARD LOOKED RIGHT
 *
 * It is #1234's fix (PR #1246) and its stated reasoning is correct: a 0 strike
 * price is legitimate (RSAs, founder stock), so `||` would skip it and fall
 * through — the falsy-zero trap. Avoiding `||` was right. Choosing
 * `Number.isFinite` to do it was the error, and it additionally rejects every
 * string. The previous `||` form was wrong for `0` but worked for `'0.50'`; the
 * fix traded one input class for another, and the regression is larger than the
 * bug it fixed because a string is the common case and a 0 price is the rare one.
 *
 * WHY THE OBVIOUS FIX IS WORSE THAN THE BUG — the measurement this file exists for
 *
 * #1809 suggests `numericField(grant.strikePrice, null)`. That does NOT
 * preserve the refusal:
 *
 *   numericField(null,  null) -> 0        numericField(undefined, null) -> null
 *   numericField('',    null) -> 0        numericField('abc',     null) -> null
 *   numericField('   ', null) -> 0
 *   numericField(false, null) -> 0
 *   numericField([],    null) -> 0
 *
 * because it is `Number(x)` plus a finite check, and `Number(null)`,
 * `Number('')`, `Number('   ')`, `Number([])` and `Number(false)` are all a
 * FINITE 0. Its finite check filters `undefined`/`NaN`/`Infinity` — its header
 * says exactly that — and `null`/`''` are not in that set.
 *
 * So the bare call would trade a loud 500 for a grant with a MISSING strike
 * price silently recording an exercise at $0, writing a wrong cost basis into
 * the permanent `exerciseHistory` that IRS Form 3921 and the cap table's cost
 * basis are built from. Invisible rather than loud, on filed tax data, and the
 * exact outcome #1809 itself names as unacceptable. Hence a presence/type gate
 * separate from the coercion, and the tests below that fail if it is removed.
 *
 * RELATIONSHIP TO #1816 / PR #1822, which landed in this function first
 *
 * #1822 coerced the CALLER-SUPPLIED `sharesExercised` in `recordExercise`
 * (`numericField` + the existing `< 1` check), so by the time
 * `_attemptRecordExercise` runs, the share count is already a number and the
 * `+` concatenation and lexicographic `>=` risks on that value are closed. Its
 * commit message explicitly excluded #1809 as "a different failure with its own
 * blast radius". This file is only the strike price, and the share-count
 * behaviour #1822 established is pinned below so this change cannot disturb it.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn(),
  isInitialized: jest.fn().mockReturnValue(true),
  insertRow: jest.fn(),
  insertRows: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  useLocalFallback: false,
  client: { put: jest.fn().mockResolvedValue({ data: {} }), get: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project',
}));

const zerodbService = require('../../services/zerodbService');
const EquityGrant = require('../../models/EquityGrant');
const { numericField } = require('../../utils/numericField');

const GRANT_ID = 'GRANT-1809';
const ROW_ID = 'row-1809';

/**
 * A well-formed active grant with headroom, differing ONLY in the fields a case
 * overrides — so a failure is attributable to that field alone, which is the
 * issue's own reproduction method.
 *
 * Numeric fields default to STRINGS, because that is what the adapter returns
 * for a real row. A fixture of numbers is what let this survive: it cannot be
 * produced by the real store, so it proves nothing (the #1706 test-harness
 * trap). No `_id` either — ZeroDB rows carry only `row_id`.
 */
const grantRow = (overrides = {}) => ({
  grantId: GRANT_ID,
  companyId: 'COMP-1',
  employeeId: 'emp-1',
  grantType: 'ISO',
  status: 'active',
  numberOfShares: '1000000',
  exercisedShares: '0',
  exerciseHistory: [],
  strikePrice: '0.50',
  __v: 1,
  ...overrides,
});

let currentRow;

/**
 * A single mutable row that `client.put` actually updates, matching ZeroDB's
 * whole-row-replace semantics.
 *
 * This matters rather than being incidental: `updateOne` re-reads the row after
 * the PUT to verify its own write landed (#1550), and
 * `_attemptRecordExercise` reads back to confirm its ledger entry survived
 * (#1261). A static `mockResolvedValue` would make both see a stale version and
 * misreport a version conflict that never happened — so the harness would fail
 * for a reason unrelated to the guard under test.
 */
const useRow = (overrides = {}) => {
  currentRow = grantRow(overrides);
  zerodbService.queryTable.mockImplementation(async () => ({
    data: [{ row_id: ROW_ID, row_data: { ...currentRow } }],
  }));
  zerodbService.client.put.mockImplementation(async (_url, body) => {
    currentRow = { ...currentRow, ...body.row_data };
    return { data: {} };
  });
};

/** The row_data of the first PUT, i.e. what actually reached the store. */
const written = () => {
  const call = zerodbService.client.put.mock.calls[0];
  expect(call).toBeDefined();
  return call[1].row_data;
};

describe('#1809 a ZeroDB string strikePrice must not block an exercise', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService._withRetry.mockImplementation((fn) => fn());
    zerodbService.client.put.mockResolvedValue({ data: {} });
  });

  it('REPRODUCES the root cause: Number.isFinite does not coerce', () => {
    // Pinned exactly as the issue states it, so a reader can see the cause is
    // real without running the rest. Non-vacuity in the other direction too:
    // if these ever flip, JS changed and this whole file is measuring nothing.
    expect(Number.isFinite('0.50')).toBe(false);
    expect(Number.isFinite('0')).toBe(false);
    expect(Number.isFinite(0.5)).toBe(true);
    expect(Number.isFinite(0)).toBe(true);
  });

  describe('a string strike price is exercised at its coerced value', () => {
    it('exercises when strikePrice is a ZeroDB string — the bug, fixed', async () => {
      useRow({ strikePrice: '0.50' });

      await EquityGrant.recordExercise(GRANT_ID, {
        sharesExercised: 1000,
        // Must be ignored: the grant is authoritative (#1234).
        exercisePrice: 999,
      });

      const row = written();
      expect(row.exerciseHistory).toHaveLength(1);
      expect(row.exerciseHistory[0].exercisePrice).toBe(0.5);
      expect(typeof row.exerciseHistory[0].exercisePrice).toBe('number');
      // 1000 shares * $0.50. Asserting the exact figure rather than
      // `not.toBeNaN()`: a wrong-but-finite cost is the failure mode here, and
      // it would pass a NaN check while being wrong.
      expect(row.exerciseHistory[0].totalCost).toBe(500);
    });

    it('handles a fractional string price', async () => {
      useRow({ strikePrice: '1.75' });

      await EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 2000 });

      expect(written().exerciseHistory[0].exercisePrice).toBe(1.75);
      expect(written().exerciseHistory[0].totalCost).toBe(3500);
    });

    it('keeps a STRING "0" as the number 0, not as "absent"', async () => {
      // The case #1234's reasoning was protecting, in the type ZeroDB actually
      // stores. A fix that refused this would reintroduce the falsy-zero trap
      // for every RSA and founder-stock grant.
      useRow({ strikePrice: '0' });

      await EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 1000 });

      const entry = written().exerciseHistory[0];
      expect(entry.exercisePrice).toBe(0);
      expect(typeof entry.exercisePrice).toBe('number');
      expect(entry.totalCost).toBe(0);
    });

    it('keeps a NUMERIC 0 working, which the pre-fix guard already did', async () => {
      // Stated so this change is not credited with more than it did: the
      // numeric cases were never broken.
      useRow({ strikePrice: 0 });

      await EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 1000 });

      expect(written().exerciseHistory[0].exercisePrice).toBe(0);
    });
  });

  describe('#1234s refusal is intact — a missing price must never become $0', () => {
    // The whole reason this fix is not a bare `numericField` call.

    it('proves the gap in the bare helper, so the extra gate is justified by measurement', () => {
      const bare = (raw) => numericField(raw, null);

      // Since #1973 (option B) the helper itself returns the fallback for the
      // ABSENT shapes, so these four no longer price at $0 even bare:
      expect(bare(null)).toBeNull();
      expect(bare('')).toBeNull();
      expect(bare('   ')).toBeNull();
      expect(bare([])).toBeNull();

      // The one shape the bare call still gets WRONG is a boolean — a
      // wrong-typed value, not an absence, which #1973 deliberately left to
      // Number(). That alone keeps the typeof gate load-bearing.
      expect(bare(false)).toBe(0);

      // …and the ones it already gets right, which is why `undefined` and
      // garbage are refused either way. Said explicitly to keep the claim
      // narrow: the gate is needed for five shapes, not for all of them.
      expect(bare(undefined)).toBeNull();
      expect(bare('abc')).toBeNull();
      expect(bare('1e5abc')).toBeNull();
    });

    it.each([
      ['absent', undefined],
      ['null', null],
      ['empty string', ''],
      ['whitespace only', '   '],
      ['boolean false', false],
      ['empty array', []],
      ['non-numeric garbage', 'abc'],
      ['trailing garbage', '1e5abc'],
    ])('refuses a %s strikePrice rather than recording the exercise', async (_label, strikePrice) => {
      useRow({ strikePrice });

      await expect(
        EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 1000 })
      ).rejects.toThrow(/no usable strike price/);

      // The stronger assertion, and the one that matters for Form 3921:
      // NOTHING was written. A refusal that still appended a $0 entry would
      // satisfy the throw above while being the bug.
      expect(zerodbService.client.put).not.toHaveBeenCalled();
    });
  });

  describe('#1234s other protections, which a coercion change must not disturb', () => {
    it('still prices from the grant, never from the caller', async () => {
      useRow({ strikePrice: '0.50' });

      await EquityGrant.recordExercise(GRANT_ID, {
        sharesExercised: 1000,
        exercisePrice: 999,
        totalCost: 1,
      });

      const entry = written().exerciseHistory[0];
      expect(entry.exercisePrice).toBe(0.5);
      expect(entry.totalCost).toBe(500);
    });
  });

  describe('#1822s share-count coercion, pinned so this change cannot regress it', () => {
    // PR #1822 (#1816) coerced the caller's `sharesExercised` in
    // `recordExercise` before `_attemptRecordExercise` runs. Its commit message
    // excluded #1809 deliberately; these assert the two fixes compose.

    it('a string share count is added, not concatenated', async () => {
      useRow({ strikePrice: '0.50', exercisedShares: '5000' });

      await EquityGrant.recordExercise(GRANT_ID, { sharesExercised: '1000' });

      const row = written();
      // Pre-#1822 this was the string '50001000', which also exceeded the
      // ceiling and refused a legitimate exercise.
      expect(row.exercisedShares).toBe(6000);
      expect(typeof row.exercisedShares).toBe('number');
    });

    it('a grant is not marked fully exercised below its share count', async () => {
      // `'9000' >= '10000'` is true lexicographically, which would close a
      // grant with 1000 shares still available.
      useRow({ strikePrice: '0.50', numberOfShares: '10000', exercisedShares: '8000' });

      await EquityGrant.recordExercise(GRANT_ID, { sharesExercised: '1000' });

      const row = written();
      expect(row.exercisedShares).toBe(9000);
      expect(row.status).not.toBe('exercised');
    });

    it('a grant IS marked exercised when it genuinely is', async () => {
      // The opposite vacuity: coercion must not break the real case.
      useRow({ strikePrice: '0.50', numberOfShares: '10000', exercisedShares: '9000' });

      await EquityGrant.recordExercise(GRANT_ID, { sharesExercised: '1000' });

      const row = written();
      expect(row.exercisedShares).toBe(10000);
      expect(row.status).toBe('exercised');
    });

    it('still refuses a non-numeric share count', async () => {
      useRow({ strikePrice: '0.50' });

      await expect(
        EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 'lots' })
      ).rejects.toThrow();

      expect(zerodbService.client.put).not.toHaveBeenCalled();
    });

    it('still refuses an over-exercise', async () => {
      useRow({ strikePrice: '0.50', numberOfShares: '1000', exercisedShares: '900' });

      await expect(
        EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 200 })
      ).rejects.toThrow(/more shares than available/);

      expect(zerodbService.client.put).not.toHaveBeenCalled();
    });
  });

  describe('the fix is in the file, not only in this test', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '..', '..', 'models', 'EquityGrant.js'),
      'utf8'
    );

    it('no longer calls Number.isFinite on the raw strikePrice', () => {
      expect(src).not.toContain('Number.isFinite(grant.strikePrice)');
    });

    it('routes the coercion through the shared numericField helper', () => {
      expect(src).toContain("require('../utils/numericField')");
      expect(src).toMatch(/numericField\(\s*rawStrikePrice/);
    });

    it('keeps a presence/type gate SEPARATE from the coercion', () => {
      // The assertion that fires if someone simplifies the guard to a bare
      // `numericField` call. Deliberate: that simplification IS the $0
      // cost-basis bug, and in a diff it reads as a tidy-up. #1702 — a guard
      // must not be able to quietly lose its own reason.
      expect(src).toContain('strikePriceIsUsableShape');
      expect(src).toMatch(/typeof rawStrikePrice === 'number'/);
      expect(src).toMatch(/rawStrikePrice\.trim\(\) !== ''/);
    });

    it('still refuses rather than defaulting, so Form 3921 cannot get a $0 basis', () => {
      expect(src).toContain('has no usable strike price');
    });
  });
});
