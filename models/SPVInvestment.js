/**
 * SPV Investment Model
 * Migrated: ZeroDB Migration - Issue #175
 *
 * Issue #123: Add SPV Nested Endpoints
 * Tracks investments made by investors in Special Purpose Vehicles (SPVs).
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');
// Issue #1829: the shared numeric coercion (#1779/#1784). ZeroDB returns
// numeric fields as STRINGS for real rows (#1220, measured on live data) and
// the base model enforces neither declared types nor `required` (#1189), so
// every sum over a stored numeric field needs it.
const { numericField } = require('../utils/numericField');

/**
 * Issue #2087: a truncated read must be distinguishable from a complete one.
 *
 * THE BUG. Every aggregation here reads through `ZeroDBModel.find`'s default
 * `limit = 100` with no pagination and no signal, so an SPV with more than 100
 * investment rows silently under-reported its totals — and
 * `wouldExceedEquityLimit`, computed from one of them, INVERTED IN THE
 * FAIL-OPEN DIRECTION. Measured on 150 active rows of 0.6% / $10,000 each:
 *
 *     rows in table 150, rows fetched 100
 *     true equity  90        reported  60.0000000000001
 *     true amount  1500000   reported  1000000
 *     wouldExceedEquityLimit(spv, 15), a real 90% -> 105%:  false
 *
 * The guard PERMITTED an allocation past 100%. This is the residual of #1829,
 * which fixed the CONCATENATION in these same functions and whose docblock
 * named the stakes: a wrong total here "does not merely display wrong — it
 * inverts a validation guard", and the false negative "surfaces later as an
 * SPV whose equity does not add up — unreconstructable after the fact".
 *
 * `findByDateRange` was worse: it fetches page one and filters IN MEMORY, so a
 * window whose rows all sit past row 100 returned a false EMPTY. Measured at
 * 0 of 50.
 *
 * WHY A MARKER RATHER THAN A BIGGER LIMIT. #2087 sets out two options for the
 * limit itself — a higher explicit limit (the one precedent is
 * `ComparableCompany.js:204`'s `{ limit: 1000 }`) or exhaustive paging — and
 * says the choice is an owner call because the repo has no pattern for the
 * latter. It also states the non-negotiable: "At minimum a total computed from
 * a truncated page should say so, so that wouldExceedEquityLimit can fail
 * CLOSED rather than open."
 *
 * That is what is implemented, because it is correct under EITHER option: a
 * guard that inverts fail-open on a silent cliff is wrong whichever limit is
 * chosen, and raising the limit alone only moves the cliff. The limit strategy
 * is left to the owner rather than guessed — see OPEN DECISION below.
 *
 * MECHANICS, following #1082/#1326's `queryFailed` marker. Non-enumerable, so
 * `Array.isArray`, `.length`, spread, iteration and `JSON.stringify` are
 * unchanged for every existing caller — the property that made that fix safe
 * across ~150 sites. Its documented cost is that the marker does NOT survive
 * `.map`, `.filter` or spread, which is exactly the trap `getInvestorBreakdown`
 * (filters per type) and `findByDateRange` (filters by date) fall into, so both
 * re-attach it explicitly.
 *
 * OPEN DECISION (deliberately NOT taken here): whether these reads should page
 * to exhaustion, or carry an explicit higher limit, or stay at one page with
 * callers handling the signal. Tracked on #2087. Whoever settles it should also
 * settle the three `SPVInvestment.find(...)` reads in `controllers/SPVNested.js`
 * — including the one inside `liquidateSPV`, which is a terminal money path —
 * which are untouched here because they overlap #1622's different defect at the
 * same lines.
 */
const TRUNCATION_MARK = 'readTruncated';

/** Tag a result as read from a truncated page. Non-enumerable, per #1082. */
const markTruncated = (value) => {
    if (value === null || typeof value !== 'object') return value;
    Object.defineProperty(value, TRUNCATION_MARK, {
        value: true, enumerable: false, writable: true, configurable: true
    });
    return value;
};

/** Did this read hit the page limit, as opposed to returning every row? */
const wasTruncated = (value) => Boolean(
    value && typeof value === 'object' && value[TRUNCATION_MARK]
);

/**
 * Run a read and mark its result when the page came back full.
 *
 * A full page is the only truncation signal available: `find` discards the
 * `total` that `queryTable` returns, so "did I see everything" cannot be
 * answered exactly. A result exactly equal to the limit is therefore treated
 * as possibly-truncated — conservative in the only safe direction, since the
 * alternative is a guard that fails open. The false positive is a refusal on an
 * SPV with exactly 100 investments, which is visible and reportable; the false
 * negative is #1829's unreconstructable one.
 */
const DEFAULT_PAGE_LIMIT = 100;

const readWithTruncationCheck = async (read) => {
    const rows = await read();
    const list = Array.isArray(rows) ? rows : [];
    if (list.length >= DEFAULT_PAGE_LIMIT) markTruncated(list);
    return list;
};

// Valid enums
const VALID_INVESTOR_TYPES = ['individual', 'institutional', 'accredited', 'qualified'];
const VALID_STATUSES = ['pending', 'active', 'redeemed', 'cancelled'];

// Validation functions
const validators = {
    isValidInvestorType: (type) => VALID_INVESTOR_TYPES.includes(type),
    isValidStatus: (status) => VALID_STATUSES.includes(status),
    isValidPositiveNumber: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0,
    isValidPercentage: (value) => validators.isValidPositiveNumber(value) && value <= 100
};

// Schema definition for documentation and validation
const spvInvestmentSchema = {
    spvId: { type: 'string', required: true },
    investorId: { type: 'string', required: true },
    investorName: { type: 'string', required: true },
    investorType: { type: 'string', enum: VALID_INVESTOR_TYPES, default: 'individual' },
    investmentAmount: { type: 'number', required: true, min: 0 },
    equityPercentage: { type: 'number', required: true, min: 0, max: 100 },
    investmentDate: { type: 'date', required: true },
    currency: { type: 'string', default: 'USD' },
    status: { type: 'string', enum: VALID_STATUSES, default: 'pending' },
    documents: { type: 'array' },
    notes: { type: 'string' },
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('spv_investments', spvInvestmentSchema);

// Extended SPVInvestment model with business logic
const SPVInvestment = {
    ...baseModel,
    tableName: 'spv_investments',
    schema: spvInvestmentSchema,
    validators,
    VALID_INVESTOR_TYPES,
    VALID_STATUSES,

    /**
     * Create a new SPV Investment with validation
     * @param {Object} data - Investment data
     * @returns {Object} Created investment
     */
    async create(data) {
        // Validate required fields
        if (!data.spvId) {
            throw new Error('SPV ID is required');
        }

        if (!data.investorId) {
            throw new Error('Investor ID is required');
        }

        if (!data.investorName) {
            throw new Error('Investor name is required');
        }

        // Validate investor type
        if (data.investorType && !validators.isValidInvestorType(data.investorType)) {
            throw new Error(`Invalid investor type. Valid types: ${VALID_INVESTOR_TYPES.join(', ')}`);
        }

        // Validate investment amount
        if (data.investmentAmount === undefined || data.investmentAmount === null) {
            throw new Error('Investment amount is required');
        }
        if (!validators.isValidPositiveNumber(data.investmentAmount)) {
            throw new Error('Investment amount must be a positive number');
        }

        // Validate equity percentage
        if (data.equityPercentage === undefined || data.equityPercentage === null) {
            throw new Error('Equity percentage is required');
        }
        if (!validators.isValidPercentage(data.equityPercentage)) {
            throw new Error('Equity percentage must be between 0 and 100');
        }

        // Validate investment date
        if (!data.investmentDate) {
            throw new Error('Investment date is required');
        }

        // Validate status
        if (data.status && !validators.isValidStatus(data.status)) {
            throw new Error(`Invalid status. Valid statuses: ${VALID_STATUSES.join(', ')}`);
        }

        // Set defaults
        if (!data.investorType) {
            data.investorType = 'individual';
        }
        if (!data.currency) {
            data.currency = 'USD';
        }
        if (!data.status) {
            data.status = 'pending';
        }
        if (!data.documents) {
            data.documents = [];
        }

        return baseModel.create.call(baseModel, data);
    },

    /**
     * Find investments by SPV ID
     * @param {string} spvId - SPV ID
     * @returns {Array} Investments for the SPV
     */
    async findBySPVId(spvId) {
        if (!spvId) return [];
        // Issue #2087: marked when the page came back full — see the module note.
        return readWithTruncationCheck(() => baseModel.find.call(baseModel, { spvId }));
    },

    /**
     * Find investments by investor ID
     * @param {string} investorId - Investor ID
     * @returns {Array} Investments by the investor
     */
    async findByInvestorId(investorId) {
        if (!investorId) return [];
        // Issue #2087: see findBySPVId.
        return readWithTruncationCheck(() => baseModel.find.call(baseModel, { investorId }));
    },

    /**
     * Find investments by status
     * @param {string} status - Investment status
     * @returns {Array} Investments with given status
     */
    async findByStatus(status) {
        if (!validators.isValidStatus(status)) return [];
        // Issue #2087: this read carries NO spvId, so its 100 rows are drawn
        // from across every SPV in the table — the truncation is effectively
        // arbitrary, which makes the signal more important here, not less.
        return readWithTruncationCheck(() => baseModel.find.call(baseModel, { status }));
    },

    /**
     * Find active investments for an SPV
     * @param {string} spvId - SPV ID
     * @returns {Array} Active investments
     */
    async findActiveInvestments(spvId) {
        if (!spvId) return [];
        // Issue #2087: the read every aggregation below consumes, and the one
        // whose truncation inverted wouldExceedEquityLimit.
        return readWithTruncationCheck(
            () => baseModel.find.call(baseModel, { spvId, status: 'active' })
        );
    },

    /**
     * Find investments by investor type
     * @param {string} investorType - Investor type
     * @returns {Array} Investments by investor type
     */
    async findByInvestorType(investorType) {
        if (!validators.isValidInvestorType(investorType)) return [];
        // Issue #2087: as findByStatus, this carries no spvId.
        return readWithTruncationCheck(
            () => baseModel.find.call(baseModel, { investorType })
        );
    },

    /**
     * Find investments within a date range
     * @param {string} spvId - SPV ID
     * @param {Date} startDate - Start date
     * @param {Date} endDate - End date
     * @returns {Array} Investments within date range
     */
    async findByDateRange(spvId, startDate, endDate) {
        const investments = await this.findBySPVId(spvId);
        const inWindow = investments.filter(inv => {
            const investmentDate = new Date(inv.investmentDate);
            return investmentDate >= startDate && investmentDate <= endDate;
        });
        // Issue #2087: THE MARKER TRAP. `.filter` builds a NEW array, so the
        // non-enumerable mark does not come with it (#1326 documents this
        // exactly). Re-attached, because this method's failure mode is the
        // worst of the set: it filters IN MEMORY over page one only, so a
        // window whose rows all sit past row 100 returned a false EMPTY —
        // measured at 0 of 50 — which reads as "no investments in this
        // period" rather than as a low total.
        if (wasTruncated(investments)) markTruncated(inWindow);
        return inWindow;
    },

    /**
     * Update investment status
     * @param {string} investmentId - Investment ID
     * @param {string} status - New status
     * @returns {Object} Updated investment
     */
    async updateStatus(investmentId, status) {
        if (!validators.isValidStatus(status)) {
            throw new Error(`Invalid status. Valid statuses: ${VALID_STATUSES.join(', ')}`);
        }

        return baseModel.findByIdAndUpdate.call(
            baseModel,
            investmentId,
            { $set: { status } },
            { new: true }
        );
    },

    /**
     * Add a document to an investment
     * @param {string} investmentId - Investment ID
     * @param {Object} document - Document data
     * @returns {Object} Updated investment
     */
    async addDocument(investmentId, document) {
        const investment = await baseModel.findById.call(baseModel, investmentId);
        if (!investment) {
            throw new Error('Investment not found');
        }

        const doc = {
            name: document.name,
            url: document.url,
            uploadedAt: new Date().toISOString()
        };

        const documents = investment.documents || [];
        documents.push(doc);

        return baseModel.findByIdAndUpdate.call(
            baseModel,
            investmentId,
            { $set: { documents } },
            { new: true }
        );
    },

    /**
     * Calculate total investment amount for an SPV
     * @param {string} spvId - SPV ID
     * @returns {number} Total investment amount
     */
    async getTotalInvestmentDetailed(spvId) {
        const investments = await this.findActiveInvestments(spvId);
        return {
            total: investments.reduce(
                (total, inv) => total + numericField(inv.investmentAmount), 0
            ),
            truncated: wasTruncated(investments)
        };
    },

    /**
     * Calculate total investment amount for an SPV
     * @param {string} spvId - SPV ID
     * @returns {number} Total investment amount
     */
    async getTotalInvestment(spvId) {
        const investments = await this.findActiveInvestments(spvId);
        // Issue #1829: `+ (x || 0)` does NOT protect against a string — '1000000'
        // is truthy, so it keeps the string and `+` concatenates:
        // 1M + 4M came back as '010000004000000'. The `|| 0` intent (absent
        // contributes nothing to a sum) is preserved by numericField's default
        // fallback of 0, which is correct for a TOTAL — unlike a price or a
        // limit, where a silent 0 is a wrong answer rather than an empty one.
        return investments.reduce((total, inv) => total + numericField(inv.investmentAmount), 0);
    },

    /**
     * Calculate total equity allocated for an SPV
     * @param {string} spvId - SPV ID
     * @returns {number} Total equity percentage
     */
    async getTotalEquityAllocatedDetailed(spvId) {
        const investments = await this.findActiveInvestments(spvId);
        return {
            total: investments.reduce(
                (total, inv) => total + numericField(inv.equityPercentage), 0
            ),
            truncated: wasTruncated(investments)
        };
    },

    /**
     * Calculate total equity allocated for an SPV
     * @param {string} spvId - SPV ID
     * @returns {number} Total equity percentage
     */
    async getTotalEquityAllocated(spvId) {
        const investments = await this.findActiveInvestments(spvId);
        // Issue #1829: see getTotalInvestment. This one feeds
        // wouldExceedEquityLimit below, so a concatenated total does not merely
        // display wrong — it inverts a validation guard.
        return investments.reduce((total, inv) => total + numericField(inv.equityPercentage), 0);
    },

    /**
     * Get investor breakdown for an SPV
     * @param {string} spvId - SPV ID
     * @returns {Object} Breakdown by investor type
     */
    async getInvestorBreakdown(spvId) {
        const investments = await this.findActiveInvestments(spvId);
        const breakdown = {};

        for (const type of VALID_INVESTOR_TYPES) {
            const typeInvestments = investments.filter(inv => inv.investorType === type);
            breakdown[type] = {
                count: typeInvestments.length,
                // Issue #1829: same concatenation as the two totals above.
                totalAmount: typeInvestments.reduce((sum, inv) => sum + numericField(inv.investmentAmount), 0),
                totalEquity: typeInvestments.reduce((sum, inv) => sum + numericField(inv.equityPercentage), 0)
            };
        }

        // Issue #2087: the marker trap again — `breakdown` is a fresh object
        // built from per-type `.filter` results, so nothing carries over. A
        // breakdown computed from one page is incomplete in every bucket.
        if (wasTruncated(investments)) markTruncated(breakdown);

        return breakdown;
    },

    /**
     * Check if equity allocation exceeds 100%
     * @param {string} spvId - SPV ID
     * @param {number} newEquityPercentage - New equity to add
     * @returns {boolean} True if would exceed 100%
     */
    async wouldExceedEquityLimit(spvId, newEquityPercentage) {
        // Issue #1829: this guard INVERTED, in both directions, and the
        // false-negative direction is the dangerous one.
        //
        // `getTotalEquityAllocated` returned a concatenated STRING, and the
        // caller-supplied `newEquityPercentage` can be a string too (a request
        // body carries `'25'`, not 25), so both sides of the `+` were suspect:
        //
        //   FALSE POSITIVE — rejects a legitimate allocation
        //     one 40% investment, asking about a further 25% (total 65%)
        //     currentTotal -> '040';  '040' + 25 -> '04025';  4025 > 100 -> TRUE
        //
        //   FALSE NEGATIVE — ALLOWS a real over-allocation
        //     one 0.5% investment, asking about a further 100% (total 100.5%)
        //     currentTotal -> '00.5'; '00.5' + 100 -> '00.5100'... compares as
        //     0.5100 > 100 -> FALSE, so the allocation is permitted and the SPV
        //     ends up past 100%
        //
        // The false positive is what users report ("the form is broken"). The
        // false negative is reported as nothing at all and surfaces later as an
        // SPV whose equity does not add up — unreconstructable after the fact,
        // the #1365 shape. Both directions are pinned by test.
        //
        // The fallback stays 0 for the stored total (absent allocations
        // contribute nothing) but the ARGUMENT is coerced with an explicit
        // fallback of 0 as well, so a non-numeric request value cannot sneak
        // past as NaN — `NaN > 100` is false, which is the fail-OPEN direction
        // on a limit check.
        //
        // Issue #2087: FAIL CLOSED WHEN THE TOTAL IS NOT KNOWABLE.
        //
        // #1829 fixed the concatenation; the read underneath it still
        // truncated at one 100-row page, which produced the IDENTICAL
        // inversion in the same fail-open direction. Measured on 150 active
        // rows totalling a real 90%: the page reported 60%, so a further 15%
        // computed as 75 and this returned `false` — permitting an allocation
        // that takes the SPV to 105%.
        //
        // A truncated total cannot support EITHER answer, so the honest
        // response is to refuse rather than to compute on a number known to be
        // short. Refusing is the direction that is reportable: an operator sees
        // the allocation rejected and can say so. The alternative is #1829's
        // own description of the other direction — "reported as nothing at all
        // and surfaces later as an SPV whose equity does not add up,
        // unreconstructable after the fact".
        //
        // Note this refuses even a tiny request: the point is that the answer
        // is unavailable, not that the arithmetic is redone on bad inputs.
        const { total, truncated } = await this.getTotalEquityAllocatedDetailed(spvId);
        if (truncated) return true;

        const currentTotal = numericField(total);
        const requestedEquity = numericField(newEquityPercentage);
        return (currentTotal + requestedEquity) > 100;
    },

    /**
     * Issue #2087: did this read stop at the page limit?
     *
     * The counterpart to the marker, and the reason it is exported rather than
     * private: any code whose CONCLUSION depends on having seen every
     * investment row — a total shown to an LP, a limit check, a final
     * distribution — needs to be able to ask. That is #1082's rule applied to
     * an aggregate rather than to a failed query.
     *
     * Works on the arrays the readers return and on the object
     * `getInvestorBreakdown` returns.
     *
     * @param {Array|Object} result - a value returned by a reader on this model
     * @returns {boolean}
     */
    readWasTruncated(result) {
        return wasTruncated(result);
    },

    /**
     * Issue #2087: alias of readWasTruncated for a breakdown object, so a
     * caller reads as what it is checking rather than as a type coincidence.
     * @param {Object} breakdown - from getInvestorBreakdown
     * @returns {boolean}
     */
    breakdownWasTruncated(breakdown) {
        return wasTruncated(breakdown);
    },

    /**
     * Get valid investor types
     * @returns {Array} Valid investor types
     */
    getValidInvestorTypes() {
        return [...VALID_INVESTOR_TYPES];
    },

    /**
     * Get valid statuses
     * @returns {Array} Valid statuses
     */
    getValidStatuses() {
        return [...VALID_STATUSES];
    },

    // Expose base model methods
    find: baseModel.find.bind(baseModel),
    findOne: baseModel.findOne.bind(baseModel),
    findById: baseModel.findById.bind(baseModel),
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

module.exports = SPVInvestment;
