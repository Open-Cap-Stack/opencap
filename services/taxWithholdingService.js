/**
 * Tax Withholding Service
 * Feature: Issue #72 - Tax Withholding Calculator
 */
const TaxWithholding = require('../models/TaxWithholding');
// Issue #1952: every money figure that reaches a `+` or a threshold comparison
// here is coerced first. #1220 measured, against live production rows, that
// ZeroDB returns fields declared `type: 'number'` as STRINGS, and #1189
// records that the base model enforces no types on read — so `+` concatenates
// and a derived threshold comparison then fires on a number ~1000x too large.
// The shared helper rather than a local `Number()`: #1784/#1799 made this one
// rule after six local copies drifted.
const { numericField } = require('../utils/numericField');

/**
 * Issue #1952: a money input that must be a number before it is summed.
 *
 * WHY NOT A BARE `numericField`. Its DEFAULT fallback is 0, and a silent 0
 * here is the dangerous direction on an IRS filing: a `ytdWages` that failed
 * to parse becoming "$0 earned this year" skips BOTH the $1,000,000
 * supplemental-wage threshold and the Additional Medicare threshold, so a high
 * earner is UNDER-withheld. That is a wrong number on a filed return in the
 * opposite direction from this issue's, and it is invisible — strictly worse
 * than the loud nonsense being fixed, which is the #1779/#1809 trap
 * `numericField`'s own header warns about.
 *
 * `numericField` alone is also insufficient as a presence check, because
 * `Number()` maps several absent-ish values to a FINITE 0:
 *
 *   Number(null) === 0   Number('') === 0   Number('   ') === 0   Number([]) === 0
 *
 * So absence is decided by SHAPE and only then coerced. An absent value takes
 * the caller's declared default (0 for a YTD figure is correct — a
 * first-of-year exercise genuinely has no YTD wages); a PRESENT but
 * unparseable value is refused by name.
 *
 * @param {*} value - the stored or supplied figure
 * @param {string} label - field name, used in the refusal message
 * @param {number} whenAbsent - value to use when genuinely absent
 * @returns {number}
 * @throws {Error} when present but not a usable number
 */
const moneyInput = (value, label, whenAbsent = 0) => {
  const absent = value === undefined
    || value === null
    || (typeof value === 'string' && value.trim() === '');
  if (absent) return whenAbsent;

  const n = numericField(value, null);
  if (n === null) {
    throw new Error(`${label} is not a usable amount: ${JSON.stringify(value)}`);
  }
  return n;
};

// 2024 Federal Tax Brackets (Supplemental wage flat rate)
const FEDERAL_SUPPLEMENTAL_RATE = 0.22; // 22% flat rate for supplemental wages up to $1M
const FEDERAL_SUPPLEMENTAL_RATE_EXCESS = 0.37; // 37% rate for supplemental wages over $1M
const SUPPLEMENTAL_WAGE_THRESHOLD = 1000000; // $1M threshold for higher rate

// 2024 FICA rates
const SOCIAL_SECURITY_RATE = 0.062;
const SOCIAL_SECURITY_WAGE_BASE = 168600; // 2024 wage base
const MEDICARE_RATE = 0.0145;
const ADDITIONAL_MEDICARE_RATE = 0.009;
const ADDITIONAL_MEDICARE_THRESHOLD = {
  single: 200000,
  married_filing_jointly: 250000,
  married_filing_separately: 125000,
  head_of_household: 200000
};

// State tax rates (simplified - major states only)
const STATE_TAX_RATES = {
  CA: { rate: 0.1023, hasSupplemental: true, supplementalRate: 0.1023 },
  NY: { rate: 0.0685, hasSupplemental: true, supplementalRate: 0.1125 },
  TX: { rate: 0, hasSupplemental: false },
  FL: { rate: 0, hasSupplemental: false },
  WA: { rate: 0, hasSupplemental: false },
  MA: { rate: 0.05, hasSupplemental: true, supplementalRate: 0.05 },
  IL: { rate: 0.0495, hasSupplemental: true, supplementalRate: 0.0495 },
  PA: { rate: 0.0307, hasSupplemental: true, supplementalRate: 0.0307 },
  NJ: { rate: 0.0637, hasSupplemental: true, supplementalRate: 0.0637 },
  CO: { rate: 0.044, hasSupplemental: true, supplementalRate: 0.044 }
};

class TaxWithholdingService {
  /**
   * Calculate withholding for NSO exercise
   */
  static calculateNSOExerciseWithholding(params) {
    const {
      exercisePrice,
      fmvAtExercise,
      sharesExercised,
      employeeProfile,
      ytdWages = 0,
      ytdSocialSecurity = 0
    } = params;

    // NSO spread is ordinary income
    const spread = fmvAtExercise - exercisePrice;
    const ordinaryIncome = spread * sharesExercised;

    return this.calculateWithholding({
      grossAmount: ordinaryIncome,
      ordinaryIncome,
      eventType: 'nso_exercise',
      employeeProfile,
      ytdWages,
      ytdSocialSecurity
    });
  }

  /**
   * Calculate withholding for ISO exercise (AMT only)
   */
  static calculateISOExerciseWithholding(params) {
    const {
      exercisePrice,
      fmvAtExercise,
      sharesExercised,
      employeeProfile
    } = params;

    // ISO spread is AMT preference item, not ordinary income
    const spread = fmvAtExercise - exercisePrice;
    const amtIncome = spread * sharesExercised;

    // ISOs don't have regular withholding, only potential AMT
    const withholdings = [];
    let totalWithholding = 0;

    if (employeeProfile.isSubjectToAMT && amtIncome > 0) {
      // Simplified AMT calculation (26% rate)
      const amtWithholding = amtIncome * 0.26;
      withholdings.push({
        type: 'amt',
        rate: 0.26,
        baseAmount: amtIncome,
        withholdingAmount: amtWithholding,
        notes: 'AMT preference item - voluntary withholding'
      });
      totalWithholding = amtWithholding;
    }

    return {
      income: {
        grossAmount: amtIncome,
        ordinaryIncome: 0,
        capitalGains: { shortTerm: 0, longTerm: 0 },
        amtIncome
      },
      withholdings,
      summary: {
        totalWithholding,
        federalWithholding: 0,
        stateWithholding: 0,
        localWithholding: 0,
        socialSecurityWithholding: 0,
        medicareWithholding: 0,
        additionalMedicare: 0,
        netAmount: amtIncome - totalWithholding
      }
    };
  }

  /**
   * Calculate withholding for RSU vest
   */
  static calculateRSUVestWithholding(params) {
    const {
      fmvAtVest,
      sharesVested,
      employeeProfile,
      ytdWages = 0,
      ytdSocialSecurity = 0
    } = params;

    // RSU vest is ordinary income at full FMV
    const ordinaryIncome = fmvAtVest * sharesVested;

    return this.calculateWithholding({
      grossAmount: ordinaryIncome,
      ordinaryIncome,
      eventType: 'rsu_vest',
      employeeProfile,
      ytdWages,
      ytdSocialSecurity
    });
  }

  /**
   * Main withholding calculation
   */
  static calculateWithholding(params) {
    const {
      eventType,
      employeeProfile
    } = params;

    /**
     * Issue #1952: coerced ONCE, here, and the coerced locals are used
     * everywhere below. Coercing at each use site instead would be the
     * six-copies drift #1784/#1799 named, and it is also how defects 1 and 2
     * came to differ from the guards two lines above them: `ytdWages >= 1e6`
     * was safe (numeric RHS) while `ytdWages + ordinaryIncome` was not, on
     * the SAME variable. One definition makes that divergence impossible.
     */
    const grossAmount = moneyInput(params.grossAmount, 'grossAmount');
    const ordinaryIncome = moneyInput(params.ordinaryIncome, 'ordinaryIncome');
    const ytdWages = moneyInput(params.ytdWages, 'ytdWages');
    const ytdSocialSecurity = moneyInput(params.ytdSocialSecurity, 'ytdSocialSecurity');
    const additionalWithholding = moneyInput(
      employeeProfile?.additionalWithholding, 'additionalWithholding'
    );

    const withholdings = [];
    let totalWithholding = 0;

    // T0-8: Federal withholding - two-tier supplemental rate
    // IRS requires 22% on first $1M of supplemental wages, 37% on excess
    //
    // Issue #1952 defect 1: this `+` concatenated. With `ytdWages` as ZeroDB
    // returns it, `'90000' + 100000` is `'90000100000'` — ninety BILLION — so
    // the `else if` below believed a $90,000 earner had crossed the $1,000,000
    // supplemental threshold, split $100,000 of income into a $910,000 tier
    // and a NEGATIVE $810,000 tier, and produced -$99,500 of federal
    // withholding. Both operands are numbers now.
    const cumulativeSupplemental = ytdWages + ordinaryIncome;
    let federalWithholding = 0;

    if (ytdWages >= SUPPLEMENTAL_WAGE_THRESHOLD) {
      // All of this income is above $1M threshold
      federalWithholding = ordinaryIncome * FEDERAL_SUPPLEMENTAL_RATE_EXCESS;
      withholdings.push({
        type: 'federal',
        rate: FEDERAL_SUPPLEMENTAL_RATE_EXCESS,
        baseAmount: ordinaryIncome,
        withholdingAmount: federalWithholding,
        notes: 'Federal supplemental wage rate (excess over $1M)'
      });
    } else if (cumulativeSupplemental > SUPPLEMENTAL_WAGE_THRESHOLD) {
      // Part at 22%, part at 37%
      const amountAt22 = SUPPLEMENTAL_WAGE_THRESHOLD - ytdWages;
      const amountAt37 = ordinaryIncome - amountAt22;
      const withholding22 = amountAt22 * FEDERAL_SUPPLEMENTAL_RATE;
      const withholding37 = amountAt37 * FEDERAL_SUPPLEMENTAL_RATE_EXCESS;
      federalWithholding = withholding22 + withholding37;

      withholdings.push({
        type: 'federal',
        rate: FEDERAL_SUPPLEMENTAL_RATE,
        baseAmount: amountAt22,
        withholdingAmount: withholding22,
        notes: 'Federal supplemental wage rate (first $1M)'
      });
      withholdings.push({
        type: 'federal',
        rate: FEDERAL_SUPPLEMENTAL_RATE_EXCESS,
        baseAmount: amountAt37,
        withholdingAmount: withholding37,
        notes: 'Federal supplemental wage rate (excess over $1M)'
      });
    } else {
      // All under $1M threshold
      federalWithholding = ordinaryIncome * FEDERAL_SUPPLEMENTAL_RATE;
      withholdings.push({
        type: 'federal',
        rate: FEDERAL_SUPPLEMENTAL_RATE,
        baseAmount: ordinaryIncome,
        withholdingAmount: federalWithholding,
        notes: 'Federal supplemental wage rate'
      });
    }
    totalWithholding += federalWithholding;

    // State withholding
    const stateInfo = STATE_TAX_RATES[employeeProfile.stateCode];
    let stateWithholding = 0;
    if (stateInfo && stateInfo.rate > 0) {
      const stateRate = stateInfo.hasSupplemental ? stateInfo.supplementalRate : stateInfo.rate;
      stateWithholding = ordinaryIncome * stateRate;
      withholdings.push({
        type: 'state',
        jurisdiction: employeeProfile.stateCode,
        rate: stateRate,
        baseAmount: ordinaryIncome,
        withholdingAmount: stateWithholding,
        notes: stateInfo.hasSupplemental ? 'State supplemental rate' : 'State flat rate'
      });
      totalWithholding += stateWithholding;
    }

    // Social Security
    //
    // Issue #1952 defect 2: the same concatenation, feeding the Additional
    // Medicare threshold below. `'90000100000' - 200000` is 89,999,900,000,
    // times 0.009 -> $809,999,100 of Additional Medicare tax on income that
    // owes none. Social Security itself ESCAPED, because both its guard
    // (`ytdSocialSecurity >= WAGE_BASE`) and its base calculation
    // (`WAGE_BASE - ytdWages`) have a number on the other side — which is
    // exactly why the corrupt response looked partially plausible, with
    // penny-exact OASDI beside eight hundred million of Medicare.
    const cumulativeWages = ytdWages + ordinaryIncome;
    let ssWages = ordinaryIncome;

    if (ytdSocialSecurity >= SOCIAL_SECURITY_WAGE_BASE) {
      ssWages = 0;
    } else if (cumulativeWages > SOCIAL_SECURITY_WAGE_BASE) {
      /**
       * Issue #1952, a FIFTH defect — found by the absurd-result guard below
       * catching it in a sweep case, not reported in the filing, and NOT a
       * string-coercion problem: it reproduces identically on pristine `main`
       * with all-numeric inputs.
       *
       * `SOCIAL_SECURITY_WAGE_BASE - ytdWages` goes NEGATIVE for anyone whose
       * YTD wages already exceed the $168,600 wage base, which is the normal
       * situation for exactly the high earners this branch exists to handle:
       *
       *   ytdWages 1,500,000 -> ssWages -1,331,400 -> ss -$82,546.80
       *   ytdWages   950,000 -> ssWages   -781,400 -> ss -$48,446.80
       *   ytdWages   200,000 -> ssWages    -31,400 -> ss  -$1,946.80
       *
       * SCOPE, measured precisely rather than assumed — my own first reading
       * of this was wrong and is corrected here. `totalWithholding` is NOT
       * affected: the `ssWithholding > 0` check below guards the accumulation
       * as well as the line item, so the negative never reaches the total, and
       * the total is right. What ships wrong is `summary.socialSecurityWithholding`,
       * which reports the raw negative — an internally contradictory summary
       * where a component is negative while the total that supposedly includes
       * it is correct.
       *
       * The real floor is 0: once YTD wages have passed the wage base there is
       * no remaining OASDI room, which is the same answer the
       * `ytdSocialSecurity >= WAGE_BASE` branch above already gives. Clamping
       * here rather than at the withholding keeps `baseAmount` honest too —
       * it was reporting a negative wage base on the line item whenever the
       * line was emitted.
       */
      ssWages = Math.max(0, SOCIAL_SECURITY_WAGE_BASE - ytdWages);
    }

    const ssWithholding = ssWages * SOCIAL_SECURITY_RATE;
    if (ssWithholding > 0) {
      withholdings.push({
        type: 'social_security',
        rate: SOCIAL_SECURITY_RATE,
        baseAmount: ssWages,
        withholdingAmount: ssWithholding,
        notes: ssWages < ordinaryIncome ? 'Partial - wage base reached' : 'Full OASDI'
      });
      totalWithholding += ssWithholding;
    }

    // Medicare
    const medicareWithholding = ordinaryIncome * MEDICARE_RATE;
    withholdings.push({
      type: 'medicare',
      rate: MEDICARE_RATE,
      baseAmount: ordinaryIncome,
      withholdingAmount: medicareWithholding,
      notes: 'Medicare HI'
    });
    totalWithholding += medicareWithholding;

    // Additional Medicare (over threshold)
    const threshold = ADDITIONAL_MEDICARE_THRESHOLD[employeeProfile.filingStatus];
    let additionalMedicare = 0;

    if (cumulativeWages > threshold) {
      const additionalMedicareBase = ytdWages > threshold
        ? ordinaryIncome
        : cumulativeWages - threshold;
      additionalMedicare = additionalMedicareBase * ADDITIONAL_MEDICARE_RATE;

      withholdings.push({
        type: 'medicare',
        rate: ADDITIONAL_MEDICARE_RATE,
        baseAmount: additionalMedicareBase,
        withholdingAmount: additionalMedicare,
        notes: 'Additional Medicare tax (over threshold)'
      });
      totalWithholding += additionalMedicare;
    }

    // Additional voluntary withholding
    //
    // Issue #1952 defect 3: `employeeProfile.additionalWithholding` was used
    // raw here and at the summary below. The `> 0` guard COERCES and passes,
    // so a stored `'5000'` reached both accumulations:
    //
    //   federalWithholding -> '220005000'
    //   totalWithholding   -> '28323.25000'
    //
    // The second is the quieter and therefore worse one: $28,323.25 is within
    // rounding distance of the correct $28,323.20, so it is unspottable by
    // eye, and both downstream consumers silently coerce it (`netAmount` via
    // `-`, `calculateSharesToWithhold` via `*`).
    if (additionalWithholding > 0) {
      withholdings.push({
        type: 'federal',
        rate: 0,
        baseAmount: 0,
        withholdingAmount: additionalWithholding,
        notes: 'Employee requested additional withholding'
      });
      totalWithholding += additionalWithholding;
    }

    const summary = {
      totalWithholding,
      /**
       * Issue #1952 defect 4, which was NOT in the original filing and is not
       * a string problem at all. This read `employeeProfile.additionalWithholding`
       * unguarded, and the field is OPTIONAL — most profiles omit it. So
       * `22000 + undefined` is `NaN`, which `JSON.stringify` renders as
       * `null`, and `summary.federalWithholding` was `null` for the MAJORITY
       * of calls, including on the otherwise entirely correct path.
       *
       * Note the asymmetry that hid it: `totalWithholding` escaped, because
       * the `> 0` guard above keeps `undefined` out of THAT accumulation and
       * only this line was unguarded. So the response carried a correct total
       * beside a null federal figure, which reads as a serialisation quirk
       * rather than as a defect.
       */
      federalWithholding: federalWithholding + additionalWithholding,
      stateWithholding,
      localWithholding: 0,
      socialSecurityWithholding: ssWithholding,
      medicareWithholding,
      additionalMedicare,
      netAmount: grossAmount - totalWithholding
    };

    TaxWithholdingService.assertWithholdingIsPossible(summary, grossAmount);

    return {
      income: {
        grossAmount,
        ordinaryIncome,
        capitalGains: { shortTerm: 0, longTerm: 0 },
        amtIncome: 0
      },
      withholdings,
      summary
    };
  }

  /**
   * Issue #1952: refuse a withholding result that cannot be true, BEFORE it is
   * persisted, totalled into a certificate, or filed.
   *
   * WHY A CONSUMER-SIDE CHECK AT ALL, when the arithmetic above is now
   * correct. Because the arithmetic fix alone would leave the NEXT instance of
   * this defect family silently printable. The propagation path is:
   *
   *   calculateSharesToWithhold(totalWithholding, price)
   *     -> exerciseService.js:938
   *        sharesIssued = sharesRequested - taxWithholding.sharesToWithhold
   *
   * so a corrupt figure printed **-412,952,021 shares** onto a stock
   * certificate. Nothing between the arithmetic and the certificate asked
   * whether the number was possible. This is the producer/consumer split
   * #1898 argues for, and it is why this guard is mutation-tested separately
   * from the coercion: reverting either alone must fail a distinct test, or
   * the producer fix masks the missing consumer check.
   *
   * WHAT IT DELIBERATELY DOES *NOT* DO — the availability half, which is the
   * easier half to get wrong and the more damaging one. A guard that fires on
   * a merely LARGE withholding turns a wrong number into a BLOCKED EXERCISE:
   * the optionholder cannot exercise at all and has no workaround, which is
   * the #1809 shape where the fix was worse than the bug. A genuine $1M+
   * supplemental-wage earner owes 37% plus Additional Medicare and must still
   * work. So this refuses only results that are IMPOSSIBLE, never results
   * that are merely big:
   *
   *   - a non-finite figure (NaN/Infinity) anywhere in the summary;
   *   - a negative component (no tax line can be owed in reverse);
   *   - total withholding exceeding the entire gross amount.
   *
   * Every corruption in this issue trips at least one of the three; no valid
   * filing trips any.
   *
   * THE MARGIN IS TIGHTER THAN IT LOOKS, measured rather than assumed, and
   * recorded because it is the thing most likely to bite later. Across 96
   * legitimate combinations — every filing status, YTD wages from $0 to $2M,
   * CA rates, and voluntary additional withholding up to $40,000 on a
   * $100,000 spread — zero were refused, but the WORST legitimate case
   * reached **89.6% of gross**. That is because an NSO's `grossAmount` is the
   * SPREAD, not the sale proceeds (see `calculateNSOExerciseWithholding`),
   * so 37% federal + 10.23% CA + FICA already consumes over half of it, and a
   * large voluntary election consumes much of the rest.
   *
   * So "withholding exceeds gross" is the right bound — it is the only one
   * that is impossible by definition rather than merely unusual — but it is
   * NOT comfortably clear of reality. Do not tighten it to a percentage
   * without re-measuring: an 80% or 90% ceiling would refuse real exercises
   * today, which is the blocked-exercise outcome this guard is explicitly
   * written to avoid.
   *
   * @param {Object} summary - the assembled summary
   * @param {number} grossAmount - the event's gross amount
   * @throws {Error} when the result cannot be a true withholding
   */
  static assertWithholdingIsPossible(summary, grossAmount) {
    for (const [field, value] of Object.entries(summary)) {
      if (!Number.isFinite(value)) {
        throw new Error(
          `Withholding calculation produced an impossible ${field}: ${value}`
        );
      }
    }

    // `netAmount` is excluded: it is gross minus total and is checked by the
    // total's own bound below. Every other line is a tax owed, and a negative
    // tax owed is the signature of defect 1's inverted tier.
    for (const field of ['totalWithholding', 'federalWithholding',
      'stateWithholding', 'localWithholding', 'socialSecurityWithholding',
      'medicareWithholding', 'additionalMedicare']) {
      if (summary[field] < 0) {
        throw new Error(
          `Withholding calculation produced a negative ${field}: ${summary[field]}`
        );
      }
    }

    if (summary.totalWithholding > grossAmount) {
      throw new Error(
        `Withholding of ${summary.totalWithholding} exceeds the gross amount of `
        + `${grossAmount}; refusing to report an impossible withholding`
      );
    }
  }

  /**
   * Calculate shares to withhold (sell-to-cover)
   */
  static calculateSharesToWithhold(totalWithholding, sharePrice) {
    // Add a small buffer for price fluctuation
    const buffer = 1.02; // 2% buffer
    return Math.ceil((totalWithholding * buffer) / sharePrice);
  }

  /**
   * Create and save a tax withholding record
   */
  static async createWithholdingRecord(params) {
    const {
      companyId,
      employeeId,
      eventType,
      sourceType,
      sourceId,
      taxYear,
      eventDate,
      calculationParams,
      userId
    } = params;

    let result;
    switch (eventType) {
      case 'nso_exercise':
        result = this.calculateNSOExerciseWithholding(calculationParams);
        break;
      case 'iso_exercise':
        result = this.calculateISOExerciseWithholding(calculationParams);
        break;
      case 'rsu_vest':
        result = this.calculateRSUVestWithholding(calculationParams);
        break;
      default:
        result = this.calculateWithholding(calculationParams);
    }

    // Issue #1487: same Mongoose-pattern leftover as financialDataService's
    // two import paths. `models/TaxWithholding.js` is built by
    // `createModel(...)`, which returns a plain object with `.create()`, not a
    // class — verified: `new TaxWithholding({})` throws
    // "TaxWithholding is not a constructor".
    //
    // DEAD TODAY: `createWithholdingRecord` has no callers (the reachable
    // paths use the pure `calculate*` / `getWithholdingEstimate` functions,
    // which do not persist). Fixed anyway because this is the only write path
    // on an otherwise live service, so the first caller to wire it up would
    // inherit a function that cannot persist anything — and unlike the import
    // paths, where a per-row catch turned the throw into a silent
    // all-rows-failed, here it would surface as an unhandled 500.
    const withholding = await TaxWithholding.create({
      companyId,
      employeeId,
      eventType,
      sourceType,
      sourceId,
      taxYear,
      eventDate,
      income: result.income,
      employeeProfile: calculationParams.employeeProfile,
      withholdings: result.withholdings,
      summary: result.summary,
      method: 'supplemental',
      createdBy: userId
    });

    return withholding;
  }

  /**
   * Get withholding estimate for planning purposes
   */
  static getWithholdingEstimate(params) {
    const { eventType } = params;

    switch (eventType) {
      case 'nso_exercise':
        return this.calculateNSOExerciseWithholding(params);
      case 'iso_exercise':
        return this.calculateISOExerciseWithholding(params);
      case 'rsu_vest':
        return this.calculateRSUVestWithholding(params);
      default:
        return this.calculateWithholding(params);
    }
  }
}

module.exports = TaxWithholdingService;
