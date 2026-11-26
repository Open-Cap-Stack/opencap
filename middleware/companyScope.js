'use strict';

/**
 * Middleware that enforces company-scoped resource access.
 * Adds req.companyId from the authenticated user and provides
 * helpers for controllers to validate resource ownership.
 */

/**
 * Middleware: ensures req.user.companyId is present.
 * Attaches req.companyId for convenience.
 */
const requireCompanyScope = (req, res, next) => {
  if (!req.user?.companyId) {
    return res.status(403).json({ message: 'No company scope — access denied' });
  }
  req.companyId = req.user.companyId;
  return next();
};

const ADMIN_ROLES = new Set(['admin', 'superadmin', 'super_admin']);

/**
 * Issue #970: alternate field names that carry a row's tenancy.
 *
 * The old rule — reject only when `resource.companyId` is truthy and differs —
 * granted access to ANY caller, at ANY company, for any row whose `companyId`
 * was unset. That was assumed to mean "belongs to no tenant". Querying
 * production showed the opposite: such rows are not tenant-less, they carry
 * their tenancy under a DIFFERENT field name.
 *
 * Of 710 rows sampled across the 16 tables these callers fetch, 48 had no
 * `companyId` — and almost all of them were attributable:
 *
 *     data_rooms  -> ownerCompany      (36 rows, 19 of them spacetime-industries,
 *                                       a real paying customer)
 *     spvs        -> ParentCompanyID   (8 rows, incl. ainative-studio-team)
 *
 * So "no companyId" was never a safe synonym for "public". Checking these
 * aliases converts 44 of those 48 rows from universally readable into correctly
 * scoped, without a backfill and without breaking their real owners' access.
 *
 * Ordered most-specific first. `ParentCompanyID` is the SPV spelling; the rest
 * are the spellings found in the tables above.
 */
const COMPANY_ID_ALIASES = [
  'companyId',
  'company_id',
  'ownerCompany',
  'ownerCompanyId',
  'ParentCompanyID',
  'parentCompanyId',
];

/**
 * Read a resource's effective tenancy, trying each known spelling.
 * Returns the first non-empty value, or null when the row genuinely carries no
 * tenancy under any known field.
 */
const resourceCompanyId = (resource) => {
  if (!resource || typeof resource !== 'object') return null;
  for (const key of COMPANY_ID_ALIASES) {
    const value = resource[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
};

/**
 * Validates that a fetched resource belongs to the requesting user's company.
 * Returns false and sends 403/404 if it does not.
 *
 * Issue #970: a resource whose tenancy cannot be determined under ANY known
 * field is now DENIED to non-admins rather than allowed. The previous
 * allow-on-null behaviour was the "null matches everything" bug class already
 * fixed ad-hoc at the list level in #845/#846/#848/#849, baked into the shared
 * single-record gate those same fixes rely on.
 *
 * Denying is safe here because the alias lookup above resolves the tenancy of
 * 44 of the 48 real null-companyId rows found in production. The handful that
 * remain carry no tenancy field at all (3 spv_assets, 1 activity — all of them
 * test artifacts), so denying them to non-admins costs no real access while
 * closing the hole. Admins still reach everything, which is the escape hatch
 * for any legacy row that genuinely needs recovering.
 *
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @param {Object|null} resource - The fetched resource to validate
 * @returns {boolean} true if access is allowed, false if a 403/404 was sent
 */
const assertCompanyOwnership = (req, res, resource) => {
  if (!resource) {
    res.status(404).json({ error: 'Resource not found' });
    return false;
  }
  // Admin roles have platform-wide access and bypass the company scope check
  if (ADMIN_ROLES.has(req.user?.role)) {
    return true;
  }

  const owner = resourceCompanyId(resource);

  // Issue #970: deny by default when tenancy is indeterminable. Previously this
  // fell through to `return true`, so an unattributable row was readable and
  // writable by every authenticated caller regardless of their own company.
  if (!owner) {
    res.status(403).json({ error: 'Access denied: resource has no company scope' });
    return false;
  }

  if (owner !== req.user?.companyId) {
    res.status(403).json({ error: 'Access denied: resource belongs to another company' });
    return false;
  }

  return true;
};

/**
 * Validates that a resource belongs to the requesting user (for employee self-service).
 * Returns false and sends 403 if mismatch.
 * Only enforces when resource[userIdField] is set and differs from req.user.userId.
 *
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @param {Object|null} resource - The fetched resource to validate
 * @param {string} userIdField - The field name on the resource containing the owner's userId
 * @returns {boolean} true if access is allowed, false if a 403/404 was sent
 */
const assertUserOwnership = (req, res, resource, userIdField = 'userId') => {
  if (!resource) {
    res.status(404).json({ error: 'Resource not found' });
    return false;
  }
  if (resource[userIdField] && resource[userIdField] !== req.user?.userId) {
    res.status(403).json({ error: 'Access denied: resource belongs to another user' });
    return false;
  }
  return true;
};

/**
 * Resolves the target companyId for create/write operations.
 * Admin/super_admin users can specify a companyId in the request body to
 * target a different company (multi-company management, MCP operations).
 * Regular users always get their JWT companyId enforced.
 *
 * @param {Object} req - Express request
 * @returns {string|null} The resolved companyId
 */
const resolveTargetCompanyId = (req) => {
  const userRole = (req.user?.role || '').toLowerCase();
  const isAdmin = ADMIN_ROLES.has(userRole);

  // Admins can specify a target company in body or query
  if (isAdmin) {
    return req.body?.companyId || req.query?.companyId || req.user?.companyId || null;
  }

  // Regular users: always use JWT companyId (prevents spoofing)
  return req.user?.companyId || null;
};

const enforceCompanyScope = (req, res, next) => {
  if (!req.user) {
    return next();
  }

  const resolved = resolveTargetCompanyId(req);

  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
    if (req.body && typeof req.body === 'object') {
      req.body.companyId = resolved;
    }
  }

  if (req.method === 'GET' || req.method === 'DELETE') {
    if (req.query && req.query.companyId) {
      req.query.companyId = resolved;
    }
  }

  req.resolvedCompanyId = resolved;
  return next();
};

module.exports = { requireCompanyScope, assertCompanyOwnership, assertUserOwnership, resolveTargetCompanyId, enforceCompanyScope };
