const express = require('express');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const ComplianceCheck = require('../../models/ComplianceCheck');
const SPV = require('../../models/SPV');
const {
  isCompanyScopeSatisfied,
  isPlatformRole,
} = require('../../middleware/companyScope');
const router = express.Router();

// Issue #1012: every route in this file was gated only by `hasRole`, with no
// company-ownership check of any kind — not even a flawed one. `manager` and
// `service_provider` are ordinary company-scoped roles, and since #1007/#1008
// so is `admin`, so any regular tenant user had full cross-tenant read, write
// and DELETE over every company's compliance checks.
//
// THE ISSUE'S SUGGESTED FIX WOULD NOT HAVE WORKED. It proposes filtering on
// `req.user.companyId`, but models/ComplianceCheck.js has NO companyId field
// (schema: CheckID, SPVID, RegulationType, Status, Details, Timestamp,
// LastCheckedBy). Tenancy reaches a compliance check only through its SPV, so
// filtering on a field that does not exist would have matched everything
// (#1033) while looking like a fix. Checked the schema before implementing,
// rather than applying the suggestion mechanically.
//
// Resolution goes through the shared companyScope helpers rather than a local
// copy. controllers/SPVDocument.js, SPVInvestor.js and two siblings each carry
// their own verifySPVOwnership, and those copies still read
// `role !== 'admin' && role !== 'super_admin'` — i.e. they never received the
// #1007/#1008 narrowing and still treat a company-scoped `admin` as
// platform-wide. Adding a fifth copy is exactly the drift #1148 is open about.

/**
 * Issue #1114, live in this file: accept the id shapes this platform really
 * uses for a compliance check.
 *
 * `isValidObjectId` (utils/inputSanitizer) admits only a UUID v4, a 24-hex
 * Mongo ObjectId, or `prefix_uuid`. The model's OWN validator requires
 * `/^[A-Z0-9-]+$/` — uppercase letters, digits, hyphens — so a real CheckID
 * like `CHECK-001` or `SOX-2026-Q1` matched none of the three and every by-id
 * route answered 400 for a legitimate id. Confirmed by EXECUTING the predicate
 * rather than reading it:
 *
 *   isValidObjectId('CHECK-001')   -> false
 *   isValidObjectId('SOX-2026-Q1') -> false
 *   isValidObjectId('CHK-ABC-123') -> false
 *
 * Both shapes are accepted below, because databaseAdapter.findById resolves
 * either a business id or a row_id (a UUID) — narrowing to the CheckID format
 * alone would break lookups by row_id.
 *
 * Deliberately a tight allowlist — no slashes, dots, spaces, quotes or
 * wildcards — so the traversal and injection shapes the original guard was
 * reaching for are still refused, and length-capped so a pathological id
 * cannot be used to probe the store.
 */
const CHECK_ID_FORMAT = /^[A-Z0-9-]{1,64}$/;
const ROW_ID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isSafeCheckId(id) {
  if (!id || typeof id !== 'string') return false;
  return CHECK_ID_FORMAT.test(id) || ROW_ID_FORMAT.test(id);
}

/**
 * Resolve the company that owns a compliance check, via its SPV.
 *
 * Returns null when the SPV cannot be found, which is treated as DENIED for a
 * company-scoped caller rather than allowed — #970's rule: tenancy that cannot
 * be established is refused, because "no owner" is not a synonym for "public".
 */
async function ownerCompanyOf(check) {
  if (!check?.SPVID) return null;

  let spv = await SPV.findOne({ SPVID: check.SPVID }).catch(() => null);
  if (!spv) {
    spv = await SPV.findById(check.SPVID).catch(() => null);
  }
  return spv || null;
}

/**
 * True when the caller may act on this compliance check.
 *
 * Delegates the comparison to isCompanyScopeSatisfied, which reads any of the
 * COMPANY_ID_ALIASES — the SPV spelling is `ParentCompanyID` (required) with
 * `companyId` also present, and that alias list is precisely why #970 added it.
 */
async function callerOwnsCheck(req, check) {
  if (isPlatformRole(req.user?.role)) return true;
  if (!req.user?.companyId) return false;

  const spv = await ownerCompanyOf(check);
  return isCompanyScopeSatisfied(spv, req.user);
}

/**
 * Filter a list of compliance checks down to the caller's own company.
 *
 * Resolves each distinct SPVID once rather than per row. Post-filtering in JS
 * rather than pushing a dotted filter into the store follows #1259's choice for
 * the audit trail and sidesteps #979 (ZeroDB read filters substring-match, so a
 * company id that is a prefix of another's could over-match).
 */
async function scopeChecks(req, checks) {
  if (isPlatformRole(req.user?.role)) return checks;
  if (!req.user?.companyId) return [];

  const allowed = new Map();
  const out = [];
  for (const check of checks) {
    const key = check?.SPVID;
    if (!key) continue; // #970: unattributable row is denied, not shown
    if (!allowed.has(key)) {
      const spv = await ownerCompanyOf(check);
      allowed.set(key, isCompanyScopeSatisfied(spv, req.user));
    }
    if (allowed.get(key)) out.push(check);
  }
  return out;
}

// Apply authentication middleware to all routes
router.use(authenticateToken);

// Create a new compliance check
router.post('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const { CheckID } = req.body;

    if (!CheckID) {
      return res.status(400).json({
        message: 'Failed to create compliance check',
        error: 'CheckID is required'
      });
    }

    // Check for existing compliance check
    const existingCheck = await ComplianceCheck.findOne({ CheckID });
    if (existingCheck) {
      return res.status(400).json({
        message: 'A compliance check with this CheckID already exists'
      });
    }

    // Issue #1012: create was unscoped too — not named in the issue, found by
    // reading the file (#1187). A caller could file a compliance record
    // against ANOTHER company's SPV: a forged regulatory finding on someone
    // else's entity, which is worse than a read leak because it becomes part
    // of their compliance posture. Since reads are now scoped via the SPV, the
    // planted record would also be invisible to its author.
    if (!req.body?.SPVID) {
      return res.status(400).json({
        message: 'Failed to create compliance check',
        error: 'SPVID is required'
      });
    }
    if (!(await callerOwnsCheck(req, { SPVID: req.body.SPVID }))) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const savedCheck = await ComplianceCheck.create(req.body);
    
    res.status(201).json(savedCheck);
  } catch (error) {
    console.error('Create compliance check error:', error);

    // Handle validation errors
    if (error.name === 'ValidationError') {
      return res.status(400).json({
        message: 'Failed to create compliance check',
        error: error.message
      });
    }
    
    // Handle duplicate key errors
    if (error.code === 11000) {
      return res.status(400).json({
        message: 'A compliance check with this CheckID already exists'
      });
    }

    // Handle other errors
    res.status(500).json({
      message: 'Failed to create compliance check',
      error: error.message
    });
  }
});

// Get all compliance checks
router.get('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    // Issue #1012: was `find({})` with no filter at all — every company's
    // compliance checks, platform-wide, to any of five roles.
    const checks = await ComplianceCheck.find({}, { sort: { Timestamp: -1 } });
    res.status(200).json({
      success: true,
      complianceChecks: await scopeChecks(req, checks),
    });
  } catch (error) {
    console.error('Database error occurred while fetching compliance checks:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch compliance checks',
      error: error.message,
    });
  }
});

// Add a route to find non-compliant checks - MOVED BEFORE :id ROUTES TO PREVENT ROUTE MATCHING ISSUES
router.get('/non-compliant', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    // Issue #1012: same unfiltered read. Arguably the more sensitive of the
    // two, since it returns precisely the failing regulatory checks.
    const nonCompliantChecks = await ComplianceCheck.findNonCompliant();
    res.status(200).json({ complianceChecks: await scopeChecks(req, nonCompliantChecks) });
  } catch (error) {
    console.error('Fetch non-compliant checks error:', error);
    res.status(500).json({
      message: 'Failed to retrieve non-compliant checks',
      error: error.message
    });
  }
});

// Get compliance check by ID - New Endpoint
router.get('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #1114 (live here): isValidObjectId accepts only a UUID, a 24-hex
    // Mongo ObjectId, or a `prefix_uuid`. It REJECTS every CheckID this
    // platform actually generates — the model's own validator requires
    // uppercase letters, digits and hyphens (e.g. `CHECK-001`, `SOX-2026-Q1`),
    // which matches none of those three shapes. Verified by running the
    // predicate rather than reading it. So these three endpoints answered 400
    // for legitimate ids, and the guard protected nothing it was meant to.
    // Replaced with a shape check that admits the real id formats and still
    // rejects the traversal/injection shapes the original was reaching for.
    if (!isSafeCheckId(id)) {
      return res.status(400).json({
        message: 'Invalid compliance check ID format'
      });
    }

    const complianceCheck = await ComplianceCheck.findById(id);
    if (!complianceCheck) {
      return res.status(404).json({
        message: 'Compliance check not found'
      });
    }

    // Issue #1012: no ownership check existed. 404 rather than 403 so a
    // cross-company id is indistinguishable from a nonexistent one — a
    // compliance check's EXISTENCE for a named SPV is itself a disclosure
    // (#1037's reasoning for tax documents).
    if (!(await callerOwnsCheck(req, complianceCheck))) {
      return res.status(404).json({
        message: 'Compliance check not found'
      });
    }

    res.status(200).json(complianceCheck);
  } catch (error) {
    console.error('Get compliance check by ID error:', error);
    res.status(500).json({
      message: 'Failed to retrieve compliance check',
      error: error.message
    });
  }
});

// Update compliance check by ID - New Endpoint
router.put('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #1114: was isValidObjectId, which rejects every real CheckID. See
    // isSafeCheckId above.
    if (!isSafeCheckId(id)) {
      return res.status(400).json({
        message: 'Invalid compliance check ID format'
      });
    }

    // Check if compliance check exists
    const existingCheck = await ComplianceCheck.findById(id);
    if (!existingCheck) {
      return res.status(404).json({
        message: 'Compliance check not found'
      });
    }

    // Issue #1012: no ownership check — any of five roles could rewrite any
    // company's regulatory Status/Details, e.g. flip a competitor's SPV to
    // 'Non-Compliant' or quietly mark their own failing check as compliant.
    if (!(await callerOwnsCheck(req, existingCheck))) {
      return res.status(404).json({
        message: 'Compliance check not found'
      });
    }

    // Issue #1012: SPVID is the ONLY field carrying this record's tenancy, so
    // letting the body change it is the reassignment hole (#1161/#1162/#1168/
    // #1170/#1174) — a caller could move their own check onto another
    // company's SPV, and after the move every later ownership comparison
    // agrees they own it. Pinned to the stored value for everyone but platform
    // roles, for whom re-parenting is a legitimate operator action.
    if (!isPlatformRole(req.user?.role)) {
      delete req.body.SPVID;
    } else if (req.body.SPVID && req.body.SPVID !== existingCheck.SPVID) {
      if (!(await callerOwnsCheck(req, { SPVID: req.body.SPVID }))) {
        return res.status(403).json({ message: 'Access denied' });
      }
    }

    // Allow updating certain fields but prevent updating CheckID
    if (req.body.CheckID && req.body.CheckID !== existingCheck.CheckID) {
      return res.status(400).json({
        message: 'CheckID cannot be modified'
      });
    }

    try {
      // Update the document with validation
      const updatedCheck = await ComplianceCheck.findByIdAndUpdate(
        id,
        req.body,
        { new: true, runValidators: true }
      );
      
      res.status(200).json(updatedCheck);
    } catch (validationError) {
      // Handle validation errors
      if (validationError.name === 'ValidationError') {
        return res.status(400).json({
          message: 'Validation failed',
          error: validationError.message
        });
      }
      throw validationError; // Rethrow if it's not a validation error
    }
  } catch (error) {
    console.error('Update compliance check error:', error);
    res.status(500).json({
      message: 'Failed to update compliance check',
      error: error.message
    });
  }
});

// Delete a compliance check
router.delete('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #1114: was isValidObjectId, which rejects every real CheckID. See
    // isSafeCheckId above.
    if (!isSafeCheckId(id)) {
      return res.status(400).json({
        message: 'Invalid compliance check ID format'
      });
    }

    // Issue #1012: this DELETED first and asked nothing. Fetch-and-check
    // must happen BEFORE the destructive call — a guard placed after the
    // delete would report 403 on a row it had already destroyed.
    const existingCheck = await ComplianceCheck.findById(id);
    if (!existingCheck || !(await callerOwnsCheck(req, existingCheck))) {
      return res.status(404).json({
        message: 'Compliance check not found'
      });
    }

    const deletedCheck = await ComplianceCheck.findByIdAndDelete(id);
    if (!deletedCheck) {
      return res.status(404).json({
        message: 'Compliance check not found'
      });
    }

    res.status(200).json({
      message: 'Compliance check deleted',
      deletedCheck
    });
  } catch (error) {
    console.error('Delete compliance check error:', error);
    res.status(500).json({
      message: 'Failed to delete compliance check',
      error: error.message
    });
  }
});

module.exports = router;