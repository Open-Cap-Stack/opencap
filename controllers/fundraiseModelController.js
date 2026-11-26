/**
 * Fundraise Model Controller
 * Issue #195: Interactive Fundraising Modeling Engine
 *
 * API controller for managing fundraising models including:
 * - CRUD operations
 * - Dilution calculations
 * - Pro-forma cap table generation
 * - Scenario management
 * - Waterfall analysis integration
 * - Export functionality
 */

const FundraisingModel = require('../models/FundraisingModel');
const ModelScenario = require('../models/ModelScenario');
const DilutionCalculationService = require('../services/dilutionCalculationService');
const {
    isCompanyScopeSatisfied,
    resolveTargetCompanyId,
    stripTenancyFields
} = require('../middleware/companyScope');
// #1268: `exportModel`'s CSV branch had no escaping of any kind, so a
// stakeholder-settable `name` beginning with `=`/`+`/`-`/`@` was written
// verbatim into the download and parsed as a formula on open.
const { csvRow } = require('../utils/csvSafe');

/**
 * Verify that the model belongs to the requesting user's company.
 * Returns true if access is denied (caller should return early).
 *
 * Issue #984: this was a local reimplementation of the shared company check,
 * and it carried TWO defects the shared helper does not have. The condition was
 *
 *     if (model.companyId && req.user?.companyId && model.companyId !== ...)
 *
 * so it allowed the request through whenever the model's companyId was falsy
 * (the #970 bug), AND whenever the CALLER had no company scope at all — a
 * scopeless token skipped the comparison entirely rather than being refused.
 * This file was not in #984's original list; it was found by grepping for the
 * pattern rather than the named files.
 *
 * Note the inverted return convention: true means DENIED here.
 */
function isDeniedAccess(model, req, res) {
    if (!isCompanyScopeSatisfied(model, req.user)) {
        res.status(403).json({
            success: false,
            error: 'Access denied: model belongs to another company'
        });
        return true;
    }
    return false;
}

/**
 * Create a new fundraising model
 */
exports.createModel = async (req, res) => {
    try {
        const { name, modelType, baseCapTable, financing } = req.body;

        // Issue #1041: companyId came from the request body, so a caller could
        // create a fundraise model inside another company. Resolved
        // server-side; validation below still runs first, so a malformed body
        // reports as malformed. The `companyId` name is kept in the error text
        // because the field remains part of the documented contract for
        // platform callers, who may legitimately target a company.
        const companyId = resolveTargetCompanyId(req);

        // Validate required fields
        if (!name || !modelType) {
            return res.status(400).json({
                success: false,
                error: 'Missing required fields: companyId, name, and modelType are required'
            });
        }

        if (!baseCapTable || !financing) {
            return res.status(400).json({
                success: false,
                error: 'Both baseCapTable and financing are required'
            });
        }

        if (!companyId) {
            return res.status(403).json({
                success: false,
                error: 'Access denied: no company scope'
            });
        }

        // Validate numeric fields
        if (financing.amount < 0) {
            return res.status(400).json({
                success: false,
                error: 'Investment amount cannot be negative'
            });
        }

        // Issue #1041: `...req.body` spread the client's companyId straight
        // back in, DEFEATING the server-side resolution above. Resolving the
        // company and then spreading the request over it is worse than not
        // resolving at all, because the handler then reads as fixed. The
        // resolved value is applied AFTER the spread so it wins, and the
        // internal row keys are stripped so a writable identity cannot make one
        // row impersonate another.
        //
        // My own first version of this fix had exactly that bug. The regression
        // test caught it — which is the argument for asserting the value passed
        // to create() rather than only the handler's status code.
        const modelData = {
            ...req.body,
            companyId,
            createdBy: req.user.userId
        };
        delete modelData._id;
        delete modelData.row_id;

        const savedModel = await FundraisingModel.create(modelData);
        res.status(201).json({
            success: true,
            data: savedModel
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};

/**
 * Get model by ID
 */
exports.getModel = async (req, res) => {
    try {
        const model = await FundraisingModel.findOne({ modelId: req.params.id });

        if (!model) {
            return res.status(404).json({
                success: false,
                error: 'Fundraising model not found'
            });
        }

        if (isDeniedAccess(model, req, res)) return;

        res.status(200).json({
            success: true,
            data: model
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};

/**
 * Get all models with optional filters
 */
exports.getModels = async (req, res) => {
    try {
        const { status, modelType } = req.query;
        const query = {};

        // A falsy companyId must mean "return nothing" — leaving it off the
        // query returned every company's fundraise models (#854).
        // Issue #1041: this was `req.query.companyId || req.user?.companyId`,
        // so a client-supplied company was consulted FIRST with no role check
        // — any caller could read another company's fundraising models by
        // naming it. #950's sweep removed the falsy-fallback half (an absent
        // company no longer returns everything) and left the override half,
        // which reads as fixed because a comment explains the other one.
        //
        // resolveTargetCompanyId honours a client value for platform tiers
        // only and pins everyone else to their JWT company.
        const scopedCompanyId = resolveTargetCompanyId(req);
        if (!scopedCompanyId) return res.status(200).json([]);
        query.companyId = scopedCompanyId;
        if (status) query.status = status;
        if (modelType) query.modelType = modelType;

        const models = await FundraisingModel.find(query, {
            sort: { createdAt: -1 }
        });

        res.status(200).json({
            success: true,
            data: models,
            count: models.length
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};

/**
 * Update model configuration
 */
exports.updateModel = async (req, res) => {
    try {
        const model = await FundraisingModel.findOne({ modelId: req.params.id });

        if (!model) {
            return res.status(404).json({
                success: false,
                error: 'Fundraising model not found'
            });
        }

        if (isDeniedAccess(model, req, res)) return;

        // Prevent updates to finalized models
        if (model.status === 'finalized') {
            return res.status(400).json({
                success: false,
                error: 'Cannot update finalized model'
            });
        }

        // Issue #1199: the spread below put the caller's raw body into the
        // write, so a caller with legitimate access to their OWN model could
        // reassign it to another company — exfiltration by donation rather
        // than by reading.
        //
        // isDeniedAccess above was never the gap and is not broken. It answers
        // "may you write this record" — yes — and never "may you change which
        // company owns it", which is the question the write actually poses.
        //
        // The strip list below is what made that hard to see: someone
        // enumerated three fields a caller must not rewrite and omitted the
        // tenancy field, so the code reads as considered rather than
        // incomplete. stripTenancyFields covers all six spellings in
        // COMPANY_ID_ALIASES; an inline `delete updateData.companyId` would
        // leave the other five writable, and ZeroDB accepts whichever one the
        // model reads. Platform roles are exempt by design — super_admin may
        // genuinely move a record between tenants.
        const updateData = {
            ...stripTenancyFields(req.body, req.user),
            status: 'draft', // Reset to draft when configuration changes
            updatedBy: req.user.userId
        };

        // Don't allow status or audit field changes through this endpoint
        delete updateData.createdBy;
        delete updateData.createdAt;
        delete updateData.modelId;

        const result = await FundraisingModel.updateOne(
            { modelId: req.params.id },
            { $set: updateData }
        );

        if (result.modifiedCount === 0) {
            return res.status(409).json({
                success: false,
                error: 'Model was not modified. Possible concurrent update conflict.'
            });
        }

        const updatedModel = await FundraisingModel.findOne({ modelId: req.params.id });

        res.status(200).json({
            success: true,
            data: updatedModel
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};

/**
 * Calculate dilution and pro-forma cap table for a model
 */
exports.calculateModel = async (req, res) => {
    try {
        const model = await FundraisingModel.findOne({ modelId: req.params.id });

        if (!model) {
            return res.status(404).json({
                success: false,
                error: 'Fundraising model not found'
            });
        }

        if (isDeniedAccess(model, req, res)) return;

        // Calculate pro-forma cap table
        const proFormaCapTable = DilutionCalculationService.calculateProFormaCapTable(
            model.baseCapTable,
            model.financing
        );

        // Calculate dilution
        const dilutionAnalysis = DilutionCalculationService.calculateDilution(
            model.baseCapTable,
            proFormaCapTable
        );

        // Calculate valuation metrics
        const valuationMetrics = DilutionCalculationService.calculateValuationMetrics(
            proFormaCapTable
        );

        // Update model with results
        const updateData = {
            proFormaCapTable,
            dilutionAnalysis,
            valuationMetrics,
            status: 'calculated',
            calculatedAt: new Date().toISOString(),
            updatedBy: req.user.userId
        };

        await FundraisingModel.updateOne(
            { modelId: req.params.id },
            { $set: updateData }
        );

        const updatedModel = await FundraisingModel.findOne({ modelId: req.params.id });

        res.status(200).json({
            success: true,
            data: updatedModel
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};

/**
 * Calculate waterfall distribution for exit scenario
 */
exports.calculateWaterfall = async (req, res) => {
    try {
        const model = await FundraisingModel.findOne({ modelId: req.params.id });

        if (!model) {
            return res.status(404).json({
                success: false,
                error: 'Fundraising model not found'
            });
        }

        if (isDeniedAccess(model, req, res)) return;

        if (model.status !== 'calculated' && model.status !== 'finalized') {
            return res.status(400).json({
                success: false,
                error: 'Model must be calculated before waterfall analysis'
            });
        }

        const { exitValuation, transactionCosts = 0, escrowAmount = 0, debtPayoff = 0 } = req.body;

        if (!exitValuation || exitValuation <= 0) {
            return res.status(400).json({
                success: false,
                error: 'Valid exit valuation is required'
            });
        }

        const waterfallResult = DilutionCalculationService.calculateWaterfallWithNewRound(
            model.proFormaCapTable,
            exitValuation,
            { transactionCosts, escrowAmount, debtPayoff }
        );

        res.status(200).json({
            success: true,
            data: waterfallResult
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};

/**
 * Add a new scenario to a model
 */
exports.addScenario = async (req, res) => {
    try {
        const model = await FundraisingModel.findOne({ modelId: req.params.id });

        if (!model) {
            return res.status(404).json({
                success: false,
                error: 'Fundraising model not found'
            });
        }

        if (isDeniedAccess(model, req, res)) return;

        const { name, description, scenarioType, financingOverrides } = req.body;

        if (!name) {
            return res.status(400).json({
                success: false,
                error: 'Scenario name is required'
            });
        }

        const scenarioData = {
            modelId: model.modelId,
            companyId: model.companyId,
            name,
            description,
            scenarioType: scenarioType || 'custom',
            financingOverrides: financingOverrides || {},
            createdBy: req.user.userId
        };

        const scenario = await ModelScenario.create(scenarioData);

        // Add scenario to model's scenario list
        const scenarios = model.scenarios || [];
        scenarios.push(scenario.scenarioId);
        await FundraisingModel.updateOne(
            { modelId: model.modelId },
            { $set: { scenarios, updatedBy: req.user.userId } }
        );

        res.status(201).json({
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
 * Get a specific scenario
 */
exports.getScenario = async (req, res) => {
    try {
        const scenario = await ModelScenario.findOne({ scenarioId: req.params.scenarioId });

        if (!scenario) {
            return res.status(404).json({
                success: false,
                error: 'Scenario not found'
            });
        }

        // Issue #984: same shared decision as isDeniedAccess above; the old
        // inline form allowed both a falsy scenario companyId and a scopeless
        // caller straight through.
        if (!isCompanyScopeSatisfied(scenario, req.user)) {
            return res.status(403).json({
                success: false,
                error: 'Access denied: scenario belongs to another company'
            });
        }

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
 * Get pro-forma cap table
 */
exports.getProFormaCapTable = async (req, res) => {
    try {
        const model = await FundraisingModel.findOne({ modelId: req.params.id });

        if (!model) {
            return res.status(404).json({
                success: false,
                error: 'Fundraising model not found'
            });
        }

        if (isDeniedAccess(model, req, res)) return;

        if (model.status === 'draft') {
            return res.status(400).json({
                success: false,
                error: 'Model must be calculated before viewing pro-forma cap table'
            });
        }

        res.status(200).json({
            success: true,
            data: model.proFormaCapTable
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};

/**
 * Export model results
 */
exports.exportModel = async (req, res) => {
    try {
        const model = await FundraisingModel.findOne({ modelId: req.params.id });

        if (!model) {
            return res.status(404).json({
                success: false,
                error: 'Fundraising model not found'
            });
        }

        if (isDeniedAccess(model, req, res)) return;

        const format = req.query.format || 'json';

        if (format === 'csv') {
            // Generate CSV
            const csvLines = ['Name,Shares,Ownership %,Value,Dilution'];

            if (model.proFormaCapTable && model.proFormaCapTable.stakeholders) {
                for (const stakeholder of model.proFormaCapTable.stakeholders) {
                    csvLines.push(csvRow([
                        stakeholder.name || stakeholder.stakeholderId,
                        stakeholder.shares || 0,
                        (stakeholder.ownershipPercentage || 0).toFixed(2),
                        stakeholder.value || 0,
                        (stakeholder.dilution || 0).toFixed(2)
                    ]));
                }
            }

            // Add summary
            csvLines.push('');
            csvLines.push('Summary');
            csvLines.push(`Total Shares,${model.proFormaCapTable?.totalShares || 0}`);
            csvLines.push(`Post-Money Valuation,${model.proFormaCapTable?.postMoneyValuation || 0}`);
            csvLines.push(`Average Dilution,${model.dilutionAnalysis?.averageDilution || 0}%`);

            const csv = csvLines.join('\n');
            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', `attachment; filename=fundraising-model-${model.modelId}.csv`);
            return res.status(200).send(csv);
        }

        // Default to JSON export
        const exportData = {
            modelId: model.modelId,
            companyId: model.companyId,
            name: model.name,
            modelType: model.modelType,
            baseCapTable: model.baseCapTable,
            financing: model.financing,
            proFormaCapTable: model.proFormaCapTable,
            dilutionAnalysis: model.dilutionAnalysis,
            valuationMetrics: model.valuationMetrics,
            status: model.status,
            calculatedAt: model.calculatedAt,
            exportedAt: new Date().toISOString()
        };

        res.status(200).json({
            success: true,
            data: exportData
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};

/**
 * Delete a fundraising model
 */
exports.deleteModel = async (req, res) => {
    try {
        const model = await FundraisingModel.findOne({ modelId: req.params.id });

        if (!model) {
            return res.status(404).json({
                success: false,
                error: 'Fundraising model not found'
            });
        }

        if (isDeniedAccess(model, req, res)) return;

        // Prevent deletion of finalized models
        if (model.status === 'finalized') {
            return res.status(400).json({
                success: false,
                error: 'Cannot delete finalized model'
            });
        }

        // Delete associated scenarios first
        await ModelScenario.deleteMany({ modelId: req.params.id });

        // Delete the model
        await FundraisingModel.deleteOne({ modelId: req.params.id });

        res.status(200).json({
            success: true,
            message: 'Fundraising model and associated scenarios deleted successfully'
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};

/**
 * Finalize a model (prevent further changes)
 */
exports.finalizeModel = async (req, res) => {
    try {
        const model = await FundraisingModel.findOne({ modelId: req.params.id });

        if (!model) {
            return res.status(404).json({
                success: false,
                error: 'Fundraising model not found'
            });
        }

        if (isDeniedAccess(model, req, res)) return;

        if (model.status !== 'calculated') {
            return res.status(400).json({
                success: false,
                error: 'Model must be calculated before finalizing'
            });
        }

        const finalizedModel = await FundraisingModel.finalize(req.params.id, req.user.userId);

        res.status(200).json({
            success: true,
            data: finalizedModel
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};

/**
 * Clone a model for scenario comparison
 */
exports.cloneModel = async (req, res) => {
    try {
        const sourceModel = await FundraisingModel.findOne({ modelId: req.params.id });

        if (!sourceModel) {
            return res.status(404).json({
                success: false,
                error: 'Source model not found'
            });
        }

        if (isDeniedAccess(sourceModel, req, res)) return;

        const { name, description, financing } = req.body;

        const clonedModel = await FundraisingModel.clone(
            req.params.id,
            { name, description, financing },
            req.user.userId
        );

        res.status(201).json({
            success: true,
            data: clonedModel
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
 */
exports.compareScenarios = async (req, res) => {
    try {
        const { scenarioIds } = req.body;

        if (!scenarioIds || scenarioIds.length < 2) {
            return res.status(400).json({
                success: false,
                error: 'At least 2 scenario IDs are required for comparison'
            });
        }

        // Issue #1041: this took a LIST of scenario ids and fetched each by id
        // with no company check — the same plural-key shape as #1019's
        // batchGetMetrics, where the shared gate reads only a singular
        // `companyId` and therefore sees nothing to compare. An attacker's
        // realistic payload hides a foreign id behind a legitimate one, so a
        // naive "does the list contain anything of mine" check would pass;
        // EVERY id must belong to the caller.
        //
        // Refusing the whole request rather than silently dropping foreign
        // ids: a comparison built from a quietly-reduced set would present a
        // misleading result as a complete one.
        const scenarios = [];
        for (const scenarioId of scenarioIds) {
            const scenario = await ModelScenario.findOne({ scenarioId });
            if (scenario) {
                if (!isCompanyScopeSatisfied(scenario, req.user)) {
                    return res.status(403).json({
                        success: false,
                        error: 'Access denied: scenario belongs to another company'
                    });
                }
                scenarios.push(scenario);
            }
        }

        if (scenarios.length < 2) {
            return res.status(400).json({
                success: false,
                error: 'Could not find enough valid scenarios for comparison'
            });
        }

        // Generate comparison report
        const comparisonReport = DilutionCalculationService.generateComparisonReport(scenarios);

        res.status(200).json({
            success: true,
            data: comparisonReport
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
};
