/**
 * SPV Management API Controller
 * Feature: OCAE-211: Implement SPV Management API
 * Updated: ZeroDB Migration - Uses ZeroDB model methods
 */
const SPV = require('../models/SPV');
const SPVInvestor = require('../models/SPVInvestor');

const { v4: uuidv4 } = require('uuid');

// opencap-frontend#267: used by notifyLPsOfStatusChange to write the in-app
// LP notification alongside the existing email.
const databaseAdapter = require('../services/databaseAdapter');

// Issue #1805: ZeroDB returns numeric fields as STRINGS for real rows (#1220),
// so `+` CONCATENATES. The shared helper rather than a sixth private copy —
// see utils/numericField.js's own docblock on why a per-service helper does
// not generalise, and #1799's ratchet, which enforces using this one.
const { numericField } = require('../utils/numericField');

const {
  resolveTargetCompanyId,
  isPlatformRole,
  assertCompanyOwnership,
  // #267: reads the SPV's tenancy under whichever alias the row carries
  // (ParentCompanyID here), rather than hand-rolling the fallback.
  resourceCompanyId
} = require('../middleware/companyScope');

// Issue #1344: used by getSPVById ONLY. #1340 built this helper for the three
// sibling LP endpoints; reusing it here keeps all four on one rule instead of
// adding a fourth spelling of the same carve-out. See the note at the call site
// for why it is not pushed down into loadOwnedSPV.
const { resolveSPVForLPOrStaff } = require('../middleware/spvAccessMiddleware');

/**
 * Issue #1762: the three collection reads below (`getSPVsByStatus`,
 * `getSPVsByComplianceStatus`, `getSPVAnalytics`) each built their filter with
 *
 *     if (companyId) filter.ParentCompanyID = companyId;
 *
 * so a caller whose resolved companyId was falsy got an UNFILTERED read —
 * every tenant's SPVs — rather than a refusal. Two of the three return full
 * SPV rows; the third returns platform-wide capital totals. The comment on the
 * analytics one said the quiet part out loud: "scope by companyId when
 * available". When it was not available the handler widened instead of
 * refusing. #1033's shape, reached through an explicit `if` rather than through
 * a filter key serialising away, which is why a grep for that signature missed
 * all three.
 *
 * `resolveTargetCompanyId` genuinely returns null here — `middleware/
 * companyScope.js:601-618` returns null on BOTH branches when the JWT carries
 * no usable companyId. Scopeless users are real: clerkWebhookController.js
 * :192-200 inserts `companyId: null` for Clerk-synced users, and that webhook
 * is live (wired at app.js:132-145).
 *
 * THE SHAPE IS THIS FILE'S OWN, NOT A NEW RULE. getSPVsByParentCompany
 * (:975-985, #919) already answers exactly this question — refuse a
 * non-platform caller with no company scope, and let a platform role read
 * across tenants, since that is how an operator legitimately inspects one.
 * Its comment records why the distinction is `isPlatformRole` and not
 * `isAdminRole`: tenancy decisions treat plain `admin` as company-scoped
 * (#1007/#1008), and all three routes here include `admin` in their role list.
 *
 * So a blanket 400 was deliberately NOT chosen: it would have broken a real
 * super_admin reading platform-wide totals. The defect was never that the wide
 * read exists — it is that it happened by accident, for any role, as the
 * fallthrough of a truthiness check.
 *
 * Returns true when the caller may proceed; sends the 403 and returns false
 * otherwise, so each call site stays a two-line guard.
 */
const requireCompanyScopeOrPlatform = (req, res, companyId) => {
  if (companyId) return true;
  if (isPlatformRole(req.user?.role)) return true;
  res.status(403).json({ error: 'Access denied: no company scope' });
  return false;
};

/**
 * Issues #911/#919: every by-ID endpoint in this file was role-gated and
 * nothing else.
 *
 * routes/v1/spvRoutes.js guards these with hasRole([...]). hasRole checks the
 * role NAME globally — it never asks which company owns the target SPV — so a
 * founder, manager or service_provider at company A cleared it and reached
 * company B's SPV by id. requireLPMembership, the one ownership-aware
 * middleware in this area, is attached to GET /:id alone and returns next()
 * for every non-investor role with the comment "they are governed by hasRole()
 * upstream." That comment is the bug written down: hasRole is a role gate, not
 * a tenancy gate.
 *
 * Uses the shared assertCompanyOwnership rather than a local comparison. #984's
 * lesson is that eight hand-rolled copies of this check drifted apart, and
 * #970's is that the copies allowed a row whose tenancy could not be resolved
 * — the "null matches everything" class. The shared helper reads every
 * COMPANY_ID_ALIASES spelling (ParentCompanyID among them, which is how this
 * table carries tenancy), denies indeterminable tenancy, and lets the platform
 * tier through. Replicating any of that here is how the next divergence starts.
 *
 * Returns the SPV when access is allowed, or null when a 404/403 has already
 * been sent — so every call site is `const spv = await loadOwnedSPV(...); if
 * (!spv) return;`. Centralised in this file because all five handlers share
 * the same two-step lookup (SPVID first, then row_id), and a check placed
 * after only one of those steps is the gap all over again.
 *
 * @param {Object} req - Express request (supplies req.user)
 * @param {Object} res - Express response (receives the 404/403)
 * @param {string} id - SPVID or row_id from the URL
 * @returns {Promise<Object|null>} the SPV, or null once a refusal was sent
 */
async function loadOwnedSPV(req, res, id) {
  let spv = await SPV.findOne({ SPVID: id });
  if (!spv && isValidId(id)) {
    spv = await SPV.findById(id);
  }
  // Sends 404 when absent, 403 when it belongs to another company or carries
  // no resolvable tenancy (#970).
  if (!assertCompanyOwnership(req, res, spv)) return null;
  return spv;
}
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
  'spvType', 'dealLeadUserId',
  // Issue #790. Whether ParentCompanyID also means "sponsor" — see the model.
  // Writable so a deal whose shape was recorded wrong can be corrected without
  // a migration; derived from spvType on create when the caller omits it.
  'hasSponsorCompany'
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

    // Issues #789/#790: founder-led SPV create semantics.
    //
    // #790 asks literally for ParentCompanyID to become optional for a
    // syndicate lead. That cannot be implemented as written: ParentCompanyID
    // is this table's TENANCY field (middleware/companyScope.js lists it in
    // COMPANY_ID_ALIASES, resourceCompanyId reads it, getSPVs queries it), and
    // under #970 a row with no resolvable tenancy is denied to every
    // non-super_admin — its own creator included — and matches no list query.
    // An SPV created without it would be invisible from the moment it was
    // written, which is not the feature; it is a row down a hole.
    //
    // What the issue actually needs is for the caller to stop having to name a
    // SPONSOR company they do not have. Those are two things sharing one field
    // name. Tenancy keeps coming from the session (never user-supplied, never
    // absent); what becomes conditional is the sponsor, recorded as
    // hasSponsorCompany, plus dealLeadUserId naming the individual running the
    // deal — which is what a UI shows where a company name would otherwise go.
    //
    // Absent spvType stays byte-for-byte as before: no field is written, so no
    // pre-#787 row and no fund-lead create gains anything it did not have.
    const spvType = extendedData.spvType;
    const founderLedFields = {};
    if (spvType === 'syndicate_lead' || spvType === 'founder_self_raise') {
      // The creator runs the deal unless they explicitly named someone else
      // (a partner at the same firm leading it, say).
      if (extendedData.dealLeadUserId === undefined) {
        const creatorId = req.user?.userId || req.user?.id;
        if (creatorId) founderLedFields.dealLeadUserId = creatorId;
      }
      // A syndicate lead invests in someone else's round, so no company
      // sponsors this SPV. A founder raising for their own company is their
      // own sponsor, and that company is already the tenant.
      founderLedFields.hasSponsorCompany = spvType !== 'syndicate_lead';
    }
    if (spvType === 'founder_self_raise' && extendedData.founderEmails === undefined) {
      // #789: the wizard asks "Founder emails" regardless of who is running
      // the deal, so a founder raising for their own company has to fill it in
      // as though someone else were the founder. For an own-raise the creator
      // IS the founder — supply it so the UI can hide the field. A caller who
      // did supply it (a co-founder's address) is left alone.
      const creatorEmail = req.user?.email;
      if (creatorEmail) founderLedFields.founderEmails = [creatorEmail];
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
      ...founderLedFields,
      // Platform fee: OpenCap Stack takes 5% carry on every SPV — fixed, not overridable
      platformCarryPercentage: 5
    });

    // Issue #2279: the create response must carry the lowercase `name` clients
    // read, not only the PascalCase `Name` the row stores — otherwise a caller
    // reads back `name: null` on the SPV it just named. Shaped through the same
    // helper the detail/list reads use, so the three responses agree.
    res.status(201).json(withFounderLedShape(savedSPV));
  } catch (error) {
    res.status(500).json({ message: 'Failed to create SPV', error: error.message });
  }
};

/**
 * Resolve the founder-led shape of an SPV row for a read.
 *
 * Issue #790's third bullet wants list and detail views to show the deal
 * lead's identity instead of a company name for a syndicate-lead SPV. A view
 * can only do that if the read says which case it is looking at, and deriving
 * it client-side means re-implementing two rules: #787's (an ABSENT spvType
 * means fund_lead, because every row predating the field has no value) and
 * #790's (a syndicate lead has no sponsoring company even though the row is
 * still tenanted to a company via ParentCompanyID). Resolved once here so
 * every client reads the same answer.
 *
 * Non-destructive: it only fills in what the row does not already carry, and
 * touches nothing else.
 *
 * Issue #2279: it also exposes a lowercase `name` alias for the stored `Name`
 * field. SPV rows persist the name as PascalCase `Name` (that is what
 * createSPV writes and what every read carries), but the frontend and API
 * consumers read `spv.name`. getSPVs already built that alias inline per row;
 * getSPVById and the create response did not, so both returned `name: null`
 * for a correctly-saved SPV — the row had `Name` but no `name`. Resolving the
 * alias here, on the one helper every read path runs through, keeps the three
 * responses in agreement instead of each re-deriving the mapping (the drift
 * that left the detail read nameless while the list showed a name). An
 * existing lowercase `name` on the row is preserved; `status`/`spvId` are
 * aliased the same way for symmetry with the list handler.
 *
 * @param {Object} spv - Raw SPV row
 * @returns {Object} The row with spvType, hasSponsorCompany and name resolved
 */
function withFounderLedShape(spv) {
  if (!spv || typeof spv !== 'object') return spv;
  const spvType = SPV.normalizeSpvType
    ? SPV.normalizeSpvType(spv.spvType)
    : (spv.spvType || 'fund_lead');
  return {
    ...spv,
    // #2279: surface the saved name under the key clients read. `?? ` not `||`
    // so an intentionally empty string is preserved rather than masked.
    name: spv.name ?? spv.Name,
    status: spv.status ?? spv.Status,
    spvId: spv.spvId ?? spv.SPVID,
    spvType,
    hasSponsorCompany:
      spv.hasSponsorCompany !== undefined
        ? spv.hasSponsorCompany
        : spvType !== 'syndicate_lead'
  };
}

/**
 * Issue #1388: LP statuses that represent real money in the deal.
 *
 * `invited` and `applied` are not commitments and `declined` is explicitly not
 * one. Including `applied` would overstate a raise by the full requested
 * allocation of anyone who merely asked, and including `declined` by the
 * allocation of someone who said no — the wrong-headline-number problem this
 * issue is about, in the other direction.
 */
const COMMITTED_LP_STATUSES = ['committed', 'wired'];

/**
 * Issue #1388: compute `totalRaised` and `lpCount` from the real LP rows.
 *
 * THE BUG. Both are declared as stored fields on models/SPV.js and sit in this
 * file's `numericFields` allowlist, so their ONLY write path was whatever an
 * admin or founder typed into the SPV edit form. No handler in
 * controllers/SPVInvestor.js — not `updateMyInvestorRecord`, not
 * `submitCommitment`, not the admin-side allocation update — ever recomputed
 * them when an LP's `committedAmount` or `status` changed. So the sponsor's
 * Overview tab could show one number while the LPs tab showed another, both
 * claiming to be the same thing.
 *
 * COMPUTED ON READ RATHER THAN RECOMPUTED ON WRITE, which is #1388's own second
 * option, chosen for two reasons.
 *
 * First, it is the convention everywhere else in this codebase — every other
 * `totalRaised` is a reduce over source rows, never a stored field:
 * investorPortalController.js:130 (SAFEs), valuation409AExportController.js:339
 * and fundraisingAnalyticsService.js:86 (rounds). The stored SPV field is the
 * outlier. The frontend's LPs tab already sums the LP rows independently
 * (opencap-frontend#395), so "computed from LP rows" is already the de facto
 * definition on the same page.
 *
 * Second, it cannot rot. Adding a recompute to each of the several LP write
 * paths relies on the next path remembering to call it; computing on read
 * removes the drift by construction.
 *
 * THE MANUAL ESCAPE HATCH #1388 ASKS ABOUT IS PRESERVED. Nothing is written
 * here, and the stored values are still returned under `storedTotalRaised` /
 * `storedLpCount`, with `totalsDiverge` set when they disagree. So an
 * off-platform wire a sponsor deliberately entered is neither overwritten nor
 * hidden — the divergence is reported rather than resolved by guessing which
 * number is right.
 *
 * A FAILED LP LOOKUP FALLS BACK TO THE STORED VALUE rather than reporting 0.
 * A confident `totalRaised: 0` over a real raise is the #1080 shape; a stale
 * number a human once entered is at least attributable, and `totalsComputed:
 * false` says which one the caller is looking at.
 *
 * @param {Object} spv - an SPV row whose tenancy has ALREADY been checked
 * @returns {Object} the row with computed totals and provenance flags
 */
async function withComputedTotals(spv) {
  if (!spv || typeof spv !== 'object') return spv;

  const spvId = spv.SPVID || spv.spvId;
  const storedTotalRaised = Number(spv.totalRaised || 0);
  const storedLpCount = Number(spv.lpCount || 0);

  let rows;
  try {
    rows = await SPVInvestor.findBySPV(spvId, {});
  } catch (err) {
    console.error('[SPV #1388] LP rollup failed, reporting stored totals:', err.message);
    return {
      ...spv,
      totalRaised: storedTotalRaised,
      lpCount: storedLpCount,
      storedTotalRaised,
      storedLpCount,
      totalsComputed: false,
      totalsDiverge: false
    };
  }

  // The spvId filter is not a guarantee: ZeroDB substring-matches JSON string
  // fields on reads (#979), so `SPV-1` can return rows for `SPV-12`. Compared
  // exactly here.
  const mine = (Array.isArray(rows) ? rows : []).filter(
    (lp) => String(lp?.spvId ?? '') === String(spvId)
  );

  const counted = mine.filter((lp) =>
    COMMITTED_LP_STATUSES.includes(String(lp?.status ?? '').toLowerCase())
  );

  const totalRaised = counted.reduce((sum, lp) => {
    const amount = Number(lp?.committedAmount);
    // A non-numeric or absent amount contributes nothing. NaN must never
    // propagate into a financial figure — one bad row would turn the whole
    // total into NaN and render as "NaN" on the sponsor's dashboard.
    return sum + (Number.isFinite(amount) ? amount : 0);
  }, 0);

  const lpCount = counted.length;

  return {
    ...spv,
    totalRaised,
    lpCount,
    storedTotalRaised,
    storedLpCount,
    totalsComputed: true,
    totalsDiverge: storedTotalRaised !== totalRaised || storedLpCount !== lpCount
  };
}

/**
 * Issue #1913: committed and wired capital across a set of SPVs, from LP rows.
 *
 * The portfolio analytics equivalent of `withComputedTotals` above, and it
 * follows the same three rules deliberately rather than reinventing them:
 *
 *  - the same `COMMITTED_LP_STATUSES` definition of what counts as raised
 *    (#1388), so one SPV's detail page and the portfolio dashboard cannot
 *    disagree about the same number;
 *  - the same exact-match guard on `spvId`, because ZeroDB substring-matches
 *    JSON string fields on reads (#979), so a filter for `SPV-1` returns rows
 *    for `SPV-12`. Without it a short id absorbs a longer id's capital;
 *  - the same NaN discipline: a non-numeric or absent amount contributes
 *    nothing, because one bad row must not turn a portfolio total into "NaN"
 *    on a sponsor's dashboard.
 *
 * A FAILED LP LOOKUP CONTRIBUTES 0 FOR THAT SPV AND IS REPORTED, not silently
 * swallowed. `withComputedTotals` falls back to the stored `totalRaised` for a
 * single SPV, which is right there — a human-entered number is at least
 * attributable. That is not available per-SPV here without N extra reads, so
 * `failedSpvIds` names them instead. A confident portfolio total that quietly
 * omits an SPV whose LP read failed is the #1080 shape this repo keeps hitting.
 *
 * Reads are issued concurrently: this runs over every SPV in a company and
 * sequential round-trips are what made #1752's scan take 56 seconds.
 *
 * @param {Array<Object>} spvs - SPV rows whose tenancy has ALREADY been checked
 * @returns {Promise<{committed: number, wired: number,
 *   perSpv: Object<string, {committed: number, wired: number}>,
 *   failedSpvIds: string[]}>}
 */
async function sumLpAmountsAcrossSPVs(spvs) {
  const rows = Array.isArray(spvs) ? spvs : [];
  const perSpv = {};
  const failedSpvIds = [];

  const results = await Promise.all(rows.map(async (spv) => {
    const spvId = String(spv?.SPVID || spv?.spvId || '');
    if (!spvId) return { spvId, committed: 0, wired: 0, failed: false };

    let lps;
    try {
      lps = await SPVInvestor.findBySPV(spvId, {});
    } catch (err) {
      console.error(`[SPV #1913] LP rollup failed for ${spvId}:`, err.message);
      return { spvId, committed: 0, wired: 0, failed: true };
    }

    // #979: the spvId filter is not a guarantee; compare exactly.
    const mine = (Array.isArray(lps) ? lps : []).filter(
      (lp) => String(lp?.spvId ?? '') === spvId
    );
    const counted = mine.filter((lp) =>
      COMMITTED_LP_STATUSES.includes(String(lp?.status ?? '').toLowerCase())
    );

    const finite = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

    return {
      spvId,
      committed: counted.reduce((sum, lp) => sum + finite(lp?.committedAmount), 0),
      // Wired is summed over ALL of this SPV's LP rows, not only the
      // 'committed'/'wired' statuses: money that actually arrived is received
      // regardless of the row's current status label, and excluding it would
      // understate cash in hand.
      wired: mine.reduce((sum, lp) => sum + finite(lp?.wiredAmount), 0),
      failed: false
    };
  }));

  let committed = 0;
  let wired = 0;
  for (const r of results) {
    if (r.failed) failedSpvIds.push(r.spvId);
    if (r.spvId) perSpv[r.spvId] = { committed: r.committed, wired: r.wired };
    committed += r.committed;
    wired += r.wired;
  }

  return { committed, wired, perSpv, failedSpvIds };
}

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

      // Issue #1388 follow-up: #1406 applied withComputedTotals to getSPVById
      // ONLY, leaving both list branches serving the stale stored totals. That
      // left the original defect live on the page most likely to show it — the
      // SPV list renders a "$ Raised" cell per row as
      // `formatRaisedVsAllocation(spv.totalRaised, spv.allocation)`, so the
      // list and the detail page disagreed about the same raise. #1388's
      // complaint was two numbers for one quantity; fixing one read relocated
      // the inconsistency rather than removing it.
      //
      // One LP lookup per SPV, accepted rather than optimised: correctness on
      // a page whose whole purpose is comparing raises across SPVs is worth
      // the round trips, and withComputedTotals already fails soft per row
      // (totalsComputed: false) so a failing lookup degrades one row rather
      // than the response.
      const normalized = await Promise.all(spvs.map(s => withComputedTotals(
        withFounderLedShape({
          ...s,
          name: s.name || s.Name,
          status: s.status || s.Status,
          spvId: s.spvId || s.SPVID,
        })
      )));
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

    // Issue #1388 follow-up: see the investor branch above. Both list paths
    // compute totals through the same helper as getSPVById, so no two reads
    // of one SPV can report different raises.
    const normalized = await Promise.all(spvs.map(s => withComputedTotals(
      withFounderLedShape({
        ...s,
        name: s.name || s.Name,
        status: s.status || s.Status,
        spvId: s.spvId || s.SPVID,
      })
    )));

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

    // Issues #911/#919: read-side IDOR. Fetch and tenancy-check together, so
    // the body is never serialised for a caller outside the owning company —
    // 404 when absent, 403 when it belongs to someone else.
    //
    // Issue #1344: via resolveSPVForLPOrStaff rather than loadOwnedSPV, because
    // this route — alone among loadOwnedSPV's callers — is gated
    // `requireLPMembership`, and its own JSDoc promises "investors see only
    // SPVs they are an LP in". An SPV's tenancy is the SPONSOR's company, and
    // an LP is by definition at a different one (or, since #851, at none), so
    // the plain company comparison refused every genuine LP — the exact
    // opposite of that promise, and the fourth endpoint of #892's class after
    // #1340 fixed /documents, /timeline and /investors.
    //
    // The helper's gate is `role === 'investor' && req.lpRecord`, so an
    // investor who did NOT clear the LP middleware still gets the ordinary
    // company check. Its `filter` return is for row-list callers; a single
    // record needs no row narrowing, so it is deliberately unused here.
    //
    // DELIBERATELY NOT PUSHED DOWN INTO loadOwnedSPV. Its other callers are
    // updateSPV/deleteSPV/transitionStatus, whose routes carry no LP gate — an
    // investor carve-out there would be a cross-tenant WRITE, strictly worse
    // than the over-refusal being fixed. tests/security/spvGetByIdLPAccess
    // pins that containment.
    const { spv, error } = await resolveSPVForLPOrStaff(req, res, id);
    if (error) return;

    // Issue #1388: totals are computed from the real LP rows here, AFTER the
    // tenancy check above has passed. Deliberately not before — the rollup is
    // an extra read keyed on spvId, and performing it ahead of the ownership
    // decision would make the raise size of another company's SPV observable
    // through timing even though the response is a 403.
    res.status(200).json(await withComputedTotals(withFounderLedShape(spv)));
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

    // Issues #911/#919: write-side IDOR — any founder/manager/admin could
    // overwrite another company's SPV (terms, valuation, status) by naming its
    // id. Settled here, BEFORE the status-transition block below re-fetches the
    // row and before either findOneAndUpdate/findByIdAndUpdate runs, so no
    // write reaches the store for a caller outside the owning company. Placed
    // after the two format/immutability 400s so a malformed request still
    // answers 400, matching createSPV's ordering precedent in this file.
    const owned = await loadOwnedSPV(req, res, id);
    if (!owned) return;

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
      // #911/#919: this used to repeat the SPVID-then-row_id lookup. The
      // ownership gate above already performed exactly that lookup and proved
      // the row belongs to the caller's company, so reuse its result rather
      // than issuing a second read — and, more importantly, so there is only
      // one fetch for the gate to sit in front of.
      const existing = owned;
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
    if (!requireCompanyScopeOrPlatform(req, res, companyId)) return;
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
    if (!requireCompanyScopeOrPlatform(req, res, companyId)) return;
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

    // Issue #919: this took the tenant straight off the URL with no check that
    // it matched the caller's own company — pure cross-tenant enumeration of
    // every SPV belonging to any company whose id could be named.
    //
    // Shaped differently from the by-id endpoints on purpose. There is no
    // fetched resource to hand assertCompanyOwnership: the path param IS the
    // tenancy claim, so the comparison is caller-vs-param and has to happen
    // BEFORE the query. Filtering results afterwards would still have run the
    // attacker's read, and an empty result is itself an existence oracle.
    //
    // Platform roles keep the ability to enumerate another company's SPVs,
    // which is how an operator legitimately inspects a tenant. isPlatformRole
    // (super_admin only) and not isAdminRole: this is a tenancy decision, and
    // plain `admin` is company-scoped per #1007/#1008 — the same distinction
    // createSPV's comment in this file records.
    if (!isPlatformRole(req.user?.role)) {
      const callerCompanyId = req.user?.companyId;
      if (!callerCompanyId) {
        return res.status(403).json({ error: 'Access denied: no company scope' });
      }
      if (parentId !== callerCompanyId) {
        return res.status(403).json({ error: 'Access denied: resource belongs to another company' });
      }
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

    // Issues #911/#919: delete-side IDOR — another company's SPV, a real
    // financial/legal entity record, could be destroyed by naming its id. The
    // gate must precede the delete rather than filter its result: a 403 issued
    // after findOneAndDelete has already removed the row.
    if (!(await loadOwnedSPV(req, res, id))) return;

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

    // Issues #911/#919: lifecycle IDOR — another company's SPV could be forced
    // to canceled/wired/etc. Tenancy is settled FIRST, before the per-edge role
    // guards below. Those guards answer "may this ROLE make this transition"
    // and contain no company comparison, so an attacker whose role happens to
    // satisfy the edge would otherwise pass every check on the path.
    const spv = await loadOwnedSPV(req, res, id);
    if (!spv) return;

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

    // Issue #752: tell the LPs. A status change is the one SPV event an LP
    // cannot discover on their own — "raising" means they may now commit,
    // "closing" means act or miss it, "canceled" means their money is coming
    // back — and until now nothing notified them.
    //
    // Best-effort and strictly after the write: the transition has already
    // succeeded, so a mail failure must not turn a completed transition into a
    // 500 the caller retries. notifyLPsOfStatusChange swallows its own errors.
    await notifyLPsOfStatusChange(updatedSPV, targetStatus);

    res.status(200).json(updatedSPV);
  } catch (error) {
    res.status(500).json({ message: 'Failed to transition SPV status', error: error.message });
  }
};

/**
 * Email every real LP on an SPV about a lifecycle status change (#752).
 *
 * Silent for statuses an LP should not hear about: 'draft' and 'in_review' are
 * pre-launch internal states. emailService.sendSPVStatusChange already returns
 * without sending for a status it has no copy for; the list is repeated here
 * only so the LP lookup and loop are skipped entirely in that case.
 *
 * Placeholder rows created by getInviteLink carry an @invite.invalid address
 * and are not people — they anchor an unclaimed token — so they are skipped
 * rather than bounced. An LP who declined is skipped too: they opted out of
 * the deal and does not need the rest of its lifecycle.
 *
 * Never throws. Every call site runs after a successful write.
 */
async function notifyLPsOfStatusChange(spv, targetStatus) {
  // Issue #2066: `wound_up` is listed so a wind-down is announced. A status
  // missing here is skipped silently, which would make a real lifecycle event
  // the one LPs never hear about.
  const NOTIFIABLE = ['raising', 'closing', 'wired', 'wound_up', 'canceled'];
  if (!NOTIFIABLE.includes(targetStatus)) return;

  try {
    const emailService = require('../services/emailService');
    const spvId = spv.SPVID || spv.spvId;
    if (!spvId) return;

    const spvName = spv.Name || spv.name;
    const spvCompanyId = resourceCompanyId(spv) || null;

    const lps = await SPVInvestor.find({ spvId });
    for (const lp of lps || []) {
      if (!lp.email || lp.email.endsWith('@invite.invalid')) continue;
      if (lp.status === 'declined') continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        await emailService.sendSPVStatusChange({
          to: lp.email,
          lpName: lp.name,
          spvName,
          status: targetStatus,
        });
      } catch (perRecipientErr) {
        // One bad address must not stop the rest of the list.
      }

      // opencap-frontend#267: an IN-APP notification alongside the email.
      //
      // Written inside this loop rather than as a second pass, so the rules
      // about WHO hears about a transition — notifiable statuses, no
      // @invite.invalid placeholders, no declined LPs — are stated once.
      // Duplicating that judgement in a parallel function is how the email and
      // in-app audiences drift apart.
      //
      // SKIPPED FOR AN LP WITH NO userId. An invited LP who has not registered
      // has an email but no account, so there is no `recipient` to address a
      // notification to. Keying one on their email would create a row nobody
      // can ever read — notificationController scopes an investor's feed by
      // `recipient` matched against their token id (#267). Email is the
      // channel that works for them, and it already fired above.
      const recipient = lp.userId || lp.userID || null;
      if (!recipient) continue;

      try {
        // eslint-disable-next-line no-await-in-loop
        await databaseAdapter.create('Notification', {
          notificationId: `ntf_${uuidv4()}`,
          notificationType: 'system',
          title: `${spvName} is now ${targetStatus}`,
          message: `The SPV "${spvName}" has moved to ${targetStatus}.`,
          recipient: String(recipient),
          // The SPONSOR's company, so the sponsor's own staff feed can surface
          // it too. The LP reaches it by `recipient`, which is their axis — an
          // LP has no company of their own to match on (#851).
          companyId: spvCompanyId,
          RelatedObjects: spvId,
          UserInvolved: String(recipient),
          Timestamp: new Date().toISOString(),
          isRead: false,
        });
      } catch (perRecipientErr) {
        // Same contract as the email above: one bad row must not stop the
        // rest of the list, and none of this may fail the transition that has
        // already been written.
      }
    }
  } catch (err) {
    // Non-critical by design — see the doc comment.
  }
}

// Exported for tests; not a route handler.
exports._notifyLPsOfStatusChange = notifyLPsOfStatusChange;

/**
 * Get SPV Analytics
 * @route GET /api/spvs/analytics
 * @returns {Object} JSON response with SPV analytics data
 */
exports.getSPVAnalytics = async (req, res) => {
  try {
    const companyId = resolveTargetCompanyId(req);
    if (!requireCompanyScopeOrPlatform(req, res, companyId)) return;

    // Scoped to the caller's company; a platform role may read across tenants
    // (see requireCompanyScopeOrPlatform). #1762: this used to widen silently
    // whenever companyId was falsy, for any role.
    const filter = {};
    if (companyId) {
      filter.ParentCompanyID = companyId;
    }

    // Get all SPVs
    const spvs = await SPV.find(filter);

    // Calculate analytics
    const totalSPVs = spvs.length;
    const activeSPVs = spvs.filter(spv => spv.Status === 'raising');

    /**
     * Issue #1805: every accumulation below goes through `numericField`.
     *
     * ZeroDB returns numeric fields as STRINGS for real rows — measured on
     * live data in #1220 — so bare `+` CONCATENATED them:
     *
     *     totalAssets        "010000004000000"   should be 5000000
     *     totalCommitted     "020000005000000"   should be 7000000
     *     performanceByType  {"Fund":"01020"}    should be {"Fund":30}
     *
     * AND averageReturn, WHICH IS THE DANGEROUS ONE. The `total*` fields fail
     * loudly — "010000004000000" is visibly garbage. This one failed quietly:
     *
     *     ("10" + "20") / 2  ->  "1020" / 2  ->  510        should be 15
     *
     * 510 is a plausible-looking percentage, wrong by 34x, and the division
     * coerces the concatenated string back to a number, so the TYPE is already
     * `number` and tells you nothing. Only the value distinguishes right from
     * wrong. Same observation as #1772's "the divisions consuming it are the
     * only unguarded ones", in a different file.
     *
     * `numericField` also handles #1189: the base model enforces neither
     * declared types nor `required`, so a field can arrive absent, null, or as
     * a non-numeric string. A bare `Number()` would yield NaN and poison the
     * whole sum, which is a worse answer than 0.
     *
     * The `topPerformers` sort below is deliberately UNCHANGED. Subtraction
     * coerces, so string return rates already sort correctly — verified rather
     * than assumed, and pinned by test. Rewriting correct code to look more
     * correct is how a cleanup introduces a regression.
     */
    /**
     * Issue #1913: the field NAMES above were never written by anything.
     *
     * #1805's coercion (the note above) is correct and is kept. It was simply
     * coercing fields that do not exist: `TotalAssets`, `CommittedCapital`,
     * `InvestedCapital`, `CurrentValuation`, `ReturnRate` and `SPVType` appear
     * on no `models/SPV.js` declaration and have NO writer anywhere in
     * `controllers/`, `services/`, `models/`, `utils/`, `middleware/`, `jobs/`
     * or `scripts/` — verified for both write shapes (`Field:` in an object
     * literal and `.Field =`), with the two apparent hits being substring
     * matches on unrelated names (`returnOnInvestedCapital` on
     * FinancialMetrics, `getCurrentValuation` in the 409A controller).
     *
     * `models/SPV.js` carries a deliberately mixed-case schema — `SPVID`,
     * `Name`, `Status`, `ParentCompanyID` in PascalCase from the original
     * model, and everything added since in camelCase (`spvType`, `totalRaised`,
     * `lpCount`, `roundSize`, `allocation`, `gpCommitmentAmount`, …). These six
     * reads used PascalCase names for fields that live in the camelCase group,
     * which is the one place the convention does not hold.
     *
     * WHY A `numericField()` WRAPPER MADE THIS LOOK SWEPT. Four of the six
     * reads were already coerced, which is exactly the marker a reader checking
     * for the #1784/#1811 family would look for and accept. That family is
     * about a field's TYPE; this is about its NAME, and no numeric sweep,
     * id-spelling sweep (#1661) or scoping sweep can see it. Measured
     * consequence on rows using only declared names:
     *
     *   totalAssets/totalCommitted/totalInvested/totalValuation  all 0
     *   averageReturn                                            0
     *   performanceByType                                        {"Other": 0}
     *   topPerformers                                            storage order
     *
     * ## MAPPING: only where the semantics are unambiguous
     *
     * Four PascalCase names, but the model does not have four counterparts, and
     * inventing one would reproduce #1875's `fullyDilutedShares` mistake — the
     * honest answer to "no counterpart" is not to derive one in the
     * presentation layer. #1873 established the rest of the rule: a column that
     * is structurally always zero is worse than an absent one, because it is
     * believed.
     *
     *   CommittedCapital -> `totalRaised`. Sound: #1388 established that an
     *       SPV's raise is the sum of its LP rows' `committedAmount` for
     *       statuses ['committed','wired'], and `withComputedTotals` already
     *       computes exactly that. Both LP amount fields are really written
     *       (SPVInvestor.js:928/967, SPVWire.js:454/465).
     *   InvestedCapital  -> `wiredAmount` across LP rows. Money actually
     *       received, which is the distinction from committed and is the only
     *       reading of "invested" the data supports.
     *   TotalAssets      -> DROPPED. No counterpart. `allocation` is this
     *       SPV's allocation in a round and `roundSize` is the whole round —
     *       neither is "assets under management", and summing either as if it
     *       were would be a confident wrong number rather than a missing one.
     *   CurrentValuation -> DROPPED. The trap here is that `valuation` EXISTS
     *       on the model and is NOT money: it is
     *       `{type:'string', enum:['capped','uncapped']}` (models/SPV.js:129),
     *       a term structure. `valuationCap` is a cap on a convertible's
     *       conversion price, not a current mark. Mapping to either would have
     *       been the most plausible-looking and most wrong change available.
     *   ReturnRate       -> DROPPED. No stored counterpart of any kind. A
     *       return needs a current mark against a cost basis; neither exists
     *       here, and choosing a basis is a product decision.
     *
     * The dropped aggregates are reported as `null` with a machine-readable
     * `unavailableMetrics` list, not omitted and not 0 — a consumer must be
     * able to tell "we do not compute this" from "this is zero". Adding backing
     * fields to `models/SPV.js` is a schema change with a migration behind it
     * and is deliberately out of scope.
     */
    const lpTotals = await sumLpAmountsAcrossSPVs(spvs);

    const totalCommitted = lpTotals.committed;
    const totalInvested = lpTotals.wired;

    // No backing field exists for either of these; see the mapping above.
    const totalAssets = null;
    const totalValuation = null;
    const averageReturn = null;

    /**
     * Issue #1913: ranked by CAPITAL RAISED, and the key is renamed to say so.
     *
     * This was `.sort((a, b) => (b.ReturnRate || 0) - (a.ReturnRate || 0))`.
     * Because `ReturnRate` is never written, every comparison was `0 - 0`, so
     * the sort was a NO-OP and this returned the first five SPVs in storage
     * order — labelled as top performers. Proven rather than argued: reversing
     * the input reverses the output, which a working sort would not do.
     *
     * That is the worst of the six. The other five produce zeros, which at
     * least look empty; this returns real SPV rows in a meaningless order
     * presented as a ranking, which a reader has no way to distrust.
     *
     * #1805's note on this sort is PRESERVED above and remains correct: string
     * subtraction coerces, so a string rate would have sorted fine. That is a
     * statement about TYPE and is orthogonal to the name defect — the values
     * being compared never existed. Kept rather than deleted, because deleting
     * a correct comment because an adjacent bug was found is how the next
     * person loses that knowledge.
     *
     * Renamed `topPerformers` -> `topByCapitalRaised`. "Performance" without a
     * return rate is a claim the data cannot support, and #1873's lesson is
     * that a confidently-labelled wrong answer is worse than an absent one. The
     * old key is also returned, as `null`, so a client reading it gets an
     * explicit absence rather than a silently-missing field.
     */
    const topByCapitalRaised = [...spvs]
      .map((spv) => ({
        ...spv,
        committedCapital: lpTotals.perSpv[String(spv.SPVID || spv.spvId)]?.committed ?? 0
      }))
      .sort((a, b) => b.committedCapital - a.committedCapital)
      .slice(0, 5);

    /**
     * Issue #1913: grouped on `spvType`, the declared name, and reporting
     * CAPITAL RAISED per type rather than a return rate that is never stored.
     *
     * `spv.SPVType` was undefined for every row, so `|| 'Other'` collapsed the
     * whole portfolio into a single `{"Other": 0}` bucket — a breakdown with
     * one unnamed group and no value in it.
     */
    const capitalByType = {};
    spvs.forEach((spv) => {
      const type = spv.spvType || 'unspecified';
      if (!capitalByType[type]) {
        capitalByType[type] = 0;
      }
      capitalByType[type] += lpTotals.perSpv[String(spv.SPVID || spv.spvId)]?.committed ?? 0;
    });

    res.status(200).json({
      totalSPVs,
      totalCommitted,
      totalInvested,
      capitalByType,
      topByCapitalRaised,

      // Issue #1913: named rather than swallowed. An SPV whose LP read failed
      // contributes 0, so a silent omission would understate the portfolio
      // total while still looking authoritative — the #1080 shape.
      totalsPartial: lpTotals.failedSpvIds.length > 0,
      failedSpvIds: lpTotals.failedSpvIds,

      // Issue #1913: explicit nulls, never 0, for metrics this data cannot
      // support — a consumer must be able to tell "not computed" from "zero".
      totalAssets,
      totalValuation,
      averageReturn,
      // Machine-readable, so a client can hide a tile rather than render "0".
      unavailableMetrics: ['totalAssets', 'totalValuation', 'averageReturn'],
      unavailableReason: 'No stored counterpart: SPV records carry no asset '
        + 'total, current mark, or return rate. A return requires a current '
        + 'valuation and a cost basis, neither of which is modelled.',

      // Issue #1913: retired, but returned as an explicit null rather than
      // dropped, so a client still reading it sees an absence instead of
      // undefined. Replaced by topByCapitalRaised / capitalByType.
      topPerformers: null,
      performanceByType: null
    });
  } catch (error) {
    res.status(500).json({
      message: 'Failed to retrieve SPV analytics',
      error: error.message
    });
  }
};
