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
// Issue #1736: the shared "ensure at most one row matching these fields" helper.
// createAlert is check-then-act and ZeroDB has no unique constraint to make it
// otherwise, so a concurrent create can add a duplicate ACTIVE alert. This
// write/verify/withdraw mitigation converges the data; it is NOT a constraint.
const { ensureAtMostOne } = require('../utils/ensureAtMostOne');
// Issue #1841: ZeroDB returns numeric fields as STRINGS for real rows (#1220,
// measured on live data) and the base model enforces neither declared types
// nor `required` (#1189). Every statistic below is computed over stored fields,
// and `+` on strings CONCATENATES — which made two live risk controls inert in
// opposite directions. Shared coercion (#1779/#1784) rather than a local copy.
const { numericField } = require('../utils/numericField');

/**
 * Issue #1999: read a financial input, or report that it is unavailable.
 *
 * Returns `null` when the field is absent, and a finite number otherwise. A
 * genuine `0` returns 0 — a debt-free company is a real reading and the
 * healthiest possible leverage answer, so it must never be confused with "no
 * data".
 *
 * The destructuring defaults this replaces (`const { totalDebt = 0 } = data`)
 * are the same confident zero as `data.totalDebt || 0`, just written in a form
 * #1906's member-expression detector could not see until #1992 widened it.
 * Here they were worse than cosmetic: the default WAS the value on every real
 * row, because `models/financialReport.js` declares none of these names.
 *
 * Not a bare `numericField(x, 0)`, for the #1809/#1779 reason: its fallback is
 * 0 and `Number(null)`/`Number('')`/`Number('   ')` are all a finite 0, so
 * absence would become a measured zero — which on leverage reads as "no debt"
 * and is precisely the false all-clear being fixed.
 *
 * @param {*} value - a stored field that is supposed to hold a number
 * @returns {number|null} a finite number, or null when unavailable
 */
const availableNumber = (value) => {
  const absent = value === undefined
    || value === null
    || (typeof value === 'string' && value.trim() === '');
  if (absent) return null;
  // ZeroDB returns numerics as STRINGS for real rows (#1220) and the declared
  // `type: 'number'` is never enforced (#1189), so the string form is normal.
  // An array/object/boolean is refused by shape: `Number([])` and
  // `Number(false)` are both a finite 0.
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  return numericField(value, null);
};

/**
 * Issue #1999: resolve a named set of inputs, reporting which are missing.
 *
 * @param {Object} data - the financial row
 * @param {string[]} names - the field names this metric needs
 * @returns {{values: Object, missing: string[]}}
 */
const resolveInputs = (data, names) => {
  const values = {};
  const missing = [];
  for (const name of names) {
    const value = availableNumber(data ? data[name] : undefined);
    values[name] = value;
    if (value === null) missing.push(name);
  }
  return { values, missing };
};

/**
 * Issue #1999: the shape every unavailable component returns.
 *
 * `score: null` is what keeps an unmeasured component out of the weighted
 * headline — see `calculateRiskScore`. `assessment: 'unavailable'` is the
 * string a caller branches on, and the reason/field list is what makes it
 * actionable rather than merely absent.
 *
 * Mirrors #1975's `runwayMonths: null` + `runwayUnavailableReason` exactly, so
 * the two financial-reporting surfaces answer "I cannot measure this" the same
 * way.
 */
const unavailableComponent = (missing, figures, reason) => ({
  score: null,
  assessment: 'unavailable',
  ...figures,
  unavailableFields: missing,
  unavailableReason: reason
});

// Where these figures would have to come from. `models/BalanceSheet.js` and
// `models/CashFlowStatement.js` declare them, but both are ORPHANED — not in
// databaseAdapter's registry, required by no controller/service/route, and
// written by nothing (outside `models/` they appear only in tests). So this is
// not "the wrong model is being read": no row anywhere holds these numbers,
// which is why the fix reports unavailable rather than deriving, the decision
// #1999 asked for.
const NO_BALANCE_SHEET = 'no balance sheet is recorded for this company; FinancialReport is an '
  + 'income statement and declares no asset, liability or debt field';
const NO_CASH_FLOW = 'no cash flow statement is recorded for this company; FinancialReport '
  + 'declares no operating cash flow field';
const NO_REVENUE = 'the financial report records no revenue figure to compute a margin against';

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

    /**
     * Issue #1999: average over the weights that were actually MEASURED.
     *
     * The old expression multiplied every component's score by its weight
     * unconditionally. Because liquidity, leverage and cash flow were
     * structurally constant (80, 0 and 30), they contributed a fixed
     * 80*0.25 + 0*0.25 + 30*0.20 = 26 points to every company's headline —
     * 51% of a measured distressed company's score and 79% of a healthy one's.
     * Both therefore landed on 'medium': a company with a -100% net margin and
     * one with +80% were reported at the same risk level.
     *
     * Re-normalising over the measured weight is what makes the remaining
     * components say what they mean. Dropping an unavailable component without
     * re-normalising would be just as wrong in the other direction — a
     * profitability score of 100 would become an overall 20 and read 'low'.
     */
    const contributions = [
      ['liquidity', liquidityRisk, weights.liquidity],
      ['leverage', leverageRisk, weights.leverage],
      ['profitability', profitabilityRisk, weights.profitability],
      ['cashFlow', cashFlowRisk, weights.cashFlow],
      ['volatility', volatilityRisk, weights.volatility]
    ];

    const measured = contributions.filter(([, c]) => typeof c.score === 'number');
    const unavailableComponents = contributions
      .filter(([, c]) => typeof c.score !== 'number')
      .map(([name]) => name);
    const measuredWeight = measured.reduce((sum, [, , w]) => sum + w, 0);

    // Nothing measurable at all: say so rather than publishing a confident
    // number assembled entirely from defaults.
    const overallScore = measuredWeight > 0
      ? Math.round(
        measured.reduce((sum, [, c, w]) => sum + c.score * w, 0) / measuredWeight
      )
      : null;

    // Determine risk level
    let riskLevel;
    if (overallScore === null) {
      riskLevel = 'unavailable';
    } else if (overallScore < 30) {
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
      // Issue #1999: a score cannot be interpreted without knowing how much of
      // the intended weight it actually covers. `measuredWeight: 0.3` means
      // 70% of the model could not be evaluated for this company.
      unavailableComponents,
      measuredWeight,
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

    const alertId = this._generateAlertId();
    const newAlert = {
      alertId,
      companyId,
      type: alertData.type,
      severity,
      threshold: alertData.threshold,
      currentValue: alertData.currentValue,
      message: alertData.message,
      status: 'active',
      createdAt: new Date()
    };

    /**
     * Issue #1736: createAlert is check-then-act (the findOne above), and
     * ZeroDB has no unique constraint or conditional insert to make it
     * otherwise — so two concurrent calls both read "no active alert" and both
     * create one, defeating the one-active-alert-per-company+type invariant the
     * findOne is there to hold. #1705 made the RESOLVE path converge; this
     * mitigates the CREATE side so a race does not add the duplicate in the
     * first place.
     *
     * The shared `ensureAtMostOne` helper writes, re-reads the ACTIVE alerts of
     * this exact company+type, and if a duplicate raced in, the deterministic
     * winner (lowest row id) is kept and the losers are withdrawn — a losing
     * caller also withdraws its own row. A duplicate active alert is pure noise
     * an operator does not want kept and the adapter exposes a delete, so
     * delete-the-loser is the right reconciliation here.
     *
     * THIS IS A MITIGATION, NOT A CONSTRAINT, and must not be read as one: it is
     * not atomic, because the store offers nothing atomic to build on. A losing
     * caller can briefly observe both rows before the winner's verify withdraws
     * one (~3% in #1717's measurements). Full closure needs a DB-level unique
     * index or compare-and-swap, which ZeroDB lacks; if that ever lands,
     * `ensureAtMostOne` is the single place to swap for it. The find below MUST
     * stay scoped to company+type+active, or convergence would reach across
     * tenants — the scope is load-bearing and is pinned by test.
     */
    const siblingQuery = { companyId, type: alertData.type, status: 'active' };
    const result = await ensureAtMostOne({
      row: newAlert,
      // Rank and address rows by the id the adapter actually uses: real ZeroDB
      // rows carry row_id, not alertId (#1661), and findByIdAndDelete resolves
      // by that. rowKey falls back to alertId so a row returned with only the
      // business id still works. The same resolver ranks the winner and
      // addresses the delete, so there is one consistent id space.
      keyOf: (r) => rowKey(r, ['alertId']),
      find: () => databaseAdapter.find('RiskAlert', siblingQuery, {}),
      insert: () => databaseAdapter.create('RiskAlert', newAlert),
      remove: (id) => databaseAdapter.findByIdAndDelete('RiskAlert', id),
    });

    // A caller that lost the verify gets the same shape the pre-existing
    // sequential duplicate branch above returns, pointing at the surviving row.
    if (!result.created) {
      return {
        duplicate: true,
        existingAlertId: result.winnerId,
        message: 'Active alert of this type already exists'
      };
    }

    return result.row;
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
    /**
     * Issue #1999: was
     *   const { currentAssets = 0, currentLiabilities = 1, inventory = 0 } = data;
     *
     * `models/financialReport.js` declares none of those three, so every real
     * row took all three defaults: `currentRatio = 0 / 1 = 0` and
     * `quickRatio = 0`. Both are below every `high` threshold, so the ladder
     * added 40 + 40 and this reported **score 80, 'high' — a false ALARM on
     * every company in the system**, solvent or not. #1999 reported leverage
     * as the total blind spot and did not catch that liquidity is flat too, at
     * the opposite end.
     *
     * `inventory` is deliberately NOT required: the quick ratio is defined as
     * current assets minus inventory, and a company with no inventory is the
     * normal case for the software companies this product serves. Absent
     * inventory means the quick ratio equals the current ratio, which is a
     * correct reading rather than a missing one.
     */
    const { values, missing } = resolveInputs(data, ['currentAssets', 'currentLiabilities']);
    if (missing.length > 0) {
      return unavailableComponent(
        missing,
        { currentRatio: null, quickRatio: null },
        NO_BALANCE_SHEET
      );
    }

    const { currentAssets, currentLiabilities } = values;
    const inventory = availableNumber(data.inventory) ?? 0;

    // A zero-liability company has no liquidity risk by definition; dividing
    // by it would report Infinity as a ratio.
    if (currentLiabilities === 0) {
      return {
        score: 0,
        currentRatio: null,
        quickRatio: null,
        assessment: 'low',
        note: 'no current liabilities recorded, so there is no short-term obligation to cover'
      };
    }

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
    /**
     * Issue #1999, the instance the issue measured: was
     *   const { totalDebt = 0, totalEquity = 1, interestExpense = 0,
     *           operatingIncome = 0 } = data;
     *
     * None of the four is declared on `models/financialReport.js`, so
     * `debtToEquity` was always `0 / 1 = 0` — below every threshold, adding
     * nothing — and `interestExpense > 0` could never pass, so
     * `interestCoverage` was always the `999` sentinel, which is above every
     * threshold and also adds nothing. **Score 0, 'low', for every company
     * regardless of actual indebtedness: a false ALL-CLEAR.** $9M of
     * liabilities against $1M of assets assessed identically to a debt-free
     * company.
     *
     * The 999 sentinel also leaked into the response as a reported financial
     * figure; an unmeasurable coverage ratio is now `null`.
     */
    const { values, missing } = resolveInputs(data, ['totalDebt', 'totalEquity']);
    if (missing.length > 0) {
      return unavailableComponent(
        missing,
        { debtToEquity: null, interestCoverage: null },
        NO_BALANCE_SHEET
      );
    }

    const { totalDebt, totalEquity } = values;
    const interestExpense = availableNumber(data.interestExpense);
    const operatingIncome = availableNumber(data.operatingIncome);

    // Negative or zero equity is a real and severe condition (liabilities
    // exceed assets), not a missing figure — but the ratio is undefined, so it
    // is reported as the maximum risk rather than as a number.
    if (totalEquity <= 0) {
      return {
        score: 100,
        debtToEquity: null,
        interestCoverage: null,
        assessment: 'high',
        note: 'equity is zero or negative, so debt-to-equity is undefined; '
          + 'liabilities equal or exceed assets'
      };
    }

    const debtToEquity = totalDebt / totalEquity;
    // Only a measured interest expense can produce a coverage ratio. Absent,
    // it stays null rather than becoming the old 999 sentinel, and the
    // coverage ladder below is skipped instead of silently scoring 0.
    const interestCoverage = (interestExpense !== null && interestExpense > 0 && operatingIncome !== null)
      ? operatingIncome / interestExpense
      : null;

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

    // Interest coverage scoring (higher is better, so invert).
    //
    // Issue #1999: gated on AVAILABILITY before value. `null < 1.5` is `true`
    // in JavaScript, so an ungated ladder would score an unmeasurable coverage
    // ratio as the WORST possible — turning the old false all-clear into a
    // false alarm, which is the same class of bug pointing the other way.
    if (interestCoverage !== null) {
      if (interestCoverage < thresholds.interestCoverage.high) {
        score += 40;
      } else if (interestCoverage < thresholds.interestCoverage.medium) {
        score += 25;
      } else if (interestCoverage < thresholds.interestCoverage.low) {
        score += 10;
      }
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
    /**
     * Issue #1999: this is the one component that always WORKED, because
     * `netIncome` and `totalRevenue` are both declared on
     * `models/financialReport.js`. Left functionally unchanged on that path.
     *
     * The one defect here was the `totalRevenue = 1` default: a report with no
     * revenue figure got `netMargin = netIncome * 100`, so the fixture
     * `netIncome: -500000` produced a margin of **-50,000,000%** and a
     * confident 'high'. That is a fabricated measurement rather than a missing
     * one, so it now reports unavailable.
     */
    const { values, missing } = resolveInputs(data, ['netIncome', 'totalRevenue']);
    if (missing.length > 0) {
      return unavailableComponent(missing, { netMargin: null }, NO_REVENUE);
    }

    const { netIncome, totalRevenue } = values;

    // Zero revenue is a real reading (a pre-revenue company), but a margin
    // against it is undefined rather than infinite.
    if (totalRevenue === 0) {
      return {
        score: netIncome < 0 ? 100 : 50,
        netMargin: null,
        assessment: netIncome < 0 ? 'high' : 'medium',
        note: 'no revenue recorded, so net margin is undefined; scored on whether the company is loss-making'
      };
    }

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
    /**
     * Issue #1999: was
     *   const { operatingCashFlow = 0, totalDebt = 0, netIncome = 1 } = data;
     *
     * `operatingCashFlow` and `totalDebt` are both undeclared, so every real
     * row had `operatingCashFlow = 0`: not negative, so the first ladder added
     * nothing; `totalDebt > 0` false, so `cashFlowToDebt` was the `999`
     * sentinel. `cashFlowQuality` was `0 / netIncome = 0`, which DID fire the
     * `< 0.5` rung for 30 points — the partial rather than total blind spot
     * #1999 correctly distinguished from leverage. Constant **30, 'medium'**
     * for every company.
     *
     * `operatingCashFlow` is the metric's subject, so without it there is no
     * assessment. `totalDebt` is needed only for the `cashFlowToDebt` ratio,
     * so its absence degrades that one figure to `null` instead of sinking the
     * whole component — the asymmetry #1999 warned against conflating.
     */
    const operatingCashFlow = availableNumber(data ? data.operatingCashFlow : undefined);
    if (operatingCashFlow === null) {
      return unavailableComponent(
        ['operatingCashFlow'],
        { cashFlowToDebt: null, cashFlowQuality: null, operatingCashFlow: null },
        NO_CASH_FLOW
      );
    }

    const totalDebt = availableNumber(data.totalDebt);
    const netIncome = availableNumber(data.netIncome);

    // Each ratio is reported only when BOTH its operands are measured. The
    // old 999/1 sentinels were unmeasured values presented as figures.
    const cashFlowToDebt = (totalDebt !== null && totalDebt > 0)
      ? operatingCashFlow / totalDebt
      : null;
    const cashFlowQuality = (netIncome !== null && netIncome !== 0)
      ? operatingCashFlow / netIncome
      : null;

    let score = 0;

    // Negative operating cash flow is high risk, and needs no debt figure to
    // say so — this rung stays fully available.
    if (operatingCashFlow < 0) {
      score += 50;
    } else if (cashFlowToDebt !== null) {
      // Issue #1999: gated on availability. `null < 0.2` is `true`, so an
      // ungated ladder would score an unmeasurable ratio as near-worst.
      if (cashFlowToDebt < 0.2) {
        score += 35;
      } else if (cashFlowToDebt < 0.4) {
        score += 20;
      }
    }

    // Cash flow quality (operating cash flow vs net income)
    if (cashFlowQuality !== null) {
      if (cashFlowQuality < 0.5) {
        score += 30;
      } else if (cashFlowQuality < 0.8) {
        score += 15;
      }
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
      /**
       * Issue #1999: was `score: 0` beside `assessment: 'insufficient_data'`.
       *
       * The string said "I don't know" while the number said "lowest possible
       * risk", and only the number reached the weighted headline — the same
       * confident zero as the destructuring defaults above, just spelled with
       * an honest label next to it. A new company with two reports had 10% of
       * its risk score asserting stability it had never demonstrated.
       *
       * Measured consequence: it was this 0 that pulled a company with a
       * -100% net margin from 'high' down to 'medium' once the three
       * structurally-constant components were removed from the average.
       *
       * `score: null` keeps it out of the average entirely, which is what
       * `insufficient_data` meant all along. The label is preserved rather
       * than folded into 'unavailable' because it is more specific: the inputs
       * exist, there are just not yet enough periods of them.
       */
      return {
        score: null,
        volatility: null,
        assessment: 'insufficient_data',
        unavailableReason: 'at least 3 historical financial reports are needed to measure volatility; '
          + `found ${historicalData ? historicalData.length : 0}`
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
