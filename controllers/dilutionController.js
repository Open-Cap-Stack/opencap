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
const { assertCompanyOwnership, resolveTargetCompanyId,
  PLATFORM_ROLES,
} = require('../middleware/companyScope');

// Roles with legitimate platform-wide access. Matches the set the shared
// helpers in middleware/companyScope.js use.
// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const ADMIN_ROLES = PLATFORM_ROLES;

const isAdminCaller = (req) => ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Confirm the caller may act on behalf of a companyId taken from the request
 * (a `:companyId` path param, or a `companyId` in the body) — issue #945.
 *
 * Every route in routes/v1/dilutionRoutes.js is gated by
 * hasRole(['super_admin','admin','founder','manager']), which only proves the
 * caller holds one of those roles at SOME company. Six endpoints then read a
 * company straight out of the URL and four more read one out of the body, with
 * nothing comparing either to req.user.companyId — so a manager at Company A
 * could request Company B's dilution history, option-pool summary, SAFE
 * summary, scenario list, or complete fully-diluted cap table by substituting
 * the id.
 *
 * Admin and super_admin keep cross-company access, consistent with
 * assertCompanyOwnership() elsewhere.
 *
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @param {string} companyId - The company named by the request
 * @returns {boolean} true if allowed; false once a 403 was sent
 */
const assertCompanyParam = (req, res, companyId) => {
  if (isAdminCaller(req)) return true;

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    return false;
  }
  if (companyId !== callerCompanyId) {
    res.status(403).json({
      success: false,
      error: 'Access denied: resource belongs to another company'
    });
    return false;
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
    if (!assertCompanyParam(req, res, companyId)) return;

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
    if (!assertCompanyParam(req, res, companyId)) return;

    if (!valuationCap && !discountRate) {
      return res.status(400).json({
        error: 'Either valuationCap or discountRate must be provided'
      });
    }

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
    if (!assertCompanyParam(req, res, companyId)) return;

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
    if (!assertCompanyParam(req, res, companyId)) return;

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

    // Calculate cumulative dilution
    const initialShares = rounds[0].existingShares || 0;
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
    if (!assertCompanyParam(req, res, companyId)) return;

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
    if (!assertCompanyParam(req, res, companyId)) return;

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
    if (!assertCompanyParam(req, res, companyId)) return;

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
    if (!assertCompanyParam(req, res, companyId)) return;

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
    if (!assertCompanyParam(req, res, companyId)) return;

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
