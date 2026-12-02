/**
 * Company Model
 * Migrated: ZeroDB Migration - Issue #175
 * Enhanced: Issue #261 - Added legal structure fields for 409A compliance
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

// Entity type enum values for 409A compliance
const ENTITY_TYPES = [
    'C_CORP',
    'S_CORP',
    'LLC',
    'LP',
    'DELAWARE_C_CORP',
    'DELAWARE_LLC'
];

// US States enum for state of incorporation
const US_STATES = [
    'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
    'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
    'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
    'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
    'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
    'DC', 'PR', 'VI', 'GU', 'AS', 'MP'
];

// Tax status enum values
const TAX_STATUS_TYPES = ['ACTIVE', 'SUSPENDED', 'DISSOLVED'];

/**
 * Account lifecycle status (distinct from taxStatus, which is a tax-authority
 * standing, not an account state).
 *
 *   active        — a real, owned company account. The historical default, so
 *                   every pre-existing company row reads as active.
 *   pending_claim — provisioned by an AI agent on a human's behalf and not yet
 *                   claimed. The row is real but has no owner: no user is linked
 *                   to it, and it is excluded from every company read surface
 *                   until a human redeems the claim token.
 */
const ACCOUNT_STATUS_TYPES = ['active', 'pending_claim'];

// Fiscal year end months
const FISCAL_YEAR_END_MONTHS = [
    'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
    'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'
];

// Schema definition for documentation and validation
const companySchema = {
    companyId: { type: 'string', required: true, unique: true },
    CompanyName: { type: 'string', required: true },
    CompanyType: {
        type: 'string',
        required: true,
        enum: ['startup', 'corporation', 'non-profit', 'government']
    },
    RegisteredAddress: { type: 'string', required: true },
    TaxID: { type: 'string', required: true },
    corporationDate: { type: 'date', required: true },

    // Legal structure fields for 409A compliance (Issue #261)
    entityType: {
        type: 'string',
        enum: ENTITY_TYPES,
        required: false
    },
    stateOfIncorporation: {
        type: 'string',
        enum: US_STATES,
        required: false
    },
    dateOfIncorporation: { type: 'date', required: false },
    qualifiedSmallBusiness: { type: 'boolean', default: false },
    section1202Eligible: { type: 'boolean', default: false },
    taxStatus: {
        type: 'string',
        enum: TAX_STATUS_TYPES,
        default: 'ACTIVE'
    },
    registeredAgentName: { type: 'string', required: false },
    registeredAgentAddress: {
        type: 'object',
        properties: {
            street: { type: 'string' },
            city: { type: 'string' },
            state: { type: 'string', enum: US_STATES },
            zip: { type: 'string' },
            country: { type: 'string', default: 'USA' }
        },
        required: false
    },
    ein: { type: 'string', encrypted: true, required: false },
    fiscalYearEnd: {
        type: 'string',
        enum: FISCAL_YEAR_END_MONTHS,
        required: false
    },
    authorizedShares: { type: 'number', required: false },

    // Stripe billing integration
    stripeCustomerId: { type: 'string', required: false, default: null },

    // Account lifecycle (Claimable Resources: agent-provisioned accounts)
    status: {
        type: 'string',
        enum: ACCOUNT_STATUS_TYPES,
        default: 'active'
    },
    // SHA-256 of the claim token. The plaintext token is never persisted, so a
    // read of the companies table cannot be replayed into an account takeover.
    claimTokenHash: { type: 'string', required: false, default: null },
    claimTokenExpires: { type: 'date', required: false, default: null },
    // Where the claim link was emailed. Sensitive: never served by a read API.
    claimContactEmail: { type: 'string', required: false, default: null },
    // Identifier the provisioning agent self-reported, for audit only.
    provisionedByAgent: { type: 'string', required: false, default: null },
    claimedAt: { type: 'date', required: false, default: null },

    createdAt: { type: 'date' },
    updatedAt: { type: 'date' }
};

/**
 * Fields that must never reach a client through any company read endpoint.
 * Exported so every read surface strips the same set.
 */
const CLAIM_SENSITIVE_FIELDS = [
    'claimTokenHash',
    'claimTokenExpires',
    'claimContactEmail'
];

// Create the base model
const baseModel = createModel('companies', companySchema);

/**
 * Issue #1636 (item 3): FOUR models share the one physical `companies` table.
 *
 *   models/Company.js                companyId        (this file)
 *   models/Migration.js              name             stamps + filters `_type: 'migration'`
 *   models/integrationModel.js       IntegrationID    `_type: 'integration_module'`
 *   models/investmentTrackerModel.js TrackID          `_type: 'investment_tracker'`
 *
 * The three secondaries each stamp and filter a `_type` discriminator; this
 * file had no notion of it (0 occurrences). So unfiltered list reads returned
 * migration records and integration modules as companies, into search results
 * and analytics:
 *
 *   controllers/searchController.js:303,684  Company.find(filter)
 *   services/financialDataService.js:714     Company.find(companyFilter)
 *   services/similarityService.js:494        Company.find(companyId ? { companyId } : {})
 *
 * That last one sends `{}` when given no companyId — an empty filter over a
 * shared table.
 *
 * 8th and last instance from the #1636 sweep — #1398 `securities` (the
 * precedent this copies), #1613 `financial_reports`, #1626 `stakeholders`,
 * #1636 items 1 `audit_logs` and 2 `valuations`, #1026, #1033.
 *
 * NARROWER than its siblings, and measured rather than assumed: NONE of the
 * three secondaries carries a `companyId` at all (0 occurrences in each), so
 * `findByCompanyId` was never exploitable. `investmentTrackerModel` has a
 * `Company` field, but it is a free-text NAME rather than an id — which is what
 * makes this table look more dangerous than it is.
 *
 * ON `companyId` DOUBLING AS THE TENANCY FIELD: #1636 raised that as a reason
 * the predicate choice might be wrong here. It does not apply. On a `companies`
 * row `companyId` is the row's own IDENTITY, not a pointer to an owning tenant,
 * and it is `{ required: true, unique: true }` and auto-generated in `create`.
 * Using it as the type predicate neither weakens nor duplicates a tenancy
 * check — there is no tenancy check on this table to weaken.
 *
 * Keyed on PRESENCE rather than on `_type` because `create` below has never
 * written `_type`: a `_type === 'company'` predicate would match NOTHING and
 * make every company in the product invisible. Presence needs no migration and
 * is correct for existing production rows immediately.
 *
 * FILTERED CLIENT-SIDE, as all the prior instances do: ZeroDB cannot filter
 * inside `row_data` (documented at `ZeroDBModel._scanPagesFor`) and every field
 * here lives there, so a type term in the query would be accepted and ignored.
 */
/*
 * Issue #1675: `companyId` presence ALONE does not identify the row type.
 * The three secondaries never write `companyId` THEMSELVES, but
 * `integrationModel` and `investmentTrackerModel` build `{ ...data, _type }`
 * from a request body (and Migration from its caller), so a module scoped to a
 * company carries `companyId` — and matched `Company.deleteOne({ companyId })`
 * exactly. Each secondary has stamped its `_type` since it was created on
 * ZeroDB, and this model has never written one, so a row positively stamped as
 * a secondary is refused while every legacy (unstamped) company stays readable
 * and writable.
 */
const COMPANY_TABLE_FOREIGN_TYPES = new Set(['migration', 'integration_module', 'investment_tracker']);
const isCompanyRow = (row) => Boolean(
    row && typeof row === 'object' && !Array.isArray(row)
    && row.companyId && !COMPANY_TABLE_FOREIGN_TYPES.has(row._type)
);

/** Keep only genuine company rows from a read of the shared table. */
const onlyCompanies = (rows) => (Array.isArray(rows) ? rows.filter(isCompanyRow) : []);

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
    baseModel.setRowTypeGuard(isCompanyRow);
}

// Extended Company model with business logic
const Company = {
    ...baseModel,
    tableName: 'companies',
    schema: companySchema,

    /**
     * Create a new company with defaults
     * @param {Object} data - Company data
     * @returns {Object} Created company
     */
    async create(data) {
        // Generate companyId if not provided
        if (!data.companyId) {
            data.companyId = `company_${uuidv4()}`;
        }

        const createdCompany = await baseModel.create.call(baseModel, data);

        // Create default settings for the company asynchronously (don't wait)
        // This will not block company creation if settings creation fails
        try {
            const Settings = require('./Settings');
            await Settings.createCompanySettings(createdCompany.companyId);
        } catch (settingsError) {
            console.error('Failed to create default company settings:', settingsError);
            // Continue anyway - settings can be created later if needed
        }

        return createdCompany;
    },

    /**
     * Find company by companyId
     * @param {string} companyId - Company ID
     * @returns {Object|null} Company or null
     */
    async findByCompanyId(companyId) {
        // #1636: never exploitable today (no foreign row carries a companyId),
        // but it must stay that way if one ever gains the field.
        const found = await baseModel.findOne.call(baseModel, { companyId });
        return isCompanyRow(found) ? found : null;
    },

    /**
     * Find companies by type
     * @param {string} type - Company type
     * @returns {Array} Companies of given type
     */
    async findByType(type) {
        return onlyCompanies(await baseModel.find.call(baseModel, { CompanyType: type }));
    },

    /**
     * Find companies by entity type (for 409A compliance)
     * @param {string} entityType - Entity type (C_CORP, S_CORP, LLC, etc.)
     * @returns {Array} Companies with the specified entity type
     */
    async findByEntityType(entityType) {
        return onlyCompanies(await baseModel.find.call(baseModel, { entityType }));
    },

    /**
     * Find companies by state of incorporation
     * @param {string} state - US state code (e.g., 'DE', 'CA')
     * @returns {Array} Companies incorporated in the specified state
     */
    async findByStateOfIncorporation(state) {
        return baseModel.find.call(baseModel, { stateOfIncorporation: state });
    },

    /**
     * Find companies eligible for QSBS (Qualified Small Business Stock)
     * @returns {Array} Companies with qualifiedSmallBusiness = true
     */
    async findQSBSEligible() {
        return baseModel.find.call(baseModel, { qualifiedSmallBusiness: true });
    },

    /**
     * Find companies eligible for Section 1202 tax exclusion
     * @returns {Array} Companies with section1202Eligible = true
     */
    async findSection1202Eligible() {
        return baseModel.find.call(baseModel, { section1202Eligible: true });
    },

    /**
     * Find companies by tax status
     * @param {string} status - Tax status (ACTIVE, SUSPENDED, DISSOLVED)
     * @returns {Array} Companies with the specified tax status
     */
    async findByTaxStatus(status) {
        return baseModel.find.call(baseModel, { taxStatus: status });
    },

    /**
     * Update legal structure fields for a company
     * @param {string} companyId - Company ID
     * @param {Object} legalStructureData - Legal structure data to update
     * @returns {Object} Updated company
     */
    async updateLegalStructure(companyId, legalStructureData) {
        const allowedFields = [
            'entityType', 'stateOfIncorporation', 'dateOfIncorporation',
            'qualifiedSmallBusiness', 'section1202Eligible', 'taxStatus',
            'registeredAgentName', 'registeredAgentAddress', 'ein',
            'fiscalYearEnd', 'authorizedShares'
        ];

        // Filter to only allowed fields
        const updateData = {};
        for (const field of allowedFields) {
            if (legalStructureData[field] !== undefined) {
                updateData[field] = legalStructureData[field];
            }
        }

        return baseModel.findOneAndUpdate.call(
            baseModel,
            { companyId },
            { $set: updateData },
            { new: true }
        );
    },

    /**
     * Check if a company is Delaware incorporated (common for startups)
     * @param {string} companyId - Company ID
     * @returns {boolean} True if incorporated in Delaware
     */
    async isDelawareIncorporated(companyId) {
        const company = await baseModel.findOne.call(baseModel, { companyId });
        if (!company) return false;
        return company.stateOfIncorporation === 'DE' ||
               company.entityType === 'DELAWARE_C_CORP' ||
               company.entityType === 'DELAWARE_LLC';
    },

    /**
     * Validate entity type value
     * @param {string} entityType - Entity type to validate
     * @returns {boolean} True if valid
     */
    isValidEntityType(entityType) {
        return ENTITY_TYPES.includes(entityType);
    },

    /**
     * Validate state code
     * @param {string} state - State code to validate
     * @returns {boolean} True if valid
     */
    isValidState(state) {
        return US_STATES.includes(state);
    },

    /**
     * Validate tax status
     * @param {string} status - Tax status to validate
     * @returns {boolean} True if valid
     */
    isValidTaxStatus(status) {
        return TAX_STATUS_TYPES.includes(status);
    },

    /**
     * Validate fiscal year end month
     * @param {string} month - Month to validate
     * @returns {boolean} True if valid
     */
    isValidFiscalYearEnd(month) {
        return FISCAL_YEAR_END_MONTHS.includes(month);
    },

    /**
     * Validate account lifecycle status
     * @param {string} status - Status to validate
     * @returns {boolean} True if valid
     */
    isValidAccountStatus(status) {
        return ACCOUNT_STATUS_TYPES.includes(status);
    },

    /**
     * Strip claim-flow secrets from a company record before it is served.
     *
     * Applied to every company read surface. A company that was once
     * pending_claim keeps its claim residue in the row (useful for audit) but
     * that residue must never leave the server.
     *
     * @param {Object} company - Raw company row
     * @returns {Object|null} Company safe to serialize to a client
     */
    toSafeJSON(company) {
        if (!company) return null;
        const safe = { ...company };
        for (const field of CLAIM_SENSITIVE_FIELDS) {
            delete safe[field];
        }
        return safe;
    },

    /**
     * True when a company row has not yet been claimed by a human.
     * @param {Object} company - Company row
     * @returns {boolean}
     */
    isPendingClaim(company) {
        return !!company && company.status === 'pending_claim';
    },

    // Enum exports for external use
    ENTITY_TYPES,
    US_STATES,
    TAX_STATUS_TYPES,
    FISCAL_YEAR_END_MONTHS,
    ACCOUNT_STATUS_TYPES,
    CLAIM_SENSITIVE_FIELDS,

    // Expose base model methods
    //
    // #1636: the three READ methods are wrapped, not bound straight through.
    //
    // This block is the AUTHORITATIVE definition — it sits after `...baseModel`
    // and after every named finder, so anything defined earlier in this object
    // literal is silently overwritten here. An override placed above would look
    // correct, pass review, and do nothing. That exact mistake was made and
    // caught by a test while fixing #1626; models/Stakeholder.js and
    // models/Activity.js have the identical block.
    //
    // These generic reads are the ones that actually leaked:
    // searchController.js:303,684, financialDataService.js:714 and
    // similarityService.js:494 all call `Company.find(...)` directly.
    find: async (query = {}, options = {}) =>
        onlyCompanies(await baseModel.find.call(baseModel, query, options)),
    findOne: async (query = {}, options = {}) => {
        const found = await baseModel.findOne.call(baseModel, query, options);
        return isCompanyRow(found) ? found : null;
    },
    findById: async (id, options = {}) => {
        const found = await baseModel.findById.call(baseModel, id, options);
        return isCompanyRow(found) ? found : null;
    },
    // #1658: the WRITE methods, guarded for the same reason as the reads above.
    //
    // #1636 item 3 guarded find/findOne/findById but left these bare passthroughs, which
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
    // availability rather than merely hiding rows (#1007). `isCompanyRow` keys on the
    // key field being PRESENT, never on `_type`, so a legacy row with no
    // `_type` — which is what every pre-existing production row looks like —
    // stays writable.
    updateOne: async (query, update, options) => {
        const target = await Company.findOne(query, options);
        if (!target) return { modified_count: 0, matched_count: 0 };
        return baseModel.updateOne.call(baseModel, query, update, options);
    },
    updateMany: async (query, update, options) => {
        // Unbounded by construction, so it gets the read guard rather than a
        // single-row resolve: if no row of this model matches, nothing is
        // written at all.
        const targets = await Company.find(query, options);
        if (!targets || targets.length === 0) return { modified_count: 0, matched_count: 0 };
        return baseModel.updateMany.call(baseModel, query, update, options);
    },
    findOneAndUpdate: baseModel.findOneAndUpdate.bind(baseModel),
    findByIdAndUpdate: baseModel.findByIdAndUpdate.bind(baseModel),
    // #1658, destructive side. #818 is this repo's precedent for a filter bug
    // deleting every row of a table in production, so a foreign target means NO
    // delete request is issued at all, not merely a zero count reported.
    deleteOne: async (query) => {
        const target = await Company.findOne(query);
        if (!target) return { deleted_count: 0 };
        return baseModel.deleteOne.call(baseModel, query);
    },
    deleteMany: async (query) => {
        const targets = await Company.find(query);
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
    countDocuments: async (query) => (await Company.find(query)).length,
    exists: baseModel.exists.bind(baseModel),
    distinct: baseModel.distinct.bind(baseModel),
    aggregate: baseModel.aggregate.bind(baseModel)
};

module.exports = Company;
