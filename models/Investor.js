/**
 * Investor Model
 *
 * Migrated: ZeroDB Migration - Issue #175
 * Enhanced: 409A Compliance - Issue #323
 *
 * Manages investor information including identity, investments, rights, and governance.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

// Expanded investor types for 409A compliance
const INVESTOR_TYPES = [
    'angel',
    'venture_capital',
    'private_equity',
    'family_office',
    'strategic',
    'institutional',
    'corporate',
    'crowdfunding',
    'employee',
    'founder'
];

// Legacy investor types for backward compatibility
const LEGACY_INVESTOR_TYPES = ['Angel', 'Venture Capital'];

// Entity types
const ENTITY_TYPES = ['individual', 'corporation', 'llc', 'partnership', 'trust', 'fund'];

// Accreditation methods
const ACCREDITATION_METHODS = ['income', 'net_worth', 'professional', 'entity'];

const investorSchema = {
    // Core identifiers
    investorId: { type: 'string', required: true, unique: true },
    companyId: { type: 'string', required: true },

    // Identity & Contact
    name: { type: 'string', required: true },
    email: { type: 'string' },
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
    entityType: { type: 'string', enum: ENTITY_TYPES, default: 'individual' },

    // Classification
    investorType: { type: 'string', required: true, enum: [...INVESTOR_TYPES, ...LEGACY_INVESTOR_TYPES] },

    // Regulatory / Accreditation
    accreditedInvestor: { type: 'boolean', default: false },
    accreditationMethod: { type: 'string', enum: ACCREDITATION_METHODS },
    accreditationVerifiedDate: { type: 'date' },
    accreditationExpiryDate: { type: 'date' },
    qibStatus: { type: 'boolean', default: false }, // Qualified Institutional Buyer

    // Board & Governance
    boardSeat: { type: 'boolean', default: false },
    boardObserverRights: { type: 'boolean', default: false },
    votingRights: { type: 'boolean', default: true },

    // Rights Linkage
    investorRightsId: { type: 'string' }, // Link to InvestorRights model
    preferredTermsIds: { type: 'array', default: [] }, // Links to PreferredTerms for each round

    // Legacy fields (for backward compatibility)
    investmentAmount: { type: 'number', default: 0 },
    equityPercentage: { type: 'number', default: 0 },
    relatedFundraisingRound: { type: 'string' },

    // Multi-Round Tracking
    investments: { type: 'array', default: [] }, // [{roundId, amount, sharesAcquired, pricePerShare, date, shareClassId}]
    totalInvested: { type: 'number', default: 0 },
    totalShares: { type: 'number', default: 0 },

    // Pro-rata and participation rights
    proRataRights: { type: 'boolean', default: false },
    majorInvestorThreshold: { type: 'number', min: 0 }, // Amount for major investor status
    informationRights: { type: 'boolean', default: false },
    coSaleRights: { type: 'boolean', default: false },
    dragAlongObligations: { type: 'boolean', default: false },

    // Documentation
    investorAgreementUrl: { type: 'string' },
    sideLetterUrl: { type: 'string' },

    // Metadata
    notes: { type: 'string' },
    tags: { type: 'array', default: [] },

    // Timestamps
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' }
};

const baseModel = createModel('stakeholders', investorSchema);

/**
 * Validate investor data
 * @param {Object} data - Investor data to validate
 * @returns {Object} Validation result with isValid and errors
 */
function validateInvestor(data) {
    const errors = [];

    if (!data.investorId) {
        errors.push('investorId is required');
    }

    if (!data.companyId) {
        errors.push('companyId is required');
    }

    if (!data.name) {
        errors.push('name is required');
    }

    if (!data.investorType) {
        errors.push('investorType is required');
    } else if (![...INVESTOR_TYPES, ...LEGACY_INVESTOR_TYPES].includes(data.investorType)) {
        errors.push(`investorType must be one of: ${INVESTOR_TYPES.join(', ')}`);
    }

    if (data.entityType && !ENTITY_TYPES.includes(data.entityType)) {
        errors.push(`entityType must be one of: ${ENTITY_TYPES.join(', ')}`);
    }

    if (data.accreditationMethod && !ACCREDITATION_METHODS.includes(data.accreditationMethod)) {
        errors.push(`accreditationMethod must be one of: ${ACCREDITATION_METHODS.join(', ')}`);
    }

    return {
        isValid: errors.length === 0,
        errors
    };
}

/**
 * Issue #1626: the mirror of models/Stakeholder.js's guard.
 *
 * This model already names `_type: 'investor'` in every read, which looks
 * sufficient and is not: ZeroDB cannot filter inside `row_data` (documented at
 * `ZeroDBModel._scanPagesFor`) and `_type` lives there, so the term is accepted
 * and then ignored. Reads of the shared `stakeholders` table therefore came
 * back containing Stakeholder rows, which have no `investorId`.
 *
 * Verified before changing anything: `_type: 'investor'` has been stamped since
 * the ZeroDB migration (`68644e3b`, the commit that made these rows
 * ZeroDB-native), so there is NO window of legacy investor rows lacking it.
 * The `_type` term is kept in the queries for exactly that reason — it is
 * correct, and becomes effective for free if ZeroDB ever gains `row_data`
 * filtering — and the client-side predicate below is what actually enforces it
 * today.
 *
 * Keyed on `investorId` presence rather than on `_type`, to match
 * `Stakeholder.isStakeholderRow` and for the same reason: `investorId` is
 * `required: true` here and is never written by `Stakeholder`.
 */
/*
 * Follow-up to #2159: `investorId` presence ALONE does not identify the row
 * type. stakeholderController.createStakeholder passes `{ ...req.body }` to
 * Stakeholder.create, which spreads it, so a stakeholder row can carry an
 * `investorId` — and it then passed this guard on every write seam.
 *
 * Positive identification is `_type === 'investor'`, but it cannot be the
 * whole predicate: the "stamped since 68644e3b" claim above holds for
 * `Investor.create` only. investorController.createInvestor and the bulk
 * import write through `databaseAdapter.create('Investor', ...)`, which
 * bypasses `create` below and stamps nothing, so UNSTAMPED genuine investor
 * rows exist and are still being written. Those rows never carry
 * `stakeholderId`, while every row Stakeholder.create writes does. So an
 * unstamped row is an investor only when it lacks that stakeholder-only
 * marker; a stamped investor linked to a stakeholder (`stakeholderId` +
 * `_type: 'investor'`) is still an investor. Stakeholder writers strip a
 * client-supplied `_type`, so the stamp cannot be forged from there.
 */
const isInvestorRow = (row) => Boolean(
    row && typeof row === 'object' && !Array.isArray(row) && row.investorId && (
        row._type === 'investor'
        || ((row._type === undefined || row._type === null) && !row.stakeholderId)
    )
);

/** Keep only genuine investor rows from a read of the shared table. */
const onlyInvestors = (rows) => (Array.isArray(rows) ? rows.filter(isInvestorRow) : []);

/**
 * Issue #1675: the WRITE seams must refuse what the reads above already refuse.
 *
 * The read predicate is installed on the object literal this file EXPORTS,
 * while `deleteOne`/`updateOne`/`deleteMany`/`updateMany` are bound to the base
 * INSTANCE and resolve their target through the instance's own `findOne`. Two
 * different objects, so the guard never applied to a write:
 *
 *     Investor.findOne.name    -> 'findOne'          (guarded, on the literal)
 *     Investor.deleteOne.name  -> 'bound deleteOne'  (unguarded, on the instance)
 *
 * So `deleteByInvestorId` below could delete a STAKEHOLDER row — this model
 * shares the physical `stakeholders` table (#1626) — and the
 * `_type: 'investor'` term in its filter does not prevent that, because ZeroDB
 * cannot filter inside `row_data` (documented at
 * `ZeroDBModel._scanPagesFor`). That term is accepted and ignored, which is
 * exactly why the read side needed a client-side predicate; see the comment
 * above `isInvestorRow`.
 *
 * Registered with the SAME predicate the reads use, rather than a fresh one.
 * #1675 makes the guard per-model specifically so the two sides cannot drift
 * apart — a write guard that disagrees with its own model's reads is a worse
 * failure than no guard, because it silently refuses legitimate writes.
 *
 * GUARDED CALL, unlike the bare `baseModel.setRowTypeGuard(...)` in
 * `models/Migration.js:82` and `models/SAFE.js:199`. Two existing suites
 * (`tests/unit/models/Investor.409a.test.js:8`, and the sibling for
 * SecurityAudit) mock `createModel` with a partial stub that has no
 * `setRowTypeGuard`, so a bare call makes the MODULE unloadable — `Tests: 0
 * total`, which reads almost identically to a clean pass in a summary line.
 * Migration and SAFE have no such suite, which is why their bare calls are
 * fine and these are not.
 *
 * Skipping the registration when the method is absent is the same judgement
 * `setRowTypeGuard` itself makes for a non-function predicate: a registration
 * problem must not become an availability problem. A real `createModel` always
 * provides it, so production always registers.
 */
if (typeof baseModel.setRowTypeGuard === 'function') {
    baseModel.setRowTypeGuard(isInvestorRow);
}

const Investor = {
    ...baseModel,
    tableName: 'stakeholders',
    schema: investorSchema,

    // Expose enums
    INVESTOR_TYPES,
    LEGACY_INVESTOR_TYPES,
    ENTITY_TYPES,
    ACCREDITATION_METHODS,

    /**
     * Create a new investor with validation
     * @param {Object} data - Investor data
     * @returns {Object} Created investor
     */
    async create(data) {
        // Generate investorId if not provided
        if (!data.investorId) {
            data.investorId = `inv_${uuidv4()}`;
        }

        const validation = validateInvestor(data);
        if (!validation.isValid) {
            throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
        }

        // Check for duplicate investorId
        const existing = await this.findByInvestorId(data.investorId);
        if (existing) {
            const error = new Error(`Duplicate key error: investorId ${data.investorId} already exists`);
            error.code = 11000;
            throw error;
        }

        // Set defaults
        const dataWithDefaults = {
            entityType: 'individual',
            accreditedInvestor: false,
            qibStatus: false,
            boardSeat: false,
            boardObserverRights: false,
            votingRights: true,
            preferredTermsIds: [],
            investmentAmount: 0,
            equityPercentage: 0,
            investments: [],
            totalInvested: 0,
            totalShares: 0,
            proRataRights: false,
            informationRights: false,
            coSaleRights: false,
            dragAlongObligations: false,
            tags: [],
            ...data,
            _type: 'investor'
        };

        // Calculate totals from investments if provided
        if (dataWithDefaults.investments && dataWithDefaults.investments.length > 0) {
            dataWithDefaults.totalInvested = dataWithDefaults.investments.reduce(
                (sum, inv) => sum + (inv.amount || 0), 0
            );
            dataWithDefaults.totalShares = dataWithDefaults.investments.reduce(
                (sum, inv) => sum + (inv.sharesAcquired || 0), 0
            );
        }

        return baseModel.create(dataWithDefaults);
    },

    /**
     * Find investor by investorId
     * @param {string} investorId - Investor ID
     * @returns {Object|null} Investor or null
     */
    async findByInvestorId(investorId) {
        // Issue #2219: investorId is an EXACT id, so the server-side filter
        // resolves a present row in one request; the 10,000-row client-side
        // scan (#1222) only ever ran on `stakeholders` to try to confirm an
        // ABSENCE it could not reach (13,278 rows), costing 20-35s and, for
        // `throwOnInconclusiveScan` callers, surfacing a leaked 400. Resolve by
        // the fast path: a present investor is found, an absent one returns
        // null without the scan.
        const found = await baseModel.findOne(
            { investorId, _type: 'investor' },
            { skipClientScanFallback: true }
        );
        return isInvestorRow(found) ? found : null;
    },

    /**
     * Find all investors for a company
     * @param {string} companyId - Company ID
     * @returns {Array} Investors for the company
     */
    async findByCompany(companyId) {
        return onlyInvestors(await baseModel.find({ companyId, _type: 'investor' }));
    },

    /**
     * Find accredited investors for a company
     * @param {string} companyId - Company ID
     * @returns {Array} Accredited investors
     */
    async findAccredited(companyId) {
        const investors = onlyInvestors(await baseModel.find({ companyId, _type: 'investor' }));
        return investors.filter(inv => inv.accreditedInvestor === true);
    },

    /**
     * Find investors with board seats
     * @param {string} companyId - Company ID
     * @returns {Array} Investors with board seats
     */
    async findBoardMembers(companyId) {
        const investors = onlyInvestors(await baseModel.find({ companyId, _type: 'investor' }));
        return investors.filter(inv => inv.boardSeat === true);
    },

    /**
     * Find investors by type
     * @param {string} investorType - Investor type
     * @param {Object} options - Query options
     * @returns {Array} Investors of type
     */
    async findByType(investorType, options = {}) {
        const allTypes = [...INVESTOR_TYPES, ...LEGACY_INVESTOR_TYPES];
        if (!allTypes.includes(investorType)) {
            throw new Error(`Invalid investorType: ${investorType}`);
        }
        return baseModel.find(
            { investorType, _type: 'investor' },
            options
        );
    },

    /**
     * Find investors by fundraising round
     * @param {string} roundId - Fundraising round ID
     * @param {Object} options - Query options
     * @returns {Array} Investors in round
     */
    async findByFundraisingRound(roundId, options = {}) {
        // Check both legacy field and investments array
        const allInvestors = onlyInvestors(await baseModel.find({ _type: 'investor' }, options));
        return allInvestors.filter(inv =>
            inv.relatedFundraisingRound === roundId ||
            (inv.investments && inv.investments.some(i => i.roundId === roundId))
        );
    },

    /**
     * Find major investors (above threshold)
     * @param {string} companyId - Company ID
     * @param {number} threshold - Investment threshold
     * @returns {Array} Major investors
     */
    async findMajorInvestors(companyId, threshold) {
        const investors = await this.findByCompany(companyId);
        return investors.filter(inv => (inv.totalInvested || inv.investmentAmount || 0) >= threshold);
    },

    /**
     * Add investment to investor
     * @param {string} investorId - Investor ID
     * @param {Object} investment - Investment details {roundId, amount, sharesAcquired, pricePerShare, date, shareClassId}
     * @returns {Object} Updated investor
     */
    async addInvestment(investorId, investment) {
        const investor = await this.findByInvestorId(investorId);
        if (!investor) {
            throw new Error('Investor not found');
        }

        const investments = [...(investor.investments || []), {
            ...investment,
            date: investment.date || new Date()
        }];

        const totalInvested = investments.reduce((sum, inv) => sum + (inv.amount || 0), 0);
        const totalShares = investments.reduce((sum, inv) => sum + (inv.sharesAcquired || 0), 0);

        await baseModel.updateOne(
            { investorId, _type: 'investor' },
            {
                $set: {
                    investments,
                    totalInvested,
                    totalShares,
                    updatedAt: new Date()
                }
            }
        );

        return this.findByInvestorId(investorId);
    },

    /**
     * Get investment summary by company
     * @param {string} companyId - Company ID
     * @returns {Object} Investment summary
     */
    async getInvestmentSummary(companyId) {
        const investors = await this.findByCompany(companyId);

        const summary = {
            totalInvestors: investors.length,
            totalInvested: 0,
            totalShares: 0,
            byType: {},
            accreditedCount: 0,
            boardMembers: 0
        };

        for (const inv of investors) {
            summary.totalInvested += inv.totalInvested || inv.investmentAmount || 0;
            summary.totalShares += inv.totalShares || 0;

            const type = inv.investorType || 'unknown';
            if (!summary.byType[type]) {
                summary.byType[type] = { count: 0, invested: 0 };
            }
            summary.byType[type].count++;
            summary.byType[type].invested += inv.totalInvested || inv.investmentAmount || 0;

            if (inv.accreditedInvestor) summary.accreditedCount++;
            if (inv.boardSeat) summary.boardMembers++;
        }

        return summary;
    },

    /**
     * Get total investment amount by type
     * @param {string} investorType - Investor type
     * @returns {number} Total investment amount
     */
    async getTotalInvestmentByType(investorType) {
        const investors = await this.findByType(investorType);
        return investors.reduce((total, inv) =>
            total + (inv.totalInvested || inv.investmentAmount || 0), 0
        );
    },

    /**
     * Get total equity by type
     * @param {string} investorType - Investor type
     * @returns {number} Total equity percentage
     */
    async getTotalEquityByType(investorType) {
        const investors = await this.findByType(investorType);
        return investors.reduce((total, inv) => total + (inv.equityPercentage || 0), 0);
    },

    /**
     * Update investor
     * @param {string} investorId - Investor ID
     * @param {Object} updateData - Data to update
     * @returns {Object|null} Updated investor
     */
    async updateByInvestorId(investorId, updateData) {
        // Validate update data
        const allTypes = [...INVESTOR_TYPES, ...LEGACY_INVESTOR_TYPES];
        if (updateData.investorType && !allTypes.includes(updateData.investorType)) {
            throw new Error(`Invalid investorType: ${updateData.investorType}`);
        }
        if (updateData.entityType && !ENTITY_TYPES.includes(updateData.entityType)) {
            throw new Error(`Invalid entityType: ${updateData.entityType}`);
        }
        if (updateData.accreditationMethod && !ACCREDITATION_METHODS.includes(updateData.accreditationMethod)) {
            throw new Error(`Invalid accreditationMethod: ${updateData.accreditationMethod}`);
        }

        // Issue #2219: resolve by the exact investorId via the server-side fast
        // path, NOT the 10,000-row client-side scan. On `stakeholders` (13,278
        // rows in production) that scan took 20-35s per call and, on the KYC
        // denormalization write for a self-registered investor with no
        // stakeholder row, ran to the bound for no effect — the update is a
        // no-op when the row is absent regardless. `findByInvestorId` below is
        // scoped the same way, so the read-back costs one request, not a scan.
        await baseModel.updateOne(
            { investorId, _type: 'investor' },
            { $set: { ...updateData, updatedAt: new Date() } },
            { skipClientScanFallback: true }
        );
        return this.findByInvestorId(investorId);
    },

    /**
     * Delete investor
     * @param {string} investorId - Investor ID
     * @returns {Object} Delete result
     */
    async deleteByInvestorId(investorId) {
        return baseModel.deleteOne({ investorId, _type: 'investor' });
    },

    /**
     * Find all investors (filtered by type)
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Array} Investors
     */
    async find(query = {}, options = {}) {
        return onlyInvestors(await baseModel.find({ ...query, _type: 'investor' }, options));
    },

    /**
     * Find a single investor
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Object|null} Investor or null
     */
    async findOne(query = {}, options = {}) {
        const found = await baseModel.findOne({ ...query, _type: 'investor' }, options);
        return isInvestorRow(found) ? found : null;
    },

    /**
     * Count investors matching query
     * @param {Object} query - Query filter
     * @returns {number} Count
     */
    async countDocuments(query = {}) {
        return baseModel.countDocuments({ ...query, _type: 'investor' });
    },

    /**
     * Search investors by text
     * @param {string} searchText - Text to search
     * @returns {Array} Matching investors
     */
    async search(searchText) {
        const results = onlyInvestors(await baseModel.find({ _type: 'investor' }));
        const lowerSearch = searchText.toLowerCase();
        return results.filter(inv =>
            inv.name?.toLowerCase().includes(lowerSearch) ||
            inv.email?.toLowerCase().includes(lowerSearch) ||
            inv.investorId?.toLowerCase().includes(lowerSearch)
        );
    }
};

/**
 * Issue #1894: export the row-type predicate, so a caller that resolves a row
 * WITHOUT going through this model can still ask "is this actually an
 * investor?" against the one definition.
 *
 * `controllers/investorController` is such a caller: all four of its
 * single-record sites go through `databaseAdapter`, which maps `Investor` to
 * the shared `stakeholders` table and has no `_type` predicate at all. So
 * every guard #1626/#1658/#1675 added inside this file was bypassed, and a
 * stakeholder's row_id resolved as an "investor" — deletably.
 *
 * Exported rather than reimplemented there, because a second copy of this
 * predicate is how the shared-table family keeps recurring: #1626 already
 * records that `Stakeholder.isStakeholderRow` and this function are the same
 * idea written twice, and #984/#1148 are this codebase's standing lesson about
 * what happens when a rule has more than one definition.
 */
module.exports = Investor;
module.exports.isInvestorRow = isInvestorRow;
module.exports.onlyInvestors = onlyInvestors;
