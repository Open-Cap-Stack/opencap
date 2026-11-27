/**
 * Dilution Controller
 * Issue #200: Implement Dilution Calculator Backend
 *
 * API controller for dilution calculations and scenario management.
 */

const DilutionScenario = require('../models/DilutionScenario');
const DilutionCalculation = require('../models/DilutionCalculation');
const DilutionCalculatorService = require('../services/dilutionCalculationService');
const SAFEDilutionService = require('../services/safeDilutionService');
const OptionPoolCalculatorService = require('../services/optionPoolCalculatorService');
const { parsePagination } = require('../middleware/pagination');
const { numericField } = require('../utils/numericField');
const { assertCompanyOwnership, resolveTargetCompanyId,
  PLATFORM_ROLES,
  assertCompanyParam,
} = require('../middleware/companyScope');

// Roles with legitimate platform-wide access. Matches the set the shared
// helpers in middleware/companyScope.js use.
// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const ADMIN_ROLES = PLATFORM_ROLES;

// Issue #1148: the local isAdminCaller is gone with the local
// assertCompanyParam that was its only caller. Use isPlatformRole from
// middleware/companyScope if a platform check is needed here again.

// Issue #1148: the local assertCompanyParam that stood here is now imported
// from middleware/companyScope. It was one of NINE byte-equivalent copies
// across 53 call sites, so a correction to the role set or the
// case-normalisation had to be made nine times by hand — the drift shape
// #1007/#1008 eliminated for ADMIN_ROLES, recurring one layer up.
// This file's copy answered {success:false, error}; the shared helper keeps
// that via its `success` option rather than flattening the envelope.

/**
 * Issue #1859: reject a figure that is not a finite number, rather than
 * letting it be coerced into a confident answer downstream.
 *
 * WHY A SEPARATE CHECK AND NOT JUST THE EXISTING `< 0` GUARDS
 *
 * Every numeric validation in this file was a magnitude comparison, and a
 * comparison against a non-numeric value is `false` for BOTH directions:
 *
 *   'abc'     <= 0  -> false      so it passed "must be positive"
 *   'abc'     >= 100 -> false     so it passed "must be under 100"
 *   undefined <  0  -> false      so it passed "cannot be negative"
 *
 * So the guards did not reject garbage; they stopped meaning anything in its
 * presence. `calculateMultiRound` is the clearest case — `round.preMoney < 0`
 * passed for a round with no `preMoney` at all, and the next line computed
 * `undefined / currentShares` as the share price, so NaN propagated through
 * every figure in that round and the response still said `success: true`.
 *
 * `utils/numericField` is the read-side adaptation to a store that does not
 * enforce types, and its own header says plainly that it is "NOT for … a field
 * that should have been validated at the boundary". A request body is exactly
 * that boundary: a client sending `"abc"` as a valuation has made a mistake,
 * and 400 is the honest answer. Coercing it to 0 would mean answering a
 * question nobody asked — the failure mode #1779 hit when an absent SAFE cap
 * silently became a $0 cap that won every comparison.
 *
 * Numeric STRINGS are accepted, deliberately. JSON bodies from forms and from
 * MCP clients legitimately carry `"10000000"`, the MCP tool layer already
 * coerces with `coerceFloat`/`coerceInt`, and rejecting them would be a
 * breaking API change rather than a bug fix.
 *
 * @param {*} value - the raw body/param value
 * @returns {boolean} true when `value` is a number or a fully numeric string
 */
const isFiniteNumeric = (value) => {
  if (value === null || value === undefined) return false;
  // `Number('')` is 0 and `Number([])` is 0 and `Number(' ')` is 0 — all of
  // which would sail through a bare isFinite check. Only a number, or a
  // non-empty string that is entirely a number, counts.
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  if (value.trim() === '') return false;
  return Number.isFinite(Number(value));
};

/**
 * Validate a set of named figures, answering 400 on the first bad one.
 * Returns true when every supplied field is usable, false once a response has
 * been sent — callers must bail out immediately on false.
 *
 * `required` fields must be present AND numeric; optional ones are checked
 * only when supplied, so "not provided" stays distinguishable from
 * "provided as rubbish".
 */
const assertNumericFields = (res, values, { required = [], optional = [] } = {}) => {
  for (const name of required) {
    if (!isFiniteNumeric(values[name])) {
      res.status(400).json({
        success: false,
        error: `Invalid calculation: ${name} must be a finite number`
      });
      return false;
    }
  }
  for (const name of optional) {
    if (values[name] === undefined || values[name] === null) continue;
    if (!isFiniteNumeric(values[name])) {
      res.status(400).json({
        success: false,
        error: `Invalid calculation: ${name} must be a finite number`
      });
      return false;
    }
  }
  return true;
};

/**
 * Resolve a dilution scenario by its scenarioId and confirm the caller's
 * company owns it (issue #945). Returns the scenario, or null once a 404/403
 * has been sent — callers must bail out immediately on null.
 */
const resolveOwnedScenario = async (req, res, scenarioId) => {
  if (!scenarioId) {
    res.status(400).json({ success: false, error: 'Scenario ID is required' });
    return null;
  }

  const scenario = await DilutionScenario.findByScenarioId(scenarioId);
  if (!scenario) {
    res.status(404).json({ success: false, error: 'Scenario not found' });
    return null;
  }
  // Delegates to the shared helper rather than reimplementing the comparison,
  // so this cannot drift out of sync with it the way the six local copies in
  // #984 did.
  if (!assertCompanyOwnership(req, res, scenario)) return null;

  return scenario;
};

/**
 * Calculate dilution for a funding round
 * POST /api/v1/dilution/calculate
 */
exports.calculate = async (req, res) => {
  try {
    const {
      companyId,
      scenarioId,
      preMoney,
      newInvestment,
      existingShares,
      sharePrice,
      stakeholders,
      shareClasses
    } = req.body;

    // Validate required fields
    if (!companyId || !preMoney || !newInvestment || !existingShares) {
      return res.status(400).json({
        error: 'Missing required fields: companyId, preMoney, newInvestment, existingShares'
      });
    }

    // Issue #945: companyId arrived from the body unchecked, so a manager could
    // run (and persist) a calculation against another company's figures.
    if (!assertCompanyParam(req, res, companyId, { success: true })) return;

    // Issue #1859: types BEFORE magnitudes. The comparisons below are
    // meaningless against a non-numeric value, so a 'abc' valuation used to
    // pass every one of them and become NaN inside the service.
    if (!assertNumericFields(res, req.body, {
      required: ['preMoney', 'newInvestment', 'existingShares'],
      optional: ['sharePrice']
    })) return;

    // Validate positive numbers to prevent division by zero and invalid calculations
    if (existingShares <= 0) {
      return res.status(400).json({
        error: 'Invalid calculation: existingShares must be a positive number'
      });
    }

    if (preMoney < 0 || newInvestment < 0) {
      return res.status(400).json({
        error: 'Invalid calculation: preMoney and newInvestment cannot be negative'
      });
    }

    const results = await DilutionCalculatorService.calculateFundingRound({
      companyId,
      scenarioId,
      preMoney,
      newInvestment,
      existingShares,
      sharePrice: sharePrice || (preMoney / existingShares),
      stakeholders: stakeholders || [],
      shareClasses: shareClasses || []
    });

    res.status(200).json({
      success: true,
      data: results
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Calculate SAFE dilution
 * POST /api/v1/dilution/safe
 */
exports.calculateSAFE = async (req, res) => {
  try {
    const {
      companyId,
      scenarioId,
      safeAmount,
      valuationCap,
      discountRate,
      pricePerShare,
      existingShares
    } = req.body;

    // Validate required fields
    if (!companyId || !safeAmount || !existingShares) {
      return res.status(400).json({
        error: 'Missing required fields: companyId, safeAmount, existingShares'
      });
    }

    // Issue #945: see calculate() above.
    if (!assertCompanyParam(req, res, companyId, { success: true })) return;

    if (!valuationCap && !discountRate) {
      return res.status(400).json({
        error: 'Either valuationCap or discountRate must be provided'
      });
    }

    // Issue #1859: the `discountRate < 0 || discountRate > 100` check below is
    // the clearest case in the file — BOTH directions are false for a
    // non-numeric value, so 'abc' passed a range check on both ends.
    if (!assertNumericFields(res, req.body, {
      required: ['safeAmount', 'existingShares'],
      optional: ['valuationCap', 'discountRate', 'pricePerShare']
    })) return;

    // Validate positive numbers to prevent invalid calculations
    if (existingShares <= 0) {
      return res.status(400).json({
        error: 'Invalid calculation: existingShares must be a positive number'
      });
    }

    if (safeAmount < 0) {
      return res.status(400).json({
        error: 'Invalid calculation: safeAmount cannot be negative'
      });
    }

    if (valuationCap !== undefined && valuationCap <= 0) {
      return res.status(400).json({
        error: 'Invalid calculation: valuationCap must be a positive number'
      });
    }

    if (discountRate !== undefined && (discountRate < 0 || discountRate > 100)) {
      return res.status(400).json({
        error: 'Invalid calculation: discountRate must be between 0 and 100'
      });
    }

    const results = await SAFEDilutionService.calculateSAFEDilution({
      companyId,
      scenarioId,
      safeAmount,
      valuationCap,
      discountRate,
      pricePerShare,
      existingShares
    });

    res.status(200).json({
      success: true,
      data: results
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Calculate option pool dilution
 * POST /api/v1/dilution/option-pool
 */
exports.calculateOptionPool = async (req, res) => {
  try {
    const {
      companyId,
      scenarioId,
      targetPoolPercentage,
      currentPoolShares,
      currentTotalShares,
      calculationMethod
    } = req.body;

    // Validate required fields
    if (!companyId || !targetPoolPercentage || !currentTotalShares) {
      return res.status(400).json({
        error: 'Missing required fields: companyId, targetPoolPercentage, currentTotalShares'
      });
    }

    // Issue #945: see calculate() above.
    if (!assertCompanyParam(req, res, companyId, { success: true })) return;

    // Issue #1859: same range-check-on-a-string problem as calculateSAFE.
    if (!assertNumericFields(res, req.body, {
      required: ['targetPoolPercentage', 'currentTotalShares'],
      optional: ['currentPoolShares']
    })) return;

    // Validate positive numbers to prevent division by zero and invalid calculations
    if (currentTotalShares <= 0) {
      return res.status(400).json({
        error: 'Invalid calculation: currentTotalShares must be a positive number'
      });
    }

    if (targetPoolPercentage < 0 || targetPoolPercentage > 100) {
      return res.status(400).json({
        error: 'Invalid calculation: targetPoolPercentage must be between 0 and 100'
      });
    }

    if (currentPoolShares !== undefined && currentPoolShares < 0) {
      return res.status(400).json({
        error: 'Invalid calculation: currentPoolShares cannot be negative'
      });
    }

    const results = await OptionPoolCalculatorService.calculateOptionPoolDilution({
      companyId,
      scenarioId,
      targetPoolPercentage,
      currentPoolShares: currentPoolShares || 0,
      currentTotalShares,
      calculationMethod: calculationMethod || 'pre_money'
    });

    res.status(200).json({
      success: true,
      data: results
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Calculate multi-round dilution
 * POST /api/v1/dilution/multi-round
 */
exports.calculateMultiRound = async (req, res) => {
  try {
    const { companyId, rounds } = req.body;

    // Validate required fields
    if (!companyId || !rounds || !Array.isArray(rounds) || rounds.length === 0) {
      return res.status(400).json({
        error: 'Missing required fields: companyId and rounds array'
      });
    }

    // Issue #945: see calculate() above.
    if (!assertCompanyParam(req, res, companyId, { success: true })) return;

    let currentShares = rounds[0].existingShares || 0;
    const results = [];

    // Validate initial shares are positive
    if (currentShares <= 0) {
      return res.status(400).json({
        error: 'Invalid calculation: initial existingShares must be a positive number'
      });
    }

    // Calculate each round sequentially
    for (const round of rounds) {
      // Issue #1859: `round.preMoney < 0` was the ONLY check on a round's
      // figures, and `undefined < 0` is false — so a round with no preMoney
      // at all passed, then `round.preMoney / currentShares` below produced
      // NaN as the share price and NaN propagated through every figure in
      // that round while the response still reported `success: true`.
      //
      // Validated per round, with the round number in the message, because a
      // caller posting a ten-round forecast needs to know WHICH round is bad.
      if (!assertNumericFields(res, round, {
        required: ['preMoney', 'newInvestment'],
        optional: ['sharePrice', 'existingShares']
      })) return;

      // Validate round values
      if (round.preMoney < 0 || round.newInvestment < 0) {
        return res.status(400).json({
          error: `Invalid calculation: preMoney and newInvestment cannot be negative in round ${results.length + 1}`
        });
      }

      // Prevent division by zero when calculating share price
      if (currentShares <= 0) {
        return res.status(400).json({
          error: `Invalid calculation: total shares cannot be zero at round ${results.length + 1}`
        });
      }

      const roundResult = await DilutionCalculatorService.calculateFundingRound({
        companyId,
        preMoney: round.preMoney,
        newInvestment: round.newInvestment,
        existingShares: currentShares,
        sharePrice: round.sharePrice || (round.preMoney / currentShares),
        stakeholders: round.stakeholders || [],
        shareClasses: round.shareClasses || []
      });

      results.push({
        roundName: round.name || `Round ${results.length + 1}`,
        ...roundResult
      });

      // Update current shares for next round
      currentShares = roundResult.totalShares;
    }

    // Calculate cumulative dilution.
    //
    // Issue #1859: `cumulativeDilution` itself was already correct — `-` and
    // `/` coerce — but `initialShares` was echoed into the summary as the raw
    // body value, so a request sending "8000000" got a summary mixing a
    // string `initialShares` with a numeric `finalShares`. Coerced so the two
    // figures a caller is meant to compare are the same type.
    const initialShares = numericField(rounds[0].existingShares, 0);
    const finalShares = results[results.length - 1].totalShares;
    const cumulativeDilution = finalShares > 0
      ? ((finalShares - initialShares) / finalShares) * 100
      : 0;

    res.status(200).json({
      success: true,
      data: {
        rounds: results,
        summary: {
          initialShares,
          finalShares,
          cumulativeDilution,
          roundCount: rounds.length
        }
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Compare multiple scenarios
 * POST /api/v1/dilution/compare
 */
exports.compareScenarios = async (req, res) => {
  try {
    const { scenarioIds } = req.body;

    // Validate required fields
    if (!scenarioIds || !Array.isArray(scenarioIds) || scenarioIds.length < 2) {
      return res.status(400).json({
        error: 'At least 2 scenario IDs are required for comparison'
      });
    }

    // Issue #945: this took an arbitrary list of scenario ids and compared
    // them with no check at all — the cross-tenant exfiltration path the issue
    // names. A manager could pair one of their own scenarios with another
    // company's and read the victim's figures out of the comparison. Every id
    // must now resolve to a scenario the caller's company owns.
    for (const scenarioId of scenarioIds) {
      if (!(await resolveOwnedScenario(req, res, scenarioId))) return;
    }

    const comparison = await DilutionCalculatorService.compareScenarios(scenarioIds);

    res.status(200).json({
      success: true,
      data: comparison
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get dilution history for a company
 * GET /api/v1/dilution/history/:companyId
 */
exports.getHistory = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({
        error: 'Company ID is required'
      });
    }

    // Issue #945: the :companyId path param was trusted outright.
    if (!assertCompanyParam(req, res, companyId, { success: true })) return;

    const history = await DilutionCalculatorService.getCompanyDilutionHistory(companyId);

    res.status(200).json({
      success: true,
      data: history
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Create a new dilution scenario
 * POST /api/v1/dilution/scenario
 */
exports.createScenario = async (req, res) => {
  try {
    // Issue #945: companyId was taken verbatim from the body, so a caller
    // could create a scenario under another tenant. resolveTargetCompanyId
    // honours a body override only for admin/super_admin (#795 shape).
    const scenarioData = {
      ...req.body,
      companyId: resolveTargetCompanyId(req)
    };

    if (!scenarioData.companyId) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: no company scope'
      });
    }

    const scenario = await DilutionScenario.create(scenarioData);

    res.status(201).json({
      success: true,
      data: scenario
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get scenario by ID
 * GET /api/v1/dilution/scenario/:scenarioId
 */
exports.getScenario = async (req, res) => {
  try {
    const { scenarioId } = req.params;

    const scenario = await resolveOwnedScenario(req, res, scenarioId);
    if (!scenario) return;

    res.status(200).json({
      success: true,
      data: scenario
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get all scenarios for a company
 * GET /api/v1/dilution/scenarios/:companyId
 */
exports.getScenarios = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { type } = req.query;
    const { limit, skip } = parsePagination(req.query);

    // Issue #945: unchecked :companyId path param.
    if (!assertCompanyParam(req, res, companyId, { success: true })) return;

    const query = { companyId };
    if (type) {
      query.type = type;
    }

    const options = {
      limit,
      skip,
      sort: { createdAt: -1 }
    };

    const scenarios = await DilutionScenario.find(query, options);

    res.status(200).json({
      success: true,
      data: scenarios,
      count: scenarios.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Update a scenario
 * PUT /api/v1/dilution/scenario/:scenarioId
 */
exports.updateScenario = async (req, res) => {
  try {
    const { scenarioId } = req.params;

    // Issue #945: authorize BEFORE the write. The previous code updated first
    // and inferred "not found" from modifiedCount afterwards, so a
    // cross-tenant write had already landed by the time anything was checked.
    if (!(await resolveOwnedScenario(req, res, scenarioId))) return;

    // Neither the tenant nor the record's own identity is client-assignable.
    const updateData = { ...req.body };
    delete updateData.companyId;
    delete updateData.scenarioId;

    // ZeroDB: Use direct update without MongoDB $set operator
    const result = await DilutionScenario.updateOne(
      { scenarioId },
      updateData
    );

    if (result.modifiedCount === 0) {
      return res.status(404).json({
        success: false,
        error: 'Scenario not found'
      });
    }

    const updatedScenario = await DilutionScenario.findByScenarioId(scenarioId);

    res.status(200).json({
      success: true,
      data: updatedScenario
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Delete a scenario
 * DELETE /api/v1/dilution/scenario/:scenarioId
 */
exports.deleteScenario = async (req, res) => {
  try {
    const { scenarioId } = req.params;

    // Issue #945: authorize before destroying the row.
    if (!(await resolveOwnedScenario(req, res, scenarioId))) return;

    const result = await DilutionScenario.deleteOne({ scenarioId });

    if (result.deletedCount === 0) {
      return res.status(404).json({
        success: false,
        error: 'Scenario not found'
      });
    }

    res.status(200).json({
      success: true,
      message: 'Scenario deleted successfully'
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get calculation by ID
 * GET /api/v1/dilution/calculation/:calculationId
 */
exports.getCalculation = async (req, res) => {
  try {
    const { calculationId } = req.params;

    const calculation = await DilutionCalculation.findByCalculationId(calculationId);

    if (!calculation) {
      return res.status(404).json({
        success: false,
        error: 'Calculation not found'
      });
    }

    // Issue #945: calculations carry a required companyId; check it.
    if (!assertCompanyOwnership(req, res, calculation)) return;

    res.status(200).json({
      success: true,
      data: calculation
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get calculations for a scenario
 * GET /api/v1/dilution/calculations/scenario/:scenarioId
 */
exports.getScenarioCalculations = async (req, res) => {
  try {
    const { scenarioId } = req.params;

    // Issue #945: a scenario's calculations are only as scoped as the
    // scenario, so authorize the parent before listing its children.
    if (!(await resolveOwnedScenario(req, res, scenarioId))) return;

    const calculations = await DilutionCalculation.findByScenario(scenarioId, {
      sort: { createdAt: -1 }
    });

    res.status(200).json({
      success: true,
      data: calculations,
      count: calculations.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get fully diluted cap table
 * GET /api/v1/dilution/fully-diluted/:companyId
 */
exports.getFullyDiluted = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { includeOptions, includeWarrants, includeSAFEs } = req.query;

    // Issue #945: this returns a company's COMPLETE fully-diluted cap table
    // from a path param that was never checked against the caller's company.
    if (!assertCompanyParam(req, res, companyId, { success: true })) return;

    const results = await DilutionCalculatorService.calculateFullyDiluted({
      companyId,
      includeOptions: includeOptions !== 'false',
      includeWarrants: includeWarrants !== 'false',
      includeSAFEs: includeSAFEs !== 'false'
    });

    res.status(200).json({
      success: true,
      data: results
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get option pool summary
 * GET /api/v1/dilution/option-pool-summary/:companyId
 */
exports.getOptionPoolSummary = async (req, res) => {
  try {
    const { companyId } = req.params;

    // Issue #945: unchecked :companyId path param.
    if (!assertCompanyParam(req, res, companyId, { success: true })) return;

    const summary = await OptionPoolCalculatorService.getCompanyOptionPoolSummary(companyId);

    res.status(200).json({
      success: true,
      data: summary
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get SAFE dilution summary
 * GET /api/v1/dilution/safe-summary/:companyId
 */
exports.getSAFESummary = async (req, res) => {
  try {
    const { companyId } = req.params;

    // Issue #945: unchecked :companyId path param.
    if (!assertCompanyParam(req, res, companyId, { success: true })) return;

    const summary = await SAFEDilutionService.getCompanySAFEDilution(companyId);

    res.status(200).json({
      success: true,
      data: summary
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};
