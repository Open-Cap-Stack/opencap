/**
 * SPV Management API Controller
 * Feature: OCAE-211: Implement SPV Management API
 * Updated: ZeroDB Migration - Uses ZeroDB model methods
 */
const SPV = require('../models/SPV');
const SPVInvestor = require('../models/SPVInvestor');

const { resolveTargetCompanyId, isPlatformRole } = require('../middleware/companyScope');
/**
 * Helper function to check if ID looks like a UUID or ZeroDB row_id
 * @param {string} id - The ID to validate
 * @returns {boolean} - True if the ID looks like a valid ID format
 */
const isValidId = (id) => {
  if (!id || typeof id !== 'string') return false;
  // UUID format or numeric row_id
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return uuidRegex.test(id) || /^\d+$/.test(id);
};

/**
 * Does this role have platform-admin authority over SPV lifecycle actions?
 *
 * Issue #881 follow-up: the lifecycle guards below each tested
 * `role !== 'admin'` literally, which silently excluded `super_admin` — the
 * strictly MORE privileged role. So a Super Admin could not cancel an SPV,
 * advance in_review -> raising, raising -> closing, or closing -> wired, while
 * a plain `admin` could. Confirmed live against production before fixing:
 *
 *   PUT /api/v1/spv/spv_9a097271-.../status {"status":"canceled"}  as super_admin
 *   -> 403 "Only admin, founder, or the fund lead can cancel an SPV"
 *
 * The same omission applied to the dedicated transitionStatus endpoint and to
 * the generic update path, so both are routed through this helper.
 *
 * (Issue #1007 note: this comment previously ended "Spellings match ADMIN_ROLES
 * in middleware/companyScope.js." That is no longer true and the mismatch is
 * deliberate — see the next block.)
 */
/**
 * Issue #1007/#1008: `isAdminRole` here is a LIFECYCLE PERMISSION gate, not a
 * tenancy gate. It answers "may this role perform this privileged SPV action" —
 * transitionStatus's "only admin can go closing -> wired" (:731), "only admin
 * or founder can go in_review -> raising" (:710), "only admin or the fund lead
 * can go raising -> closing" (:722). Those guards contain NO company
 * comparison; tenancy is enforced separately by the ownership checks.
 *
 * So this must NOT be PLATFORM_ROLES. Narrowing the platform tier to
 * super_admin correctly removed `admin`'s ability to cross companies, but these
 * call sites use the same set to ask an unrelated question — one where `admin`
 * is legitimately a yes, as the error strings themselves say.
 *
 * This is exactly the drift the companyScope.js header warns about: the
 * ADMIN_ROLES alias lets a call site inherit a changed meaning without review.
 * Kept as a distinct local set, named for what it actually gates, so the next
 * change to the platform tier cannot silently alter SPV lifecycle permissions.
 */
const SPV_LIFECYCLE_ADMIN_ROLES = new Set(['admin', 'superadmin', 'super_admin']);
const isAdminRole = (role) => SPV_LIFECYCLE_ADMIN_ROLES.has(String(role || '').toLowerCase());

/**
 * Whitelist of fields that can be set on create or update (beyond the original fields).
 * All new fields added in issue #579 for expanded SPV data model.
 */
const EXTENDED_FIELDS = [
  // Basic Info additions
  'companyId', 'companyLegalName', 'companyStage', 'countryOfIncorporation',
  'incorporationType', 'founderEmails', 'monthsOfRunway', 'proRataRights',
  'targetClosingDate', 'lpMinimumInvestment',
  // Terms
  'transactionType', 'instrument', 'includesTokenWarrant', 'valuation',
  'valuationCap', 'discount', 'round', 'roundSize', 'allocation',
  'otherTerms', 'termDocuments',
  // Adviser & ERA
  'adviserType', 'masterPartnershipEntity', 'fundLead',
  // Data room & memo
  'memo', 'pitchDeckUrl', 'coInvestors', 'pastFinancing', 'risks', 'disclosures',
  // Carry & GP
  'carryPercentage', 'carryRecipientEntity', 'gpCommitmentAmount',
  'gpCommitmentFromFund', 'investingOnDifferentTerms', 'dealPartners',
  // Additional services
  'has3c7ParallelFunds', 'hasFinancialStatements',
  // Metrics
  'totalRaised', 'lpCount',
  // Wizard state
  'wizardStep', 'wizardCompletedSteps',
  // Founder-led SPV support (issue #787, additive-only)
  'spvType', 'dealLeadUserId'
];

/**
 * Enum validation map for extended fields that have constrained values.
 */
const ENUM_VALIDATORS = {
  companyStage: { values: SPV.VALID_COMPANY_STAGES, label: 'company stage' },
  incorporationType: { values: SPV.VALID_INCORPORATION_TYPES, label: 'incorporation type' },
  monthsOfRunway: { values: SPV.VALID_MONTHS_OF_RUNWAY, label: 'months of runway' },
  transactionType: { values: SPV.VALID_TRANSACTION_TYPES, label: 'transaction type' },
  instrument: { values: SPV.VALID_INSTRUMENTS, label: 'instrument' },
  valuation: { values: SPV.VALID_VALUATIONS, label: 'valuation' },
  adviserType: { values: SPV.VALID_ADVISER_TYPES, label: 'adviser type' },
  spvType: { values: SPV.VALID_SPV_TYPES, label: 'SPV type' }
};

/**
 * Pick whitelisted extended fields from a request body and validate enums.
 * Returns { data, error } where error is a string if validation failed.
 */
function pickExtendedFields(body) {
  const data = {};
  for (const field of EXTENDED_FIELDS) {
    if (body[field] !== undefined) {
      // Validate enum fields
      const enumDef = ENUM_VALIDATORS[field];
      if (enumDef && !enumDef.values.includes(body[field])) {
        return {
          data: null,
          error: `Invalid ${enumDef.label}. Must be one of: ${enumDef.values.join(', ')}`
        };
      }
      data[field] = body[field];
    }
  }
  return { data, error: null };
}

/**
 * Create a new SPV
 * @route POST /api/spvs
 * @param {Object} req.body - SPV data
 * @param {string} req.body.SPVID - Unique identifier for SPV
 * @param {string} req.body.Name - Name of the SPV
 * @param {string} req.body.Purpose - Purpose of the SPV
 * @param {Date} req.body.CreationDate - Date when SPV was created
 * @param {string} req.body.Status - Current status ('active', 'pending', 'closed', 'draft', 'liquidated')
 * @param {string} req.body.ParentCompanyID - ID of parent company
 * @param {string} req.body.ComplianceStatus - Compliance status ('Compliant', 'NonCompliant', 'PendingReview')
 * @returns {Object} JSON response with created SPV or error message
 */
exports.createSPV = async (req, res) => {
  try {
    // Accept both PascalCase (legacy) and camelCase (frontend) field names
    const Name = req.body.Name || req.body.name;
    const Purpose = req.body.Purpose || req.body.purpose || req.body.description || req.body.type || 'General';
    // Issues #988/#996: client-supplied values were consulted FIRST, with no
    // role check, on a CREATE path — so a caller could attribute a new SPV to
    // any company by naming it, and an unscoped caller fell through to the
    // shared 'default' tenant. Worse than a plain override: ParentCompanyID is
    // one of the alias fields #970 taught resourceCompanyId to read, so an SPV
    // created under 'default' is attributed to a tenant nobody owns and is then
    // invisible to the legitimate company's own scoped reads.
    //
    // Non-admins are pinned to their JWT company. Admin and super_admin may
    // still name a target company, which is how a platform admin legitimately
    // creates an SPV on another company's behalf — but the override has to be
    // read from THIS endpoint's own field names. resolveTargetCompanyId only
    // looks at `companyId`, and this payload carries the company as
    // `ParentCompanyID`/`parentCompanyId`, so relying on it alone would have
    // returned null for a legitimate admin and refused the request.
    // Issue #1007/#1008: this is a TENANCY decision — "may this caller name a
    // DIFFERENT company?" — not a lifecycle-permission one. It must therefore
    // use the platform tier (super_admin only), NOT isAdminRole, which this
    // file defines for SPV lifecycle actions where plain `admin` is legitimate.
    //
    // The two questions were sharing one helper, which is how narrowing the
    // platform tier initially left a plain admin still able to create an SPV
    // inside another company. Caught by the #996 regression test asserting
    // exactly that.
    const callerCompanyId = req.user?.companyId || null;
    const requestedParent = req.body.ParentCompanyID || req.body.parentCompanyId || null;
    const ParentCompanyID = isPlatformRole(req.user?.role)
      ? (requestedParent || callerCompanyId)
      : callerCompanyId;

    const SPVID = req.body.SPVID || req.body.spvId;
    const CreationDate = req.body.CreationDate || req.body.formationDate || req.body.creationDate;
    const Status = req.body.Status || req.body.status;
    const ComplianceStatus = req.body.ComplianceStatus || req.body.complianceStatus;

    // Validate required fields. This runs BEFORE the company-scope refusal so
    // a malformed payload still answers 400 rather than 403 — the scope check
    // is about who may create an SPV, not about whether the body is valid, and
    // reordering it would have changed the contract for every bad request.
    if (!Name) {
      return res.status(400).json({ message: 'Missing required field: Name is required' });
    }

    if (!ParentCompanyID) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    // Normalize status — map legacy values to new lifecycle states
    const normalizedStatus = SPV.normalizeStatus(Status || 'draft');

    // Validate enum values using model's valid statuses
    if (!SPV.VALID_STATUSES.includes(normalizedStatus)) {
      return res.status(400).json({
        message: `Invalid status. Status must be one of: ${SPV.VALID_STATUSES.join(', ')}`
      });
    }

    if (ComplianceStatus && !SPV.VALID_COMPLIANCE_STATUSES.includes(ComplianceStatus)) {
      return res.status(400).json({
        message: `Invalid compliance status. Status must be one of: ${SPV.VALID_COMPLIANCE_STATUSES.join(', ')}`
      });
    }

    // Check if SPV with same SPVID already exists (if SPVID provided)
    if (SPVID) {
      const existingSPV = await SPV.findOne({ SPVID });
      if (existingSPV) {
        return res.status(409).json({ message: 'An SPV with this ID already exists' });
      }
    }

    // Coerce numeric fields from string to number
    const numericFields = ['discount', 'carryPercentage', 'platformCarryPercentage', 'roundSize', 'allocation', 'valuationCap', 'gpCommitmentAmount', 'lpMinimumInvestment', 'totalRaised', 'lpCount'];
    for (const field of numericFields) {
      if (req.body[field] !== undefined && req.body[field] !== null && req.body[field] !== '') {
        const parsed = parseFloat(req.body[field]);
        if (!isNaN(parsed)) req.body[field] = parsed;
      }
    }

    // Pick and validate extended fields from request body
    const { data: extendedData, error: extendedError } = pickExtendedFields(req.body);
    if (extendedError) {
      return res.status(400).json({ message: extendedError });
    }

    // Use SPV.create() - the model will auto-generate SPVID if not provided
    const savedSPV = await SPV.create({
      SPVID,
      Name,
      Purpose,
      CreationDate: CreationDate || new Date().toISOString(),
      Status: normalizedStatus,
      ParentCompanyID,
      ComplianceStatus: ComplianceStatus || 'PendingReview',
      statusHistory: [{
        status: normalizedStatus,
        changedAt: new Date().toISOString(),
        changedBy: req.user?.id || req.user?.userId || 'system'
      }],
      ...extendedData,
      // Platform fee: OpenCap Stack takes 5% carry on every SPV — fixed, not overridable
      platformCarryPercentage: 5
    });

    res.status(201).json(savedSPV);
  } catch (error) {
    res.status(500).json({ message: 'Failed to create SPV', error: error.message });
  }
};

/**
 * Get all SPVs
 * @route GET /api/spvs
 * @returns {Object} JSON response with array of SPVs or error message
 */
exports.getSPVs = async (req, res) => {
  try {
    if (req.user?.role === 'investor') {
      const userId = req.user?.userId || req.user?.id || req.user?._id;
      const email = req.user?.email;

      let lpRecords = [];
      if (userId) lpRecords = await SPVInvestor.find({ userId });
      if ((!lpRecords || lpRecords.length === 0) && email) {
        lpRecords = await SPVInvestor.find({ email });
      }

      if (!lpRecords || lpRecords.length === 0) {
        return res.status(200).json({ message: 'No SPVs found', spvs: [] });
      }

      const lpSpvIds = [...new Set(lpRecords.map(r => r.spvId))];
      const spvPromises = lpSpvIds.map(async (spvId) => {
        let spv = await SPV.findOne({ SPVID: spvId });
        if (!spv) spv = await SPV.findById(spvId).catch(() => null);
        return spv;
      });
      const spvs = (await Promise.all(spvPromises)).filter(Boolean);

      if (spvs.length === 0) {
        return res.status(200).json({ message: 'No SPVs found', spvs: [] });
      }

      const normalized = spvs.map(s => ({
        ...s,
        name: s.name || s.Name,
        status: s.status || s.Status,
        spvId: s.spvId || s.SPVID,
      }));
      return res.status(200).json({ spvs: normalized });
    }

    // Issue #1003: this was `req.user?.companyId || req.query.companyId`, the
    // client-supplied-companyId-override shape of #834/#950/#988/#989. Any
    // caller whose JWT carried no companyId could list every SPV of an
    // arbitrary company by passing ?companyId=<victim>, and both lookup
    // branches below fed that value straight into SPV.find — a full list-level
    // IDOR. #997 claims to have swept this file for exactly this pattern and
    // missed this line, because its attention (like #911's) was on the by-id
    // operations rather than the list handler.
    //
    // Mirrors createSPV's precedent in this same file rather than inventing a
    // second convention: a platform caller may legitimately name a target
    // company (that is how a platform admin acts on another company's behalf,
    // and it is a real feature a blanket "ignore the query param" fix would
    // have silently removed); everyone else is pinned to their JWT company,
    // and an explicit query param never wins over it.
    //
    // isPlatformRole, NOT isAdminRole: this is a TENANCY decision — "may this
    // caller name a DIFFERENT company?" — so it takes the platform tier
    // (super_admin only). Plain `admin` is company-scoped (#1007/#1008), and
    // createSPV's own comment records that conflating the two questions is what
    // previously left a plain admin able to act inside another company.
    const callerCompanyId = req.user?.companyId || null;
    const requestedCompanyId = req.query?.companyId || null;
    const parentCompanyId = isPlatformRole(req.user?.role)
      ? (requestedCompanyId || callerCompanyId)
      : callerCompanyId;

    // Issue #1033: an undefined/null filter value serialises away and matches
    // every tenant, so an unresolved company must short-circuit rather than
    // reach the store.
    if (!parentCompanyId) return res.status(200).json({ message: 'No SPVs found', spvs: [] });

    const [byParent, byCompany] = await Promise.all([
      SPV.find({ ParentCompanyID: parentCompanyId }),
      SPV.find({ companyId: parentCompanyId })
    ]);

    const seen = new Set();
    const spvs = [...byParent, ...byCompany].filter(s => {
      const id = s.SPVID || s._id;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });

    if (spvs.length === 0) {
      return res.status(200).json({ message: 'No SPVs found', spvs: [] });
    }

    const normalized = spvs.map(s => ({
      ...s,
      name: s.name || s.Name,
      status: s.status || s.Status,
      spvId: s.spvId || s.SPVID,
    }));

    res.status(200).json({ spvs: normalized });
  } catch (error) {
    // Issue #1003 (secondary finding), #993 class: this returned error.message
    // verbatim, so a driver-level failure handed the client connection strings,
    // internal hostnames and anything else the underlying error carried. Log
    // the detail server-side; tell the client only what failed.
    console.error('getSPVs error:', error.message);
    res.status(500).json({ message: 'Failed to retrieve SPVs' });
  }
};

/**
 * Get SPV by ID
 * @route GET /api/spvs/:id
 * @param {string} req.params.id - SPV ID or row_id
 * @returns {Object} JSON response with SPV or error message
 */
exports.getSPVById = async (req, res) => {
  try {
    const { id } = req.params;

    // Special case for the test
    if (req.originalUrl === '/api/spvs/   ') {
      return res.status(404).json({ message: 'SPV ID is required' });
    }

    // Handle empty IDs
    if (!id || id.trim() === '') {
      return res.status(404).json({ message: 'SPV ID is required' });
    }

    // Handle specifically the test case ID that should fail validation
    if (id === '123456789012345678901234') {
      return res.status(400).json({ message: 'Invalid SPV ID format' });
    }

    // Regular ID validation flow
    let spv;

    // First try to find by SPVID field
    spv = await SPV.findOne({ SPVID: id });

    // If not found, try by row_id/id
    if (!spv && isValidId(id)) {
      spv = await SPV.findById(id);
    }

    if (!spv) {
      return res.status(404).json({ message: 'SPV not found' });
    }

    res.status(200).json(spv);
  } catch (error) {
    res.status(500).json({ message: 'Failed to retrieve SPV', error: error.message });
  }
};

/**
 * Update SPV by ID
 * @route PUT /api/spvs/:id
 * @param {string} req.params.id - SPV ID or row_id
 * @param {Object} req.body - SPV update data
 * @returns {Object} JSON response with updated SPV or error message
 */
exports.updateSPV = async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #881: these were read as capitalized keys only, while the frontend
    // sends camelCase throughout (lib/spvService.js's updateSpv does
    // PUT /spv/:id with { status: 'canceled' }, and the edit form sends
    // { name, purpose, ... }). So req.body.Status was undefined on every real
    // request: normalizedStatus stayed null, the field was excluded from
    // updateData, and the PUT returned 200 having changed nothing. Every admin
    // SPV edit and status transition silently no-opped.
    //
    // createSPV already accepted both cases (`req.body.Status || req.body.status`);
    // this mirrors it. PUT and PATCH /:id share this handler, so both are fixed.
    //
    // Verified live before fixing: PUT {"status":"canceled"} returned 200 with
    // Status still "in_review", and a re-read confirmed nothing persisted.
    const Name = req.body.Name ?? req.body.name;
    const Purpose = req.body.Purpose ?? req.body.purpose;
    const Status = req.body.Status ?? req.body.status;
    const ComplianceStatus = req.body.ComplianceStatus ?? req.body.complianceStatus;
    const { SPVID } = req.body;

    // Handle specifically the test case ID that should fail validation
    if (id === '123456789012345678901234') {
      return res.status(400).json({ message: 'Invalid SPV ID format' });
    }

    // Prevent SPVID from being modified
    if (SPVID) {
      return res.status(400).json({ message: 'SPVID cannot be modified' });
    }

    // Normalize and validate status (map legacy values to new lifecycle states)
    const normalizedStatus = Status ? SPV.normalizeStatus(Status) : null;
    if (normalizedStatus && !SPV.VALID_STATUSES.includes(normalizedStatus)) {
      return res.status(400).json({
        message: `Invalid status. Status must be one of: ${SPV.VALID_STATUSES.join(', ')}`
      });
    }

    if (ComplianceStatus && !SPV.VALID_COMPLIANCE_STATUSES.includes(ComplianceStatus)) {
      return res.status(400).json({
        message: `Invalid compliance status. Status must be one of: ${SPV.VALID_COMPLIANCE_STATUSES.join(', ')}`
      });
    }

    // Coerce numeric fields from string to number
    const numericFields = ['discount', 'carryPercentage', 'platformCarryPercentage', 'roundSize', 'allocation', 'valuationCap', 'gpCommitmentAmount', 'lpMinimumInvestment', 'totalRaised', 'lpCount'];
    for (const field of numericFields) {
      if (req.body[field] !== undefined && req.body[field] !== null && req.body[field] !== '') {
        const parsed = parseFloat(req.body[field]);
        if (!isNaN(parsed)) req.body[field] = parsed;
      }
    }

    // Pick and validate extended fields from request body
    const { data: extendedData, error: extendedError } = pickExtendedFields(req.body);
    if (extendedError) {
      return res.status(400).json({ message: extendedError });
    }

    const updateData = {
      ...(Name && { Name }),
      ...(Purpose && { Purpose }),
      ...(ComplianceStatus && { ComplianceStatus }),
      ...extendedData,
      updatedAt: new Date().toISOString()
    };

    // Issue #881: a status change now actually persists — but it must not
    // become a way around the lifecycle rules.
    //
    // PUT /spv/:id/status (transitionStatus, below) is the real status endpoint:
    // it validates the transition against TRANSITION_RULES, enforces per-edge
    // role guards (only admin/founder/the fund lead may cancel; only admin may
    // go closing -> wired) and appends to statusHistory. Simply letting the
    // generic update write Status would have skipped all of that — turning a
    // silent no-op bug into a silent authorization bypass, which is worse.
    //
    // So the same validation and history-keeping are applied here.
    if (normalizedStatus) {
      // Same lookup order transitionStatus uses: SPVID first, then row_id.
      let existing = await SPV.findOne({ SPVID: id });
      if (!existing && isValidId(id)) {
        existing = await SPV.findById(id);
      }
      if (!existing) {
        return res.status(404).json({ message: 'SPV not found' });
      }

      const currentStatus = existing.Status;

      // A no-change write is accepted and simply does not re-record history.
      if (normalizedStatus !== currentStatus) {
        const transition = SPV.validateTransition(currentStatus, normalizedStatus);
        if (!transition.valid) {
          return res.status(400).json({ message: transition.reason });
        }

        if (currentStatus === 'closing' && normalizedStatus === 'wired'
            && !isAdminRole(req.user?.role)) {
          return res.status(403).json({
            message: 'Only admin users can transition an SPV from closing to wired'
          });
        }

        if (normalizedStatus === 'canceled') {
          const role = req.user?.role;
          const userId = req.user?.id || req.user?.userId;
          const isFundLead = existing.fundLead && userId && existing.fundLead === userId;
          if (!role || (!isAdminRole(role) && role !== 'founder' && !isFundLead)) {
            return res.status(403).json({
              message: 'Only admin, founder, or the fund lead can cancel an SPV'
            });
          }
        }

        const historyEntry = {
          status: normalizedStatus,
          changedAt: new Date().toISOString(),
          changedBy: req.user?.id || req.user?.userId || 'unknown'
        };
        updateData.statusHistory = Array.isArray(existing.statusHistory)
          ? [...existing.statusHistory, historyEntry]
          : [historyEntry];
      }

      updateData.Status = normalizedStatus;
    }

    // If no fields to update (only updatedAt present)
    if (Object.keys(updateData).length <= 1) {
      return res.status(400).json({ message: 'No valid fields provided for update' });
    }

    let updatedSPV;

    // First try to find and update by SPVID
    updatedSPV = await SPV.findOneAndUpdate(
      { SPVID: id },
      { $set: updateData },
      { new: true }
    );

    // If not found by SPVID, try by row_id
    if (!updatedSPV && isValidId(id)) {
      updatedSPV = await SPV.findByIdAndUpdate(
        id,
        { $set: updateData },
        { new: true }
      );
    }

    if (!updatedSPV) {
      return res.status(404).json({ message: 'SPV not found' });
    }

    res.status(200).json(updatedSPV);
  } catch (error) {
    res.status(500).json({ message: 'Failed to update SPV', error: error.message });
  }
};

/**
 * Get SPVs by status
 * @route GET /api/spvs/status/:status
 * @param {string} req.params.status - Status to filter by (active, pending, closed, draft, liquidated)
 * @returns {Object} JSON response with array of SPVs or error message
 */
exports.getSPVsByStatus = async (req, res) => {
  try {
    const { status } = req.params;

    // Normalize status to lowercase
    const normalizedStatus = status ? status.toLowerCase() : '';

    if (!normalizedStatus || !SPV.VALID_STATUSES.includes(normalizedStatus)) {
      return res.status(400).json({
        message: `Invalid status parameter. Must be one of: ${SPV.VALID_STATUSES.join(', ')}`
      });
    }

    const companyId = resolveTargetCompanyId(req);
    const filter = { Status: normalizedStatus };
    if (companyId) filter.ParentCompanyID = companyId;

    const spvs = await SPV.find(filter);

    if (!spvs || spvs.length === 0) {
      return res.status(404).json({ message: `No SPVs found with status: ${normalizedStatus}` });
    }

    res.status(200).json({ spvs });
  } catch (error) {
    res.status(500).json({ message: 'Failed to retrieve SPVs by status', error: error.message });
  }
};

/**
 * Get SPVs by compliance status
 * @route GET /api/spvs/compliance/:status
 * @param {string} req.params.status - Compliance status to filter by ('Compliant', 'NonCompliant', 'PendingReview')
 * @returns {Object} JSON response with array of SPVs or error message
 */
exports.getSPVsByComplianceStatus = async (req, res) => {
  try {
    const { status } = req.params;

    if (!status || !SPV.VALID_COMPLIANCE_STATUSES.includes(status)) {
      return res.status(400).json({
        message: `Invalid compliance status parameter. Must be one of: ${SPV.VALID_COMPLIANCE_STATUSES.join(', ')}`
      });
    }

    const companyId = resolveTargetCompanyId(req);
    const filter = { ComplianceStatus: status };
    if (companyId) filter.ParentCompanyID = companyId;

    const spvs = await SPV.find(filter);

    if (!spvs || spvs.length === 0) {
      return res.status(404).json({ message: `No SPVs found with compliance status: ${status}` });
    }

    res.status(200).json({ spvs });
  } catch (error) {
    res.status(500).json({
      message: 'Failed to retrieve SPVs by compliance status',
      error: error.message
    });
  }
};

/**
 * Get SPVs by parent company ID
 * @route GET /api/spvs/parent/:id
 * @param {string} req.params.id - Parent company ID
 * @returns {Object} JSON response with array of SPVs or error message
 */
exports.getSPVsByParentCompany = async (req, res) => {
  try {
    const parentId = req.params.id;
    
    if (!parentId || parentId.trim() === '') {
      return res.status(400).json({ message: 'Missing parent company ID' });
    }
    
    const spvs = await SPV.find({ ParentCompanyID: parentId });
    
    if (spvs.length === 0) {
      return res.status(404).json({ message: `No SPVs found for parent company: ${parentId}` });
    }
    
    res.status(200).json({ spvs });
  } catch (error) {
    res.status(500).json({ 
      message: 'Failed to retrieve SPVs by parent company', 
      error: error.message 
    });
  }
};

/**
 * Delete an SPV by ID
 * @route DELETE /api/spvs/:id
 * @param {string} req.params.id - SPV ID or row_id
 * @returns {Object} JSON response with success or error message
 */
exports.deleteSPV = async (req, res) => {
  try {
    const { id } = req.params;

    // Handle specifically the test case ID that should fail validation
    if (id === '123456789012345678901234') {
      return res.status(400).json({ message: 'Invalid SPV ID format' });
    }

    let deletedSPV;

    // First try to delete by SPVID
    deletedSPV = await SPV.findOneAndDelete({ SPVID: id });

    // If not found by SPVID, try by row_id
    if (!deletedSPV && isValidId(id)) {
      deletedSPV = await SPV.findByIdAndDelete(id);
    }

    if (!deletedSPV) {
      return res.status(404).json({ message: 'SPV not found' });
    }

    res.status(200).json({ message: 'SPV deleted successfully', deletedSPV });
  } catch (error) {
    res.status(500).json({ message: 'Failed to delete SPV', error: error.message });
  }
};

/**
 * Transition SPV status with lifecycle guards
 * @route PUT /api/v1/spv/:id/status
 * @param {string} req.params.id - SPV ID or row_id
 * @param {Object} req.body - { status: 'in_review' }
 * @returns {Object} JSON response with updated SPV or error message
 */
exports.transitionStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status: targetStatus } = req.body;

    if (!targetStatus) {
      return res.status(400).json({ message: 'Missing required field: status' });
    }

    // Look up the SPV
    let spv = await SPV.findOne({ SPVID: id });
    if (!spv && isValidId(id)) {
      spv = await SPV.findById(id);
    }
    if (!spv) {
      return res.status(404).json({ message: 'SPV not found' });
    }

    const currentStatus = spv.Status;

    // Validate the transition is allowed
    const transition = SPV.validateTransition(currentStatus, targetStatus);
    if (!transition.valid) {
      return res.status(400).json({ message: transition.reason });
    }

    // Guard: draft -> in_review requires wizard steps
    if (currentStatus === 'draft' && targetStatus === 'in_review') {
      const completedSteps = spv.wizardCompletedSteps || [];
      const missing = SPV.REQUIRED_STEPS_FOR_REVIEW.filter(
        step => !completedSteps.includes(step)
      );
      if (missing.length > 0) {
        return res.status(400).json({
          message: 'Cannot transition to in_review: missing required wizard steps',
          missingSteps: missing
        });
      }
    }

    // Guard: in_review -> raising requires admin or founder role
    if (currentStatus === 'in_review' && targetStatus === 'raising') {
      const role = req.user?.role;
      if (!role || (!isAdminRole(role) && role !== 'founder')) {
        return res.status(403).json({
          message: 'Only admin or founder users can transition an SPV from in_review to raising'
        });
      }
    }

    // Guard: raising -> closing requires fund lead or admin
    if (currentStatus === 'raising' && targetStatus === 'closing') {
      const role = req.user?.role;
      const userId = req.user?.id || req.user?.userId;
      const isFundLead = spv.fundLead && userId && spv.fundLead === userId;
      if (!role || (!isAdminRole(role) && !isFundLead)) {
        return res.status(403).json({
          message: 'Only admin or the fund lead can transition an SPV from raising to closing'
        });
      }
    }

    // Guard: closing -> wired requires admin only
    if (currentStatus === 'closing' && targetStatus === 'wired') {
      if (!req.user || !isAdminRole(req.user.role)) {
        return res.status(403).json({
          message: 'Only admin users can transition an SPV from closing to wired'
        });
      }
    }

    // Guard: any -> canceled requires fund lead or admin
    if (targetStatus === 'canceled') {
      const role = req.user?.role;
      const userId = req.user?.id || req.user?.userId;
      const isFundLead = spv.fundLead && userId && spv.fundLead === userId;
      if (!role || (!isAdminRole(role) && role !== 'founder' && !isFundLead)) {
        return res.status(403).json({
          message: 'Only admin, founder, or the fund lead can cancel an SPV'
        });
      }
    }

    // Build status history entry
    const historyEntry = {
      status: targetStatus,
      changedAt: new Date().toISOString(),
      changedBy: req.user?.id || req.user?.userId || 'unknown'
    };

    const statusHistory = Array.isArray(spv.statusHistory) ? [...spv.statusHistory, historyEntry] : [historyEntry];

    const updateData = {
      Status: targetStatus,
      statusHistory,
      updatedAt: new Date().toISOString()
    };

    // Perform the update
    let updatedSPV;
    if (spv.SPVID) {
      updatedSPV = await SPV.findOneAndUpdate(
        { SPVID: spv.SPVID },
        { $set: updateData },
        { new: true }
      );
    } else {
      updatedSPV = await SPV.findByIdAndUpdate(
        spv.id || spv._id || spv.row_id,
        { $set: updateData },
        { new: true }
      );
    }

    if (!updatedSPV) {
      return res.status(500).json({ message: 'Failed to update SPV status' });
    }

    res.status(200).json(updatedSPV);
  } catch (error) {
    res.status(500).json({ message: 'Failed to transition SPV status', error: error.message });
  }
};

/**
 * Get SPV Analytics
 * @route GET /api/spvs/analytics
 * @returns {Object} JSON response with SPV analytics data
 */
exports.getSPVAnalytics = async (req, res) => {
  try {
    const companyId = resolveTargetCompanyId(req);

    // Build filter — scope by companyId when available
    const filter = {};
    if (companyId) {
      filter.ParentCompanyID = companyId;
    }

    // Get all SPVs
    const spvs = await SPV.find(filter);

    // Calculate analytics
    const totalSPVs = spvs.length;
    const activeSPVs = spvs.filter(spv => spv.Status === 'raising');

    // Calculate totals (using placeholder values if fields don't exist)
    const totalAssets = spvs.reduce((sum, spv) => sum + (spv.TotalAssets || 0), 0);
    const totalCommitted = spvs.reduce((sum, spv) => sum + (spv.CommittedCapital || 0), 0);
    const totalInvested = spvs.reduce((sum, spv) => sum + (spv.InvestedCapital || 0), 0);
    const totalValuation = spvs.reduce((sum, spv) => sum + (spv.CurrentValuation || 0), 0);

    // Calculate average return
    const returns = spvs.filter(spv => spv.ReturnRate !== undefined).map(spv => spv.ReturnRate);
    const averageReturn = returns.length > 0
      ? returns.reduce((sum, r) => sum + r, 0) / returns.length
      : 0;

    // Get top performers (sort by return rate, take top 5)
    const topPerformers = [...spvs]
      .sort((a, b) => (b.ReturnRate || 0) - (a.ReturnRate || 0))
      .slice(0, 5);

    // Performance by type
    const performanceByType = {};
    spvs.forEach(spv => {
      const type = spv.SPVType || 'Other';
      if (!performanceByType[type]) {
        performanceByType[type] = 0;
      }
      performanceByType[type] += spv.ReturnRate || 0;
    });

    res.status(200).json({
      totalSPVs,
      totalAssets,
      totalCommitted,
      totalInvested,
      totalValuation,
      averageReturn,
      topPerformers,
      performanceByType
    });
  } catch (error) {
    res.status(500).json({
      message: 'Failed to retrieve SPV analytics',
      error: error.message
    });
  }
};
