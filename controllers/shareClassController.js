/**
 * ShareClass Controller - ZeroDB Migration
 * Issue #20 - Batch 3 Controllers
 * Uses DatabaseAdapter for database-agnostic operations
 */

const databaseAdapter = require('../services/databaseAdapter');
const { errorResponse } = require('../middleware/errorResponse');
const { assertCompanyOwnership, resolveTargetCompanyId, stripTenancyFields } = require('../middleware/companyScope');
// Issue #2229: emit an activity-log record on each successful cap-table
// mutation. There is no separate ShareClassCreated/Deleted activity type, so
// all three mutations use ShareClassUpdate with a changesMade string that names
// the operation. The service never throws.
const { logActivityFromReq } = require('../services/activityLogService');

const MODEL_NAME = 'ShareClass';

/**
 * Fields accepted when creating a share class.
 *
 * Single source of truth, deliberately. This was previously a hand-written
 * destructure inside createShareClass that omitted `issuedShares` and
 * `totalInvested`, so values the form submitted were silently dropped on
 * create — while updateShareClassById, which passes the whole body through,
 * persisted them correctly. That asymmetry produced quietly wrong cap table
 * data behind a 201 success response, with no error signal (#826).
 *
 * Add new fields here, not in the handler.
 */
const SHARE_CLASS_FIELDS = [
  'name', 'description', 'shareClassId', 'amountRaised', 'ownershipPercentage',
  'dilutedShares', 'authorizedShares', 'issuedShares', 'totalInvested',
  'conversionRate', 'classType', 'parValue', 'pricePerShare',
  'liquidationPreference', 'votingRights', 'antiDilutionRights',
  'conversionRatio', 'votesPerShare', 'conversionRights', 'subType',
  'antidilutionProtection', 'seniorityRank', 'pariPassuGroup',
  // Issue #1930 item 5: both are declared on models/ShareClass.js (:44, :45)
  // and read by real consumers — waterfallAnalysisController.js:230-231,
  // ocfExportService.js:155, WaterfallAllocation — but were missing here, so a
  // POST silently dropped participation terms behind a 201 while
  // updateShareClassById (which passes the whole body through) persisted them.
  // Exactly the asymmetry this list was created for in #826.
  //
  // Participation is a real liquidation term: a participating preferred class
  // whose terms were dropped on create is understated in the waterfall, the
  // OCF export, and the signed 409A PDF's cap table.
  'participatingPreferred', 'participationCap',
];

/**
 * Issue #1202: resolve a share class by the id the API hands out, exactly.
 *
 * All three by-ID handlers resolved their target like this:
 *
 *     const results = await databaseAdapter.find(MODEL_NAME, { shareClassId: req.params.id });
 *     const existing = results && results.length > 0 ? results[0] : null;
 *
 * ZeroDB SUBSTRING-matches string fields and `find()` applies no exact-match
 * post-filter (#979), so a request for `SC-1` can resolve `SC-12` — a
 * different company's share class. The ownership check then ran on the
 * wrongly-resolved row, and the write used that row's own `row_id`. So the
 * check did not fail; it PASSED, because it was validating the very row it was
 * about to clobber. The read and the write agreed perfectly, on the wrong row.
 *
 * A check that answers the wrong question is harder to spot than a missing one:
 * every handler here reads as correctly guarded, and the 403 that should have
 * fired never does.
 *
 * `equityGrantController.resolveGrantId` already post-filters for exactly this
 * reason, with a comment saying so, and `databaseAdapter._resolveById` does too
 * — naming the `TERM-2026-1` / `TERM-2026-12` collision. This file never got
 * it, which matters most here because this is the file of #818's real
 * production data-loss incident: a single delete that wiped every ShareClass
 * row for every company.
 *
 * Returns null when no row matches the id exactly, so callers can refuse rather
 * than act on a near-miss.
 */
async function resolveShareClassExactly(id) {
  if (!id) return null;

  const results = await databaseAdapter.find(MODEL_NAME, { shareClassId: id });
  // Assert the equality rather than trusting the filter (#875/#979).
  const exact = (results || []).find(r => String(r.shareClassId) === String(id));
  if (exact) return exact;

  // findById resolves _id/row_id and applies its own exact-match post-filter,
  // so it is safe to fall through to.
  return databaseAdapter.findById(MODEL_NAME, id);
}

const createShareClass = async (req, res) => {
  // Accept `type` as an alias for `classType` (frontend sends `type`)
  const body = { ...req.body };
  if (body.type && !body.classType) body.classType = body.type;

  if (!body.name) {
    return errorResponse(res, 400, 'Name is required');
  }

  const companyId = resolveTargetCompanyId(req);

  try {
    // Build the record from the shared field list rather than a hand-written
    // destructure, so a field can't silently fall out of sync between create
    // and update again (#826).
    const record = {};
    for (const field of SHARE_CLASS_FIELDS) {
      if (body[field] !== undefined) record[field] = body[field];
    }

    const shareClass = await databaseAdapter.create(MODEL_NAME, {
      ...record,
      // Also store `type` for frontend compatibility
      type: body.classType || body.type,
      ...(companyId ? { companyId } : {})
    });

    // Issue #2229: record the create on the success path only.
    const createdName = shareClass?.name || record.name;
    const createdId = shareClass?.shareClassId || shareClass?.row_id || shareClass?._id;
    await logActivityFromReq(req, {
      activityType: 'ShareClassUpdate',
      changesMade: `Created share class ${createdName || createdId || ''}`.trim(),
      relatedObjects: createdId ? [createdId] : [],
    });

    res.status(201).json({ shareClass });
  } catch (error) {
    errorResponse(res, 500, 'Error creating share class', error);
  }
};

const getAllShareClasses = async (req, res) => {
  try {
    const query = {};
    // Scope by companyId: prefer explicit query param, fall back to the
    // authenticated user's companyId so users only see their own data.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) return res.status(200).json({ shareClasses: [] });
    query.companyId = companyId;
    const shareClasses = await databaseAdapter.find(MODEL_NAME, query);
    res.status(200).json({ shareClasses });
  } catch (error) {
    errorResponse(res, 500, 'Error fetching share classes', error);
  }
};

const getShareClassById = async (req, res) => {
  try {
    // Issue #1202: exact-match resolution — see resolveShareClassExactly.
    const shareClass = await resolveShareClassExactly(req.params.id);
    if (!shareClass) {
      return errorResponse(res, 404, 'Share class not found');
    }
    if (!assertCompanyOwnership(req, res, shareClass)) return;
    res.status(200).json({ shareClass });
  } catch (error) {
    errorResponse(res, 500, 'Error fetching share class', error);
  }
};

const updateShareClassById = async (req, res) => {
  try {
    // Issue #1170: the ownership check below answers "may this caller edit this
    // share class?" — not "may this caller change which company owns it?". A
    // companyId in the PUT body used to flow straight through, letting a
    // legitimate owner reassign a share class (and with it the voting rights,
    // liquidation preference and conversion terms it defines) to another
    // company. Strip before the alias normalisation so nothing downstream can
    // reintroduce it.
    const updateBody = stripTenancyFields(req.body, req.user);
    if (updateBody.type && !updateBody.classType) updateBody.classType = updateBody.type;
    if (updateBody.classType) updateBody.type = updateBody.classType;

    // Issue #1202: exact-match resolution — see resolveShareClassExactly.
    const existing = await resolveShareClassExactly(req.params.id);
    // Issue #1202: the ownership check is now unconditional. It used to be
    // `if (existing && ...)`, with the write then falling back to
    // `: req.params.id` — so an unresolvable id reached the write with the
    // check skipped. I could not demonstrate a bypass through that today (the
    // fallback is inert because ShareClass is absent from
    // databaseAdapter._businessIdField's map, so the raw id resolves to
    // nothing), but the only thing disarming it is that absence. Adding
    // `ShareClass: 'shareClassId'` to that map is an obvious, well-intentioned
    // future change that would silently arm an unchecked write. Refusing an
    // unresolvable id costs nothing and removes the dependency.
    if (!existing) {
      return errorResponse(res, 404, 'Share class not found');
    }
    if (!assertCompanyOwnership(req, res, existing)) return;
    // ZeroDB rows never carry a real `_id` field (only `row_id` — see
    // _findInZeroDB's unwrap in databaseAdapter.js), so `existing._id` is
    // always undefined. Using it as a lookup key previously caused
    // findByIdAndUpdate to receive `undefined`, which zerodbService's
    // post-filter treats as "match every row" (issue #818).
    const lookupId = existing.row_id || existing._id;
    if (!lookupId) {
      return errorResponse(res, 404, 'Share class not found');
    }
    const updatedShareClass = await databaseAdapter.findByIdAndUpdate(MODEL_NAME, lookupId, updateBody, { new: true });
    if (!updatedShareClass) {
      return errorResponse(res, 404, 'Share class not found');
    }

    // Issue #2229: record the update on the success path only.
    const updatedName = updatedShareClass?.name || existing?.name;
    const updatedId = updatedShareClass?.shareClassId || existing?.shareClassId || lookupId;
    await logActivityFromReq(req, {
      activityType: 'ShareClassUpdate',
      changesMade: `Updated share class ${updatedName || updatedId || ''}`.trim(),
      relatedObjects: updatedId ? [updatedId] : [],
    });

    res.status(200).json({ shareClass: updatedShareClass });
  } catch (error) {
    errorResponse(res, 500, 'Error updating share class', error);
  }
};

const deleteShareClassById = async (req, res) => {
  try {
    // Issue #1202: exact-match resolution — see resolveShareClassExactly.
    // This handler is why that matters most: a request for `SC-1` resolving
    // `SC-12` meant an irreversible DELETE of another company's share class,
    // with the ownership check passing because it validated the row it was
    // about to destroy.
    const existing = await resolveShareClassExactly(req.params.id);
    // Issue #1202: unconditional, and ahead of an irreversible delete. See the
    // longer note in updateShareClassById for why the `existing &&` form was
    // removed even though its fallback is inert today.
    if (!existing) {
      return errorResponse(res, 404, 'Share class not found');
    }
    if (!assertCompanyOwnership(req, res, existing)) return;
    // ZeroDB rows never carry a real `_id` field (only `row_id` — see
    // _findInZeroDB's unwrap in databaseAdapter.js), so `existing._id` is
    // always undefined. Using it as a lookup key previously caused
    // findByIdAndDelete to receive `undefined`, which zerodbService's
    // post-filter treats as "match every row" — a single delete then wiped
    // every ShareClass row for every company (issue #818, a real data-loss
    // incident). Never pass an unresolved/undefined id to a delete.
    const lookupId = existing.row_id || existing._id;
    if (!lookupId) {
      return errorResponse(res, 404, 'Share class not found');
    }
    const deletedShareClass = await databaseAdapter.findByIdAndDelete(MODEL_NAME, lookupId);
    if (!deletedShareClass) {
      return errorResponse(res, 404, 'Share class not found');
    }

    // Issue #2229: record the delete on the success path only.
    const deletedName = existing?.name || deletedShareClass?.name;
    const deletedId = existing?.shareClassId || lookupId;
    await logActivityFromReq(req, {
      activityType: 'ShareClassUpdate',
      changesMade: `Deleted share class ${deletedName || deletedId || ''}`.trim(),
      relatedObjects: deletedId ? [deletedId] : [],
    });

    res.status(200).json({ message: 'Share class deleted' });
  } catch (error) {
    errorResponse(res, 500, 'Error deleting share class', error);
  }
};

module.exports = {
  createShareClass,
  getAllShareClasses,
  getShareClassById,
  updateShareClassById,
  deleteShareClassById,
};
