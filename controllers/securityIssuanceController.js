/**
 * SecurityIssuance Controller
 * Issue #76: Implement Security Issuances Register
 *
 * Controller for managing security issuances with:
 * - CRUD operations
 * - Compliance checking
 * - State filing management
 * - Deadline tracking
 */

const { v4: uuidv4 } = require('uuid');
const zerodbService = require('../services/zerodbService');
const ComplianceTrackingService = require('../services/complianceTrackingService');
const {
  SECURITY_TYPES,
  EXEMPTION_TYPES,
  US_STATE_CODES
} = require('../models/SecurityIssuance');

const { isCompanyScopeSatisfied, ADMIN_ROLES } = require('../middleware/companyScope');
// Issue #2229: emit an activity-log record on a successful issuance create so
// the GET /activities audit feed populates. The service never throws.
const { logActivityFromReq } = require('../services/activityLogService');

const TABLE_NAME = 'security_issuances';

/**
 * Issue #876: single-record reads and writes had no company-ownership check.
 *
 * The route gate (hasRole(['super_admin','admin','founder','manager'])) only
 * established that the caller holds a role — nothing then checked that the
 * fetched issuance belongs to the caller's company. Any authenticated caller
 * who knew or guessed a valid id received the full record: security type,
 * share count, price per share, stakeholder linkage, total consideration.
 * Reproduced live with a scopeless founder against a real 'ainative-studio'
 * issuance before fixing.
 *
 * Same shape as #847 (board records) and the SEC-01..SEC-04 pattern, and fixed
 * the same way: compare the resolved record's companyId to the caller's.
 *
 * Returns true when access is allowed. Otherwise it has already sent the
 * response (403), using this controller's { success, error } envelope rather
 * than middleware/companyScope.js's { error } shape.
 *
 * Issue #984: the decision is delegated to isCompanyScopeSatisfied. This file
 * inlined `if (record?.companyId && ...)`, which allowed any caller through on
 * a falsy companyId. #970 corrected that rule centrally, but this copy did not
 * inherit it — only its comment was updated, which made the file read as fixed
 * while the conditional was unchanged. Only the { success, error } envelope is
 * local now.
 */
const assertIssuanceOwnership = (req, res, record) => {
  if (ADMIN_ROLES.has((req.user?.role || '').toLowerCase())) {
    return true;
  }

  const callerCompanyId = req.user?.companyId;

  // No company scope at all means no basis for reaching another tenant's
  // record. A scopeless token was the precondition in the live repro.
  if (!callerCompanyId) {
    res.status(403).json({
      success: false,
      error: 'Access denied: no company scope'
    });
    return false;
  }

  if (!isCompanyScopeSatisfied(record, req.user)) {
    res.status(403).json({
      success: false,
      error: 'Access denied: resource belongs to another company'
    });
    return false;
  }

  return true;
};

// Maps the short security-type labels the real frontend form sends
// (app/(dashboard)/securities/page.jsx's TYPE_STYLES keys: common, preferred,
// option, warrant, convertible, safe) to the backend's canonical enum values.
// Canonical values pass through unchanged for API callers that already use them.
const SECURITY_TYPE_ALIASES = {
  common: 'common_stock',
  preferred: 'preferred_stock',
  convertible: 'convertible_note',
  warrant: 'warrant',
  option: 'option',
  safe: 'safe',
  restricted_stock: 'restricted_stock',
  rsu: 'rsu'
};

const normalizeSecurityType = (securityType) => {
  if (!securityType) return securityType;
  if (SECURITY_TYPES.includes(securityType)) return securityType;
  return SECURITY_TYPE_ALIASES[securityType] || securityType;
};

/**
 * Unwrap ZeroDB query results into flat objects.
 * ZeroDB may return { data: [{ row_data, row_id }] } or a plain array.
 */
const unwrapRows = (rawResult) => {
  const items = Array.isArray(rawResult)
    ? rawResult
    : (rawResult?.data || rawResult?.rows || []);
  return items.map(item =>
    item.row_data ? { ...item.row_data, row_id: item.row_id } : item
  );
};

/**
 * Issues #1006 / #1230: resolve which company a LIST/AGGREGATE read may cover.
 *
 * Four handlers in this file took `companyId` from the query string and used it
 * unconditionally — `getComplianceStatus` and `getUpcomingDeadlines` demanded
 * it but never compared it to the caller's own company (a pure override), while
 * `getOverdueFilings` and `getByExemptionType` had the `if (companyId)
 * filter.companyId = companyId` shape, so an OMITTED param produced a filter
 * constrained by nothing but a status or an exemption type — every tenant's
 * issuances in one response (#834/#1033's falsy-fallback). The route gate
 * admits `founder` and `manager`, ordinary per-company roles, so all four were
 * reachable by an ordinary tenant user.
 *
 * WHY A HELPER RATHER THAN THE SAME SIX LINES FOUR MORE TIMES
 *
 * `getAllSecurityIssuances` in this same file already carries the correct
 * logic from #876/#858, inline. Copying it to four more handlers would make
 * five copies of a tenancy rule in one file — exactly the drift #1148 is open
 * about and #984 documents the cost of: when #970 corrected the ownership rule
 * centrally, eight inline copies did not inherit it, and several had the
 * corrected COMMENT pasted above stale logic. One definition here, consumed by
 * all five call sites, so a future correction reaches every one of them.
 *
 * Returns null when the caller has no basis for any read. Callers must treat
 * null as "return nothing", never as "no filter".
 *
 * @param {Object} req - Express request
 * @returns {string|null} the companyId this read may cover
 */
const resolveReadCompanyId = (req) => {
  // Platform roles only — #1007/#1008 narrowed ADMIN_ROLES to super_admin, so
  // a plain `admin` is pinned to their own company like everyone else.
  const isAdmin = ADMIN_ROLES.has((req.user?.role || '').toLowerCase());
  return (isAdmin ? (req.query?.companyId || req.user?.companyId) : req.user?.companyId) || null;
};

/**
 * Issues #1006 / #1230: enforce exact companyId equality on rows read back.
 *
 * Pinning the filter is necessary but NOT sufficient. ZeroDB substring-matches
 * string fields and the read path applies no exact-match post-filter (#876/
 * #875/#979), so a filter of `companyId: 'ainative-studio'` also matches
 * 'ainative-studio-team' — a different, real tenant in this deployment. Two
 * genuine customers whose ids are in a prefix relationship is not a
 * hypothetical here; it is the live data.
 *
 * Mirrors the post-filter `getAllSecurityIssuances` already applies, including
 * its decision to KEEP rows carrying no companyId at all. That is deliberately
 * looser than #970's "indeterminable tenancy denies", and the looseness is
 * confined to aggregate reads on purpose: #970's rule governs reaching ONE
 * named record, where an attacker chooses the id, whereas dropping untenanted
 * rows from a compliance aggregate would silently understate a filing
 * obligation. Diverging from the sibling handler in this file would be the
 * worse outcome — two endpoints over the same table disagreeing about what
 * they cover is its own bug class.
 */
const filterRowsToCompany = (rows, companyId) =>
  (rows || []).filter((row) => !row?.companyId || row.companyId === companyId);

/**
 * Resolve a URL id to the real ZeroDB row_id of a security issuance.
 *
 * ZeroDB rows carry only `row_id` — these records have no top-level `id`
 * field at all (they also carry `issuanceId`, a separate human-readable
 * business id). Passing `{ id }` straight to updateRows/deleteRows therefore
 * matched nothing and errored (issue #829), even though queryTable happens to
 * resolve `{ id }` for reads, which is what made the read path look healthy.
 *
 * Looks the record up by each id-shaped field in turn and returns its
 * `row_id`. Returns null when nothing matches, so callers 404 rather than
 * proceeding with an undefined key — an undefined filter value is treated as
 * "match every row" downstream (issue #818).
 *
 * @param {string} id - the id from the request URL
 * @returns {Promise<{row_id: string, record: object}|null>}
 */
const resolveIssuanceRowId = async (id) => {
  if (!id) return null;

  for (const field of ['row_id', 'id', 'issuanceId']) {
    let rows;
    try {
      rows = unwrapRows(await zerodbService.queryTable(TABLE_NAME, { filter: { [field]: id } }));
    } catch (e) {
      // A field this table doesn't support is not fatal — try the next one.
      continue;
    }
    const record = rows && rows[0];
    if (record && record.row_id) {
      return { row_id: record.row_id, record };
    }
  }

  return null;
};

// Fields the client is actually expected to supply. issuanceId and companyId
// are derived server-side (see createSecurityIssuance) rather than required
// from the caller, and pricePerShare defaults to 0 since the real production
// issuance form has no input for it (issue #814).
const REQUIRED_FIELDS = [
  'securityType',
  'stakeholderId',
  'numberOfShares',
  'issuanceDate'
];

/**
 * Validate required fields. Returns the actually-missing fields, not a
 * static full list, so the error message reflects real validation state
 * (issue #814 found the old message always listed every field regardless
 * of which ones were truly absent).
 */
const validateRequiredFields = (data) => {
  const missingFields = REQUIRED_FIELDS.filter(field => !data[field] && data[field] !== 0);
  if (missingFields.length > 0) {
    return `Missing required fields: ${missingFields.join(', ')}`;
  }
  return null;
};

/**
 * Validate security type
 */
const validateSecurityType = (securityType) => {
  if (!SECURITY_TYPES.includes(securityType)) {
    return `Invalid security type. Must be one of: ${SECURITY_TYPES.join(', ')}`;
  }
  return null;
};

/**
 * Validate exemption type
 */
const validateExemptionType = (exemptionType) => {
  if (exemptionType && !EXEMPTION_TYPES.includes(exemptionType)) {
    return `Invalid exemption type. Must be one of: ${EXEMPTION_TYPES.join(', ')}`;
  }
  return null;
};

/**
 * Create a new security issuance
 */
const createSecurityIssuance = async (req, res) => {
  try {
    const body = req.body;

    // Normalize the real production form's field shape (confirmed live,
    // issue #814): it sends shares/issuedDate instead of numberOfShares/
    // issuanceDate, short securityType labels instead of the canonical
    // enum, and has no pricePerShare input at all. companyId/issuanceId
    // are derived server-side rather than required from the client,
    // matching the pattern used elsewhere (e.g. equityGrantController.js).
    const data = {
      ...body,
      companyId: req.user?.companyId || body.companyId,
      issuanceId: body.issuanceId || `ISS-${uuidv4().split('-')[0].toUpperCase()}`,
      securityType: normalizeSecurityType(body.securityType),
      numberOfShares: body.numberOfShares ?? body.shares,
      issuanceDate: body.issuanceDate || body.issuedDate,
      pricePerShare: body.pricePerShare ?? 0
    };

    // Validate required fields
    const requiredError = validateRequiredFields(data);
    if (requiredError) {
      return res.status(400).json({ success: false, error: requiredError });
    }

    // Validate security type
    const securityTypeError = validateSecurityType(data.securityType);
    if (securityTypeError) {
      return res.status(400).json({ success: false, error: securityTypeError });
    }

    // Validate exemption type if provided
    if (data.exemptionType) {
      const exemptionError = validateExemptionType(data.exemptionType);
      if (exemptionError) {
        return res.status(400).json({ success: false, error: exemptionError });
      }
    }

    // Validate numeric fields
    if (data.numberOfShares < 0) {
      return res.status(400).json({
        success: false,
        error: 'Number of shares must be positive'
      });
    }

    if (data.pricePerShare < 0) {
      return res.status(400).json({
        success: false,
        error: 'Price per share must be non-negative'
      });
    }

    // Calculate total consideration
    const totalConsideration = data.numberOfShares * data.pricePerShare;

    // Prepare issuance data
    const issuanceData = {
      ...data,
      totalConsideration,
      status: data.status || 'pending',
      complianceStatus: data.complianceStatus || 'pending_review',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Calculate federal filing deadline if applicable
    if (['regulation_d_506b', 'regulation_d_506c'].includes(data.exemptionType)) {
      issuanceData.federalFilingRequired = true;
      issuanceData.federalFilingStatus = 'pending';
      issuanceData.federalFilingDeadline = ComplianceTrackingService.calculateFilingDeadline(
        'form_d',
        data.issuanceDate
      );
    }

    let result;
    try {
      result = await zerodbService.insertRow(TABLE_NAME, issuanceData);
    } catch (insertErr) {
      // Auto-create table if it doesn't exist, then retry
      if (insertErr.message && (insertErr.message.includes('404') || insertErr.message.includes('not found') || insertErr.message.includes('500'))) {
        try { await zerodbService.createTable(TABLE_NAME, {}); } catch { /* table may already exist */ }
        result = await zerodbService.insertRow(TABLE_NAME, issuanceData);
      } else {
        throw insertErr;
      }
    }
    // Unwrap ZeroDB response: { data: [{ row_id, row_data }] } or { data: [flat_obj] }
    const rows = result?.data || result?.rows || [];
    let createdIssuance = result;
    if (Array.isArray(rows) && rows.length > 0) {
      const item = rows[0];
      createdIssuance = item.row_data ? { ...item.row_data, row_id: item.row_id } : item;
    }

    // Issue #2229: record the issuance on the success path only.
    const issuanceId = createdIssuance?.issuanceId || data.issuanceId;
    const relatedId = createdIssuance?.row_id || issuanceId;
    await logActivityFromReq(req, {
      activityType: 'SecurityIssued',
      changesMade: `Issued ${data.securityType || 'security'} ${issuanceId || ''}`.trim(),
      relatedObjects: relatedId ? [relatedId] : [],
    });

    return res.status(201).json({
      success: true,
      data: createdIssuance
    });
  } catch (error) {
    console.error('Error creating security issuance:', error);
    return res.status(500).json({
      success: false,
      error: 'Error creating security issuance'
    });
  }
};

/**
 * Get all security issuances
 */
const getAllSecurityIssuances = async (req, res) => {
  try {
    // companyId is deliberately NOT destructured here: resolveReadCompanyId
    // reads it from req.query itself, and leaving a local `companyId` in scope
    // is how a later edit reaches for the client's value by accident.
    const { securityType, exemptionType, status } = req.query;

    // A falsy companyId must mean "return nothing" — applying it only when the
    // caller supplied it left an unconstrained filter returning every
    // company's security issuances (#858).
    //
    // Issue #876: the caller-supplied companyId took precedence for everyone,
    // so a non-admin could read another tenant's list simply by passing its id.
    // The query param is now honoured only for admins, who are platform-wide.
    //
    // Issue #1006/#1230: this handler's logic was correct but inline, and four
    // siblings in this same file then went unfixed. Now sourced from the shared
    // resolveReadCompanyId/filterRowsToCompany pair above so there is one
    // definition for all five — see the note on the helper for why.
    const filter = {};
    const scopedCompanyId = resolveReadCompanyId(req);
    if (!scopedCompanyId) {
      return res.status(200).json({ success: true, data: [] });
    }
    filter.companyId = scopedCompanyId;
    if (securityType) filter.securityType = securityType;
    if (exemptionType) filter.exemptionType = exemptionType;
    if (status) filter.status = status;

    const queryOptions = Object.keys(filter).length > 0 ? { filter } : {};
    const rawResult = await zerodbService.queryTable(TABLE_NAME, queryOptions);
    const rawIssuances = unwrapRows(rawResult);

    // Issue #876/#875: ZeroDB substring-matches string fields, and the read
    // path does not post-filter for exact equality, so a companyId that is a
    // prefix of another tenant's id would match that tenant's rows too
    // ("ainative-studio" vs "ainative-studio-team"). Enforce equality. Rows
    // with no companyId belong to no tenant and are kept.
    const issuances = filterRowsToCompany(rawIssuances, scopedCompanyId);

    return res.status(200).json({
      success: true,
      data: issuances,
      count: issuances.length
    });
  } catch (error) {
    console.error('Error fetching security issuances:', error);
    return res.status(500).json({
      success: false,
      error: 'Error fetching security issuances'
    });
  }
};

/**
 * Get security issuance by ID
 */
const getSecurityIssuanceById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'id parameter is required'
      });
    }

    const rawResults = await zerodbService.queryTable(TABLE_NAME, {
      filter: { id }
    });
    const results = unwrapRows(rawResults);

    if (!results || results.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Security issuance not found'
      });
    }

    // Issue #876: the record was returned unconditionally — no check that it
    // belongs to the caller's company.
    if (!assertIssuanceOwnership(req, res, results[0])) {
      return undefined;
    }

    return res.status(200).json({
      success: true,
      data: results[0]
    });
  } catch (error) {
    console.error('Error fetching security issuance:', error);
    return res.status(500).json({
      success: false,
      error: 'Error fetching security issuance'
    });
  }
};

/**
 * Update security issuance by ID
 */
const updateSecurityIssuanceById = async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = req.body;

    // Prevent updating issuanceId
    if (updateData.issuanceId) {
      return res.status(400).json({
        success: false,
        error: 'Cannot update issuanceId'
      });
    }

    // Issue #876: companyId is the tenant boundary itself. Letting a caller set
    // it would allow moving a record into — or out of — their own company,
    // which would defeat the ownership check below. It is derived server-side
    // on create (see createSecurityIssuance) and is not client-updatable.
    // Non-admins cannot change it at all; admins are platform-wide anyway.
    if (updateData.companyId !== undefined
        && !ADMIN_ROLES.has((req.user?.role || '').toLowerCase())) {
      return res.status(400).json({
        success: false,
        error: 'Cannot update companyId'
      });
    }

    // Validate security type if provided
    if (updateData.securityType) {
      const securityTypeError = validateSecurityType(updateData.securityType);
      if (securityTypeError) {
        return res.status(400).json({ success: false, error: securityTypeError });
      }
    }

    // Update timestamp
    updateData.updatedAt = new Date().toISOString();

    // Resolve the URL id to a real row_id before writing. Filtering on `{ id }`
    // matched nothing here, because these rows have no top-level `id` (#829).
    const resolved = await resolveIssuanceRowId(id);
    if (!resolved) {
      return res.status(404).json({
        success: false,
        error: 'Security issuance not found'
      });
    }

    // Issue #876: #829 added the row_id resolution above but no ownership
    // check, so any caller who knew an id could overwrite another company's
    // issuance. resolveIssuanceRowId already returns the record, so the
    // companyId is in hand — check it before writing.
    if (!assertIssuanceOwnership(req, res, resolved.record)) {
      return undefined;
    }

    // updateRows takes (tableName, { filter, update }) — this was previously
    // called with three positional args, so `options.filter` was undefined and
    // the no-constraint guard threw, surfacing as a 500 (#829).
    const result = await zerodbService.updateRows(
      TABLE_NAME,
      { filter: { row_id: resolved.row_id }, update: updateData }
    );

    // zerodbService returns snake_case counts (modified_count); the camelCase
    // check alone was always undefined, so a successful write still 404'd.
    const modified = result?.modified_count ?? result?.modifiedCount;
    if (!result || modified === 0) {
      return res.status(404).json({
        success: false,
        error: 'Security issuance not found'
      });
    }

    const updatedIssuance = result.rows ? result.rows[0] : result;

    return res.status(200).json({
      success: true,
      data: updatedIssuance
    });
  } catch (error) {
    console.error('Error updating security issuance:', error);
    return res.status(500).json({
      success: false,
      error: 'Error updating security issuance'
    });
  }
};

/**
 * Delete security issuance by ID
 */
const deleteSecurityIssuanceById = async (req, res) => {
  try {
    const { id } = req.params;

    // Resolve the URL id to a real row_id before deleting. Filtering on
    // `{ id }` matched nothing here, because these rows have no top-level
    // `id` (#829), and deleteRows' fast path keys specifically on row_id.
    const resolved = await resolveIssuanceRowId(id);
    if (!resolved) {
      return res.status(404).json({
        success: false,
        error: 'Security issuance not found'
      });
    }

    // Issue #876: as with the update path, #829 resolved the row but never
    // checked ownership — any caller who knew an id could delete another
    // company's issuance record.
    if (!assertIssuanceOwnership(req, res, resolved.record)) {
      return undefined;
    }

    // deleteRows takes (tableName, { filter }) — passing the filter directly
    // as the second argument left `options.filter` undefined, so the
    // no-constraint guard threw and surfaced as a 500 (#829).
    const result = await zerodbService.deleteRows(
      TABLE_NAME,
      { filter: { row_id: resolved.row_id } }
    );

    // zerodbService returns snake_case counts (deleted_count); the camelCase
    // check alone was always undefined, so a successful delete still 404'd.
    const deleted = result?.deleted_count ?? result?.deletedCount;
    if (!result || deleted === 0) {
      return res.status(404).json({
        success: false,
        error: 'Security issuance not found'
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Security issuance deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting security issuance:', error);
    return res.status(500).json({
      success: false,
      error: 'Error deleting security issuance'
    });
  }
};

/**
 * Get compliance status for a company's issuances
 */
const getComplianceStatus = async (req, res) => {
  try {
    // Issue #1006: the query companyId was required but never compared to the
    // caller's own — so the 400-when-absent read like a check while providing
    // no authorization at all. A `founder` at one company got another's full
    // compliance posture, issuance records included (`stats.issuances` returns
    // the raw rows, so this is not an aggregate-only disclosure).
    const companyId = resolveReadCompanyId(req);

    if (!companyId) {
      return res.status(400).json({
        success: false,
        error: 'companyId is required'
      });
    }

    const rawIssuances = await zerodbService.queryTable(TABLE_NAME, {
      filter: { companyId }
    });
    const issuances = filterRowsToCompany(unwrapRows(rawIssuances), companyId);

    // Aggregate compliance statistics
    const stats = {
      totalIssuances: issuances.length,
      compliant: 0,
      pendingReview: 0,
      nonCompliant: 0,
      federalFilingStatus: {
        filed: 0,
        pending: 0,
        overdue: 0
      },
      issuances
    };

    issuances.forEach(issuance => {
      switch (issuance.complianceStatus) {
        case 'compliant':
          stats.compliant++;
          break;
        case 'pending_review':
          stats.pendingReview++;
          break;
        case 'non_compliant':
        case 'remediation_required':
          stats.nonCompliant++;
          break;
      }

      switch (issuance.federalFilingStatus) {
        case 'filed':
          stats.federalFilingStatus.filed++;
          break;
        case 'pending':
          stats.federalFilingStatus.pending++;
          break;
        case 'overdue':
          stats.federalFilingStatus.overdue++;
          break;
      }
    });

    return res.status(200).json({
      success: true,
      data: stats
    });
  } catch (error) {
    console.error('Error fetching compliance status:', error);
    return res.status(500).json({
      success: false,
      error: 'Error fetching compliance status'
    });
  }
};

/**
 * Get overdue filings
 */
const getOverdueFilings = async (req, res) => {
  try {
    // Issue #1006: `if (companyId) filter.companyId = companyId` meant an
    // ordinary request — no companyId param — queried on the $or alone and
    // returned EVERY tenant's overdue filings. The override and the
    // falsy-fallback leak in one expression, and the leak is the worse half:
    // it needs no attacker input, just the endpoint called as documented.
    const companyId = resolveReadCompanyId(req);

    if (!companyId) {
      return res.status(200).json({ success: true, data: [], count: 0 });
    }

    const filter = {
      $or: [
        { federalFilingStatus: 'overdue' },
        { 'stateFilings.filingStatus': 'overdue' }
      ]
    };

    // Unconditional now: the company is resolved server-side and a caller with
    // no resolvable company was already refused above, so there is no path left
    // on which this key is absent.
    filter.companyId = companyId;

    const rawIssuances = await zerodbService.queryTable(TABLE_NAME, { filter });
    const issuances = filterRowsToCompany(unwrapRows(rawIssuances), companyId);

    return res.status(200).json({
      success: true,
      data: issuances,
      count: issuances.length
    });
  } catch (error) {
    console.error('Error fetching overdue filings:', error);
    return res.status(500).json({
      success: false,
      error: 'Error fetching overdue filings'
    });
  }
};

/**
 * Add state filing to an issuance
 */
const addStateFiling = async (req, res) => {
  try {
    const { id } = req.params;
    const stateFilingData = req.body;

    // Validate state code
    if (!stateFilingData.stateCode) {
      return res.status(400).json({
        success: false,
        error: 'stateCode is required'
      });
    }

    if (!US_STATE_CODES.includes(stateFilingData.stateCode.toUpperCase())) {
      return res.status(400).json({
        success: false,
        error: 'Invalid state code'
      });
    }

    // Normalize state code
    stateFilingData.stateCode = stateFilingData.stateCode.toUpperCase();

    // ZeroDB: Use read-modify-write pattern instead of MongoDB $push operator.
    // Resolve to the real row_id first — these rows have no top-level `id`,
    // so writing by `{ id }` matched nothing (#829).
    const resolved = await resolveIssuanceRowId(id);

    if (!resolved) {
      return res.status(404).json({
        success: false,
        error: 'Security issuance not found'
      });
    }

    // Issue #1204: #876 added this check to updateSecurityIssuanceById and
    // deleteSecurityIssuanceById, the other two callers of
    // resolveIssuanceRowId in this file, and never reached the two
    // state-filing handlers — so any caller who knew an issuance id could
    // append a state filing to another company's SEC/state compliance record.
    //
    // Narrower than the usual missed-file version of this shape: same file,
    // same resolver, same local helper, two of four call sites. The resolver
    // already returns the record, so the companyId is in hand.
    if (!assertIssuanceOwnership(req, res, resolved.record)) {
      return undefined;
    }

    const currentFilings = resolved.record.stateFilings || [];
    const updatedFilings = [...currentFilings, stateFilingData];

    const result = await zerodbService.updateRows(
      TABLE_NAME,
      {
        filter: { row_id: resolved.row_id },
        update: { stateFilings: updatedFilings, updatedAt: new Date().toISOString() }
      }
    );

    const updatedIssuance = result.rows ? result.rows[0] : result;

    return res.status(200).json({
      success: true,
      data: updatedIssuance
    });
  } catch (error) {
    console.error('Error adding state filing:', error);
    return res.status(500).json({
      success: false,
      error: 'Error adding state filing'
    });
  }
};

/**
 * Update state filing
 */
const updateStateFiling = async (req, res) => {
  try {
    const { id, stateCode } = req.params;
    const updateData = req.body;

    // Get current issuance. Resolve to the real row_id first — these rows have
    // no top-level `id`, so writing by `{ id }` matched nothing (#829).
    const resolved = await resolveIssuanceRowId(id);

    if (!resolved) {
      return res.status(404).json({
        success: false,
        error: 'Security issuance not found'
      });
    }

    const issuance = resolved.record;

    // Issue #1204: authorize BEFORE looking for the named filing. Checking
    // ownership first is not only correctness — the filing-not-found 404
    // below would otherwise tell a cross-tenant caller which states another
    // company has filed in, which is exactly the enumeration channel #985
    // closed elsewhere by answering 404 uniformly.
    if (!assertIssuanceOwnership(req, res, issuance)) {
      return undefined;
    }

    // Find and update the state filing
    const stateFilings = issuance.stateFilings || [];
    const filingIndex = stateFilings.findIndex(
      f => f.stateCode === stateCode.toUpperCase()
    );

    if (filingIndex === -1) {
      return res.status(404).json({
        success: false,
        error: 'State filing not found'
      });
    }

    // Update filing
    stateFilings[filingIndex] = {
      ...stateFilings[filingIndex],
      ...updateData,
      stateCode: stateCode.toUpperCase()
    };

    // ZeroDB: Use direct update without MongoDB $set operator
    const result = await zerodbService.updateRows(
      TABLE_NAME,
      {
        filter: { row_id: resolved.row_id },
        update: { stateFilings, updatedAt: new Date().toISOString() }
      }
    );

    const updatedIssuance = result.rows ? result.rows[0] : result;

    return res.status(200).json({
      success: true,
      data: updatedIssuance
    });
  } catch (error) {
    console.error('Error updating state filing:', error);
    return res.status(500).json({
      success: false,
      error: 'Error updating state filing'
    });
  }
};

/**
 * Get state filing requirements
 */
const getStateFilingRequirements = async (req, res) => {
  try {
    const { exemptionType, states } = req.query;

    if (!exemptionType) {
      return res.status(400).json({
        success: false,
        error: 'exemptionType is required'
      });
    }

    const stateList = states ? states.split(',').map(s => s.trim().toUpperCase()) : [];
    const requirements = ComplianceTrackingService.getStateFilingRequirements(
      exemptionType,
      stateList
    );

    return res.status(200).json({
      success: true,
      data: {
        exemptionType,
        states: requirements
      }
    });
  } catch (error) {
    console.error('Error fetching state filing requirements:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Error fetching state filing requirements'
    });
  }
};

/**
 * Get upcoming deadlines
 */
const getUpcomingDeadlines = async (req, res) => {
  try {
    const { daysAhead = '30' } = req.query;

    // Issue #1230: same pure-override shape as getComplianceStatus — companyId
    // was required, so the handler looked guarded, and never compared. Missed
    // by #1006, which named only the two handlers above despite this file
    // carrying four instances of the same expression.
    const companyId = resolveReadCompanyId(req);

    if (!companyId) {
      return res.status(400).json({
        success: false,
        error: 'companyId is required'
      });
    }

    const days = parseInt(daysAhead, 10);
    const now = new Date();
    const futureDate = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

    const rawIssuances = await zerodbService.queryTable(TABLE_NAME, {
      filter: { companyId }
    });
    const issuances = filterRowsToCompany(unwrapRows(rawIssuances), companyId);

    const deadlines = [];

    issuances.forEach(issuance => {
      // Check federal deadline
      if (issuance.federalFilingStatus === 'pending' && issuance.federalFilingDeadline) {
        const deadline = new Date(issuance.federalFilingDeadline);
        if (deadline <= futureDate) {
          deadlines.push({
            issuanceId: issuance.issuanceId,
            type: 'federal',
            filingType: 'Form D',
            deadline: issuance.federalFilingDeadline,
            daysRemaining: Math.ceil((deadline - now) / (24 * 60 * 60 * 1000))
          });
        }
      }

      // Check state deadlines
      (issuance.stateFilings || []).forEach(filing => {
        if (filing.filingStatus === 'pending' && filing.filingDeadline) {
          const deadline = new Date(filing.filingDeadline);
          if (deadline <= futureDate) {
            deadlines.push({
              issuanceId: issuance.issuanceId,
              type: 'state',
              stateCode: filing.stateCode,
              filingType: 'State Notice',
              deadline: filing.filingDeadline,
              daysRemaining: Math.ceil((deadline - now) / (24 * 60 * 60 * 1000))
            });
          }
        }
      });
    });

    // Sort by deadline
    deadlines.sort((a, b) => new Date(a.deadline) - new Date(b.deadline));

    return res.status(200).json({
      success: true,
      data: {
        companyId,
        daysAhead: days,
        deadlines
      }
    });
  } catch (error) {
    console.error('Error fetching upcoming deadlines:', error);
    return res.status(500).json({
      success: false,
      error: 'Error fetching upcoming deadlines'
    });
  }
};

/**
 * Get issuances by exemption type
 */
const getByExemptionType = async (req, res) => {
  try {
    const { exemptionType } = req.query;

    if (!exemptionType) {
      return res.status(400).json({
        success: false,
        error: 'exemptionType is required'
      });
    }

    // Validate exemption type
    const exemptionError = validateExemptionType(exemptionType);
    if (exemptionError) {
      return res.status(400).json({ success: false, error: exemptionError });
    }

    // Issue #1230: the worst of the four — BOTH defects at once. A supplied
    // companyId was never compared, and an omitted one left the filter
    // constrained by `exemptionType` alone, returning every tenant's Reg D /
    // Rule 506(b) / 506(c) issuances in a single response. Exemption type is a
    // low-cardinality enum, so the omitted-param case is not a narrow slice —
    // it is most of the table.
    const companyId = resolveReadCompanyId(req);

    if (!companyId) {
      return res.status(200).json({ success: true, data: [], count: 0 });
    }

    const filter = { exemptionType, companyId };

    const rawIssuances = await zerodbService.queryTable(TABLE_NAME, { filter });
    const issuances = filterRowsToCompany(unwrapRows(rawIssuances), companyId);

    return res.status(200).json({
      success: true,
      data: issuances,
      count: issuances.length
    });
  } catch (error) {
    console.error('Error fetching issuances by exemption type:', error);
    return res.status(500).json({
      success: false,
      error: 'Error fetching issuances by exemption type'
    });
  }
};

module.exports = {
  createSecurityIssuance,
  getAllSecurityIssuances,
  getSecurityIssuanceById,
  updateSecurityIssuanceById,
  deleteSecurityIssuanceById,
  getComplianceStatus,
  getOverdueFilings,
  addStateFiling,
  updateStateFiling,
  getStateFilingRequirements,
  getUpcomingDeadlines,
  getByExemptionType
};
