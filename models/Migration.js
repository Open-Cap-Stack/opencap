/**
 * Migration Model
 *
 * Migrated: ZeroDB Migration - Issue #175
 *
 * Tracks database migrations and their status for schema evolution.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

const migrationSchema = {
    name: { type: 'string', required: true, unique: true },
    description: { type: 'string' },
    applied: { type: 'boolean', default: false },
    registered: { type: 'date' },
    appliedAt: { type: 'date' },
    version: { type: 'number' },
    error: {
        message: { type: 'string' },
        stack: { type: 'string' },
        occurredAt: { type: 'date' }
    }
};

const baseModel = createModel('companies', migrationSchema);

/**
 * Issue #1636 (item 3): a MIRROR half of the `companies` shared-table leak.
 *
 * FOUR models write to the one physical `companies` table:
 *
 *   models/Company.js                companyId
 *   models/Migration.js              name           (this file)
 *   models/Migration.js              name
 *   models/integrationModel.js       IntegrationID
 *   models/investmentTrackerModel.js TrackID
 *
 * See the long note in models/Company.js for the mechanism, the measured
 * severity, and why `companyId` presence is the right predicate on THIS table
 * while it would have been wrong on `valuations` (item 2).
 *
 * Every read below already names `_type: 'migration'`, which reads as
 * protection and is not: ZeroDB cannot filter inside `row_data` (documented at
 * `ZeroDBModel._scanPagesFor`) and `_type` lives there, so the term is accepted
 * and silently ignored. #1626 established this empirically for the
 * `stakeholders` table and #1636 items 1-2 confirmed it again. So these reads
 * were returning COMPANY rows as migration records.
 *
 * The `_type` terms are KEPT in the queries deliberately: they are correct, and
 * become effective for free if ZeroDB ever gains `row_data` filtering.
 *
 * Keyed on the ABSENCE of `companyId` plus the presence of this model's own
 * `name` — symmetric with `Company.isCompanyRow` so the two cannot disagree
 * about which rows belong to whom, and requiring no migration of existing rows.
 * `companyId` is `required: true` on every Company row and has 0 occurrences in
 * this file.
 *
 * Matters most at `getPending`/`getApplied` below: a company row surfacing
 * there would be handed to a migration runner as an unapplied migration.
 */
const isMigrationRow = (row) => Boolean(row && typeof row === 'object' && !row.companyId && row.name);

/** Keep only genuine migration rows from a read of the shared table. */
const onlyMigrationRows = (rows) => (Array.isArray(rows) ? rows.filter(isMigrationRow) : []);

/**
 * Issue #1675: register the SAME predicate on the base instance, so the write
 * seams (`updateOne`/`updateMany`/`deleteOne`/`deleteMany`) refuse a row these
 * reads would refuse.
 *
 * Needed because a guard installed on the exported object literal below is
 * invisible to those seams: they resolve their target via `this.findOne` /
 * `this.find` on the base INSTANCE, which is a different object. This model's
 * `deleteByName` was the reproduced case in #1675 — its write filters are
 * `{ name }` plus a `_type` term that does nothing, so a Company row
 * with a colliding key matched and was written.
 *
 * Reusing `isMigrationRow` rather than writing a second predicate is the point:
 * the read and write sides cannot then drift apart.
 */
baseModel.setRowTypeGuard(isMigrationRow);

/**
 * Validate migration data
 * @param {Object} data - Migration data to validate
 * @returns {Object} Validation result with isValid and errors
 */
function validateMigration(data) {
    const errors = [];

    if (!data.name || !data.name.trim()) {
        errors.push('name is required');
    }

    return {
        isValid: errors.length === 0,
        errors
    };
}

const Migration = {
    ...baseModel,

    /**
     * Create a new migration with validation
     * @param {Object} data - Migration data
     * @returns {Object} Created migration
     */
    async create(data) {
        const validation = validateMigration(data);
        if (!validation.isValid) {
            throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
        }

        // Check for duplicate name
        const existing = await this.findByName(data.name);
        if (existing) {
            const error = new Error(`Duplicate key error: migration name ${data.name} already exists`);
            error.code = 11000;
            throw error;
        }

        const doc = {
            ...data,
            name: data.name.trim(),
            applied: data.applied || false,
            registered: data.registered || new Date().toISOString(),
            appliedAt: data.applied ? (data.appliedAt || new Date().toISOString()) : null,
            _type: 'migration'
        };

        return baseModel.create(doc);
    },

    /**
     * Find migration by name
     * @param {string} name - Migration name
     * @returns {Object|null} Migration or null
     */
    async findByName(name) {
        // #1636: a Company row must not resolve as a migration here.
        const found = await baseModel.findOne({ name, _type: 'migration' });
        return isMigrationRow(found) ? found : null;
    },

    /**
     * Get pending migrations (not yet applied)
     * @returns {Array} Pending migrations sorted by registered date
     */
    async getPending() {
        // #1636: without this guard a Company row reaches a migration
        // runner as an unapplied migration.
        return onlyMigrationRows(await baseModel.find(
            { applied: false, _type: 'migration' },
            { sort: { registered: 1 } }
        ));
    },

    /**
     * Get applied migrations
     * @returns {Array} Applied migrations sorted by appliedAt date
     */
    async getApplied() {
        return onlyMigrationRows(await baseModel.find(
            { applied: true, _type: 'migration' },
            { sort: { appliedAt: 1 } }
        ));
    },

    /**
     * Mark a migration as applied
     * @param {string} name - Migration name
     * @returns {Object|null} Updated migration
     */
    async markApplied(name) {
        await baseModel.updateOne(
            { name, _type: 'migration' },
            { $set: { applied: true, appliedAt: new Date().toISOString() } }
        );
        return this.findByName(name);
    },

    /**
     * Mark a migration as rolled back
     * @param {string} name - Migration name
     * @returns {Object|null} Updated migration
     */
    async markRolledBack(name) {
        await baseModel.updateOne(
            { name, _type: 'migration' },
            { $set: { applied: false, appliedAt: null } }
        );
        return this.findByName(name);
    },

    /**
     * Record migration error
     * @param {string} name - Migration name
     * @param {Error} error - Error object
     * @returns {Object|null} Updated migration
     */
    async recordError(name, error) {
        await baseModel.updateOne(
            { name, _type: 'migration' },
            {
                $set: {
                    error: {
                        message: error.message,
                        stack: error.stack,
                        occurredAt: new Date().toISOString()
                    }
                }
            }
        );
        return this.findByName(name);
    },

    /**
     * Clear migration error
     * @param {string} name - Migration name
     * @returns {Object|null} Updated migration
     */
    async clearError(name) {
        await baseModel.updateOne(
            { name, _type: 'migration' },
            { $set: { error: null } }
        );
        return this.findByName(name);
    },

    /**
     * Get migrations with errors
     * @returns {Array} Migrations that have errors
     */
    async getWithErrors() {
        const allMigrations = onlyMigrationRows(await baseModel.find({ _type: 'migration' }));
        return allMigrations.filter(m => m.error && m.error.message);
    },

    /**
     * Delete migration
     * @param {string} name - Migration name
     * @returns {Object} Delete result
     */
    async deleteByName(name) {
        return baseModel.deleteOne({ name, _type: 'migration' });
    },

    /**
     * Find all migrations (filtered by type)
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Array} Migrations
     */
    async find(query = {}, options = {}) {
        // #1636: the `_type` term above is inert (ZeroDB cannot filter inside
        // row_data), so the client-side guard is what actually excludes
        // Company rows from this shared table.
        return onlyMigrationRows(await baseModel.find({ ...query, _type: 'migration' }, options));
    },

    /**
     * Find a single migration
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Object|null} Migration or null
     */
    async findOne(query = {}, options = {}) {
        const found = await baseModel.findOne({ ...query, _type: 'migration' }, options);
        return isMigrationRow(found) ? found : null;
    },

    /**
     * #1636: findById was NOT defined in this literal and so arrived from
     * `...baseModel` as a pre-bound, unguarded base method — a gap the
     * discrimination test caught by inspecting the exported function rather
     * than by exercising a read. Defining it here overrides the spread.
     *
     * @param {string} id - Row id
     * @param {Object} options - Query options
     * @returns {Object|null} the row, or null when it is not a migration row
     */
    async findById(id, options = {}) {
        const found = await baseModel.findById(id, options);
        return isMigrationRow(found) ? found : null;
    },

    /**
     * Count migrations matching query
     * @param {Object} query - Query filter
     * @returns {number} Count
     */
    async countDocuments(query = {}) {
        // #1636: derived from the guarded read rather than delegated, so a
        // count cannot include Company rows the list excludes.
        return (await this.find(query)).length;
    }
};

module.exports = Migration;
