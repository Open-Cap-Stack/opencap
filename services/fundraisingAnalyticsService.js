/**
 * Fundraising Analytics Service
 *
 * Issue #196: Implement Fundraising Analytics Service
 * Provides comprehensive fundraising analytics features including:
 * - Aggregated fundraising analytics
 * - Dilution history calculation
 * - Investor distribution analytics
 * - Benchmarking data
 * - Forecasting algorithms
 */

const databaseAdapter = require('./databaseAdapter');
const { numericField } = require('../utils/numericField');

/**
 * Issue #1080 — why these reads filter on companyId ALONE.
 *
 * Every query in this service used to carry a `_type` discriminator as well:
 *
 *     databaseAdapter.find('FundraisingRound', { companyId, _type: 'fundraising_round' })
 *     databaseAdapter.find('Investor',         { companyId, _type: 'investor' })
 *
 * `_type` is written by the model wrappers' own create only
 * (`models/FundraisingRoundModel.js`, `models/Investor.js`). The REST paths
 * that actually create these rows do not go through those wrappers — they call
 * `databaseAdapter.create`, which hands `data` straight to
 * `zerodbService.insertRow` and never adds a discriminator:
 *
 *     controllers/fundraisingRoundController.js  createFundraisingRound
 *     controllers/investorController.js          (two create sites)
 *
 * So every round and investor created through the API has no `_type`, and each
 * of these filters silently excluded all of them. The rows were never missing
 * and the aggregation arithmetic was never wrong — the reads simply matched
 * nothing, so the endpoint answered `totalRaised: 0`, `numberOfRounds: 0`,
 * `roundsByType: {}`, `latestRound: null` for companies holding real rounds.
 *
 * The giveaway that this was a filter bug rather than "working as designed":
 * the list endpoint for the same table (`getFundraisingRounds`) filters on
 * companyId alone, so the identical rows appeared on the rounds page while the
 * analytics page read zero. One table, two different notions of which rows
 * exist.
 *
 * Dropping the discriminator rather than backfilling it: `_type` carries no
 * information here. `FundraisingRound` maps to the `fundraising_rounds` table
 * and `Investor` to its own, so the table already IS the type — the
 * discriminator is a vestige of a shared-collection layout this storage does
 * not use. Backfilling would mean writing a value to every existing row AND
 * adding it to both create paths, leaving two places to forget it again, with
 * the list endpoints still disagreeing with the analytics ones in the interim.
 * Removing it makes both create paths equivalent by construction.
 *
 * What must NOT be lost in the loosening: `companyId` is the tenancy term on
 * every one of these reads. Dropping `_type` must never drop or weaken that —
 * tests/unit/services/fundraisingAnalyticsTypeFilter.test.js asserts each
 * filter still pins the company, with another tenant's round in the table.
 */
class FundraisingAnalyticsService {
  constructor() {
    // Default benchmark values for different industries
    this.defaultBenchmarks = {
      seedRoundMedian: 1500000,
      seriesAMedian: 10000000,
      seriesBMedian: 30000000,
      averageDilutionSeed: 20,
      averageDilutionSeriesA: 20,
      averageDilutionSeriesB: 15,
      timeToSeriesAMonths: 18,
      timeToSeriesBMonths: 24
    };
  }

  /**
   * Issue #1940: resolve burn and runway from the fields that actually exist.
   *
   * THE BUG THIS REPLACES. Both call sites read two field names that
   * `models/financialReport.js` does not declare and that nothing in the repo
   * ever writes:
   *
   *   burnRate = financials.monthlyBurnRate || 0;
   *   const currentCash = financials.currentCash || 0;
   *   runwayMonths = burnRate > 0 ? Math.floor(currentCash / burnRate) : 0;
   *
   * A write-site grep over controllers/ services/ models/ utils/ middleware/
   * jobs/ routes/ scripts/ packages/ finds ZERO hits for either. The only other
   * `monthlyBurnRate` in the repo is models/MaterialEvent.js:890, where it is a
   * destructured FUNCTION PARAMETER — caller-supplied, never stored. So
   * `burnRate` was always 0, the ternary always took its else branch, and
   * `runwayMonths` was always 0, for every company. This is the #1906 family,
   * the fourth instance after #1873/#1869/#1913.
   *
   * WHAT IS RECOVERABLE AND WHAT IS NOT — the whole point of this helper.
   *
   * BURN is derivable: `totalExpenses - totalRevenue`, normalised to a month by
   * `reportType`. Those three fields ARE declared and ARE written.
   *
   * CASH IS NOT. No field in the entire FinancialReport schema represents a
   * cash balance — there is revenue, expenses and net income, but no balance
   * sheet. So the runway is genuinely unknowable from stored data, and this
   * returns `null` for it rather than 0.
   *
   * Returning 0 for an unknown cash balance is what created the original bug.
   * Substituting a differently-fabricated number would be the
   * `numericField(x, null) -> 0` trap of #1809 in a new place: a confident
   * wrong answer is worse than an admitted gap, and worst of all when the
   * consumer turns it into a priority-high instruction to go raise money.
   *
   * `currentCash` is therefore accepted as an explicit CALLER-SUPPLIED figure
   * (the MaterialEvent.js pattern) so the feature can work for a caller that
   * knows it, while never inventing one.
   *
   * @param {string} companyId
   * @param {Object} [options]
   * @param {number} [options.currentCash] - caller-supplied cash balance; no
   *   stored field holds this, so omitting it yields an unavailable runway
   *   rather than a zero.
   * @returns {Object} { burnRate, currentCash, runwayMonths,
   *   runwayUnavailableReason } where an unknowable figure is `null`.
   */
  async _resolveBurnAndRunway(companyId, options = {}) {
    // Issue #1940 defect 3: `databaseAdapter.findOne` resolves to
    // `_findInZeroDB(table, query, { limit: 1 })` with NO sort
    // (services/databaseAdapter.js:253), so it returned whichever row storage
    // happened to yield first. Runway is a point-in-time measure, so it has to
    // come from the LATEST period — otherwise fixing the field names alone
    // would still derive burn from a random historical quarter.
    const reports = await databaseAdapter.find('FinancialReport', { companyId });

    const latest = (reports || [])
      .slice()
      .sort((a, b) => new Date(b.reportDate) - new Date(a.reportDate))[0];

    // No report at all: burn is unavailable too, not zero. "I have no data" and
    // "this company spends nothing" are different answers.
    if (!latest) {
      return {
        burnRate: null,
        currentCash: null,
        runwayMonths: null,
        runwayUnavailableReason:
          'No financial report on file, so the monthly burn rate cannot be derived.'
      };
    }

    // #1220: ZeroDB returns stored numerics as STRINGS for real rows, so these
    // are coerced rather than trusted. `-` would coerce two strings by luck,
    // but an absent field would make the result NaN and poison every
    // comparison downstream.
    const totalExpenses = numericField(latest.totalExpenses);
    const totalRevenue = numericField(latest.totalRevenue);

    const MONTHS_PER_PERIOD = { monthly: 1, quarterly: 3, annual: 12 };
    const months = MONTHS_PER_PERIOD[latest.reportType] || 3;

    // A profitable company burns nothing, rather than a negative amount.
    const netBurnForPeriod = Math.max(0, totalExpenses - totalRevenue);
    const burnRate = netBurnForPeriod / months;

    const suppliedCash = options.currentCash;
    const hasCash = suppliedCash !== undefined && suppliedCash !== null
      && Number.isFinite(Number(suppliedCash));

    if (!hasCash) {
      return {
        burnRate,
        currentCash: null,
        runwayMonths: null,
        runwayUnavailableReason:
          'No cash balance is available: the financial report schema records '
          + 'revenue, expenses and net income but no cash or bank balance, so '
          + 'runway cannot be computed from stored data.'
      };
    }

    const currentCash = numericField(suppliedCash);

    return {
      burnRate,
      currentCash,
      runwayMonths: burnRate > 0 ? Math.floor(currentCash / burnRate) : null,
      runwayUnavailableReason: burnRate > 0
        ? null
        : 'The company is not burning cash, so a runway in months is undefined.'
    };
  }

  /**
   * Get aggregated fundraising overview for a company
   * @param {string} companyId - Company identifier
   * @returns {Object} Fundraising overview with totals and statistics
   */
  async getOverview(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    // Fetch all fundraising rounds for the company
    const rounds = await databaseAdapter.find('FundraisingRound', { companyId });

    const totalRaised = rounds.reduce((sum, round) => sum + numericField(round.amountRaised), 0);
    const totalEquityGiven = rounds.reduce((sum, round) => sum + numericField(round.equityGiven), 0);
    const numberOfRounds = rounds.length;
    const averageRoundSize = numberOfRounds > 0 ? totalRaised / numberOfRounds : 0;

    // Calculate round breakdown by type
    const roundsByType = this._groupRoundsByType(rounds);

    // Get latest round info
    const sortedRounds = [...rounds].sort((a, b) => new Date(b.date) - new Date(a.date));
    const latestRound = sortedRounds[0] || null;

    return {
      companyId,
      totalRaised,
      totalEquityGiven,
      numberOfRounds,
      averageRoundSize,
      roundsByType,
      latestRound: latestRound ? {
        roundName: latestRound.roundName,
        amountRaised: latestRound.amountRaised,
        date: latestRound.date,
        roundType: latestRound.RoundType
      } : null,
      generatedAt: new Date()
    };
  }

  /**
   * Get key fundraising metrics
   * @param {string} companyId - Company identifier
   * @param {Object} options - Options for metrics calculation
   * @returns {Object} Key metrics including valuation and dilution
   */
  async getKeyMetrics(companyId, options = {}) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    // Fetch fundraising rounds
    const rounds = await databaseAdapter.find('FundraisingRound', { companyId });

    // Sort by date to get latest
    const sortedRounds = [...rounds].sort((a, b) => new Date(b.date) - new Date(a.date));
    const latestRound = sortedRounds[0];

    // Calculate valuations
    let preMoneyValuation = 0;
    let postMoneyValuation = 0;

    if (latestRound && latestRound.equityGiven > 0) {
      // Post-money = Amount Raised / Equity Given * 100
      postMoneyValuation = (latestRound.amountRaised / latestRound.equityGiven) * 100;
      preMoneyValuation = postMoneyValuation - latestRound.amountRaised;
    }

    // Calculate average dilution
    const totalEquityGiven = rounds.reduce((sum, r) => sum + numericField(r.equityGiven), 0);
    const averageDilution = rounds.length > 0 ? totalEquityGiven / rounds.length : 0;

    // Issue #1940: burn derived from declared fields, runway reported as
    // unavailable rather than fabricated as 0. See _resolveBurnAndRunway.
    const { burnRate, runwayMonths, runwayUnavailableReason } =
      await this._resolveBurnAndRunway(companyId, options);

    return {
      companyId,
      preMoneyValuation,
      postMoneyValuation,
      averageDilution,
      runwayMonths,
      runwayUnavailableReason,
      burnRate,
      totalRaised: rounds.reduce((sum, r) => sum + numericField(r.amountRaised), 0),
      roundCount: rounds.length,
      generatedAt: new Date()
    };
  }

  /**
   * Get fundraising timeline with all rounds
   * @param {string} companyId - Company identifier
   * @returns {Object} Timeline of fundraising events
   */
  async getTimeline(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    // Fetch all fundraising rounds
    const rounds = await databaseAdapter.find('FundraisingRound', { companyId });

    // Sort by date ascending
    const sortedRounds = [...rounds].sort((a, b) => new Date(a.date) - new Date(b.date));

    // Build timeline with cumulative data
    let cumulativeRaised = 0;
    let cumulativeEquity = 0;

    const timeline = sortedRounds.map((round, index) => {
      cumulativeRaised += numericField(round.amountRaised);
      cumulativeEquity += numericField(round.equityGiven);

      return {
        roundId: round.roundId,
        roundName: round.roundName,
        roundType: round.RoundType,
        amountRaised: round.amountRaised,
        equityGiven: round.equityGiven,
        date: round.date,
        cumulativeRaised,
        cumulativeEquity,
        roundNumber: index + 1,
        investorCount: Array.isArray(round.investors) ? round.investors.length : 0
      };
    });

    return {
      companyId,
      timeline,
      totalRounds: timeline.length,
      dateRange: timeline.length > 0 ? {
        start: timeline[0].date,
        end: timeline[timeline.length - 1].date
      } : null,
      generatedAt: new Date()
    };
  }

  /**
   * Get investor breakdown and distribution analytics
   * @param {string} companyId - Company identifier
   * @returns {Object} Investor distribution by type and equity
   */
  async getInvestorBreakdown(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    // Fetch all investors for the company
    const investors = await databaseAdapter.find('Investor', { companyId });

    const totalInvestors = investors.length;

    if (totalInvestors === 0) {
      return {
        companyId,
        totalInvestors: 0,
        totalInvested: 0,
        byType: {},
        byEquity: [],
        topInvestors: [],
        generatedAt: new Date()
      };
    }

    // Group by investor type
    const byType = {};
    investors.forEach(inv => {
      const type = inv.investorType || 'Other';
      if (!byType[type]) {
        byType[type] = {
          count: 0,
          totalInvested: 0,
          totalEquity: 0
        };
      }
      byType[type].count += 1;
      byType[type].totalInvested += numericField(inv.investmentAmount);
      byType[type].totalEquity += numericField(inv.equityPercentage);
    });

    // Calculate percentages for type breakdown
    Object.keys(byType).forEach(type => {
      byType[type].percentageOfInvestors = (byType[type].count / totalInvestors) * 100;
    });

    // Group by equity brackets
    const byEquity = this._groupByEquityBracket(investors);

    // Top investors by investment amount
    const sortedInvestors = [...investors].sort((a, b) =>
      (b.investmentAmount || 0) - (a.investmentAmount || 0)
    );
    const topInvestors = sortedInvestors.slice(0, 5).map(inv => ({
      investorId: inv.investorId,
      investorType: inv.investorType,
      investmentAmount: inv.investmentAmount,
      equityPercentage: inv.equityPercentage
    }));

    const totalInvested = investors.reduce((sum, inv) => sum + numericField(inv.investmentAmount), 0);

    return {
      companyId,
      totalInvestors,
      totalInvested,
      byType,
      byEquity,
      topInvestors,
      generatedAt: new Date()
    };
  }

  /**
   * Calculate dilution history over time
   * @param {string} companyId - Company identifier
   * @returns {Object} Dilution events and cumulative dilution
   */
  async getDilutionHistory(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    // Fetch all fundraising rounds
    const rounds = await databaseAdapter.find('FundraisingRound', { companyId });

    // Sort by date ascending
    const sortedRounds = [...rounds].sort((a, b) => new Date(a.date) - new Date(b.date));

    // Calculate dilution for each round
    let cumulativeDilution = 0;
    const dilutionEvents = sortedRounds.map(round => {
      const dilution = numericField(round.equityGiven);
      cumulativeDilution += dilution;
      const founderEquityAfter = 100 - cumulativeDilution;

      return {
        roundId: round.roundId,
        roundName: round.roundName,
        roundType: round.RoundType,
        date: round.date,
        dilution,
        cumulativeDilution,
        founderEquityAfter,
        amountRaised: round.amountRaised,
        impliedValuation: dilution > 0 ? (round.amountRaised / dilution) * 100 : 0
      };
    });

    const founderEquityRemaining = 100 - cumulativeDilution;

    return {
      companyId,
      dilutionEvents,
      cumulativeDilution,
      founderEquityRemaining,
      roundCount: dilutionEvents.length,
      averageDilutionPerRound: dilutionEvents.length > 0
        ? cumulativeDilution / dilutionEvents.length
        : 0,
      generatedAt: new Date()
    };
  }

  /**
   * Get industry benchmarks and comparison
   * @param {string} companyId - Company identifier
   * @param {Object} options - Options including industry
   * @returns {Object} Benchmark comparison results
   */
  async getBenchmarks(companyId, options = {}) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const { industry } = options;

    // Fetch company's fundraising data
    const rounds = await databaseAdapter.find('FundraisingRound', { companyId });

    // Try to fetch industry benchmarks
    let industryBenchmarks = null;
    if (industry) {
      industryBenchmarks = await databaseAdapter.findOne('IndustryBenchmark', { industry });
    }

    // Use default benchmarks if none found
    const benchmarks = industryBenchmarks?.benchmarks || this.defaultBenchmarks;

    // Calculate company metrics for comparison
    const seedRounds = rounds.filter(r => r.RoundType === 'Seed');
    const seriesARounds = rounds.filter(r => r.RoundType === 'Series A');
    const seriesBRounds = rounds.filter(r => r.RoundType === 'Series B');

    const companyMetrics = {
      seedRoundSize: seedRounds.length > 0
        ? seedRounds.reduce((sum, r) => sum + numericField(r.amountRaised), 0) / seedRounds.length
        : null,
      seriesARoundSize: seriesARounds.length > 0
        ? seriesARounds.reduce((sum, r) => sum + numericField(r.amountRaised), 0) / seriesARounds.length
        : null,
      seriesBRoundSize: seriesBRounds.length > 0
        ? seriesBRounds.reduce((sum, r) => sum + numericField(r.amountRaised), 0) / seriesBRounds.length
        : null,
      averageDilution: rounds.length > 0
        ? rounds.reduce((sum, r) => sum + numericField(r.equityGiven), 0) / rounds.length
        : null
    };

    // Compare with benchmarks
    const comparison = this._compareWithBenchmarks(companyMetrics, benchmarks);

    return {
      companyId,
      industry: industry || 'default',
      industryBenchmarks: benchmarks,
      companyMetrics,
      comparison,
      generatedAt: new Date()
    };
  }

  /**
   * Get fundraising projections and recommendations
   * @param {string} companyId - Company identifier
   * @param {Object} options - Projection options
   * @returns {Object} Projections and recommendations
   */
  async getProjections(companyId, options = {}) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    // Fetch fundraising rounds
    const rounds = await databaseAdapter.find('FundraisingRound', { companyId });

    // Issue #1940: burn derived from declared fields; runway is `null` when no
    // cash balance is available, because no stored field holds one. See
    // _resolveBurnAndRunway for why a 0 here was the whole defect.
    const { burnRate, currentCash, runwayMonths, runwayUnavailableReason } =
      await this._resolveBurnAndRunway(companyId, options);

    // Determine next round type based on history
    const sortedRounds = [...rounds].sort((a, b) => new Date(b.date) - new Date(a.date));
    const latestRound = sortedRounds[0];
    const nextRoundType = this._predictNextRoundType(latestRound?.RoundType);

    // Estimate next round size based on growth patterns
    const nextRoundEstimate = this._estimateNextRoundSize(rounds, nextRoundType);

    // Calculate projected valuation
    const projectedValuation = this._projectValuation(rounds, nextRoundType);

    // Generate recommendations
    const recommendations = this._generateRecommendations({
      runwayMonths,
      burnRate,
      rounds,
      currentCash,
      nextRoundType
    });

    return {
      companyId,
      runwayMonths,
      runwayUnavailableReason,
      burnRate,
      currentCash,
      nextRoundType,
      nextRoundEstimate,
      projectedValuation,
      // Issue #1940: pre-fix this read `runwayMonths > 6 ? ... : 'immediately'`
      // against a runway that was always 0, so it was ALWAYS 'immediately'. An
      // unknown runway must not imply urgency — `null > 6` is false, so the
      // old expression would have kept telling every company to raise now.
      optimalRaiseTimeframe: runwayMonths === null
        ? 'unknown: no cash balance on file'
        : (runwayMonths > 6 ? 'within 3 months' : 'immediately'),
      recommendations,
      generatedAt: new Date()
    };
  }

  // Private helper methods

  /**
   * Group rounds by type
   * @param {Array} rounds - Fundraising rounds
   * @returns {Object} Rounds grouped by type
   */
  _groupRoundsByType(rounds) {
    const grouped = {};
    rounds.forEach(round => {
      const type = round.RoundType || 'Other';
      if (!grouped[type]) {
        grouped[type] = {
          count: 0,
          totalRaised: 0,
          totalEquity: 0
        };
      }
      grouped[type].count += 1;
      grouped[type].totalRaised += numericField(round.amountRaised);
      grouped[type].totalEquity += numericField(round.equityGiven);
    });
    return grouped;
  }

  /**
   * Group investors by equity bracket
   * @param {Array} investors - Investors
   * @returns {Array} Equity bracket distribution
   */
  _groupByEquityBracket(investors) {
    const brackets = [
      { min: 0, max: 1, label: '0-1%' },
      { min: 1, max: 5, label: '1-5%' },
      { min: 5, max: 10, label: '5-10%' },
      { min: 10, max: 100, label: '10%+' }
    ];

    return brackets.map(bracket => {
      const inBracket = investors.filter(inv => {
        const equity = inv.equityPercentage || 0;
        return equity >= bracket.min && equity < bracket.max;
      });
      return {
        bracket: bracket.label,
        count: inBracket.length,
        totalEquity: inBracket.reduce((sum, inv) => sum + numericField(inv.equityPercentage), 0)
      };
    });
  }

  /**
   * Compare company metrics with benchmarks
   * @param {Object} metrics - Company metrics
   * @param {Object} benchmarks - Industry benchmarks
   * @returns {Object} Comparison results
   */
  _compareWithBenchmarks(metrics, benchmarks) {
    const comparison = {};

    if (metrics.seedRoundSize !== null && benchmarks.seedRoundMedian) {
      const diff = metrics.seedRoundSize - benchmarks.seedRoundMedian;
      comparison.seedRound = {
        company: metrics.seedRoundSize,
        benchmark: benchmarks.seedRoundMedian,
        difference: diff,
        performance: diff >= 0 ? 'above' : 'below'
      };
    }

    if (metrics.seriesARoundSize !== null && benchmarks.seriesAMedian) {
      const diff = metrics.seriesARoundSize - benchmarks.seriesAMedian;
      comparison.seriesA = {
        company: metrics.seriesARoundSize,
        benchmark: benchmarks.seriesAMedian,
        difference: diff,
        performance: diff >= 0 ? 'above' : 'below'
      };
    }

    if (metrics.averageDilution !== null && benchmarks.averageDilutionSeed) {
      // For dilution, lower is better
      const diff = benchmarks.averageDilutionSeed - metrics.averageDilution;
      comparison.dilution = {
        company: metrics.averageDilution,
        benchmark: benchmarks.averageDilutionSeed,
        difference: diff,
        performance: diff >= 0 ? 'better' : 'worse'
      };
    }

    return comparison;
  }

  /**
   * Predict next round type based on history
   * @param {string} currentRoundType - Current/latest round type
   * @returns {string} Predicted next round type
   */
  _predictNextRoundType(currentRoundType) {
    const progression = {
      'Pre-Seed': 'Seed',
      'Seed': 'Series A',
      'Series A': 'Series B',
      'Series B': 'Series C',
      'Series C': 'Series D',
      'Series D': 'Growth'
    };
    return progression[currentRoundType] || 'Seed';
  }

  /**
   * Estimate next round size
   * @param {Array} rounds - Historical rounds
   * @param {string} nextRoundType - Predicted next round type
   * @returns {Object} Round size estimate
   */
  _estimateNextRoundSize(rounds, nextRoundType) {
    // Typical round size multipliers
    const typicalSizes = {
      'Seed': 1500000,
      'Series A': 10000000,
      'Series B': 30000000,
      'Series C': 75000000,
      'Series D': 150000000,
      'Growth': 250000000
    };

    const baseEstimate = typicalSizes[nextRoundType] || 5000000;

    // Adjust based on historical growth if available
    if (rounds.length >= 2) {
      const sortedRounds = [...rounds].sort((a, b) => new Date(a.date) - new Date(b.date));
      const latestRound = sortedRounds[sortedRounds.length - 1];
      const previousRound = sortedRounds[sortedRounds.length - 2];

      if (previousRound.amountRaised > 0) {
        const growthRate = latestRound.amountRaised / previousRound.amountRaised;
        return {
          low: Math.round(baseEstimate * 0.7),
          mid: Math.round(baseEstimate),
          high: Math.round(baseEstimate * 1.3),
          basedOnGrowth: Math.round(latestRound.amountRaised * growthRate)
        };
      }
    }

    return {
      low: Math.round(baseEstimate * 0.7),
      mid: Math.round(baseEstimate),
      high: Math.round(baseEstimate * 1.3),
      basedOnGrowth: null
    };
  }

  /**
   * Project company valuation
   * @param {Array} rounds - Historical rounds
   * @param {string} nextRoundType - Next round type
   * @returns {Object} Valuation projection
   */
  _projectValuation(rounds, nextRoundType) {
    if (rounds.length === 0) {
      return {
        current: 0,
        projected: 0,
        methodology: 'No historical data available'
      };
    }

    const sortedRounds = [...rounds].sort((a, b) => new Date(b.date) - new Date(a.date));
    const latestRound = sortedRounds[0];

    // Calculate current post-money valuation
    let currentValuation = 0;
    if (latestRound.equityGiven > 0) {
      currentValuation = (latestRound.amountRaised / latestRound.equityGiven) * 100;
    }

    // Typical valuation step-ups between rounds
    const stepUps = {
      'Seed': 2.5,
      'Series A': 3,
      'Series B': 2.5,
      'Series C': 2,
      'Series D': 1.5,
      'Growth': 1.3
    };

    const stepUp = stepUps[nextRoundType] || 2;
    const projectedValuation = currentValuation * stepUp;

    return {
      current: currentValuation,
      projected: projectedValuation,
      stepUpMultiple: stepUp,
      methodology: 'Based on typical round-to-round valuation step-ups'
    };
  }

  /**
   * Generate fundraising recommendations
   * @param {Object} data - Company data for recommendations
   * @returns {Array} List of recommendations
   */
  _generateRecommendations(data) {
    const recommendations = [];
    const { runwayMonths, burnRate, rounds, currentCash, nextRoundType } = data;

    // Runway-based recommendations
    //
    // Issue #1940: gated on AVAILABILITY before value. Pre-fix `runwayMonths`
    // was structurally 0 for every company (it was computed from two field
    // names no schema declares), so `0 < 6` was always true and this endpoint
    // told EVERY founder, unconditionally, that they had under six months of
    // runway and should begin fundraising immediately. The `< 12` and `else`
    // branches below were dead code, unreachable for every possible input.
    //
    // This gate is the half that makes the defect stop being dangerous, and it
    // is deliberately separate from the burn derivation in
    // _resolveBurnAndRunway: a `null` check here is what prevents the next
    // unavailable figure from becoming priority-high financial advice,
    // regardless of why it is unavailable. Mutation-tested independently
    // (#1898 — a producer fix masks a consumer gap).
    //
    // Note `null < 6` is TRUE in JS (null coerces to 0), so an explicit
    // null-check is required; reordering these branches would silently
    // reinstate the bug.
    if (runwayMonths === null || runwayMonths === undefined) {
      recommendations.push({
        priority: 'medium',
        category: 'runway',
        message: 'Runway is unknown: no cash balance is on file, so months of '
          + 'runway cannot be computed from the stored financial reports.',
        action: 'Record a current cash balance to enable runway and burn analysis'
      });
    } else if (runwayMonths < 6) {
      recommendations.push({
        priority: 'high',
        category: 'runway',
        message: 'Runway is below 6 months. Begin fundraising immediately.',
        action: 'Start investor outreach now'
      });
    } else if (runwayMonths < 12) {
      recommendations.push({
        priority: 'medium',
        category: 'runway',
        message: 'Runway between 6-12 months. Start preparing for next round.',
        action: 'Begin building investor relationships and materials'
      });
    } else {
      recommendations.push({
        priority: 'low',
        category: 'runway',
        message: 'Healthy runway of 12+ months.',
        action: 'Focus on growth metrics before next raise'
      });
    }

    // Round-specific recommendations
    if (nextRoundType === 'Series A' && rounds.length > 0) {
      recommendations.push({
        priority: 'medium',
        category: 'metrics',
        message: 'Preparing for Series A: Focus on ARR and growth rate.',
        action: 'Aim for $1M+ ARR or clear path to product-market fit'
      });
    }

    // Burn rate recommendations
    if (burnRate > 0 && currentCash > 0) {
      const burnEfficiency = currentCash / burnRate;
      if (burnEfficiency < 12) {
        recommendations.push({
          priority: 'medium',
          category: 'burn',
          message: 'Consider optimizing burn rate to extend runway.',
          action: 'Review operational expenses for efficiency opportunities'
        });
      }
    }

    // General recommendations
    recommendations.push({
      priority: 'low',
      category: 'general',
      message: `Typical ${nextRoundType} round preparation takes 3-6 months.`,
      action: 'Build data room and update pitch materials'
    });

    return recommendations;
  }
}

// Export singleton instance
module.exports = new FundraisingAnalyticsService();
