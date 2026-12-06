/**
 * Advanced Analytics Service
 *
 * [Feature] Issue #31: Implement advanced analytics with ZeroDB
 * Provides comprehensive analytics features including:
 * - Cap table analytics
 * - Investment trends analysis
 * - Stakeholder insights
 * - Document analytics
 * - Vector-based predictions
 * - Time-series analysis
 * - Cohort analysis
 */

const zerodbService = require('./zerodbService');
const vectorService = require('./vectorService');
const databaseAdapter = require('./databaseAdapter');
const FinancialReport = require('../models/financialReport');
const ShareClass = require('../models/ShareClass');
const Stakeholder = require('../models/Stakeholder');
const Company = require('../models/Company');
const {
  sharesHeld,
  totalShares,
  ownershipPercentage,
} = require('../utils/stakeholderShares');
/**
 * Issue #2035: share-class numerics are coerced before they are summed.
 *
 * `models/ShareClass.js` declares `authorizedShares`, `dilutedShares` and
 * `ownershipPercentage` as `type: 'number'`, and ZeroDB returns
 * declared-numeric fields as STRINGS — measured on this exact `share_classes`
 * table in #1220 (`issuedShares "500000"` / `authorizedShares "2000000"`).
 *
 * This import is NEW, and its absence is why the four sites below survived
 * #1942's pass over this same file: that fix routed its share-field reads
 * through `utils/stakeholderShares` rather than adding a numeric coercion, so
 * there was no coercer in scope here to reach for.
 */
const { numericField } = require('../utils/numericField');

class AdvancedAnalyticsService {
  constructor() {
    this.cache = new Map();
    this.cacheTimeout = 5 * 60 * 1000; // 5 minutes
  }

  /**
   * Get cap table summary for a company
   * @param {string} companyId - Company identifier
   * @param {Object} options - Query options
   * @returns {Object} Cap table summary
   */
  async getCapTableSummary(companyId, options = {}) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    // Check cache
    const cacheKey = `capTable:${companyId}`;
    if (options.useCache && this.cache.has(cacheKey)) {
      const cached = this.cache.get(cacheKey);
      if (Date.now() - cached.timestamp < this.cacheTimeout) {
        return { ...cached.data, fromCache: true };
      }
    }

    const [shareClasses, allStakeholders] = await Promise.all([
      ShareClass.find({ companyId }),
      Stakeholder.find({ companyId })
    ]);

    // Exclude investor-role stakeholders from the ownership chart — they are
    // platform-wide investor directory entries, not company equity holders.
    // Also require an actual equity position: shares held, or at least one
    // equity grant.
    //
    // Issue #1942: there was a third disjunct here,
    // `(sh.equityHoldings || 0) > 0`, annotated "legacy field". It was
    // permanently FALSE — no schema declares that name and no write path sets
    // it — so it contributed nothing, and was benign only because the other two
    // disjuncts carried the test. Removed rather than left in place, so a
    // reader cannot mistake a dead term for working coverage.
    //
    // `sharesHeld` also brings the legacy aliases (`sharesHeld`,
    // `currentSharesHeld`, `shares`) that exportController already read, so an
    // older row carrying one of those is no longer filtered out of its own
    // company's ownership chart.
    const stakeholders = allStakeholders.filter(sh => {
      const role = (sh.role || '').toLowerCase();
      if (role === 'investor') return false;
      const hasGrantedShares = sharesHeld(sh) > 0;
      const hasEquityGrants = Array.isArray(sh.equityGrantIds) && sh.equityGrantIds.length > 0;
      return hasGrantedShares || hasEquityGrants;
    });

    // Issue #2035: coerced, so these ADD rather than concatenate. A
    // 10,000,000-share company was reported as holding "080000002000000"
    // authorized and "060000004000000" diluted shares on this endpoint, which
    // routes/v1/advancedAnalyticsRoutes.js:22 exposes to nine roles including
    // `investor`, `employee` and `client`.
    const totalAuthorizedShares = shareClasses.reduce(
      (sum, sc) => sum + numericField(sc.authorizedShares), 0
    );
    const totalDilutedShares = shareClasses.reduce(
      (sum, sc) => sum + numericField(sc.dilutedShares), 0
    );

    const ownershipDistribution = {};
    shareClasses.forEach(sc => {
      // Issue #2035: emitted as a NUMBER. The values here were already
      // correct — nothing sums them — but they were passed through as the
      // stored strings ("60"/"40"), which handed the same coercion hazard to
      // every consumer of the response one hop away.
      ownershipDistribution[sc.name] = numericField(sc.ownershipPercentage);
    });

    const result = {
      companyId,
      totalAuthorizedShares,
      totalDilutedShares,
      shareClasses,
      stakeholders,
      ownershipDistribution,
      generatedAt: new Date()
    };

    // Store in cache
    if (options.useCache) {
      this.cache.set(cacheKey, { data: result, timestamp: Date.now() });
    }

    return result;
  }

  /**
   * Analyze dilution scenarios
   * @param {string} companyId - Company identifier
   * @param {Object} newInvestment - Investment details
   * @returns {Object} Dilution analysis
   */
  async getDilutionAnalysis(companyId, newInvestment) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const shareClasses = await ShareClass.find({ companyId });

    const totalPreMoney = newInvestment.preMoneyValuation;
    const postMoneyValuation = totalPreMoney + newInvestment.amount;
    const newInvestorOwnership = (newInvestment.amount / postMoneyValuation) * 100;
    const dilutionPercentage = newInvestorOwnership;

    /**
     * Issue #2035: coerced, and this pair is the one that mattered most.
     *
     * `preDilution.foundersOwnership` was the string "06040" for a cap table
     * summing to 100% — visibly broken. But `postDilution.foundersOwnership`
     * below multiplies it, and `"06040" * (1 - 0.2)` is **4832**: a plain
     * NUMBER, reading as a real percentage, wrong by 60x, with nothing
     * downstream able to tell it came from a concatenation. Likewise
     * `postDilution.totalShares` came out as 75000005000000 against a true
     * 12,500,000.
     *
     * That laundering — an obviously-broken intermediate producing a
     * plausible final figure — is the same shape #2001 found as a -105%
     * founder stake, which is why the regression test pins the DERIVED values
     * and not only these sums.
     */
    const preDilution = {
      foundersOwnership: shareClasses.reduce((sum, sc) => sum + numericField(sc.ownershipPercentage), 0),
      totalShares: shareClasses.reduce((sum, sc) => sum + numericField(sc.dilutedShares), 0),
      valuation: totalPreMoney
    };

    const postDilution = {
      foundersOwnership: preDilution.foundersOwnership * (1 - newInvestorOwnership / 100),
      totalShares: Math.ceil(preDilution.totalShares / (1 - newInvestorOwnership / 100)),
      valuation: postMoneyValuation
    };

    return {
      preDilution,
      postDilution,
      dilutionPercentage,
      newInvestorOwnership,
      investmentDetails: newInvestment
    };
  }

  /**
   * Analyze multiple dilution rounds
   * @param {string} companyId - Company identifier
   * @param {Array} rounds - Array of investment rounds
   * @returns {Object} Multi-round dilution analysis
   */
  async getMultiRoundDilution(companyId, rounds) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const shareClasses = await ShareClass.find({ companyId });
    let currentOwnership = 100;
    const roundResults = [];

    for (const round of rounds) {
      const postMoney = round.preMoneyValuation + round.amount;
      const newInvestorOwnership = (round.amount / postMoney) * 100;
      currentOwnership = currentOwnership * (1 - newInvestorOwnership / 100);

      roundResults.push({
        roundName: round.shareClassName,
        amount: round.amount,
        preMoneyValuation: round.preMoneyValuation,
        postMoneyValuation: postMoney,
        newInvestorOwnership,
        founderOwnershipAfter: currentOwnership
      });
    }

    const totalDilution = 100 - currentOwnership;

    return {
      rounds: roundResults,
      totalDilution,
      finalFounderOwnership: currentOwnership
    };
  }

  /**
   * Get investment trends over time
   * @param {string} companyId - Company identifier
   * @param {Object} timeRange - Start and end dates
   * @returns {Object} Investment trends
   */
  async getInvestmentTrends(companyId, timeRange) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }
    if (!timeRange) {
      throw new Error('Time range is required');
    }

    const reports = await FinancialReport.find(
      { companyId, reportDate: { $gte: timeRange.start, $lte: timeRange.end } },
      { sort: { reportDate: 1 } }
    );

    if (reports.length < 2) {
      return {
        trend: 'insufficient_data',
        revenueGrowthRate: 0,
        quarterOverQuarter: reports,
        movingAverage: {}
      };
    }

    // Calculate growth rate
    const revenues = reports.map(r => numericField(r.totalRevenue));
    const firstRevenue = revenues[0];
    const lastRevenue = revenues[revenues.length - 1];
    const revenueGrowthRate = firstRevenue > 0
      ? ((lastRevenue - firstRevenue) / firstRevenue)
      : 0;

    // Determine trend
    let trend = 'stable';
    if (revenueGrowthRate > 0.1) trend = 'growing';
    else if (revenueGrowthRate < -0.1) trend = 'declining';

    // Calculate moving averages
    const movingAverage = {};
    if (revenues.length >= 3) {
      const lastThree = revenues.slice(-3);
      movingAverage.threeQuarter = lastThree.reduce((a, b) => a + b, 0) / 3;
    }

    return {
      trend,
      revenueGrowthRate,
      quarterOverQuarter: reports,
      movingAverage
    };
  }

  /**
   * Forecast future revenue
   * @param {string} companyId - Company identifier
   * @param {number} periods - Number of periods to forecast
   * @returns {Object} Revenue forecasts
   */
  async forecastRevenue(companyId, periods) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const reports = await FinancialReport.find(
      { companyId },
      { sort: { reportDate: 1 } }
    );

    if (reports.length < 2) {
      throw new Error('Insufficient data for forecasting');
    }

    const revenues = reports.map(r => numericField(r.totalRevenue));

    // Calculate growth rate using linear regression
    const n = revenues.length;
    const sumX = (n * (n + 1)) / 2;
    const sumY = revenues.reduce((a, b) => a + b, 0);
    const sumXY = revenues.reduce((sum, val, idx) => sum + val * (idx + 1), 0);
    const sumX2 = (n * (n + 1) * (2 * n + 1)) / 6;

    const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
    const lastRevenue = revenues[revenues.length - 1];

    const forecasts = [];
    for (let i = 1; i <= periods; i++) {
      const predictedRevenue = lastRevenue + (slope * i);
      forecasts.push({
        period: i,
        predictedRevenue: Math.max(0, predictedRevenue),
        confidence: Math.max(0.5, 0.95 - (i * 0.05))
      });
    }

    return {
      forecasts,
      confidence: forecasts.reduce((sum, f) => sum + f.confidence, 0) / forecasts.length,
      methodology: 'linear_regression'
    };
  }

  /**
   * Get stakeholder insights
   * @param {string} companyId - Company identifier
   * @returns {Object} Stakeholder insights
   */
  async getStakeholderInsights(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const stakeholders = await Stakeholder.find({ companyId });

    // Issue #1942: every figure below used to be read from
    // `stakeholder.equityHoldings` — a field models/Stakeholder.js does not
    // declare among its 41 and that NO write path in the repo sets. Every
    // occurrence was a read; there were zero assignments. So `totalEquity` was
    // always 0, the `> 0` guard never opened, the HHI stayed at its
    // initialiser, 'high'/'moderate' were dead branches, and the key-person
    // risk was `undefined > 80` — permanently unreachable.
    //
    // Now read through utils/stakeholderShares, which resolves the DECLARED
    // `totalGrantedShares` (with the legacy aliases exportController already
    // knew about) and coerces ZeroDB's string numerics (#1220).
    const totalEquity = totalShares(stakeholders);

    // Calculate role distribution
    const roleDistribution = {};
    stakeholders.forEach(sh => {
      const role = sh.role || 'Other';
      roleDistribution[role] = (roleDistribution[role] || 0) + sharesHeld(sh);
    });

    // Get top stakeholders.
    //
    // Issue #1942: this sorted on the undeclared field, so every comparison was
    // `undefined - undefined` -> NaN, a no-op comparator returning NaN/0. The
    // list was therefore STORAGE ORDER presented as a ranking — the subtlest
    // half of this defect, because unlike the zeros there is no zero to notice.
    const topStakeholders = [...stakeholders]
      .sort((a, b) => sharesHeld(b) - sharesHeld(a))
      .slice(0, 3);

    // Calculate concentration index (Herfindahl-Hirschman Index)
    let concentrationIndex = 0;
    if (totalEquity > 0) {
      concentrationIndex = stakeholders.reduce((sum, sh) => {
        const share = sharesHeld(sh) / totalEquity;
        return sum + (share * share);
      }, 0);
    }

    // Determine concentration level
    let concentrationLevel = 'low';
    if (concentrationIndex > 0.5) concentrationLevel = 'high';
    else if (concentrationIndex > 0.25) concentrationLevel = 'moderate';

    // Identify risks
    //
    // Issue #1942: the threshold is 80 PERCENT, so it is compared against a
    // derived percentage rather than against a share count. The old
    // `maxHolder.equityHoldings > 80` read the same field the HHI divided by
    // `totalEquity` two lines above — i.e. one field carrying two different
    // units, so even a populated `equityHoldings` would have made one of the
    // two consumers wrong by construction. `ownershipPercentage` is the
    // explicit conversion that keeps those apart.
    const risks = [];
    const maxHolder = topStakeholders[0];
    if (maxHolder && ownershipPercentage(maxHolder, totalEquity) > 80) {
      risks.push({
        type: 'key_person_dependency',
        description: 'Single stakeholder holds more than 80% of equity',
        severity: 'high'
      });
    }

    return {
      roleDistribution,
      topStakeholders,
      concentrationIndex,
      concentrationLevel,
      risks,
      totalStakeholders: stakeholders.length
    };
  }

  /**
   * Get document analytics using ZeroDB
   * @param {string} companyId - Company identifier
   * @returns {Object} Document analytics
   */
  async getDocumentAnalytics(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const documents = await zerodbService.queryTable('documents', {
      filter: { company_id: companyId }
    });

    const totalDocuments = documents.length;
    const documentsByType = {};
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    let recentDocuments = 0;
    documents.forEach(doc => {
      const type = doc.type || 'unknown';
      documentsByType[type] = (documentsByType[type] || 0) + 1;

      const createdAt = new Date(doc.created_at);
      // Count documents from the last 30 days (exclusive of exactly 30 days ago)
      if (createdAt > thirtyDaysAgo) {
        recentDocuments++;
      }
    });

    return {
      totalDocuments,
      documentsByType,
      activityMetrics: {
        recentDocuments,
        averagePerMonth: totalDocuments > 0 ? totalDocuments / 12 : 0
      }
    };
  }

  /**
   * Get a company-scoped analytics summary.
   *
   * Issue #2228: GET /api/v1/advanced-analytics/summary was an explicit
   * `res.json({})` stub in app.js, so the frontend /analytics "Analytics
   * Summary" tile always rendered 0 stakeholders / $0 equity / 0 documents
   * even for companies with real cap tables. This method returns the three
   * headline aggregates the tile reads, computed from the same sources the
   * sibling endpoints already use.
   *
   * Metric sources (chosen to reuse the SAME reads the canonical endpoints use,
   * so the summary agrees with the pages it summarises):
   *  - totalStakeholders: count of the company's stakeholder rows
   *    (Stakeholder.find). See the stakeholder note below on why this can
   *    differ from the /stakeholders page count by design.
   *  - documentsCount: count of the company's live document rows, read the way
   *    GET /documents reads them — filtered by `companyId` (not `company_id`),
   *    unioned with the `ownerCompany` spelling (#1411), de-duplicated, and
   *    excluding soft-deleted rows. See _countDocuments.
   *  - totalEquityIssued: a DOLLAR figure. Summed as
   *    `issuedShares * pricePerShare` across the company's share classes, read
   *    the way GET /share-classes reads them (databaseAdapter.find, no
   *    shareClassId guard) and split from the shared `securities` table by the
   *    #2233 row-shape discriminator. `issuedShares` is the ShareClass field for
   *    shares actually issued and `pricePerShare` is documented in the model as
   *    the issue price, so the product is the defensible "value of equity
   *    issued". Share-class numerics come back from ZeroDB as strings
   *    (#1220/#2035), so both operands are coerced with numericField before
   *    multiplying to avoid concatenation. A row missing either field
   *    contributes 0 (numericField's absent fallback), never NaN — a real
   *    company whose share classes carry only `authorizedShares` therefore
   *    reports $0 issued equity, not a 500. See _sumEquityIssued.
   *
   * RESILIENCE (Issue #2228 follow-up to #2231): the first cut delegated the
   * document count to getDocumentAnalytics(), which does `documents.forEach`
   * directly on the queryTable result. For this company's `documents` query the
   * result came back as ZeroDB's `{ data, total }` WRAPPER rather than a bare
   * array (zerodbService._applyReadExactMatch returns the raw payload unchanged
   * when the filter has no exact-matchable key), so `.forEach` threw
   * `TypeError: documents.forEach is not a function` and 500'd the whole
   * endpoint on real data. Fixed two ways: (1) each read here NORMALISES its
   * result to an array (`_asRows`) instead of trusting its shape, and (2) each
   * of the three aggregations runs in its OWN try/catch that defaults to 0, so
   * one missing field or one unexpected store shape can never take down the
   * entire summary. getDocumentAnalytics() is left untouched — it is a
   * separately-tested sibling serving `/documents/:companyId`.
   *
   * @param {string} companyId - Company identifier (already tenant-resolved)
   * @returns {Object} { companyId, totalStakeholders, totalEquityIssued, documentsCount, generatedAt }
   */
  async getAnalyticsSummary(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const [totalStakeholders, documentsCount, totalEquityIssued] = await Promise.all([
      this._countStakeholders(companyId),
      this._countDocuments(companyId),
      this._sumEquityIssued(companyId)
    ]);

    return {
      companyId,
      totalStakeholders,
      totalEquityIssued,
      documentsCount,
      generatedAt: new Date()
    };
  }

  /**
   * Normalise whatever zerodbService.queryTable returned into a plain array.
   * The store hands back a bare array in some cases and a `{ data, total }`
   * wrapper in others (see getAnalyticsSummary's note), so no caller should
   * assume one shape. Anything unrecognised yields an empty array.
   * @private
   */
  _asRows(result) {
    if (Array.isArray(result)) return result;
    if (result && Array.isArray(result.data)) return result.data;
    if (result && Array.isArray(result.rows)) return result.rows;
    return [];
  }

  /**
   * Count the company's stakeholders. Isolated + guarded so a failure here
   * contributes 0 rather than 500-ing the summary. @private
   */
  async _countStakeholders(companyId) {
    try {
      const stakeholders = await Stakeholder.find({ companyId });
      return Array.isArray(stakeholders) ? stakeholders.length : this._asRows(stakeholders).length;
    } catch (error) {
      console.error('[analytics summary] stakeholder count failed:', error.message);
      return 0;
    }
  }

  /**
   * Count the company's documents.
   *
   * Issue #2228 (value-accuracy follow-up to #2231/#2234): this returned 0 for
   * a company that plainly has documents. Two reasons, both about reading the
   * store the way the live data is actually shaped:
   *
   *  1. WRONG TENANCY SPELLING. `documentController.createDocument` writes
   *     tenancy as `companyId` (camelCase) and the canonical `GET /documents`
   *     endpoint reads `filter.companyId`. This method filtered on
   *     `company_id` (snake_case) — a field no document row carries — so the
   *     equality filter matched nothing and the count was 0. Clerky-synced
   *     documents additionally carry `ownerCompany` (#1411), so, like
   *     capTableHealthService, both spellings are unioned and de-duplicated by
   *     the id ZeroDB returns (`row_id`, falling back to `_id`/`id`).
   *
   *  2. DELETED ROWS. The canonical endpoint drops `status === 'deleted'`
   *     rows before counting; a soft-deleted document is not a live document,
   *     so it is excluded here too, to agree with what the page shows.
   *
   * Reads through databaseAdapter.find('Document', ...) — the same path the
   * canonical endpoint's store read resolves to (`documents` table) and the
   * one capTableHealthService uses — rather than a raw queryTable with a
   * hand-spelled filter key. Guarded so a store failure contributes 0 rather
   * than 500-ing. @private
   */
  async _countDocuments(companyId) {
    try {
      const [byCompanyId, byOwnerCompany] = await Promise.all([
        databaseAdapter.find('Document', { companyId }),
        databaseAdapter.find('Document', { ownerCompany: companyId })
      ]);

      // Union both tenancy spellings, de-duplicated by the row's own id.
      const seen = new Set();
      const unique = [];
      for (const doc of [...this._asRows(byCompanyId), ...this._asRows(byOwnerCompany)]) {
        if (!doc) continue;
        const id = doc.row_id || doc._id || doc.id;
        const key = id != null ? String(id) : JSON.stringify(doc);
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(doc);
      }

      // Exclude soft-deleted documents, matching the canonical /documents read.
      return unique.filter(doc => doc.status !== 'deleted').length;
    } catch (error) {
      console.error('[analytics summary] document count failed:', error.message);
      return 0;
    }
  }

  /**
   * Sum issued equity value (dollars) across the company's share classes.
   *
   * Issue #2228 (value-accuracy follow-up to #2231/#2234): this reported $0 for
   * a company whose share classes carry real `issuedShares` and `pricePerShare`
   * (ainative-studio: Series A Preferred 1,500,000 @ $1.50 = $2.25M, Common
   * 6,000,000 @ $0.0001). Root cause is the SAME shared-table guard #2233 fixed
   * in capTableHealthService, on a DIFFERENT code path:
   *
   *   `ShareClass.find` is bound to the base model's `find` (models/ShareClass.js:410),
   *   on which #1398/#1675 registered the `isShareClassRow` guard via
   *   `setRowTypeGuard`. That guard requires a `shareClassId` field — a
   *   write-side delete/update safety predicate for the four models sharing the
   *   `securities` table. But real share-class rows carry NO `shareClassId`:
   *   they are written by `shareClassController.createShareClass` →
   *   `databaseAdapter.create('ShareClass', ...)`, a raw POST that injects none.
   *   So `ShareClass.find({ companyId })` returned zero rows and the sum was 0.
   *
   * The model-level guard is deliberately NOT loosened here (it protects
   * delete/update). Instead this reads share classes the way the working
   * `GET /share-classes` endpoint does — `databaseAdapter.find('ShareClass',
   * { companyId })`, which applies NO `shareClassId` post-filter — then splits
   * the shared `securities` table by the fields each row type ACTUALLY carries,
   * the identical discriminator #2233 landed. A SAFE, SAFE-conversion or
   * equity-plan sibling is excluded, and a row is only counted as a share class
   * if it positively looks like one (carries `classType` or `authorizedShares`),
   * so a stray/blank row is not miscounted.
   *
   * numericField coerces ZeroDB's string numerics (#1220/#2035) and maps an
   * absent field to 0, so a share class carrying only `authorizedShares` adds 0,
   * never NaN. Guarded so a store failure contributes 0 rather than 500-ing.
   * @private
   */
  async _sumEquityIssued(companyId) {
    try {
      const securities = this._asRows(
        await databaseAdapter.find('ShareClass', { companyId })
      );

      // Issue #2233 discriminator (kept identical to capTableHealthService, the
      // sibling fix that is the source of truth for this split). FOUR models
      // share the physical `securities` table (#1398):
      //   SAFE           -> safeId / safeType   SAFEConversion -> conversionId
      //   EquityPlan     -> _type 'equity_plan' / planId
      // A genuine share class is none of those AND positively looks like one.
      const isSafeRow = (row) => Boolean(row.safeId || row.safeType);
      const isConversionRow = (row) => Boolean(row.conversionId);
      const isEquityPlanRow = (row) => row._type === 'equity_plan' || Boolean(row.planId);
      const looksLikeShareClass = (row) =>
        row.classType != null || row.authorizedShares != null;

      const shareClasses = securities.filter(
        (row) =>
          row &&
          !isSafeRow(row) &&
          !isConversionRow(row) &&
          !isEquityPlanRow(row) &&
          looksLikeShareClass(row)
      );

      return shareClasses.reduce((sum, sc) => {
        const issuedShares = numericField(sc.issuedShares);
        const pricePerShare = numericField(sc.pricePerShare);
        return sum + issuedShares * pricePerShare;
      }, 0);
    } catch (error) {
      console.error('[analytics summary] equity sum failed:', error.message);
      return 0;
    }
  }

  /**
   * Get predictive insights using vector embeddings
   * @param {string} companyId - Company identifier
   * @returns {Object} Predictive insights
   */
  async getPredictiveInsights(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const company = await Company.findOne({ companyId });
    if (!company) {
      throw new Error('Company not found');
    }

    // Generate embedding for company profile
    const companyProfile = `${company.CompanyName} ${company.CompanyType} ${company.industry || ''}`;
    const embedding = await vectorService.generateEmbedding(companyProfile);

    // Find similar companies
    const searchResults = await zerodbService.searchVectors(embedding, 10, 'companies');

    const similarCompanies = (searchResults.vectors || [])
      .filter(v => v.vector_metadata?.company_id !== companyId);

    // Calculate predicted growth rate based on similar companies
    let predictedGrowthRate = 0;
    let confidenceScore = 0;

    if (similarCompanies.length > 0) {
      const weightedGrowth = similarCompanies.reduce((sum, comp) => {
        const growth = comp.vector_metadata?.growth_rate || 0;
        const weight = comp.similarity_score || 0;
        return sum + (growth * weight);
      }, 0);
      const totalWeight = similarCompanies.reduce(
        (sum, comp) => sum + (comp.similarity_score || 0), 0
      );
      predictedGrowthRate = totalWeight > 0 ? weightedGrowth / totalWeight : 0;
      confidenceScore = totalWeight / similarCompanies.length;
    }

    return {
      predictedGrowthRate,
      similarCompanies,
      confidenceScore,
      companyId
    };
  }

  /**
   * Predict investment outcome
   * @param {string} companyId - Company identifier
   * @param {Object} investmentScenario - Investment scenario details
   * @returns {Object} Investment prediction
   */
  async predictInvestmentOutcome(companyId, investmentScenario) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const company = await Company.findOne({ companyId });
    if (!company) {
      throw new Error('Company not found');
    }

    // Generate embedding for investment scenario
    const scenarioProfile = `${company.CompanyName} ${investmentScenario.investmentType} ${investmentScenario.amount}`;
    const embedding = await vectorService.generateEmbedding(scenarioProfile);

    // Find similar past investments
    const searchResults = await zerodbService.searchVectors(embedding, 5, 'investments');
    const similarInvestments = searchResults.vectors || [];

    // Calculate predictions
    let predictedGrowth = 0;
    let expectedValuation = 0;

    if (similarInvestments.length > 0) {
      predictedGrowth = similarInvestments.reduce(
        (sum, inv) => sum + (inv.vector_metadata?.post_investment_growth || 0), 0
      ) / similarInvestments.length;
      expectedValuation = similarInvestments.reduce(
        (sum, inv) => sum + (inv.vector_metadata?.exit_valuation || 0), 0
      ) / similarInvestments.length;
    }

    // Risk assessment
    const riskFactors = [];
    if (investmentScenario.amount > 5000000) {
      riskFactors.push('large_investment_size');
    }
    if (predictedGrowth < 0.1) {
      riskFactors.push('low_growth_potential');
    }

    return {
      predictedGrowth,
      expectedValuation,
      riskAssessment: {
        level: riskFactors.length > 1 ? 'high' : riskFactors.length === 1 ? 'medium' : 'low',
        factors: riskFactors
      }
    };
  }

  /**
   * Find companies with similar performance patterns
   * @param {string} companyId - Company identifier
   * @param {number} limit - Maximum results
   * @returns {Object} Similar companies
   */
  async findSimilarPerformingCompanies(companyId, limit = 5) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const company = await Company.findOne({ companyId });
    if (!company) {
      throw new Error('Company not found');
    }

    const reports = await FinancialReport.find(
      { companyId },
      { sort: { reportDate: 1 } }
    );

    // Generate performance embedding
    const performanceProfile = reports.length > 0
      ? `revenue:${reports[reports.length - 1]?.totalRevenue} growth:${this.calculateGrowthRate(reports)}`
      : `company:${company.CompanyName}`;

    const embedding = await vectorService.generateEmbedding(performanceProfile);

    const searchResults = await zerodbService.searchVectors(embedding, limit + 1, 'companies');
    const similarCompanies = (searchResults.vectors || [])
      .filter(v => v.vector_metadata?.company_id !== companyId)
      .slice(0, limit);

    return {
      sourceCompanyId: companyId,
      similarCompanies
    };
  }

  /**
   * Calculate growth rate from financial reports
   * @param {Array} reports - Financial reports
   * @returns {number} Growth rate
   */
  calculateGrowthRate(reports) {
    if (reports.length < 2) return 0;
    const first = reports[0]?.totalRevenue || 0;
    const last = reports[reports.length - 1]?.totalRevenue || 0;
    return first > 0 ? (last - first) / first : 0;
  }

  /**
   * Perform time-series analysis
   * @param {string} companyId - Company identifier
   * @param {string} metric - Metric to analyze
   * @returns {Object} Time-series analysis
   */
  async getTimeSeriesAnalysis(companyId, metric = 'revenue') {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const reports = await FinancialReport.find(
      { companyId },
      { sort: { reportDate: 1 } }
    );

    // Calculate year-over-year growth even with limited data
    const yearOverYearGrowth = this.calculateYoYGrowth(reports, metric);

    if (reports.length < 4) {
      return {
        trend: { direction: 'insufficient_data' },
        seasonality: { detected: false },
        volatility: 0,
        yearOverYearGrowth
      };
    }

    // Extract metric values
    const values = reports.map(r => {
      if (metric === 'revenue') return numericField(r.totalRevenue);
      if (metric === 'expenses') return numericField(r.totalExpenses);
      if (metric === 'netIncome') return numericField(r.netIncome);
      return numericField(r.totalRevenue);
    });

    // Calculate trend
    const trend = this.calculateTrendDirection(values);

    // Detect seasonality
    const seasonality = this.detectSeasonality(reports, values);

    // Calculate volatility
    const volatility = this.calculateVolatility(values);

    return {
      trend,
      seasonality,
      volatility,
      yearOverYearGrowth
    };
  }

  /**
   * Calculate trend direction
   * @param {Array} values - Data values
   * @returns {Object} Trend info
   */
  calculateTrendDirection(values) {
    if (values.length < 2) return { direction: 'insufficient_data', strength: 0 };

    const n = values.length;
    const sumX = (n * (n + 1)) / 2;
    const sumY = values.reduce((a, b) => a + b, 0);
    const sumXY = values.reduce((sum, val, idx) => sum + val * (idx + 1), 0);
    const sumX2 = (n * (n + 1) * (2 * n + 1)) / 6;

    const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);

    let direction = 'stable';
    if (slope > 0) direction = 'up';
    else if (slope < 0) direction = 'down';

    const avgValue = sumY / n;
    const strength = avgValue > 0 ? Math.abs(slope / avgValue) : 0;

    return { direction, strength };
  }

  /**
   * Detect seasonality patterns
   * @param {Array} reports - Financial reports
   * @param {Array} values - Metric values
   * @returns {Object} Seasonality info
   */
  detectSeasonality(reports, values) {
    if (reports.length < 8) {
      return { detected: false };
    }

    // Group by quarter
    const quarterAverages = { Q1: [], Q2: [], Q3: [], Q4: [] };
    reports.forEach((report, idx) => {
      const date = new Date(report.reportDate);
      const quarter = Math.floor(date.getMonth() / 3) + 1;
      quarterAverages[`Q${quarter}`].push(values[idx]);
    });

    // Calculate average per quarter
    const avgByQuarter = {};
    Object.keys(quarterAverages).forEach(q => {
      const qValues = quarterAverages[q];
      avgByQuarter[q] = qValues.length > 0
        ? qValues.reduce((a, b) => a + b, 0) / qValues.length
        : 0;
    });

    // Find peak quarter
    let peakQuarter = 'Q1';
    let maxAvg = 0;
    Object.entries(avgByQuarter).forEach(([quarter, avg]) => {
      if (avg > maxAvg) {
        maxAvg = avg;
        peakQuarter = quarter;
      }
    });

    // Check if there's significant variation
    const overallAvg = values.reduce((a, b) => a + b, 0) / values.length;
    const variance = Math.abs(maxAvg - overallAvg) / overallAvg;
    const detected = variance > 0.15;

    return { detected, peakQuarter };
  }

  /**
   * Calculate volatility
   * @param {Array} values - Data values
   * @returns {number} Volatility measure
   */
  calculateVolatility(values) {
    if (values.length < 2) return 0;

    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const variance = values.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / values.length;
    const stdDev = Math.sqrt(variance);

    return mean > 0 ? stdDev / mean : 0;
  }

  /**
   * Calculate year-over-year growth
   * @param {Array} reports - Financial reports
   * @param {string} metric - Metric name
   * @returns {Object} YoY growth by quarter
   */
  calculateYoYGrowth(reports, metric) {
    const yoyGrowth = {};
    const byQuarterYear = {};

    reports.forEach(report => {
      const date = new Date(report.reportDate);
      const year = date.getFullYear();
      const quarter = `Q${Math.floor(date.getMonth() / 3) + 1}`;
      const key = `${year}-${quarter}`;

      const value = metric === 'revenue' ? report.totalRevenue
        : metric === 'expenses' ? report.totalExpenses
        : report.netIncome;

      byQuarterYear[key] = { year, quarter, value: value || 0 };
    });

    // Calculate YoY for each quarter
    Object.keys(byQuarterYear).forEach(key => {
      const { year, quarter, value } = byQuarterYear[key];
      const prevKey = `${year - 1}-${quarter}`;

      if (byQuarterYear[prevKey]) {
        const prevValue = byQuarterYear[prevKey].value;
        if (prevValue > 0) {
          yoyGrowth[quarter] = ((value - prevValue) / prevValue) * 100;
        }
      }
    });

    return yoyGrowth;
  }

  /**
   * Get stakeholder cohorts
   * @param {string} companyId - Company identifier
   * @returns {Object} Stakeholder cohorts
   */
  async getStakeholderCohorts(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const stakeholders = await Stakeholder.find({ companyId });

    // Group by year
    const cohorts = {};
    const retentionByYear = {};

    stakeholders.forEach(sh => {
      const year = new Date(sh.createdAt).getFullYear().toString();

      if (!cohorts[year]) {
        cohorts[year] = { count: 0, totalEquity: 0, active: 0 };
      }

      cohorts[year].count++;
      // Issue #1942: was `sh.equityHoldings || 0`, so every cohort reported a
      // totalEquity of 0 regardless of holdings.
      cohorts[year].totalEquity += sharesHeld(sh);
      if (sh.status !== 'inactive') {
        cohorts[year].active++;
      }
    });

    // Calculate retention rates
    Object.keys(cohorts).forEach(year => {
      const cohort = cohorts[year];
      retentionByYear[year] = cohort.count > 0
        ? (cohort.active / cohort.count) * 100
        : 0;
    });

    return {
      cohorts,
      retentionByYear
    };
  }

  /**
   * Get investment cohorts
   * @param {string} companyId - Company identifier
   * @returns {Object} Investment cohorts
   */
  async getInvestmentCohorts(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const reports = await FinancialReport.find(
      { companyId },
      { sort: { reportDate: 1 } }
    );

    // Group by year-quarter in application code (replaces MongoDB aggregate)
    const groups = {};
    reports.forEach(report => {
      const date = new Date(report.reportDate);
      const year = date.getFullYear();
      const quarter = Math.ceil((date.getMonth() + 1) / 3);
      const key = `${year}-Q${quarter}`;

      if (!groups[key]) {
        groups[key] = { _id: { year, quarter }, revenues: [], netIncomes: [], count: 0 };
      }
      groups[key].revenues.push(numericField(report.totalRevenue));
      groups[key].netIncomes.push(numericField(report.netIncome));
      groups[key].count++;
    });

    const aggregation = Object.values(groups)
      .map(g => ({
        _id: g._id,
        avgRevenue: g.revenues.reduce((a, b) => a + b, 0) / g.count,
        avgNetIncome: g.netIncomes.reduce((a, b) => a + b, 0) / g.count,
        count: g.count
      }))
      .sort((a, b) => a._id.year - b._id.year || a._id.quarter - b._id.quarter);

    return {
      cohorts: aggregation.reduce((acc, item) => {
        acc[`${item._id.year}-Q${item._id.quarter}`] = item;
        return acc;
      }, {}),
      performanceByPeriod: aggregation
    };
  }

  /**
   * Generate custom analytics report
   * @param {string} companyId - Company identifier
   * @param {Object} reportConfig - Report configuration
   * @returns {Object} Custom report
   */
  async generateCustomReport(companyId, reportConfig) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const report = {};
    const { metrics, timeRange, format, exportFormat } = reportConfig;

    for (const metric of metrics) {
      switch (metric) {
        case 'revenue':
          const revenueData = await FinancialReport.find(
            {
              companyId,
              ...(timeRange && {
                reportDate: { $gte: new Date(timeRange.start), $lte: new Date(timeRange.end) }
              })
            },
            { sort: { reportDate: 1 } }
          );

          report.revenue = {
            data: revenueData,
            total: revenueData.reduce((sum, r) => sum + numericField(r.totalRevenue), 0),
            growth: this.calculateGrowthRate(revenueData)
          };
          break;

        case 'stakeholders':
          const stakeholderData = await this.getStakeholderInsights(companyId);
          report.stakeholders = stakeholderData;
          break;

        case 'dilution':
          const capTableData = await this.getCapTableSummary(companyId);
          report.dilution = {
            currentOwnership: capTableData.ownershipDistribution,
            totalShares: capTableData.totalDilutedShares
          };
          break;
      }
    }

    return {
      report,
      generatedAt: new Date(),
      exportable: !!exportFormat,
      format: exportFormat || 'json'
    };
  }

  /**
   * Batch get metrics for multiple companies
   * @param {Array} companyIds - Array of company IDs
   * @param {string} metric - Metric to retrieve
   * @returns {Array} Metrics for all companies
   */
  async batchGetMetrics(companyIds, metric) {
    if (!companyIds || companyIds.length === 0) {
      throw new Error('Company IDs are required');
    }

    const results = await zerodbService.queryTable('analytics_metrics', {
      filter: {
        company_id: { $in: companyIds },
        metric
      }
    });

    return results.map(r => ({
      companyId: r.company_id,
      metric: r.metric,
      value: r.value
    }));
  }

  /**
   * Store analytics snapshot in ZeroDB
   * @param {string} companyId - Company identifier
   * @param {Object} analyticsData - Analytics data to store
   * @returns {Object} Storage result
   */
  async storeAnalyticsSnapshot(companyId, analyticsData) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    // Store in ZeroDB table
    await zerodbService.insertRows('analytics_snapshots', [{
      company_id: companyId,
      snapshot_data: JSON.stringify(analyticsData),
      created_at: new Date().toISOString()
    }]);

    // Create vector embedding for analytics
    const analyticsProfile = JSON.stringify(analyticsData);
    const embedding = await vectorService.generateEmbedding(analyticsProfile);

    await zerodbService.upsertVector(
      embedding,
      'analytics',
      { company_id: companyId, snapshot_date: new Date().toISOString() },
      analyticsProfile,
      `analytics:${companyId}`
    );

    return {
      success: true,
      companyId,
      timestamp: new Date()
    };
  }
}

// Export singleton instance
module.exports = new AdvancedAnalyticsService();
