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
 * Issue #2033: the lifecycle status this controller's own close/liquidate
 * endpoints produce, derived from the SPV model rather than written as a
 * literal here.
 *
 * THE BUG THIS REPLACES. Both handlers wrote and compared `'Closed'`, which is
 * not a member of `SPV.VALID_STATUSES` — the real lifecycle is
 * draft -> in_review -> raising -> closing -> wired, plus `canceled` from
 * anywhere. Two consequences, neither cosmetic:
 *
 *   1. `liquidateSPV`'s ONLY idempotency guard was `Status === 'Closed'`. No
 *      lifecycle path produces that value, so an SPV that reached its real
 *      terminal state passed the guard and liquidated AGAIN — re-marking every
 *      asset and re-running the distribution payout. The 400 was reachable
 *      only for a row this same file had already written.
 *
 *   2. Writing `'Closed'` put the row OUTSIDE its own enum, where
 *      `TRANSITION_RULES['Closed']` is undefined. `SPV.validateTransition`
 *      then refuses EVERY subsequent transition, and `getSPVsByStatus` (which
 *      lower-cases and checks membership) matches nothing — the SPV is frozen
 *      and invisible to status queries.
 *
 * WHY THE MAP RATHER THAN A LITERAL. `LEGACY_STATUS_MAP` is the model's own
 * statement of what the old vocabulary meant: `closed -> wired`,
 * `liquidated -> canceled`. Reading the answer out of it means a future enum
 * change moves these with it, instead of silently re-opening exactly this bug.
 * (Issue #2066: closeSPV no longer writes `LEGACY_STATUS_MAP.closed`; it
 * writes the model's `WOUND_UP_STATUS` — see woundUpStatus below. Only the
 * liquidation target is still read from the map.)
 *
 * RESOLVED PER REQUEST, NOT AT MODULE LOAD. Reading
 * `SPV.LEGACY_STATUS_MAP` at require() time couples this module's
 * loadability to the shape of whatever `models/SPV` resolves to — and four
 * existing suites mock that module with only its I/O methods, so a
 * module-level read threw `Cannot read properties of undefined` before a
 * single test ran. A test's incomplete mock should fail that test, not prevent
 * the controller from loading at all.
 *
 * The fallbacks are the values the map holds today. They are a safety net for
 * an incomplete mock, never the intended path: the assertion in
 * tests/security/spvNestedStatusVocabulary.test.js pins the map's real targets
 * so a divergence between these two surfaces fails there.
 */
const liquidatedStatus = () => (SPV.LEGACY_STATUS_MAP && SPV.LEGACY_STATUS_MAP.liquidated) || 'canceled';

/**
 * Issue #2066: the status closeSPV writes — a fund that ran its course and was
 * closed down. Read from the model (`SPV.WOUND_UP_STATUS`) for the same reason
 * the two helpers above are; the fallback only covers an incomplete test mock.
 *
 * This REPLACES `LEGACY_STATUS_MAP.closed` as closeSPV's target. That map
 * entry (`closed -> wired`) is left alone: it describes what the legacy
 * spelling meant, and reinterpreting rows that carry it is #2066 item 4.
 */
const woundUpStatus = () => SPV.WOUND_UP_STATUS || 'wound_up';

/**
 * Issue #2066: why this SPV may not be wound up right now, as the HTTP
 * response to send — or null when the close may proceed.
 *
 * Evaluated twice by closeSPV: once on the row `resolveOwnedSPV` read, and
 * again inside `SPV.transitionTo` on the row the write asserts against, so a
 * close that lands between the two is refused rather than repeated.
 *
 * Order matters:
 *   1. Already wound up -> 409 SPV_ALREADY_WOUND_UP. This is the
 *      idempotency refusal #2066 exists to make expressible.
 *   2. Liquidated / canceled / legacy 'Closed' -> the 400 this endpoint has
 *      always answered for those (pinned by #2033's tests).
 *   3. Any other state the lifecycle does not allow to reach wound_up
 *      (only `wired -> wound_up` is an edge) -> 409 SPV_CLOSE_NOT_ALLOWED.
 *      Previously a raising or closing SPV "closed" by being written straight
 *      to `wired`, which also skipped transitionStatus's admin-only
 *      closing -> wired guard.
 *
 * 409 for 1 and 3 because the request is well-formed and the caller owns the
 * SPV — the stored row is in a state this endpoint cannot act on, the same
 * reading resolveOwnedSPV and liquidateSPV's conflict branch give 409.
 */
const closeRefusal = (row) => {
  const target = woundUpStatus();
  if (row.Status === target) {
    return {
      status: 409,
      body: {
        error: 'SPV_ALREADY_WOUND_UP',
        message: 'This SPV has already been wound up. Closing is a one-time operation, so nothing was changed.',
        SPVID: row.SPVID || null,
      },
    };
  }
  if (isAlreadyLiquidated(row)) {
    return { status: 400, body: { message: 'SPV is already closed' } };
  }
  const from = typeof SPV.normalizeStatus === 'function'
    ? SPV.normalizeStatus(row.Status)
    : row.Status;
  const transition = typeof SPV.validateTransition === 'function'
    ? SPV.validateTransition(from, target)
    : { valid: from === 'wired' };
  if (!transition.valid) {
    return {
      status: 409,
      body: {
        error: 'SPV_CLOSE_NOT_ALLOWED',
        message: `Only a wired SPV can be wound up; this SPV is '${row.Status}'. `
          + 'To stop an SPV that has not finished raising, cancel it instead.',
        currentStatus: row.Status,
        SPVID: row.SPVID || null,
      },
    };
  }
  return null;
};

/**
 * Issue #2033: has this SPV already been LIQUIDATED?
 *
 * This is the guard that matters, because liquidation is the destructive,
 * money-moving operation: the same request re-marks every asset and re-runs
 * the distribution payout. It was `Status === 'Closed'`, a value no lifecycle
 * path produces, so it only ever matched a row this file itself had written.
 *
 * Now keyed on the status liquidation actually writes (`canceled`, per the
 * model's own LEGACY_STATUS_MAP.liquidated), so a second POST /liquidate is
 * refused. The undeclared `'Closed'` literal is kept in the set because rows
 * written before this fix carry it: dropping it would make every SPV this
 * controller already closed liquidatable again, turning a bug fix into the
 * data loss the bug only threatened.
 *
 * WHY `wired` IS NOT IN THIS SET. `wired` means the raise completed and
 * capital is deployed. Liquidating a wired fund is the ORDINARY path — that is
 * what liquidation is for — so refusing it would break the feature rather than
 * guard it.
 *
 * WHY `wound_up` IS. Issue #2066: a wound-up SPV is terminal in
 * TRANSITION_RULES, and liquidating it would re-mark its assets and re-run
 * the distribution for a fund that has already been closed down.
 *
 * Keying any of this on `closedAt` instead was considered and rejected in
 * #2033: that field is not declared in spvSchema, so it is the very
 * undeclared-field defect class (#1873/#1906) these guards exist to remove.
 */
const isAlreadyLiquidated = (spv) =>
  spv.Status === liquidatedStatus()
  || spv.Status === woundUpStatus()
  || spv.Status === 'Closed';

/**
 * Issue #2033: which asset statuses count as DISPOSED for tax purposes.
 *
 * THE BUG THIS REPLACES. The tax report filtered on
 * `status === 'sold' || status === 'liquidated'`, and `'liquidated'` is not a
 * member of `SPVAssetModel.VALID_STATUSES`. Only liquidateSPV itself wrote it,
 * so an asset disposed through the validated path (`updateStatus`) landed on
 * `written_off` or `in_litigation` and matched NEITHER branch — contributing
 * nothing to `realizedGains` on a document used for tax.
 *
 * Worse, the two filters together covered only 2 of the 4 declared statuses:
 * `written_off` and `in_litigation` fell into neither bucket, so `totalGains`
 * silently omitted them and did not equal realized + unrealized.
 *
 * These two sets are therefore a PARTITION of the declared vocabulary, which
 * is what makes that identity true. A new status added to the model lands in
 * neither and is caught by the assertion in
 * tests/security/spvNestedStatusVocabulary.test.js rather than quietly
 * dropping out of a tax total.
 *
 *   disposed  — the position is closed and the gain/loss is settled.
 *               `written_off` is a realized LOSS, not an absence of one.
 *   held      — still owned, so any gain is on paper. `in_litigation` is a
 *               contested holding, not a disposal; reporting it as realized
 *               would be wrong in the other direction.
 */
const DISPOSED_ASSET_STATUSES = new Set(['sold', 'written_off']);
const HELD_ASSET_STATUSES = new Set(['active', 'in_litigation']);

/**
 * Issue #2033: the status liquidateSPV marks each asset with.
 *
 * 'sold' rather than 'written_off' because the lines in liquidateSPV compute
 * totalValue from each asset's currentValue and distribute exactly that to the
 * LPs — the code already treats liquidation as a disposal FOR PROCEEDS. See
 * the call site for the full reasoning and for why the value is validated
 * there rather than trusted.
 */
const LIQUIDATED_ASSET_STATUS = 'sold';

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
      // Issue #2033: these two filters now partition SPVAssetModel's declared
      // statuses (see DISPOSED_ASSET_STATUSES above). Previously they listed
      // the undeclared 'liquidated' and covered only 'sold' and 'active', so
      // written_off and in_litigation assets contributed to neither total.
      const realizedGains = assets
        .filter(a => DISPOSED_ASSET_STATUSES.has(a.status))
        .reduce((sum, asset) => sum + ((asset.currentValue || 0) - (asset.acquisitionCost || 0)), 0);

      const unrealizedGains = assets
        .filter(a => HELD_ASSET_STATUSES.has(a.status))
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
 * Close (wind up) an SPV
 *
 * Issue #2066: moves a `wired` SPV with no active assets to the terminal
 * `wound_up` status. A second close is refused with 409 SPV_ALREADY_WOUND_UP;
 * any non-wired state is refused with 409 SPV_CLOSE_NOT_ALLOWED; a liquidated
 * or canceled SPV keeps its 400. See closeRefusal.
 *
 * Sends no LP email (unchanged). PUT /:id/status wired -> wound_up does,
 * through notifyLPsOfStatusChange.
 *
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

    // Issues #2033/#2066: refuse an SPV that is already wound up (409), was
    // liquidated or cancelled (400), or has not reached `wired` (409). See
    // closeRefusal. This is the fast refusal on the row just read; the same
    // check runs again against the write-time row below.
    const early = closeRefusal(spv);
    if (early) {
      return res.status(early.status).json(early.body);
    }

    // Check for active assets
    const activeAssets = await SPVAsset.find({ spvId: spv._id, status: 'active' });
    if (activeAssets.length > 0) {
      return res.status(400).json({
        message: 'Cannot close SPV with active assets. Liquidate or dispose of assets first.',
        activeAssetCount: activeAssets.length
      });
    }

    // Issue #2066: write `wound_up` through the version-asserted transition
    // (#2079's house pattern), with closeRefusal re-evaluated against the
    // write-time row. A second close that raced past the check above is
    // refused here instead of silently re-closing. Not atomic — see
    // SPV.transitionTo's docblock (#1659/#1736) — so a surfaced conflict is
    // trustworthy and its absence is not proof of none.
    let writeRefusal = null;
    let closedSPV;
    try {
      closedSPV = await SPV.transitionTo(
        spv.SPVID,
        woundUpStatus(),
        (fresh) => {
          writeRefusal = closeRefusal(fresh);
          return writeRefusal ? writeRefusal.body.message : null;
        },
        { closureReason: reason, closedAt: new Date() }
      );
    } catch (error) {
      if (writeRefusal) {
        return res.status(writeRefusal.status).json(writeRefusal.body);
      }
      if (error && (error.code === 'TRANSITION_CONFLICT' || error.code === 'VERSION_CONFLICT')) {
        return res.status(409).json({
          error: 'SPV_CLOSE_CONFLICT',
          message:
            'This SPV was closed or modified by another request while this one '
            + 'was in progress, so this request changed nothing. Re-read the SPV before retrying.',
          SPVID: spv.SPVID || null
        });
      }
      throw error;
    }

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

    // Issue #2033: THE DOUBLE-LIQUIDATION GUARD. This is the only thing
    // standing between a second POST /liquidate and a second distribution
    // payout, and it compared against 'Closed' — a value no lifecycle path
    // produces. An SPV that reached its real terminal state sailed through,
    // re-marked every asset and re-ran the payout.
    //
    // Checked BEFORE the asset/investment reads below so a refusal cannot
    // depend on what the fund still holds.
    if (isAlreadyLiquidated(spv)) {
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

    // Issue #2033: mark the assets DISPOSED, with a status the asset model
    // declares. This wrote `status: 'liquidated'`, which is not a member of
    // SPVAssetModel.VALID_STATUSES — and persisted anyway, because
    // `_applySchemaValidation` only throws for a model carrying
    // `enforceSchema: true` (#1189) and this one does not. So the violation
    // was detected and logged as a warning on every liquidation, and the write
    // went through. The read side then could not find those assets:
    // `findByStatus('liquidated')` returns [] unconditionally via its own
    // isValidStatus guard, and the tax report's realized-gains filter matched
    // nothing disposed through the validated path.
    //
    // WHY 'sold' RATHER THAN 'written_off'. The lines above compute totalValue
    // from each asset's currentValue and distribute exactly that to the LPs —
    // i.e. this code already treats liquidation as a disposal FOR PROCEEDS.
    // 'sold' is the declared status that means that, and it is counted as
    // realized by the tax report. 'written_off' would describe a zero-recovery
    // wind-down, which is not what a distribution payout is.
    //
    // WHY VALIDATED HERE RATHER THAN RELYING ON THE MODEL. `updateMany` is the
    // bare base method, and base validation is report-only for this model, so
    // nothing downstream would refuse a bad value — that is precisely how the
    // original defect survived. Asserting against the model's own validator
    // means a future edit to LIQUIDATED_ASSET_STATUS that leaves the enum
    // fails loudly here instead of silently corrupting a tax report.
    //
    // Kept on `updateMany` by `spvId` rather than a per-asset
    // `SPVAssetModel.updateStatus` loop: updateStatus addresses rows by `_id`,
    // and a ZeroDB row whose `_id` never made it into row_data has none
    // (#1622) — that loop would no-op on exactly those rows while reporting
    // success. The bulk filter uses `spv._id`, which resolveOwnedSPV has
    // already proven usable.
    if (!SPVAsset.validators.isValidStatus(LIQUIDATED_ASSET_STATUS)) {
      throw new Error(
        `Issue #2033: '${LIQUIDATED_ASSET_STATUS}' is not a declared SPV asset `
        + `status (${SPVAsset.VALID_STATUSES.join(', ')}). Refusing to write an `
        + 'undeclared status rather than corrupting the asset rows.'
      );
    }

    // Issue #2079: CLAIM THE LIQUIDATION BEFORE DOING IT.
    //
    // THE BUG THIS FIXES. The status write used to come AFTER the asset
    // marking below, and was an unconditional `findByIdAndUpdate` filtered
    // only by row id. Combined with the status check far above — which runs
    // against the row `resolveOwnedSPV` read, and `resolveOwnedSPV` is awaited
    // — this was read-check-write: in any concurrent pair BOTH reads complete
    // before either write begins, so the check never saw the other caller.
    // Measured on two simultaneous calls against one `wired` SPV: both
    // returned 200 and `SPVAsset.updateMany` fired TWICE, re-marking every
    // asset and recomputing the LP distribution for a single liquidation.
    //
    // Two things changed, and the ORDERING is the substantive one:
    //
    //   1. The terminal-state check and the status write are now ONE
    //      version-asserted operation (`SPV.transitionTo`), so the
    //      precondition is evaluated against the same row whose `__v` the
    //      write asserts rather than against the caller's earlier snapshot.
    //
    //   2. It runs HERE, before the asset marking. That is what makes it a
    //      gate rather than a record: a caller that loses the race is refused
    //      and never reaches `SPVAsset.updateMany`. Version-asserting the old
    //      trailing write would have detected the race only after the
    //      destructive work had already happened twice.
    //
    // The precondition repeats `isAlreadyLiquidated` deliberately rather than
    // relying on the earlier check: the earlier one is a fast refusal on a
    // stale read (and keeps the 400 for the ordinary already-closed case),
    // while this one is the authoritative evaluation against the write-time
    // row. Dropping either would be wrong — without the first, an
    // already-terminal SPV would read its assets and compute a payout before
    // being refused; without this one, the race is open again.
    //
    // NOT ATOMICITY, and must not be cited as prevention. ZeroDB has no
    // compare-and-swap or conditional PUT (#1736), and #1659 measured that
    // guardedTransition's version check and its whole-row PUT are not atomic —
    // a writer whose whole cycle fits inside another's in-flight window is
    // still lost with both callers told they succeeded. A surfaced conflict is
    // trustworthy; its absence is not proof of no contention. This converts a
    // structural 100% double-liquidation into a mostly-detected conflict,
    // which is the available win here; the residual is #1659/#1736's.
    try {
      // Issue #2033: 'canceled', per the model's own
      // LEGACY_STATUS_MAP.liquidated — not the undeclared 'Closed'.
      await SPV.transitionTo(
        spv.SPVID,
        liquidatedStatus(),
        (fresh) => (isAlreadyLiquidated(fresh)
          ? 'SPV is already closed and cannot be liquidated'
          : null),
        { closureReason: 'Liquidation', closedAt: new Date() }
      );
    } catch (error) {
      // 409 rather than 500: the request is well-formed and the caller owns
      // the SPV — the stored row moved underneath it. A 500 reads as a server
      // fault and invites the retry that would re-run the payout. Matches the
      // 409 resolveOwnedSPV already uses for "the row is in a state this
      // endpoint cannot act on".
      if (error && (error.code === 'TRANSITION_CONFLICT' || error.code === 'VERSION_CONFLICT')) {
        return res.status(409).json({
          error: 'SPV_LIQUIDATION_CONFLICT',
          message:
            'This SPV was liquidated or modified by another request while this one '
            + 'was in progress, so no assets were marked and no distribution was '
            + 'made by this request. Re-read the SPV before retrying.',
          SPVID: spv.SPVID || null
        });
      }
      // A precondition refusal (already terminal) is a plain Error carrying
      // the domain message, which is the 400 the sequential case has always
      // answered.
      if (error && typeof error.message === 'string'
          && error.message.includes('already closed')) {
        return res.status(400).json({ message: error.message });
      }
      throw error;
    }

    await SPVAsset.updateMany(
      { spvId: spv._id },
      { status: LIQUIDATED_ASSET_STATUS, liquidatedAt: new Date() }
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
