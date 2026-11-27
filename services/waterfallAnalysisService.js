/**
 * Waterfall Analysis Service
 * Issue #56: Create waterfall analysis engine
 *
 * Provides waterfall calculations for exit scenarios including:
 * - Liquidation preference application
 * - Participating and non-participating preferred handling
 * - Multi-tier preference stacks with seniority
 * - Pro-rata distribution of remaining proceeds
 * - Scenario comparison and visualization
 */

// Issue #1784: the shared numeric coercion, replacing this file's private copy.
const { numericField } = require('../utils/numericField');

class WaterfallAnalysisService {
  /**
   * Calculate complete waterfall distribution for an exit scenario
   * @param {Object} analysis - Analysis configuration with exit valuation and share classes
   * @returns {Object} Complete waterfall calculation results
   */
  static calculateWaterfall(analysis) {
    const {
      exitValuation = 0,
      transactionCosts = 0,
      escrowAmount = 0,
      debtPayoff = 0,
      shareClasses = []
    } = analysis;

    // Handle edge cases
    if (shareClasses.length === 0) {
      return {
        shareClassResults: [],
        summary: {
          totalDistributed: 0,
          totalToPreferred: 0,
          totalToCommon: 0,
          remainingProceeds: 0,
          effectiveExitMultiple: 0,
          fullyDilutedShares: 0,
          pricePerShareAtExit: 0
        }
      };
    }

    // Calculate net proceeds after costs
    const netProceeds = Math.max(0, exitValuation - transactionCosts - escrowAmount - debtPayoff);

    if (netProceeds === 0) {
      return {
        shareClassResults: shareClasses.map(sc => ({
          shareClassId: sc.shareClassId,
          shareClassName: sc.name || sc.shareClassId,
          totalShares: sc.totalShares,
          preferenceAmount: 0,
          participationAmount: 0,
          conversionAmount: 0,
          totalProceeds: 0,
          percentageOfExit: 0,
          effectiveMultiple: 0,
          conversionElected: false
        })),
        summary: {
          totalDistributed: 0,
          totalToPreferred: 0,
          totalToCommon: 0,
          remainingProceeds: 0,
          effectiveExitMultiple: 0,
          fullyDilutedShares: this._calculateFullyDiluted(shareClasses),
          pricePerShareAtExit: 0
        }
      };
    }

    // Separate preferred and common classes
    const preferredClasses = shareClasses
      .filter(sc => sc.preferenceType !== 'common')
      .sort((a, b) => (a.seniorityRank || 1) - (b.seniorityRank || 1));

    const commonClasses = shareClasses.filter(sc => sc.preferenceType === 'common');

    // Calculate fully diluted shares
    const fullyDilutedShares = this._calculateFullyDiluted(shareClasses);

    // Step 1: Apply liquidation preferences in seniority order
    const preferenceResult = this.applyLiquidationPreferences(preferredClasses, netProceeds);
    let remainingAfterPreferences = preferenceResult.remainingProceeds;

    // Track allocations
    const allocations = { ...preferenceResult.allocations };

    // Initialize common allocations
    commonClasses.forEach(sc => {
      allocations[sc.shareClassId] = 0;
    });

    // Step 2: Handle participation and conversion decisions
    const shareClassResults = [];
    let totalToPreferred = 0;
    let totalToCommon = 0;

    // Process each preferred class for conversion/participation decision
    for (const sc of preferredClasses) {
      const preferenceAmount = allocations[sc.shareClassId] || 0;
      const investment = sc.originalInvestment || (this._shareCount(sc.totalShares) * this._shareCount(sc.pricePerShare));

      // Calculate what they'd get with conversion (pro-rata of entire exit)
      const conversionProRata = this._proRataShare(sc, fullyDilutedShares) * netProceeds;

      let result = {
        shareClassId: sc.shareClassId,
        shareClassName: sc.name || sc.shareClassId,
        totalShares: sc.totalShares,
        preferenceAmount: 0,
        participationAmount: 0,
        conversionAmount: 0,
        totalProceeds: 0,
        percentageOfExit: 0,
        effectiveMultiple: 0,
        conversionElected: false
      };

      if (sc.preferenceType === 'non_participating') {
        // Non-participating: choose max of (preference, conversion)
        if (conversionProRata > preferenceAmount) {
          result.conversionElected = true;
          result.conversionAmount = conversionProRata;
          result.totalProceeds = conversionProRata;
          // Add back the preference to remaining pool for pro-rata
          remainingAfterPreferences += preferenceAmount;
          allocations[sc.shareClassId] = 0;
        } else {
          result.preferenceAmount = preferenceAmount;
          result.totalProceeds = preferenceAmount;
        }
      } else if (sc.preferenceType === 'participating') {
        // Participating: preference + pro-rata of remainder
        result.preferenceAmount = preferenceAmount;

        // Calculate participation in remaining proceeds
        if (remainingAfterPreferences > 0) {
          const participationShare = this._proRataShare(sc, fullyDilutedShares);
          result.participationAmount = participationShare * remainingAfterPreferences;
        }
        result.totalProceeds = result.preferenceAmount + result.participationAmount;
      } else if (sc.preferenceType === 'participating_capped') {
        // Participating with cap: preference + pro-rata up to cap
        result.preferenceAmount = preferenceAmount;

        const maxReturn = (sc.participationCap || 1) * investment;
        const remainingToMax = maxReturn - result.preferenceAmount;

        if (remainingToMax > 0 && remainingAfterPreferences > 0) {
          const participationShare = this._proRataShare(sc, fullyDilutedShares);
          const uncappedParticipation = participationShare * remainingAfterPreferences;
          result.participationAmount = Math.min(uncappedParticipation, remainingToMax);
        }
        result.totalProceeds = result.preferenceAmount + result.participationAmount;
      }

      result.percentageOfExit = netProceeds > 0 ? (result.totalProceeds / netProceeds) * 100 : 0;
      result.effectiveMultiple = investment > 0 ? result.totalProceeds / investment : 0;
      totalToPreferred += result.totalProceeds;
      shareClassResults.push(result);
    }

    // Step 3: Distribute remaining to common (and converted preferred)
    let proceedsForCommon = netProceeds - totalToPreferred;

    // Recalculate if any preferred converted
    //
    // Issue #1772: both of these sums had the SAME concatenation defect as
    // `_calculateFullyDiluted`, found while fixing that one. They are the
    // denominators for the COMMON distribution (and `sharesForDistribution`
    // adds them together), so on string rows the common split was wrong by the
    // same mechanism as the preferred split. Fixing only the function the issue
    // named would have left the common holders' numbers broken — worth stating
    // because the two sums are five lines apart and were easy to miss.
    const convertedShares = shareClassResults
      .filter(r => r.conversionElected)
      .reduce((sum, r) => sum + this._shareCount(
        shareClasses.find(sc => sc.shareClassId === r.shareClassId)?.totalShares
      ), 0);

    const commonTotalShares = commonClasses.reduce(
      (sum, sc) => sum + this._shareCount(sc && sc.totalShares),
      0
    );
    const sharesForDistribution = commonTotalShares + convertedShares;

    // If no conversion happened, distribute remaining to common only
    if (convertedShares === 0 && proceedsForCommon > 0) {
      for (const sc of commonClasses) {
        // Fall back to equal split when no share counts provided
        const shareRatio = commonTotalShares > 0 ? this._shareCount(sc.totalShares) / commonTotalShares : (1 / commonClasses.length);
        const proceeds = shareRatio * proceedsForCommon;

        shareClassResults.push({
          shareClassId: sc.shareClassId,
          shareClassName: sc.name || sc.shareClassId,
          totalShares: sc.totalShares,
          preferenceAmount: 0,
          participationAmount: 0,
          conversionAmount: 0,
          totalProceeds: proceeds,
          percentageOfExit: netProceeds > 0 ? (proceeds / netProceeds) * 100 : 0,
          effectiveMultiple: 0,
          conversionElected: false
        });
        totalToCommon += proceeds;
      }
    } else if (convertedShares > 0) {
      // Some preferred converted - recalculate pro-rata for all converting + common
      // First, remove the conversion amounts from results (we'll recalculate)
      const nonConvertingPreferred = shareClassResults.filter(r => !r.conversionElected);
      const convertingPreferred = shareClassResults.filter(r => r.conversionElected);

      // Reset conversion amounts
      convertingPreferred.forEach(r => {
        totalToPreferred -= r.totalProceeds;
        r.totalProceeds = 0;
        r.conversionAmount = 0;
      });

      // Recalculate proceeds available after non-converting preferred
      const proceedsAfterNonConverting = netProceeds - nonConvertingPreferred.reduce((sum, r) => sum + r.totalProceeds, 0);

      // Distribute pro-rata to common and converting preferred
      for (const sc of commonClasses) {
        const shareRatio = sharesForDistribution > 0 ? this._shareCount(sc.totalShares) / sharesForDistribution : 0;
        const proceeds = shareRatio * proceedsAfterNonConverting;

        shareClassResults.push({
          shareClassId: sc.shareClassId,
          shareClassName: sc.name || sc.shareClassId,
          totalShares: sc.totalShares,
          preferenceAmount: 0,
          participationAmount: 0,
          conversionAmount: 0,
          totalProceeds: proceeds,
          percentageOfExit: netProceeds > 0 ? (proceeds / netProceeds) * 100 : 0,
          effectiveMultiple: 0,
          conversionElected: false
        });
        totalToCommon += proceeds;
      }

      // Update converting preferred with their pro-rata share
      for (const result of convertingPreferred) {
        const sc = shareClasses.find(s => s.shareClassId === result.shareClassId);
        if (sc) {
          const shareRatio = sharesForDistribution > 0 ? this._shareCount(sc.totalShares) / sharesForDistribution : 0;
          result.conversionAmount = shareRatio * proceedsAfterNonConverting;
          result.totalProceeds = result.conversionAmount;
          result.percentageOfExit = netProceeds > 0 ? (result.totalProceeds / netProceeds) * 100 : 0;
          const investment = sc.originalInvestment || (this._shareCount(sc.totalShares) * this._shareCount(sc.pricePerShare));
          result.effectiveMultiple = investment > 0 ? result.totalProceeds / investment : 0;
        }
      }
    } else {
      // No proceeds left for common
      for (const sc of commonClasses) {
        shareClassResults.push({
          shareClassId: sc.shareClassId,
          shareClassName: sc.name || sc.shareClassId,
          totalShares: sc.totalShares,
          preferenceAmount: 0,
          participationAmount: 0,
          conversionAmount: 0,
          totalProceeds: 0,
          percentageOfExit: 0,
          effectiveMultiple: 0,
          conversionElected: false
        });
      }
    }

    // Calculate final totals
    const totalDistributed = shareClassResults.reduce((sum, r) => sum + r.totalProceeds, 0);
    totalToPreferred = shareClassResults
      .filter(r => {
        const sc = shareClasses.find(s => s.shareClassId === r.shareClassId);
        return sc && sc.preferenceType !== 'common';
      })
      .reduce((sum, r) => sum + r.totalProceeds, 0);

    totalToCommon = shareClassResults
      .filter(r => {
        const sc = shareClasses.find(s => s.shareClassId === r.shareClassId);
        return sc && sc.preferenceType === 'common';
      })
      .reduce((sum, r) => sum + r.totalProceeds, 0);

    return {
      shareClassResults,
      summary: {
        totalDistributed,
        totalToPreferred,
        totalToCommon,
        remainingProceeds: netProceeds - totalDistributed,
        effectiveExitMultiple: this._calculateEffectiveMultiple(shareClasses, shareClassResults),
        fullyDilutedShares,
        pricePerShareAtExit: fullyDilutedShares > 0 ? netProceeds / fullyDilutedShares : 0
      }
    };
  }

  /**
   * Apply liquidation preferences in seniority order
   * @param {Array} shareClasses - Preferred share classes sorted by seniority
   * @param {number} netProceeds - Total proceeds available
   * @returns {Object} Allocation results and remaining proceeds
   */
  static applyLiquidationPreferences(shareClasses, netProceeds) {
    const allocations = {};
    let remainingProceeds = netProceeds;

    // Group by seniority for pari passu handling
    const seniorityGroups = {};
    shareClasses.forEach(sc => {
      const rank = sc.seniorityRank || 1;
      if (!seniorityGroups[rank]) {
        seniorityGroups[rank] = [];
      }
      seniorityGroups[rank].push(sc);
    });

    // Process each seniority level
    const sortedRanks = Object.keys(seniorityGroups).map(Number).sort((a, b) => a - b);

    for (const rank of sortedRanks) {
      const group = seniorityGroups[rank];

      // Calculate total preference needed for this seniority level
      const totalPreferenceNeeded = group.reduce((sum, sc) => {
        const investment = sc.originalInvestment || (this._shareCount(sc.totalShares) * this._shareCount(sc.pricePerShare));
        return sum + (investment * (sc.liquidationMultiple || 1));
      }, 0);

      if (remainingProceeds >= totalPreferenceNeeded) {
        // Enough for full preferences at this level
        group.forEach(sc => {
          const investment = sc.originalInvestment || (this._shareCount(sc.totalShares) * this._shareCount(sc.pricePerShare));
          allocations[sc.shareClassId] = investment * (sc.liquidationMultiple || 1);
        });
        remainingProceeds -= totalPreferenceNeeded;
      } else {
        // Not enough - split pro-rata within this seniority level
        group.forEach(sc => {
          const investment = sc.originalInvestment || (this._shareCount(sc.totalShares) * this._shareCount(sc.pricePerShare));
          const preferenceAmount = investment * (sc.liquidationMultiple || 1);
          const proRataShare = totalPreferenceNeeded > 0 ? preferenceAmount / totalPreferenceNeeded : 0;
          allocations[sc.shareClassId] = proRataShare * remainingProceeds;
        });
        remainingProceeds = 0;
        break; // No more proceeds for junior classes
      }
    }

    return { allocations, remainingProceeds };
  }

  /**
   * Calculate participation amounts for participating preferred
   * @param {Array} shareClasses - Share classes
   * @param {number} remainingProceeds - Proceeds after preferences
   * @returns {Object} Participation amounts by share class
   */
  static calculateParticipation(shareClasses, remainingProceeds) {
    const participation = {};
    const totalShares = (shareClasses || []).reduce((sum, sc) => sum + this._shareCount(sc && sc.totalShares), 0);

    for (const sc of shareClasses) {
      const shareRatio = totalShares > 0 ? this._shareCount(sc.totalShares) / totalShares : 0;
      let amount = shareRatio * remainingProceeds;

      // Apply cap if applicable
      if (sc.preferenceType === 'participating_capped' && sc.participationCap && sc.originalInvestment) {
        const maxTotal = sc.participationCap * sc.originalInvestment;
        const alreadyPaid = sc.preferenceAlreadyPaid || 0;
        const maxParticipation = maxTotal - alreadyPaid;
        amount = Math.min(amount, maxParticipation);
      }

      participation[sc.shareClassId] = amount;
    }

    return participation;
  }

  /**
   * Distribute proceeds pro-rata based on ownership
   * @param {Array} shareClasses - Share classes for distribution
   * @param {number} proceeds - Total proceeds to distribute
   * @returns {Object} Distribution amounts by share class
   */
  static distributeProceeds(shareClasses, proceeds) {
    const distribution = {};
    const totalShares = (shareClasses || []).reduce((sum, sc) => sum + this._shareCount(sc && sc.totalShares), 0);

    shareClasses.forEach(sc => {
      const shareRatio = totalShares > 0 ? this._shareCount(sc.totalShares) / totalShares : 0;
      distribution[sc.shareClassId] = shareRatio * proceeds;
    });

    return distribution;
  }

  /**
   * Compare multiple exit scenarios
   * @param {Array} scenarios - Array of scenario configurations
   * @returns {Array} Calculated results for each scenario
   */
  static compareScenarios(scenarios) {
    return scenarios.map(scenario => {
      const result = this.calculateWaterfall(scenario);
      return {
        scenarioName: scenario.scenarioName || 'Unnamed Scenario',
        /**
         * Issue #1898: this was `scenario.exitValuation`, echoed back raw.
         *
         * `models/WaterfallAnalysis.js:31` declares it
         * `{ type: 'number', required: true }`, and
         * `waterfallAnalysisController.compareScenarios` reads these rows
         * straight out of ZeroDB — so per #1220 it arrives as a STRING for a
         * real row, and per #1189 nothing enforces the declaration. The
         * controller then built its metrics from this field:
         *
         *   avgExitValuation: comparison.reduce((sum, c) => sum + c.exitValuation, 0) / n
         *
         * Measured pre-fix on three stored scenarios at $50M / $20M / $100M,
         * true average $56.67M:
         *
         *   minExitValuation   20000000               correct (Math.* coerces)
         *   maxExitValuation  100000000               correct
         *   avgExitValuation   1.6666666733333334e+24 wrong by 2.9e16
         *
         * Only the average was wrong, which is what made the response look
         * sane — the same camouflage as #1859's `avgValuation` in
         * dilutionCalculationService, one controller over.
         *
         * COERCED HERE, NOT AT THE CONTROLLER'S REDUCE. `generateWaterfallChart`
         * reads the same rows, and any future consumer of this shape would
         * otherwise have to rediscover the rule — the #1772 -> #1779
         * trajectory, where a per-caller fix did not survive one hop. Fixing
         * the producer makes every consumer correct by construction.
         *
         * The waterfall MATH was never affected: `netProceeds` is
         * `Math.max(0, exitValuation - …)` and `-` coerces.
         * `_generateSensitivityData` is safe for the same reason
         * (`baseValuation * mult` coerces before its own echo). So this is the
         * single site in this file, verified by reading every `exitValuation`
         * reference, not a sweep.
         */
        exitValuation: numericField(scenario.exitValuation, 0),
        ...result
      };
    });
  }

  /**
   * Generate visualization data for waterfall charts
   * @param {Object} analysis - Analysis configuration
   * @param {Object} options - Visualization options
   * @returns {Object} Chart-ready data
   */
  static generateWaterfallChart(analysis, options = {}) {
    const result = this.calculateWaterfall(analysis);

    const labels = result.shareClassResults.map(r => r.shareClassName);

    const datasets = [
      {
        label: 'Preference',
        data: result.shareClassResults.map(r => r.preferenceAmount || 0),
        backgroundColor: '#4CAF50'
      },
      {
        label: 'Participation/Pro-rata',
        data: result.shareClassResults.map(r => r.participationAmount || r.conversionAmount || r.totalProceeds - (r.preferenceAmount || 0)),
        backgroundColor: '#2196F3'
      }
    ];

    const chartData = { labels, datasets };

    // Add sensitivity data if requested
    if (options.includeSensitivity) {
      chartData.sensitivityData = this._generateSensitivityData(analysis);
    }

    return chartData;
  }

  /**
   * Generate sensitivity analysis data
   * @private
   */
  static _generateSensitivityData(analysis) {
    const baseValuation = analysis.exitValuation;
    const multipliers = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 3.0];

    return multipliers.map(mult => {
      const modifiedAnalysis = {
        ...analysis,
        exitValuation: baseValuation * mult
      };
      const result = this.calculateWaterfall(modifiedAnalysis);

      return {
        exitValuation: modifiedAnalysis.exitValuation,
        multiplier: mult,
        shareClassResults: result.shareClassResults,
        summary: result.summary
      };
    });
  }

  /**
   * Issue #1772: a share count as a NUMBER, whatever the row carried.
   *
   * THE BUG THIS EXISTS TO STOP. `_calculateFullyDiluted` was a bare
   * `reduce((sum, sc) => sum + sc.totalShares, 0)`, and `+` on strings
   * CONCATENATES. Measured against the real service:
   *
   *     totalShares "1000000" and "4000000"
   *       -> fullyDilutedShares  "010000004000000"   (expected 5,000,000)
   *       -> pricePerShareAtExit 9.9999960000016e-7  (expected 2.00)
   *       -> Series A proceeds   1000000.89999964    pct 10.0000089999964
   *
   * That case neither throws nor looks wrong: the per-class proceeds still sum
   * to the exit value and the percentages still total 100%, so every sanity
   * check a reader would apply passes. The numbers are simply wrong by nine
   * orders of magnitude, and they are the numbers that tell a founder what
   * they receive at exit.
   *
   * STRING SHARE COUNTS ARE WHAT PRODUCTION ROWS CONTAIN. Not hypothetical —
   * #1220 established it in `capTableHealthService` against live data: "ZeroDB
   * returns these as STRINGS for real rows — the live ainative-studio share
   * classes come back as issuedShares "500000" / authorizedShares "2000000"".
   * #1220 fixed the COMPARISON in one service; this is the same data meeting
   * ARITHMETIC, in the service that decides exit proceeds.
   *
   * `Number(x)` with a finite check rather than `parseFloat` or a unary `+`:
   * `parseFloat('1e5abc')` silently accepts trailing garbage, and the finite
   * check is what makes `undefined`/`null`/`NaN`/`Infinity` collapse to zero
   * instead of poisoning the sum. A missing `totalShares` is reachable because
   * #1189 records that the ZeroDB base model never enforces schema `required`.
   *
   * ISSUE #1784: the rule now lives in `utils/numericField`, and this is a
   * forwarder rather than a second definition.
   *
   * A forwarder rather than deleting the name: there are NINETEEN call sites in
   * this file, so inlining `numericField(...)` at each is churn with no
   * additional guarantee — the thing that mattered was having one definition of
   * the rule, not one spelling at the call site. The name also still carries
   * domain meaning (a share count specifically) that `numericField` does not.
   *
   * Equivalence was MEASURED, not assumed, because #1784 flagged a real
   * signature difference: `numericField` takes an optional `fallback` while
   * this does not, and `numericField(x, undefined)` can return `undefined`.
   * Checked across 30 inputs — undefined, null, '', 'abc', NaN, ±Infinity,
   * 'Infinity', '1e3', '1e400', '  5  ', '0x10', '1,000', '00123', negatives,
   * -0, [], [7], {}, booleans, 2**53 — and the two agree on every one. They
   * must: this delegates with no second argument, so `arguments.length < 2`
   * and `numericField` returns its own 0.
   *
   * @param {*} value - a share count from a row, body, or model
   * @returns {number} a finite number, or 0
   * @private
   */
  static _shareCount(value) {
    return numericField(value);
  }

  /**
   * Issue #1772: one share class's pro-rata fraction of the fully-diluted cap.
   *
   * The expression `sc.totalShares / fullyDilutedShares` appeared THREE times
   * (the conversion test, and the participation share for both `participating`
   * and `participating_capped`) and was the ONLY unguarded division in a file
   * that guards every other one it does:
   *
   *     :159 :191 :226 :240   netProceeds > 0 ? … : 0
   *     :180 :359 :387        totalShares > 0 ? … : fallback
   *     :288                  fullyDilutedShares > 0 ? … : 0   <- SAME variable
   *
   * Line 288 guarded `fullyDilutedShares` by name, 24 lines after line 106
   * divided by it unguarded. Because `calculateWaterfall` returns early when
   * `netProceeds === 0`, these produced `Infinity`/`NaN` rather than throwing,
   * which is why no stack trace for this ever existed.
   *
   * ZERO FULLY-DILUTED SHARES RETURNS 0, DELIBERATELY. With no shares
   * outstanding there is no pro-rata basis, so there is no defensible non-zero
   * answer — and reporting `NaN` as an investor's payout is not one. Taking the
   * narrow option on purpose: the richer behaviour (surfacing a warning in the
   * response) is a product decision about what the UI should show, and
   * inventing a warning channel here would change the response shape for every
   * caller. Recorded on #1772 rather than decided unilaterally.
   *
   * Extracted rather than fixed in place three times: this codebase carries
   * repeated notes (#984/#1148/#1161) about duplicated logic where a correction
   * to one copy never reached the others, and three copies of a pro-rata rule
   * in one loop is exactly that shape.
   *
   * @param {Object} shareClass - the class whose fraction is wanted
   * @param {number} fullyDilutedShares - the already-coerced denominator
   * @returns {number} a fraction in [0, 1], or 0 when there is no basis
   * @private
   */
  static _proRataShare(shareClass, fullyDilutedShares) {
    const denominator = this._shareCount(fullyDilutedShares);
    if (denominator <= 0) return 0;
    return this._shareCount(shareClass && shareClass.totalShares) / denominator;
  }

  /**
   * Calculate fully diluted share count
   *
   * Issue #1772: coerces each term. Placed HERE rather than in each
   * controller's normalizer because this service is the one point both callers
   * pass through, and because a per-controller normalizer demonstrably does
   * NOT catch it — `waterfallAnalysisController` already had
   * `totalShares: sc.totalShares || sc.shares || 0`, which guards ABSENCE but
   * not TYPE, so a truthy string passed straight through. The other caller
   * (`fundraiseModelController` -> `DilutionCalculationService`) hands over
   * `model.proFormaCapTable` raw from a ZeroDB row with no normalizer at all.
   *
   * @private
   */
  static _calculateFullyDiluted(shareClasses) {
    return (shareClasses || []).reduce(
      (sum, sc) => sum + this._shareCount(sc && sc.totalShares),
      0
    );
  }

  /**
   * Calculate effective exit multiple
   * @private
   */
  static _calculateEffectiveMultiple(shareClasses, results) {
    let totalInvestment = 0;
    let totalReturns = 0;

    for (const sc of shareClasses) {
      if (sc.preferenceType !== 'common') {
        /**
         * Issue #2130: coerce `originalInvestment` like every other numeric
         * read in this file.
         *
         * This read `sc.originalInvestment || (...)`, so a STORED STRING passed
         * straight into `totalInvestment +=` and concatenated. Measured on two
         * preferred classes at $2M and $3M with $5M returned:
         *
         *   totalInvestment        "020000003000000"      correct  5000000
         *   effectiveExitMultiple  2.499999625000056e-7   correct  1.0
         *
         * A clean 1.0x exit reported as 2.5e-7 — which
         * `controllers/waterfallAnalysisController.js:507` renders into the
         * investor CSV as `Effective Exit Multiple,0.00x`, and which `:241-253`
         * PERSISTS onto the analysis row, so the wrong value is stored and
         * re-served rather than merely computed per response.
         *
         * WHY #1772's SWEEP OF THIS FILE MISSED IT, which is the part worth
         * knowing: the `||` FALLBACK branch was already safe — `_shareCount`
         * coerces both of its operands. Only the pre-existing-value branch was
         * raw, so a check that `_shareCount` appears on the line passes.
         *
         * `originalInvestment` is also declared on NO ShareClass schema —
         * `models/ShareClass.js` has pricePerShare, participationCap and
         * seniorityRank but not this; it lives on
         * `models/PreferredTerms.js:113`. And `models/WaterfallAnalysis.js:39`
         * declares `shareClasses` as an untyped array, so elements are
         * unenforced. The controller normalizer's
         * `sc.originalInvestment || sc.preferenceAmount || 0` guards ABSENCE
         * but not TYPE — exactly the hazard the comment above
         * `_calculateFullyDiluted` already warns about for `totalShares`.
         *
         * CAMOUFLAGE: per-class proceeds and ownership percentages stayed
         * correct and still summed to 100%, because those paths use
         * `_shareCount` and `/`. So every sanity check a reader would apply
         * passed, and only the summary figure was wrong — the same shape as
         * #2125's `averagePricePerShare`.
         *
         * `_shareCount(...) ||` preserves the fallback's existing semantics. A
         * recorded investment of 0 — which is what the controller normalizer
         * writes when neither `originalInvestment` nor `preferenceAmount` is
         * present — means "not recorded" rather than "invested nothing", and
         * the `||` already read it that way. Coercing to a literal 0 instead
         * would make `totalInvestment` 0 and the multiple 0, replacing a wrong
         * answer with a differently wrong one.
         *
         * `totalReturns` below needs no coercion: `totalProceeds` is computed
         * in-service from already-coerced values (:129, :135, :146, :159), so
         * it is genuinely a number on every path. Checked rather than assumed,
         * since it is the other operand of the same division.
         */
        const investment = this._shareCount(sc.originalInvestment)
          || (this._shareCount(sc.totalShares) * this._shareCount(sc.pricePerShare));
        totalInvestment += investment;

        const result = results.find(r => r.shareClassId === sc.shareClassId);
        if (result) {
          totalReturns += result.totalProceeds;
        }
      }
    }

    return totalInvestment > 0 ? totalReturns / totalInvestment : 0;
  }
}

module.exports = WaterfallAnalysisService;
