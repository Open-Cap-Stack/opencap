/**
 * Risk Assessment Service
 *
 * [Feature] Issue #44: Implement Enhanced Financial Services
 * Provides comprehensive risk assessment features including:
 * - Financial risk scoring
 * - Anomaly detection in transactions
 * - Alert system for risk thresholds
 */

const databaseAdapter = require('./databaseAdapter');
// Issue #1060: the service-layer ownership check and its explicit platform
// sentinel. Imported rather than reimplemented so the alias list (#970) and
// the deny-on-indeterminate decision apply here identically — a fourth local
// copy of this comparison is exactly the drift #984 documented.
const { isServiceScopeSatisfied, PLATFORM_SCOPE } = require('../middleware/companyScope');
// Issue #1705: adapter-returned rows carry `row_id`, not `_id`, so the
// duplicate-alert sweep must resolve each sibling's id through the shared
// helper rather than a local chain (#1661).
const { rowKey } = require('../utils/rowKey');
// Issue #1841: ZeroDB returns numeric fields as STRINGS for real rows (#1220,
// measured on live data) and the base model enforces neither declared types
// nor `required` (#1189). Every statistic below is computed over stored fields,
// and `+` on strings CONCATENATES — which made two live risk controls inert in
// opposite directions. Shared coercion (#1779/#1784) rather than a local copy.
const { numericField } = require('../utils/numericField');

class RiskAssessmentService {
  constructor() {
    // Risk thresholds
    this.riskThresholds = {
      liquidity: {
        currentRatio: { low: 2.0, medium: 1.5, high: 1.0 },
        quickRatio: { low: 1.5, medium: 1.0, high: 0.5 }
      },
      leverage: {
        debtToEquity: { low: 0.5, medium: 1.0, high: 2.0 },
        interestCoverage: { low: 5.0, medium: 2.5, high: 1.5 }
      },
      profitability: {
        netMargin: { low: 15, medium: 8, high: 3 }
      }
    };

    // Anomaly detection settings
    this.anomalySettings = {
      standardDeviationThreshold: 2.0,
      minDataPoints: 5
    };
  }

  /**
   * Calculate overall financial risk score
   * @param {string} companyId - Company identifier
   * @param {Object} options - Options for risk calculation
   * @returns {Object} Risk score and components
   */
  async calculateRiskScore(companyId, options = {}) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    // Fetch latest financial data
    const financialData = await databaseAdapter.findOne('FinancialReport',
      { companyId },
      { sort: { reportDate: -1 } }
    );

    if (!financialData) {
      throw new Error('Financial data not found');
    }

    // Fetch historical data for trend analysis
    const historicalData = await databaseAdapter.find('FinancialReport',
      { companyId },
      { sort: { reportDate: 1 }, limit: 12 }
    );

    // Calculate individual risk components
    const liquidityRisk = this._calculateLiquidityRisk(financialData);
    const leverageRisk = this._calculateLeverageRisk(financialData);
    const profitabilityRisk = this._calculateProfitabilityRisk(financialData);
    const cashFlowRisk = this._calculateCashFlowRisk(financialData);
    const volatilityRisk = this._calculateVolatilityRisk(historicalData);

    // Calculate overall weighted score
    const weights = {
      liquidity: 0.25,
      leverage: 0.25,
      profitability: 0.20,
      cashFlow: 0.20,
      volatility: 0.10
    };

    const overallScore = Math.round(
      liquidityRisk.score * weights.liquidity +
      leverageRisk.score * weights.leverage +
      profitabilityRisk.score * weights.profitability +
      cashFlowRisk.score * weights.cashFlow +
      volatilityRisk.score * weights.volatility
    );

    // Determine risk level
    let riskLevel;
    if (overallScore < 30) {
      riskLevel = 'low';
    } else if (overallScore < 70) {
      riskLevel = 'medium';
    } else {
      riskLevel = 'high';
    }

    return {
      companyId,
      overallScore,
      riskLevel,
      components: {
        liquidityRisk,
        leverageRisk,
        profitabilityRisk,
        cashFlowRisk,
        volatilityRisk
      },
      weights,
      calculatedAt: new Date()
    };
  }

  /**
   * Detect anomalies in transactions
   * @param {string} companyId - Company identifier
   * @param {Object} options - Detection options
   * @returns {Object} Detected anomalies
   */
  async detectAnomalies(companyId, options = {}) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const { period, detectionType = 'all' } = options;

    // Build query
    const query = { companyId };
    if (period) {
      // Parse period (e.g., 'Q4-2023')
      const periodDates = this._parsePeriod(period);
      if (periodDates) {
        query.date = {
          $gte: periodDates.start,
          $lte: periodDates.end
        };
      }
    }

    // Fetch transaction data
    const transactions = await databaseAdapter.find('Transaction', query, {
      sort: { date: 1 }
    });

    const result = {
      companyId,
      anomalies: [],
      volumeAnomalies: [],
      timingAnomalies: [],
      analyzedTransactions: transactions.length,
      analysisDate: new Date()
    };

    if (transactions.length < this.anomalySettings.minDataPoints) {
      result.message = 'Insufficient data for anomaly detection';
      return result;
    }

    // Detect amount anomalies
    if (detectionType === 'all' || detectionType === 'amount') {
      result.anomalies = this._detectAmountAnomalies(transactions);
    }

    // Detect volume anomalies
    if (detectionType === 'all' || detectionType === 'volume') {
      result.volumeAnomalies = this._detectVolumeAnomalies(transactions);
    }

    // Detect timing anomalies
    if (detectionType === 'all' || detectionType === 'timing') {
      result.timingAnomalies = this._detectTimingAnomalies(transactions);
    }

    return result;
  }

  /**
   * Create a risk alert
   * @param {string} companyId - Company identifier
   * @param {Object} alertData - Alert data
   * @returns {Object} Created alert
   */
  async createAlert(companyId, alertData) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    if (!alertData.type) {
      throw new Error('Alert type is required');
    }

    // Check for existing active alert of same type
    const existingAlert = await databaseAdapter.findOne('RiskAlert', {
      companyId,
      type: alertData.type,
      status: 'active'
    });

    if (existingAlert) {
      return {
        duplicate: true,
        existingAlertId: existingAlert.alertId,
        message: 'Active alert of this type already exists'
      };
    }

    // Calculate severity if not provided
    const severity = alertData.severity || this._calculateAlertSeverity(alertData);

    // Create alert
    const alert = await databaseAdapter.create('RiskAlert', {
      alertId: this._generateAlertId(),
      companyId,
      type: alertData.type,
      severity,
      threshold: alertData.threshold,
      currentValue: alertData.currentValue,
      message: alertData.message,
      status: 'active',
      createdAt: new Date()
    });

    return alert;
  }

  /**
   * Get alerts for a company
   * @param {string} companyId - Company identifier
   * @param {Object} options - Filter options
   * @returns {Object} Alerts list
   */
  async getAlerts(companyId, options = {}) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const query = { companyId };

    if (options.status) {
      query.status = options.status;
    }

    if (options.severity) {
      query.severity = options.severity;
    }

    if (options.type) {
      query.type = options.type;
    }

    const alerts = await databaseAdapter.find('RiskAlert', query, {
      sort: { createdAt: -1 }
    });

    return {
      companyId,
      alerts,
      count: alerts.length,
      retrievedAt: new Date()
    };
  }

  /**
   * Resolve an alert
   * @param {string} alertId - Alert identifier
   * @param {Object} resolution - Resolution details
   * @returns {Object} Updated alert
   */
  async resolveAlert(alertId, resolution = {}, companyId) {
    if (!alertId) {
      throw new Error('Alert ID is required');
    }

    // Issue #1011: this took an alertId and wrote, with no company anywhere in
    // the request — so app.js:719's global verifyCompanyAccess() had nothing to
    // check (extractRequestCompanyId resolved null and took its "no company in
    // the request" branch), and any privileged caller could resolve ANOTHER
    // company's risk alert. Same class as #1019's batchGetMetrics: the real gap
    // is a handler whose company the shared resolver cannot see.
    //
    // The check lives HERE rather than only in the controller because the
    // service is the enforcement point — any other caller of resolveAlert()
    // would bypass a controller-only guard. That is #973's lesson, where I
    // closed an issue having guarded the controller and left the service open.
    //
    // Issue #1060: the guard below used to be `if (companyId) { ...check... }`
    // — conditional on its own DEFAULTED parameter. So this comment described
    // a guard that any caller omitting the third argument skipped entirely,
    // which is #984's "a comment asserting a fix that is not there" exactly.
    // It also compared with `existing.companyId && existing.companyId !==
    // companyId`, #970's null-passthrough, admitting an untenanted alert to
    // any caller.
    //
    // Both now route through the shared service-layer helper: an omitted scope
    // THROWS (a caller bug, named at the first call rather than silently
    // passing), a platform caller passes PLATFORM_SCOPE explicitly, and
    // indeterminable tenancy denies per #970.
    const existing = await databaseAdapter.findById('RiskAlert', alertId);
    if (!existing) {
      throw new Error('Alert not found');
    }
    if (!isServiceScopeSatisfied(existing, companyId, { what: 'risk alert' })) {
      // 404, byte-identical to the genuinely-missing case above, so alertIds
      // cannot be enumerated across tenants.
      throw new Error('Alert not found');
    }

    const resolvedFields = {
      status: 'resolved',
      resolvedAt: new Date(),
      resolvedBy: resolution.resolvedBy,
      resolutionNotes: resolution.notes
    };

    const updatedAlert = await databaseAdapter.findByIdAndUpdate(
      'RiskAlert',
      alertId,
      resolvedFields
    );

    if (!updatedAlert) {
      throw new Error('Alert not found');
    }

    // Issue #1705: createAlert is check-then-act, so two concurrent calls can
    // both create an "only one of these" alert. That race is NOT prevented
    // here and this comment must not be read as claiming it is: ZeroDB has no
    // unique constraint to catch (ZeroDBModel.createWithUniquenessCheck is
    // itself findOne-then-create, models/base/ZeroDBModel.js:469-481) and no
    // compare-and-swap to guard a create-vs-create window (#1659/#1687). A
    // guard that merely narrowed the window, described as if it closed it, is
    // the overclaim #1687 had to go back and correct.
    //
    // What IS fixed is the consequence, which needs no concurrency to hit and
    // which a create-side guard could not repair anyway, because duplicate
    // rows are already in the table from races that have already happened.
    //
    // Measured against the real service before this change:
    //
    //   concurrent createAlert x2  -> 2 ACTIVE 'runway' alerts, NEITHER
    //                                 reported as a duplicate
    //   resolve ONE of them        -> 1 still active: the risk the operator
    //                                 just handled still reads as unhandled
    //   createAlert again          -> duplicate: true — the survivor now MASKS
    //                                 the condition, so no fresh alert can be
    //                                 raised for it either
    //
    // That is a stuck state, not a cosmetic one: the operator cannot clear the
    // condition through the single alert the UI shows them, and the system
    // cannot re-alert on it. Resolving the whole active SET restores the
    // one-active-alert-per-type invariant the controller's own 409 already
    // implies, however many duplicates exist and whatever created them.
    //
    // SCOPE IS LOAD-BEARING because this is now a write over a SET. It is
    // confined to the resolved alert's own company and type, and takes the
    // company from the row that already passed the #1011 ownership check
    // above rather than from the caller's parameter — so a PLATFORM_SCOPE
    // caller sweeps that alert's company, not every company. Tests pin all
    // three: other tenants, other types, and already-resolved rows (whose
    // original resolver and notes must survive, or the audit trail is
    // corrupted).
    const siblingScope = {
      companyId: existing.companyId,
      type: existing.type,
      status: 'active'
    };

    if (siblingScope.companyId && siblingScope.type) {
      try {
        const siblings = await databaseAdapter.find('RiskAlert', siblingScope, {});
        for (const sibling of siblings || []) {
          const siblingId = rowKey(sibling, ['alertId']);
          if (!siblingId || siblingId === alertId) continue;
          // eslint-disable-next-line no-await-in-loop
          await databaseAdapter.findByIdAndUpdate('RiskAlert', siblingId, resolvedFields);
        }
      } catch (sweepErr) {
        // The addressed alert is already resolved and that write has landed.
        // Failing the request now would tell the caller their resolve did not
        // happen when it did, and a retry would be a no-op on the row they
        // named — so this converges on the next resolve instead of turning a
        // partial success into a reported failure.
        console.error('[RiskAssessment] #1705 duplicate-alert convergence failed:', sweepErr.message);
      }
    }

    return updatedAlert;
  }

  /**
   * Get comprehensive risk summary
   * @param {string} companyId - Company identifier
   * @returns {Object} Risk summary
   */
  async getRiskSummary(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    // Get risk score
    const riskScore = await this.calculateRiskScore(companyId);

    // Get anomalies
    const anomalies = await this.detectAnomalies(companyId);

    // Get active alerts
    const alertsResult = await this.getAlerts(companyId, { status: 'active' });

    return {
      companyId,
      riskScore: riskScore.overallScore,
      riskLevel: riskScore.riskLevel,
      components: riskScore.components,
      anomalyCount: anomalies.anomalies.length,
      activeAlerts: alertsResult.alerts,
      activeAlertCount: alertsResult.count,
      summary: this._generateRiskSummaryText(riskScore, anomalies, alertsResult),
      generatedAt: new Date()
    };
  }

  // Private helper methods

  /**
   * Calculate liquidity risk score
   * @param {Object} data - Financial data
   * @returns {Object} Liquidity risk assessment
   */
  _calculateLiquidityRisk(data) {
    const { currentAssets = 0, currentLiabilities = 1, inventory = 0 } = data;

    const currentRatio = currentAssets / currentLiabilities;
    const quickRatio = (currentAssets - inventory) / currentLiabilities;

    let score = 0;
    const thresholds = this.riskThresholds.liquidity;

    // Current ratio scoring (higher is better, so invert)
    if (currentRatio < thresholds.currentRatio.high) {
      score += 40;
    } else if (currentRatio < thresholds.currentRatio.medium) {
      score += 25;
    } else if (currentRatio < thresholds.currentRatio.low) {
      score += 10;
    }

    // Quick ratio scoring
    if (quickRatio < thresholds.quickRatio.high) {
      score += 40;
    } else if (quickRatio < thresholds.quickRatio.medium) {
      score += 25;
    } else if (quickRatio < thresholds.quickRatio.low) {
      score += 10;
    }

    return {
      score: Math.min(score, 100),
      currentRatio,
      quickRatio,
      assessment: score > 50 ? 'high' : score > 25 ? 'medium' : 'low'
    };
  }

  /**
   * Calculate leverage risk score
   * @param {Object} data - Financial data
   * @returns {Object} Leverage risk assessment
   */
  _calculateLeverageRisk(data) {
    const { totalDebt = 0, totalEquity = 1, interestExpense = 0, operatingIncome = 0 } = data;

    const debtToEquity = totalDebt / totalEquity;
    const interestCoverage = interestExpense > 0 ? operatingIncome / interestExpense : 999;

    let score = 0;
    const thresholds = this.riskThresholds.leverage;

    // Debt to equity scoring (lower is better)
    if (debtToEquity > thresholds.debtToEquity.high) {
      score += 40;
    } else if (debtToEquity > thresholds.debtToEquity.medium) {
      score += 25;
    } else if (debtToEquity > thresholds.debtToEquity.low) {
      score += 10;
    }

    // Interest coverage scoring (higher is better, so invert)
    if (interestCoverage < thresholds.interestCoverage.high) {
      score += 40;
    } else if (interestCoverage < thresholds.interestCoverage.medium) {
      score += 25;
    } else if (interestCoverage < thresholds.interestCoverage.low) {
      score += 10;
    }

    return {
      score: Math.min(score, 100),
      debtToEquity,
      interestCoverage,
      assessment: score > 50 ? 'high' : score > 25 ? 'medium' : 'low'
    };
  }

  /**
   * Calculate profitability risk score
   * @param {Object} data - Financial data
   * @returns {Object} Profitability risk assessment
   */
  _calculateProfitabilityRisk(data) {
    const { netIncome = 0, totalRevenue = 1 } = data;

    const netMargin = (netIncome / totalRevenue) * 100;

    let score = 0;
    const thresholds = this.riskThresholds.profitability;

    // Net margin scoring (higher is better, so invert for risk)
    if (netMargin < thresholds.netMargin.high) {
      score = 80;
    } else if (netMargin < thresholds.netMargin.medium) {
      score = 50;
    } else if (netMargin < thresholds.netMargin.low) {
      score = 25;
    } else {
      score = 10;
    }

    // Additional penalty for negative margin
    if (netMargin < 0) {
      score = 100;
    }

    return {
      score: Math.min(score, 100),
      netMargin,
      assessment: score > 50 ? 'high' : score > 25 ? 'medium' : 'low'
    };
  }

  /**
   * Calculate cash flow risk score
   * @param {Object} data - Financial data
   * @returns {Object} Cash flow risk assessment
   */
  _calculateCashFlowRisk(data) {
    const { operatingCashFlow = 0, totalDebt = 0, netIncome = 1 } = data;

    const cashFlowToDebt = totalDebt > 0 ? operatingCashFlow / totalDebt : 999;
    const cashFlowQuality = netIncome !== 0 ? operatingCashFlow / netIncome : 1;

    let score = 0;

    // Negative operating cash flow is high risk
    if (operatingCashFlow < 0) {
      score += 50;
    } else if (cashFlowToDebt < 0.2) {
      score += 35;
    } else if (cashFlowToDebt < 0.4) {
      score += 20;
    }

    // Cash flow quality (operating cash flow vs net income)
    if (cashFlowQuality < 0.5) {
      score += 30;
    } else if (cashFlowQuality < 0.8) {
      score += 15;
    }

    return {
      score: Math.min(score, 100),
      cashFlowToDebt,
      cashFlowQuality,
      operatingCashFlow,
      assessment: score > 50 ? 'high' : score > 25 ? 'medium' : 'low'
    };
  }

  /**
   * Calculate volatility risk score from historical data
   * @param {Array} historicalData - Historical financial reports
   * @returns {Object} Volatility risk assessment
   */
  _calculateVolatilityRisk(historicalData) {
    if (!historicalData || historicalData.length < 3) {
      return {
        score: 0,
        volatility: null,
        assessment: 'insufficient_data'
      };
    }

    // Calculate revenue volatility
    //
    // Issue #1841: `d.totalRevenue || 0` does NOT protect against a string —
    // '1000000' is truthy, so it kept the string and the coefficient of
    // variation below concatenated. The result was pinned at ~1 for ANY input,
    // which is above every scoring band, so EVERY company was reported at
    // score 70 / 'high' volatility — including one with perfectly flat
    // revenue (correct volatility 0.0000).
    //
    // The ~1 is structural rather than a coincidence of any fixture: the
    // concatenated sum is dominated by its own digit count, so `mean` dwarfs
    // every element, each `val - mean` is approximately `-mean`, the variance
    // is approximately `mean^2`, and `stdDev / |mean|` is therefore ~1
    // whatever the inputs. Measured at 1, 1, 1, 0.99999999999699 and
    // 0.99996047 across five input shapes.
    //
    // Failing OPEN here is the mirror of the anomaly detector's failing
    // closed: the score that exists to distinguish stable from volatile
    // companies could not distinguish them, and read 'high' for all of them.
    //
    // Fallback 0 preserves the existing `|| 0` intent — an absent revenue
    // contributes nothing to a mean. Decided per-site, not by habit: in #1809
    // a 0 fallback on a strike price would have written a $0 cost basis into a
    // federal tax ledger.
    const revenues = historicalData.map(d => numericField(d.totalRevenue));
    const volatility = this._calculateCoeffientOfVariation(revenues);

    let score = 0;
    if (volatility > 0.3) {
      score = 70;
    } else if (volatility > 0.2) {
      score = 45;
    } else if (volatility > 0.1) {
      score = 20;
    }

    return {
      score: Math.min(score, 100),
      volatility,
      assessment: score > 50 ? 'high' : score > 25 ? 'medium' : 'low'
    };
  }

  /**
   * Calculate coefficient of variation
   * @param {Array} values - Numeric values
   * @returns {number} Coefficient of variation
   */
  _calculateCoeffientOfVariation(values) {
    if (values.length < 2) return 0;

    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    if (mean === 0) return 0;

    const variance = values.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / values.length;
    const stdDev = Math.sqrt(variance);

    return stdDev / Math.abs(mean);
  }

  /**
   * Detect anomalies in transaction amounts using z-score method
   * @param {Array} transactions - Transaction data
   * @returns {Array} Detected anomalies
   */
  _detectAmountAnomalies(transactions) {
    // Issue #1841: coerce at the MAP, not inside the reduces.
    //
    // `+` on ZeroDB's string amounts concatenated, so the "mean" came out
    // astronomical (five wire transfers of ~1000 plus one of 500000 gave a
    // mean of 2e19) and the standard deviation came out the same magnitude.
    // Every z-score then collapsed to ~1.0 REGARDLESS of the input, against a
    // threshold of 2.0 — so this detector could never flag anything, and the
    // 500x outlier scored LOWEST of the six. Measured across five input
    // shapes: zero anomalies flagged in every one, including a case where
    // correct arithmetic flags a real 900M outlier among 10s.
    //
    // Failing silently CLOSED is the dangerous direction here: an empty
    // anomaly list is indistinguishable from "we checked and all is well".
    //
    // Coercing at the map rather than in each reduce because `transaction`'s
    // amount is also ECHOED into the response below (`amount`, and `deviation`
    // derived from it). Coercing only the sums would leave the maths right and
    // the response body carrying strings — the #1703 shape, a correct value
    // internally and a wrong one in the response literal.
    const amounts = transactions.map(t => numericField(t.amount));
    const mean = amounts.reduce((a, b) => a + b, 0) / amounts.length;
    const variance = amounts.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / amounts.length;
    const stdDev = Math.sqrt(variance);

    const anomalies = [];
    const threshold = this.anomalySettings.standardDeviationThreshold;

    transactions.forEach((transaction, i) => {
      // Issue #1841: the already-coerced value from `amounts`, so the z-score,
      // the reported `amount` and the `deviation` all agree and are all
      // numbers. Indexing the parallel array rather than re-coercing keeps one
      // coercion per transaction and makes it impossible for the reported
      // amount to disagree with the one the statistics were computed from.
      const amount = amounts[i];
      const zScore = stdDev > 0 ? Math.abs((amount - mean) / stdDev) : 0;

      if (zScore > threshold) {
        anomalies.push({
          transactionId: transaction.transactionId,
          amount,
          date: transaction.date,
          type: transaction.type,
          zScore,
          deviation: amount - mean,
          severity: this._getAnomalySeverity(zScore)
        });
      }
    });

    return anomalies;
  }

  /**
   * Detect volume anomalies (unusual number of transactions per day)
   * @param {Array} transactions - Transaction data
   * @returns {Array} Volume anomalies
   */
  _detectVolumeAnomalies(transactions) {
    // Group transactions by day
    const dailyCounts = {};
    transactions.forEach(t => {
      const dayKey = t.date.toISOString().split('T')[0];
      dailyCounts[dayKey] = (dailyCounts[dayKey] || 0) + 1;
    });

    const counts = Object.values(dailyCounts);
    if (counts.length < 3) return [];

    const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
    const variance = counts.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / counts.length;
    const stdDev = Math.sqrt(variance);

    const anomalies = [];
    const threshold = this.anomalySettings.standardDeviationThreshold;

    Object.entries(dailyCounts).forEach(([date, count]) => {
      const zScore = stdDev > 0 ? Math.abs((count - mean) / stdDev) : 0;

      if (zScore > threshold) {
        anomalies.push({
          date,
          transactionCount: count,
          expectedCount: Math.round(mean),
          zScore,
          severity: this._getAnomalySeverity(zScore)
        });
      }
    });

    return anomalies;
  }

  /**
   * Detect timing anomalies (transactions at unusual times)
   * @param {Array} transactions - Transaction data
   * @returns {Array} Timing anomalies
   */
  _detectTimingAnomalies(transactions) {
    const anomalies = [];

    // Business hours: 8 AM - 6 PM
    const businessHoursStart = 8;
    const businessHoursEnd = 18;

    transactions.forEach(transaction => {
      const hour = new Date(transaction.date).getHours();

      if (hour < businessHoursStart || hour > businessHoursEnd) {
        anomalies.push({
          transactionId: transaction.transactionId,
          // Issue #1841: this function does no arithmetic on the amount, so it
          // was never WRONG — but it echoed the raw stored value, which for a
          // real row is a string. Two sibling detectors in the same response
          // reporting `amount` as a number and this one as a string is the
          // kind of inconsistency a client coerces differently (or not at
          // all), so it is normalised here for the same reason, not because a
          // defect was measured in it.
          amount: numericField(transaction.amount),
          date: transaction.date,
          hour,
          reason: 'Transaction outside business hours',
          severity: hour >= 0 && hour < 6 ? 'high' : 'medium'
        });
      }
    });

    return anomalies;
  }

  /**
   * Get anomaly severity based on z-score
   * @param {number} zScore - Z-score value
   * @returns {string} Severity level
   */
  _getAnomalySeverity(zScore) {
    if (zScore > 4) return 'critical';
    if (zScore > 3.5) return 'high';
    if (zScore > 3) return 'medium';
    return 'low';
  }

  /**
   * Calculate alert severity based on threshold deviation
   * @param {Object} alertData - Alert data
   * @returns {string} Severity level
   */
  _calculateAlertSeverity(alertData) {
    if (!alertData.threshold || !alertData.currentValue) return 'medium';

    const deviation = Math.abs((alertData.currentValue - alertData.threshold) / alertData.threshold);

    if (deviation > 1.0) return 'critical';
    if (deviation > 0.5) return 'high';
    if (deviation > 0.25) return 'medium';
    return 'low';
  }

  /**
   * Parse period string to date range
   * @param {string} period - Period string (e.g., 'Q4-2023')
   * @returns {Object} Start and end dates
   */
  _parsePeriod(period) {
    const match = period.match(/Q(\d)-(\d{4})/);
    if (!match) return null;

    const quarter = parseInt(match[1]);
    const year = parseInt(match[2]);

    const startMonth = (quarter - 1) * 3;
    const endMonth = startMonth + 2;

    return {
      start: new Date(year, startMonth, 1),
      end: new Date(year, endMonth + 1, 0, 23, 59, 59)
    };
  }

  /**
   * Generate unique alert ID
   * @returns {string} Alert ID
   */
  _generateAlertId() {
    return `ALERT-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  }

  /**
   * Generate risk summary text
   * @param {Object} riskScore - Risk score data
   * @param {Object} anomalies - Anomaly data
   * @param {Object} alerts - Alert data
   * @returns {string} Summary text
   */
  _generateRiskSummaryText(riskScore, anomalies, alerts) {
    const parts = [];

    parts.push(`Overall risk level: ${riskScore.riskLevel} (score: ${riskScore.overallScore}/100)`);

    if (anomalies.anomalies.length > 0) {
      parts.push(`${anomalies.anomalies.length} transaction anomalies detected`);
    }

    if (alerts.count > 0) {
      parts.push(`${alerts.count} active risk alerts`);
    }

    // Highlight highest risk component
    const components = riskScore.components;
    const maxRisk = Object.entries(components)
      .filter(([key, val]) => val.score !== undefined)
      .sort((a, b) => b[1].score - a[1].score)[0];

    if (maxRisk && maxRisk[1].score > 50) {
      parts.push(`Primary concern: ${maxRisk[0].replace('Risk', '')} (score: ${maxRisk[1].score})`);
    }

    return parts.join('. ');
  }
}

// Export singleton instance
const instance = new RiskAssessmentService();

// Issue #1060: re-exported for convenience, but CONTROLLERS SHOULD IMPORT IT
// FROM middleware/companyScope INSTEAD. A service re-export is invisible to any
// test that mocks the service module, which yields `undefined` — and
// `undefined` is precisely what the guard refuses, so the mock turns a working
// platform path into a thrown error. companyScope is the single source.
instance.PLATFORM_SCOPE = PLATFORM_SCOPE;

module.exports = instance;
