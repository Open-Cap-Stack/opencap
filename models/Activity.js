/**
 * Activity Model
 * Migrated: ZeroDB Migration - Issue #175
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

// Valid activity types.
//
// Issue #2229: the original 5 only covered document upload, a generic
// stakeholder update, financial-report creation, login and a system catch-all,
// so no create/delete of a stakeholder and no mutation of any other entity had
// a type it could be logged under — and Activity.create THROWS on an unknown
// type. The set is broadened here (the FOUNDATION) so the entity-mutation
// controllers can be wired to logActivity in a separate PR without the model
// rejecting their records.
//
// Naming convention, kept deliberately generic so create/update/delete of an
// entity map onto a sensible type without one type per verb per entity:
//   - <Entity>Created / <Entity>Deleted   where create and delete are distinct
//     and worth distinguishing from an edit (stakeholders, documents).
//   - <Entity>Update                       covers create-or-edit-or-delete of
//     an entity where a single "something changed" record is sufficient.
//   - a few domain verbs where the action, not the entity, is the point
//     (SecurityIssued, ValuationRequested).
const activityTypes = [
    // Original 5 (unchanged — existing production rows stay valid).
    'DocumentUpload',
    'StakeholderUpdate',
    'FinancialReportCreated',
    'UserLogin',
    'SystemUpdate',
    // Issue #2229: broadened set for entity mutations.
    'StakeholderCreated',
    'StakeholderDeleted',
    'ShareClassUpdate',
    'SecurityIssued',
    'FundraisingRoundUpdate',
    'BoardMeetingUpdate',
    'BoardMemberUpdate',
    'ResolutionUpdate',
    'ValuationRequested',
    'SAFEUpdate',
    'DataRoomUpdate',
    'AssetUpdate',
    'DocumentDeleted'
];

// Schema definition for documentation and validation
const activitySchema = {
    activityId: { type: 'string', required: true, unique: true },
    activityType: { type: 'string', required: true, enum: activityTypes },
    timestamp: { type: 'date', required: true },
    userInvolved: { type: 'string', required: true },
    changesMade: { type: 'string' },
    relatedObjects: { type: 'array', default: [] },
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('audit_logs', activitySchema);

/**
 * Issue #1636: TWO models share the one physical `audit_logs` table.
 *
 *   models/Activity.js       activityId   (this file)
 *   models/SecurityAudit.js  eventId      stamps + filters `_type: 'security_audit'`
 *
 * `SecurityAudit` stamps a `_type` discriminator; this file had no notion of
 * it. Unlike the other instances of this pattern, the leak here is
 * UNCONDITIONAL rather than dependent on a field-name collision, because
 * `findRecent` filters on nothing at all:
 *
 *     baseModel.find.call(baseModel, {}, { limit, sort: { timestamp: -1 } })
 *
 * An empty filter over a shared table, so the recent-activity feed interleaved
 * security audit events with user activity. `find()` is the same shape and is
 * used by `services/stakeholderReportService.js:160`.
 *
 * 6th instance of the pattern — #1398 `securities` (the precedent this copies),
 * #1613 `financial_reports`, #1626 `stakeholders`, #1026, #1033.
 *
 * FILTERED CLIENT-SIDE, as #1398 and #1626 do: ZeroDB cannot filter inside
 * `row_data` (documented at `ZeroDBModel._scanPagesFor`) and every field here
 * lives there, so naming `_type` in the query would be accepted and then
 * ignored. That is also why `SecurityAudit`'s own `_type` filter does not
 * protect this table, and why its reads are post-filtered the same way.
 *
 * Keyed on the PRESENCE of `activityId` rather than on a `_type` value:
 *
 *   1. It needs NO migration, so existing production rows are correct
 *      immediately. Load-bearing, not a preference: `create` has never written
 *      `_type`, so a `_type === 'activity'` predicate would match nothing and
 *      empty the activity feed. (#1550 is the lesson about failing open on
 *      legacy rows; failing closed on all of them is worse.)
 *   2. `activityId` is `required: true` and auto-generated in `create`.
 *   3. The two key fields are DISJOINT — `SecurityAudit` never writes
 *      `activityId` and this file never writes `eventId` (0 occurrences each,
 *      asserted in the test), so discrimination is exact in both directions.
 */
/*
 * Issue #1675: `activityId` presence ALONE does not identify the row type.
 * `SecurityAudit.create` builds `{ ...data, _type: 'security_audit' }`, so an
 * audit event recorded ABOUT an activity can carry that `activityId` — and
 * matched `Activity.deleteOne({ activityId })`. `_type: 'security_audit'` has
 * been stamped since 68644e3b and this model has never written `_type`, so a
 * row positively stamped as a security audit is refused while every legacy
 * activity row stays readable and writable.
 */
const isActivityRow = (row) => Boolean(
    row && typeof row === 'object' && !Array.isArray(row)
    && row.activityId && row._type !== 'security_audit'
);

/** Keep only genuine activity rows from a read of the shared table. */
const onlyActivities = (rows) => (Array.isArray(rows) ? rows.filter(isActivityRow) : []);

/**
 * Issue #1675: register the SAME predicate on the write side.
 *
 * The write wrappers in this literal (#1658) were NOT enough:
 * `updateMany`/`deleteMany` only checked that at least one row of this type
 * matched and then handed the whole query to the base seam, which wrote EVERY
 * matching row; and `findOneAndUpdate`/`findByIdAndUpdate`/`findOneAndDelete`/
 * `findByIdAndDelete`/`save` reached the base instance with no check at all.
 * The base seams resolve through the INSTANCE's `findOne`/`find`, so the guard
 * has to be registered there.
 *
 * GUARDED CALL, as in models/Investor.js: some suites mock `createModel` with a
 * partial stub lacking `setRowTypeGuard`, and a bare call would make this
 * module unloadable there. A real `createModel` always provides it.
 */
if (typeof baseModel.setRowTypeGuard === 'function') {
    baseModel.setRowTypeGuard(isActivityRow);
}

// Extended Activity model with business logic
const Activity = {
    ...baseModel,
    tableName: 'audit_logs',
    schema: activitySchema,
    activityTypes,

    /**
     * Create a new activity with defaults
     * @param {Object} data - Activity data
     * @returns {Object} Created activity
     */
    async create(data) {
        // Generate activityId if not provided
        if (!data.activityId) {
            data.activityId = `activity_${uuidv4()}`;
        }

        // Set timestamp if not provided
        if (!data.timestamp) {
            data.timestamp = new Date().toISOString();
        }

        // Validate activity type
        if (data.activityType && !activityTypes.includes(data.activityType)) {
            throw new Error(`Invalid activity type: ${data.activityType}`);
        }

        return baseModel.create.call(baseModel, data);
    },

    /**
     * Find activity by activityId
     * @param {string} activityId - Activity ID
     * @returns {Object|null} Activity or null
     */
    async findByActivityId(activityId) {
        // #1636: an eventId could be passed here; reject a non-activity row
        // rather than hand it to a caller that would treat it as one.
        const found = await baseModel.findOne.call(baseModel, { activityId });
        return isActivityRow(found) ? found : null;
    },

    /**
     * Find activities by user
     * @param {string} userId - User ID
     * @param {Object} options - Query options
     * @returns {Array} User's activities
     */
    async findByUser(userId, options = {}) {
        // #1636: SecurityAudit carries `userContext.userId` rather than
        // `userInvolved`, so this did not leak today — guarded anyway, because
        // relying on a field-name mismatch is the "accidentally survived" state
        // #1398's own note warns about.
        return onlyActivities(await baseModel.find.call(baseModel, { userInvolved: userId }, options));
    },

    /**
     * Find activities by type
     * @param {string} activityType - Activity type
     * @param {Object} options - Query options
     * @returns {Array} Activities of given type
     */
    async findByType(activityType, options = {}) {
        return onlyActivities(await baseModel.find.call(baseModel, { activityType }, options));
    },

    /**
     * Find recent activities
     * @param {number} limit - Maximum number of activities
     * @returns {Array} Recent activities
     */
    async findRecent(limit = 50) {
        // #1636: the unconditional leak — an empty filter over a shared table.
        //
        // NOTE, deliberately not changed here: this also has no `companyId`
        // term, so it reads across tenants. That is a tenancy question rather
        // than a row-type one, it would change this method's contract for its
        // callers, and it is flagged on #1636 instead of being bundled into a
        // fix whose tests are about row types.
        return onlyActivities(
            await baseModel.find.call(baseModel, {}, { limit, sort: { timestamp: -1 } })
        );
    },

    /**
     * Log a new activity
     * @param {string} activityType - Type of activity
     * @param {string} userId - User involved
     * @param {string} changesMade - Description of changes
     * @param {Array} relatedObjects - Related object IDs
     * @returns {Object} Created activity
     */
    async log(activityType, userId, changesMade = '', relatedObjects = []) {
        return this.create({
            activityType,
            userInvolved: userId,
            changesMade,
            relatedObjects,
            timestamp: new Date().toISOString()
        });
    },

    // Expose base model methods
    //
    // #1636: the three READ methods are wrapped, not bound straight through.
    //
    // This block is the AUTHORITATIVE definition — it sits after `...baseModel`
    // and after the named finders, so anything defined earlier in this object
    // literal is silently overwritten here. An override placed above would look
    // correct, pass review, and do nothing. That exact mistake was made and
    // caught by a test while fixing #1626, which has the identical block.
    find: async (query = {}, options = {}) =>
        onlyActivities(await baseModel.find.call(baseModel, query, options)),
    findOne: async (query = {}, options = {}) => {
        const found = await baseModel.findOne.call(baseModel, query, options);
        return isActivityRow(found) ? found : null;
    },
    findById: async (id, options = {}) => {
        const found = await baseModel.findById.call(baseModel, id, options);
        return isActivityRow(found) ? found : null;
    },
    // #1658: the WRITE methods, guarded for the same reason as the reads above.
    //
    // #1636 item 1 guarded find/findOne/findById but left these bare passthroughs, which
    // is the asymmetry #1654's own comment warns about: "a guarded find beside
    // an unguarded count invites the next caller to pick the wrong one." The
    // same invitation existed for update/delete.
    //
    // Resolved through THIS MODEL'S OWN guarded `findOne`, so the discriminator
    // logic has exactly one definition and cannot drift from the reads.
    //
    // NOT currently exploitable — every call site today builds its filter from
    // an object already obtained via a guarded read — so this is hardening. It
    // is done now because the guard is cheap while nothing depends on the gap.
    //
    // A refusal is a no-op result, NOT a throw: that matches what every other
    // non-matching filter returns, and an over-strict write guard destroys data
    // availability rather than merely hiding rows (#1007). `isActivityRow` keys on the
    // key field being PRESENT, never on `_type`, so a legacy row with no
    // `_type` — which is what every pre-existing production row looks like —
    // stays writable.
    updateOne: async (query, update, options) => {
        const target = await Activity.findOne(query, options);
        if (!target) return { modified_count: 0, matched_count: 0 };
        return baseModel.updateOne.call(baseModel, query, update, options);
    },
    updateMany: async (query, update, options) => {
        // Unbounded by construction, so it gets the read guard rather than a
        // single-row resolve: if no row of this model matches, nothing is
        // written at all.
        const targets = await Activity.find(query, options);
        if (!targets || targets.length === 0) return { modified_count: 0, matched_count: 0 };
        return baseModel.updateMany.call(baseModel, query, update, options);
    },
    findOneAndUpdate: baseModel.findOneAndUpdate.bind(baseModel),
    findByIdAndUpdate: baseModel.findByIdAndUpdate.bind(baseModel),
    // #1658, destructive side. #818 is this repo's precedent for a filter bug
    // deleting every row of a table in production, so a foreign target means NO
    // delete request is issued at all, not merely a zero count reported.
    deleteOne: async (query) => {
        const target = await Activity.findOne(query);
        if (!target) return { deleted_count: 0 };
        return baseModel.deleteOne.call(baseModel, query);
    },
    deleteMany: async (query) => {
        const targets = await Activity.find(query);
        if (!targets || targets.length === 0) return { deleted_count: 0 };
        return baseModel.deleteMany.call(baseModel, query);
    },
    findOneAndDelete: baseModel.findOneAndDelete.bind(baseModel),
    findByIdAndDelete: baseModel.findByIdAndDelete.bind(baseModel),
    // #1658 / #1654 generalised: counted via the GUARDED read, because a count
    // is the one read that CANNOT be post-filtered — the transport hands back a
    // number, so there are no rows left to discriminate. An unguarded count
    // beside a guarded list makes a paginated total disagree with the rows the
    // page can actually show.
    countDocuments: async (query) => (await Activity.find(query)).length,
    exists: baseModel.exists.bind(baseModel),
    distinct: baseModel.distinct.bind(baseModel),
    aggregate: baseModel.aggregate.bind(baseModel)
};

module.exports = Activity;
