/**
 * Issue #1978 — an absent or unparseable `fmvOnExercise` puts `NaN` into three
 * IRS Form 3921 fields, including the AMT preference.
 *
 * WHAT MAKES THIS DIFFERENT FROM THE #1220 COERCION FAMILY
 *
 * `models/Form3921.js:87-95` computes every figure with `*` and `-`, which
 * coerce. So the all-string row — the NORMAL shape for a real ZeroDB row
 * (#1220, and `type: 'number'` is never enforced per #1189) — already computes
 * correctly. A sweep for the concatenation family (#1811/#1892/#1946/#1949)
 * reads this file as clean and moves on.
 *
 * The defect is specifically the ABSENT or PRESENT-BUT-UNPARSEABLE path:
 *
 *     Math.max(0, NaN) === NaN
 *
 * `Math.max(0, …)` reads as the guard on `amtPreference` and is not one. It
 * does clamp to a non-negative floor — the correct tax rule — for numbers. For
 * `NaN` it passes the bad value straight through. So the one line that appears
 * to defend the field is the line that lets it out, while `totalExerciseCost`
 * beside it stays correct because it never reads `fmvOnExercise`. A partially
 * correct form is harder to notice than a wholly broken one — the same
 * disguise #1952 documented, where penny-exact OASDI sat beside $809M of
 * Medicare.
 *
 * WHY IT MATTERS ON THIS PARTICULAR FORM
 *
 * Form 3921 is filed with the IRS for an ISO exercise. `amtPreference` is the
 * figure a taxpayer's Alternative Minimum Tax liability is computed from, and
 * `bargainElement` is the ordinary-income figure on the same return. `NaN`
 * serialises as `null` through `JSON.stringify`, so these reach the API and any
 * stored row as missing numbers on a filed return.
 *
 * THE TRAP THESE TESTS EXIST TO HOLD SHUT
 *
 * The fix must NOT be a bare `numericField`. Its fallback is 0 and
 * `Number(null)`, `Number('')`, `Number('   ')` are all a finite 0 — see
 * #1809/#1779, restated by #1952. A 0 `fmvOnExercise` yields
 * `bargainElement: 0` and `amtPreference: 0`, which is a CONFIDENT $0 of AMT
 * preference on an IRS form. That is strictly worse than the `null` being
 * fixed: `null` is visibly missing, `$0` is believed. So absence must REFUSE,
 * loudly, and a genuine $0 FMV must still compute as $0.
 *
 * `numericField(null, default)` returning 0 is the repo-wide hazard these
 * assertions pin down; a reviewer "simplifying" the presence gate into the
 * coercion will fail the last describe block, which exists for that reason
 * alone.
 */

const Form3921 = require('../../models/Form3921');

// A real ZeroDB row's shape: numerics come back as STRINGS (#1220), and the
// schema's declared `type: 'number'` is never enforced (#1189). $1.00 strike,
// $2.00 FMV, 1000 shares -> $1000 cost, $2000 FMV, $1000 spread.
const STRING_ROW = {
  exercisePrice: '1.00',
  fmvOnExercise: '2.00',
  sharesTransferred: '1000'
};

const describeValue = (v) => JSON.stringify(v);

describe('#1978 Form 3921: fmvOnExercise availability', () => {
  describe('the shape that already worked must keep working', () => {
    it('computes every figure correctly from an all-string ZeroDB row', () => {
      const out = Form3921.calculateFormValues(STRING_ROW);

      expect(out.totalExerciseCost).toBe(1000);
      expect(out.totalFMVAtExercise).toBe(2000);
      expect(out.bargainElement).toBe(1000);
      expect(out.amtPreference).toBe(1000);
    });

    it('computes correctly from an all-number row', () => {
      const out = Form3921.calculateFormValues({
        exercisePrice: 1,
        fmvOnExercise: 2,
        sharesTransferred: 1000
      });

      expect(out.amtPreference).toBe(1000);
      expect(out.bargainElement).toBe(1000);
    });

    it('clamps amtPreference to 0 for an underwater exercise, and keeps bargainElement negative', () => {
      // The real tax rule: AMT preference has a non-negative floor, but the
      // ordinary-income figure is the true (negative) spread. The clamp must
      // survive the fix — it is correct behaviour, not the bug.
      const out = Form3921.calculateFormValues({
        exercisePrice: '5.00',
        fmvOnExercise: '2.00',
        sharesTransferred: '1000'
      });

      expect(out.bargainElement).toBe(-3000);
      expect(out.amtPreference).toBe(0);
    });
  });

  describe('a genuine zero FMV must compute, not be mistaken for absence', () => {
    // This is the case a bare presence-check keyed on falsiness would break,
    // and the reason absence is decided by SHAPE rather than by truthiness.
    it.each([
      ['number 0', 0],
      ['string "0"', '0'],
      ['string "0.00"', '0.00']
    ])('treats %s as a real $0 FMV', (_label, fmv) => {
      const out = Form3921.calculateFormValues({
        exercisePrice: '1.00',
        fmvOnExercise: fmv,
        sharesTransferred: '1000'
      });

      expect(out.totalFMVAtExercise).toBe(0);
      expect(out.bargainElement).toBe(-1000);
      expect(out.amtPreference).toBe(0);
      // Not NaN, and not refused.
      expect(Number.isFinite(out.amtPreference)).toBe(true);
    });
  });

  describe('an absent or unparseable FMV must REFUSE, never report a number', () => {
    // Every one of these produced NaN -> JSON `null` before the fix. The
    // refusal must name the field so the caller can act on it; a bare throw
    // with no name is unactionable on a tax filing.
    it.each([
      ['undefined (key missing)', undefined],
      ['null', null],
      ['empty string', ''],
      ['whitespace-only string', '   '],
      ['non-numeric text', 'n/a'],
      ['an array', []],
      ['a boolean', false]
    ])('refuses %s rather than emitting a figure', (_label, fmv) => {
      const row = { ...STRING_ROW, fmvOnExercise: fmv };

      expect(() => Form3921.calculateFormValues(row)).toThrow(/fmvOnExercise/);
    });

    it('refuses an absent exercisePrice too — totalExerciseCost went NaN on that path', () => {
      // The sibling exposure. `exercisePrice` feeds totalExerciseCost,
      // bargainElement and amtPreference, so its absence is the same defect
      // reached from the other side.
      expect(() => Form3921.calculateFormValues({
        ...STRING_ROW,
        exercisePrice: null
      })).toThrow(/exercisePrice/);
    });

    it('refuses an absent sharesTransferred', () => {
      expect(() => Form3921.calculateFormValues({
        ...STRING_ROW,
        sharesTransferred: undefined
      })).toThrow(/sharesTransferred/);
    });

    it('refuses an entirely missing exerciseDetails object instead of throwing on a property read', () => {
      expect(() => Form3921.calculateFormValues(undefined)).toThrow(/exerciseDetails/);
    });

    it('NEVER returns a non-finite number for any input — the core invariant', () => {
      const hostile = [undefined, null, '', '   ', 'n/a', [], {}, false, true, NaN, Infinity, -Infinity];

      for (const fmv of hostile) {
        let out;
        try {
          out = Form3921.calculateFormValues({ ...STRING_ROW, fmvOnExercise: fmv });
        } catch (e) {
          // Refusing is the correct outcome. Assert it is actionable.
          expect(e.message).toMatch(/fmvOnExercise/);
          continue;
        }
        // If it did NOT refuse, every emitted figure must be a real number.
        for (const [field, value] of Object.entries(out)) {
          expect(
            Number.isFinite(value)
          ).toBe(true);
          // Guards against the NaN -> JSON null laundering that hid this.
          expect(JSON.parse(JSON.stringify({ [field]: value }))[field])
            .not.toBeNull();
        }
      }
    });
  });

  describe('getSpreadPerShare has the same exposure', () => {
    it('computes the spread from a string row', () => {
      expect(Form3921.getSpreadPerShare({ exerciseDetails: STRING_ROW })).toBe(1);
    });

    it('returns 0 when there is no exerciseDetails at all', () => {
      // Pre-existing, deliberate behaviour for a virtual on an empty doc.
      expect(Form3921.getSpreadPerShare({})).toBe(0);
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['non-numeric text', 'n/a'],
      ['empty string', '']
    ])('does not report NaN as a spread when fmvOnExercise is %s', (_label, fmv) => {
      const spread = Form3921.getSpreadPerShare({
        exerciseDetails: { ...STRING_ROW, fmvOnExercise: fmv }
      });

      // A virtual on a read path must not throw — a single bad row would 500
      // the whole list endpoint. But it must not fabricate a number either.
      expect(Number.isNaN(spread)).toBe(false);
      expect(spread).toBeNull();
      expect(JSON.parse(JSON.stringify({ spread }))).toEqual({ spread: null });
    });

    it('reports a genuine 0 spread as 0, distinguishable from unavailable', () => {
      const spread = Form3921.getSpreadPerShare({
        exerciseDetails: { ...STRING_ROW, fmvOnExercise: '1.00' }
      });
      expect(spread).toBe(0);
    });
  });

  describe('getFilingSummary must not launder a corrupted stored figure', () => {
    // Rows written BEFORE this fix can carry a NaN-as-null bargainElement, and
    // #1409 means no live read is available to confirm whether any do. The
    // summary accumulated `form.calculations?.bargainElement || 0`, which
    // turns such a row into a silent 0 — and a STRING bargainElement, the
    // normal ZeroDB read shape, concatenated instead of adding.
    const makeForms = (calculations) => calculations.map((c, i) => ({
      row_id: `row-${i}`,
      status: 'filed',
      employeeId: `emp-${i}`,
      calculations: c,
      exerciseDetails: { sharesTransferred: '100' }
    }));

    /**
     * `getFilingSummary` reads through the BASE model's `find` — a reference
     * closed over inside `models/Form3921.js`, not the property the extended
     * object exposes. Patching `Form3921.find` from outside would leave the
     * real call going to ZeroDB and returning `[]`, so every assertion below
     * would be vacuously green.
     *
     * So the base model is mocked and the module re-evaluated against it, the
     * pattern already proven in `form3921DuplicateFiling.test.js:382`. A read
     * counter asserts the stub was actually consumed, so a future refactor of
     * the read path cannot turn this file green by bypassing it.
     */
    const summaryOver = async (calculations) => {
      const rows = makeForms(calculations);
      let reads = 0;
      let mod;

      jest.resetModules();
      jest.isolateModules(() => {
        jest.doMock('../../models/base/ZeroDBModel', () => ({
          createModel: () => ({
            find: async () => { reads += 1; return rows; }
          })
        }));
        mod = require('../../models/Form3921');
      });

      const summary = await mod.getFilingSummary('COMP-1978', 2026);
      expect(reads).toBeGreaterThan(0);
      return summary;
    };

    afterEach(() => {
      jest.dontMock('../../models/base/ZeroDBModel');
      jest.resetModules();
    });

    it('adds string bargainElements instead of concatenating them', async () => {
      // `+=` on the ZeroDB string shape concatenated: '1000' then '2000'
      // produced the string '010002000', the #1811/#1892 family.
      const summary = await summaryOver([
        { bargainElement: '1000' },
        { bargainElement: '2000' }
      ]);

      expect(summary.totalBargainElement).toBe(3000);
      expect(summary.totalShares).toBe(200);
    });

    it('does not silently count a corrupted (null) stored bargainElement as 0', async () => {
      const summary = await summaryOver([
        { bargainElement: '1000' },
        { bargainElement: null }
      ]);

      // The honest answer is "this total is not trustworthy", not $1000.
      expect(summary.totalBargainElement).toBeNull();
      expect(summary.unavailableBargainElementCount).toBe(1);
    });

    it('reports a trustworthy total when every row is intact, zeros included', async () => {
      const summary = await summaryOver([
        { bargainElement: '1000' },
        { bargainElement: 0 }
      ]);

      expect(summary.totalBargainElement).toBe(1000);
      expect(summary.unavailableBargainElementCount).toBe(0);
    });
  });

  describe('what the refusal means at the write boundary', () => {
    /**
     * The refusal has to be judged by what it does to a real ISO exercise, not
     * just to a pure function. `Form3921.create` calls `calculateFormValues`
     * before persisting, so a form that cannot be computed is now never
     * written at all.
     *
     * That is the correct trade and it is strictly better than before, in both
     * directions:
     *
     *  - No row beats a row whose `amtPreference` is `null`. A missing filing
     *    is a visible gap someone can chase; a filed return carrying a null
     *    AMT figure looks complete and is wrong.
     *  - `completeExerciseRequest` wraps this call in `try/catch` and only
     *    logs ("don't fail the completion", `services/exerciseService.js:609`),
     *    so the exercise itself still completes. The refusal does not cost the
     *    employee their exercise.
     *  - Previously `form3921Generated: true` was recorded alongside the
     *    null-bearing row, so the exercise ASSERTED a valid filing existed.
     *    Now that flag stays false, which is the truth.
     */
    const stubbedCreate = async (exerciseDetails) => {
      let created = null;
      let mod;

      jest.resetModules();
      jest.isolateModules(() => {
        jest.doMock('../../models/base/ZeroDBModel', () => ({
          createModel: () => ({
            create: async (data) => { created = data; return { ...data, row_id: 'r1' }; }
          })
        }));
        mod = require('../../models/Form3921');
      });

      let threw = null;
      try {
        await mod.create({
          taxYear: 2026,
          companyId: 'COMP-1978',
          employeeId: 'emp-1',
          createdBy: 'user-1',
          exerciseDetails
        });
      } catch (e) {
        threw = e;
      }
      return { created, threw };
    };

    afterEach(() => {
      jest.dontMock('../../models/base/ZeroDBModel');
      jest.resetModules();
    });

    it('persists a form when the figures are computable', async () => {
      const { created, threw } = await stubbedCreate(STRING_ROW);

      expect(threw).toBeNull();
      expect(created.calculations.amtPreference).toBe(1000);
      expect(created.formId).toMatch(/^f3921_/);
    });

    it('writes NO row at all when fmvOnExercise is missing', async () => {
      const { created, threw } = await stubbedCreate({
        ...STRING_ROW,
        fmvOnExercise: undefined
      });

      expect(threw).not.toBeNull();
      expect(threw.message).toMatch(/fmvOnExercise/);
      // The point of the whole fix: no half-valid federal return is stored.
      expect(created).toBeNull();
    });

    it('still persists a genuine $0 FMV exercise', async () => {
      const { created, threw } = await stubbedCreate({ ...STRING_ROW, fmvOnExercise: '0' });

      expect(threw).toBeNull();
      expect(created.calculations.amtPreference).toBe(0);
      expect(created.calculations.bargainElement).toBe(-1000);
    });
  });

  describe('the #1809/#1779 trap stays shut', () => {
    /**
     * These two assertions are the reason this file exists beyond the cases
     * above. Collapsing the presence gate into the coercion — i.e. replacing
     * the shape check with a bare `numericField(x, 0)` — makes every test
     * above still pass EXCEPT these, because a bare coercion turns absence
     * into a confident $0 rather than a refusal.
     *
     * Do not "simplify" the gate away. On this form that reads as a tidy-up in
     * a diff and silently puts $0 of AMT preference on a filed federal return.
     */
    it('an absent FMV must not become $0 of AMT preference', () => {
      let out = null;
      try {
        out = Form3921.calculateFormValues({ ...STRING_ROW, fmvOnExercise: null });
      } catch {
        // Correct: refused.
        return;
      }
      throw new Error(
        `A missing fmvOnExercise was turned into a reported figure instead of being refused: ${describeValue(out)}. ` +
        'This is the #1809/#1779 fallback-to-0 trap: $0 of AMT preference on a filed IRS Form 3921 is believed, ' +
        'where the NaN/null it replaced was at least visibly missing.'
      );
    });

    it('the refusal distinguishes absence from a real zero', () => {
      // Both must hold simultaneously, which a single bare coercion cannot do.
      expect(() => Form3921.calculateFormValues({ ...STRING_ROW, fmvOnExercise: '' }))
        .toThrow(/fmvOnExercise/);
      expect(Form3921.calculateFormValues({ ...STRING_ROW, fmvOnExercise: '0' }).amtPreference)
        .toBe(0);
    });
  });
});
