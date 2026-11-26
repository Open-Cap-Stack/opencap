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
/**
 * Resolve an SPV by either id a route may carry: the business `SPVID`, or the
 * ZeroDB `row_id`. Returns null when neither matches.
 *
 * ONE resolver, shared by `verifySPVOwnership` and `resolveSPVForLPOrStaff`, so
 * the staff and LP branches cannot disagree about which record they are
 * deciding on — the #984 lesson applied to the lookup as well as the check.
 *
 * `findBySPVID` is the model's own named accessor and is exactly
 * `findOne({ SPVID })` (models/SPV.js:312). It is preferred, but this falls
 * back to the `findOne` spelling when a model (or a test double) does not
 * expose the named accessor. Both spellings are live in this codebase —
 * `controllers/SPV.js`'s `loadOwnedSPV` has always used `findOne` — and
 * tolerating either is not cosmetic: #1344 routed `getSPVById` through this
 * helper, and three existing suites whose SPV mock declares `findOne` but not
 * `findBySPVID` began returning 500 where they assert 403/404
 * (spvByIdOwnership, SPVController, spvFounderLedCreate). A boundary that
 * answers 500 instead of 403 is a boundary whose tests no longer check it.
 *
 * The `row_id` fallback stays UNCONDITIONAL, deliberately unlike
 * `loadOwnedSPV`, which guards it with an `isValidId` accepting only a bare
 * uuid or all-digits. Real SPV ids here are shaped
 * `spv_9a097271-4df9-4cf1-8efa-889fa7411a60` (production transcript at
 * controllers/SPV.js:82; fixture in spvUpdateCamelCase.test.js), and the
 * `spv_` prefix fails that regex — so adopting the guard would narrow the
 * lookup for every caller and 404 real rows reachable only by row_id, which is
 * #1142's failure mode. It is only made throw-safe: `Promise.resolve(...)`
 * tolerates a `findById` double that returns a non-promise, where a bare
 * `.catch()` raises a TypeError and surfaces as a 500 rather than the intended
 * 404.
 */
async function resolveSPVRecord(spvId) {
  let spv = typeof SPV.findBySPVID === 'function'
    ? await SPV.findBySPVID(spvId)
    : await SPV.findOne({ SPVID: spvId });
  if (!spv) {
    spv = await Promise.resolve(SPV.findById(spvId)).catch(() => null);
  }
  return spv || null;
}

async function verifySPVOwnership(req, res, spvId) {
  const spv = await resolveSPVRecord(spvId);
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

/**
 * Issue #892: resolve an SPV for a caller who may be EITHER the sponsor's staff
 * or one of the SPV's own LPs, and return the row filter appropriate to them.
 *
 * THE BUG THIS FIXES. An SPV's tenancy (`ParentCompanyID`) is the SPONSOR's
 * company. An LP is by definition at a *different* company — and a
 * self-registered investor has had no `companyId` at all since #851. So
 * `verifySPVOwnership`'s company comparison denies every legitimate LP, on
 * routes that exist specifically to serve them. #885 established the correct
 * carve-out on the `/investors/me` family and on `downloadDocument`; the three
 * older endpoints #892 names (`/documents`, `/timeline`, `/investors`) kept
 * calling `verifySPVOwnership` unconditionally and 403'd their own audience.
 *
 * THE CARVE-OUT KEYS ON PROVED MEMBERSHIP, NOT ON THE ROLE NAME. #892 suggested
 * skipping the company branch "when role === 'investor'", which would make a
 * self-asserted role claim a bypass of all tenancy on these routes. The gate is
 * `req.lpRecord` — set only by `requireLPMembership` after it has matched a real
 * `spv_investors` row for THIS spvId and this caller's userId/email. Role alone
 * proves nothing; a matched LP row proves exactly the scoping the company
 * comparison was trying and failing to re-derive.
 *
 * IT ALSO RETURNS THE FILTER, which is the second, independent half of #892.
 * These handlers each built their row filter from `req.user.companyId`:
 *
 *     const filter = companyId ? { companyId } : {};
 *
 * For an LP that yields `{}` — but the post-filter variants
 * (`events.filter(e => e.companyId === companyId)`) instead dropped every row,
 * so a fixed 403 would have become a permanent empty list reading as "this SPV
 * has no documents". And for a PLATFORM role it was worse than cosmetic:
 * `super_admin` passed the ownership check and was then narrowed to rows
 * carrying its own company, so a platform operator saw an empty timeline on
 * every SPV they did not themselves own. Returning one filter alongside the
 * resolution keeps the two decisions from drifting apart again.
 *
 * Both LP and platform callers get `{}` — the spvId is already the scope, and
 * it was established by LP membership or by platform role respectively.
 *
 * Returns { spv, filter, error }. When `error` is true the response has already
 * been sent and the caller must return immediately.
 *
 * @param {Object} req - express request, for req.user and req.lpRecord
 * @param {Object} res - express response, written to on refusal
 * @param {string} spvId - the SPVID or row id from the route
 */
async function resolveSPVForLPOrStaff(req, res, spvId) {
  // An LP proved by requireLPMembership is authorised by that membership.
  // Anything else — including an unproved `role: 'investor'` — goes through
  // the ordinary company check.
  const isProvedLP = req.user?.role === 'investor' && !!req.lpRecord;

  if (!isProvedLP) {
    const { spv, error } = await verifySPVOwnership(req, res, spvId);
    if (error) return { spv: null, filter: null, error: true };

    // A platform role crossed the company boundary legitimately; narrowing its
    // rows to its own company would undo that and return nothing.
    const filter = isPlatformRole(req.user?.role)
      ? {}
      : { companyId: req.user.companyId };
    return { spv, filter, error: false };
  }

  // LP path: membership is the scope, so resolve the SPV without comparing
  // companies. Still 404 on an absent SPV — requireLPMembership matched an LP
  // row by spvId, which does not guarantee the SPV row itself still exists.
  //
  // Through the SAME resolveSPVRecord the staff branch above uses (#1344), so
  // the two branches of this function cannot resolve the same id to different
  // records.
  const spv = await resolveSPVRecord(spvId);
  if (!spv) {
    res.status(404).json({ message: 'SPV not found' });
    return { spv: null, filter: null, error: true };
  }

  return { spv, filter: {}, error: false };
}

/**
 * Apply a filter returned by resolveSPVForLPOrStaff to rows already fetched.
 *
 * Some callers can push the filter into the query (`findBySPV(spvId, filter)`);
 * the timeline cannot, because it passes `{ limit }` instead. An empty filter
 * means "no further narrowing" — NOT "match rows whose companyId is undefined",
 * which is the #1033 trap that made these post-filters drop everything.
 */
function applyCompanyFilter(rows, filter) {
  const companyId = filter && filter.companyId;
  if (!companyId) return rows || [];
  return (rows || []).filter((r) => String(r?.companyId) === String(companyId));
}

module.exports = {
  requireLPMembership,
  verifySPVOwnership,
  resolveSPVForLPOrStaff,
  applyCompanyFilter,
};
