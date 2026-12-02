/**
 * Valuation409A Model
 * Feature: Issue #59 - Create 409A Valuation Request System
 * Migrated: ZeroDB Migration - Issue #175
 *
 * Implements workflow for requesting, tracking, and storing 409A valuations.
 */
const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

/**
 * Issue #1216: find a fair market value that is already stored on a valuation
 * record, checking the first-class field and then the persisted AI
 * reconciliation that produced it.
 *
 * Recovery of a stored number only — nothing here derives, estimates or
 * defaults an FMV. A record with none reports `null`, which is the honest
 * answer and lets a chart omit the point rather than plot a fiction.
 *
 * Note the explicit `!== undefined && !== null` rather than `||`: a stored 0 is
 * a real value and must not fall through to a different number. That
 * falsy-zero slip is how this bug class survives its own fix, and the #1234
 * exercise-price fix hit the same trap in the same codebase.
 *
 * @param {Object} valuation - a valuation row
 * @returns {number|null} the stored FMV, or null when none exists
 */
const resolveStoredFairMarketValue = (valuation) => {
    const candidates = [
        valuation?.fairMarketValue,
        valuation?.aiReconciliation?.finalFmvPerShare
    ];

    for (const candidate of candidates) {
        if (candidate === undefined || candidate === null || candidate === '') continue;
        const n = Number(candidate);
        if (Number.isFinite(n)) return n;
    }
    return null;
};

/**
 * Issue #1394: statuses at or past accountant sign-off, where #1108 now
 * requires a usable FMV. A record sitting in one of these WITHOUT one is a
 * defective record, not a workflow still in progress.
 */
const POST_APPROVAL_STATUSES = ['accountant_approved', 'released', 'completed', 'approved'];

/**
 * Issue #1394: say WHY a fair market value is missing, instead of leaving an
 * unexplained gap.
 *
 * #1108 closed the hole going forward — no valuation can reach sign-off or
 * release without a usable per-share FMV. It deliberately did not backfill
 * records already `released`, because inventing a number for a signed 409A is
 * its own compliance problem. So those records stay unplottable, and a consumer
 * could not tell "this valuation has not been valued yet" from "this valuation
 * was released without its FMV ever being persisted".
 *
 * Collapsing those two into a bare absence is what made #1216 read as a filter
 * bug: the history chart correctly rendered its empty state while the list
 * beside it showed two real valuations, with nothing explaining the difference.
 *
 * Audited the production record this was filed against (`val_353464ca-…`,
 * ainative-studio, `released`): `fairMarketValue`, `postMoneyValuation`,
 * `amount`, `aiReconciliation`, `aiReport`, `aiDCFResult`, `aiOPMResult` and
 * `financialInputs` are ALL absent, `documents` is empty, and `statusHistory`
 * holds only the `requested` entry while `status` reads `released` — it was
 * advanced by direct writes (`accountantSignatureRecord.userAgent` is
 * `curl/8.7.1`). There is genuinely no stored figure to recover, so the #1216
 * recovery path finds nothing either and a targeted repair is not available.
 *
 * Three states, so a consumer can be honest about each:
 *   'recorded'     — a usable FMV exists (on the field, or recovered per #1216)
 *   'pending'      — no FMV yet and the workflow has not reached sign-off.
 *                    Correct and expected; nothing to report.
 *   'not_recorded' — at or past sign-off with no FMV. The defect this issue is
 *                    about. A consumer should say "FMV not recorded" rather
 *                    than silently contribute nothing to a chart.
 *
 * Deliberately NOT done, per the issue's own out-of-scope note: no caller is
 * invited to plot null or zero. A flat $0.00/share line for a released 409A is
 * worse than an honest empty state — the same reason #1108 rejects zero.
 *
 * @param {Object} valuation - a valuation row
 * @param {number|null} fmv - the result of resolveStoredFairMarketValue
 * @returns {'recorded'|'pending'|'not_recorded'}
 */
const resolveFmvStatus = (valuation, fmv) => {
    if (fmv !== null && fmv > 0) return 'recorded';
    const status = String(valuation?.status || '').toLowerCase();
    return POST_APPROVAL_STATUSES.includes(status) ? 'not_recorded' : 'pending';
};

// Schema definition (for documentation and validation reference)
const schema = {
    // Unique identifier
    valuationId: { type: 'string', unique: true, index: true },

    // Company reference
    companyId: { type: 'string', required: true, index: true },

    // Request details
    requestedBy: { type: 'string', required: true },
    requestedAt: { type: 'date' },
    reason: {
        type: 'string',
        enum: [
            'annual_valuation',
            'fundraising_round',
            'material_event',
            'option_grant',
            'board_request',
            'audit_requirement',
            'other'
        ],
        required: true
    },
    reasonDetails: { type: 'string' },

    // Status workflow
    status: {
        type: 'string',
        enum: [
            'requested',
            'in_progress',
            'draft_received',
            'under_review',
            'approved',
            'expired',
            'cancelled'
        ],
        default: 'requested',
        required: true,
        index: true
    },

    // Valuation details
    fairMarketValue: { type: 'number', min: 0 },
    valuationMethod: { type: 'string', enum: ['income', 'market', 'asset', 'hybrid', 'other'] },
    effectiveDate: { type: 'date' },
    expirationDate: { type: 'date' },

    // Valuation firm
    valuationFirm: {
        name: { type: 'string' },
        contactName: { type: 'string' },
        contactEmail: { type: 'string' },
        phone: { type: 'string' },
        assignedAt: { type: 'date' }
    },

    // Timeline dates
    draftReceivedAt: { type: 'date' },
    reviewStartedAt: { type: 'date' },
    approvedAt: { type: 'date' },
    cancelledAt: { type: 'date' },

    // Document references
    documents: { type: 'array', items: {
        documentId: { type: 'string' },
        type: { type: 'string', enum: ['valuation_report', 'draft_report', 'supporting_data', 'board_approval', 'other'], required: true },
        name: { type: 'string' },
        uploadedAt: { type: 'date' },
        uploadedBy: { type: 'string' }
    }},

    // Board approval
    boardApproval: {
        approved: { type: 'boolean', default: false },
        approvedBy: { type: 'string' },
        approvedAt: { type: 'date' },
        resolution: { type: 'string' }
    },

    // Audit trail
    statusHistory: { type: 'array', items: {
        status: { type: 'string', required: true },
        changedAt: { type: 'date' },
        changedBy: { type: 'string' },
        reason: { type: 'string' },
        metadata: { type: 'object' }
    }},

    // Metadata
    notes: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    metadata: { type: 'object', default: {} },

    // Tracking
    createdBy: { type: 'string', required: true },
    updatedBy: { type: 'string' }
};

// Valid status transitions
const validTransitions = {
    requested: ['in_progress', 'cancelled'],
    in_progress: ['draft_received', 'cancelled'],
    draft_received: ['under_review', 'cancelled'],
    under_review: ['approved', 'draft_received', 'cancelled'],
    approved: ['expired'],
    expired: [],
    cancelled: []
};

// Create base model
const baseModel = createModel('valuations', schema);

/**
 * Issue #1636 (item 2): TWO models share the one physical `valuations` table.
 *
 *   models/Valuation409A.js     valuationId   (this file)
 *   models/ValuationPartner.js  partnerId     valuation firms / providers
 *
 * Unlike every earlier instance of this pattern, NEITHER model used a `_type`
 * discriminator — so there was no discrimination at all rather than an
 * asymmetry, and the generic reads below were bare passthroughs.
 *
 * `controllers/valuation409AExportController.js:668,781` calls
 * `Valuation409A.find({ companyId })` directly. A 409A is relied on for
 * STRIKE-PRICE DEFENSIBILITY and that export is auditor-facing, so a
 * valuation-firm record appearing there as a valuation is not cosmetic.
 * `findById` is the sharper edge: a partner row id resolving through it would
 * be treated as a 409A valuation by every caller downstream.
 *
 * 7th instance — #1398 `securities` (the precedent this copies), #1613
 * `financial_reports`, #1626 `stakeholders`, #1636 item 1 `audit_logs`, #1026,
 * #1033.
 *
 * FILTERED CLIENT-SIDE, as all of those do: ZeroDB cannot filter inside
 * `row_data` (documented at `ZeroDBModel._scanPagesFor`) and every field here
 * lives there, so naming a type term in the query would be accepted and then
 * ignored.
 *
 * Keyed on the PRESENCE of `valuationId`, with disjointness verified both ways:
 *
 *   1. NO migration needed, so existing production rows are correct
 *      immediately. Load-bearing: neither model has ever written `_type`, so a
 *      `_type`-based predicate would match nothing and empty both the
 *      valuation list AND the 409A export.
 *   2. `valuationId` is `{ unique: true, index: true }` and auto-generated in
 *      `create` (`val_${uuidv4()}`), so every genuine row has one.
 *   3. `ValuationPartner` never writes `valuationId`, and this file never
 *      writes `partnerId` — 0 occurrences each, so discrimination is exact in
 *      both directions.
 */
/*
 * Issue #1675: `valuationId` presence ALONE does not identify the row type.
 * Neither model in this table writes `_type`, and
 * `valuationPartnerController.updatePartner` `$set`s the request body minus a
 * deny-list that does not include `valuationId` — so a partner row can be made
 * to carry one and match `Valuation409A.deleteOne({ valuationId })`. A row
 * carrying `partnerId` (the partner's own key, which no valuation writes) is
 * therefore refused, exactly as ShareClass refuses a row carrying
 * `conversionId` (#2142). Mirrored in models/ValuationPartner.js, so a hybrid
 * row is owned by NEITHER model rather than writable through both.
 */
const isValuationRow = (row) => Boolean(
    row && typeof row === 'object' && !Array.isArray(row)
    && row.valuationId && !row.partnerId
);

/** Keep only genuine 409A valuation rows from a read of the shared table. */
const onlyValuations = (rows) => (Array.isArray(rows) ? rows.filter(isValuationRow) : []);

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
    baseModel.setRowTypeGuard(isValuationRow);
}

// Extended Valuation409A model with custom methods
const Valuation409A = {
    ...baseModel,
    tableName: 'valuations',
    schema,

    // Delegate core methods to baseModel (class methods aren't copied by spread)
    async find(query, options) {
        // #1636: excludes ValuationPartner rows in this shared table.
        return onlyValuations(await baseModel.find.call(baseModel, query, options));
    },

    async findOne(query, options) {
        const found = await baseModel.findOne.call(baseModel, query, options);
        return isValuationRow(found) ? found : null;
    },

    async findById(id, options) {
        // #1636: a partnerId passed here must NOT resolve to something callers
        // then treat as a 409A valuation.
        const found = await baseModel.findById.call(baseModel, id, options);
        return isValuationRow(found) ? found : null;
    },

    /**
     * Issue #1658: the WRITE methods, guarded for the same reason as the reads.
     *
     * #1649 guarded find/findOne/findById and #1654 guarded countDocuments, but
     * these two stayed bare passthroughs — the asymmetry #1654's own comment
     * warned about: "a guarded find beside an unguarded count invites the next
     * caller to pick the wrong one."
     *
     * Resolved through this model's OWN guarded `findOne`, so the discriminator
     * has exactly one definition and cannot drift from the reads.
     *
     * NOT currently exploitable — every call site builds its filter as
     * `val.valuationId ? { valuationId: val.valuationId } : { row_id: val.row_id }`
     * from an object already obtained via a guarded read, including
     * `valuation409AController.js:484`, which looked like it used a raw request
     * value but is preceded by a guarded `findOne` plus an ownership assertion.
     * So this is hardening, done while the guard is cheap and nothing depends
     * on the gap.
     *
     * A refusal is a no-op result, NOT a throw: that matches what every other
     * non-matching filter returns here, and an over-strict write guard destroys
     * data availability rather than merely hiding rows (#1007).
     * `isValuationRow` keys on `valuationId` being PRESENT, never on `_type`,
     * so a legacy row stays writable.
     */
    async updateOne(query, update, options) {
        const target = await Valuation409A.findOne(query, options);
        if (!target) return { modified_count: 0, matched_count: 0 };
        return baseModel.updateOne.call(baseModel, query, update, options);
    },

    async updateMany(query, update, options) {
        // Unbounded by construction, so it uses the guarded list: if no 409A
        // row matches, nothing is written at all.
        const targets = await Valuation409A.find(query, options);
        if (!targets || targets.length === 0) return { modified_count: 0, matched_count: 0 };
        return baseModel.updateMany.call(baseModel, query, update, options);
    },

    /**
     * #1658, destructive side. #818 is this repo's precedent for a filter bug
     * deleting every row of a table in production, so a foreign target means NO
     * delete request is issued at all, not merely a zero count reported.
     */
    async deleteOne(query) {
        const target = await Valuation409A.findOne(query);
        if (!target) return { deleted_count: 0 };
        return baseModel.deleteOne.call(baseModel, query);
    },

    async deleteMany(query) {
        const targets = await Valuation409A.find(query);
        if (!targets || targets.length === 0) return { deleted_count: 0 };
        return baseModel.deleteMany.call(baseModel, query);
    },

    /**
     * Issue #1636 follow-up: counted via the GUARDED read, not baseModel's
     * count.
     *
     * #1649 guarded find/findOne/findById but left this a bare passthrough, and
     * a count is the one read that CANNOT be post-filtered — the transport hands
     * back a number, so there are no rows left to discriminate. Measured on a
     * mixed table (one 409A row, one partner row, same company):
     *
     *   findByCompany('COMP-X')                 -> 1 row  (guarded, correct)
     *   countDocuments({ companyId: 'COMP-X' }) -> 2      (unguarded)
     *
     * That is worse than the pre-#1649 state rather than merely leftover: before
     * the fix both numbers were wrong CONSISTENTLY, whereas now
     * controllers/valuation409AController.js:180 sets `pagination.total` from
     * this count while `data` comes from the guarded read — so the total
     * disagrees with the number of rows the page can actually show, and a client
     * paginating on it asks for a page that comes back empty.
     *
     * Fetching rows in order to count them is the cost, accepted deliberately:
     * the figure is user-visible, and this model's reads are already
     * per-company rather than whole-table.
     */
    async countDocuments(query) {
        return (await this.find(query)).length;
    },

    /**
     * Create a new 409A valuation with generated valuationId
     * @param {Object} data - Valuation data
     * @returns {Object} Created valuation
     */
    async create(data) {
        const valuationData = {
            ...data,
            valuationId: data.valuationId || `val_${uuidv4()}`,
            status: data.status || 'requested',
            requestedAt: data.requestedAt || new Date().toISOString(),
            statusHistory: data.statusHistory || [{
                status: 'requested',
                changedAt: new Date().toISOString(),
                changedBy: data.createdBy,
                reason: 'Valuation request created'
            }],
            documents: data.documents || [],
            metadata: data.metadata || {}
        };
        return baseModel.create(valuationData);
    },

    /**
     * Check if valuation is expired
     * @param {Object} valuation - Valuation document
     * @returns {boolean}
     */
    isExpired(valuation) {
        if (!valuation.expirationDate) return false;
        return new Date() > new Date(valuation.expirationDate) && valuation.status === 'approved';
    },

    /**
     * Get days until expiration
     * @param {Object} valuation - Valuation document
     * @returns {number|null}
     */
    getDaysUntilExpiration(valuation) {
        if (!valuation.expirationDate) return null;
        const now = new Date();
        const diff = new Date(valuation.expirationDate) - now;
        return Math.ceil(diff / (1000 * 60 * 60 * 24));
    },

    /**
     * Check if valuation needs renewal reminder
     * @param {Object} valuation - Valuation document
     * @returns {boolean}
     */
    needsRenewalReminder(valuation) {
        if (!valuation.expirationDate || valuation.status !== 'approved') return false;
        const daysUntil = this.getDaysUntilExpiration(valuation);
        return daysUntil !== null && daysUntil <= 60 && daysUntil > 0;
    },

    /**
     * Check if status transition is valid
     * @param {string} currentStatus - Current status
     * @param {string} newStatus - New status
     * @returns {boolean}
     */
    canTransitionTo(currentStatus, newStatus) {
        return validTransitions[currentStatus]?.includes(newStatus) || false;
    },

    /**
     * Transition valuation to new status
     * @param {string} valuationId - Valuation ID
     * @param {string} newStatus - New status
     * @param {string} userId - User making the change
     * @param {string} reason - Reason for change
     * @param {Object} metadata - Additional metadata
     * @returns {Object} Updated valuation
     */
    /**
     * T1-4: State transition with optimistic locking to prevent TOCTOU race conditions.
     * Uses the version field (__v) to detect concurrent modifications.
     */
    async transitionTo(valuationId, newStatus, userId, reason = null, metadata = {}) {
        const valuation = await this.findOne({ valuationId });
        if (!valuation) {
            throw new Error('Valuation not found');
        }

        if (!this.canTransitionTo(valuation.status, newStatus)) {
            throw new Error(`Cannot transition from ${valuation.status} to ${newStatus}`);
        }

        const statusHistory = valuation.statusHistory || [];
        statusHistory.push({
            status: newStatus,
            changedAt: new Date().toISOString(),
            changedBy: userId,
            reason,
            metadata
        });

        const updateData = {
            status: newStatus,
            statusHistory,
            updatedBy: userId
        };

        // Set appropriate timestamp
        const timestampMap = {
            in_progress: null,
            draft_received: 'draftReceivedAt',
            under_review: 'reviewStartedAt',
            approved: 'approvedAt',
            cancelled: 'cancelledAt'
        };

        if (timestampMap[newStatus]) {
            updateData[timestampMap[newStatus]] = new Date().toISOString();
        }

        // Calculate expiration date when approved (12 months from effective date)
        if (newStatus === 'approved' && valuation.effectiveDate) {
            const expiration = new Date(valuation.effectiveDate);
            expiration.setFullYear(expiration.getFullYear() + 1);
            updateData.expirationDate = expiration.toISOString();
        }

        // Use version-aware update to prevent concurrent transitions
        await this.updateOne(
            { valuationId },
            { $set: updateData },
            { expectedVersion: valuation.__v }
        );
        return this.findOne({ valuationId });
    },

    /**
     * Assign valuation firm
     * @param {string} valuationId - Valuation ID
     * @param {Object} firmData - Firm data
     * @param {string} userId - User ID
     * @returns {Object} Updated valuation
     */
    async assignValuationFirm(valuationId, firmData, userId) {
        const valuation = await this.findOne({ valuationId });
        if (!valuation) {
            throw new Error('Valuation not found');
        }

        await this.updateOne({ valuationId }, {
            $set: {
                valuationFirm: {
                    ...firmData,
                    assignedAt: new Date().toISOString()
                },
                updatedBy: userId
            }
        });

        if (valuation.status === 'requested') {
            return this.transitionTo(valuationId, 'in_progress', userId, 'Valuation firm assigned');
        }

        return this.findOne({ valuationId });
    },

    /**
     * Receive draft valuation
     * @param {string} valuationId - Valuation ID
     * @param {Object} draftData - Draft data
     * @param {string} userId - User ID
     * @returns {Object} Updated valuation
     */
    async receiveDraft(valuationId, draftData, userId) {
        const valuation = await this.findOne({ valuationId });
        if (!valuation) {
            throw new Error('Valuation not found');
        }

        if (valuation.status !== 'in_progress') {
            throw new Error('Can only receive draft when valuation is in progress');
        }

        const updateData = { updatedBy: userId };
        if (draftData.fairMarketValue) {
            updateData.fairMarketValue = draftData.fairMarketValue;
        }
        if (draftData.valuationMethod) {
            updateData.valuationMethod = draftData.valuationMethod;
        }
        if (draftData.effectiveDate) {
            updateData.effectiveDate = draftData.effectiveDate;
        }

        await this.updateOne({ valuationId }, { $set: updateData });
        return this.transitionTo(valuationId, 'draft_received', userId, 'Draft report received', draftData);
    },

    /**
     * Start review
     * @param {string} valuationId - Valuation ID
     * @param {string} userId - User ID
     * @param {string} reviewNotes - Optional review notes
     * @returns {Object} Updated valuation
     */
    async startReview(valuationId, userId, reviewNotes = null) {
        const valuation = await this.findOne({ valuationId });
        if (!valuation) {
            throw new Error('Valuation not found');
        }

        if (valuation.status !== 'draft_received') {
            throw new Error('Can only start review after draft is received');
        }

        return this.transitionTo(valuationId, 'under_review', userId, reviewNotes || 'Review started');
    },

    /**
     * Approve valuation
     * @param {string} valuationId - Valuation ID
     * @param {string} userId - User ID
     * @param {Object} boardApprovalData - Optional board approval data
     * @returns {Object} Updated valuation
     */
    async approve(valuationId, userId, boardApprovalData = null) {
        const valuation = await this.findOne({ valuationId });
        if (!valuation) {
            throw new Error('Valuation not found');
        }

        if (valuation.status !== 'under_review') {
            throw new Error('Can only approve after review');
        }

        if (!valuation.fairMarketValue) {
            throw new Error('Fair market value must be set before approval');
        }

        if (!valuation.effectiveDate) {
            throw new Error('Effective date must be set before approval');
        }

        if (boardApprovalData) {
            await this.updateOne({ valuationId }, {
                $set: {
                    boardApproval: {
                        approved: true,
                        approvedBy: userId,
                        approvedAt: new Date().toISOString(),
                        resolution: boardApprovalData.resolution
                    }
                }
            });
        }

        return this.transitionTo(valuationId, 'approved', userId, 'Valuation approved');
    },

    /**
     * Add document to valuation
     * @param {string} valuationId - Valuation ID
     * @param {Object} documentData - Document data
     * @param {string} userId - User ID
     * @returns {Object} Updated valuation
     */
    async addDocument(valuationId, documentData, userId) {
        const valuation = await this.findOne({ valuationId });
        if (!valuation) {
            throw new Error('Valuation not found');
        }

        const documents = valuation.documents || [];
        documents.push({
            ...documentData,
            uploadedAt: new Date().toISOString(),
            uploadedBy: userId
        });

        await this.updateOne({ valuationId }, {
            $set: {
                documents,
                updatedBy: userId
            }
        });

        return this.findOne({ valuationId });
    },

    /**
     * Mark valuation as expired
     * @param {string} valuationId - Valuation ID
     * @returns {Object} Updated valuation
     */
    async markExpired(valuationId) {
        const valuation = await this.findOne({ valuationId });
        if (!valuation) {
            throw new Error('Valuation not found');
        }

        if (valuation.status !== 'approved') {
            throw new Error('Only approved valuations can expire');
        }

        const statusHistory = valuation.statusHistory || [];
        statusHistory.push({
            status: 'expired',
            changedAt: new Date().toISOString(),
            reason: 'Valuation expired after 12 months'
        });

        await this.updateOne({ valuationId }, {
            $set: {
                status: 'expired',
                statusHistory
            }
        });

        return this.findOne({ valuationId });
    },

    /**
     * Find valuations by company
     * @param {string} companyId - Company ID
     * @param {string} status - Optional status filter
     * @returns {Array} Valuations
     */
    async findByCompany(companyId, status = null) {
        const query = { companyId };
        if (status) query.status = status;
        return this.find(query, { sort: { createdAt: -1 } });
    },

    /**
     * Find current valuation for company
     * @param {string} companyId - Company ID
     * @returns {Object|null} Current valuation
     */
    async findCurrentValuation(companyId) {
        // Issue #2075: ordered HERE by a parsed timestamp, not by passing
        // `{ sort: { effectiveDate: -1 } }`.
        //
        // THE BUG THIS REPLACES. That option delegates ordering to the storage
        // layer, and both paths compare the raw value as a STRING:
        //
        //   remote — `ZeroDBModel.find` forwards `sort` to
        //            `zerodbService.queryTable`, which puts it on the wire.
        //   local  — `zerodbService._localQuery` sorts with bare `<` / `>` on
        //            `row_data[key]` (zerodbService.js:2637-2638).
        //
        // That is correct for ISO dates and wrong for anything else, and
        // `effectiveDate` genuinely can hold anything: it is declared
        // `{ type: 'date' }` above, but a declared type is not enforced at the
        // ZeroDB layer (#1189), and `receiveDraft` (:546) stores the caller's
        // value verbatim from `req.body`. So the #2015 shape reaches the
        // column, and 'March 15, 2026' begins with 'M' (0x4D) — above every
        // ISO date's '2' (0x32).
        //
        // WHY IT IS NOT SELF-CORRECTING. `approveValuation` (:477) derives
        // `expirationDate` from `effectiveDate` via `new Date(...)` +
        // `.toISOString()`, and 'March 15, 2026' parses fine — so such a row
        // gets a VALID ISO expiration twelve months out and passes the
        // unexpired filter below unchanged. A verbose-dated valuation from
        // within the last year is therefore both unexpired AND first in the
        // string order, and is returned as "current" over a genuinely newer
        // one. Measured: FMV 0.25 returned where 3.00 was correct.
        //
        // This is the same remedy #2064 built for the sibling call site in
        // services/stakeholderReportService.js, which was scoped to that file
        // and left this one — same field, same risk.
        //
        // An unparseable or absent date sorts LAST (never "latest"), so one
        // bad row cannot capture the strike-price basis. The explicit
        // -Infinity rather than letting NaN into the comparator is #2064's own
        // stated reason: NaN comparisons are all false, which makes the
        // comparator non-transitive and the resulting order input-dependent.
        //
        // ON THE PAGE SIZE, stated rather than assumed. `find` defaults to
        // `limit = 100`, so sorting in-process sorts the first page rather
        // than the table. That bound was already there — the previous call
        // inherited the same default — but it did move: the storage layer used
        // to pick its top 100 by the (broken) string order, and now an
        // arbitrary 100 are picked and ordered correctly. For this table that
        // is not a practical limit: a 409A is valid for twelve months
        // (:477-480), so 100 APPROVED valuations is a century of a company's
        // history, and the expiry filter below discards all but the current
        // one regardless. Raising the limit is therefore not worth the extra
        // page fetches on every call — but if this method is ever reused for a
        // table where rows accumulate, the limit must be revisited WITH the
        // sort, not separately.
        const valuations = await this.find({
            companyId,
            status: 'approved'
        });

        const asTime = (v) => {
            const t = new Date(v && v.effectiveDate).getTime();
            return Number.isFinite(t) ? t : -Infinity;
        };
        const newestFirst = [...valuations].sort((a, b) => asTime(b) - asTime(a));

        const now = new Date();
        return newestFirst.find(v => v.expirationDate && new Date(v.expirationDate) > now) || null;
    },

    /**
     * Find expiring valuations
     * @param {number} daysThreshold - Days threshold (default 60)
     * @returns {Array} Expiring valuations
     */
    async findExpiringValuations(daysThreshold = 60) {
        const thresholdDate = new Date();
        thresholdDate.setDate(thresholdDate.getDate() + daysThreshold);

        const valuations = await this.find({ status: 'approved' });
        const now = new Date();

        return valuations.filter(v =>
            v.expirationDate &&
            new Date(v.expirationDate) > now &&
            new Date(v.expirationDate) <= thresholdDate
        );
    },

    /**
     * Find and update expired valuations
     * @returns {Array} Expired valuations
     */
    async findExpiredValuations() {
        const valuations = await this.find({ status: 'approved' });
        const now = new Date();
        const expiredValuations = [];

        for (const valuation of valuations) {
            if (valuation.expirationDate && new Date(valuation.expirationDate) < now) {
                await this.markExpired(valuation.valuationId);
                expiredValuations.push(valuation);
            }
        }

        return expiredValuations;
    },

    /**
     * Get company valuation history
     *
     * Issue #1216: the frontend's "Valuation history" panel plots valuations
     * that carry a usable fair market value, and reported "No valuation history
     * to display" while the lists beside it rendered two real valuations from
     * the same data. This projection read the FMV from `v.fairMarketValue`
     * alone, and per #1108 that field is frequently ABSENT — the create path
     * writes it only when the caller supplies one, so for a manually-created
     * valuation the key does not exist. Every row came back with
     * `fairMarketValue: undefined`, nothing was plottable, and the panel
     * correctly reported nothing. The list endpoint returns whole records and
     * does not care about FMV, so it showed the same valuations: one dataset,
     * two answers about whether it exists.
     *
     * #1108 stops NEW records reaching a signed or released state with no FMV,
     * but deliberately does not invent figures for records that already exist.
     * This closes the other half: where a real computed FMV is ALREADY stored
     * on the record under a different key, find it instead of reporting a
     * blank. `aiReconciliation.finalFmvPerShare` is that key —
     * `valuation409AAgentService` persists the whole reconciliation object in
     * the same `$set` as `fairMarketValue`, so for an AI-generated valuation
     * the figure is recoverable from stored data.
     *
     * This recovers a persisted number; it does not derive, estimate or
     * guess one. A record with no FMV anywhere reports `null`, and such rows
     * are still returned rather than filtered out — this endpoint is also the
     * audit trail of valuations over time, so dropping them would hide the
     * requested/draft records the /valuations page legitimately lists.
     *
     * @param {string} companyId - Company ID
     * @returns {Array} Valuation history
     */
    async getCompanyValuationHistory(companyId) {
        // Issue #2095: ordered HERE by a parsed timestamp, not by passing
        // `{ sort: { effectiveDate: -1 } }` — the same remedy #2081 applied to
        // `findCurrentValuation` above, which was scoped to that one method
        // and left this sibling with the identical root cause.
        //
        // Delegating the sort hands ordering to the storage layer, and both
        // paths compare the raw value as a STRING: the remote one puts `sort`
        // on the wire, and `zerodbService._localQuery` sorts with bare
        // `<` / `>` on `row_data[key]` (zerodbService.js:2631-2638). That is
        // correct for ISO dates and wrong for anything else, and
        // `effectiveDate` can hold anything — declared `{ type: 'date' }`
        // above, but a declared type is not enforced at the ZeroDB layer
        // (#1189) and `receiveDraft` (:546) stores the caller's value verbatim
        // from `req.body`. 'March 15, 2026' starts with 'M' (0x4D), above
        // every ISO date's '2' (0x32), so it headed the list regardless of
        // chronology.
        //
        // SEVERITY, so nobody re-reads this as worse than it is: this feeds
        // the /valuations history / audit-trail list (#1216) — DISPLAY order.
        // Unlike `findCurrentValuation` it selects no authoritative figure, so
        // it mispriced nothing. Fixed because the cause is identical and sat
        // unfixed beside the method just repaired for it.
        //
        // An unparseable or absent date sorts LAST, never "newest", via an
        // explicit -Infinity rather than letting NaN into the comparator —
        // #2081's reason: NaN comparisons are all false, which makes the
        // comparator non-transitive and the order input-dependent.
        //
        // NOTE `findByCompany` (:686) keeps `{ sort: { createdAt: -1 } }` and
        // is CORRECT: `createdAt` is written only by
        // `ZeroDBModel._addTimestamps`, always via `new Date().toISOString()`,
        // and this model never accepts a caller-supplied value for it. For
        // equal-length ISO-8601 UTC strings, lexicographic IS chronological.
        // Pinned by test so a sweep for this pattern does not "fix" it.
        const fetched = await this.find({ companyId });

        const asTime = (v) => {
            const t = new Date(v && v.effectiveDate).getTime();
            return Number.isFinite(t) ? t : -Infinity;
        };
        const valuations = [...fetched].sort((a, b) => asTime(b) - asTime(a));

        return valuations.map(v => ({
            valuationId: v.valuationId,
            status: v.status,
            fairMarketValue: resolveStoredFairMarketValue(v),
            // Issue #1394: why the FMV is absent, so a consumer can distinguish
            // "not valued yet" from "released without its FMV persisted".
            fmvStatus: resolveFmvStatus(v, resolveStoredFairMarketValue(v)),
            effectiveDate: v.effectiveDate,
            expirationDate: v.expirationDate,
            reason: v.reason,
            createdAt: v.createdAt
        }));
    }
};

module.exports = Valuation409A;
