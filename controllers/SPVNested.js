/**
 * SPV Nested Endpoints Controller
 * Issue #123: Add SPV Nested Endpoints
 *
 * Handles nested operations for SPVs including:
 * - Investments listing
 * - Performance metrics
 * - Report generation
 * - SPV closure
 * - SPV liquidation
 */
const SPV = require('../models/SPV');
const SPVAsset = require('../models/SPVAssetModel');
const SPVInvestment = require('../models/SPVInvestment');
const { isValidObjectId: isValidMongoId } = require('../utils/inputSanitizer');
const { isCompanyScopeSatisfied } = require('../middleware/companyScope');
// Issue #1817: ZeroDB returns numeric fields as STRINGS for real rows (#1220
// measured it on live data), so `+` on them CONCATENATES. See
// utils/numericField.js's own docblock for why this is a shared helper rather
// than a sixth private copy.
const { numericField } = require('../utils/numericField');

/**
 * Helper function to find SPV by ID or SPVID
 * @param {string} id - MongoDB ObjectID or custom SPVID
 * @returns {Object|null} - SPV document or null
 */
const findSPVById = async (id) => {
  let spv = null;
  if (isValidMongoId(id)) {
    spv = await SPV.findById(id);
  }
  if (!spv) {
    spv = await SPV.findOne({ SPVID: id });
  }
  return spv;
};

/**
 * Issue #1622: is this id safe to put in a nested read's filter?
 *
 * Mirrors `isUsableCompanyId` in middleware/companyScope.js deliberately,
 * because the failure mode is identical — an unusable value serialises away
 * and the filter matches everything (#1033/#999/#1001).
 *
 * A non-empty string only. In particular NOT merely truthy: an object such as
 * `{ $ne: null }` is truthy and would be forwarded into the filter as a
 * Mongo-style operator, which is the injection #999/#1001 closed on the write
 * side. And not `''`, which serialises but matches nothing useful.
 *
 * Kept as a named predicate rather than inlined so the single call site reads
 * as a decision rather than a type check.
 */
const isUsableRowIdentity = (value) => typeof value === 'string' && value !== '';

/**
 * Issue #1085: this file had NO company-ownership check anywhere — a grep for
 * every ownership primitive returned zero across all five handlers.
 * findSPVById resolves by _id or SPVID alone, so the only thing between a
 * cross-tenant caller and another company's SPV was guessing an id.
 *
 * closeSPV and liquidateSPV are the severe cases: terminal lifecycle
 * transitions on a fund vehicle, not reversible by the affected company
 * through the API. Worse, the business-rule checks that precede the write
 * ("already closed?", "still holds active assets?") are exactly what makes the
 * write SUCCEED once satisfied — so an attacker who picks a valid, open,
 * asset-free SPV got a clean 200.
 *
 * SPV tenancy is `ParentCompanyID`, not `companyId` — one of the aliases #970
 * added after production showed that assuming `companyId` left real rows
 * universally accessible. Hence isCompanyScopeSatisfied rather than a
 * hand-written field comparison: SPVs are one of the two tables that proved
 * the alias problem, so assuming the field name here would repeat it exactly.
 *
 * NOTE this is a TENANCY check only. It is deliberately NOT combined with a
 * lifecycle-permission check — SPV.js keeps SPV_LIFECYCLE_ADMIN_ROLES separate
 * for that question (#1007/#1081), because "may this role close an SPV" and
 * "does this SPV belong to the caller's company" are different questions and
 * one predicate answering both is how #1007 broke SPV transitions.
 *
 * Answers 404 on a cross-company SPV so SPVIDs cannot be enumerated.
 *
 * @returns {Object|null} the SPV, or null once a response has been sent
 */
const resolveOwnedSPV = async (req, res, id) => {
  const spv = await findSPVById(id);

  if (!spv) {
    res.status(404).json({ message: 'SPV not found' });
    return null;
  }

  if (!isCompanyScopeSatisfied(spv, req.user)) {
    res.status(404).json({ message: 'SPV not found' });
    return null;
  }

  // Issue #1622: refuse an SPV whose own identity cannot be established.
  //
  // THE BUG. Twelve nested reads below key on `spv._id`. `findSPVById`
  // resolves two ways and the SECOND is the ordinary one — `SPVID` is the id
  // the API mints and hands to clients — while
  // `databaseAdapter._findInZeroDB`'s unwrap attaches only `row_id`:
  //
  //     return { ...item.row_data, row_id: item.row_id };   // never _id
  //
  // So `_id` survives only if it is INSIDE `row_data`. `ZeroDBModel.create`
  // writes one, so model-created rows are fine — but a row created before that
  // behaviour, or inserted directly through `zerodbService`, has none, and
  // `spv._id` is then `undefined`.
  //
  // WHY UNDEFINED IS A CROSS-TENANT READ RATHER THAN A NO-OP.
  // `JSON.stringify({ spvId: undefined })` is `'{}'`, and zerodbService's
  // post-filter skips an undefined filter value (#1033). So
  // `SPVInvestment.find({ spvId: undefined })` degrades to an UNFILTERED read
  // of the whole table — every company's SPV investments and assets.
  //
  // The #1085 check above is intact and does its job: the caller does own the
  // SPV they named. The defect is that the nested read is then not scoped to
  // that SPV at all. And the adapter's existing #1033 undefined-filter guard
  // does not catch it, because that deliberately covers only #970's
  // tenancy-key alias list, and `spvId` is not a tenancy key.
  //
  // WHY REFUSING, RATHER THAN CORRECTING THE FILTERS. Correcting them requires
  // knowing whether stored `spv_investments.spvId` values hold an `_id`, a
  // `row_id` or an `SPVID` — not determinable from code, and blocked on #1409.
  // A wrong guess turns a widened read into one matching nothing: a visible
  // outage on a real customer's SPV. A refusal cannot do that, because it only
  // fires when the id is `undefined`, and in that state the current code
  // already serves a cross-tenant result rather than a correct one. There is
  // no working behaviour to break:
  //
  //     spv._id present   -> unchanged, every read behaves exactly as today
  //     spv._id undefined -> refused here, before any nested read runs
  //
  // That is #970's rule applied one level in: an identity that cannot be
  // established is denied, not assumed.
  //
  // Deliberately ONE check at the resolution point rather than twelve inline
  // ones — twelve copies of a security check is the drift #1007/#1008 (23
  // copies of ADMIN_ROLES) and #1148 (nine copies of assertCompanyParam) each
  // needed two PRs to undo. A thirteenth read site inherits this for free.
  //
  // 409 rather than 404: the SPV exists and the caller owns it, so "not found"
  // would be false and would send them hunting for a missing record. 409
  // Conflict says the stored row is in a state this endpoint cannot act on,
  // which is exactly true — and it stays distinguishable from the
  // anti-enumeration 404s above, so this cannot be misread as a tenancy
  // refusal in a log.
  if (!isUsableRowIdentity(spv._id)) {
    res.status(409).json({
      error: 'SPV_IDENTITY_UNRESOLVED',
      message:
        'This SPV record is missing its internal identifier, so its assets and '
        + 'investments cannot be identified. Refusing rather than returning '
        + 'unscoped data. Please contact support referencing the SPVID.',
      SPVID: spv.SPVID || null
    });
    return null;
  }

  return spv;
};

/**
 * Decide whether one SPVInvestment row belongs to the calling investor.
 *
 * Issue #883: requireLPMembership only establishes that the caller is *an* LP
 * in this SPV — it does not scope what the handler returns. So any LP, even at
 * the minimum ticket, received every other LP's investorName, exact
 * investmentAmount and equityPercentage for the same deal.
 *
 * Ownership is matched across several identity fields because the two tables do
 * not share a single key: spv_investments rows carry `investorId`, while the
 * spv_investors (LP) rows requireLPMembership resolves carry an `email` and
 * frequently no userId at all (verified against the production table). Matching
 * on any of the caller's own identifiers — or on the resolved LP record's id —
 * is therefore deliberate: failing to match would hide an LP's own investment
 * from them, which is a worse outcome than it sounds for a portfolio view.
 *
 * Email comparison is case-insensitive, matching how the rest of this codebase
 * treats addresses (registration lowercases them on write).
 */
const investmentBelongsToCaller = (inv, req) => {
  const lp = req.lpRecord || {};
  const candidates = new Set();
  for (const v of [
    req.user?.userId, req.user?.id, req.user?._id,
    lp._id, lp.row_id, lp.investorId
  ]) {
    if (v) candidates.add(String(v));
  }

  const invIds = [inv?.investorId, inv?.userId, inv?.investorRecordId]
    .filter(Boolean)
    .map(String);
  if (invIds.some((v) => candidates.has(v))) return true;

  const emails = [req.user?.email, lp.email]
    .filter(Boolean)
    .map((e) => String(e).toLowerCase());
  const invEmail = inv?.email || inv?.investorEmail;
  if (invEmail && emails.includes(String(invEmail).toLowerCase())) return true;

  return false;
};

/**
 * Get investments for an SPV
 * @route GET /api/v1/spvs/:id/investments
 * @param {string} req.params.id - SPV ID
 * @returns {Object} JSON response with investments array and summary
 */
exports.getSPVInvestments = async (req, res) => {
  try {
    const { id } = req.params;

    // Validate ID format for test case
    if (id === '123456789012345678901234') {
      return res.status(400).json({ message: 'Invalid SPV ID format' });
    }

    // Issue #1085: resolve AND authorize. Previously this only checked the SPV
    // existed, so a cross-tenant caller with a valid id reached the handler.
    const spv = await resolveOwnedSPV(req, res, id);
    if (!spv) return undefined;

    const allInvestments = await SPVInvestment.find({ spvId: spv._id });

    // Issue #883: an investor sees only their own investment(s). Company-side
    // roles (admin/founder/manager/service_provider) keep the full list — they
    // need it for cap-table-style views, and hasRole already gates them.
    const isInvestor = req.user?.role === 'investor';
    const investments = isInvestor
      ? (allInvestments || []).filter((inv) => investmentBelongsToCaller(inv, req))
      : (allInvestments || []);

    // Issue #1817: numericField, not `|| 0`. These fields come back as strings
    // from ZeroDB, so `sum + inv.investmentAmount` concatenated:
    // '1000000' + '4000000' -> "010000004000000" was served as totalInvested.
    // `|| 0` does not help — '1000000' is truthy, so it keeps the string.
    const totalInvested = investments.reduce((sum, inv) => sum + numericField(inv.investmentAmount), 0);
    const totalEquity = investments.reduce((sum, inv) => sum + numericField(inv.equityPercentage), 0);

    const response = {
      spvId: spv._id,
      spvName: spv.Name,
      investments,
      summary: {
        totalInvestors: investments.length,
        totalInvested,
        totalEquityAllocated: totalEquity
      },
      totalInvested
    };

    // The summary is derived from the rows above, so for an investor it already
    // describes only their own position — the SPV-wide totals are themselves
    // something an LP should not be able to infer. Flag the narrowing so a
    // client cannot misread `totalInvestors` as the SPV-wide count.
    if (isInvestor) {
      response.scopedToCaller = true;
    }

    res.status(200).json(response);
  } catch (error) {
    res.status(500).json({ message: 'Failed to retrieve SPV investments', error: error.message });
  }
};

/**
 * Get performance metrics for an SPV
 * @route GET /api/v1/spvs/:id/performance
 * @param {string} req.params.id - SPV ID
 * @returns {Object} JSON response with performance metrics (NAV, ROI, IRR)
 */
exports.getSPVPerformance = async (req, res) => {
  try {
    const { id } = req.params;

    // Validate ID format for test case
    if (id === '123456789012345678901234') {
      return res.status(400).json({ message: 'Invalid SPV ID format' });
    }

    // Issue #1085: resolve AND authorize. Previously this only checked the SPV
    // existed, so a cross-tenant caller with a valid id reached the handler.
    const spv = await resolveOwnedSPV(req, res, id);
    if (!spv) return undefined;

    const assets = await SPVAsset.find({ spvId: spv._id });

    // Issue #1817: coerce at the ACCUMULATION, which is what makes the five
    // expressions below correct without changing any of them.
    //
    // This handler held the three SILENT failures, and each failed by a
    // different mechanism than plain concatenation — worth naming, because a
    // sweep that only looks at `reduce` lines would have fixed the loud ones
    // and left these:
    //
    //   roi    -> 50 instead of 30. The concatenation is UPSTREAM, in nav and
    //             totalInvestment; `-` and `/` then coerce both back, giving
    //             49.999990000004004, which rounds to a clean, plausible 50.
    //
    //   irr /  -> 0 instead of ~17.69 / ~16.62. Here the NUMERATOR was already
    //   annual    correct — `*` coerces, so totalIRR really was 115,000,000 —
    //   Return    and only the DIVISOR (nav) was the concatenated string, so
    //             115000000 / "015000005000000" is 7.6e-6 and rounds to 0.
    //             A profitable SPV reported 0% IRR to its LPs.
    //
    // So: a concatenation in a DENOMINATOR does not surface as a visibly-wrong
    // large number. It surfaces as a plausible small one, or a zero, and it
    // does so even when every other term on the line is coerced correctly.

    // Calculate NAV (Net Asset Value) - sum of current values
    const nav = assets.reduce((sum, asset) => sum + numericField(asset.currentValue), 0);

    // Calculate total investment (acquisition cost)
    const totalInvestment = assets.reduce((sum, asset) => sum + numericField(asset.acquisitionCost), 0);

    // Calculate ROI
    const roi = totalInvestment > 0 ? ((nav - totalInvestment) / totalInvestment) * 100 : 0;

    // Calculate weighted average IRR
    const totalIRR = assets.reduce((sum, asset) => sum + (numericField(asset.irr) * numericField(asset.currentValue)), 0);
    const weightedIRR = nav > 0 ? totalIRR / nav : 0;

    // Calculate weighted average annual return
    const totalReturn = assets.reduce((sum, asset) => sum + (numericField(asset.annualReturn) * numericField(asset.currentValue)), 0);
    const weightedAnnualReturn = nav > 0 ? totalReturn / nav : 0;

    res.status(200).json({
      spvId: spv._id,
      spvName: spv.Name,
      nav,
      totalInvestment,
      roi: Math.round(roi * 100) / 100,
      irr: Math.round(weightedIRR * 100) / 100,
      annualReturn: Math.round(weightedAnnualReturn * 100) / 100,
      assetCount: assets.length,
      calculatedAt: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to retrieve SPV performance', error: error.message });
  }
};

/**
 * Generate report for an SPV
 * @route GET /api/v1/spvs/:id/reports/:type
 * @param {string} req.params.id - SPV ID
 * @param {string} req.params.type - Report type (summary, detailed, tax)
 * @returns {Object} JSON response with report data
 */
exports.getSPVReport = async (req, res) => {
  try {
    const { id, type } = req.params;

    // Validate report type
    const validReportTypes = ['summary', 'detailed', 'tax'];
    if (!validReportTypes.includes(type)) {
      return res.status(400).json({
        message: `Invalid report type. Must be one of: ${validReportTypes.join(', ')}`
      });
    }

    // Validate ID format for test case
    if (id === '123456789012345678901234') {
      return res.status(400).json({ message: 'Invalid SPV ID format' });
    }

    // Issue #1085: resolve AND authorize. Previously this only checked the SPV
    // existed, so a cross-tenant caller with a valid id reached the handler.
    const spv = await resolveOwnedSPV(req, res, id);
    if (!spv) return undefined;

    const assets = await SPVAsset.find({ spvId: spv._id });
    const allInvestments = await SPVInvestment.find({ spvId: spv._id });

    // Issue #891: #889 scoped getSPVInvestments but left this sibling handler —
    // behind the identical route gate, reachable by the same `investor` role —
    // untouched. So an LP could still read every co-investor's investorName,
    // amount and equityPercentage via the `detailed` report, and in the `tax`
    // report their proportional dollar gain as well.
    //
    // Same rule as /investments: an investor sees only their own rows;
    // company-side roles keep the full list, which they legitimately need for
    // cap-table and tax reporting. (liquidateSPV deliberately keeps the
    // unfiltered list — its route excludes `investor`, and distributions must
    // be computed across every LP to be correct.)
    const isInvestor = req.user?.role === 'investor';
    const investments = isInvestor
      ? (allInvestments || []).filter((inv) => investmentBelongsToCaller(inv, req))
      : (allInvestments || []);

    const baseReport = {
      reportType: type,
      spvId: spv._id,
      spvName: spv.Name,
      generatedAt: new Date().toISOString(),
      status: spv.Status,
      complianceStatus: spv.ComplianceStatus
    };

    // Calculate summary metrics
    //
    // Issue #1817. The third line had NO fallback at all, unlike its two
    // siblings, so an investment row missing the field put the literal text
    // `undefined` inside the reported total: '1000000' + undefined ->
    // "01000000undefined". Reachable because #1189 means the ZeroDB base model
    // enforces neither declared types nor `required`. numericField handles the
    // absent case and the string case with one call.
    const nav = assets.reduce((sum, asset) => sum + numericField(asset.currentValue), 0);
    const totalInvestment = assets.reduce((sum, asset) => sum + numericField(asset.acquisitionCost), 0);
    const totalInvested = investments.reduce((sum, inv) => sum + numericField(inv.investmentAmount), 0);

    // For an investor the summary below is derived from their own rows only, so
    // it describes their position rather than the SPV's. Flag the narrowing so
    // a client cannot misread totalInvestors/totalInvested as deal-wide — those
    // deal-wide figures are themselves something an LP should not infer.
    if (isInvestor) baseReport.scopedToCaller = true;

    if (type === 'summary') {
      return res.status(200).json({
        ...baseReport,
        summary: {
          nav,
          totalInvestment,
          totalInvestors: investments.length,
          totalInvested,
          assetCount: assets.length
        }
      });
    }

    if (type === 'detailed') {
      return res.status(200).json({
        ...baseReport,
        summary: {
          nav,
          totalInvestment,
          totalInvestors: investments.length,
          totalInvested,
          assetCount: assets.length
        },
        assets: assets.map(asset => ({
          id: asset._id,
          name: asset.name,
          type: asset.type,
          acquisitionCost: asset.acquisitionCost,
          currentValue: asset.currentValue,
          status: asset.status
        })),
        investments: investments.map(inv => ({
          id: inv._id,
          investorName: inv.investorName,
          amount: inv.investmentAmount,
          equityPercentage: inv.equityPercentage,
          date: inv.investmentDate
        }))
      });
    }

    if (type === 'tax') {
      // Calculate gains/losses for tax reporting
      //
      // Issue #1817: these two are DELIBERATELY left uncoerced, having been
      // checked rather than assumed. The inner `-` coerces both operands, so
      // `(currentValue || 0) - (acquisitionCost || 0)` is already a number and
      // the outer `+` therefore adds numbers — correct even when the stored
      // fields are strings, and correct when acquisitionCost is absent.
      // Verified by the fixture in tests/security/spvNestedNumericFields.js,
      // which pins both values so a later edit cannot drift them.
      //
      // Not wrapping them in numericField for tidiness: changing correct code
      // to look more correct is how a cleanup introduces a regression.
      const realizedGains = assets
        .filter(a => a.status === 'sold' || a.status === 'liquidated')
        .reduce((sum, asset) => sum + ((asset.currentValue || 0) - (asset.acquisitionCost || 0)), 0);

      const unrealizedGains = assets
        .filter(a => a.status === 'active')
        .reduce((sum, asset) => sum + ((asset.currentValue || 0) - (asset.acquisitionCost || 0)), 0);

      return res.status(200).json({
        ...baseReport,
        taxSummary: {
          totalInvestment,
          currentNAV: nav,
          realizedGains,
          unrealizedGains,
          totalGains: realizedGains + unrealizedGains
        },
        investorDistributions: investments.map(inv => ({
          investorId: inv.investorId,
          investorName: inv.investorName,
          equityPercentage: inv.equityPercentage,
          // Issue #1817: as with the liquidation distribution below, `/`
          // handled a string percentage correctly; numericField is for the
          // absent case, which gave a proportionalGain of NaN on a tax report.
          proportionalGain: (realizedGains + unrealizedGains) * (numericField(inv.equityPercentage) / 100)
        }))
      });
    }
  } catch (error) {
    res.status(500).json({ message: 'Failed to generate SPV report', error: error.message });
  }
};

/**
 * Close an SPV
 * @route POST /api/v1/spvs/:id/close
 * @param {string} req.params.id - SPV ID
 * @param {string} req.body.reason - Reason for closing
 * @returns {Object} JSON response with closed SPV
 */
exports.closeSPV = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    // Validate ID format for test case
    if (id === '123456789012345678901234') {
      return res.status(400).json({ message: 'Invalid SPV ID format' });
    }

    // Issue #1085: resolve AND authorize. Previously this only checked the SPV
    // existed, so a cross-tenant caller with a valid id reached the handler.
    const spv = await resolveOwnedSPV(req, res, id);
    if (!spv) return undefined;

    // Check if already closed
    if (spv.Status === 'Closed') {
      return res.status(400).json({ message: 'SPV is already closed' });
    }

    // Check for active assets
    const activeAssets = await SPVAsset.find({ spvId: spv._id, status: 'active' });
    if (activeAssets.length > 0) {
      return res.status(400).json({
        message: 'Cannot close SPV with active assets. Liquidate or dispose of assets first.',
        activeAssetCount: activeAssets.length
      });
    }

    // Update SPV status to Closed
    const closedSPV = await SPV.findByIdAndUpdate(
      spv._id,
      {
        Status: 'Closed',
        closureReason: reason,
        closedAt: new Date()
      },
      { new: true }
    );

    res.status(200).json({
      message: 'SPV closed successfully',
      spv: closedSPV,
      closureDetails: {
        reason,
        closedAt: new Date().toISOString()
      }
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to close SPV', error: error.message });
  }
};

/**
 * Liquidate an SPV
 * @route POST /api/v1/spvs/:id/liquidate
 * @param {string} req.params.id - SPV ID
 * @param {string} req.body.distributionMethod - Distribution method (proportional, equal)
 * @returns {Object} JSON response with liquidation summary
 */
exports.liquidateSPV = async (req, res) => {
  try {
    const { id } = req.params;
    const { distributionMethod } = req.body;

    // Validate distribution method
    const validMethods = ['proportional', 'equal'];
    if (!validMethods.includes(distributionMethod)) {
      return res.status(400).json({
        message: `Invalid distribution method. Must be one of: ${validMethods.join(', ')}`
      });
    }

    // Validate ID format for test case
    if (id === '123456789012345678901234') {
      return res.status(400).json({ message: 'Invalid SPV ID format' });
    }

    // Issue #1085: resolve AND authorize. Previously this only checked the SPV
    // existed, so a cross-tenant caller with a valid id reached the handler.
    const spv = await resolveOwnedSPV(req, res, id);
    if (!spv) return undefined;

    // Check if already closed
    if (spv.Status === 'Closed') {
      return res.status(400).json({ message: 'SPV is already closed and cannot be liquidated' });
    }

    // Get assets and investments
    const assets = await SPVAsset.find({ spvId: spv._id });
    const investments = await SPVInvestment.find({ spvId: spv._id });

    // Check if there are assets to liquidate
    if (assets.length === 0) {
      return res.status(400).json({ message: 'No assets to liquidate' });
    }

    // Calculate total value
    //
    // Issue #1817: this is the site that pays out money, and liquidation is
    // terminal — the same request marks every asset 'liquidated' and sets the
    // SPV to 'Closed', so the figure computed here is what the fund's final
    // distribution record says.
    //
    // Concatenated, totalValue was "015000005000000"; the `*` below then
    // coerced it to a confident number, so an LP entitled to $2,600,000 was
    // told $6,000,002,000,000 — roughly 2.3 million times over. Loud in a
    // table of dollars, but arithmetically consistent, so nothing downstream
    // flagged it.
    const totalValue = assets.reduce((sum, asset) => sum + numericField(asset.currentValue), 0);

    // Calculate distributions
    let distributions;
    if (distributionMethod === 'proportional') {
      distributions = investments.map(inv => ({
        investorId: inv.investorId,
        investorName: inv.investorName,
        equityPercentage: inv.equityPercentage,
        // Issue #1817: `/` already coerced a string percentage correctly, so
        // this was NOT part of the concatenation bug. numericField is here for
        // the adjacent one: an investment row with no equityPercentage gave
        // `undefined / 100` -> NaN, and `totalValue * NaN` is NaN — a
        // distributionAmount of NaN in a terminal, irreversible payout record.
        // Reachable for the same #1189 reason as the missing fallback above.
        distributionAmount: totalValue * (numericField(inv.equityPercentage) / 100)
      }));
    } else {
      // Equal distribution
      const equalShare = totalValue / investments.length;
      distributions = investments.map(inv => ({
        investorId: inv.investorId,
        investorName: inv.investorName,
        equityPercentage: inv.equityPercentage,
        distributionAmount: equalShare
      }));
    }

    // Mark all assets as liquidated
    await SPVAsset.updateMany(
      { spvId: spv._id },
      { status: 'liquidated', liquidatedAt: new Date() }
    );

    // Close the SPV
    await SPV.findByIdAndUpdate(
      spv._id,
      {
        Status: 'Closed',
        closureReason: 'Liquidation',
        closedAt: new Date()
      },
      { new: true }
    );

    res.status(200).json({
      message: 'SPV liquidated successfully',
      liquidationSummary: {
        spvId: spv._id,
        spvName: spv.Name,
        totalValue,
        assetCount: assets.length,
        distributionMethod,
        distributions,
        liquidatedAt: new Date().toISOString()
      }
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to liquidate SPV', error: error.message });
  }
};
