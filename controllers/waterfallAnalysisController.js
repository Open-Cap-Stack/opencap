/**
 * Waterfall Analysis Controller
 * Issue #56: Create waterfall analysis engine
 *
 * API controller for managing waterfall analyses including:
 * - CRUD operations
 * - Running waterfall calculations
 * - Comparing scenarios
 * - Exporting results
 * - Visualization data
 */
const databaseAdapter = require('../services/databaseAdapter');
const WaterfallAnalysisService = require('../services/waterfallAnalysisService');
const { v4: uuidv4 } = require('uuid');
// #1268: this controller's CSV export had no escaping of any kind, so a share
// class name beginning with `=`/`+`/`-`/`@` was written straight into the
// downloaded file and parsed as a formula by the spreadsheet that opened it.
const { csvRow } = require('../utils/csvSafe');
// Issue #1898: the shared numeric coercion (#1784).
const { numericField } = require('../utils/numericField');
// Issues #910/#1053: the shared tenancy helpers, rather than a comparison
// re-derived here. #984 documents that re-deriving it per controller is exactly
// how these holes keep reopening — a local copy misses the next fix (e.g. #970's
// deny-when-indeterminable, #1007's platform-vs-admin split).
const {
  assertCompanyOwnership,
  resolveTargetCompanyId,
  stripTenancyFields,
  isCompanyScopeSatisfied
} = require('../middleware/companyScope');

/**
 * Issues #910/#1053: load a waterfall analysis and authorize it in one step.
 *
 * This controller was role-gated at the router
 * (`hasRole(['super_admin','admin','founder','manager'])`) and had NO company
 * comparison in any of its eleven handlers. Role is not tenancy: a `founder` at
 * company A satisfied every route guard and then read, ran, edited, cloned,
 * exported, finalized, archived or deleted company B's analyses by id.
 *
 * A waterfall analysis models who gets paid what at an exit — liquidation
 * preferences, participation caps, seniority ranks, per-share-class proceeds.
 * `exportResults` hands the whole record over, `companyId` included, as JSON or
 * CSV.
 *
 * Returns null after responding, so every call site is `if (!x) return;` and
 * authorization happens BEFORE the operation rather than alongside it. The
 * previous shape — operate, then maybe check — would have left a 403 returned
 * after the delete had already run.
 *
 * @param {Object} req
 * @param {Object} res
 * @returns {Promise<Object|null>} the authorized analysis, or null (response sent)
 */
const resolveOwnedAnalysis = async (req, res) => {
  const analysis = await databaseAdapter.findById('WaterfallAnalysis', req.params.id);
  if (!analysis) {
    res.status(404).json({ message: 'Waterfall analysis not found' });
    return null;
  }
  // assertCompanyOwnership sends its own 403/404 and covers the platform-role
  // bypass (#1007) and the deny-on-indeterminable-tenancy rule (#970).
  if (!assertCompanyOwnership(req, res, analysis)) return null;
  return analysis;
};

/**
 * Create a new waterfall analysis
 */
exports.createAnalysis = async (req, res) => {
  try {
    const { exitValuation, exitType } = req.body;

    // Issues #910/#1053, write side: `companyId` used to come straight from
    // `req.body` and be written verbatim, so a caller could create an analysis
    // INSIDE another company. Planting is worse than reading — the row then
    // legitimately belongs to the victim's tenant, passes every later ownership
    // check, and appears in their exit modelling as though they had made it.
    //
    // The company is now resolved server-side. `resolveTargetCompanyId` returns
    // the caller's JWT company for every non-platform role (so a body value is
    // ignored outright, not merely deprioritised) and honours an explicitly
    // named company for platform roles only, which keeps super_admin
    // administration working.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      // #970: a caller with no determinable company scope is refused rather
      // than allowed to create an untenanted row that nobody can reach.
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    if (exitValuation === undefined || !exitType) {
      return res.status(400).json({
        error: 'Missing required fields: companyId, exitValuation, and exitType are required'
      });
    }

    const analysisData = {
      // Issue #1203-style scrub: the spread is stripped of every tenancy alias
      // before the resolved company is pinned on top, so no spelling of
      // companyId in the body can survive. Pinning without stripping leaves
      // the aliases (`company_id`, `company`, ...) that resourceCompanyId reads.
      ...stripTenancyFields(req.body, req.user),
      companyId,
      analysisId: req.body.analysisId || `WF-${uuidv4().slice(0, 8).toUpperCase()}`,
      status: 'draft'
    };

    // Calculate net proceeds
    analysisData.netProceeds = exitValuation -
      (analysisData.transactionCosts || 0) -
      (analysisData.escrowAmount || 0) -
      (analysisData.debtPayoff || 0);

    const savedAnalysis = await databaseAdapter.create('WaterfallAnalysis', analysisData);
    res.status(201).json(savedAnalysis);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get analysis by ID
 */
exports.getAnalysis = async (req, res) => {
  try {
    // Issues #910/#1053: was an unguarded findById on req.params.id.
    const analysis = await resolveOwnedAnalysis(req, res);
    if (!analysis) return undefined;
    res.status(200).json(analysis);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get all analyses with optional filters
 */
exports.getAnalyses = async (req, res) => {
  try {
    const { exitType, status, comparisonGroupId } = req.query;

    // Issues #910/#1053: the query was built from `req.query` alone, so
    // OMITTING companyId listed every company's exit models, and supplying a
    // foreign one listed that company's. The scope is now resolved server-side
    // and always applied.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      // #970: no determinable scope means no rows, not all rows. Answered as an
      // empty list rather than a 403 so a scopeless caller cannot distinguish
      // "no access" from "nothing exists".
      return res.status(200).json([]);
    }

    const query = { companyId };
    if (exitType) query.exitType = exitType;
    if (status) query.status = status;
    if (comparisonGroupId) query.comparisonGroupId = comparisonGroupId;

    const analyses = await databaseAdapter.find('WaterfallAnalysis', query);
    res.status(200).json(analyses);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Run waterfall calculation on an analysis
 */
exports.runAnalysis = async (req, res) => {
  try {
    // Issues #910/#1053: running a waterfall writes results, shareClassResults
    // and summary onto the row, so this is a mutation on whoever's analysis the
    // id resolves to — authorized before any of it happens.
    const analysis = await resolveOwnedAnalysis(req, res);
    if (!analysis) return undefined;

    // Normalize share classes — UI sends { name, shareClassName, preferenceAmount }
    // but the service expects shareClassId, originalInvestment, and preferenceType
    //
    // Issue #1518: `liquidationPreference` is a MULTIPLE, so it belongs in
    // `liquidationMultiple` and NEVER in `originalInvestment`.
    //
    // It used to be the last fallback of the `originalInvestment` chain, which
    // got both halves wrong for a ShareClass-shaped entry: the multiple was
    // spent as dollars (`waterfallAnalysisService` computes preference as
    // `investment * liquidationMultiple`, so a 2x preference became a **$2**
    // investment) AND the real multiple was then discarded, because
    // `liquidationMultiple` fell back to 1 with nothing else carrying it.
    //
    // Measured on $2M raised at $2.00/share with a 2x senior preference against
    // a $3M exit: the preferred should take the whole $3M (their claim is $4M),
    // but was paid $600,000 of conversion pro-rata while **$2.4M that is not
    // theirs went to common**, and the summary reported an effective exit
    // multiple of 300,000.
    //
    // That the field is a multiple is not a judgement call —
    // `models/ShareClass.js:271` is the authoritative computation and only
    // type-checks one way:
    //     preferenceAmount = pricePerShare * liquidationPreference * totalShares
    // Corroborated by ShareClass.js:43's own doc comment ("Multiple (e.g., 1x,
    // 2x)"), FundraisingModel's `default: 1`,
    // PreferredTerms.liquidationPreferenceMultiple, ocfExportService emitting
    // `liquidation_preference_multiple`, dilutionCalculationService.js:111
    // assigning it to `liquidationMultiple`, and the MCP
    // `create_share_class` tool describing it to the model as "Liquidation
    // preference multiplier (e.g. 1 for 1x)".
    //
    // `preferenceAmount` stays in the `originalInvestment` chain: that one IS a
    // dollar amount, and is what commit 997f1bec added this normalizer for.
    // When no dollar figure is available at all, 0 is correct — the service
    // then derives the investment from `totalShares * pricePerShare` itself,
    // and inventing a $2 basis from a 2x preference is strictly worse than
    // admitting there is none.
    const normalizedShareClasses = (analysis.shareClasses || []).map((sc, i) => ({
      shareClassId: sc.shareClassId || sc.name || `class-${i}`,
      name: sc.name || sc.shareClassName || `Class ${i + 1}`,
      shareClassName: sc.shareClassName || sc.name || `Class ${i + 1}`,
      // Standard VC preferred is 1x non-participating; 'common' only when preference is 0
      preferenceType: sc.preferenceType || (
        (sc.preferenceAmount > 0 || sc.liquidationPreference > 0) ? 'non_participating' : 'common'
      ),
      originalInvestment: sc.originalInvestment || sc.preferenceAmount || 0,
      // An explicit `liquidationMultiple` still wins, so a caller already
      // speaking the service's own vocabulary is unaffected by this change.
      liquidationMultiple: sc.liquidationMultiple || sc.liquidationPreference || 1,
      seniorityRank: sc.seniorityRank || (i + 1),
      totalShares: sc.totalShares || sc.shares || 0,
      pricePerShare: sc.pricePerShare || 0,
      participatingPreferred: sc.participatingPreferred || false,
      participationCap: sc.participationCap || 0,
    }));

    // Run the waterfall calculation
    const result = WaterfallAnalysisService.calculateWaterfall({
      ...analysis,
      shareClasses: normalizedShareClasses,
    });

    // Update the analysis with results
    const updateData = {
      results: result.results || [],
      shareClassResults: result.shareClassResults,
      summary: result.summary,
      status: 'calculated',
      calculatedAt: new Date()
    };

    const updatedAnalysis = await databaseAdapter.findByIdAndUpdate(
      'WaterfallAnalysis',
      req.params.id,
      updateData,
      { new: true }
    );

    res.status(200).json(updatedAnalysis);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update analysis configuration
 */
exports.updateAnalysis = async (req, res) => {
  try {
    // Issues #910/#1053: this wrote with NO read of its own in the common case
    // — the `existing` lookup only happened when a proceeds field changed — so
    // there was nothing to authorize against at all on most requests.
    const existing = await resolveOwnedAnalysis(req, res);
    if (!existing) return undefined;

    const updateData = {
      // Tenancy stripped from the payload: the ownership check above answers
      // "may this caller edit this analysis?", not "may they change which
      // company owns it?". A companyId in the PUT body used to flow straight
      // through, letting a legitimate owner reassign an exit model — and the
      // move is self-legitimising, since afterwards every ownership comparison
      // agrees the new company owns it.
      ...stripTenancyFields(req.body, req.user),
      status: 'draft' // Reset to draft when configuration changes
    };

    // Recalculate net proceeds if relevant fields changed. Uses the row already
    // read and authorized above rather than reading again — a second read could
    // resolve to a different row than the one just checked.
    if (req.body.exitValuation !== undefined ||
        req.body.transactionCosts !== undefined ||
        req.body.escrowAmount !== undefined ||
        req.body.debtPayoff !== undefined) {
      const exitVal = req.body.exitValuation ?? existing.exitValuation;
      const transCosts = req.body.transactionCosts ?? existing.transactionCosts ?? 0;
      const escrow = req.body.escrowAmount ?? existing.escrowAmount ?? 0;
      const debt = req.body.debtPayoff ?? existing.debtPayoff ?? 0;
      updateData.netProceeds = exitVal - transCosts - escrow - debt;
    }

    const analysis = await databaseAdapter.findByIdAndUpdate(
      'WaterfallAnalysis',
      req.params.id,
      updateData,
      { new: true }
    );

    if (!analysis) {
      return res.status(404).json({ message: 'Waterfall analysis not found' });
    }

    res.status(200).json(analysis);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Delete an analysis
 */
exports.deleteAnalysis = async (req, res) => {
  try {
    // Issues #910/#1053: this DELETED first and had no check at any point — an
    // unguarded findByIdAndDelete on the raw request id. Authorization has to
    // precede an irreversible operation; a 403 returned after the row is gone
    // is not a fix.
    const owned = await resolveOwnedAnalysis(req, res);
    if (!owned) return undefined;

    const analysis = await databaseAdapter.findByIdAndDelete('WaterfallAnalysis', req.params.id);
    if (!analysis) {
      return res.status(404).json({ message: 'Waterfall analysis not found' });
    }
    res.status(200).json({ message: 'Waterfall analysis deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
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
        error: 'At least 2 scenario IDs are required for comparison'
      });
    }

    // Issue #910: THE CLEANEST EXFILTRATION PRIMITIVE IN THIS CONTROLLER, and
    // the reason that issue singles this handler out.
    //
    // The ids arrive in the POST BODY and the query was
    // `{ _id: { $in: scenarioIds } }` with no company filter, so ONE request
    // returned MANY foreign analyses at once — complete with their exit
    // valuations and per-share-class proceeds.
    //
    // The global verifyCompanyAccess gate cannot backstop this one: it reads a
    // companyId from the body/params/query, and there is no companyId anywhere
    // in this request for it to find. The route-level `hasRole` gate passes any
    // founder. So this check is the only control, not defence-in-depth.
    const callerCompanyId = resolveTargetCompanyId(req);
    if (!callerCompanyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    // Scoped in the QUERY, so foreign rows are never loaded into this process
    // rather than loaded and then filtered.
    const analyses = await databaseAdapter.find('WaterfallAnalysis', {
      _id: { $in: scenarioIds },
      companyId: callerCompanyId
    });

    // Belt-and-braces post-filter through the shared predicate. ZeroDB's
    // filtering has repeatedly proved looser than it looks — #979 had to add a
    // post-filter for exact matching at the shared choke point — and the cost
    // of a redundant check here is nil against the cost of leaking an exit
    // model. Uses isCompanyScopeSatisfied rather than a bare `===` so the
    // platform-role and alias rules stay consistent with every other check.
    const ownedAnalyses = (analyses || []).filter(
      (a) => isCompanyScopeSatisfied(a, req.user)
    );

    if (ownedAnalyses.length < 2) {
      // Partial ownership must not grant the whole comparison: an attacker who
      // owns one scenario could otherwise pair it with a victim's and read it
      // back in the response. Indistinguishable from "not found", so foreign
      // ids cannot be enumerated through this path.
      return res.status(400).json({
        error: 'Could not find enough valid scenarios for comparison'
      });
    }

    // Run comparison
    // Issue #910: the OWNED set, not the raw query result. Comparing `analyses`
    // here would have put the foreign rows straight back into the response and
    // undone the filter above.
    const comparison = WaterfallAnalysisService.compareScenarios(ownedAnalyses);

    // Calculate comparison metrics
    //
    // Issue #1898: `avgExitValuation` was
    // `reduce((sum, c) => sum + c.exitValuation, 0) / n` over a field that
    // arrives from ZeroDB as a string (#1220; `exitValuation` is declared
    // `type: 'number'` at models/WaterfallAnalysis.js:31, and #1189 means the
    // declaration is not enforced). Measured pre-fix on three stored scenarios
    // at $50M / $20M / $100M, true average $56.67M:
    //
    //   minExitValuation   20000000               correct (Math.* coerces)
    //   maxExitValuation  100000000               correct
    //   avgExitValuation   1.6666666733333334e+24 wrong by 2.9e16
    //
    // The real fix is in the producer — `compareScenarios` now coerces, so
    // every consumer of that shape is correct by construction rather than each
    // one remembering. These `numericField` calls are therefore REDUNDANT
    // today, and deliberately kept for two reasons:
    //
    //   1. #1811's ledger reports THIS line, and it keys on the operand at the
    //      accumulation. A producer-side fix leaves the entry listed and the
    //      count unchanged, so the guard cannot distinguish "fixed upstream"
    //      from "not fixed" — it would have kept reporting a resolved site
    //      indefinitely. Coercing here resolves the entry truthfully instead
    //      of excusing it in DELIBERATE, whose staleness check only verifies
    //      the FILE still exists, not the line, so a line-keyed exception here
    //      would quietly rot the moment this file shifted.
    //   2. `comparison` is a service return value, so this handler does not
    //      own its types. Not trusting a caller's shape is what stopped the
    //      dilution family (#1859) recurring at each new entry point.
    const exitValuations = comparison.map(c => numericField(c.exitValuation, 0));
    const comparisonMetrics = {
      minExitValuation: Math.min(...exitValuations),
      maxExitValuation: Math.max(...exitValuations),
      avgExitValuation: exitValuations.reduce((sum, v) => sum + v, 0) / exitValuations.length
    };

    res.status(200).json({
      comparison,
      metrics: comparisonMetrics
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get visualization data for charts
 */
exports.getVisualizationData = async (req, res) => {
  try {
    // Issues #910/#1053: chart data is the same exit model in a different
    // shape, so this was a second read path onto the identical records.
    const analysis = await resolveOwnedAnalysis(req, res);
    if (!analysis) return undefined;

    const options = {
      includeSensitivity: req.query.includeSensitivity === 'true'
    };

    const chartData = WaterfallAnalysisService.generateWaterfallChart(analysis, options);

    res.status(200).json(chartData);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Export analysis results
 */
exports.exportResults = async (req, res) => {
  try {
    // Issues #910/#1053: the highest-value read in this controller — it returns
    // the whole record including companyId, exit valuation and the full
    // per-share-class results, in JSON or CSV. The check sits ahead of the
    // format branch deliberately: guarding only the JSON path would have left
    // `?format=csv` wide open, and the CSV branch answers through res.send
    // rather than res.json, so it would not have looked like a leak.
    const analysis = await resolveOwnedAnalysis(req, res);
    if (!analysis) return undefined;

    const format = req.query.format || 'json';

    if (format === 'csv') {
      // Generate CSV
      const csvLines = ['Share Class,Total Shares,Preference Amount,Participation Amount,Total Proceeds,Percentage of Exit'];

      if (analysis.shareClassResults) {
        for (const result of analysis.shareClassResults) {
          csvLines.push(csvRow([
            result.shareClassName || result.shareClassId,
            result.totalShares || 0,
            result.preferenceAmount || 0,
            result.participationAmount || 0,
            result.totalProceeds || 0,
            (result.percentageOfExit || 0).toFixed(2)
          ]));
        }
      }

      // Add summary
      csvLines.push('');
      csvLines.push('Summary');
      if (analysis.summary) {
        csvLines.push(`Total Distributed,${analysis.summary.totalDistributed || 0}`);
        csvLines.push(`Total to Preferred,${analysis.summary.totalToPreferred || 0}`);
        csvLines.push(`Total to Common,${analysis.summary.totalToCommon || 0}`);
        csvLines.push(`Effective Exit Multiple,${(analysis.summary.effectiveExitMultiple || 0).toFixed(2)}x`);
      }

      const csv = csvLines.join('\n');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename=waterfall-analysis-${analysis.analysisId || analysis._id}.csv`);
      return res.status(200).send(csv);
    }

    // Default to JSON export
    const exportData = {
      analysisId: analysis.analysisId,
      companyId: analysis.companyId,
      scenarioName: analysis.scenarioName,
      exitValuation: analysis.exitValuation,
      exitType: analysis.exitType,
      netProceeds: analysis.netProceeds,
      shareClassResults: analysis.shareClassResults,
      summary: analysis.summary,
      calculatedAt: analysis.calculatedAt,
      exportedAt: new Date().toISOString()
    };

    res.status(200).json(exportData);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Clone an existing analysis
 */
exports.cloneAnalysis = async (req, res) => {
  try {
    // Issues #910/#1053: this was both a read AND a write hole. Unauthorized,
    // it copied another company's exit model — share classes, preferences,
    // seniority and all — into a new row, and `cloneData.companyId` carried the
    // SOURCE company over, so the copy landed in the victim's tenant too. The
    // ownership check makes both halves moot: the source must be the caller's,
    // so inheriting its companyId is now correct rather than a leak.
    const sourceAnalysis = await resolveOwnedAnalysis(req, res);
    if (!sourceAnalysis) return undefined;

    // Create clone data (exclude _id and timestamps)
    const cloneData = {
      companyId: sourceAnalysis.companyId,
      exitValuation: sourceAnalysis.exitValuation,
      exitType: sourceAnalysis.exitType,
      transactionCosts: sourceAnalysis.transactionCosts,
      escrowAmount: sourceAnalysis.escrowAmount,
      debtPayoff: sourceAnalysis.debtPayoff,
      netProceeds: sourceAnalysis.netProceeds,
      shareClasses: sourceAnalysis.shareClasses,
      scenarioName: req.body.scenarioName || `Copy of ${sourceAnalysis.scenarioName || 'Untitled'}`,
      scenarioDescription: req.body.scenarioDescription || sourceAnalysis.scenarioDescription,
      analysisId: `WF-${uuidv4().slice(0, 8).toUpperCase()}`,
      status: 'draft',
      comparisonGroupId: sourceAnalysis.comparisonGroupId || sourceAnalysis._id
    };

    const clonedAnalysis = await databaseAdapter.create('WaterfallAnalysis', cloneData);
    res.status(201).json(clonedAnalysis);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Finalize an analysis (mark as final, prevent further changes)
 */
exports.finalizeAnalysis = async (req, res) => {
  try {
    // Issues #910/#1053: finalizing is meant to make an analysis immutable, so
    // doing it to another company's row locks a record its owner can no longer
    // change.
    const analysis = await resolveOwnedAnalysis(req, res);
    if (!analysis) return undefined;

    if (analysis.status !== 'calculated') {
      return res.status(400).json({
        error: 'Analysis must be calculated before finalizing'
      });
    }

    const updatedAnalysis = await databaseAdapter.findByIdAndUpdate(
      'WaterfallAnalysis',
      req.params.id,
      { status: 'finalized' },
      { new: true }
    );

    res.status(200).json(updatedAnalysis);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Archive an analysis
 */
exports.archiveAnalysis = async (req, res) => {
  try {
    // Issues #910/#1053: like deleteAnalysis, this wrote with NO read and so no
    // check at any point — it could archive any company's analysis out of their
    // active list.
    const owned = await resolveOwnedAnalysis(req, res);
    if (!owned) return undefined;

    const analysis = await databaseAdapter.findByIdAndUpdate(
      'WaterfallAnalysis',
      req.params.id,
      { status: 'archived' },
      { new: true }
    );

    if (!analysis) {
      return res.status(404).json({ message: 'Waterfall analysis not found' });
    }

    res.status(200).json(analysis);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
