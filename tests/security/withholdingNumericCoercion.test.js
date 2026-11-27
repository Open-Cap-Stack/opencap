'use strict';

/**
 * Issue #1952 — IRS withholding arithmetic on ZeroDB string numerics, and the
 * corruption reaches a share certificate.
 *
 * `services/taxWithholdingService.js` computes federal/state/FICA withholding
 * for NSO and ISO exercises and RSU vests. #1220 measured, against live
 * production rows, that ZeroDB returns fields declared `type: 'number'` as
 * STRINGS; #1189 records that the base model enforces no types on read. Two
 * `+` operations on stored numerics therefore concatenate.
 *
 * Reproduced on an ORDINARY case before any fix: 100,000 NSOs at a $1.00
 * strike and $2.00 FMV ($100,000 ordinary income), single filer in Texas,
 * $90,000 YTD wages.
 *
 *                            correct        ytdWages as '90000'
 *   totalWithholding        $28,323.20      $809,905,923.20
 *   additionalMedicare           $0.00        $809,999,100.00
 *   sharesToWithhold            14,445            413,052,021
 *   sharesIssued (cert)         85,555           -412,952,021
 *
 * ## WHY THIS SURVIVED REVIEW — the asymmetry, which this suite pins
 *
 * In the corrupt row, OASDI ($4,873.20) and Medicare HI ($1,450) are
 * PENNY-EXACT, because both of their guards have a number on the other side:
 *
 *   line 165  ytdWages >= 1000000        -> false  (numeric RHS, coerces, SAFE)
 *   line 162  ytdWages + ordinaryIncome  -> '90000100000'    (CONCATENATES)
 *   line 175  that > 1000000             -> true   (should be false)
 *
 * `'90000100000'` is ninety BILLION, so the code believes this employee has
 * crossed the $1,000,000 supplemental-wage threshold and splits the income
 * into a $910,000 tier at 22% and a NEGATIVE $810,000 tier at 37%. A reviewer
 * spot-checking one line finds a correct number.
 *
 * ## FOUR DEFECTS, mutation-tested per half
 *
 * 1. `cumulativeSupplemental` (:162) concatenates -> false $1M-threshold
 *    crossing -> negative federal withholding.
 * 2. `cumulativeWages` (:228) concatenates -> Additional Medicare assessed on
 *    ~$90bn of imaginary wages.
 * 3. `additionalWithholding` as a string (:289/:302) concatenates into BOTH
 *    `federalWithholding` and `totalWithholding`. This one is QUIETER than
 *    defects 1-2 and therefore worse on a filed return: `'28323.25000'` is
 *    within rounding distance of the correct $28,323.20, so it is unspottable
 *    by eye, and both downstream consumers (`netAmount` via `-`,
 *    `calculateSharesToWithhold` via `*`) coerce it silently.
 * 4. `additionalWithholding` ABSENT makes `summary.federalWithholding` NaN,
 *    which `JSON.stringify` renders as `null`. NOT in the original filing, and
 *    not a string problem at all: the field is optional and most profiles omit
 *    it, so `22000 + undefined` is NaN for the MAJORITY of calls, including on
 *    the otherwise entirely correct path. Note the asymmetry with defect 3:
 *    `totalWithholding` escapes because the `> 0` guard at :281 keeps
 *    `undefined` out of that accumulation, and only :302 is unguarded — so
 *    this is a distinct code path needing its own fix and its own test.
 *
 * ## THE RISK THIS SUITE WEIGHTS MOST HEAVILY — availability
 *
 * The absurd-result guard is the half most likely to be got wrong, and getting
 * it wrong turns a wrong number into a BLOCKED EXERCISE: the optionholder
 * cannot exercise at all, with no workaround. That is the #1809 shape where
 * the fix was worse than the bug. So the guard must fire only on
 * IMPOSSIBLE results — withholding exceeding the gross, negative shares
 * issued — and never on legitimately large ones. A genuine $1M+
 * supplemental-wage earner has large withholding and must still work; those
 * cases are tested at least as heavily as the refusal cases.
 *
 * Equally, `numericField`'s default fallback is 0, and an unparseable
 * `ytdWages` silently becoming $0 YTD wages would UNDER-withhold a high
 * earner — a wrong number on an IRS filing in the opposite direction, and
 * invisible. Tested explicitly.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const TaxWithholdingService = require('../../services/taxWithholdingService');

/** Single filer, no state income tax, so federal/FICA are isolated. */
const TX_SINGLE = { filingStatus: 'single', state: 'TX' };

/** 100,000 NSOs, $1.00 strike, $2.00 FMV -> $100,000 ordinary income. */
const NSO_EVENT = {
  grossAmount: 200000,
  ordinaryIncome: 100000,
  eventType: 'nso_exercise'
};

const calc = (overrides = {}) => TaxWithholdingService.calculateWithholding({
  ...NSO_EVENT,
  employeeProfile: TX_SINGLE,
  ytdWages: 90000,
  ytdSocialSecurity: 0,
  ...overrides
});

describe('#1952 withholding coerces ZeroDB string numerics', () => {
  /**
   * The control. Asserted FIRST and as its own case: every corrupt-row
   * assertion below is only trustworthy if the same code on numeric inputs is
   * exactly right. If this fails, the harness is broken, not the code.
   */
  it('control: numeric inputs produce the correct IRS figures', () => {
    const r = calc();

    expect(r.summary.totalWithholding).toBeCloseTo(28323.20, 2);
    expect(r.summary.socialSecurityWithholding).toBeCloseTo(4873.20, 2);
    expect(r.summary.medicareWithholding).toBeCloseTo(1450, 2);
    expect(r.summary.additionalMedicare).toBe(0);
    expect(r.summary.netAmount).toBeCloseTo(171676.80, 2);
  });

  describe('defects 1 and 2: the cumulative sums must add, not concatenate', () => {
    it('produces identical figures from string and numeric ytdWages', () => {
      /**
       * THE REPRODUCTION, stated as an equivalence rather than as a literal.
       * The string row must agree with the control row, which is a stronger
       * and more durable claim than pinning $28,323.20 twice: if the IRS rates
       * change, this case still asserts the right thing.
       */
      const numeric = calc({ ytdWages: 90000, ytdSocialSecurity: 0 });
      const stringy = calc({ ytdWages: '90000', ytdSocialSecurity: '0' });

      expect(stringy.summary).toEqual(numeric.summary);
    });

    it('does not fabricate a $1M supplemental-wage threshold crossing', () => {
      // Defect 1 in isolation: '90000' + 100000 is '90000100000' (ninety
      // BILLION), so the code split the income into a $910,000 tier and a
      // NEGATIVE $810,000 tier, netting -$99,500 of federal withholding.
      const r = calc({ ytdWages: '90000' });

      const federal = r.withholdings.filter((w) => w.type === 'federal');
      expect(federal).toHaveLength(1);
      expect(federal[0].withholdingAmount).toBeCloseTo(22000, 2);
      // No negative tier, and no negative base, anywhere.
      for (const w of r.withholdings) {
        expect(w.withholdingAmount).toBeGreaterThanOrEqual(0);
        expect(w.baseAmount).toBeGreaterThanOrEqual(0);
      }
    });

    it('does not assess Additional Medicare on imaginary wages', () => {
      // Defect 2 in isolation: `cumulativeWages - threshold` was
      // '90000100000' - 200000 = 89,999,900,000, times 0.009 ->
      // $809,999,100 of Additional Medicare on income that owes zero.
      const r = calc({ ytdWages: '90000' });

      expect(r.summary.additionalMedicare).toBe(0);
      const addMedicare = r.withholdings.filter(
        (w) => w.notes && /Additional Medicare/i.test(w.notes)
      );
      expect(addMedicare).toHaveLength(0);
    });

    it('leaves OASDI and Medicare HI exactly as they were (the disguise)', () => {
      /**
       * Pins the property that made this dangerous rather than obvious. These
       * two were ALREADY penny-exact in the corrupt row, because both of their
       * guards have a number on the other side. Post-fix they must be
       * unchanged — if a coercion "fix" moved them, it broke something that
       * was working.
       */
      const r = calc({ ytdWages: '90000', ytdSocialSecurity: '0' });

      expect(r.summary.socialSecurityWithholding).toBeCloseTo(4873.20, 2);
      expect(r.summary.medicareWithholding).toBeCloseTo(1450, 2);
    });

    it('still applies the real $1M threshold to a genuine high earner', () => {
      /**
       * AVAILABILITY. The guard against a FALSE threshold crossing must not
       * suppress a TRUE one. A real $1.5M-YTD earner's supplemental income is
       * genuinely taxed at 37%, and reporting 22% would UNDER-withhold an IRS
       * filing — a wrong number in the opposite direction, and the exact
       * failure a too-aggressive fix produces.
       */
      const r = calc({ ytdWages: 1500000, ytdSocialSecurity: 176100 });

      // All above $1M, so the whole $100,000 is at 37%.
      expect(r.summary.additionalMedicare).toBeGreaterThan(0);
      const federal = r.withholdings.filter((w) => w.type === 'federal');
      expect(federal[0].rate).toBe(0.37);
      expect(federal[0].withholdingAmount).toBeCloseTo(37000, 2);
    });

    it('applies the real split-tier correctly from STRING inputs', () => {
      /**
       * The case where the two-tier branch is genuinely correct AND the inputs
       * are strings — the combination a coercion fix must get right, and which
       * neither the all-numeric control nor the all-string corrupt row covers.
       * $950,000 YTD + $100,000 = $1,050,000, so $50,000 at 22% and $50,000
       * at 37%.
       */
      const numeric = calc({ ytdWages: 950000, ytdSocialSecurity: 176100 });
      const stringy = calc({ ytdWages: '950000', ytdSocialSecurity: '176100' });

      expect(stringy.summary).toEqual(numeric.summary);

      const federal = stringy.withholdings.filter((w) => w.type === 'federal');
      expect(federal).toHaveLength(2);
      expect(federal[0].withholdingAmount).toBeCloseTo(50000 * 0.22, 2);
      expect(federal[1].withholdingAmount).toBeCloseTo(50000 * 0.37, 2);
    });

    it('coerces a string ordinaryIncome too, not just the YTD figures', () => {
      // `ordinaryIncome` is the other operand of both concatenations and is
      // itself derived from stored share counts and prices.
      const numeric = calc({ ordinaryIncome: 100000 });
      const stringy = calc({ ordinaryIncome: '100000' });

      expect(stringy.summary).toEqual(numeric.summary);
    });
  });

  describe('defect 3: a string additionalWithholding must not concatenate', () => {
    it('adds a string additionalWithholding instead of appending it', () => {
      /**
       * The QUIET one, and therefore the worse one on a filed return. Pre-fix:
       *   federalWithholding -> '220005000'
       *   totalWithholding   -> '28323.25000'
       * The second is within rounding distance of the correct $28,323.20, so
       * it is unspottable by eye — and both downstream consumers coerce it
       * silently (`netAmount` via `-`, `calculateSharesToWithhold` via `*`).
       */
      const r = calc({
        employeeProfile: { ...TX_SINGLE, additionalWithholding: '5000' }
      });

      expect(r.summary.federalWithholding).toBeCloseTo(27000, 2);
      expect(r.summary.totalWithholding).toBeCloseTo(33323.20, 2);
      expect(typeof r.summary.federalWithholding).toBe('number');
      expect(typeof r.summary.totalWithholding).toBe('number');
      // The specific corrupt strings, named so a regression is unambiguous.
      expect(String(r.summary.federalWithholding)).not.toBe('220005000');
      expect(String(r.summary.totalWithholding)).not.toBe('28323.25000');
    });

    it('agrees with the numeric equivalent', () => {
      const numeric = calc({
        employeeProfile: { ...TX_SINGLE, additionalWithholding: 5000 }
      });
      const stringy = calc({
        employeeProfile: { ...TX_SINGLE, additionalWithholding: '5000' }
      });

      expect(stringy.summary).toEqual(numeric.summary);
    });

    it('keeps netAmount consistent with the corrected total', () => {
      // `netAmount` coerced the string silently, so it LOOKED plausible while
      // disagreeing with the figure beside it. Post-fix the two must agree by
      // construction.
      const r = calc({
        employeeProfile: { ...TX_SINGLE, additionalWithholding: '5000' }
      });

      expect(r.summary.netAmount).toBeCloseTo(
        NSO_EVENT.grossAmount - r.summary.totalWithholding, 2
      );
    });
  });

  describe('defect 4: an absent additionalWithholding must not produce NaN', () => {
    it('reports a real federalWithholding when the field is omitted', () => {
      /**
       * NOT IN THE ORIGINAL FILING, and not a string problem. The field is
       * optional and most profiles omit it, so `22000 + undefined` is NaN —
       * which `JSON.stringify` renders as `null`. So `federalWithholding` was
       * `null` for the MAJORITY of calls, including on the otherwise entirely
       * correct path, while `totalWithholding` beside it was right.
       *
       * The issue's own "correct" column shows this field as correct. It was
       * not.
       */
      const r = calc({ employeeProfile: { filingStatus: 'single', state: 'TX' } });

      expect(Number.isNaN(r.summary.federalWithholding)).toBe(false);
      expect(r.summary.federalWithholding).toBeCloseTo(22000, 2);
      expect(JSON.parse(JSON.stringify(r.summary)).federalWithholding)
        .toBeCloseTo(22000, 2);
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['an empty string', '']
    ])('treats %s additionalWithholding as none, not as NaN', (_label, additionalWithholding) => {
      const r = calc({
        employeeProfile: { ...TX_SINGLE, additionalWithholding }
      });

      expect(Number.isNaN(r.summary.federalWithholding)).toBe(false);
      expect(r.summary.federalWithholding).toBeCloseTo(22000, 2);
      expect(r.summary.totalWithholding).toBeCloseTo(28323.20, 2);
    });

    it('keeps a legitimate additionalWithholding of exactly 0', () => {
      // A 0 is a real, deliberate value and must stay 0 rather than being
      // treated as absent — the falsy-zero distinction, on a tax field.
      const r = calc({
        employeeProfile: { ...TX_SINGLE, additionalWithholding: 0 }
      });

      expect(r.summary.federalWithholding).toBeCloseTo(22000, 2);
      expect(r.summary.totalWithholding).toBeCloseTo(28323.20, 2);
    });

    it('never emits NaN anywhere in the summary, for any input shape', () => {
      // A sweep rather than a single field: NaN is silent and any one of these
      // reaching a tax document is the same class of defect.
      for (const profile of [
        { filingStatus: 'single', state: 'TX' },
        { ...TX_SINGLE, additionalWithholding: undefined },
        { ...TX_SINGLE, additionalWithholding: null },
        { ...TX_SINGLE, additionalWithholding: '' },
        { ...TX_SINGLE, additionalWithholding: 0 },
        { ...TX_SINGLE, additionalWithholding: '5000' }
      ]) {
        for (const ytdWages of [0, 90000, '90000', 1500000, '1500000']) {
          const r = calc({ employeeProfile: profile, ytdWages });
          for (const [key, value] of Object.entries(r.summary)) {
            expect(Number.isNaN(value)).toBe(false);
            expect(`${key}=${value}`).not.toMatch(/NaN/);
          }
        }
      }
    });
  });

  describe('defect 5: Social Security wages must not go negative', () => {
    /**
     * NOT in the filing, and NOT a string-coercion problem — it reproduces
     * identically on pristine `main` with all-numeric inputs. Found because
     * the absurd-result guard caught it inside an unrelated sweep case, which
     * is the clearest argument available for building that guard at all.
     *
     * `ssWages = SOCIAL_SECURITY_WAGE_BASE - ytdWages` goes negative for
     * anyone whose YTD wages already exceed the $168,600 wage base — the
     * normal situation for exactly the high earners this branch handles.
     *
     * SCOPE, measured precisely, because my own first reading of it was wrong:
     * `totalWithholding` is NOT corrupted. The `ssWithholding > 0` check
     * guards the accumulation as well as the line item, so the negative never
     * reaches the total and the total is right. What ships wrong is
     * `summary.socialSecurityWithholding`, which reports the raw negative —
     * an internally contradictory summary, where a component is negative while
     * the total that supposedly includes it is correct. Recorded this way
     * rather than as "under-withholds by $82K", which is what it looked like
     * before I traced the guard.
     */
    it.each([
      [1500000, -82546.80],
      [950000, -48446.80],
      [200000, -1946.80]
    ])('reports 0, not a negative, for ytdWages %s', (ytdWages, formerlyReported) => {
      const r = calc({ ytdWages, ytdSocialSecurity: 0 });

      expect(r.summary.socialSecurityWithholding).toBe(0);
      expect(r.summary.socialSecurityWithholding).not.toBeCloseTo(formerlyReported, 2);
      expect(r.summary.socialSecurityWithholding).toBeGreaterThanOrEqual(0);
    });

    it('keeps totalWithholding unchanged, since it was already correct', () => {
      /**
       * The no-regression half, and the reason this fix is safe: the total was
       * right before and must stay right. A "fix" that started ADDING the
       * clamped 0 where nothing was added before would be a no-op; one that
       * started adding a positive figure would OVER-withhold a high earner.
       */
      const r = calc({ ytdWages: 1500000, ytdSocialSecurity: 0 });

      // 37% federal on $100,000 + Medicare HI + Additional Medicare.
      expect(r.summary.totalWithholding).toBeCloseTo(39350, 2);
      expect(r.summary.totalWithholding).toBe(
        r.withholdings.reduce((s, w) => s + w.withholdingAmount, 0)
      );
    });

    it('still withholds full OASDI for someone below the wage base', () => {
      // Availability: the clamp must not suppress a legitimate OASDI
      // withholding for the ordinary case.
      const r = calc({ ytdWages: 90000, ytdSocialSecurity: 0 });

      expect(r.summary.socialSecurityWithholding).toBeCloseTo(4873.20, 2);
    });

    it('reports a non-negative baseAmount on every emitted line', () => {
      // `baseAmount` was reporting a negative wage base whenever the line was
      // emitted, which would print a negative taxable base on a tax summary.
      for (const ytdWages of [0, 90000, 168600, 200000, 950000, 1500000]) {
        const r = calc({ ytdWages, ytdSocialSecurity: 0 });
        for (const w of r.withholdings) {
          expect(w.baseAmount).toBeGreaterThanOrEqual(0);
        }
      }
    });
  });

  describe('availability: an unusable input must not silently become $0', () => {
    it('does not under-withhold by treating an unparseable ytdWages as $0', () => {
      /**
       * `numericField`'s DEFAULT fallback is 0, and for `ytdWages` a silent 0
       * means "this person has earned nothing this year" — which skips the
       * $1M supplemental threshold and the Additional Medicare threshold
       * entirely, UNDER-withholding a high earner. A wrong number on an IRS
       * filing in the opposite direction, and invisible, so it must be refused
       * rather than defaulted.
       */
      expect(() => calc({ ytdWages: 'not-a-number' }))
        .toThrow(/usable|invalid/i);
    });

    it('treats a genuinely absent ytdWages as $0, which is its real default', () => {
      // Absence is different from garbage: the parameter's own default is 0
      // and a first-of-year exercise legitimately has no YTD wages.
      const r = TaxWithholdingService.calculateWithholding({
        ...NSO_EVENT,
        employeeProfile: TX_SINGLE
      });

      expect(r.summary.totalWithholding).toBeGreaterThan(0);
      expect(Number.isNaN(r.summary.totalWithholding)).toBe(false);
    });

    it('refuses an unparseable ordinaryIncome rather than withholding $0', () => {
      // A $0 ordinary income produces $0 of withholding on a real exercise —
      // under-withholding, silently.
      expect(() => calc({ ordinaryIncome: 'abc' })).toThrow(/usable|invalid/i);
    });
  });

  describe('the absurd-result guard: impossible figures must not reach a certificate', () => {
    it('refuses a withholding that exceeds the gross amount', () => {
      /**
       * The consumer-side check, which exists because the arithmetic fix alone
       * would leave the NEXT instance of this defect family silently
       * printable. Withholding more than the entire gross is impossible, and
       * it is the signature shared by every corruption in this issue.
       *
       * Tested via a deliberately absurd additionalWithholding rather than by
       * reintroducing a string, so it fails independently of defects 1-4 —
       * which is what makes the producer fix unable to mask it.
       */
      expect(() => calc({
        grossAmount: 1000,
        ordinaryIncome: 1000,
        employeeProfile: { ...TX_SINGLE, additionalWithholding: 500000 }
      })).toThrow(/exceed|impossible|gross/i);
    });

    it('allows withholding that is large but legitimately below the gross', () => {
      /**
       * AVAILABILITY, and the case a too-eager guard breaks. A $1M+ earner's
       * 37% supplemental withholding plus Additional Medicare is a large
       * number and entirely valid. If this throws, the fix has blocked real
       * exercises with no workaround — strictly worse than the bug.
       */
      const r = calc({ ytdWages: 1500000, ytdSocialSecurity: 176100 });

      expect(r.summary.totalWithholding).toBeGreaterThan(37000);
      expect(r.summary.totalWithholding).toBeLessThan(NSO_EVENT.grossAmount);
      expect(r.summary.netAmount).toBeGreaterThan(0);
    });

    it('refuses NOTHING across 96 legitimate combinations, and records the margin', () => {
      /**
       * The availability case that matters most, and the one that would be
       * cheapest to get wrong later. Every filing status, YTD wages from $0 to
       * $2M, CA rates, and voluntary additional withholding up to $40,000 on a
       * $100,000 NSO spread. None may be refused.
       *
       * It also PINS THE MEASURED MARGIN, which is tighter than it looks: the
       * worst legitimate case reaches ~89.6% of gross, because an NSO's
       * `grossAmount` is the SPREAD rather than the sale proceeds, so 37%
       * federal + 10.23% CA + FICA already consumes over half of it.
       *
       * This assertion exists so that anyone tempted to "harden" the guard
       * into a percentage ceiling — 80%, or 90% — fails here instead of
       * silently blocking real exercises with no workaround. That is the
       * #1809 outcome, where the fix was worse than the bug.
       */
      let worst = 0;
      let refused = 0;

      for (const ytdWages of [0, 100000, 168600, 200000, 1000000, 2000000]) {
        for (const filingStatus of ['single', 'married_filing_jointly',
          'married_filing_separately', 'head_of_household']) {
          for (const additionalWithholding of [0, 1000, 10000, 40000]) {
            try {
              const r = TaxWithholdingService.calculateNSOExerciseWithholding({
                exercisePrice: 1,
                fmvAtExercise: 2,
                sharesExercised: 100000,
                employeeProfile: {
                  filingStatus, stateCode: 'CA', state: 'CA', additionalWithholding
                },
                ytdWages,
                ytdSocialSecurity: 0
              });
              worst = Math.max(worst, r.summary.totalWithholding / 100000);
            } catch (err) {
              refused += 1;
            }
          }
        }
      }

      expect(refused).toBe(0);
      // Under the impossible-by-definition bound, but genuinely close to it.
      expect(worst).toBeLessThan(1);
      expect(worst).toBeGreaterThan(0.85);
    });

    it('never yields a negative sharesIssued through the real chain', () => {
      /**
       * The end of the propagation path, and the reason this issue is
       * CRITICAL rather than cosmetic:
       *
       *   exerciseService.js:938
       *     sharesIssued = sharesRequested - (taxWithholding.sharesToWithhold || 0)
       *
       * so a corrupt withholding printed -412,952,021 shares onto a stock
       * certificate. Exercised through the real `calculateSharesToWithhold`
       * rather than a reimplementation, so the chain is the one that ships.
       */
      const sharesRequested = 100000;
      const sharePrice = 2.00;

      for (const ytdWages of [0, 90000, '90000', 950000, '950000']) {
        const r = calc({ ytdWages, ytdSocialSecurity: 0 });
        const sharesToWithhold = TaxWithholdingService.calculateSharesToWithhold(
          r.summary.totalWithholding, sharePrice
        );
        const sharesIssued = sharesRequested - sharesToWithhold;

        expect(Number.isFinite(sharesToWithhold)).toBe(true);
        expect(sharesToWithhold).toBeGreaterThan(0);
        expect(sharesIssued).toBeGreaterThan(0);
        expect(sharesIssued).toBeLessThanOrEqual(sharesRequested);
      }
    });

    it('reproduces the exact certificate figures from the filing, corrected', () => {
      // The issue's worked example, end to end: 14,445 withheld and 85,555
      // issued, not 413,052,021 and -412,952,021.
      const r = calc({ ytdWages: '90000', ytdSocialSecurity: '0' });
      const sharesToWithhold = TaxWithholdingService.calculateSharesToWithhold(
        r.summary.totalWithholding, 2.00
      );

      expect(sharesToWithhold).toBe(14445);
      expect(100000 - sharesToWithhold).toBe(85555);
    });
  });
});
