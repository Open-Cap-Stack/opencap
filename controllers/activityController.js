/**
 * Activity Controller
 *
 * Issue #20: Migrate remaining controllers to ZeroDB (Batch 2)
 * Issue #124: Add Activity and Notification Filtering by Company
 *
 * Handles CRUD operations for activities using DatabaseAdapter
 * for ZeroDB migration support. Supports filtering by companyId,
 * type, and dateRange with pagination.
 */

const databaseAdapter = require('../services/databaseAdapter');
// Issue #2229 (read path): the activity audit trail is WRITTEN through the
// Activity model (services/activityLogService -> Activity.create), so the rows
// land in the `audit_logs` table that models/Activity binds to. The reads below
// used `databaseAdapter.find('Activity', ...)`, which resolves `Activity` ->
// `activities` via the adapter's tableNameMap — a DIFFERENT physical table — so
// GET /activities returned `{activities:[],total:0}` even though the rows
// existed. Routing the reads through the model makes them read the same table
// the writes land in, AND inherits the model's #1636/#1675 `isActivityRow`
// discriminator so SecurityAudit rows (which also live in `audit_logs`, keyed
// on `eventId` / `_type:'security_audit'`, never on `activityId`) are excluded.
// The adapter is NOT repointed at `audit_logs`, because `databaseAdapter.*`
// never applies that discriminator and still backs the write handlers below.
const Activity = require('../models/Activity');
const {
  isCompanyScopeSatisfied,
  ADMIN_ROLES,
  resolveTargetCompanyId,
  stripTenancyFields,
} = require('../middleware/companyScope');

const isAdminRole = (role) => ADMIN_ROLES.has(String(role || '').toLowerCase());

/**
 * Issue #904: single-record ownership check, shared by the read and both write
 * handlers. #893 fixed the reads in this file but left updateActivity and
 * deleteActivity unprotected, so any caller who knew or guessed an activity id
 * could modify or destroy another company's record.
 *
 * Answers 404 rather than 403, so the endpoints cannot be used to probe which
 * activity ids exist at other companies, which is why this does not call
 * assertCompanyOwnership (that answers 403).
 *
 * Issue #984: this comment used to assert the opposite rule outright — "a
 * record carrying no companyId belongs to no tenant and is allowed through" —
 * and the conditional matched it. Production disproved the premise (#970):
 * rows without companyId carry tenancy under other field names, so allowing
 * them through exposed real tenants' rows to every caller. The decision now
 * delegates to isCompanyScopeSatisfied and only the 404 is local.
 *
 * Returns true when allowed; otherwise the response has already been sent.
 */
function assertActivityOwnership(req, res, activity) {
  if (isAdminRole(req.user?.role)) return true;

  if (!isCompanyScopeSatisfied(activity, req.user)) {
    res.status(404).send({ message: 'Activity not found' });
    return false;
  }

  return true;
}

/**
 * Build query filter from request query parameters
 *
 * Issue #893: the third sibling of the falsy-companyId-fallback bug. #875 fixed
 * kycController's getAuditLog and Notification's buildNotificationFilter but
 * left this one byte-for-byte unchanged — that fix followed the issue's named
 * acceptance criteria rather than the whole family the issue described, so the
 * file it mentioned only in passing was missed.
 *
 * A falsy companyId used to mean "apply no company filter", so a caller with no
 * company produced an unconstrained {} filter and received every tenant's
 * activity feed. It now means "match nothing". The companyId query param is
 * also no longer honoured for non-admins — otherwise any caller could read
 * another tenant's activities simply by passing its id.
 *
 * @param {Object} query - Request query parameters
 * @param {Object} user - Authenticated user
 * @returns {Object} MongoDB-style query filter
 */
const buildActivityFilter = (query, user) => {
  const filter = {};

  const isAdmin = ADMIN_ROLES.has((user?.role || '').toLowerCase());
  const companyId = isAdmin ? (query.companyId || user?.companyId) : user?.companyId;

  if (companyId) {
    filter.companyId = companyId;
  } else if (!isAdmin) {
    // No resolvable company and not an admin. Return a filter that cannot
    // match any row rather than an empty one that matches every row.
    filter.companyId = '__no_company_scope__';
  }

  // Filter by activity type
  if (query.type) {
    const types = query.type.split(',').map(t => t.trim());
    if (types.length === 1) {
      filter.activityType = types[0];
    } else {
      filter.activityType = { $in: types };
    }
  }

  // Date range filter
  if (query.startDate || query.endDate) {
    filter.timestamp = {};
    if (query.startDate) {
      filter.timestamp.$gte = new Date(query.startDate);
    }
    if (query.endDate) {
      filter.timestamp.$lte = new Date(query.endDate);
    }
  }

  return filter;
};

/**
 * Create a new activity
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.createActivity = async (req, res) => {
  try {
    // Issue #1305: this was `create('Activity', req.body)` — the caller named
    // the tenant their activity was written into. Cross-tenant activity-feed
    // injection, and an activity feed is audit-adjacent: a planted row is a
    // fabricated record of something having happened in another company.
    //
    // THE LAST UNHARDENED HANDLER IN THIS FILE. #893 scoped the reads, #904
    // scoped update and delete — and #904's own comment says it "fixed the
    // reads in this file but left these two write handlers unprotected",
    // having found two of the three. Create was the third.
    //
    // resolveTargetCompanyId: a platform role may name a target company (that
    // is how an operator acts on another company's behalf, and #1003 records a
    // blanket "ignore the body" fix silently removing it); everyone else is
    // pinned to their JWT.
    const companyId = resolveTargetCompanyId(req);

    // Refused, not defaulted. The platform really issues scopeless tokens
    // (#996/#1033), and an untenanted row is invisible to every scoped read
    // (#970 denies rows with no resolvable tenancy) — so it would be written
    // and then lost. `|| 'default'` is worse still: #996 found it manufactures
    // a REAL shared tenant that looks correctly scoped because it genuinely
    // is, to a company nobody owns.
    if (!companyId) {
      return res.status(403).send({ message: 'Access denied: no company scope' });
    }

    // stripTenancyFields, not `{ ...req.body, companyId }`. The latter is
    // correct only by key ORDER: a body carrying company_id, ownerCompany,
    // ownerCompanyId, ParentCompanyID or parentCompanyId would leave a second
    // tenancy field on the row, which resourceCompanyId honours on read — so
    // the row would be pinned to the caller under one name and to the victim
    // under another (#1203).
    const payload = { ...stripTenancyFields(req.body, req.user), companyId };
    // `_type` is the shared `audit_logs` table's discriminator and is
    // server-owned: `_type: 'security_audit'` would make this row a
    // SecurityAudit row to that model's guard.
    delete payload._type;

    const activity = await databaseAdapter.create('Activity', payload);
    res.status(201).send(activity);
  } catch (error) {
    res.status(400).send(error);
  }
};

/**
 * Get all activities with optional filtering and pagination
 *
 * Query Parameters:
 * - companyId: Filter by company ID
 * - type: Filter by activity type (comma-separated for multiple)
 * - startDate: Filter activities from this date
 * - endDate: Filter activities until this date
 * - limit: Number of results to return (default: 100)
 * - offset: Number of results to skip (default: 0)
 * - page: Page number (alternative to offset, for backward compatibility)
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getActivities = async (req, res) => {
  try {
    // Build filter from query parameters
    const filter = buildActivityFilter(req.query, req.user);

    // Handle pagination
    const limit = Math.max(parseInt(req.query.limit) || 100, 1);
    let skip;
    if (req.query.offset !== undefined) {
      skip = Math.max(parseInt(req.query.offset) || 0, 0);
    } else {
      const page = Math.max(parseInt(req.query.page) || 1, 1);
      skip = (page - 1) * limit;
    }

    // Issue #2229: read through the Activity MODEL, not
    // `databaseAdapter.find/count('Activity', ...)`. The model owns the
    // `audit_logs` table the writes land in and the `isActivityRow` guard that
    // excludes SecurityAudit rows; the adapter owns neither. `Activity.find`
    // forwards `{ limit, skip, sort }` to the same ZeroDB scan the adapter used,
    // so pagination/sort are unchanged, and `Activity.countDocuments` counts
    // through the same guarded read so the total matches the rows actually
    // returned. `filter` (company scope, type, date range) is unchanged.
    const [rawActivities, rawTotal] = await Promise.all([
      Activity.find(filter, {
        limit,
        skip,
        sort: { timestamp: -1 }
      }),
      Activity.countDocuments(filter)
    ]);

    // Issue #893: ZeroDB substring-matches string fields and the read path does
    // not post-filter for exact equality, so a companyId that is a prefix of
    // another tenant's id ("ainative-studio" vs "ainative-studio-team") matched
    // Issue #970 correction: an earlier version of this comment claimed such a
    // row "belongs to no tenant" and was therefore safe to keep. Production
    // disproved it — rows without a companyId carry tenancy under a DIFFERENT
    // field name (data_rooms use ownerCompany, spvs use ParentCompanyID), which
    // left 19 real spacetime-industries data rooms universally readable.
    // assertCompanyOwnership now reads those aliases and denies when tenancy is
    // indeterminable. The keep-on-absent behaviour here applies only to rows with
    // no tenancy field at all, which in production are test artifacts.
    const activities = Array.isArray(rawActivities)
      ? rawActivities.filter(
        (a) => !filter.companyId || !a?.companyId || a.companyId === filter.companyId
      )
      : rawActivities;

    // Keep the count consistent with the rows actually returned. The adapter's
    // count was fixed in #875, but a post-filtered page can still be smaller
    // than the server-side count, which would leave hasMore wrong.
    const total = Number.isFinite(rawTotal) && rawTotal >= activities.length
      ? rawTotal
      : skip + activities.length;

    const hasMore = skip + activities.length < total;

    res.status(200).json({ activities, total, hasMore });
  } catch (error) {
    res.status(500).json({ error: 'Error fetching activities' });
  }
};

/**
 * Get activity by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getActivityById = async (req, res) => {
  try {
    // Issue #2229: same table mismatch as getActivities — this read also went
    // through `databaseAdapter.findById('Activity', ...)`, which reads the
    // `activities` table rather than the `audit_logs` table the writes land in.
    // Resolve through the model instead. `findByActivityId` matches the
    // business id the API advertises (`activity_…`, the #964 resolution the
    // adapter provided) and is guarded; `findById` covers an `_id`/`row_id`
    // lookup. Both read `audit_logs` and exclude SecurityAudit rows.
    const activity =
      (await Activity.findByActivityId(req.params.id)) ||
      (await Activity.findById(req.params.id));
    if (!activity) {
      return res.status(404).send({ message: 'Activity not found' });
    }

    // Issue #893: this single-record read had no ownership check at all — any
    // caller who knew or guessed an activity id received it, regardless of
    // which company it belonged to. Same shape as #847/#876.
    //
    // 404 rather than 403, so the endpoint cannot be used to probe which
    // activity ids exist at other companies. A record with no companyId belongs
    // to no tenant and is allowed through, matching assertCompanyOwnership's
    // rule of rejecting only on a positive mismatch.
    if (!assertActivityOwnership(req, res, activity)) return undefined;

    return res.send(activity);
  } catch (error) {
    return res.status(500).json({ error: 'Error fetching activity' });
  }
};

/**
 * Update activity by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.updateActivity = async (req, res) => {
  try {
    // Issue #904: this wrote FIRST and checked nothing, so an ownership check in
    // the usual position would have been worthless — the row would already be
    // modified. Resolve and authorize before mutating. (#893 fixed the reads in
    // this file but left these two write handlers unprotected.)
    const existing = await databaseAdapter.findById('Activity', req.params.id);
    if (!existing) {
      return res.status(404).send({ message: 'Activity not found' });
    }
    if (!assertActivityOwnership(req, res, existing)) return undefined;

    // companyId is the tenant boundary — letting a caller set it would allow
    // moving an activity into their own company and defeat the check above.
    // Issue #1305: this deleted the LITERAL `companyId` only, leaving the same
    // alias hole createActivity had — a non-admin could move an activity into
    // their own company via company_id/ownerCompany/ParentCompanyID etc.
    // stripTenancyFields removes every spelling and passes platform roles
    // through, so the two write paths in this file now agree on what counts as
    // a tenancy field. Two write handlers disagreeing about that is how the
    // next sweep misses one.
    const updates = stripTenancyFields(req.body, req.user);
    if (updates && typeof updates === 'object') delete updates._type; // server-owned discriminator, see createActivity

    const activity = await databaseAdapter.findByIdAndUpdate(
      'Activity',
      req.params.id,
      updates,
      { new: true }
    );
    if (!activity) {
      return res.status(404).send({ message: 'Activity not found' });
    }
    return res.send(activity);
  } catch (error) {
    return res.status(400).send(error);
  }
};

/**
 * Delete activity by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.deleteActivity = async (req, res) => {
  try {
    // Issue #904: this deleted unconditionally — no ownership check, and no
    // existence check either, so it reported success for an id that was never
    // there. Resolve and authorize before destroying anything.
    const existing = await databaseAdapter.findById('Activity', req.params.id);
    if (!existing) {
      return res.status(404).send({ message: 'Activity not found' });
    }
    if (!assertActivityOwnership(req, res, existing)) return undefined;

    await databaseAdapter.findByIdAndDelete('Activity', req.params.id);
    return res.send({ message: 'Activity deleted' });
  } catch (error) {
    return res.status(500).send(error);
  }
};
