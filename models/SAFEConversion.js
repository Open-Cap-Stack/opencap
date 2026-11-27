/**
 * SAFEConversion Model
 * Feature: Issue #68 - SAFE Conversion Engine
 * Migrated: ZeroDB Migration - Issue #175
 */
const { createModel } = require('./base/ZeroDBModel');
const { guardedTransition } = require('./base/guardedTransition');
const { v4: uuidv4 } = require('uuid');
// Issue #1771 (part 2): tenancy is read through the shared alias-aware helper,
// not a bare `row.companyId`. See the note on `requireRoundCompany` below.
const { resourceCompanyId } = require('../middleware/companyScope');
// Issue #2034: shared coercion (#1779/#1784) rather than a local copy. ZeroDB
// returns numeric fields as STRINGS for real rows (#1220) and the base model
// enforces neither declared types nor `required` (#1189), so `|| 0` is not a
// guard against a string — see `getTotalSharesForRound`.
const { numericField } = require('../utils/numericField');

// Schema definition (for documentation and validation reference)
const schema = {
    // Unique identifier
    conversionId: { type: 'string', unique: true, index: true },

    // References
    safeId: { type: 'string', required: true, index: true },
    companyId: { type: 'string', required: true, index: true },
    fundingRoundId: { type: 'string', required: true },

    // Investor info (denormalized for reporting)
    investorId: { type: 'string', required: true },
    investorName: { type: 'string', required: true },

    // SAFE terms at conversion (snapshot)
    safeTerms: {
        safeType: { type: 'string', enum: ['post-money', 'pre-money', 'mfn'], required: true },
        investmentAmount: { type: 'number', required: true },
        valuationCap: { type: 'number' },
        discountRate: { type: 'number' },
        proRataRights: { type: 'boolean', default: false }
    },

    // Funding round terms
    roundTerms: {
        roundName: { type: 'string', required: true },
        roundType: { type: 'string' },
        preMoneyValuation: { type: 'number', required: true },
        pricePerShare: { type: 'number', required: true },
        fullyDilutedShares: { type: 'number', required: true },
        totalRoundSize: { type: 'number' }
    },

    // Conversion calculation
    calculation: {
        investmentAmount: { type: 'number', required: true },
        valuationCap: { type: 'number' },
        discountRate: { type: 'number' },
        seriesPrice: { type: 'number', required: true },
        fullyDilutedShares: { type: 'number', required: true },
        capPrice: { type: 'number' },
        discountPrice: { type: 'number' },
        effectivePrice: { type: 'number', required: true },
        methodUsed: { type: 'string', enum: ['cap', 'discount', 'mfn', 'series_price'], required: true },
        sharesIssued: { type: 'number', required: true },
        ownershipPercentage: { type: 'number' },
        priceComparison: {
            capPrice: { type: 'number' },
            discountPrice: { type: 'number' },
            seriesPrice: { type: 'number' },
            savings: { type: 'number' }
        }
    },

    // Output
    shareClassId: { type: 'string', required: true },
    shareClassName: { type: 'string' },
    sharesIssued: { type: 'number', required: true, min: 0 },
    pricePerShare: { type: 'number', required: true, min: 0 },

    // Status
    status: {
        type: 'string',
        enum: ['pending', 'approved', 'executed', 'cancelled'],
        default: 'pending',
        index: true
    },

    // Timestamps
    calculatedAt: { type: 'date' },
    approvedAt: { type: 'date' },
    approvedBy: { type: 'string' },
    executedAt: { type: 'date' },
    executedBy: { type: 'string' },
    cancelledAt: { type: 'date' },
    cancelledBy: { type: 'string' },
    cancellationReason: { type: 'string' },

    // Pro-rata tracking
    proRata: {
        eligible: { type: 'boolean', default: false },
        allocationAmount: { type: 'number' },
        participated: { type: 'boolean' },
        participationAmount: { type: 'number' }
    },

    // Equity grant reference (created on execution)
    equityGrantId: { type: 'string' },

    // Audit
    createdBy: { type: 'string', required: true },
    updatedBy: { type: 'string' },
    notes: { type: 'string' },
    metadata: { type: 'object', default: {} }
};

// Create base model
const baseModel = createModel('securities', schema);

/**
 * Issue #1701 — the mirror of the guard in `models/SAFE.js`.
 *
 * This model shares the physical `securities` table with `ShareClass`
 * (guarded by #1398), `EquityPlanModel` (filters `_type`) and `SAFE`. It had no
 * discrimination of its own, and inherits every base method bare via
 * `...baseModel`, so `findByCompany` and `findByFundingRound` returned share
 * classes, equity plans and SAFEs as conversions.
 *
 * `getTotalSharesForRound` is the one that matters most: it sums `sharesIssued`
 * across the rows a read returns, and that figure is **how many shares a
 * funding round issued**. A foreign row contributes `undefined` (summed as 0
 * via the `|| 0`) — but a row that happens to carry a numeric `sharesIssued`
 * contributes it silently, and `SAFE` rows written by `recordConversion` do
 * carry `conversionShares`, so the field space overlaps.
 *
 * `conversionId` is sufficient on its own here, unlike `safeId` on the SAFE
 * side: nothing else on this table writes it. Keyed on PRESENCE, not on
 * `_type`, so pre-existing rows — which carry no `_type` — stay visible.
 */
const isConversionRow = (row) => Boolean(row && row.conversionId);

/** Keep only genuine conversion rows from a read of the shared table. */
const onlyConversions = (rows) => (Array.isArray(rows) ? rows.filter(isConversionRow) : []);

/**
 * Issue #1771 (part 2) — `fundingRoundId` is a CALLER-CHOSEN grouping key, so
 * it is not a tenancy boundary and never was.
 *
 * `findByFundingRound`, `getPendingForRound` and `getTotalSharesForRound`
 * selected on it alone, as did `approveRoundConversions` and
 * `executeRoundConversions` in services/safeConversionService.js. Measured
 * against the real models through the real `queryTable` — with #979's
 * exact-match post-filter live, not stubbed — two pending conversions sharing
 * `fundingRoundId: 'FR-SHARED'` in different companies both came back from
 * every one of the five. #979 does not help here and could not: the filter sent
 * is `{fundingRoundId: 'FR-SHARED'}`, and the other tenant's row matches it
 * EXACTLY. There is nothing for an exact-match pass to drop.
 *
 * ## Why `companyId` is required rather than optional-and-defaulted
 *
 * None of the five has a production caller yet, so whatever the no-companyId
 * path does IS the behaviour the round workflow will inherit when someone wires
 * it up. An optional parameter would make "unscoped" the default and the guard
 * opt-in — which is how #898's `executeConversion(…, expectedCompanyId = null)`
 * ended up protecting only the single-conversion route while the batch caller,
 * the one that needed it most, passed nothing. Throwing is what makes the
 * scoped form the only reachable one.
 *
 * Throwing is also safe precisely BECAUSE there are no callers: there is no
 * existing behaviour to break, which is the whole argument for doing this now
 * rather than after the workflow picks a signature.
 *
 * ## Why the filter is applied in JS and not added to the query
 *
 * Adding `companyId` to the query object looks like the fix and is not one.
 * ZeroDB cannot filter inside `row_data` (`ZeroDBModel._scanPagesFor`), so the
 * term is accepted and ignored — the same asymmetry that makes this shared
 * `securities` table leak in #1398/#1701, and the same reason #1377 moved
 * exportController and billingService to post-filtering. A query-term-only
 * version of this fix passes review and changes nothing.
 *
 * Tenancy is read through `resourceCompanyId`, not `row.companyId`, so the fix
 * covers all six spellings #970 had to teach it (`company_id`, `ownerCompany`,
 * …) rather than only the literal one. A row whose tenancy is undeterminable
 * under every known field is DENIED, which is #970's rule — letting legacy
 * untenanted rows through is the choice that would silently reopen this.
 */
const requireRoundCompany = (companyId, caller) => {
    if (!companyId) {
        throw new Error(
            `[SAFEConversion #1771] ${caller}: companyId is required. `
            + 'fundingRoundId is a caller-chosen grouping key, not a tenancy '
            + 'boundary — selecting on it alone returns and acts on every '
            + "tenant's conversions that share the key."
        );
    }
};

/** Keep only rows owned by `companyId`, reading tenancy under every #970 alias. */
const onlyOwnedBy = (rows, companyId) => (
    Array.isArray(rows)
        ? rows.filter((row) => {
            const owner = resourceCompanyId(row);
            // #970: undeterminable tenancy is denied, not allowed.
            return Boolean(owner) && String(owner) === String(companyId);
        })
        : []
);

// Issue #1675/#1701: reaches the base write seams (updateOne/updateMany/
// deleteOne/deleteMany) and the guard-aware branches of findOne, which resolve
// on the BASE instance rather than on the exported literal below.
baseModel.setRowTypeGuard(isConversionRow);

// Extended SAFEConversion model with custom methods
const SAFEConversion = {
    ...baseModel,

    /**
     * Create a new SAFE conversion with generated conversionId
     * @param {Object} data - Conversion data
     * @returns {Object} Created conversion
     */
    async create(data) {
        const conversionData = {
            ...data,
            conversionId: data.conversionId || `conv_${uuidv4()}`,
            status: data.status || 'pending',
            calculatedAt: data.calculatedAt || new Date().toISOString(),
            metadata: data.metadata || {}
        };
        return baseModel.create(conversionData);
    },

    /**
     * Approve a conversion
     * @param {string} conversionId - Conversion ID
     * @param {string} userId - Approving user ID
     * @returns {Object} Updated conversion
     */
    async approve(conversionId, userId) {
        // Issue #1264: routed through the shared version-asserted transition.
        // Was read-check-write filtered only by { conversionId }, so two
        // concurrent approvals both read 'pending', both passed the guard, and
        // both wrote — the second silently overwriting the first's approvedBy.
        return guardedTransition({
            model: this,
            filter: { conversionId },
            notFoundMessage: 'Conversion not found',
            precondition: (c) => (c.status === 'pending'
                ? null
                : `Cannot approve conversion in ${c.status} status`),
            nextStatus: 'approved',
            fields: {
                approvedAt: new Date().toISOString(),
                approvedBy: userId,
                updatedBy: userId
            }
        });
    },

    /**
     * Execute a conversion
     * @param {string} conversionId - Conversion ID
     * @param {string} userId - Executing user ID
     * @param {string} equityGrantId - Optional equity grant ID
     * @returns {Object} Updated conversion
     */
    async execute(conversionId, userId, equityGrantId = null) {
        // Issue #1264: this is the write that ISSUES SHARES, and it was the
        // worst instance of the read-check-write pattern in the chain. Two
        // concurrent POSTs executing the same conversion — a retry after a
        // timeout, a double-click, or a legitimate retry racing the original —
        // both read status 'approved', both passed the guard, and both wrote.
        // Neither was told it had lost, so whichever call's equityGrantId
        // landed last silently became the record of which grant this
        // conversion produced.
        //
        // The version assertion means exactly one caller establishes
        // 'executed'; the other gets a TRANSITION_CONFLICT it can surface
        // instead of a false success.
        const fields = {
            executedAt: new Date().toISOString(),
            executedBy: userId,
            updatedBy: userId
        };

        if (equityGrantId) {
            fields.equityGrantId = equityGrantId;
        }

        return guardedTransition({
            model: this,
            filter: { conversionId },
            notFoundMessage: 'Conversion not found',
            precondition: (c) => (c.status === 'approved'
                ? null
                : 'Conversion must be approved before execution'),
            nextStatus: 'executed',
            fields
        });
    },

    /**
     * Cancel a conversion
     * @param {string} conversionId - Conversion ID
     * @param {string} userId - Cancelling user ID
     * @param {string} reason - Cancellation reason
     * @returns {Object} Updated conversion
     */
    async cancel(conversionId, userId, reason) {
        // Issue #1264: the "already executed" guard was checked against a
        // snapshot, so a cancellation racing an execution could pass the guard
        // (reading 'approved') and then overwrite the 'executed' status the
        // execution had just written — a conversion that issued shares
        // recorded as cancelled, or vice versa. Exactly one of "issue the
        // shares" and "cancel the issuance" may stand.
        return guardedTransition({
            model: this,
            filter: { conversionId },
            notFoundMessage: 'Conversion not found',
            precondition: (c) => (c.status === 'executed'
                ? 'Cannot cancel an executed conversion'
                : null),
            nextStatus: 'cancelled',
            fields: {
                cancelledAt: new Date().toISOString(),
                cancelledBy: userId,
                cancellationReason: reason,
                updatedBy: userId
            }
        });
    },

    /**
     * Find conversions by funding round
     *
     * Issue #1771 (part 2): `companyId` is REQUIRED, and the tenancy filter is
     * applied in JS rather than added to the query. Both halves are load-bearing
     * — see the long note on `requireRoundCompany` above.
     *
     * @param {string} fundingRoundId - Funding round ID
     * @param {string} companyId - Owning company; required
     * @returns {Array} Conversions
     */
    async findByFundingRound(fundingRoundId, companyId) {
        requireRoundCompany(companyId, 'findByFundingRound');
        const rows = await this.find({ fundingRoundId }, { sort: { createdAt: -1 } });
        return onlyOwnedBy(rows, companyId);
    },

    /**
     * Find conversions by company
     * @param {string} companyId - Company ID
     * @param {string} status - Optional status filter
     * @returns {Array} Conversions
     */
    async findByCompany(companyId, status = null) {
        const query = { companyId };
        if (status) query.status = status;
        return this.find(query, { sort: { createdAt: -1 } });
    },

    /**
     * Get pending conversions for a round
     *
     * Issue #1771 (part 2): company-scoped. This is the list
     * `approveRoundConversions` iterates, so an unscoped version is what let a
     * round-level approve cross the tenant boundary.
     *
     * @param {string} fundingRoundId - Funding round ID
     * @param {string} companyId - Owning company; required
     * @returns {Array} Pending conversions
     */
    async getPendingForRound(fundingRoundId, companyId) {
        requireRoundCompany(companyId, 'getPendingForRound');
        const rows = await this.find({ fundingRoundId, status: 'pending' });
        return onlyOwnedBy(rows, companyId);
    },

    /**
     * Get approved conversions for a round
     *
     * Issue #1771 (part 2): added as the scoped counterpart to
     * `getPendingForRound`, so `executeRoundConversions` — the path that ISSUES
     * EQUITY — reads through the same one definition of the tenancy rule rather
     * than keeping its own inline `find({ fundingRoundId, status: 'approved' })`.
     * That inline duplicate is why part (1) of #1771 enumerated the model's
     * round selectors and still missed two of the five call sites.
     *
     * @param {string} fundingRoundId - Funding round ID
     * @param {string} companyId - Owning company; required
     * @returns {Array} Approved conversions
     */
    async getApprovedForRound(fundingRoundId, companyId) {
        requireRoundCompany(companyId, 'getApprovedForRound');
        const rows = await this.find({ fundingRoundId, status: 'approved' });
        return onlyOwnedBy(rows, companyId);
    },

    /**
     * Get total shares issued for a round
     *
     * Issue #1771 (part 2): this figure is HOW MANY SHARES A FUNDING ROUND
     * ISSUED, and unscoped it summed every tenant's conversions that happened
     * to carry the same `fundingRoundId`. Measured before the fix: a round that
     * issued 100 shares reported 1,000,099, because another company's 999,999
     * was counted in. Nothing downstream reconciles this number against the
     * share ledger, so it is the kind of cap-table figure that is wrong quietly
     * (#1026/#1533 are two more live examples in this product).
     *
     * @param {string} fundingRoundId - Funding round ID
     * @param {string} companyId - Owning company; required
     * @returns {number} Total shares
     */
    async getTotalSharesForRound(fundingRoundId, companyId) {
        requireRoundCompany(companyId, 'getTotalSharesForRound');
        const conversions = onlyOwnedBy(
            await this.find({ fundingRoundId, status: 'executed' }),
            companyId
        );
        // Issue #2034 (third site, not in that issue's report, and the only
        // REACHABLE one of the three): was `total + (conv.sharesIssued || 0)`.
        //
        // `|| 0` does not coerce. `'100000' || 0` is the STRING '100000', and
        // ZeroDB returns numeric fields as strings for real rows (#1220), so
        // this concatenated exactly like the two `+=` sites in
        // services/safeConversionService.js: 100,000 and 250,000 shares summed
        // to '0100000250000' — a hundred billion — rather than 350,000.
        //
        // That is worse here than in the summary this issue was filed about.
        // Per :121 above, this is "the one that matters most ... that figure is
        // **how many shares a funding round issued**", it has real callers, and
        // the doc two paragraphs up already notes nothing downstream reconciles
        // it against the share ledger. So it was wrong quietly in a second way
        // on top of the tenancy leak #1771 fixed.
        //
        // tests/security/safeConversionRoundScope.test.js uses NUMERIC
        // fixtures, which is why its tenancy assertions pass while the string
        // case — the normal shape for a stored row — was never exercised.
        //
        // `numericField`'s default-0 fallback preserves the `|| 0` intent
        // exactly: an absent sharesIssued contributes nothing to a count.
        // Decided per-site rather than by habit — in #1809 a 0 fallback on a
        // strike price would have written a $0 cost basis into a tax ledger.
        return conversions.reduce((total, conv) => total + numericField(conv.sharesIssued), 0);
    },

    /**
     * Calculate conversion terms
     * @param {Object} safeTerms - SAFE terms
     * @param {Object} roundTerms - Round terms
     * @returns {Object} Calculation result
     */
    calculateConversion(safeTerms, roundTerms) {
        const { investmentAmount, valuationCap, discountRate, safeType } = safeTerms;
        const { pricePerShare: seriesPrice, fullyDilutedShares, preMoneyValuation } = roundTerms;

        let capPrice = null;
        let discountPrice = null;
        let effectivePrice;
        let methodUsed;

        // Calculate cap price if valuation cap exists
        if (valuationCap) {
            if (safeType === 'post-money') {
                capPrice = valuationCap / fullyDilutedShares;
            } else {
                // Pre-money SAFE
                capPrice = valuationCap / fullyDilutedShares;
            }
        }

        // Calculate discount price if discount rate exists
        if (discountRate) {
            discountPrice = seriesPrice * (1 - discountRate);
        }

        // Determine effective price (lowest of available options)
        if (safeType === 'mfn') {
            // MFN gets the best terms from any other SAFE
            effectivePrice = seriesPrice;
            methodUsed = 'mfn';
        } else if (capPrice && discountPrice) {
            if (capPrice <= discountPrice) {
                effectivePrice = capPrice;
                methodUsed = 'cap';
            } else {
                effectivePrice = discountPrice;
                methodUsed = 'discount';
            }
        } else if (capPrice) {
            effectivePrice = capPrice;
            methodUsed = 'cap';
        } else if (discountPrice) {
            effectivePrice = discountPrice;
            methodUsed = 'discount';
        } else {
            effectivePrice = seriesPrice;
            methodUsed = 'series_price';
        }

        // Calculate shares issued
        const sharesIssued = Math.floor(investmentAmount / effectivePrice);

        // Calculate ownership percentage (post-conversion)
        const postConversionShares = fullyDilutedShares + sharesIssued;
        const ownershipPercentage = (sharesIssued / postConversionShares) * 100;

        // Calculate savings compared to series price
        const savingsPerShare = seriesPrice - effectivePrice;
        const totalSavings = savingsPerShare * sharesIssued;

        return {
            investmentAmount,
            valuationCap,
            discountRate,
            seriesPrice,
            fullyDilutedShares,
            capPrice,
            discountPrice,
            effectivePrice,
            methodUsed,
            sharesIssued,
            ownershipPercentage,
            priceComparison: {
                capPrice,
                discountPrice,
                seriesPrice,
                savings: totalSavings
            }
        };
    },

    /**
     * Issue #1701: `...baseModel` above spreads the BARE base `find`, and every
     * read in this file (`findByFundingRound`, `findByCompany`,
     * `getPendingForRound`, `getTotalSharesForRound`) goes through `this.find`
     * — which resolves here on the exported literal. So this one override is
     * what guards all four, with a single definition of the predicate.
     *
     * `findOne`/`findById` are NOT overridden: `setRowTypeGuard` already covers
     * both of their paths (ZeroDBModel:629-634 and the `_scanPagesFor` change
     * this issue makes), and a wrapper on top would re-filter what is already
     * filtered while being unable to skip past a foreign hit to the genuine row
     * behind it. See the longer note in `models/SAFE.js`.
     */
    async find(query, options) {
        return onlyConversions(await baseModel.find.call(baseModel, query, options));
    },

    /**
     * A count over a shared table cannot be post-filtered — the transport hands
     * back a number, so there are no rows left to discriminate. Counting over
     * the guarded rows is the only answer that agrees with what `find` returns.
     * Same trade #1654 made for `Valuation409A` and #1677 for the other four.
     */
    async countDocuments(query = {}, options = {}) {
        const rows = await baseModel.find.call(baseModel, query, { ...options, limit: 1000 });
        return onlyConversions(rows).length;
    }
};

module.exports = SAFEConversion;
