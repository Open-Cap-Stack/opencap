/**
 * Integration Module Model
 *
 * Migrated: ZeroDB Migration - Issue #175
 *
 * Manages external tool integrations and their configurations.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

const integrationSchema = {
    IntegrationID: { type: 'string', required: true, unique: true },
    ToolName: { type: 'string', required: true },
    Description: { type: 'string' },
    Link: { type: 'string' }
};

const baseModel = createModel('companies', integrationSchema);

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
 * Every read below already names `_type: 'integration_module'`, which reads as
 * protection and is not: ZeroDB cannot filter inside `row_data` (documented at
 * `ZeroDBModel._scanPagesFor`) and `_type` lives there, so the term is accepted
 * and silently ignored. #1626 established this empirically for the
 * `stakeholders` table and #1636 items 1-2 confirmed it again. So these reads
 * were returning COMPANY rows as integration module records.
 *
 * The `_type` terms are KEPT in the queries deliberately: they are correct, and
 * become effective for free if ZeroDB ever gains `row_data` filtering.
 *
 * Keyed on the PRESENCE of `IntegrationID`, this model's own `required: true`,
 * `unique: true` key field (schema :13, enforced by `validateIntegration`
 * below), which no Company row carries. Needs no migration of existing rows.
 */
const isIntegrationModuleRow = (row) => Boolean(row && typeof row === 'object' && row.IntegrationID);

/** Keep only genuine integration module rows from a read of the shared table. */
const onlyIntegrationModuleRows = (rows) => (Array.isArray(rows) ? rows.filter(isIntegrationModuleRow) : []);

/**
 * Issue #1675: register the SAME predicate on the base instance, so the write
 * seams (`updateOne`/`updateMany`/`deleteOne`/`deleteMany`) refuse a row these
 * reads would refuse.
 *
 * Needed because a guard installed on the exported object literal below is
 * invisible to those seams: they resolve their target via `this.findOne` /
 * `this.find` on the base INSTANCE, which is a different object. This model's
 * `updateByIntegrationId/deleteByIntegrationId` was the reproduced case in #1675 — its write filters are
 * `{ IntegrationID }` plus a `_type` term that does nothing, so a Company row
 * with a colliding key matched and was written.
 *
 * Reusing `isIntegrationModuleRow` rather than writing a second predicate is the point:
 * the read and write sides cannot then drift apart.
 */
baseModel.setRowTypeGuard(isIntegrationModuleRow);

/**
 * Validate integration data
 * @param {Object} data - Integration data to validate
 * @returns {Object} Validation result with isValid and errors
 */
function validateIntegration(data) {
    const errors = [];

    if (!data.IntegrationID) {
        errors.push('IntegrationID is required');
    }

    if (!data.ToolName) {
        errors.push('ToolName is required');
    }

    return {
        isValid: errors.length === 0,
        errors
    };
}

const IntegrationModule = {
    ...baseModel,

    /**
     * Create a new integration with validation
     * @param {Object} data - Integration data
     * @returns {Object} Created integration
     */
    async create(data) {
        const validation = validateIntegration(data);
        if (!validation.isValid) {
            throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
        }

        // Check for duplicate IntegrationID
        const existing = await this.findByIntegrationId(data.IntegrationID);
        if (existing) {
            const error = new Error(`Duplicate key error: IntegrationID ${data.IntegrationID} already exists`);
            error.code = 11000;
            throw error;
        }

        const doc = {
            ...data,
            _type: 'integration_module'
        };

        return baseModel.create(doc);
    },

    /**
     * Find integration by IntegrationID
     * @param {string} integrationId - Integration ID
     * @returns {Object|null} Integration or null
     */
    async findByIntegrationId(integrationId) {
        // #1636: a Company row must not resolve as an integration module.
        const found = await baseModel.findOne({ IntegrationID: integrationId, _type: 'integration_module' });
        return isIntegrationModuleRow(found) ? found : null;
    },

    /**
     * Find integrations by tool name
     * @param {string} toolName - Tool name
     * @param {Object} options - Query options
     * @returns {Array} Integrations with tool name
     */
    async findByToolName(toolName, options = {}) {
        return onlyIntegrationModuleRows(await baseModel.find(
            { ToolName: toolName, _type: 'integration_module' },
            options
        ));
    },

    /**
     * Update integration
     * @param {string} integrationId - Integration ID
     * @param {Object} updateData - Data to update
     * @returns {Object|null} Updated integration
     */
    async updateByIntegrationId(integrationId, updateData) {
        await baseModel.updateOne(
            { IntegrationID: integrationId, _type: 'integration_module' },
            { $set: updateData }
        );
        return this.findByIntegrationId(integrationId);
    },

    /**
     * Delete integration
     * @param {string} integrationId - Integration ID
     * @returns {Object} Delete result
     */
    async deleteByIntegrationId(integrationId) {
        return baseModel.deleteOne({ IntegrationID: integrationId, _type: 'integration_module' });
    },

    /**
     * Find all integrations (filtered by type)
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Array} Integrations
     */
    async find(query = {}, options = {}) {
        // #1636: the `_type` term above is inert (ZeroDB cannot filter inside
        // row_data), so the client-side guard is what actually excludes
        // Company rows from this shared table.
        return onlyIntegrationModuleRows(await baseModel.find({ ...query, _type: 'integration_module' }, options));
    },

    /**
     * Find a single integration
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Object|null} Integration or null
     */
    async findOne(query = {}, options = {}) {
        const found = await baseModel.findOne({ ...query, _type: 'integration_module' }, options);
        return isIntegrationModuleRow(found) ? found : null;
    },

    /**
     * #1636: findById was NOT defined in this literal and so arrived from
     * `...baseModel` as a pre-bound, unguarded base method — a gap the
     * discrimination test caught by inspecting the exported function rather
     * than by exercising a read. Defining it here overrides the spread.
     *
     * @param {string} id - Row id
     * @param {Object} options - Query options
     * @returns {Object|null} the row, or null when it is not a integration module row
     */
    async findById(id, options = {}) {
        const found = await baseModel.findById(id, options);
        return isIntegrationModuleRow(found) ? found : null;
    },

    /**
     * Count integrations matching query
     * @param {Object} query - Query filter
     * @returns {number} Count
     */
    async countDocuments(query = {}) {
        // #1636: derived from the guarded read rather than delegated, so a
        // count cannot include Company rows the list excludes.
        return (await this.find(query)).length;
    }
};

module.exports = IntegrationModule;
