/**
 * SAFE Model (Simple Agreement for Future Equity)
 * Feature: Issue #64 - Create SAFE Data Model and Core Workflow
 * Migrated: ZeroDB Migration - Issue #175
 */
const { createModel } = require('./base/ZeroDBModel');
const { guardedTransition } = require('./base/guardedTransition');
const { v4: uuidv4 } = require('uuid');

// Schema definition (for documentation and validation reference)
const schema = {
    // Unique identifier
    safeId: { type: 'string', unique: true, index: true },

    // Company reference
    companyId: { type: 'string', required: true, index: true },

    // Investor information
    investorId: { type: 'string', required: true, index: true },
    investorName: { type: 'string', required: true },
    investorEmail: { type: 'string' },
    investorType: { type: 'string', enum: ['individual', 'entity', 'fund'], default: 'individual' },

    // Investment terms
    investmentAmount: { type: 'number', required: true, min: 0 },
    currency: { type: 'string', default: 'USD', enum: ['USD', 'EUR', 'GBP', 'CAD', 'AUD'] },
    safeType: { type: 'string', enum: ['post-money', 'pre-money', 'mfn'], default: 'post-money', required: true },
    valuationCap: { type: 'number', min: 0 },
    discountRate: { type: 'number', min: 0, max: 1 },
    proRataRights: { type: 'boolean', default: false },

    // Status workflow
    status: {
        type: 'string',
        enum: ['draft', 'sent', 'fully_signed', 'funded', 'converted', 'cancelled', 'expired'],
        default: 'draft',
        required: true,
        index: true
    },

    // Issue #2091: the amount ACTUALLY received, as distinct from
    // `investmentAmount` (line 25), which is the amount COMMITTED. The two
    // differ whenever a wire arrives short, in tranches, or with fees netted
    // out, and before this issue there was nowhere to record the difference —
    // `POST /safes/:id/fund` accepted `fundedAmount` in its body and stored it
    // in the `statusHistory` audit blob instead of on the row, so no reader
    // existed anywhere in the repo (0 hits outside the one controller).
    //
    // Declared rather than written as an undeclared field, because
    // `_applySchemaValidation` only LOGS violations and never strips them: an
    // undeclared write persists silently, which is the #1942/#1999 shape where
    // a field nothing declares is read back as a confident zero.
    //
    // NOT `required`, and that is the point of having both fields: a SAFE is
    // legitimately funded with no separate figure recorded, in which case the
    // committed amount stands. `getTotalFundedAmount` still sums
    // `investmentAmount` — see the note there for why changing that is an
    // owner's call and not part of this fix.
    fundedAmount: { type: 'number', min: 0 },

    // Timeline dates
    sentAt: { type: 'date' },
    signedAt: { type: 'date' },
    // Issue #2091: `fundedDate` is the caller-supplied SETTLEMENT date;
    // `fundedAt` is when the transition was recorded. They are the same thing
    // only when a wire is confirmed the day it lands. Both are kept so a
    // backdated confirmation does not lose the audit fact of when it was
    // entered.
    fundedDate: { type: 'date' },
    fundedAt: { type: 'date' },
    conversionAt: { type: 'date' },
    cancelledAt: { type: 'date' },
    expiresAt: { type: 'date' },

    // Conversion details
    convertedToRound: { type: 'string' },
    convertedToShareClass: { type: 'string' },
    conversionShares: { type: 'number', min: 0 },
    conversionPrice: { type: 'number', min: 0 },
    conversionDetails: {
        methodUsed: { type: 'string', enum: ['cap', 'discount', 'mfn'] },
        effectivePrice: { type: 'number' },
        calculationDetails: { type: 'object' }
    },

    // Signatures
    investorSignature: {
        signerId: { type: 'string' },
        signerName: { type: 'string' },
        signerEmail: { type: 'string' },
        signerTitle: { type: 'string' },
        signedAt: { type: 'date' },
        signatureData: { type: 'string' },
        ipAddress: { type: 'string' },
        userAgent: { type: 'string' }
    },
    companySignature: {
        signerId: { type: 'string' },
        signerName: { type: 'string' },
        signerEmail: { type: 'string' },
        signerTitle: { type: 'string' },
        signedAt: { type: 'date' },
        signatureData: { type: 'string' },
        ipAddress: { type: 'string' },
        userAgent: { type: 'string' }
    },

    // Document references
    documentId: { type: 'string' },
    signedDocumentId: { type: 'string' },

    // Audit trail
    statusHistory: { type: 'array', items: {
        status: { type: 'string', required: true },
        changedAt: { type: 'date' },
        changedBy: { type: 'string' },
        reason: { type: 'string' },
        metadata: { type: 'object' }
    }},
    createdBy: { type: 'string', required: true },
    updatedBy: { type: 'string' },

    // Additional data
    notes: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    metadata: { type: 'object', default: {} }
};

// Valid status transitions
const validTransitions = {
    draft: ['sent', 'cancelled'],
    sent: ['fully_signed', 'cancelled', 'expired'],
    fully_signed: ['funded', 'cancelled'],
    funded: ['converted', 'cancelled'],
    converted: [],
    cancelled: [],
    expired: []
};

// Create base model
const baseModel = createModel('securities', schema);

/**
 * Issue #1701 — the reciprocal of #1398.
 *
 * FOUR models share the one physical `securities` table:
 *
 *   models/ShareClass.js       shareClassId   guarded by #1398
 *   models/EquityPlanModel.js  planId         stamps + filters `_type`
 *   models/SAFE.js             safeId         THIS FILE — was unguarded
 *   models/SAFEConversion.js   conversionId   also unguarded (see that file)
 *
 * #1398 guarded `ShareClass` and said so explicitly — *"Read-side only, as you
 * asked"* — so the SAFE direction was never covered. `SAFE.findByCompany`
 * returned share classes, equity plans and SAFE conversions as SAFEs.
 *
 * The `status` term in these queries does NOT narrow it: ZeroDB cannot filter
 * inside `row_data` (documented at `ZeroDBModel._scanPagesFor`, re-established
 * in #1626 and all three #1636 items), so `find({ companyId, status })` returns
 * every row of every type that the `companyId` term matched.
 *
 * ## Why `!row.conversionId` is load-bearing, not belt-and-braces
 *
 * `safeId` ALONE is not a discriminator here, unlike `shareClassId` for
 * `ShareClass`. `models/SAFEConversion.js` declares `safeId` as
 * `required: true` — it is that model's foreign key to the SAFE it converts.
 * So every conversion row carries a real, valid-looking `safeId`.
 *
 * This is exactly why the ad-hoc workaround that used to live in
 * `controllers/safeController.js` (`allResults.filter(s => s.safeId)`) did not
 * work: a conversion row passed it and was served to the client as a SAFE,
 * carrying the CONVERSION's `investmentAmount`. Reproduced in #1701.
 *
 * Keyed on field PRESENCE rather than on a `_type` value, matching #1398's
 * reasoning: no migration is needed, so existing rows are correct immediately,
 * and — the part that matters most — every pre-existing production row carries
 * no `_type` at all, so a `_type`-keyed predicate would hide the entire real
 * table. If a `_type` backfill ever lands, this predicate is the single place
 * to tighten.
 */
const isSafeRow = (row) => Boolean(row && row.safeId && !row.conversionId);

/** Keep only genuine SAFE rows from a read of the shared table. */
const onlySafes = (rows) => (Array.isArray(rows) ? rows.filter(isSafeRow) : []);

/**
 * How many extra pages a bounded `find` may read past the first while looking
 * for enough genuine SAFE rows to fill the page the caller asked for. Bounded
 * on purpose: a table that is overwhelmingly foreign rows must not turn one
 * page request into an unbounded scan. See the note on `find` below.
 */
const MAX_OVERREAD_PAGES = 5;

// Issue #1675/#1701: the base class's updateOne/updateMany/deleteOne/deleteMany
// resolve their target through the BASE instance's findOne/find, not through
// the guarded wrappers installed on the exported literal below — so without
// this registration a write could reach a row this model's own reads refuse.
// The predicate is the read predicate, so the two sides cannot drift apart.
baseModel.setRowTypeGuard(isSafeRow);

// Extended SAFE model with custom methods
const SAFE = {
    ...baseModel,

    /**
     * Create a new SAFE with generated safeId
     * @param {Object} data - SAFE data
     * @returns {Object} Created SAFE
     */
    async create(data) {
        const safeData = {
            ...data,
            safeId: data.safeId || `safe_${uuidv4()}`,
            status: data.status || 'draft',
            statusHistory: data.statusHistory || [{
                status: 'draft',
                changedAt: new Date().toISOString(),
                changedBy: data.createdBy,
                reason: 'SAFE created'
            }],
            metadata: data.metadata || {}
        };
        return baseModel.create(safeData);
    },

    /**
     * Check if SAFE is fully signed
     * @param {Object} safe - SAFE document
     * @returns {boolean}
     */
    isFullySigned(safe) {
        return !!(safe.investorSignature?.signedAt && safe.companySignature?.signedAt);
    },

    /**
     * Check if SAFE is expired
     * @param {Object} safe - SAFE document
     * @returns {boolean}
     */
    isExpired(safe) {
        return safe.expiresAt && new Date() > new Date(safe.expiresAt) && safe.status !== 'converted';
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
     * Transition SAFE to new status
     * @param {string} safeId - SAFE ID
     * @param {string} newStatus - New status
     * @param {string} userId - User making the change
     * @param {string} reason - Reason for change
     * @param {Object} metadata - Additional metadata
     * @returns {Object} Updated SAFE
     */
    /**
     * Issue #1264: `extraFields` lets a caller fold its own domain payload into
     * the SAME row write as the status flip and the history entry, instead of
     * writing its fields first and then calling this for a second write. See
     * `recordConversion` below for why that two-write shape was a correctness
     * problem and not just an efficiency one.
     */
    async transitionTo(safeId, newStatus, userId, reason = null, metadata = {}, extraFields = {}) {
        // Issue #1264: was read-check-write filtered only by { safeId }. The
        // transition validity was checked against a snapshot, so two
        // concurrent transitions out of the same state both validated and both
        // wrote — e.g. `funded` permits BOTH `converted` and `cancelled`, and
        // both are terminal, so a conversion racing a cancellation produced
        // whichever landed last with no error to the loser.
        return guardedTransition({
            model: this,
            filter: { safeId },
            notFoundMessage: 'SAFE not found',
            precondition: (safe) => (this.canTransitionTo(safe.status, newStatus)
                ? null
                : `Cannot transition from ${safe.status} to ${newStatus}`),
            nextStatus: newStatus,
            // Built from the FRESH row rather than a caller-held snapshot, so
            // the appended history entry cannot drop a concurrent writer's
            // entry by rebuilding the array from a stale copy.
            buildFields: (safe) => {
                const statusHistory = [
                    ...(safe.statusHistory || []),
                    {
                        status: newStatus,
                        changedAt: new Date().toISOString(),
                        changedBy: userId,
                        reason,
                        metadata
                    }
                ];

                const updateData = {
                    ...extraFields,
                    statusHistory,
                    updatedBy: userId
                };

                // Set appropriate timestamp
                const timestampMap = {
                    sent: 'sentAt',
                    fully_signed: 'signedAt',
                    funded: 'fundedAt',
                    converted: 'conversionAt',
                    cancelled: 'cancelledAt'
                };

                // Issue #2091: the auto-stamp must not clobber a timestamp the
                // CALLER supplied. `...extraFields` is spread above, so writing
                // this unconditionally overwrote anything a caller put in the
                // same slot — which made backdating structurally impossible
                // even for a caller that passed the field correctly.
                //
                // That is the second half of #2091 and it is easy to miss,
                // because the first half (the wrong argument slot in
                // `markFunded`) hides it: while the payload went to `metadata`
                // it never reached `extraFields`, so nothing was ever there to
                // be clobbered. Fixing only the slot would have moved
                // `fundedDate` onto the row and still stamped `fundedAt` to
                // now, and `services/ocfExportService.js:245` reads
                // `safe.fundedAt` as the OCF transaction date — so a wire
                // confirmed late would still export on the confirmation date
                // rather than the settlement date.
                //
                // PRESENCE, not truthiness. `Object.prototype.hasOwnProperty`
                // rather than `if (!updateData[field])`, because the latter
                // would re-stamp over any falsy value a caller deliberately
                // set, and `null` is how a caller says "clear this". The
                // truthiness-vs-presence distinction #1565 records on this
                // codebase's other derived fields.
                //
                // Default behaviour is UNCHANGED for every existing caller:
                // none of them passes a timestamp field in `extraFields`
                // (verified across the four `transitionTo` call sites), so the
                // auto-stamp still fires exactly as before. This widens what a
                // caller MAY do; it does not alter what they currently get.
                const timestampField = timestampMap[newStatus];
                if (timestampField && !Object.prototype.hasOwnProperty.call(updateData, timestampField)) {
                    updateData[timestampField] = new Date().toISOString();
                }

                return updateData;
            }
        });
    },

    /**
     * Add investor signature
     * @param {string} safeId - SAFE ID
     * @param {Object} signatureData - Signature data
     * @param {string} userId - User ID
     * @returns {Object} Updated SAFE
     */
    /**
     * T1-5: Add investor signature with optimistic locking to prevent dual-signature race.
     */
    async addInvestorSignature(safeId, signatureData, userId) {
        const safe = await this.findOne({ safeId });
        if (!safe) {
            throw new Error('SAFE not found');
        }

        const updateData = {
            investorSignature: {
                ...signatureData,
                signedAt: new Date().toISOString()
            },
            updatedBy: userId
        };

        // Use version-aware update to prevent race condition
        await this.updateOne({ safeId }, { $set: updateData }, { expectedVersion: safe.__v });

        // Check if both signatures are now present (re-read after our update)
        const updatedSafe = await this.findOne({ safeId });
        if (updatedSafe.companySignature?.signedAt) {
            return this.transitionTo(safeId, 'fully_signed', userId, 'Both parties signed');
        }

        return updatedSafe;
    },

    /**
     * Add company signature
     * @param {string} safeId - SAFE ID
     * @param {Object} signatureData - Signature data
     * @param {string} userId - User ID
     * @returns {Object} Updated SAFE
     */
    /**
     * T1-5: Add company signature with optimistic locking to prevent dual-signature race.
     */
    async addCompanySignature(safeId, signatureData, userId) {
        const safe = await this.findOne({ safeId });
        if (!safe) {
            throw new Error('SAFE not found');
        }

        const updateData = {
            companySignature: {
                ...signatureData,
                signedAt: new Date().toISOString()
            },
            updatedBy: userId
        };

        // Use version-aware update to prevent race condition
        await this.updateOne({ safeId }, { $set: updateData }, { expectedVersion: safe.__v });

        // Check if both signatures are now present (re-read after our update)
        const updatedSafe = await this.findOne({ safeId });
        if (updatedSafe.investorSignature?.signedAt) {
            return this.transitionTo(safeId, 'fully_signed', userId, 'Both parties signed');
        }

        return updatedSafe;
    },

    /**
     * Record SAFE conversion
     * @param {string} safeId - SAFE ID
     * @param {Object} conversionData - Conversion details
     * @param {string} userId - User ID
     * @returns {Object} Updated SAFE
     */
    async recordConversion(safeId, conversionData, userId) {
        // Issue #1264: this used to be TWO writes — `updateOne` for the
        // conversion fields, then `transitionTo` for the status — each
        // read-check-write filtered only by { safeId }.
        //
        // Two defects, not one:
        //
        //  1. Lost update. Both writes validated against snapshots, so two
        //     concurrent conversions of the same SAFE both read 'funded', both
        //     passed `safe.status !== 'funded'`, and both wrote. The share
        //     count and price recorded against the investor were whichever
        //     call landed last, with no error to the loser. This is the
        //     permanent record of how much of the company the investor owns.
        //
        //  2. Torn state. Between write #1 (conversion fields) and write #2
        //     (status) the SAFE carried `conversionShares` and
        //     `convertedToRound` while its status still read 'funded'. A crash
        //     or an unrelated concurrent mutation in that window left it there
        //     permanently — and the `SAFEConversion` row, already flipped to
        //     'executed' by the caller upstream, said the opposite. A cap
        //     table export and a 409A valuation read those two records
        //     independently and would give two different answers about whether
        //     this SAFE had converted.
        //
        // Both are fixed by making this ONE version-asserted write: the
        // conversion fields ride along with the status flip via
        // `transitionTo`'s `extraFields`, so there is no interleavable window
        // between them and nothing half-applied to leave behind.
        //
        // The 'funded' precondition is still enforced — `transitionTo`'s own
        // `canTransitionTo` check allows 'converted' only from 'funded'
        // (validTransitions, line 103) — but it is re-asserted explicitly here
        // so the caller-facing error message stays the domain one
        // ('SAFE must be funded before conversion') rather than the generic
        // transition message, which existing callers and tests match on.
        const safe = await this.findOne({ safeId });
        if (!safe) {
            throw new Error('SAFE not found');
        }

        if (safe.status !== 'funded') {
            throw new Error('SAFE must be funded before conversion');
        }

        return this.transitionTo(
            safeId,
            'converted',
            userId,
            'Converted to equity',
            {},
            {
                convertedToRound: conversionData.fundingRoundId,
                convertedToShareClass: conversionData.shareClassId,
                conversionShares: conversionData.shares,
                conversionPrice: conversionData.pricePerShare,
                conversionDetails: {
                    methodUsed: conversionData.methodUsed,
                    effectivePrice: conversionData.effectivePrice,
                    calculationDetails: conversionData.calculationDetails
                }
            }
        );
    },

    /**
     * Find SAFEs by company
     * @param {string} companyId - Company ID
     * @param {string} status - Optional status filter
     * @returns {Array} SAFEs
     */
    async findByCompany(companyId, status = null) {
        const query = { companyId };
        if (status) query.status = status;
        return this.find(query, { sort: { createdAt: -1 } });
    },

    /**
     * Find SAFEs by investor
     * @param {string} investorId - Investor ID
     * @param {string} status - Optional status filter
     * @returns {Array} SAFEs
     */
    async findByInvestor(investorId, status = null) {
        const query = { investorId };
        if (status) query.status = status;
        return this.find(query, { sort: { createdAt: -1 } });
    },

    /**
     * Get total funded amount for a company
     * @param {string} companyId - Company ID
     * @returns {number} Total funded amount
     */
    /**
     * Issue #2091, DELIBERATELY NOT CHANGED — flagged on the issue as an
     * owner's call rather than silently corrected.
     *
     * This sums `investmentAmount`, the amount COMMITTED, and serves the
     * `totalFunded` figure on `GET /safes/company/:companyId/summary`. Now
     * that #2091 makes `fundedAmount` real, summing that instead would be
     * more literally correct: a SAFE funded at $25,000 against a $50,000
     * commitment currently counts as $50,000 funded.
     *
     * Three reasons it is not changed here:
     *
     *   1. It would move a figure already on a shipped endpoint, with no
     *      migration and no announcement. Customers reconciling against last
     *      month's number would see it change for reasons invisible to them.
     *   2. Every row written before #2091 has NO `fundedAmount` — the field
     *      could not be stored. So the change needs a fallback
     *      (`fundedAmount ?? investmentAmount`), and that fallback makes the
     *      figure a mix of two meanings whose proportions depend on when each
     *      row was written. Worth doing deliberately, not as a side effect.
     *   3. Which number the summary SHOULD show is a product question.
     *      "Total funded" plausibly means committed-and-closed rather than
     *      cash-received, and this endpoint may be feeding either reading.
     *
     * Recorded here rather than left only on the issue so the next reader of
     * this method finds the reasoning at the point of use. The `|| 0` is left
     * as-is for the same reason: it belongs to whatever decision replaces this.
     */
    async getTotalFundedAmount(companyId) {
        const safes = await this.find({ companyId, status: 'funded' });
        return safes.reduce((total, safe) => total + (safe.investmentAmount || 0), 0);
    },

    /**
     * Get SAFEs pending conversion
     * @param {string} companyId - Company ID
     * @returns {Array} SAFEs pending conversion
     */
    async getPendingConversion(companyId) {
        return this.find({ companyId, status: 'funded' }, { sort: { fundedAt: 1 } });
    },

    // Expose base model methods
    schema: schema,

    /**
     * Issue #1701: `find` is the read every other method in this file goes
     * through — `findByCompany`, `findByInvestor`, `getTotalFundedAmount`,
     * `getPendingConversion` all call `this.find`, which resolves HERE on the
     * exported literal. So this one override guards all of them, with a single
     * definition of the predicate rather than five copies that can drift
     * (#984/#1148's shape).
     *
     * ## Why the over-fetch, and why it is bounded rather than a multiplier
     *
     * The base applies `limit` server-side, BEFORE the foreign rows are known
     * — the filter is inert on `row_data`, so the page comes back mixed and
     * the discrimination can only happen here. Post-filtering a page of 10 that
     * held 3 foreign rows would return 7 SAFEs and look like the end of the
     * list, which is the same silent-truncation failure as #1222.
     *
     * So when the caller asked for a bounded page, read forward until that many
     * SAFEs are found or the table is exhausted, then trim to exactly what was
     * asked for. `controllers/safeController.js` used to do a `limit * 3`
     * version of this inline; that was a guess that broke the moment foreign
     * rows outnumbered twice the page size, and it only ever helped that one
     * caller. This is bounded by MAX_OVERREAD_PAGES so a table that is mostly
     * foreign rows cannot turn one page request into an unbounded scan.
     */
    async find(query, options = {}) {
        const { limit, skip = 0, ...rest } = options || {};
        if (!limit) {
            return onlySafes(await baseModel.find.call(baseModel, query, options));
        }

        const collected = [];
        let offset = skip;
        for (let page = 0; page < MAX_OVERREAD_PAGES; page += 1) {
            // eslint-disable-next-line no-await-in-loop
            const batch = await baseModel.find.call(baseModel, query, {
                ...rest,
                skip: offset,
                limit
            });
            if (!Array.isArray(batch) || batch.length === 0) break;

            collected.push(...onlySafes(batch));
            if (collected.length >= limit) break;
            // A short page means the table is exhausted — stop rather than
            // issuing a request that can only come back empty (#1222's rule).
            if (batch.length < limit) break;
            offset += batch.length;
        }

        return collected.slice(0, limit);
    },

    // `findOne` and `findById` are NOT wrapped here, deliberately.
    //
    // `setRowTypeGuard(isSafeRow)` above already covers both of their paths:
    // the server-filter branch via #1688's skip-don't-stop probe
    // (ZeroDBModel:629-634) and the client-side fallback via this fix's
    // `_scanPagesFor` change. Adding a wrapper on top would be a second copy
    // of the predicate with nothing left to catch — #1682's lesson, where two
    // independently-correct fixes combined into a wrong result.
    //
    // It is also not merely redundant but actively WRONG: a wrapper that
    // reduces a foreign hit to `null` cannot skip past it to the genuine row
    // behind, so it reintroduces exactly the availability regression #1688 was
    // written to prevent. Measured on a {conversion, its SAFE} pair sharing one
    // `safeId` — `findOne({ safeId })` returned null for a SAFE that existed.
    // Both behaviours are pinned by tests rather than left to this comment.
    findOne: baseModel.findOne.bind(baseModel),
    findById: baseModel.findById.bind(baseModel),

    /**
     * Issue #1701: a count over a shared table cannot be post-filtered — the
     * transport hands back a number and there are no rows left to discriminate
     * — so the only correct count is one taken over the guarded rows. Same
     * trade #1654 made for `Valuation409A` and #1677 for the other four
     * shared-table models, for the same reason: otherwise a paginated total
     * disagrees with the rows the page can actually show.
     */
    async countDocuments(query = {}, options = {}) {
        const rows = await baseModel.find.call(baseModel, query, { ...options, limit: 1000 });
        return onlySafes(rows).length;
    },

    // Writes: the base seams honour `setRowTypeGuard(isSafeRow)` registered
    // above, so these stay bound passthroughs rather than gaining a second,
    // drift-prone copy of the predicate (#1682's lesson — two independent
    // fixes for one problem combine badly even when each is right alone).
    updateOne: baseModel.updateOne.bind(baseModel),
    updateMany: baseModel.updateMany.bind(baseModel),
    findOneAndUpdate: baseModel.findOneAndUpdate.bind(baseModel),
    findByIdAndUpdate: baseModel.findByIdAndUpdate.bind(baseModel),
    deleteOne: baseModel.deleteOne.bind(baseModel),
    deleteMany: baseModel.deleteMany.bind(baseModel),
    findOneAndDelete: baseModel.findOneAndDelete.bind(baseModel),
    findByIdAndDelete: baseModel.findByIdAndDelete.bind(baseModel),
    exists: baseModel.exists.bind(baseModel),
    distinct: baseModel.distinct.bind(baseModel),
    aggregate: baseModel.aggregate.bind(baseModel)
};

module.exports = SAFE;
