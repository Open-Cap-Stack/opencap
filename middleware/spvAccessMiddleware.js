/**
 * SPV Access Middleware
 * Issue #271: Add Investor Role Access to SPV Backend API Routes
 *
 * Provides LP membership verification for investor-role users accessing
 * SPV resources. Non-investor roles bypass this check — they are governed
 * by hasRole() upstream.
 */

const SPVInvestor = require('../models/SPVInvestor');
const SPV = require('../models/SPV');
const { isPlatformRole, resourceCompanyId } = require('./companyScope');

/**
 * Middleware that verifies an investor-role user is an LP in the requested SPV.
 *
 * Non-investor roles pass through immediately (they already cleared hasRole).
 * For investors, the middleware queries the spv_investors table by spvId and
 * the user's userId or email. If no matching LP record is found, 403 is returned.
 *
 * On success, attaches the LP record to `req.lpRecord` for downstream handlers.
 */
async function requireLPMembership(req, res, next) {
  try {
    const userRole = req.user?.role;

    // Non-investor roles skip this check — they access via hasRole already
    if (userRole !== 'investor') {
      return next();
    }

    const spvId = req.params.id;
    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    const userId = req.user?.userId || req.user?.id || req.user?._id;
    const email = req.user?.email;

    if (!userId && !email) {
      return res.status(403).json({ message: 'Access denied: Unable to identify investor' });
    }

    // Query for LP records matching this investor in this SPV.
    // Check by userId first, then fall back to email.
    let lpRecords = [];

    if (userId) {
      lpRecords = await SPVInvestor.find({ spvId, userId });
    }

    if ((!lpRecords || lpRecords.length === 0) && email) {
      lpRecords = await SPVInvestor.find({ spvId, email });
    }

    if (!lpRecords || lpRecords.length === 0) {
      return res.status(403).json({ message: 'Access denied: You are not an LP in this SPV' });
    }

    // Attach the LP record for downstream use
    req.lpRecord = lpRecords[0];
    next();
  } catch (error) {
    console.error('LP membership check error:', error.message);
    return res.status(500).json({ message: 'Failed to verify LP membership', error: error.message });
  }
}

/**
 * Issue #915: resolve an SPV by its id and confirm the caller may act on it.
 *
 * THE BUG THIS REPLACES. Three controllers — SPVDocument.js, SPVTimeline.js and
 * SPVInvestor.js — each carried their own `verifySPVOwnership` whose tenancy
 * check was gated like this:
 *
 *     if (req.user && req.user.role !== 'admin' && req.user.role !== 'super_admin') {
 *       // ... the only company comparison in the function
 *     }
 *
 * So the company comparison was SKIPPED ENTIRELY for `admin`. Since #1007/#1008
 * `admin` is company-scoped, not platform-wide, which means any company's own
 * admin could read, upload to, and delete documents on, and read the timeline
 * and investor list of, every other company's SPVs. The SPVDocument and
 * SPVTimeline copies were byte-identical; SPVInvestor's was a variant.
 *
 * `isPlatformRole` is the correct test — `super_admin` only — and it normalises
 * casing, which a role read from a DB user record does not guarantee (#1007).
 *
 * TENANCY IS READ VIA resourceCompanyId, NOT `ParentCompanyID || companyId`.
 * SPVs carry tenancy under `ParentCompanyID`, which is precisely why #970 added
 * it to the alias list; hand-rolling the two-field fallback is how a third
 * spelling gets missed later. A row with no resolvable tenancy under ANY alias
 * is denied rather than treated as ownerless (#970).
 *
 * THE isCreator FALLBACK IS DELIBERATELY NOT CARRIED OVER. SPVInvestor's copy
 * additionally allowed access when `spv.createdBy === req.user.userId`. That is
 * a per-record grant with no company term, which is the third cross-tenant path
 * #1087 identified in checkDocumentAccess: a creator whose own company later
 * changes, or an SPV created on another company's behalf, carries access across
 * the boundary. Any legitimate need for it should be a company-scoped rule, not
 * a bypass of one.
 *
 * Returns { spv, error }. When `error` is true the response has already been
 * sent (404 for absent, 403 for another company's) and the caller must return.
 *
 * @param {Object} req - express request, for req.user
 * @param {Object} res - express response, written to on refusal
 * @param {string} spvId - the SPVID or row id from the route
 */
async function verifySPVOwnership(req, res, spvId) {
  // `findBySPVID` is the model's own named accessor for this lookup and is
  // exactly `findOne({ SPVID })` (models/SPV.js:289). Using the named method
  // rather than hand-rolling the filter keeps the three callers on one
  // documented entry point — two of the copies this replaces reached past it
  // to `findOne` directly, which is how a lookup rule drifts from its model.
  let spv = await SPV.findBySPVID(spvId);
  if (!spv) {
    spv = await SPV.findById(spvId).catch(() => null);
  }
  if (!spv) {
    res.status(404).json({ message: 'SPV not found' });
    return { spv: null, error: true };
  }

  // Only platform roles cross companies.
  if (!isPlatformRole(req.user?.role)) {
    const userCompany = req.user?.companyId;
    const spvCompany = resourceCompanyId(spv);
    if (!userCompany || !spvCompany || String(spvCompany) !== String(userCompany)) {
      res.status(403).json({ message: 'Access denied' });
      return { spv: null, error: true };
    }
  }

  return { spv, error: false };
}

module.exports = { requireLPMembership, verifySPVOwnership };
