/**
 * Investment Tracker Model
 *
 * Migrated: ZeroDB Migration - Issue #175
 *
 * Tracks investments including company, equity percentage, and current value.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

const trackerSchema = {
    TrackID: { type: 'string', required: true, unique: true },
    Company: { type: 'string' },
    EquityPercentage: { type: 'number' },
    CurrentValue: { type: 'number' }
};

const baseModel = createModel('companies', trackerSchema);

/**
 * Issue #1636 (item 3): a MIRROR half of the `companies` shared-table leak.
 *
 * FOUR models write to the one physical `companies` table:
 *
 *   models/Company.js                companyId
 *   models/Migration.js              name
 *   models/integrationModel.js       IntegrationID
 *   models/investmentTrackerModel.js TrackID
 *
 * See the long note in models/Company.js for the mechanism, the measured
 * severity, and why `companyId` presence is the right predicate on THIS table
 * while it would have been wrong on `valuations` (item 2).
 *
 * Every read below already names `_type: 'investment_tracker'`, which reads as
 * protection and is not: ZeroDB cannot filter inside `row_data` (documented at
 * `ZeroDBModel._scanPagesFor`) and `_type` lives there, so the term is accepted
 * and silently ignored. #1626 established this empirically for the
 * `stakeholders` table and #1636 items 1-2 confirmed it again. So these reads
 * were returning COMPANY rows as investment tracker records.
 *
 * The `_type` terms are KEPT in the queries deliberately: they are correct, and
 * become effective for free if ZeroDB ever gains `row_data` filtering.
 *
 * Keyed on the PRESENCE of `TrackID`, this model's own required key field
 * (enforced by `validateTracker` below), which no Company row carries. Needs no
 * migration of existing rows.
 *
 * Note this model's `Company` field is a company NAME string rather than an id,
 * so it is not a tenancy key and does not collide with Company's `companyId`.
 *
 * Matters most at the portfolio aggregates below, which sum `CurrentValue` and
 * `EquityPercentage` over whatever `find` returned.
 */
const isInvestmentTrackerRow = (row) => Boolean(row && typeof row === 'object' && row.TrackID);

/** Keep only genuine investment tracker rows from a read of the shared table. */
const onlyInvestmentTrackerRows = (rows) => (Array.isArray(rows) ? rows.filter(isInvestmentTrackerRow) : []);

/**
 * Issue #1675: register the SAME predicate on the base instance, so the write
 * seams (`updateOne`/`updateMany`/`deleteOne`/`deleteMany`) refuse a row these
 * reads would refuse.
 *
 * Needed because a guard installed on the exported object literal below is
 * invisible to those seams: they resolve their target via `this.findOne` /
 * `this.find` on the base INSTANCE, which is a different object. This model's
 * `updateByTrackId/deleteByTrackId` was the reproduced case in #1675 — its write filters are
 * `{ TrackID }` plus a `_type` term that does nothing, so a Company row
 * with a colliding key matched and was written.
 *
 * Reusing `isInvestmentTrackerRow` rather than writing a second predicate is the point:
 * the read and write sides cannot then drift apart.
 */
baseModel.setRowTypeGuard(isInvestmentTrackerRow);

/**
 * Validate investment tracker data
 * @param {Object} data - Investment tracker data to validate
 * @returns {Object} Validation result with isValid and errors
 */
function validateTracker(data) {
    const errors = [];

    if (!data.TrackID) {
        errors.push('TrackID is required');
    }

    return {
        isValid: errors.length === 0,
        errors
    };
}

const InvestmentTracker = {
    ...baseModel,

    /**
     * Create a new investment tracker with validation
     * @param {Object} data - Investment tracker data
     * @returns {Object} Created investment tracker
     */
    async create(data) {
        const validation = validateTracker(data);
        if (!validation.isValid) {
            throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
        }

        // Check for duplicate TrackID
        const existing = await this.findByTrackId(data.TrackID);
        if (existing) {
            const error = new Error(`Duplicate key error: TrackID ${data.TrackID} already exists`);
            error.code = 11000;
            throw error;
        }

        const doc = {
            ...data,
            _type: 'investment_tracker'
        };

        return baseModel.create(doc);
    },

    /**
     * Find investment tracker by TrackID
     * @param {string} trackId - Track ID
     * @returns {Object|null} Investment tracker or null
     */
    async findByTrackId(trackId) {
        // #1636: a Company row must not resolve as an investment tracker.
        const found = await baseModel.findOne({ TrackID: trackId, _type: 'investment_tracker' });
        return isInvestmentTrackerRow(found) ? found : null;
    },

    /**
     * Find investment trackers by company
     * @param {string} company - Company name
     * @param {Object} options - Query options
     * @returns {Array} Investment trackers for company
     */
    async findByCompany(company, options = {}) {
        return onlyInvestmentTrackerRows(await baseModel.find(
            { Company: company, _type: 'investment_tracker' },
            options
        ));
    },

    /**
     * Update investment tracker values
     * @param {string} trackId - Track ID
     * @param {Object} updateData - Data to update
     * @returns {Object|null} Updated investment tracker
     */
    async updateByTrackId(trackId, updateData) {
        await baseModel.updateOne(
            { TrackID: trackId, _type: 'investment_tracker' },
            { $set: updateData }
        );
        return this.findByTrackId(trackId);
    },

    /**
     * Delete investment tracker
     * @param {string} trackId - Track ID
     * @returns {Object} Delete result
     */
    async deleteByTrackId(trackId) {
        return baseModel.deleteOne({ TrackID: trackId, _type: 'investment_tracker' });
    },

    /**
     * Get total portfolio value
     * @returns {number} Total current value across all trackers
     */
    async getTotalPortfolioValue() {
        const trackers = onlyInvestmentTrackerRows(await baseModel.find({ _type: 'investment_tracker' }));
        return trackers.reduce((total, tracker) => total + (tracker.CurrentValue || 0), 0);
    },

    /**
     * Get total equity percentage
     * @returns {number} Total equity percentage across all trackers
     */
    async getTotalEquityPercentage() {
        const trackers = onlyInvestmentTrackerRows(await baseModel.find({ _type: 'investment_tracker' }));
        return trackers.reduce((total, tracker) => total + (tracker.EquityPercentage || 0), 0);
    },

    /**
     * Find all investment trackers (filtered by type)
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Array} Investment trackers
     */
    async find(query = {}, options = {}) {
        // #1636: the `_type` term above is inert (ZeroDB cannot filter inside
        // row_data), so the client-side guard is what actually excludes
        // Company rows from this shared table.
        return onlyInvestmentTrackerRows(await baseModel.find({ ...query, _type: 'investment_tracker' }, options));
    },

    /**
     * Find a single investment tracker
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Object|null} Investment tracker or null
     */
    async findOne(query = {}, options = {}) {
        const found = await baseModel.findOne({ ...query, _type: 'investment_tracker' }, options);
        return isInvestmentTrackerRow(found) ? found : null;
    },

    /**
     * #1636: findById was NOT defined in this literal and so arrived from
     * `...baseModel` as a pre-bound, unguarded base method — a gap the
     * discrimination test caught by inspecting the exported function rather
     * than by exercising a read. Defining it here overrides the spread.
     *
     * @param {string} id - Row id
     * @param {Object} options - Query options
     * @returns {Object|null} the row, or null when it is not a investment tracker row
     */
    async findById(id, options = {}) {
        const found = await baseModel.findById(id, options);
        return isInvestmentTrackerRow(found) ? found : null;
    },

    /**
     * Count investment trackers matching query
     * @param {Object} query - Query filter
     * @returns {number} Count
     */
    async countDocuments(query = {}) {
        // #1636: derived from the guarded read rather than delegated, so a
        // count cannot include Company rows the list excludes.
        return (await this.find(query)).length;
    }
};

module.exports = InvestmentTracker;
