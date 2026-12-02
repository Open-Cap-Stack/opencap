/**
 * Equity Plan Model
 *
 * Migrated: ZeroDB Migration - Issue #175
 *
 * Manages equity compensation plans including stock options and restricted stock.
 */

const { createModel } = require('./base/ZeroDBModel');
const { guardedMerge } = require('./base/guardedTransition');
const { v4: uuidv4 } = require('uuid');

const PLAN_TYPES = ['Stock Option Plan', 'Restricted Stock Plan'];
const ALLOCATION_TYPES = ['Fixed', 'Performance-Based'];

const equityPlanSchema = {
    planId: { type: 'string', required: true, unique: true },
    planName: { type: 'string', required: true },
    description: { type: 'string' },
    startDate: { type: 'date', required: true },
    endDate: { type: 'date' },
    allocation: { type: 'number', required: true },
    // Issue #1869: the real, live write path for equity plans (the MCP
    // create-equity-plan tool, packages/opencap-mcp/dist/tools/equityPlans.js)
    // stores `sharesReserved`, and real production rows carry it — but this
    // schema never declared it. optionPoolCalculatorService reads it (it is
    // the only correct field read in that function); declaring it here is
    // what makes it visible to schema-driven tooling like #1811's numeric
    // field ledger, which derives its coverage by reading `type: 'number'`
    // declarations and silently excluded this real field as a result.
    sharesReserved: { type: 'number' },
    participants: { type: 'array' },
    VestingTerms: { type: 'object' },
    VestingStartDate: { type: 'date' },
    VestingEndDate: { type: 'date' },
    VestingSchedule: { type: 'string' },
    PlanType: { type: 'string', required: true, enum: PLAN_TYPES },
    AllocationType: { type: 'string', enum: ALLOCATION_TYPES },
    PlanAdministrator: { type: 'string' }
};

const baseModel = createModel('securities', equityPlanSchema);

/**
 * Issue #1675: this model shares the physical `securities` table with
 * ShareClass, SAFE and SAFEConversion (#1398), and was the one model on that
 * table with NO row-type predicate at all. It spreads `...baseModel`, so it
 * EXPORTS every base write seam (updateOne/updateMany/deleteOne/deleteMany,
 * findOneAnd*, findByIdAnd*, save) — `EquityPlan.deleteMany({ companyId })`
 * deleted the company's share classes, SAFEs and conversions — and its reads
 * only add a `_type` term, which ZeroDB accepts and ignores (it cannot filter
 * inside `row_data`; see `ZeroDBModel._scanPagesFor`), so its reads leaked too.
 *
 * Keyed on the `_type` STAMP plus `planId`, unlike its siblings' key-presence
 * predicates, because here the stamp is the positive identifier: `create` has
 * written `_type: 'equity_plan'` (after the caller's data, so it cannot be
 * overridden) since 68644e3b, the commit that created this model on ZeroDB, so
 * there is no unstamped legacy window to strand. None of the other three
 * models writes `_type` at all. `planId` presence alone would NOT do: nothing
 * stops a share class reserved for a plan from carrying that plan's id.
 */
const isEquityPlanRow = (row) => Boolean(
    row && typeof row === 'object' && !Array.isArray(row)
    && row.planId && row._type === 'equity_plan'
);

/** Keep only genuine equity-plan rows from a read of the shared table. */
const onlyEquityPlans = (rows) => (Array.isArray(rows) ? rows.filter(isEquityPlanRow) : []);

/**
 * Registered on the base INSTANCE, which is where the write seams (and the
 * base findOne/findById) resolve their target. Guarded call, as in
 * models/Investor.js, so a suite mocking `createModel` with a partial stub can
 * still load this module.
 */
if (typeof baseModel.setRowTypeGuard === 'function') {
    baseModel.setRowTypeGuard(isEquityPlanRow);
}

/**
 * Validate equity plan data
 * @param {Object} data - Equity plan data to validate
 * @returns {Object} Validation result with isValid and errors
 */
function validateEquityPlan(data) {
    const errors = [];

    if (!data.planId) {
        errors.push('planId is required');
    }

    if (!data.planName) {
        errors.push('planName is required');
    }

    if (!data.startDate) {
        errors.push('startDate is required');
    }

    if (data.allocation === undefined || data.allocation === null) {
        errors.push('allocation is required');
    }

    if (!data.PlanType) {
        errors.push('PlanType is required');
    } else if (!PLAN_TYPES.includes(data.PlanType)) {
        errors.push(`PlanType must be one of: ${PLAN_TYPES.join(', ')}`);
    }

    if (data.AllocationType && !ALLOCATION_TYPES.includes(data.AllocationType)) {
        errors.push(`AllocationType must be one of: ${ALLOCATION_TYPES.join(', ')}`);
    }

    return {
        isValid: errors.length === 0,
        errors
    };
}

const EquityPlan = {
    ...baseModel,
    PLAN_TYPES,
    ALLOCATION_TYPES,

    /**
     * Create a new equity plan with validation
     * @param {Object} data - Equity plan data
     * @returns {Object} Created equity plan
     */
    async create(data) {
        const validation = validateEquityPlan(data);
        if (!validation.isValid) {
            throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
        }

        const doc = {
            ...data,
            participants: data.participants || [],
            _type: 'equity_plan'
        };

        return baseModel.create(doc);
    },

    /**
     * Find equity plan by planId
     * @param {string} planId - Plan ID
     * @returns {Object|null} Equity plan or null
     */
    async findByPlanId(planId) {
        return baseModel.findOne({ planId, _type: 'equity_plan' });
    },

    /**
     * Find equity plans by type
     * @param {string} planType - Plan type
     * @param {Object} options - Query options
     * @returns {Array} Equity plans of type
     */
    async findByType(planType, options = {}) {
        if (!PLAN_TYPES.includes(planType)) {
            throw new Error(`Invalid PlanType: ${planType}`);
        }
        return onlyEquityPlans(await baseModel.find(
            { PlanType: planType, _type: 'equity_plan' },
            options
        ));
    },

    /**
     * Find active equity plans (no end date or end date in future)
     * @param {Object} options - Query options
     * @returns {Array} Active equity plans
     */
    async findActive(options = {}) {
        const allPlans = onlyEquityPlans(await baseModel.find({ _type: 'equity_plan' }, options));
        const now = new Date();
        return allPlans.filter(plan =>
            !plan.endDate || new Date(plan.endDate) > now
        );
    },

    /**
     * Find equity plans by participant
     * @param {string} participantId - Participant ID
     * @param {Object} options - Query options
     * @returns {Array} Equity plans with participant
     */
    async findByParticipant(participantId, options = {}) {
        const allPlans = onlyEquityPlans(await baseModel.find({ _type: 'equity_plan' }, options));
        return allPlans.filter(plan =>
            plan.participants && plan.participants.includes(participantId)
        );
    },

    /**
     * Add participant to equity plan
     * @param {string} planId - Plan ID
     * @param {string} participantId - Participant ID to add
     * @returns {Object} Updated equity plan
     */
    async addParticipant(planId, participantId) {
        // Issue #1500: this was read-modify-write on the whole participants
        // array with an unconditional $set filtered only by planId. Two
        // concurrent adds both read the pre-change array, each pushed its own
        // id onto its own copy, and whichever write landed second overwrote the
        // first — one addition silently lost, with the caller told it
        // succeeded because the return value is a fresh read and the write
        // result was never checked. 11th instance of this family
        // (#1261/#1263/#1264/#1289/#1304/#1334/#1361/#1428/#1437/#1489).
        //
        // NOT fixed with $addToSet, despite zerodbService implementing it
        // (#972/PR #1363). Checked rather than assumed: _applyOperators
        // computes `next[field] = [...arr, candidate]` on a row already read
        // into memory, so the operators are applied CLIENT-SIDE. They are a
        // convenience over manual array handling, not an atomic server-side
        // operation, and they carry exactly the same race. $addToSet here
        // would have looked like a fix and changed nothing.
        //
        // guardedMerge supplies what no write-layer operator in this stack
        // does: an optimistic expectedVersion check plus a re-read-and-
        // re-merge retry. `participants` is re-derived from the FRESHLY READ
        // row inside merge on every attempt, so a retry merges onto the
        // winner's write rather than over it.
        const existing = await this.findByPlanId(planId);
        if (!existing) {
            throw new Error(`Equity plan not found: ${planId}`);
        }

        // Short-circuit preserved: a no-op add should not bump __v and make a
        // concurrent legitimate write retry for nothing. Re-checked inside the
        // merge as well, since this read can itself be stale.
        if ((existing.participants || []).includes(participantId)) {
            return existing;
        }

        return guardedMerge({
            model: baseModel,
            filter: { planId, _type: 'equity_plan' },
            notFoundMessage: `Equity plan not found: ${planId}`,
            merge: (plan) => {
                const participants = [...(plan.participants || [])];
                if (!participants.includes(participantId)) {
                    participants.push(participantId);
                }
                return { participants };
            },
        });
    },

    /**
     * Remove participant from equity plan
     * @param {string} planId - Plan ID
     * @param {string} participantId - Participant ID to remove
     * @returns {Object} Updated equity plan
     */
    async removeParticipant(planId, participantId) {
        // Issue #1500: same shape as addParticipant above, and the mirror
        // failure mode — a removal racing an addition could lose either one
        // depending on which write landed second. The filter is re-derived from
        // the freshly read row on each attempt.
        return guardedMerge({
            model: baseModel,
            filter: { planId, _type: 'equity_plan' },
            notFoundMessage: `Equity plan not found: ${planId}`,
            merge: (plan) => ({
                participants: (plan.participants || []).filter(p => p !== participantId),
            }),
        });
    },

    /**
     * Find all equity plans (filtered by type)
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Array} Equity plans
     */
    async find(query = {}, options = {}) {
        return onlyEquityPlans(await baseModel.find({ ...query, _type: 'equity_plan' }, options));
    },

    /**
     * Find a single equity plan
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Object|null} Equity plan or null
     */
    async findOne(query = {}, options = {}) {
        return baseModel.findOne({ ...query, _type: 'equity_plan' }, options);
    },

    /**
     * Count equity plans matching query
     *
     * Issue #1675: counted through the guarded read — a transport count cannot
     * be post-filtered, so it would include share classes and SAFEs.
     * @param {Object} query - Query filter
     * @returns {number} Count
     */
    async countDocuments(query = {}) {
        return (await EquityPlan.find(query)).length;
    }
};

module.exports = EquityPlan;
