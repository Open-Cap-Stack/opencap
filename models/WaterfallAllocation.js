/**
 * WaterfallAllocation Model
 * Issue #271: Create waterfall allocation model for liquidation analysis
 *
 * Data model for calculating and storing liquidation waterfall allocations.
 * Determines how enterprise value flows to each security class based on
 * liquidation preferences, participation rights, and conversion options.
 *
 * Supports:
 * - Non-participating preferred (preference or convert to common)
 * - Participating preferred (preference + pro-rata common)
 * - Capped participating (preference + capped pro-rata)
 * - Seniority stacks with multiple preferred share classes
 * - Option pool handling with strike price calculations
 *
 * Migrated to ZeroDB
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');
// Issue #1911: the shared numeric coercion (#1784). See the note below on why
// this file is coerced despite having no caller yet.
const { numericField } = require('../utils/numericField');

/**
 * A share class's conversion ratio, defaulting to 1:1.
 *
 * Issue #1962: `numericField(x, 1)` is NOT a drop-in for `(x || 1)`. The
 * helper returns its fallback only when `Number(value)` is non-finite, and
 * `Number(null)` is `0` — finite — so `numericField(null, 1)` is **0**, not 1.
 * Same for `''` and `[]`. A preferred class storing `conversionRatio: null`
 * (the natural way to record a plain 1:1) therefore converted to ZERO common
 * shares.
 *
 * A ratio of 0 is also not a meaningful conversion ratio — it means the class
 * converts to nothing — so a non-positive value falls back to 1 rather than
 * being taken literally.
 *
 * One function because the bug was two sites reading the same field two
 * different ways inside a single calculation (`|| 1` in the numerator,
 * `numericField(…, 1)` in the denominator). Routing both through here makes
 * that particular disagreement impossible rather than merely fixed.
 *
 * @param {Object} shareClass - a share class row
 * @returns {number} a positive conversion ratio
 */
const conversionRatioOf = (shareClass) => {
  const ratio = numericField(shareClass?.conversionRatio, 1);
  return ratio > 0 ? ratio : 1;
};

/**
 * Issue #1911, item 2 — STATUS OF THIS MODULE: real, unwired, KEPT.
 *
 * I filed #1911 observing that this file holds 8 of the numeric ledger's
 * entries while being referenced only by tests, and proposed a
 * wire-it-up-or-delete decision (#1316's shape). Having read both
 * implementations to make that call, the answer is KEEP — and the 8 sites are
 * therefore worth coercing rather than excusing.
 *
 * THE EVIDENCE, recorded because "delete" was the outcome that would have
 * lowered a ledger count, and the reasoning matters more than the preference.
 *
 * Nothing outside `tests/` requires this module — verified repo-wide across
 * `services/`, `controllers/`, `routes/`, `jobs/`, `app.js`, `packages/`,
 * `scripts/`, `deployment/` and `docs/`. The live waterfall path is
 * `services/waterfallAnalysisService.js`, reached from
 * `waterfallAnalysisController.js:13`.
 *
 * But it is NOT redundant with that service. It implements
 * `findConversionBreakpoints`, for which the service has no counterpart:
 *
 *   CAP_THRESHOLD         where capped participating preferred stops
 *                         participating (`cap x originalInvestment`)
 *   CONVERSION_THRESHOLD  the exit value at which non-participating preferred
 *                         should convert to common, solved as
 *                         `pref x totalCommonEquiv / commonEquivShares`
 *
 * Both verified against hand-computable cases before concluding: a $5M 1x
 * preference on 5,000,000 preferred against 5,000,000 common yields a
 * $10,000,000 conversion threshold; a 3x cap on a $10M investment yields
 * $30,000,000. Those are right, and they are genuine cap-table modelling —
 * precisely what a founder needs when a preferred holder's incentive flips.
 * Deleting unreferenced-but-correct financial modelling because it appeared on
 * a lint ledger would be the worst available reason to lose it.
 *
 * SO WHY COERCE CODE WITH NO CALLER? Because it exposes `find`/`findOne`
 * (:776-778 pre-edit), so the moment anything wires it up it is reading stored
 * rows — and ZeroDB returns schema-declared numerics as STRINGS for real rows
 * (#1220), with the declaration unenforced (#1189). Every `+=` and `reduce`
 * below would concatenate share counts on its first real call. `|| 0` does not
 * help: it guards absence, not type, and `'5000000' || 0` is the string.
 *
 * This corrects my own reasoning on #1898, where I argued coercing this file
 * "would buy nothing". That held only while its status was unknown. Once it is
 * established as real code intended to run, leaving a known defect in it to
 * keep a ledger number tidy is backwards — the ledger exists to find these.
 */

// Valid scenario types
const SCENARIO_TYPES = ['ACQUISITION', 'IPO', 'DISSOLUTION', 'CUSTOM'];

// Valid security types
const SECURITY_TYPES = ['PREFERRED', 'COMMON', 'OPTIONS', 'WARRANTS', 'SAFES', 'NOTES'];

// Valid payout methods
const PAYOUT_METHODS = ['PREFERENCE', 'PARTICIPATION', 'CONVERSION'];

// Valid statuses
const VALID_STATUSES = ['draft', 'calculated', 'finalized', 'archived'];

// Schema definition for documentation and validation
const waterfallAllocationSchema = {
  allocationId: { type: 'string', required: true, unique: true },
  companyId: { type: 'string', required: true },
  scenarioName: { type: 'string', required: true },
  scenarioType: { type: 'string', enum: SCENARIO_TYPES, default: 'ACQUISITION' },
  exitValue: { type: 'number', required: true },
  exitDate: { type: 'date', default: null },
  valuationId: { type: 'string', default: null }, // link to 409A valuation

  // Share class configuration - array of objects
  shareClasses: {
    type: 'array',
    default: [],
    // Each object: { shareClassId, name, shares, liquidationPreference, participatingPreferred,
    //                participationCap, seniorityRank, conversionRatio, securityType,
    //                originalInvestment, pricePerShare }
    //
    // #1518 — IMPORTANT, AND THE EXCEPTION IN THIS REPO. `liquidationPreference`
    // here is a DOLLAR AMOUNT: the already-computed preference claim in
    // currency, which `applyLiquidationPreferences` spends directly
    // (`Math.min(liqPref, remaining)` against exit proceeds).
    //
    // Everywhere else in the codebase the field of this name is a MULTIPLE
    // (1 = 1x) — see models/ShareClass.js, FundraisingModel, ModelScenario,
    // and PreferredTerms.liquidationPreferenceMultiple. Reading one convention
    // as the other has caused two production bugs already (#1524's "$1" in an
    // auditor-facing 409A PDF, and #1610's $2.4M misallocation to common in the
    // waterfall), so the difference is called out rather than left implied.
    //
    // Do NOT "harmonise" this by multiplying it here: these entries carry no
    // reliable `pricePerShare`/`originalInvestment` to multiply against, so the
    // conversion is not available locally. Changing it means changing what
    // callers must supply — an API decision, deliberately not taken while this
    // module has no production caller (`grep -rn WaterfallAllocation
    // controllers services routes` is empty).
  },

  // Option pool configuration
  optionPool: {
    type: 'object',
    default: {
      totalOptions: 0,
      vestedOptions: 0,
      unvestedOptions: 0,
      strikePrice: 0
    }
  },

  // Calculation results by share class
  results: {
    type: 'array',
    default: [],
    // Each object: { shareClassId, name, securityType, seniorityRank, proceedsPreLiqPref,
    //                proceedsParticipation, proceedsCommon, totalProceeds, pricePerShare,
    //                returnMultiple, payoutMethod, ownershipPercentage }
  },

  // Summary totals
  totalDistributed: { type: 'number', default: 0 },
  remainingProceeds: { type: 'number', default: 0 },
  totalShares: { type: 'number', default: 0 },
  fullyDilutedShares: { type: 'number', default: 0 },

  // Breakpoints for conversion analysis
  breakpoints: {
    type: 'array',
    default: []
    // Each: { shareClassId, name, breakpointType, enterpriseValueThreshold, description }
  },

  // Metadata
  analysisNotes: { type: 'string', default: '' },
  calculatedAt: { type: 'date', default: null },
  calculationVersion: { type: 'string', default: '1.0' },
  status: { type: 'string', enum: VALID_STATUSES, default: 'draft' },
  createdBy: { type: 'string', default: null },
  updatedBy: { type: 'string', default: null },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('waterfall_allocations', waterfallAllocationSchema);

// Extended WaterfallAllocation model with business logic
const WaterfallAllocation = {
  ...baseModel,
  tableName: 'waterfall_allocations',
  schema: waterfallAllocationSchema,

  // Export constants
  SCENARIO_TYPES,
  SECURITY_TYPES,
  PAYOUT_METHODS,
  VALID_STATUSES,

  /**
   * Create a new waterfall allocation with defaults
   * @param {Object} data - Allocation data
   * @returns {Object} Created allocation
   */
  async create(data) {
    // Generate allocationId if not provided
    if (!data.allocationId) {
      const timestamp = Date.now().toString(36).toUpperCase();
      const random = Math.random().toString(36).substring(2, 6).toUpperCase();
      data.allocationId = `WFA-${timestamp}-${random}`;
    }

    // Validate required fields
    if (!data.companyId) {
      throw new Error('companyId is required');
    }
    if (!data.scenarioName) {
      throw new Error('scenarioName is required');
    }
    if (data.exitValue === undefined || data.exitValue === null) {
      throw new Error('exitValue is required');
    }
    if (data.exitValue < 0) {
      throw new Error('exitValue cannot be negative');
    }

    // Validate scenario type if provided
    if (data.scenarioType && !SCENARIO_TYPES.includes(data.scenarioType)) {
      throw new Error(`scenarioType must be one of: ${SCENARIO_TYPES.join(', ')}`);
    }

    // Set defaults
    if (!data.status) {
      data.status = 'draft';
    }
    if (!data.scenarioType) {
      data.scenarioType = 'ACQUISITION';
    }
    if (!data.optionPool) {
      data.optionPool = { totalOptions: 0, vestedOptions: 0, unvestedOptions: 0, strikePrice: 0 };
    }

    return baseModel.create.call(baseModel, data);
  },

  /**
   * Find allocation by allocationId
   * @param {string} allocationId - Allocation ID
   * @returns {Object|null} Allocation or null
   */
  async findByAllocationId(allocationId) {
    return baseModel.findOne.call(baseModel, { allocationId });
  },

  /**
   * Find allocations by company
   * @param {string} companyId - Company ID
   * @param {Object} options - Query options
   * @returns {Array} Allocations for company
   */
  async findByCompany(companyId, options = {}) {
    const query = { companyId };
    if (options.status) {
      query.status = options.status;
    }
    if (options.scenarioType) {
      query.scenarioType = options.scenarioType;
    }
    return baseModel.find.call(baseModel, query);
  },

  /**
   * Find allocations linked to a valuation
   * @param {string} valuationId - Valuation ID
   * @returns {Array} Linked allocations
   */
  async findByValuation(valuationId) {
    return baseModel.find.call(baseModel, { valuationId });
  },

  // ============================================================
  // WATERFALL CALCULATION METHODS
  // ============================================================

  /**
   * Calculate the full waterfall allocation for a given exit value
   * Main entry point for waterfall calculations
   * @param {Object} allocation - Allocation object with shareClasses and optionPool
   * @param {number} exitValue - Optional override of exitValue
   * @returns {Object} Calculated results with results array and summary
   */
  calculateWaterfall(allocation, exitValue = null) {
    if (!allocation) {
      return { results: [], totalDistributed: 0, remainingProceeds: 0 };
    }

    const ev = exitValue !== null ? exitValue : allocation.exitValue;
    if (ev <= 0) {
      return { results: [], totalDistributed: 0, remainingProceeds: 0 };
    }

    // Step 1: Apply liquidation preferences
    const { results: prefResults, remainingAfterPref } = this.applyLiquidationPreferences(
      allocation.shareClasses || [],
      ev
    );

    // Step 2: Distribute participation rights
    const { results: partResults, remainingAfterPart } = this.distributeParticipation(
      prefResults,
      remainingAfterPref,
      allocation.shareClasses || []
    );

    // Step 3: Distribute remaining to common pro-rata
    const { results: finalResults, remainingProceeds } = this.distributeCommonProRata(
      partResults,
      remainingAfterPart,
      allocation.shareClasses || [],
      allocation.optionPool || {}
    );

    // Step 4: Calculate totals
    const totalDistributed = finalResults.reduce((sum, r) => sum + (r.totalProceeds || 0), 0);

    return {
      results: finalResults,
      totalDistributed,
      remainingProceeds
    };
  },

  /**
   * Apply liquidation preferences based on seniority
   * @param {Array} shareClasses - Array of share class configurations
   * @param {number} exitValue - Total exit value to distribute
   * @returns {Object} { results: array of partial results, remainingAfterPref: remaining proceeds }
   */
  applyLiquidationPreferences(shareClasses, exitValue) {
    if (!shareClasses || shareClasses.length === 0) {
      return { results: [], remainingAfterPref: exitValue };
    }

    // Sort by seniority (lower rank = more senior)
    const sorted = [...shareClasses].sort((a, b) =>
      (a.seniorityRank || 999) - (b.seniorityRank || 999)
    );

    let remaining = exitValue;
    const results = [];

    for (const sc of sorted) {
      const securityType = sc.securityType || 'COMMON';

      // Only preferred classes get liquidation preferences
      if (securityType !== 'PREFERRED') {
        results.push({
          shareClassId: sc.shareClassId,
          name: sc.name,
          securityType,
          seniorityRank: sc.seniorityRank || 999,
          shares: numericField(sc.shares, 0),
          liquidationPreference: 0,
          proceedsPreLiqPref: 0,
          proceedsParticipation: 0,
          proceedsCommon: 0,
          totalProceeds: 0,
          pricePerShare: 0,
          returnMultiple: 0,
          payoutMethod: null,
          originalInvestment: sc.originalInvestment || 0
        });
        continue;
      }

      // Calculate liquidation preference amount
      const liqPref = sc.liquidationPreference || 0;
      const prefAmount = Math.min(liqPref, remaining);
      remaining = Math.max(0, remaining - prefAmount);

      results.push({
        shareClassId: sc.shareClassId,
        name: sc.name,
        securityType,
        seniorityRank: sc.seniorityRank || 999,
        shares: numericField(sc.shares, 0),
        liquidationPreference: liqPref,
        proceedsPreLiqPref: prefAmount,
        proceedsParticipation: 0,
        proceedsCommon: 0,
        totalProceeds: prefAmount,
        pricePerShare: numericField(sc.shares, 0) > 0 ? prefAmount / numericField(sc.shares, 0) : 0,
        returnMultiple: sc.originalInvestment > 0 ? prefAmount / sc.originalInvestment : 0,
        payoutMethod: 'PREFERENCE',
        originalInvestment: sc.originalInvestment || 0,
        participatingPreferred: sc.participatingPreferred || false,
        participationCap: sc.participationCap || null,
        conversionRatio: sc.conversionRatio || 1
      });
    }

    return { results, remainingAfterPref: remaining };
  },

  /**
   * Distribute participation rights for participating preferred
   * @param {Array} prefResults - Results after liquidation preference distribution
   * @param {number} remainingProceeds - Remaining proceeds after preferences
   * @param {Array} shareClasses - Original share class configurations
   * @returns {Object} { results: updated results, remainingAfterPart: remaining }
   */
  distributeParticipation(prefResults, remainingProceeds, shareClasses) {
    if (!prefResults || prefResults.length === 0 || remainingProceeds <= 0) {
      return { results: prefResults || [], remainingAfterPart: remainingProceeds };
    }

    // Calculate total participating shares for pro-rata
    let totalParticipatingShares = 0;
    for (const result of prefResults) {
      if (result.participatingPreferred && result.securityType === 'PREFERRED') {
        totalParticipatingShares += numericField(result.shares, 0);
      }
    }

    // Include common shares in participation pool
    for (const result of prefResults) {
      if (result.securityType === 'COMMON') {
        totalParticipatingShares += numericField(result.shares, 0);
      }
    }

    if (totalParticipatingShares === 0) {
      // Still need to initialize proceedsParticipation for all results
      const initializedResults = prefResults.map(r => ({
        ...r,
        proceedsParticipation: r.proceedsParticipation !== undefined ? r.proceedsParticipation : 0
      }));
      return { results: initializedResults, remainingAfterPart: remainingProceeds };
    }

    let remaining = remainingProceeds;
    const updatedResults = [];

    for (const result of prefResults) {
      const updated = { ...result };

      // Ensure proceedsParticipation is initialized
      if (updated.proceedsParticipation === undefined) {
        updated.proceedsParticipation = 0;
      }

      // Only participating preferred gets participation
      if (result.participatingPreferred && result.securityType === 'PREFERRED') {
        const shares = numericField(result.shares, 0);
        const proRataShare = (shares / totalParticipatingShares) * remainingProceeds;

        // Apply participation cap if exists
        let participationAmount = proRataShare;
        if (result.participationCap) {
          const maxParticipation = (result.participationCap * (result.originalInvestment || 0)) - result.proceedsPreLiqPref;
          participationAmount = Math.min(proRataShare, Math.max(0, maxParticipation));
        }

        updated.proceedsParticipation = participationAmount;
        updated.totalProceeds = (updated.proceedsPreLiqPref || 0) + participationAmount;
        updated.pricePerShare = shares > 0 ? updated.totalProceeds / shares : 0;
        updated.returnMultiple = updated.originalInvestment > 0 ?
          updated.totalProceeds / updated.originalInvestment : 0;
        updated.payoutMethod = 'PARTICIPATION';

        remaining -= participationAmount;
      }

      updatedResults.push(updated);
    }

    return { results: updatedResults, remainingAfterPart: Math.max(0, remaining) };
  },

  /**
   * Distribute remaining proceeds to common stockholders pro-rata
   * @param {Array} partResults - Results after participation distribution
   * @param {number} remainingProceeds - Remaining proceeds
   * @param {Array} shareClasses - Original share class configurations
   * @param {Object} optionPool - Option pool configuration
   * @returns {Object} { results: final results, remainingProceeds }
   */
  distributeCommonProRata(partResults, remainingProceeds, shareClasses, optionPool) {
    if (!partResults || partResults.length === 0 || remainingProceeds <= 0) {
      return { results: partResults || [], remainingProceeds };
    }

    // Calculate total common-equivalent shares
    let totalCommonEquivShares = 0;

    // Common shares
    for (const result of partResults) {
      if (result.securityType === 'COMMON') {
        totalCommonEquivShares += numericField(result.shares, 0);
      }
    }

    // Options (net of strike price)
    const vestedOptions = optionPool?.vestedOptions || 0;
    const strikePrice = optionPool?.strikePrice || 0;
    totalCommonEquivShares += vestedOptions;

    // Non-participating preferred that may convert
    for (const result of partResults) {
      if (result.securityType === 'PREFERRED' && !result.participatingPreferred) {
        // Check if conversion is more valuable
        const shares = numericField(result.shares, 0);
        // Issue #1962: via the shared helper, not `|| 1`. These two were
        // already CORRECT (`*` coerces a string ratio), but having three
        // spellings of one field in one file is how line 775's disagreement
        // happened in the first place.
        const conversionRatio = conversionRatioOf(result);
        const commonEquivShares = shares * conversionRatio;
        totalCommonEquivShares += commonEquivShares;
      }
    }

    if (totalCommonEquivShares === 0) {
      return { results: partResults, remainingProceeds };
    }

    const updatedResults = [];
    let remaining = remainingProceeds;

    for (const result of partResults) {
      const updated = { ...result };

      if (result.securityType === 'COMMON') {
        const shares = numericField(result.shares, 0);
        const proRataShare = (shares / totalCommonEquivShares) * remainingProceeds;

        updated.proceedsCommon = proRataShare;
        updated.totalProceeds = proRataShare;
        updated.pricePerShare = shares > 0 ? proRataShare / shares : 0;
        updated.payoutMethod = 'CONVERSION';

        remaining -= proRataShare;
      } else if (result.securityType === 'PREFERRED' && !result.participatingPreferred) {
        // Non-participating preferred: compare preference vs conversion
        const shares = numericField(result.shares, 0);
        // Issue #1962: via the shared helper, not `|| 1`. These two were
        // already CORRECT (`*` coerces a string ratio), but having three
        // spellings of one field in one file is how line 775's disagreement
        // happened in the first place.
        const conversionRatio = conversionRatioOf(result);
        const commonEquivShares = shares * conversionRatio;
        const conversionValue = (commonEquivShares / totalCommonEquivShares) * remainingProceeds;

        if (conversionValue > result.proceedsPreLiqPref) {
          // Conversion is better
          updated.proceedsCommon = conversionValue;
          updated.totalProceeds = conversionValue;
          updated.pricePerShare = shares > 0 ? conversionValue / shares : 0;
          updated.returnMultiple = updated.originalInvestment > 0 ?
            conversionValue / updated.originalInvestment : 0;
          updated.payoutMethod = 'CONVERSION';
          remaining -= conversionValue;
        } else {
          // Keep preference payout (already accounted for in remaining)
          // Don't subtract from remaining again
        }
      }

      updatedResults.push(updated);
    }

    // Handle option pool proceeds
    if (vestedOptions > 0 && totalCommonEquivShares > 0) {
      const optionProRataShare = (vestedOptions / totalCommonEquivShares) * remainingProceeds;
      const netOptionProceeds = optionProRataShare - (vestedOptions * strikePrice);

      updatedResults.push({
        shareClassId: 'OPTIONS',
        name: 'Option Pool (Vested)',
        securityType: 'OPTIONS',
        seniorityRank: 999,
        shares: vestedOptions,
        liquidationPreference: 0,
        proceedsPreLiqPref: 0,
        proceedsParticipation: 0,
        proceedsCommon: Math.max(0, netOptionProceeds),
        totalProceeds: Math.max(0, netOptionProceeds),
        pricePerShare: vestedOptions > 0 ? Math.max(0, netOptionProceeds) / vestedOptions : 0,
        returnMultiple: 0,
        payoutMethod: 'CONVERSION',
        strikePrice,
        originalInvestment: 0
      });

      remaining -= optionProRataShare;
    }

    return { results: updatedResults, remainingProceeds: Math.max(0, remaining) };
  },

  /**
   * Get breakdown by share class
   * @param {Object} allocation - Allocation with calculated results
   * @returns {Array} Formatted breakdown by share class
   */
  getShareClassBreakdown(allocation) {
    if (!allocation || !allocation.results) {
      return [];
    }

    return allocation.results.map(r => ({
      shareClassId: r.shareClassId,
      name: r.name,
      securityType: r.securityType,
      shares: numericField(r.shares, 0),
      liquidationPreference: r.liquidationPreference || 0,
      proceedsBreakdown: {
        fromPreference: r.proceedsPreLiqPref || 0,
        fromParticipation: r.proceedsParticipation || 0,
        fromCommon: r.proceedsCommon || 0
      },
      totalProceeds: r.totalProceeds || 0,
      pricePerShare: r.pricePerShare || 0,
      returnMultiple: r.returnMultiple || 0,
      payoutMethod: r.payoutMethod,
      ownershipPercentage: allocation.totalDistributed > 0 ?
        ((r.totalProceeds || 0) / allocation.totalDistributed) * 100 : 0
    }));
  },

  /**
   * Generate summary report for the allocation
   * @param {Object} allocation - Allocation with calculated results
   * @returns {Object} Summary report
   */
  generateSummaryReport(allocation) {
    if (!allocation) {
      return {
        scenarioName: '',
        exitValue: 0,
        totalDistributed: 0,
        remainingProceeds: 0,
        shareClassCount: 0,
        preferredCount: 0,
        commonCount: 0,
        breakdownByType: {},
        topRecipients: [],
        effectivePricePerShare: 0
      };
    }

    const results = allocation.results || [];

    // Count by type
    const preferredResults = results.filter(r => r.securityType === 'PREFERRED');
    const commonResults = results.filter(r => r.securityType === 'COMMON');
    const optionResults = results.filter(r => r.securityType === 'OPTIONS');

    // Sum by type
    const breakdownByType = {
      PREFERRED: {
        count: preferredResults.length,
        totalProceeds: preferredResults.reduce((sum, r) => sum + (r.totalProceeds || 0), 0),
        shares: preferredResults.reduce((sum, r) => sum + numericField(r.shares, 0), 0)
      },
      COMMON: {
        count: commonResults.length,
        totalProceeds: commonResults.reduce((sum, r) => sum + (r.totalProceeds || 0), 0),
        shares: commonResults.reduce((sum, r) => sum + numericField(r.shares, 0), 0)
      },
      OPTIONS: {
        count: optionResults.length,
        totalProceeds: optionResults.reduce((sum, r) => sum + (r.totalProceeds || 0), 0),
        shares: optionResults.reduce((sum, r) => sum + numericField(r.shares, 0), 0)
      }
    };

    // Top recipients by proceeds
    const sortedResults = [...results].sort((a, b) =>
      (b.totalProceeds || 0) - (a.totalProceeds || 0)
    );
    const topRecipients = sortedResults.slice(0, 5).map(r => ({
      name: r.name,
      totalProceeds: r.totalProceeds || 0,
      percentage: allocation.totalDistributed > 0 ?
        ((r.totalProceeds || 0) / allocation.totalDistributed) * 100 : 0
    }));

    // Calculate effective price per share
    const totalShares = results.reduce((sum, r) => sum + numericField(r.shares, 0), 0);
    const effectivePricePerShare = totalShares > 0 ?
      (allocation.totalDistributed || 0) / totalShares : 0;

    return {
      scenarioName: allocation.scenarioName || '',
      scenarioType: allocation.scenarioType || 'ACQUISITION',
      exitValue: allocation.exitValue || 0,
      exitDate: allocation.exitDate || null,
      totalDistributed: allocation.totalDistributed || 0,
      remainingProceeds: allocation.remainingProceeds || 0,
      shareClassCount: results.length,
      preferredCount: preferredResults.length,
      commonCount: commonResults.length,
      optionCount: optionResults.length,
      breakdownByType,
      topRecipients,
      totalShares,
      effectivePricePerShare,
      calculatedAt: allocation.calculatedAt || null,
      status: allocation.status || 'draft'
    };
  },

  /**
   * Find conversion breakpoints for a company
   * @param {Object} allocation - Allocation with share classes
   * @returns {Array} Breakpoints where conversion becomes optimal
   */
  findConversionBreakpoints(allocation) {
    if (!allocation || !allocation.shareClasses) {
      return [];
    }

    const breakpoints = [];
    const shareClasses = allocation.shareClasses;

    for (const sc of shareClasses) {
      if (sc.securityType !== 'PREFERRED') continue;

      // Add cap threshold for capped participating preferred
      if (sc.participatingPreferred && sc.participationCap) {
        const capAmount = sc.participationCap * (sc.originalInvestment || 0);
        breakpoints.push({
          shareClassId: sc.shareClassId,
          name: sc.name,
          breakpointType: 'CAP_THRESHOLD',
          enterpriseValueThreshold: capAmount,
          description: `${sc.name} participation capped at ${sc.participationCap}x ($${capAmount.toLocaleString()})`
        });
      }

      // Skip conversion breakpoint for participating preferred (they always get both)
      if (sc.participatingPreferred) continue;

      // Calculate breakpoint: where conversion value = preference value
      // At breakpoint: preference = (shares * conversionRatio / totalCommonEquiv) * EV
      // Solving for EV: EV = preference * totalCommonEquiv / (shares * conversionRatio)

      const liqPref = sc.liquidationPreference || 0;
      const shares = numericField(sc.shares, 0);
      const conversionRatio = conversionRatioOf(sc);
      const commonEquivShares = shares * conversionRatio;

      if (commonEquivShares > 0 && liqPref > 0) {
        // Estimate total common-equivalent (simplified)
        //
        // Issue #1962: this reduce read the ratio as
        // `numericField(s.conversionRatio, 1)`, which returns 0 — not 1 — for
        // a stored null/''/[] , because Number(null) is 0 and therefore
        // *finite*, so the fallback never fires. A preferred class storing
        // null (the natural way to record a plain 1:1) contributed ZERO
        // common-equivalent shares here while contributing its real shares to
        // `commonEquivShares` four lines up, which still used `|| 1`. The
        // numerator and denominator of one breakpoint disagreed about the
        // same row, understating enterpriseValueThreshold (1.40x in the
        // reproduction) — i.e. telling a holder to convert at an exit where
        // taking the preference is worth more.
        //
        // Both now go through conversionRatioOf, so they cannot drift apart
        // again.
        const totalCommonEst = shareClasses.reduce((sum, s) => {
          if (s.securityType === 'COMMON') return sum + numericField(s.shares, 0);
          if (s.securityType === 'PREFERRED') {
            return sum + (numericField(s.shares, 0) * conversionRatioOf(s));
          }
          return sum;
        }, 0);

        const breakpointEV = (liqPref * totalCommonEst) / commonEquivShares;

        breakpoints.push({
          shareClassId: sc.shareClassId,
          name: sc.name,
          breakpointType: 'CONVERSION_THRESHOLD',
          enterpriseValueThreshold: breakpointEV,
          description: `At EV > $${breakpointEV.toLocaleString()}, ${sc.name} should convert to common`
        });
      }
    }

    return breakpoints.sort((a, b) => a.enterpriseValueThreshold - b.enterpriseValueThreshold);
  },

  /**
   * Generate sensitivity analysis for multiple exit values
   * @param {Object} allocation - Base allocation
   * @param {Array} exitValues - Array of exit values to analyze
   * @returns {Array} Results for each exit value
   */
  generateSensitivityTable(allocation, exitValues) {
    if (!allocation || !exitValues || exitValues.length === 0) {
      return [];
    }

    return exitValues.map(ev => {
      const { results, totalDistributed, remainingProceeds } = this.calculateWaterfall(allocation, ev);

      return {
        exitValue: ev,
        results: results.map(r => ({
          shareClassId: r.shareClassId,
          name: r.name,
          totalProceeds: r.totalProceeds,
          pricePerShare: r.pricePerShare,
          returnMultiple: r.returnMultiple,
          payoutMethod: r.payoutMethod
        })),
        totalDistributed,
        remainingProceeds
      };
    });
  },

  /**
   * Mark allocation as calculated
   * @param {string} allocationId - Allocation ID
   * @param {Object} results - Calculation results
   * @returns {Object} Update result
   */
  async markCalculated(allocationId, results = {}) {
    return baseModel.updateOne.call(baseModel,
      { allocationId },
      {
        $set: {
          status: 'calculated',
          calculatedAt: new Date().toISOString(),
          results: results.results || [],
          totalDistributed: results.totalDistributed || 0,
          remainingProceeds: results.remainingProceeds || 0
        }
      }
    );
  },

  /**
   * Finalize allocation
   * @param {string} allocationId - Allocation ID
   * @returns {Object} Update result
   */
  async finalize(allocationId) {
    return baseModel.updateOne.call(baseModel,
      { allocationId },
      { $set: { status: 'finalized' } }
    );
  },

  /**
   * Archive allocation
   * @param {string} allocationId - Allocation ID
   * @returns {Object} Update result
   */
  async archive(allocationId) {
    return baseModel.updateOne.call(baseModel,
      { allocationId },
      { $set: { status: 'archived' } }
    );
  },

  // Expose base model methods
  find: baseModel.find.bind(baseModel),
  findOne: baseModel.findOne.bind(baseModel),
  findById: baseModel.findById.bind(baseModel),
  updateOne: baseModel.updateOne.bind(baseModel),
  updateMany: baseModel.updateMany.bind(baseModel),
  findOneAndUpdate: baseModel.findOneAndUpdate.bind(baseModel),
  findByIdAndUpdate: baseModel.findByIdAndUpdate.bind(baseModel),
  deleteOne: baseModel.deleteOne.bind(baseModel),
  deleteMany: baseModel.deleteMany.bind(baseModel),
  findOneAndDelete: baseModel.findOneAndDelete.bind(baseModel),
  findByIdAndDelete: baseModel.findByIdAndDelete.bind(baseModel),
  countDocuments: baseModel.countDocuments.bind(baseModel),
  exists: baseModel.exists.bind(baseModel),
  distinct: baseModel.distinct.bind(baseModel),
  aggregate: baseModel.aggregate.bind(baseModel)
};

module.exports = WaterfallAllocation;
