/**
 * Activity Model
 * Migrated: ZeroDB Migration - Issue #175
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

// Valid activity types
const activityTypes = [
    'DocumentUpload',
    'StakeholderUpdate',
    'FinancialReportCreated',
    'UserLogin',
    'SystemUpdate'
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
const isActivityRow = (row) => Boolean(row && typeof row === 'object' && row.activityId);

/** Keep only genuine activity rows from a read of the shared table. */
const onlyActivities = (rows) => (Array.isArray(rows) ? rows.filter(isActivityRow) : []);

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

module.exports = Activity;
