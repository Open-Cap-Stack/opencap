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

class SAFEDilutionService {
  /**
   * Calculate SAFE conversion dilution
   * @param {Object} params - Calculation parameters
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
   * @param {Object} params - Calculation parameters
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
    for (const safe of safes) {
      const result = await this.calculateSAFEDilution({
        companyId,
        safeAmount: safe.amount,
        valuationCap: safe.valuationCap,
        discountRate: safe.discountRate,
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
