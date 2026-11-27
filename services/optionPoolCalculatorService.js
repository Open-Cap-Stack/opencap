/**
 * Option Pool Calculator Service
 * Issue #200: Implement Dilution Calculator Backend
 *
 * Service for calculating dilution from option pool expansions.
 * Handles pre-money and post-money option pool calculations.
 */

const DilutionCalculation = require('../models/DilutionCalculation');
const databaseAdapter = require('./databaseAdapter');
const { numericField } = require('../utils/numericField');
// Issue #1869: equityGrantService.calculateVestedShares (not
// VestingCalculatorService's module-level one) is the function that knows
// how to read a GRANT's shape — `grant.numberOfShares` plus the embedded
// `vestingSchedule.cliffMonths`/`vestingPeriodMonths`. VestingCalculatorService
// expects a standalone VestingSchedule row (`totalShares`/`cliffPeriodMonths`),
// a different field-name convention; calling it directly on `grant.vestingSchedule`
// would silently read undefined fields and return 0 unvested-but-never-vested,
// reintroducing this same issue's bug one level down. It already applies
// #1800's numeric coercion internally.
const equityGrantService = require('./equityGrantService');

/**
 * Issue #1859: this file had never been touched since #203 created it, and
 * carried TEN uncoerced `+` sites on share counts and valuations, plus four
 * uncoerced `+=` accumulations in `getCompanyOptionPoolSummary`. Counted by
 * parsing the pre-fix file at saas-backend/main, not estimated.
 *
 * The data reality is #1220's (ZeroDB returns schema-declared numeric fields
 * as strings) plus #1189's (the base model enforces neither type nor
 * `required`), and `+` is the only arithmetic operator that concatenates
 * rather than coercing — which is why every figure computed here with `/`,
 * `*` or `-` was already correct and only the sums were wrong. That is the
 * camouflage: a response where most numbers are right reads as a response
 * where all of them are.
 *
 * Three of the sites put a concatenation inside a PERCENTAGE numerator
 * (`actualPoolPercentage`, and `dilution.total` in both branches of
 * `calculateOptionPoolWithFunding`), which is the worst of the family — the
 * division afterwards pulls the result back into a plausible-looking range, so
 * there is no implausible number anywhere for a reader to catch.
 *
 * Coerced at each entry point's destructure rather than per expression, and
 * via the shared `utils/numericField` (#1784) rather than a local helper —
 * #1772 wrote a private one and #1779 had to rediscover the same rule one
 * service later.
 */

class OptionPoolCalculatorService {
  /**
   * Calculate option pool dilution
   * @param {Object} params - Calculation parameters
   * @returns {Object} Option pool dilution results
   */
  static async calculateOptionPoolDilution(params) {
    const {
      companyId,
      scenarioId,
      calculationMethod = 'pre_money' // 'pre_money' or 'post_money'
    } = params;

    // Issue #1859: coerce once, at the boundary. These three are the only
    // numeric inputs, and every sum below is built from them.
    const targetPoolPercentage = numericField(params.targetPoolPercentage, 0);
    const currentPoolShares = numericField(params.currentPoolShares, 0);
    const currentTotalShares = numericField(params.currentTotalShares, 0);

    let newPoolShares;
    let totalSharesAfterExpansion;
    let dilutionToExisting;

    if (calculationMethod === 'pre_money') {
      // Pre-money: Pool comes from existing shareholders
      totalSharesAfterExpansion = currentTotalShares / (1 - targetPoolPercentage / 100);
      newPoolShares = Math.round(totalSharesAfterExpansion * (targetPoolPercentage / 100) - currentPoolShares);
      dilutionToExisting = (newPoolShares / totalSharesAfterExpansion) * 100;
    } else {
      // Post-money: Pool dilutes both existing and new investors
      newPoolShares = Math.round((currentTotalShares * targetPoolPercentage) / (100 - targetPoolPercentage) - currentPoolShares);
      totalSharesAfterExpansion = currentTotalShares + newPoolShares;
      dilutionToExisting = (newPoolShares / totalSharesAfterExpansion) * 100;
    }

    const results = {
      currentPoolShares,
      newPoolShares,
      totalPoolShares: currentPoolShares + newPoolShares,
      currentTotalShares,
      totalSharesAfterExpansion,
      targetPoolPercentage,
      actualPoolPercentage: (currentPoolShares + newPoolShares) / totalSharesAfterExpansion * 100,
      dilutionToExisting,
      calculationMethod
    };

    // Save calculation if scenarioId provided
    if (scenarioId) {
      await DilutionCalculation.create({
        scenarioId,
        companyId,
        calculationType: 'option_pool',
        inputs: params,
        results
      });
    }

    return results;
  }

  /**
   * Calculate option pool with funding round
   * @param {Object} params - Calculation parameters
   * @returns {Object} Combined option pool and funding results
   */
  static async calculateOptionPoolWithFunding(params) {
    const {
      companyId,
      scenarioId,
      expandPreMoney = true
    } = params;

    // Issue #1859: both branches below compute `preMoney + newInvestment` and
    // a `+ newShares` share total, so coerce every figure once here. Note
    // `currentPoolShares`/`currentTotalShares` are forwarded to
    // calculateOptionPoolDilution, which coerces them again — harmless and
    // deliberate: each entry point owns its own boundary rather than trusting
    // its caller, which is what stops a new third caller reintroducing this.
    const preMoney = numericField(params.preMoney, 0);
    const newInvestment = numericField(params.newInvestment, 0);
    const targetPoolPercentage = numericField(params.targetPoolPercentage, 0);
    const currentPoolShares = numericField(params.currentPoolShares, 0);
    const currentTotalShares = numericField(params.currentTotalShares, 0);

    let results;

    if (expandPreMoney) {
      // Step 1: Expand pool pre-money (dilutes existing shareholders only)
      const poolExpansion = await this.calculateOptionPoolDilution({
        companyId,
        targetPoolPercentage,
        currentPoolShares,
        currentTotalShares,
        calculationMethod: 'pre_money'
      });

      // Step 2: Calculate funding round on expanded base
      const sharesAfterPool = poolExpansion.totalSharesAfterExpansion;
      const postMoney = preMoney + newInvestment;
      const pricePerShare = preMoney / sharesAfterPool;
      const newShares = Math.round(newInvestment / pricePerShare);
      const finalTotalShares = sharesAfterPool + newShares;

      results = {
        optionPool: poolExpansion,
        funding: {
          preMoney,
          postMoney,
          newInvestment,
          pricePerShare,
          newShares,
          sharesBeforeFunding: sharesAfterPool,
          finalTotalShares
        },
        dilution: {
          fromOptionPool: poolExpansion.dilutionToExisting,
          fromFunding: (newShares / finalTotalShares) * 100,
          total: ((poolExpansion.newPoolShares + newShares) / finalTotalShares) * 100
        },
        calculationMethod: 'pre_money_pool_expansion'
      };
    } else {
      // Post-money pool expansion (pool dilutes both existing and new investors)
      const postMoney = preMoney + newInvestment;
      const pricePerShare = preMoney / currentTotalShares;
      const newShares = Math.round(newInvestment / pricePerShare);
      const sharesAfterFunding = currentTotalShares + newShares;

      const poolExpansion = await this.calculateOptionPoolDilution({
        companyId,
        targetPoolPercentage,
        currentPoolShares,
        currentTotalShares: sharesAfterFunding,
        calculationMethod: 'post_money'
      });

      const finalTotalShares = poolExpansion.totalSharesAfterExpansion;

      results = {
        funding: {
          preMoney,
          postMoney,
          newInvestment,
          pricePerShare,
          newShares,
          sharesBeforeFunding: currentTotalShares,
          sharesAfterFunding
        },
        optionPool: poolExpansion,
        dilution: {
          fromFunding: (newShares / finalTotalShares) * 100,
          fromOptionPool: poolExpansion.dilutionToExisting,
          total: ((newShares + poolExpansion.newPoolShares) / finalTotalShares) * 100
        },
        calculationMethod: 'post_money_pool_expansion'
      };
    }

    // Save calculation if scenarioId provided
    if (scenarioId) {
      await DilutionCalculation.create({
        scenarioId,
        companyId,
        calculationType: 'option_pool',
        inputs: params,
        results
      });
    }

    return results;
  }

  /**
   * Calculate remaining option pool capacity
   * @param {Object} params - Calculation parameters
   * @returns {Object} Option pool capacity analysis
   */
  static async calculatePoolCapacity(params) {
    const { companyId } = params;

    // Issue #1859: no `+` here — every expression uses `-`, `/` or `>`, which
    // all coerce — so this function was already numerically CORRECT. Coerced
    // anyway, because the three values are echoed back into the response
    // verbatim and a string `currentPoolShares` in a JSON body is the input a
    // downstream caller then adds to something.
    //
    // Worth stating plainly rather than leaving as a silent edit: this is the
    // one place in the file I changed without a reproduced defect behind it.
    const currentPoolShares = numericField(params.currentPoolShares, 0);
    const grantedOptions = numericField(params.grantedOptions, 0);
    const vestedOptions = numericField(params.vestedOptions, 0);

    const availableForGrant = currentPoolShares - grantedOptions;
    const unvestedOptions = grantedOptions - vestedOptions;
    const utilizationRate = currentPoolShares > 0 ? (grantedOptions / currentPoolShares) * 100 : 0;

    return {
      currentPoolShares,
      grantedOptions,
      vestedOptions,
      unvestedOptions,
      availableForGrant,
      utilizationRate,
      capacityRemaining: availableForGrant > 0
    };
  }

  /**
   * Calculate option pool impact on stakeholder ownership
   * @param {Object} params - Calculation parameters
   * @returns {Array} Per-stakeholder impact
   */
  static calculateStakeholderImpact(params) {
    const { stakeholders } = params;

    // Issue #1859: `currentTotalShares + newPoolShares` is the denominator for
    // every stakeholder's post-expansion ownership, so concatenating it makes
    // EVERY row's dilution wrong at once, all of them still inside 0-100%.
    const newPoolShares = numericField(params.newPoolShares, 0);
    const currentTotalShares = numericField(params.currentTotalShares, 0);

    const totalSharesAfter = currentTotalShares + newPoolShares;

    return stakeholders.map(stakeholder => {
      // A stakeholder's share count is a stored field too (#1220).
      const shares = numericField(stakeholder.shares, 0);
      const currentOwnership = currentTotalShares > 0
        ? (shares / currentTotalShares) * 100
        : 0;
      const newOwnership = totalSharesAfter > 0
        ? (shares / totalSharesAfter) * 100
        : 0;
      const dilution = currentOwnership - newOwnership;

      return {
        stakeholderId: stakeholder.stakeholderId,
        name: stakeholder.name,
        currentShares: shares,
        currentOwnership,
        newOwnership,
        dilutionPercentage: dilution,
        ownershipLoss: dilution
      };
    });
  }

  /**
   * Get company option pool summary
   * @param {string} companyId - Company ID
   * @returns {Object} Option pool summary
   */
  static async getCompanyOptionPoolSummary(companyId) {
    const equityPlans = await databaseAdapter.find('EquityPlan', { companyId });
    const equityGrants = await databaseAdapter.find('EquityGrant', { companyId });

    let totalReserved = 0;
    let totalGranted = 0;
    let totalVested = 0;
    let totalExercised = 0;

    // Issue #1859: these sums read rows straight off `databaseAdapter`, so
    // they are the live case for `GET /api/v1/dilution/option-pool-summary
    // /:companyId`. #1859 coerced the ZeroDB string-typed numerics here;
    // #1869 (below) fixed the separate, worse defect in the same function —
    // three of the four field names being read did not exist on an equity
    // grant at all (`quantity`/`vestedQuantity`/`exercisedQuantity` vs. the
    // real `numberOfShares`/`exercisedShares`, with vested shares derived
    // from `vestingSchedule` rather than stored). That is why a type coercion
    // alone could not have fixed this function: `numericField(undefined)` is
    // still `0`. Kept as two issues/fixes rather than one, because a field
    // rename is a behaviour change distinct from a type fix and deserved its
    // own review.
    for (const plan of equityPlans) {
      // Issue #1869: field name is correct (sharesReserved is real and
      // present on live equity_plans rows); the bug here was only the
      // uncoerced ZeroDB string, which #1859 already fixed above.
      totalReserved += numericField(plan.sharesReserved, 0);
    }

    for (const grant of equityGrants) {
      // Issue #1869: the grant model has no `quantity`, `vestedQuantity` or
      // `exercisedQuantity` field — it never did (see models/EquityGrant.js).
      // The write path stores `numberOfShares` and `exercisedShares`, so the
      // old reads were always undefined -> 0, and every company's pool
      // reported 0 granted / 0% utilised regardless of real usage.
      totalGranted += numericField(grant.numberOfShares, 0);
      totalExercised += numericField(grant.exercisedShares, 0);

      // `vestedQuantity` was never a stored field on any grant — vested
      // shares are not a counter the write path maintains, they are derived
      // from the grant's `numberOfShares` + embedded `vestingSchedule` as of
      // a point in time. `equityGrantService.calculateVestedShares(grant)` is
      // the authoritative reader of that shape elsewhere in this codebase
      // (#1800 coerces its numeric fields internally); it also handles "no
      // vestingSchedule" itself by treating the grant as fully vested, which
      // is this service's own established convention for an unscheduled
      // grant (see calculateASC718Expense's fallback above).
      try {
        const vesting = equityGrantService.calculateVestedShares(grant);
        totalVested += numericField(vesting?.vestedShares, 0);
      } catch (err) {
        // A malformed schedule on one grant should not fail the whole
        // company summary; it contributes 0 vested.
      }
    }

    const available = totalReserved - totalGranted;
    const unvested = totalGranted - totalVested;
    const utilizationRate = totalReserved > 0 ? (totalGranted / totalReserved) * 100 : 0;

    return {
      totalReserved,
      totalGranted,
      totalVested,
      totalExercised,
      available,
      unvested,
      utilizationRate,
      planCount: equityPlans.length,
      grantCount: equityGrants.length
    };
  }

  /**
   * Compare pre-money vs post-money pool expansion
   * @param {Object} params - Calculation parameters
   * @returns {Object} Comparison results
   */
  static async compareExpansionMethods(params) {
    const preMoney = await this.calculateOptionPoolWithFunding({
      ...params,
      expandPreMoney: true
    });

    const postMoney = await this.calculateOptionPoolWithFunding({
      ...params,
      expandPreMoney: false
    });

    return {
      preMoney: {
        newPoolShares: preMoney.optionPool.newPoolShares,
        dilutionToExisting: preMoney.dilution.fromOptionPool,
        dilutionToInvestor: 0,
        finalTotalShares: preMoney.funding.finalTotalShares
      },
      postMoney: {
        newPoolShares: postMoney.optionPool.newPoolShares,
        dilutionToExisting: postMoney.dilution.fromOptionPool *
          (postMoney.funding.sharesBeforeFunding / postMoney.funding.finalTotalShares),
        dilutionToInvestor: postMoney.dilution.fromOptionPool *
          (postMoney.funding.newShares / postMoney.funding.finalTotalShares),
        finalTotalShares: postMoney.funding.finalTotalShares
      },
      recommendation: preMoney.dilution.fromOptionPool < postMoney.dilution.fromOptionPool
        ? 'Pre-money expansion is better for existing shareholders'
        : 'Post-money expansion is better for existing shareholders'
    };
  }
}

module.exports = OptionPoolCalculatorService;
