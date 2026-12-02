/**
 * Stakeholder Model
 * Issue #324: Enhance Stakeholder model with holdings summary and equity linkage
 *
 * Migrated: ZeroDB Migration - Issue #175
 * Enhanced: 409A compliance fields for consolidated equity position tracking
 *
 * Bridges between identity (Layer 0) and equity positions (Layer 1).
 * Provides a consolidated holdings view for waterfall analysis and cap table reporting.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

// Enum definitions for validation
// 'Individual'/'Institution' are the real-world stakeholder classification used by the
// stakeholder-creation UI (components/stakeholders/page.jsx). The security-instrument
// values below ('common', 'preferred', etc.) were copy-pasted from ShareClass.CLASS_TYPES
// and never matched any stakeholder concept — kept for backward compatibility with any
// existing rows, but 'Individual'/'Institution' are the values the UI actually sends.
const STAKEHOLDER_TYPES = ['Individual', 'Institution', 'common', 'preferred', 'option', 'warrant', 'convertible', 'rsu', 'phantom'];
const STAKEHOLDER_STATUS = ['active', 'inactive', 'pending', 'terminated', 'deceased'];
const STAKEHOLDER_ROLES = ['stakeholder', 'founder', 'co_founder', 'employee', 'advisor', 'consultant', 'investor', 'board_member', 'service_provider', 'engineer', 'manager', 'venture_capitalist'];

// Schema definition for documentation and validation
const stakeholderSchema = {
    // Core identifiers
    _id: { type: 'string', required: true, unique: true },
    stakeholderId: { type: 'string', required: true, unique: true },
    companyId: { type: 'string', required: true },
    projectId: { type: 'string' },
    userId: { type: 'string' }, // Link to user account if exists

    // Contact information
    name: { type: 'string', required: true },
    email: { type: 'string', required: true },
    phone: { type: 'string' },
    address: {
        type: 'object',
        properties: {
            street: { type: 'string' },
            city: { type: 'string' },
            state: { type: 'string' },
            zipCode: { type: 'string' },
            country: { type: 'string', default: 'USA' }
        }
    },

    // Role and classification
    role: { type: 'string', required: true, enum: STAKEHOLDER_ROLES },
    type: { type: 'string', enum: STAKEHOLDER_TYPES },
    status: { type: 'string', enum: STAKEHOLDER_STATUS, default: 'active' },
    department: { type: 'string' },
    title: { type: 'string' },
    location: { type: 'string' },

    // Legacy fields (kept for backward compatibility)
    equity: { type: 'string' },
    shares: { type: 'string' },
    vestingSchedule: { type: 'string' },

    // Holdings summary (409A)
    totalGrantedShares: { type: 'number', default: 0, min: 0 },
    totalVestedShares: { type: 'number', default: 0, min: 0 },
    totalExercisedShares: { type: 'number', default: 0, min: 0 },
    totalUnvestedShares: { type: 'number', default: 0, min: 0 },
    totalForfeitedShares: { type: 'number', default: 0, min: 0 },

    // Equity linkage (409A)
    equityGrantIds: { type: 'array', default: [] },
    vestingScheduleIds: { type: 'array', default: [] },
    exerciseRequestIds: { type: 'array', default: [] },

    // Financial summary (409A)
    totalEquityValue: { type: 'number', default: 0, min: 0 },
    totalExerciseCost: { type: 'number', default: 0, min: 0 },
    weightedAverageStrikePrice: { type: 'number', default: 0, min: 0 },

    // Accreditation (for investor-stakeholders)
    accreditedInvestor: { type: 'boolean', default: false },
    insiderStatus: { type: 'boolean', default: false }, // Section 16 insider
    affiliateStatus: { type: 'boolean', default: false }, // Rule 144 affiliate

    // Dates
    joinDate: { type: 'date' },
    terminationDate: { type: 'date' },
    lastActivity: { type: 'date' },
    holdingsSummaryUpdatedAt: { type: 'date' },

    // Metadata
    documents: { type: 'number', default: 0 },
    notes: { type: 'string' },
    tags: { type: 'array', default: [] },

    // Timestamps
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('stakeholders', stakeholderSchema);

/**
 * Issue #1626: TWO models share the one physical `stakeholders` table.
 *
 *   models/Stakeholder.js   stakeholderId   (this file)
 *   models/Investor.js      investorId      stamps + filters `_type: 'investor'`
 *
 * `Investor` stamps a `_type` discriminator on create and names it in every
 * read; this file had no notion of it. So a `{ companyId }` filter here matched
 * every investor row the company had, and `findByCompany` returned investors as
 * if they were stakeholders — into the cap-table stakeholder list
 * (`stakeholderController:167,172`), the **OCF export**
 * (`ocfExportService:332`), search and analytics. OCF is a cap-table
 * interchange format other systems consume, so foreign row types there are not
 * cosmetic.
 *
 * Within-tenant: the `companyId` filter still worked, so this was never a
 * cross-company leak. It is a row-TYPE correctness bug. Same conclusion #1398
 * reached for the `securities` table, which is the 1st instance of this pattern
 * (see also #1613 `financial_reports`, #1026, #1033).
 *
 * FILTERED CLIENT-SIDE, deliberately, exactly as #1398 does: ZeroDB cannot
 * filter inside `row_data` (documented at `ZeroDBModel._scanPagesFor`), and
 * every field here lives in `row_data`. So naming `_type` in the query object
 * would NOT actually exclude anything — which is why `Investor`'s own
 * server-side `_type` filter does not protect this table either, and why
 * `Investor`'s reads are post-filtered in the same way (see models/Investor.js).
 *
 * Keyed on the PRESENCE of `stakeholderId` rather than on a `_type` value, for
 * #1398's three reasons, each re-verified for this table:
 *
 *   1. It needs NO migration, so existing production rows are correct
 *      immediately. This is load-bearing, not a preference: `create` below has
 *      never written `_type`, so a `_type === 'stakeholder'` predicate would
 *      match *nothing* and empty every cap table in the product. #1550 is the
 *      lesson about a guard that silently fails open on legacy rows; failing
 *      closed on all of them is worse.
 *   2. `stakeholderId` is `required: true` in this schema and is auto-generated
 *      in `create`, so every genuine row has one.
 *   3. `Investor` never writes `stakeholderId` — verified, 0 occurrences in
 *      that file.
 *
 * If a `_type` backfill ever lands, this predicate is the single place to
 * tighten. Not done here for #1398's stated reason: inferring an existing row's
 * type means reading its key field, and row counts out of `zerodbService`
 * cannot be trusted while #1082's swallowed-404 marker and #1409's expired
 * credential are open.
 */
/*
 * Issue #1675: `stakeholderId` presence ALONE does not identify the row type.
 * `Investor.create` builds `{ ...data, _type: 'investor' }`, so an investor
 * created with a `stakeholderId` (linking it to its stakeholder record) carries
 * one, and matched `Stakeholder.deleteOne({ stakeholderId })` exactly — the
 * same shape as the SAFE conversion that carries `shareClassId` (#2142).
 * `_type: 'investor'` has been stamped on every investor row since 68644e3b
 * (see models/Investor.js), and this model has never written `_type`, so a row
 * positively stamped as an investor is refused while every legacy stakeholder
 * row stays readable and writable.
 */
const isStakeholderRow = (row) => Boolean(
    row && typeof row === 'object' && !Array.isArray(row)
    && row.stakeholderId && row._type !== 'investor'
);

/** Keep only genuine stakeholder rows from a read of the shared table. */
const onlyStakeholders = (rows) => (Array.isArray(rows) ? rows.filter(isStakeholderRow) : []);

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
    baseModel.setRowTypeGuard(isStakeholderRow);
}

// Extended Stakeholder model with business logic
const Stakeholder = {
    ...baseModel,
    tableName: 'stakeholders',
    schema: stakeholderSchema,

    // Expose enums for validation
    STAKEHOLDER_TYPES,
    STAKEHOLDER_STATUS,
    STAKEHOLDER_ROLES,

    /**
     * Create a new stakeholder with defaults and validation
     * @param {Object} data - Stakeholder data
     * @returns {Object} Created stakeholder
     */
    async create(data) {
        // Validate required fields
        if (!data.companyId) {
            throw new Error('Company ID is required');
        }
        if (!data.name) {
            throw new Error('Stakeholder name is required');
        }
        if (!data.email) {
            throw new Error('Email is required');
        }
        if (!data.role) {
            throw new Error('Role is required');
        }

        // Validate enums
        if (data.type && !STAKEHOLDER_TYPES.includes(data.type)) {
            throw new Error(`Invalid stakeholder type. Must be one of: ${STAKEHOLDER_TYPES.join(', ')}`);
        }
        if (data.status && !STAKEHOLDER_STATUS.includes(data.status)) {
            throw new Error(`Invalid status. Must be one of: ${STAKEHOLDER_STATUS.join(', ')}`);
        }
        if (!STAKEHOLDER_ROLES.includes(data.role)) {
            throw new Error(`Invalid role. Must be one of: ${STAKEHOLDER_ROLES.join(', ')}`);
        }

        // Generate stakeholderId if not provided
        if (!data.stakeholderId) {
            data.stakeholderId = `stakeholder_${uuidv4()}`;
        }

        // Set defaults
        const dataWithDefaults = {
            status: 'active',
            totalGrantedShares: 0,
            totalVestedShares: 0,
            totalExercisedShares: 0,
            totalUnvestedShares: 0,
            totalForfeitedShares: 0,
            equityGrantIds: [],
            vestingScheduleIds: [],
            exerciseRequestIds: [],
            totalEquityValue: 0,
            totalExerciseCost: 0,
            weightedAverageStrikePrice: 0,
            accreditedInvestor: false,
            insiderStatus: false,
            affiliateStatus: false,
            documents: 0,
            tags: [],
            ...data
        };
        // `_type` is the shared table's discriminator and is server-owned: a
        // caller-supplied `_type: 'investor'` would make this row an investor
        // to Investor.isInvestorRow and invisible to isStakeholderRow.
        delete dataWithDefaults._type;

        return baseModel.create.call(baseModel, dataWithDefaults);
    },

    /**
     * Find stakeholder by stakeholderId
     * @param {string} stakeholderId - Stakeholder ID
     * @returns {Object|null} Stakeholder or null
     */
    async findByStakeholderId(stakeholderId) {
        // #1626: an investorId could be passed here; isStakeholderRow rejects a
        // row that is not a stakeholder rather than handing it to a caller that
        // would then mutate it through the stakeholder endpoints.
        const found = await baseModel.findOne.call(baseModel, { stakeholderId });
        return isStakeholderRow(found) ? found : null;
    },

    /**
     * Find all stakeholders for a company
     * @param {string} companyId - Company ID
     * @returns {Array} Stakeholders for the company
     */
    async findByCompany(companyId) {
        // #1626: excludes Investor rows in this shared table. See
        // isStakeholderRow above.
        return onlyStakeholders(await baseModel.find.call(baseModel, { companyId }));
    },

    /**
     * Find stakeholders by project
     * @param {string} projectId - Project ID
     * @returns {Array} Stakeholders in project
     */
    async findByProject(projectId) {
        return onlyStakeholders(await baseModel.find.call(baseModel, { projectId }));
    },

    /**
     * Find stakeholders by role
     * @param {string} role - Stakeholder role
     * @param {string} companyId - Optional company filter
     * @returns {Array} Stakeholders with given role
     */
    async findByRole(role, companyId = null) {
        const query = { role };
        if (companyId) {
            query.companyId = companyId;
        }
        return onlyStakeholders(await baseModel.find.call(baseModel, query));
    },

    /**
     * Find active stakeholders for a company
     * @param {string} companyId - Company ID
     * @returns {Array} Active stakeholders
     */
    async findActiveByCompany(companyId) {
        const stakeholders = onlyStakeholders(await baseModel.find.call(baseModel, { companyId }));
        return stakeholders.filter(s => s.status === 'active');
    },

    /**
     * Find stakeholders with insider or affiliate status
     * @param {string} companyId - Company ID
     * @returns {Array} Stakeholders with special status
     */
    async findInsidersAndAffiliates(companyId) {
        const stakeholders = onlyStakeholders(await baseModel.find.call(baseModel, { companyId }));
        return stakeholders.filter(s => s.insiderStatus || s.affiliateStatus);
    },

    /**
     * Find accredited investor stakeholders
     * @param {string} companyId - Company ID
     * @returns {Array} Accredited stakeholders
     */
    async findAccreditedInvestors(companyId) {
        const stakeholders = onlyStakeholders(await baseModel.find.call(baseModel, { companyId }));
        return stakeholders.filter(s => s.accreditedInvestor && s.role === 'investor');
    },

    /**
     * Get holdings summary for a stakeholder
     * Aggregates equity position from linked grants
     * @param {string} stakeholderId - Stakeholder ID
     * @returns {Object} Holdings summary
     */
    async getHoldingsSummary(stakeholderId) {
        const stakeholder = await this.findByStakeholderId(stakeholderId);

        if (!stakeholder) {
            throw new Error('Stakeholder not found');
        }

        return {
            stakeholderId: stakeholder.stakeholderId,
            name: stakeholder.name,
            holdings: {
                totalGrantedShares: stakeholder.totalGrantedShares || 0,
                totalVestedShares: stakeholder.totalVestedShares || 0,
                totalExercisedShares: stakeholder.totalExercisedShares || 0,
                totalUnvestedShares: stakeholder.totalUnvestedShares || 0,
                totalForfeitedShares: stakeholder.totalForfeitedShares || 0
            },
            financial: {
                totalEquityValue: stakeholder.totalEquityValue || 0,
                totalExerciseCost: stakeholder.totalExerciseCost || 0,
                weightedAverageStrikePrice: stakeholder.weightedAverageStrikePrice || 0
            },
            linkedGrants: stakeholder.equityGrantIds || [],
            linkedVestingSchedules: stakeholder.vestingScheduleIds || [],
            linkedExerciseRequests: stakeholder.exerciseRequestIds || [],
            lastUpdated: stakeholder.holdingsSummaryUpdatedAt
        };
    },

    /**
     * Refresh equity summary from source data
     * Recalculates totals from linked grant records
     * @param {string} stakeholderId - Stakeholder ID
     * @param {Object} grantData - Grant data to aggregate
     * @returns {Object} Updated stakeholder
     */
    async refreshEquitySummary(stakeholderId, grantData = {}) {
        const stakeholder = await this.findByStakeholderId(stakeholderId);

        if (!stakeholder) {
            throw new Error('Stakeholder not found');
        }

        // Calculate totals from provided grant data
        // In production, this would fetch from EquityGrant, VestingSchedule, etc.
        const {
            grants = [],
            currentFMV = 0
        } = grantData;

        let totalGrantedShares = 0;
        let totalVestedShares = 0;
        let totalExercisedShares = 0;
        let totalUnvestedShares = 0;
        let totalForfeitedShares = 0;
        let totalExerciseCost = 0;
        let weightedSum = 0;
        let totalShares = 0;

        for (const grant of grants) {
            totalGrantedShares += grant.grantedShares || 0;
            totalVestedShares += grant.vestedShares || 0;
            totalExercisedShares += grant.exercisedShares || 0;
            totalUnvestedShares += grant.unvestedShares || 0;
            totalForfeitedShares += grant.forfeitedShares || 0;

            const exercisableShares = (grant.vestedShares || 0) - (grant.exercisedShares || 0);
            totalExerciseCost += exercisableShares * (grant.strikePrice || 0);

            if (grant.grantedShares > 0) {
                weightedSum += (grant.strikePrice || 0) * grant.grantedShares;
                totalShares += grant.grantedShares;
            }
        }

        const weightedAverageStrikePrice = totalShares > 0 ? weightedSum / totalShares : 0;
        const totalEquityValue = Math.max(0, (currentFMV - weightedAverageStrikePrice) * (totalVestedShares - totalExercisedShares));

        const updateData = {
            totalGrantedShares,
            totalVestedShares,
            totalExercisedShares,
            totalUnvestedShares,
            totalForfeitedShares,
            totalExerciseCost,
            weightedAverageStrikePrice,
            totalEquityValue,
            holdingsSummaryUpdatedAt: new Date(),
            updatedAt: new Date()
        };

        return baseModel.findOneAndUpdate.call(baseModel,
            { stakeholderId },
            updateData
        );
    },

    /**
     * Add an equity grant to stakeholder
     * @param {string} stakeholderId - Stakeholder ID
     * @param {string} grantId - Grant ID to add
     * @returns {Object} Updated stakeholder
     */
    async addEquityGrant(stakeholderId, grantId) {
        const stakeholder = await this.findByStakeholderId(stakeholderId);

        if (!stakeholder) {
            throw new Error('Stakeholder not found');
        }

        const equityGrantIds = [...(stakeholder.equityGrantIds || [])];
        if (!equityGrantIds.includes(grantId)) {
            equityGrantIds.push(grantId);
        }

        return baseModel.findOneAndUpdate.call(baseModel,
            { stakeholderId },
            { equityGrantIds, updatedAt: new Date() }
        );
    },

    /**
     * Add a vesting schedule to stakeholder
     * @param {string} stakeholderId - Stakeholder ID
     * @param {string} scheduleId - Vesting schedule ID to add
     * @returns {Object} Updated stakeholder
     */
    async addVestingSchedule(stakeholderId, scheduleId) {
        const stakeholder = await this.findByStakeholderId(stakeholderId);

        if (!stakeholder) {
            throw new Error('Stakeholder not found');
        }

        const vestingScheduleIds = [...(stakeholder.vestingScheduleIds || [])];
        if (!vestingScheduleIds.includes(scheduleId)) {
            vestingScheduleIds.push(scheduleId);
        }

        return baseModel.findOneAndUpdate.call(baseModel,
            { stakeholderId },
            { vestingScheduleIds, updatedAt: new Date() }
        );
    },

    /**
     * Update accreditation status
     * @param {string} stakeholderId - Stakeholder ID
     * @param {Object} accreditationData - Accreditation flags
     * @returns {Object} Updated stakeholder
     */
    async updateAccreditation(stakeholderId, accreditationData) {
        const stakeholder = await this.findByStakeholderId(stakeholderId);

        if (!stakeholder) {
            throw new Error('Stakeholder not found');
        }

        const validFields = ['accreditedInvestor', 'insiderStatus', 'affiliateStatus'];
        const updateData = { updatedAt: new Date() };

        for (const field of validFields) {
            if (typeof accreditationData[field] === 'boolean') {
                updateData[field] = accreditationData[field];
            }
        }

        return baseModel.findOneAndUpdate.call(baseModel,
            { stakeholderId },
            updateData
        );
    },

    /**
     * Get cap table summary for company stakeholders
     * @param {string} companyId - Company ID
     * @returns {Object} Cap table summary
     */
    async getCapTableSummary(companyId) {
        const stakeholders = await this.findByCompany(companyId);
        const activeStakeholders = stakeholders.filter(s => s.status === 'active');

        const totalGranted = activeStakeholders.reduce((sum, s) => sum + (s.totalGrantedShares || 0), 0);
        const totalVested = activeStakeholders.reduce((sum, s) => sum + (s.totalVestedShares || 0), 0);
        const totalExercised = activeStakeholders.reduce((sum, s) => sum + (s.totalExercisedShares || 0), 0);
        const totalUnvested = activeStakeholders.reduce((sum, s) => sum + (s.totalUnvestedShares || 0), 0);
        const totalForfeited = activeStakeholders.reduce((sum, s) => sum + (s.totalForfeitedShares || 0), 0);

        // Group by role
        const byRole = {};
        for (const role of STAKEHOLDER_ROLES) {
            const roleStakeholders = activeStakeholders.filter(s => s.role === role);
            byRole[role] = {
                count: roleStakeholders.length,
                totalGrantedShares: roleStakeholders.reduce((sum, s) => sum + (s.totalGrantedShares || 0), 0),
                totalVestedShares: roleStakeholders.reduce((sum, s) => sum + (s.totalVestedShares || 0), 0)
            };
        }

        return {
            companyId,
            totalStakeholders: activeStakeholders.length,
            totals: {
                granted: totalGranted,
                vested: totalVested,
                exercised: totalExercised,
                unvested: totalUnvested,
                forfeited: totalForfeited
            },
            byRole,
            stakeholders: activeStakeholders.map(s => ({
                stakeholderId: s.stakeholderId,
                name: s.name,
                role: s.role,
                totalGrantedShares: s.totalGrantedShares || 0,
                totalVestedShares: s.totalVestedShares || 0,
                totalExercisedShares: s.totalExercisedShares || 0
            }))
        };
    },

    /**
     * Terminate stakeholder and handle forfeiture
     * @param {string} stakeholderId - Stakeholder ID
     * @param {Date} terminationDate - Termination date
     * @returns {Object} Updated stakeholder
     */
    /**
     * T1-6: Terminate stakeholder with optimistic locking to prevent double forfeiture.
     * Uses version check to ensure the stakeholder hasn't been modified between
     * the status check and the update.
     */
    async terminate(stakeholderId, terminationDate = new Date()) {
        const stakeholder = await this.findByStakeholderId(stakeholderId);

        if (!stakeholder) {
            throw new Error('Stakeholder not found');
        }

        if (stakeholder.status === 'terminated') {
            throw new Error('Stakeholder already terminated');
        }

        // Upon termination, unvested shares are typically forfeited
        const newForfeitedShares = (stakeholder.totalForfeitedShares || 0) + (stakeholder.totalUnvestedShares || 0);

        const updateData = {
            status: 'terminated',
            terminationDate,
            totalForfeitedShares: newForfeitedShares,
            totalUnvestedShares: 0,
            updatedAt: new Date()
        };

        // Use version-aware update to prevent concurrent terminations
        await baseModel.updateOne.call(baseModel,
            { stakeholderId },
            { $set: updateData },
            { expectedVersion: stakeholder.__v }
        );

        // Return the updated stakeholder (merge local update data for consistency)
        return { ...stakeholder, ...updateData };
    },

    // Expose base model methods
    //
    // #1626: the three READ methods are wrapped, not bound straight through.
    //
    // This block is the authoritative definition — it sits AFTER the named
    // finders and after `...baseModel`, so anything defined earlier in this
    // object literal is silently overwritten here. An override placed above
    // would look correct, pass review, and do nothing. Noting it because it is
    // exactly how a guard ends up failing open (cf. #1550).
    //
    // These generic reads are what callers actually use: the cap-table list
    // (`stakeholderController:167,172`), `searchController:184,678`,
    // `advancedAnalyticsService:50,289,726`, `similarityService:463`. Guarding
    // only the named finders would have left the most user-visible path
    // leaking.
    find: async (query = {}, options = {}) =>
        onlyStakeholders(await baseModel.find.call(baseModel, query, options)),
    findOne: async (query = {}, options = {}) => {
        const found = await baseModel.findOne.call(baseModel, query, options);
        return isStakeholderRow(found) ? found : null;
    },
    findById: async (id, options = {}) => {
        // An investorId passed as an id must not resolve to a mutable
        // "stakeholder" here.
        const found = await baseModel.findById.call(baseModel, id, options);
        return isStakeholderRow(found) ? found : null;
    },
    // #1658: the WRITE methods, guarded for the same reason as the reads above.
    //
    // #1626 guarded find/findOne/findById but left these bare passthroughs, which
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
    // availability rather than merely hiding rows (#1007). `isStakeholderRow` keys on the
    // key field being PRESENT, never on `_type`, so a legacy row with no
    // `_type` — which is what every pre-existing production row looks like —
    // stays writable.
    updateOne: async (query, update, options) => {
        const target = await Stakeholder.findOne(query, options);
        if (!target) return { modified_count: 0, matched_count: 0 };
        return baseModel.updateOne.call(baseModel, query, update, options);
    },
    updateMany: async (query, update, options) => {
        // Unbounded by construction, so it gets the read guard rather than a
        // single-row resolve: if no row of this model matches, nothing is
        // written at all.
        const targets = await Stakeholder.find(query, options);
        if (!targets || targets.length === 0) return { modified_count: 0, matched_count: 0 };
        return baseModel.updateMany.call(baseModel, query, update, options);
    },
    findOneAndUpdate: baseModel.findOneAndUpdate.bind(baseModel),
    findByIdAndUpdate: baseModel.findByIdAndUpdate.bind(baseModel),
    // #1658, destructive side. #818 is this repo's precedent for a filter bug
    // deleting every row of a table in production, so a foreign target means NO
    // delete request is issued at all, not merely a zero count reported.
    deleteOne: async (query) => {
        const target = await Stakeholder.findOne(query);
        if (!target) return { deleted_count: 0 };
        return baseModel.deleteOne.call(baseModel, query);
    },
    deleteMany: async (query) => {
        const targets = await Stakeholder.find(query);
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
    countDocuments: async (query) => (await Stakeholder.find(query)).length,
    exists: baseModel.exists.bind(baseModel),
    distinct: baseModel.distinct.bind(baseModel),
    aggregate: baseModel.aggregate.bind(baseModel)
};

module.exports = Stakeholder;
