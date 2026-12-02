/**
 * SPV Model
 * Migrated: ZeroDB Migration - Issue #175
 *
 * Special Purpose Vehicle (SPV) entity for managing investment structures.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');
const { guardedTransition } = require('./base/guardedTransition');

// Valid status values (lifecycle states for issue #580)
//
// Issue #2066: `wound_up` is a fund that ran its course and was closed down
// through POST /spv/:id/close. It is distinct from both neighbours: `wired`
// is the raise completing (capital deployed, fund still live) and `canceled`
// is the deal falling through (LPs are told their money is coming back).
// Before this member existed, closeSPV wrote `wired`, so a closed SPV could
// not be told apart from one that had merely finished raising and a second
// close could not be refused.
//
// Deliberately NOT spelled `closed`: that is a legacy spelling which
// LEGACY_STATUS_MAP maps to `wired`, and rows carrying it are a migration
// question (#2066 item 4), not something to reinterpret here.
const WOUND_UP_STATUS = 'wound_up';
const VALID_STATUSES = ['draft', 'in_review', 'raising', 'closing', 'wired', WOUND_UP_STATUS, 'canceled'];

// Map legacy status values to new lifecycle states
const LEGACY_STATUS_MAP = {
  active: 'raising',
  inactive: 'draft',
  dissolved: 'canceled',
  pending: 'in_review',
  closed: 'wired',
  liquidated: 'canceled'
};

// Transition rules: key = current status, value = array of allowed next statuses
const TRANSITION_RULES = {
  draft: ['in_review', 'canceled'],
  in_review: ['raising', 'draft', 'canceled'],
  raising: ['closing', 'canceled'],
  closing: ['wired', 'canceled'],
  wired: [WOUND_UP_STATUS, 'canceled'],
  // Issue #2066: terminal. validateTransition also exempts it from the
  // "any -> canceled" shortcut — see there.
  [WOUND_UP_STATUS]: [],
  canceled: []
};

// Steps required for draft -> in_review transition
const REQUIRED_STEPS_FOR_REVIEW = ['terms', 'adviser', 'memo', 'carry'];
const VALID_COMPLIANCE_STATUSES = ['Compliant', 'NonCompliant', 'PendingReview'];

// Enum constants for new fields
const VALID_COMPANY_STAGES = ['pre-seed', 'seed', 'series-a', 'series-b', 'post-revenue', 'other'];
const VALID_INCORPORATION_TYPES = ['c-corp', 'llc', 's-corp', 'other'];
const VALID_MONTHS_OF_RUNWAY = ['less-than-12', '12-or-more'];
const VALID_TRANSACTION_TYPES = ['primary', 'secondary'];
const VALID_INSTRUMENTS = ['safe', 'convertible-note', 'preferred-equity', 'common-equity', 'other'];
const VALID_VALUATIONS = ['capped', 'uncapped'];
const VALID_ADVISER_TYPES = ['platform-advisor', 'self-advised'];

// Issue #787: distinguishes who this SPV is actually for.
// 'fund_lead' (default) is today's only real shape: a sponsor company
// (ParentCompanyID) raising capital from LPs to invest in OTHER companies.
// 'founder_self_raise': a founder running an SPV to raise into their OWN
// company — ParentCompanyID may be absent/irrelevant.
// 'syndicate_lead': an individual (not necessarily tied to a sponsor
// company) leading a one-off deal into a specific target company.
// Every existing SPV row predates this field and has no value for it —
// callers must treat a missing spvType as 'fund_lead', never as invalid.
const VALID_SPV_TYPES = ['fund_lead', 'founder_self_raise', 'syndicate_lead'];

// Validation functions
const validators = {
    isValidStatus: (status) => VALID_STATUSES.includes(status),
    isValidComplianceStatus: (status) => VALID_COMPLIANCE_STATUSES.includes(status),
    isValidDate: (date) => date instanceof Date && !isNaN(date),
    isValidCompanyStage: (stage) => VALID_COMPANY_STAGES.includes(stage),
    isValidIncorporationType: (type) => VALID_INCORPORATION_TYPES.includes(type),
    isValidMonthsOfRunway: (val) => VALID_MONTHS_OF_RUNWAY.includes(val),
    isValidTransactionType: (type) => VALID_TRANSACTION_TYPES.includes(type),
    isValidInstrument: (inst) => VALID_INSTRUMENTS.includes(inst),
    isValidValuation: (val) => VALID_VALUATIONS.includes(val),
    isValidAdviserType: (type) => VALID_ADVISER_TYPES.includes(type),
    isValidSpvType: (type) => VALID_SPV_TYPES.includes(type)
};

// Schema definition for documentation and validation
const spvSchema = {
    // --- Original fields (required) ---
    SPVID: { type: 'string', required: true, unique: true },
    Name: { type: 'string', required: true },
    Purpose: { type: 'string', required: true },
    CreationDate: { type: 'date', required: true },
    Status: {
        type: 'string',
        required: true,
        enum: VALID_STATUSES
    },
    ParentCompanyID: { type: 'string', required: true },
    ComplianceStatus: {
        type: 'string',
        required: true,
        enum: VALID_COMPLIANCE_STATUSES
    },

    // --- Basic Info additions (all optional) ---
    companyId: { type: 'string' },
    companyLegalName: { type: 'string' },
    companyStage: { type: 'string', enum: VALID_COMPANY_STAGES },
    countryOfIncorporation: { type: 'string', default: 'United States' },
    incorporationType: { type: 'string', enum: VALID_INCORPORATION_TYPES },
    founderEmails: { type: 'array' },
    monthsOfRunway: { type: 'string', enum: VALID_MONTHS_OF_RUNWAY },
    proRataRights: { type: 'boolean' },
    targetClosingDate: { type: 'date' },
    lpMinimumInvestment: { type: 'number' },

    // --- Founder-led SPV support (issue #787, additive-only) ---
    // Optional. A missing value means the same thing it always has:
    // a fund-lead-sponsored SPV. Never validated as required, since every
    // SPV row created before this field existed has no value for it.
    spvType: { type: 'string', enum: VALID_SPV_TYPES },
    // The individual actually running this specific deal, as distinct from
    // fundLead (a free-text name/label field below) or any company-level
    // admin/founder role. Optional; not back-filled for existing rows.
    dealLeadUserId: { type: 'string' },
    // Issue #790. ParentCompanyID carries TWO meanings that only diverge for a
    // syndicate lead: which OpenCap Stack tenant owns the row, and which
    // company is sponsoring the raise. Tenancy can never be absent —
    // middleware/companyScope.js reads ParentCompanyID as a tenancy alias, and
    // under #970 a row whose tenancy cannot be resolved is denied to every
    // non-super_admin (its own creator included) and matches no list query. So
    // ParentCompanyID stays pinned from the session, and this flag records
    // whether it ALSO means "sponsor" — letting a list/detail view show the
    // deal lead's identity where a sponsoring company name would otherwise go.
    // Absent means what it always has: the parent company IS the sponsor.
    hasSponsorCompany: { type: 'boolean' },

    // --- Terms ---
    transactionType: { type: 'string', enum: VALID_TRANSACTION_TYPES },
    instrument: { type: 'string', enum: VALID_INSTRUMENTS },
    includesTokenWarrant: { type: 'boolean' },
    valuation: { type: 'string', enum: VALID_VALUATIONS },
    valuationCap: { type: 'number' },
    discount: { type: 'number' },
    round: { type: 'string' },
    roundSize: { type: 'number' },
    allocation: { type: 'number' },
    otherTerms: { type: 'string' },
    termDocuments: { type: 'array' },

    // --- Adviser & ERA ---
    adviserType: { type: 'string', enum: VALID_ADVISER_TYPES },
    masterPartnershipEntity: { type: 'string' },
    fundLead: { type: 'string' },

    // --- Data room & memo ---
    memo: { type: 'string' },
    pitchDeckUrl: { type: 'string' },
    coInvestors: { type: 'array' },  // [{name: string, amount: number}]
    pastFinancing: { type: 'boolean' },
    risks: { type: 'array' },
    disclosures: { type: 'object' },  // boolean fields: investedPreviously, downRound, advisoryShares, officerOrEmployee, relativeWorking, otherConflicts, noConflicts

    // --- Carry & GP ---
    carryPercentage: { type: 'number', default: 0 },
    carryRecipientEntity: { type: 'string' },
    gpCommitmentAmount: { type: 'number' },
    gpCommitmentFromFund: { type: 'boolean' },
    investingOnDifferentTerms: { type: 'boolean' },
    dealPartners: { type: 'array' },  // [{userId: string, carryPercentage: number}]

    // --- Platform fee ---
    // OpenCap Stack takes 5% carried interest on every SPV as a platform fee.
    // This is fixed and non-negotiable; stored for auditability and waterfall calculations.
    platformCarryPercentage: { type: 'number', default: 5 },

    // --- Additional services ---
    has3c7ParallelFunds: { type: 'boolean' },
    hasFinancialStatements: { type: 'boolean' },

    // --- Wire instructions (issue #749) ---
    // Where LPs send their capital. A nested object so the whole set is
    // replaced atomically — a half-updated routing/account pair is a wire to
    // the wrong place. Written ONLY through PUT /spv/:id/wire-instructions,
    // which applies a field allowlist; deliberately absent from the
    // controller's EXTENDED_FIELDS whitelist so the details cannot be changed
    // as a side effect of a wizard save or a generic PATCH.
    // Shape: { bankName, bankAddress, beneficiaryName, beneficiaryAddress,
    //          routingNumber, accountNumber, accountType, swiftCode, iban,
    //          intermediaryBank, reference, notes, updatedAt, updatedBy }
    wireInstructions: { type: 'object' },

    // --- Metrics ---
    totalRaised: { type: 'number', default: 0 },
    lpCount: { type: 'number', default: 0 },

    // --- Wizard state ---
    wizardStep: { type: 'number', default: 0 },
    wizardCompletedSteps: { type: 'array' },

    // --- Status lifecycle (issue #580) ---
    statusHistory: { type: 'array' }, // [{status, changedAt, changedBy}]

    createdAt: { type: 'date' },
    updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('spvs', spvSchema);

// Extended SPV model with business logic
const SPV = {
    ...baseModel,
    tableName: 'spvs',
    schema: spvSchema,
    validators,
    VALID_STATUSES,
    WOUND_UP_STATUS,
    LEGACY_STATUS_MAP,
    TRANSITION_RULES,
    REQUIRED_STEPS_FOR_REVIEW,
    VALID_COMPLIANCE_STATUSES,
    VALID_COMPANY_STAGES,
    VALID_INCORPORATION_TYPES,
    VALID_MONTHS_OF_RUNWAY,
    VALID_TRANSACTION_TYPES,
    VALID_INSTRUMENTS,
    VALID_VALUATIONS,
    VALID_ADVISER_TYPES,
    VALID_SPV_TYPES,

    /**
     * Normalize a legacy status value to the new lifecycle status.
     * Returns the status unchanged if it is already a valid lifecycle status.
     * @param {string} status - Status value (possibly legacy)
     * @returns {string} Normalized status
     */
    normalizeStatus(status) {
        if (!status) return 'draft';
        const lower = status.toLowerCase();
        if (VALID_STATUSES.includes(lower)) return lower;
        if (LEGACY_STATUS_MAP[lower]) return LEGACY_STATUS_MAP[lower];
        return lower;
    },

    /**
     * Normalize spvType for a read SPV row. Issue #787: every row created
     * before this field existed has no value for it, and that absence has
     * always meant the same thing — a fund-lead-sponsored SPV — so callers
     * must never treat a missing spvType as invalid or unknown.
     * @param {string} [spvType] - Possibly-absent spvType value
     * @returns {string} A valid member of VALID_SPV_TYPES
     */
    normalizeSpvType(spvType) {
        if (!spvType) return 'fund_lead';
        const lower = String(spvType).toLowerCase();
        return VALID_SPV_TYPES.includes(lower) ? lower : 'fund_lead';
    },

    /**
     * Validate whether a status transition is allowed.
     * @param {string} fromStatus - Current status
     * @param {string} toStatus - Desired status
     * @returns {{ valid: boolean, reason?: string }}
     */
    validateTransition(fromStatus, toStatus) {
        if (!VALID_STATUSES.includes(toStatus)) {
            return { valid: false, reason: `Invalid target status '${toStatus}'. Must be one of: ${VALID_STATUSES.join(', ')}` };
        }
        // Issue #2066: a wound-up SPV is terminal with no exceptions. This is
        // checked BEFORE the "any -> canceled" shortcut on purpose: `canceled`
        // is the status whose LP email says any funds sent will be returned,
        // so letting a wound-up fund through that shortcut would mail a refund
        // notice after a completed wind-down.
        if (fromStatus === WOUND_UP_STATUS) {
            return { valid: false, reason: `SPV is '${WOUND_UP_STATUS}', which is terminal: no further status change is allowed` };
        }
        // "any -> canceled" is always allowed
        if (toStatus === 'canceled') {
            return { valid: true };
        }
        const allowed = TRANSITION_RULES[fromStatus];
        if (!allowed || !allowed.includes(toStatus)) {
            return { valid: false, reason: `Transition from '${fromStatus}' to '${toStatus}' is not allowed` };
        }
        return { valid: true };
    },

    /**
     * Create a new SPV with defaults and validation
     * @param {Object} data - SPV data
     * @returns {Object} Created SPV
     */
    async create(data) {
        // Generate SPVID if not provided
        if (!data.SPVID) {
            data.SPVID = `spv_${uuidv4()}`;
        }

        // Validate required fields
        if (!data.Name) {
            throw new Error('Name is required');
        }
        if (!data.Purpose) {
            throw new Error('Purpose is required');
        }
        if (!data.ParentCompanyID) {
            throw new Error('ParentCompanyID is required');
        }

        // Validate Status
        if (data.Status && !validators.isValidStatus(data.Status)) {
            throw new Error(`Invalid status. Valid values: ${VALID_STATUSES.join(', ')}`);
        }

        // Validate ComplianceStatus
        if (data.ComplianceStatus && !validators.isValidComplianceStatus(data.ComplianceStatus)) {
            throw new Error(`Invalid compliance status. Valid values: ${VALID_COMPLIANCE_STATUSES.join(', ')}`);
        }

        // Ensure CreationDate is set
        if (!data.CreationDate) {
            data.CreationDate = new Date().toISOString();
        }

        return baseModel.create.call(baseModel, data);
    },

    /**
     * Find SPV by SPVID
     * @param {string} spvId - SPV ID
     * @returns {Object|null} SPV or null
     */
    async findBySPVID(spvId) {
        return baseModel.findOne.call(baseModel, { SPVID: spvId });
    },

    /**
     * Find SPVs by parent company
     * @param {string} parentCompanyId - Parent Company ID
     * @returns {Array} SPVs belonging to the parent company
     */
    async findByParentCompany(parentCompanyId) {
        return baseModel.find.call(baseModel, { ParentCompanyID: parentCompanyId });
    },

    /**
     * Find SPVs by status
     * @param {string} status - SPV status
     * @returns {Array} SPVs with given status
     */
    async findByStatus(status) {
        if (!validators.isValidStatus(status)) {
            return [];
        }
        return baseModel.find.call(baseModel, { Status: status });
    },

    /**
     * Find SPVs by compliance status
     * @param {string} complianceStatus - Compliance status
     * @returns {Array} SPVs with given compliance status
     */
    async findByComplianceStatus(complianceStatus) {
        if (!validators.isValidComplianceStatus(complianceStatus)) {
            return [];
        }
        return baseModel.find.call(baseModel, { ComplianceStatus: complianceStatus });
    },

    /**
     * Find active SPVs
     * @returns {Array} Active SPVs
     */
    async findActive() {
        return baseModel.find.call(baseModel, { Status: 'active' });
    },

    /**
     * Update SPV status
     * @param {string} spvId - SPV ID
     * @param {string} status - New status
     * @returns {Object} Update result
     */
    async updateStatus(spvId, status) {
        if (!validators.isValidStatus(status)) {
            throw new Error(`Invalid status. Valid values: ${VALID_STATUSES.join(', ')}`);
        }
        return baseModel.updateOne.call(baseModel, { SPVID: spvId }, { $set: { Status: status } });
    },

    /**
     * Update SPV compliance status
     * @param {string} spvId - SPV ID
     * @param {string} complianceStatus - New compliance status
     * @returns {Object} Update result
     */
    async updateComplianceStatus(spvId, complianceStatus) {
        if (!validators.isValidComplianceStatus(complianceStatus)) {
            throw new Error(`Invalid compliance status. Valid values: ${VALID_COMPLIANCE_STATUSES.join(', ')}`);
        }
        return baseModel.updateOne.call(baseModel, { SPVID: spvId }, { $set: { ComplianceStatus: complianceStatus } });
    },

    /**
     * Get valid status values
     * @returns {Array} Valid status values
     */
    getValidStatuses() {
        return [...VALID_STATUSES];
    },

    /**
     * Get valid compliance status values
     * @returns {Array} Valid compliance status values
     */
    getValidComplianceStatuses() {
        return [...VALID_COMPLIANCE_STATUSES];
    },

    /**
     * Issue #2079: a version-asserted status transition, so the precondition is
     * evaluated against the SAME row whose version the write asserts.
     *
     * THE BUG THIS EXISTS TO STOP. `controllers/SPVNested.js`'s `liquidateSPV`
     * was read-check-write: it resolved the SPV, checked the status was not
     * already terminal, and then — unconditionally, filtered only by row id —
     * marked every asset and recomputed the LP distribution. `resolveOwnedSPV`
     * is awaited, so in any concurrent pair BOTH reads complete before either
     * write begins; the check never saw the other caller. Measured on two
     * simultaneous calls against one `wired` SPV: both returned 200 and
     * `SPVAsset.updateMany` fired TWICE, i.e. the payout ran twice for one
     * liquidation event.
     *
     * Same shape and same remedy as `TransferRequest.transitionTo` (#1264),
     * which is the established house pattern for this class. `spvs` rows carry
     * `__v` (`ZeroDBModel.create` writes it), so `expectedVersion` has
     * something real to compare against — unlike #1705's create-vs-create
     * race, where there is no row yet to carry a version.
     *
     * WHAT THIS DOES NOT GUARANTEE — do not cite it as prevention.
     * `guardedTransition`'s own header states the limit (#1659/#1687): the
     * version check and the whole-row PUT are not atomic, and ZeroDB has no
     * compare-and-swap or conditional PUT (#1736). A writer whose complete
     * read-check-write cycle finishes inside another's in-flight window is
     * still lost, with both callers told they succeeded — #1659 measured that
     * at roughly 10% under real latency, and #1687 had to correct eleven
     * issues that had repeated a stronger promise than the code delivers.
     *
     * So a surfaced conflict here is trustworthy; the ABSENCE of one is NOT
     * proof there was no contention. What it converts is a STRUCTURAL 100%
     * double-liquidation into a mostly-detected conflict, which is the
     * available win on this storage layer. The residual belongs to
     * #1659/#1736, not to the caller.
     *
     * Note the capitalised field name: SPV rows store the status as `Status`,
     * not the `status` the helper defaults to.
     *
     * @param {string} spvId - SPVID (the business id the API hands out)
     * @param {string} nextStatus - status to move to; must be a VALID_STATUSES member
     * @param {Function} precondition - (freshRow) => refusal message, or null to allow
     * @param {Object} [fields] - additional fields written in the SAME write
     * @returns {Object} the SPV after the transition
     */
    async transitionTo(spvId, nextStatus, precondition, fields = {}) {
        // Refused here rather than written, because the whole point of the
        // #2033 fix this builds on is that a status outside the enum freezes
        // the row: TRANSITION_RULES has no entry for it, so every later
        // transition is rejected and status queries stop matching it.
        if (!validators.isValidStatus(nextStatus)) {
            throw new Error(`Invalid status. Valid values: ${VALID_STATUSES.join(', ')}`);
        }

        return guardedTransition({
            model: baseModel,
            filter: { SPVID: spvId },
            statusField: 'Status',
            notFoundMessage: 'SPV not found',
            precondition,
            nextStatus,
            fields
        });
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

module.exports = SPV;
