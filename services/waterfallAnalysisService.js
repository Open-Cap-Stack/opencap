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

    // Step 1: Decide which preferred classes are better off converting to common
    const converted = this._resolveConversions(preferredClasses, commonClasses, netProceeds);

    // Step 2: Pay preferences, then share what is left, given those decisions
    const payouts = this._distributeWithConversions(
      preferredClasses,
      commonClasses,
      netProceeds,
      converted
    );

    const shareClassResults = [...preferredClasses, ...commonClasses].map(sc => {
      const payout = payouts.get(sc);
      const isCommon = sc.preferenceType === 'common';
      const conversionElected = converted.has(sc);
      const totalProceeds = payout.preference + payout.residual;
      const investment = this._investmentOf(sc);

      return {
        shareClassId: sc.shareClassId,
        shareClassName: sc.name || sc.shareClassId,
        totalShares: sc.totalShares,
        preferenceAmount: payout.preference,
        participationAmount: isCommon || conversionElected ? 0 : payout.residual,
        conversionAmount: conversionElected ? payout.residual : 0,
        totalProceeds,
        percentageOfExit: (totalProceeds / netProceeds) * 100,
        effectiveMultiple: !isCommon && investment > 0 ? totalProceeds / investment : 0,
        conversionElected
      };
    });

    // Calculate final totals
    const totalDistributed = shareClassResults.reduce((sum, r) => sum + r.totalProceeds, 0);
    const totalToPreferred = shareClassResults
      .filter(r => {
        const sc = shareClasses.find(s => s.shareClassId === r.shareClassId);
        return sc && sc.preferenceType !== 'common';
      })
      .reduce((sum, r) => sum + r.totalProceeds, 0);

    const totalToCommon = shareClassResults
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
        const investment = this._investmentOf(sc);
        return sum + (investment * (sc.liquidationMultiple || 1));
      }, 0);

      if (remainingProceeds >= totalPreferenceNeeded) {
        // Enough for full preferences at this level
        group.forEach(sc => {
          const investment = this._investmentOf(sc);
          allocations[sc.shareClassId] = investment * (sc.liquidationMultiple || 1);
        });
        remainingProceeds -= totalPreferenceNeeded;
      } else {
        // Not enough - split pro-rata within this seniority level
        group.forEach(sc => {
          const investment = this._investmentOf(sc);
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
    const totalShares = shareClasses.reduce((sum, sc) => sum + sc.totalShares, 0);

    for (const sc of shareClasses) {
      const shareRatio = totalShares > 0 ? sc.totalShares / totalShares : 0;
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
    const totalShares = shareClasses.reduce((sum, sc) => sum + sc.totalShares, 0);

    shareClasses.forEach(sc => {
      const shareRatio = totalShares > 0 ? sc.totalShares / totalShares : 0;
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
        exitValuation: scenario.exitValuation,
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
   * Amount originally invested in a share class
   * @private
   */
  static _investmentOf(sc) {
    return sc.originalInvestment || ((sc.totalShares || 0) * (sc.pricePerShare || 0));
  }

  /**
   * Decide which preferred classes convert to common.
   *
   * A class converts only if it ends up with more than it gets by holding its
   * preference, given what every other class does. The most a holder can keep per
   * share is its preference, or its cap for capped participating preferred. The
   * class with the lowest such amount is the first to gain from converting as the
   * exit grows, so classes are tested in that order. Uncapped participating
   * preferred already shares in the upside and never converts.
   *
   * @private
   * @param {Array} preferredClasses - Preferred classes sorted by seniority
   * @param {Array} commonClasses - Common classes
   * @param {number} netProceeds - Proceeds available to shareholders
   * @returns {Set} Share classes that convert
   */
  static _resolveConversions(preferredClasses, commonClasses, netProceeds) {
    const converted = new Set();

    const mostKeptPerShare = sc => {
      const preference = this._investmentOf(sc) * (sc.liquidationMultiple || 1);
      const ceiling = sc.preferenceType === 'participating_capped'
        ? Math.max(preference, this._participationCeiling(sc))
        : preference;
      return ceiling / sc.totalShares;
    };

    const candidates = preferredClasses
      .filter(sc => sc.totalShares > 0 &&
        (sc.preferenceType === 'non_participating' || sc.preferenceType === 'participating_capped'))
      .sort((a, b) => mostKeptPerShare(a) - mostKeptPerShare(b));

    const proceedsOf = (sc, decisions) => {
      const payout = this._distributeWithConversions(
        preferredClasses,
        commonClasses,
        netProceeds,
        decisions
      ).get(sc);
      return payout.preference + payout.residual;
    };

    // On a tie the class keeps its preference; the tolerance absorbs rounding noise
    const tolerance = netProceeds * 1e-12;

    for (const sc of candidates) {
      const held = proceedsOf(sc, converted);
      const asCommon = proceedsOf(sc, new Set([...converted, sc]));
      if (asCommon > held + tolerance) {
        converted.add(sc);
      }
    }

    return converted;
  }

  /**
   * Most a capped participating class can receive in total without converting
   * @private
   */
  static _participationCeiling(sc) {
    return (sc.participationCap || 1) * this._investmentOf(sc);
  }

  /**
   * Distribute proceeds for a given set of conversion decisions
   *
   * Converted classes give up their preference, so it goes to the next classes in
   * line. What is left after preferences is shared per share between common,
   * converted and participating classes. Non-participating classes that keep their
   * preference take no part in it, and their shares do not count.
   *
   * @private
   * @returns {Map} Preference and residual amounts by share class
   */
  static _distributeWithConversions(preferredClasses, commonClasses, netProceeds, converted) {
    const holders = preferredClasses.filter(sc => !converted.has(sc));
    const { allocations, remainingProceeds } = this.applyLiquidationPreferences(holders, netProceeds);

    const payouts = new Map();
    holders.forEach(sc => {
      payouts.set(sc, { preference: allocations[sc.shareClassId] || 0, residual: 0 });
    });
    [...converted, ...commonClasses].forEach(sc => {
      payouts.set(sc, { preference: 0, residual: 0 });
    });

    const claims = [...commonClasses, ...converted].map(sc => ({ sc, limit: Infinity }));
    holders.forEach(sc => {
      if (sc.preferenceType === 'participating') {
        claims.push({ sc, limit: Infinity });
      } else if (sc.preferenceType === 'participating_capped') {
        const limit = Math.max(0, this._participationCeiling(sc) - payouts.get(sc).preference);
        claims.push({ sc, limit });
      }
    });

    this._shareResidual(claims, remainingProceeds).forEach((amount, sc) => {
      payouts.get(sc).residual = amount;
    });

    // Fall back to an equal split between common classes when no share counts are provided
    const hasShares = claims.some(({ sc }) => sc.totalShares > 0);
    if (!hasShares) {
      commonClasses.forEach(sc => {
        payouts.get(sc).residual = remainingProceeds / commonClasses.length;
      });
    }

    return payouts;
  }

  /**
   * Share an amount pro-rata by share count, respecting each claim's limit.
   * What a capped claim cannot take goes to the remaining claims.
   * @private
   * @param {Array} claims - Objects with a share class (sc) and its limit
   * @param {number} amount - Amount to share
   * @returns {Map} Amount by share class
   */
  static _shareResidual(claims, amount) {
    const shared = new Map();
    let remaining = amount;
    let shares = claims.reduce((sum, { sc }) => sum + (sc.totalShares || 0), 0);

    // Claims that reach their limit at the lowest price per share are settled first
    const ordered = claims
      .filter(({ sc }) => sc.totalShares > 0)
      .sort((a, b) => {
        const limitA = a.limit / a.sc.totalShares;
        const limitB = b.limit / b.sc.totalShares;
        return limitA === limitB ? 0 : limitA - limitB;
      });

    for (const { sc, limit } of ordered) {
      const proRata = (remaining / shares) * sc.totalShares;
      const received = Math.min(proRata, limit);
      shared.set(sc, received);
      remaining -= received;
      shares -= sc.totalShares;
    }

    return shared;
  }

  /**
   * Calculate fully diluted share count
   * @private
   */
  static _calculateFullyDiluted(shareClasses) {
    return shareClasses.reduce((sum, sc) => sum + (sc.totalShares || 0), 0);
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
        const investment = this._investmentOf(sc);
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
