'use strict';

/**
 * Issue #1961 — two defects in `services/exerciseService.js`, split out of
 * #1952 (which owns `services/taxWithholdingService.js` and does not touch
 * this file).
 *
 * ============================================================
 * DEFECT 1 — the strike-price gate rejected every real grant
 * ============================================================
 *
 * `createExerciseRequest` (pre-fix, :252):
 *
 *   const authoritativePrice = authoritative.grant?.strikePrice;
 *   if (typeof authoritativePrice !== 'number' || !Number.isFinite(authoritativePrice)) {
 *     throw new Error(`Grant ${equityGrantId} has no usable strike price; ...`);
 *   }
 *
 * This is #1809 VERBATIM, in a file that fix never reached — #1809 was fixed in
 * `models/EquityGrant.js:432-440` only. Neither `typeof x === 'number'` nor
 * `Number.isFinite` coerces, and `tests/security/exerciseStrikePriceCoercion
 * .test.js:15-20` already states the premise as settled: ZeroDB returns numeric
 * fields as STRINGS for real rows (#1220, measured against live production
 * data) and the declared `type: 'number'` is never enforced (#1189), so "a
 * string strike price is the NORMAL case for a real grant rather than an edge
 * case." That test requires `../../models/EquityGrant` and never touches this
 * service, which is why the service copy went uncovered — and every fixture in
 * `tests/unit/services/exerciseService.test.js` uses a numeric `strikePrice`.
 *
 * WHY THE OBVIOUS FIX IS WORSE THAN THE BUG. Per that same file (:38-52),
 * `numericField(x, null)` returns a finite **0** for `null`, `''`, `'   '`,
 * `false` and `[]`, because `Number()` of each is 0 and the finite check only
 * filters `undefined`/`NaN`/`Infinity`. A bare call would trade a loud 500 for
 * a grant with a MISSING strike price silently pricing the exercise at $0,
 * writing a wrong cost basis into the permanent `exerciseHistory` that IRS
 * Form 3921 and the cap table's cost basis are built from. Hence a presence/
 * TYPE gate kept SEPARATE from the coercion, and the tests below that fail if
 * it is removed.
 *
 * ============================================================
 * DEFECT 2 — a certificate could issue a negative share count
 * ============================================================
 *
 * `generateCertificateData` (pre-fix, :939) subtracted `sharesToWithhold` from
 * `sharesRequested` and returned the result unchecked. With #1952's withholding
 * bug upstream, a 100,000-share exercise produced `sharesToWithhold` of
 * 413,052,021 and this returned `sharesIssued: -412,952,021` without complaint.
 *
 * Fixing #1952 does NOT close this, and that is the point of keeping it: the
 * postcondition is unguarded for any OTHER cause, and this call chain
 * terminates at a printed certificate, so there is no later moment at which
 * somebody notices. Measured during mutation testing: reverting #1952's
 * arithmetic coercion alone was still caught by this guard, which threw with
 * the exact 809905923.1999999 figure. That is #1898's lesson holding up — the
 * guard catches a cause the coercion does not anticipate.
 *
 * Both halves are mutation-tested independently.
 *
 * NOTE ON TEST STRUCTURE: every service call sits inside its `it`, never at
 * `describe` scope. A throw at describe scope aborts Jest's suite collection
 * and reports `Tests: 0 total`, which CLAUDE.md flags as indistinguishable from
 * a clean pass at a glance. This file hit that for real while being
 * mutation-tested.
 */

const ExerciseService = require('../../services/exerciseService');
const EquityGrant = require('../../models/EquityGrant');
const ExerciseRequest = require('../../models/ExerciseRequest');

/** A real, fully vested grant. `strikePrice` is supplied per-case. */
const grantWith = (strikePrice) => ({
  grantId: 'GRANT-1961',
  companyId: 'COMP-1961',
  stakeholderId: 'SH-1961',
  numberOfShares: 40000,
  exercisedShares: 0,
  strikePrice,
  // No vestingStartDate => treated as fully vested (single-tranche/founder
  // grant), which is how resolveGrantExercisableShares:160-162 reads it.
  vestingSchedule: {},
});

const REQUEST = {
  equityGrantId: 'GRANT-1961',
  optionType: 'NSO',
  sharesRequested: 10000,
  currentFMV: 2.0,
  paymentMethod: 'cash',
  employeeProfile: { filingStatus: 'single', state: 'TX', additionalWithholding: 0 },
  requestedBy: 'user-1961',
};

describe('#1961 exerciseService strike price and certificate guards', () => {
  let created;

  beforeEach(() => {
    created = null;
    jest.restoreAllMocks();
    jest.spyOn(ExerciseRequest, 'create').mockImplementation(async (doc) => {
      created = doc;
      return { ...doc, row_id: 'row-1961' };
    });
    jest.spyOn(ExerciseService, 'getExerciseSummaryByGrant')
      .mockResolvedValue({ totalExercisedShares: 0 });
  });

  afterEach(() => jest.restoreAllMocks());

  const attempt = (strikePrice, overrides = {}) => {
    jest.spyOn(EquityGrant, 'findByGrantId').mockResolvedValue(grantWith(strikePrice));
    return ExerciseService.createExerciseRequest({ ...REQUEST, ...overrides });
  };

  describe('defect 1: a stored string strike price must price the exercise', () => {
    it('accepts "0.50" — the normal stored shape — instead of 500ing', async () => {
      // Pre-fix: threw 'has no usable strike price' for a grant that has one.
      await expect(attempt('0.50')).resolves.toBeDefined();
      expect(created.exerciseDetails.exercisePrice).toBe(0.5);
    });

    it('prices identically whether the row holds 0.50 or "0.50"', async () => {
      await attempt(0.5);
      const fromNumber = created.exerciseDetails;
      await attempt('0.50');
      const fromString = created.exerciseDetails;
      expect(fromString.exercisePrice).toBe(fromNumber.exercisePrice);
      expect(fromString.totalExerciseCost).toBe(fromNumber.totalExerciseCost);
    });

    it('computes the cost from the coerced price, not by concatenation', async () => {
      await attempt('0.50');
      // 10,000 shares x $0.50 = $5,000.
      expect(created.exerciseDetails.totalExerciseCost).toBe(5000);
    });

    it('accepts an integer-valued string strike price', async () => {
      await attempt('10');
      expect(created.exerciseDetails.exercisePrice).toBe(10);
    });

    it('still accepts a numeric strike price (control)', async () => {
      // Anti-vacuity: a gate that accepted everything would pass the cases
      // above. This pins that the normal path was not broken by the fix.
      await attempt(1.0);
      expect(created.exerciseDetails.exercisePrice).toBe(1.0);
    });

    it('accepts a legitimate zero strike price', async () => {
      // RSAs and founder stock genuinely price at 0. This is the falsy-zero
      // trap #1234/#1246 was about: a `||`-based fix would skip it.
      await attempt(0);
      expect(created.exerciseDetails.exercisePrice).toBe(0);
      expect(created.exerciseDetails.totalExerciseCost).toBe(0);
    });

    it('accepts a zero strike price written as a string', async () => {
      await attempt('0');
      expect(created.exerciseDetails.exercisePrice).toBe(0);
    });
  });

  /**
   * THE PRESENCE GATE — the half that must NOT be "simplified" into the
   * coercion. Each of these inputs makes `numericField(x, null)` return a
   * finite 0, so a bare call would price a priceless grant at $0 and write that
   * into the permanent exerciseHistory behind Form 3921.
   */
  describe('defect 1: a grant with no usable price is still refused loudly', () => {
    it.each([
      ['undefined', undefined],
      ['null', null],
      ['empty string', ''],
      ['whitespace', '   '],
      ['non-numeric text', 'abc'],
      ['false', false],
      ['an array', []],
    ])('refuses %s rather than pricing at $0', async (_label, strikePrice) => {
      await expect(attempt(strikePrice)).rejects.toThrow(/no usable strike price/i);
      expect(created).toBeNull();
    });

    it('never records an exercise at a $0 cost for a priceless grant', async () => {
      // The invariant the gate exists for, stated independently of the inputs:
      // a refusal must mean nothing was written.
      await expect(attempt(null)).rejects.toThrow();
      expect(ExerciseRequest.create).not.toHaveBeenCalled();
    });
  });

  /**
   * DEFECT 2 — asserted on the real `generateCertificateData`, not a
   * reimplementation of it.
   */
  describe('defect 2: the certificate postcondition', () => {
    const cert = (sharesRequested, sharesToWithhold) =>
      ExerciseService.generateCertificateData({
        exerciseDetails: { sharesRequested },
        taxWithholding: { sharesToWithhold },
        companyId: 'COMP-1961',
        stakeholderId: 'SH-1961',
        optionType: 'NSO',
      }, 'CERT-1961');

    it('refuses the #1952 figure instead of issuing -412,952,021 shares', () => {
      expect(() => cert(100000, 413052021)).toThrow(/shares/i);
    });

    it('refuses any withholding that exceeds the shares exercised', () => {
      // Stated as the invariant rather than the one measured value, so the
      // guard holds for a cause nobody has predicted.
      expect(() => cert(10000, 10001)).toThrow(/shares/i);
    });

    it('issues the normal remainder (control)', () => {
      // Anti-vacuity: a guard that threw unconditionally would pass both of
      // the assertions above.
      expect(cert(100000, 14445).sharesIssued).toBe(85555);
    });

    it('allows a full sell-to-cover, issuing exactly zero shares', () => {
      // The boundary is legitimate, so the guard is `< 0` and not `<= 0`.
      expect(cert(10000, 10000).sharesIssued).toBe(0);
    });

    it('is correct for stored strings, which `-` already coerces', () => {
      // Both operands are read straight off the exercise_requests row, so both
      // arrive as strings for a real row (#1220). `-` coerces them, so this
      // needs no help — and the fix deliberately does NOT add a numericField
      // here. Measured: coercing would change the result only for genuinely
      // corrupt input ('abc' -> 100000 instead of NaN, absent sharesRequested
      // -> 0 instead of NaN), i.e. it would turn a loud NaN into a silent,
      // plausible share count. Wrong direction for a share count of record.
      expect(cert('100000', '14445').sharesIssued).toBe(85555);
      expect(typeof cert('100000', '14445').sharesIssued).toBe('number');
    });

    it('does not launder corrupt input into a plausible number', () => {
      // The anti-coercion assertion, which fails if someone "tidies up" this
      // function by wrapping the operands in numericField. A corrupt figure
      // must stay visibly corrupt rather than becoming a confident 100,000.
      expect(cert(100000, 'abc').sharesIssued).toBeNaN();
    });

    it('treats an absent withholding as zero, not NaN', () => {
      const c = ExerciseService.generateCertificateData({
        exerciseDetails: { sharesRequested: 10000 },
        taxWithholding: {},
        companyId: 'COMP-1961', stakeholderId: 'SH-1961', optionType: 'NSO',
      }, 'CERT-1961');
      expect(c.sharesIssued).toBe(10000);
    });
  });
});
