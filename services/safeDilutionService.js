/**
 * SAFE Dilution Service
 * Issue #200: Implement Dilution Calculator Backend
 *
 * Service for calculating dilution from SAFE conversions.
 * Handles valuation cap and discount rate scenarios.
 */

const DilutionCalculation = require('../models/DilutionCalculation');
const databaseAdapter = require('./databaseAdapter');
// Issue #1779: ZeroDB returns numeric fields as STRINGS for real rows (#1220
// measured this on live data), and `+` on strings CONCATENATES while `<`/`>`
// compare LEXICOGRAPHICALLY. This service had both failure modes. Shared util
// rather than a fourth private copy — utils/numericField.js records why.
const { numericField } = require('../utils/numericField');

/**
 * Issue #1786: `discountRate` has TWO legitimate units in this codebase, and
 * the boundary between them is here. Written down because the previous state
 * — correct code with the convention undocumented — is exactly how #1518's
 * `liquidationPreference` ambiguity consumed four separate PRs (#1610, #1524,
 * #1620 and the original), each reader re-guessing the unit.
 *
 *   A STORED SAFE ROW holds a FRACTION.
 *     `models/SAFE.js:29` constrains it: `{ type: 'number', min: 0, max: 1 }`.
 *     `max: 1` settles it — 20% is stored as 0.2, and 20 is not representable.
 *     Corroborated by every other reader of a row:
 *       models/SAFEConversion.js:326      seriesPrice * (1 - discountRate)
 *       services/valuation409APdfService  fmtPct(Number(x) * 100)
 *       models/ConvertibleNote.js         Number(x) * 100
 *
 *   THIS SERVICE'S PUBLIC API takes a PERCENT.
 *     `controllers/dilutionController.js:179` validates the value it forwards:
 *       `if (discountRate < 0 || discountRate > 100) -> 400`
 *     So `calculateSAFEDilution` and `compareConversionMethods` receive 20 for
 *     20%, and their `/ 100` below is CORRECT. Do not "fix" it: dropping the
 *     division would turn a correct 20% into 2000% on the only two live
 *     callers (`dilutionController` and `scenarioFundraiseController`).
 *
 * The defect #1786 reports is therefore NOT in either unit — it is the one
 * function that crosses between them without converting. See
 * `calculateMultiSAFEDilution` below.
 *
 * A NOTE ON HOW THIS WAS MISDIAGNOSED, because the trap is reusable: the
 * schema plus three `* 100`-to-display readers correctly establish what a ROW
 * contains, and that is the wrong question for what a PARAMETER receives.
 * #1518 was one true unit with inconsistent readers; this is two deliberate
 * units with a bad conversion at the seam. A sweep keyed on "which readers
 * disagree with the schema" finds the first and misdiagnoses the second.
 */

class SAFEDilutionService {
  /**
   * Calculate SAFE conversion dilution
   *
   * @param {Object} params - Calculation parameters
   * @param {number} [params.discountRate=0] - PERCENT (20 for 20%), not a
   *   fraction. A value taken from a SAFE row must be multiplied by 100 first
   *   — see the unit note above and `calculateMultiSAFEDilution`.
   * @returns {Object} SAFE dilution results
   */
  static async calculateSAFEDilution(params) {
    const {
      companyId,
      scenarioId,
      safeAmount,
      valuationCap,
      discountRate = 0,
      pricePerShare,
      preMoneyValuation,
      existingShares
    } = params;

    // Determine conversion price (lower of cap price or discounted price)
    const capPrice = valuationCap && existingShares > 0
      ? valuationCap / existingShares
      : Infinity;

    const discountedPrice = pricePerShare * (1 - discountRate / 100);
    const conversionPrice = Math.min(capPrice, discountedPrice);

    // Calculate shares from SAFE conversion
    const safeShares = conversionPrice > 0 ? Math.round(safeAmount / conversionPrice) : 0;

    // Calculate post-conversion totals
    const postConversionShares = existingShares + safeShares;
    const dilutionPercentage = postConversionShares > 0
      ? (safeShares / postConversionShares) * 100
      : 0;

    // Calculate SAFE investor ownership
    const safeOwnership = postConversionShares > 0
      ? (safeShares / postConversionShares) * 100
      : 0;

    // Determine which method was used
    let conversionMethod = 'discount';
    if (capPrice < discountedPrice) {
      conversionMethod = 'valuation_cap';
    }

    const results = {
      safeAmount,
      valuationCap,
      discountRate,
      pricePerShare,
      conversionPrice,
      conversionMethod,
      safeShares,
      existingShares,
      postConversionShares,
      dilutionPercentage,
      safeOwnership
    };

    // Save calculation if scenarioId provided
    if (scenarioId) {
      await DilutionCalculation.create({
        scenarioId,
        companyId,
        calculationType: 'safe_conversion',
        inputs: params,
        results
      });
    }

    return results;
  }

  /**
   * Calculate dilution from multiple SAFEs
   *
   * Issue #1786: THIS is the function the unit note above exists for — the one
   * place a stored SAFE ROW (fraction) meets `calculateSAFEDilution`'s
   * parameter (percent). It forwarded `safe.discountRate` straight through,
   * so on a correctly stored `0.2`:
   *
   *     intended (20% off):  pricePerShare * (1 - 20/100)   -> $8.00 of $10
   *     actual:              pricePerShare * (1 - 0.2/100)  -> $9.98
   *
   * A 20% SAFE discount applied as 0.2%. The discounted price lands ~100x too
   * close to the round price, so `Math.min(capPrice, discountedPrice)` almost
   * always selects the CAP instead — `conversionMethod` then reports
   * `'valuation_cap'` when the discount should have won, and `safeShares`,
   * `dilutionPercentage` and `safeOwnership` are all derived from the wrong
   * price. As with #1779's MFN defect, the error direction systematically
   * favours the company over the SAFE holder.
   *
   * LATENT, NOT LIVE: this function has no caller
   * (`grep -rn 'calculateMultiSAFEDilution' controllers/ routes/` finds none).
   * Fixed rather than left alone on #1709's reasoning — a dead function that
   * is silently wrong is worse than no function, because the next person to
   * wire it up reasonably assumes it works.
   *
   * @param {Object} params - Calculation parameters
   * @param {Array} params.safes - SAFE ROWS, whose `discountRate` is a
   *   FRACTION per `models/SAFE.js:29`
   * @returns {Object} Multi-SAFE dilution results
   */
  static async calculateMultiSAFEDilution(params) {
    const {
      companyId,
      scenarioId,
      safes,
      pricePerShare,
      existingShares
    } = params;

    let totalSAFEShares = 0;
    const safeResults = [];

    // Calculate each SAFE conversion
    for (const safe of safes || []) {
      const result = await this.calculateSAFEDilution({
        companyId,
        safeAmount: safe.amount,
        valuationCap: safe.valuationCap,
        // #1786: converted at the seam, fraction -> percent. `numericField`
        // first because a row's value arrives as a STRING (#1220/#1779), and
        // `"0.2" * 100` happens to work while `"0.2" + x` does not — so
        // coercing here keeps the two defect families from interacting.
        discountRate: numericField(safe.discountRate) * 100,
        pricePerShare,
        existingShares,
        preMoneyValuation: safe.preMoneyValuation
      });

      totalSAFEShares += result.safeShares;
      safeResults.push({
        safeId: safe.safeId,
        investorName: safe.investorName,
        ...result
      });
    }

    // Calculate total dilution
    const postConversionShares = existingShares + totalSAFEShares;
    const totalDilution = postConversionShares > 0
      ? (totalSAFEShares / postConversionShares) * 100
      : 0;

    const results = {
      safes: safeResults,
      // #1779: was `sum + s.amount`. On string rows that concatenated —
      // "250000" + "500000" -> "0250000500000" — so a company's total SAFE
      // investment was reported as a digit salad rather than a sum.
      totalSAFEAmount: safes.reduce((sum, s) => sum + numericField(s && s.amount), 0),
      totalSAFEShares,
      existingShares,
      postConversionShares,
      totalDilution
    };

    // Save calculation if scenarioId provided
    if (scenarioId) {
      await DilutionCalculation.create({
        scenarioId,
        companyId,
        calculationType: 'safe_conversion',
        inputs: params,
        results
      });
    }

    return results;
  }

  /**
   * Calculate SAFE conversion with post-money calculation
   * @param {Object} params - Calculation parameters
   * @returns {Object} Post-money SAFE conversion results
   */
  static calculatePostMoneySAFE(params) {
    const {
      safeAmount,
      postMoneyValuation
    } = params;

    // In post-money SAFE, ownership is straightforward
    const safeOwnership = (safeAmount / postMoneyValuation) * 100;

    return {
      safeAmount,
      postMoneyValuation,
      safeOwnership,
      conversionMethod: 'post_money'
    };
  }

  /**
   * Calculate SAFE conversion scenarios (cap vs discount)
   * @param {Object} params - Calculation parameters
   * @returns {Object} Comparison of conversion methods
   */
  static compareConversionMethods(params) {
    const {
      safeAmount,
      valuationCap,
      discountRate,
      pricePerShare,
      existingShares
    } = params;

    // Calculate cap method
    const capPrice = valuationCap && existingShares > 0
      ? valuationCap / existingShares
      : Infinity;
    const capShares = capPrice !== Infinity && capPrice > 0
      ? Math.round(safeAmount / capPrice)
      : 0;

    // Calculate discount method
    const discountedPrice = pricePerShare * (1 - discountRate / 100);
    const discountShares = discountedPrice > 0
      ? Math.round(safeAmount / discountedPrice)
      : 0;

    // Determine which is better for investor
    const betterMethod = capShares > discountShares ? 'valuation_cap' : 'discount';

    return {
      valuationCap: {
        price: capPrice,
        shares: capShares,
        ownership: (capShares / (existingShares + capShares)) * 100
      },
      discount: {
        price: discountedPrice,
        shares: discountShares,
        ownership: (discountShares / (existingShares + discountShares)) * 100
      },
      betterMethod,
      shareDifference: Math.abs(capShares - discountShares)
    };
  }

  /**
   * Get all SAFEs for a company and calculate total dilution
   * @param {string} companyId - Company ID
   * @returns {Object} Total SAFE dilution summary
   */
  static async getCompanySAFEDilution(companyId) {
    const safes = await databaseAdapter.find('SAFE', {
      companyId,
      status: { $in: ['funded', 'active'] }
    });

    // #1779: was `sum + (safe.investmentAmount || 0)`. The `|| 0` guards
    // ABSENCE but not TYPE, so a truthy string passed straight through and
    // concatenated. This is the worst of the four sites because it reads rows
    // DIRECTLY from `databaseAdapter` above with no normalizer anywhere in
    // between, and it is on a live route
    // (GET /api/v1/dilution/safe-summary/:companyId). Measured:
    //
    //     amounts "250000", "500000", "100000"
    //       uncoerced: 0250000500000100000
    //       coerced  : 850000
    const totalSAFEAmount = safes.reduce(
      (sum, safe) => sum + numericField(safe && safe.investmentAmount),
      0
    );
    const safesWithCap = safes.filter(s => s.valuationCap).length;
    const safesWithDiscount = safes.filter(s => s.discountRate).length;

    return {
      totalSAFEs: safes.length,
      totalSAFEAmount,
      safesWithCap,
      safesWithDiscount,
      safes: safes.map(s => ({
        safeId: s.safeId,
        investorName: s.investorName,
        amount: s.investmentAmount,
        valuationCap: s.valuationCap,
        discountRate: s.discountRate,
        type: s.safeType
      }))
    };
  }

  /**
   * Calculate MFN (Most Favored Nation) SAFE terms
   * @param {Array} safes - Array of SAFE objects
   * @returns {Object} MFN terms
   */
  static calculateMFNTerms(safes) {
    let bestValuationCap = Infinity;
    let bestDiscountRate = 0;

    for (const safe of safes || []) {
      // Issue #1779: both comparisons were made on the RAW field, and string
      // operands compare LEXICOGRAPHICALLY:
      //
      //     '9000000' < '10000000'  ->  false   (9M < 10M is true)
      //     '20' > '9'              ->  false   (20 > 9  is true)
      //
      // Verified against this function with two SAFEs ($10M cap / 9% discount
      // and $9M cap / 20% discount):
      //
      //     numbers -> { valuationCap: 9000000,    discountRate: 20 }
      //     strings -> { valuationCap: "10000000", discountRate: "9" }
      //
      // So on real rows MFN returned the HIGHER cap and the LOWER discount —
      // in both cases the WORSE term. An MFN clause is a contractual promise
      // that an early investor receives the best terms granted to any later
      // investor, and this computed the opposite while still returning
      // `mfnTriggered: true`, so the answer looked authoritative.
      //
      // The bias is systematic rather than random: longer numeric strings sort
      // after shorter ones regardless of magnitude, so a larger cap written
      // with more digits reliably loses the `<` test. The failure direction
      // therefore favours the company over the investor the clause protects.
      //
      // COERCED ONCE PER SAFE, not inside each condition, because
      // `bestValuationCap` is RETURNED directly — fixing only the comparison
      // would still leak the string `"10000000"` into the response, which is
      // exactly what the repro above shows. The compared value and the stored
      // value have to be the same value or they can disagree.
      //
      // `undefined` rather than 0 as the fallback keeps the existing
      // "absent means skip" behaviour: a SAFE with no cap must not be read as
      // a cap of 0, which would win every `<` comparison and report a $0 MFN
      // cap for a company whose SAFEs simply have no caps.
      const valuationCap = numericField(safe && safe.valuationCap, undefined);
      const discountRate = numericField(safe && safe.discountRate, undefined);

      if (valuationCap && valuationCap < bestValuationCap) {
        bestValuationCap = valuationCap;
      }
      if (discountRate && discountRate > bestDiscountRate) {
        bestDiscountRate = discountRate;
      }
    }

    return {
      valuationCap: bestValuationCap !== Infinity ? bestValuationCap : null,
      discountRate: bestDiscountRate || null,
      mfnTriggered: bestValuationCap !== Infinity || bestDiscountRate > 0
    };
  }
}

module.exports = SAFEDilutionService;
