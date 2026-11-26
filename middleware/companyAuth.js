/**
 * Company-Scope Authorization Middleware
 * T0-4: Ensures users can only access data belonging to their own company.
 *
 * Verifies that a companyId supplied in the request matches the authenticated
 * user's companyId from the JWT.
 *
 * ============================================================================
 * ISSUE #1050 — READ THIS BEFORE CITING THIS MIDDLEWARE AS MITIGATION
 * ============================================================================
 *
 * THIS GATE DOES NOT SEE PATH PARAMS when mounted globally — which is how
 * app.js mounts it: `app.use('/api/v1', verifyCompanyAccess())`.
 *
 * At the point an `app.use(path, mw)` callback runs, Express has not yet
 * matched the specific route, so `req.params` is EMPTY for any `:companyId`
 * declared inside a nested sub-router. Measured, not inferred:
 *
 *     req.params AT GLOBAL MIDDLEWARE : {}
 *     req.params AT ROUTE HANDLER     : {"companyId":"VICTIM-CO"}
 *
 * `extractRequestCompanyId` therefore returns null for those routes and the
 * mismatch check below never executes. This is Express's design, not a defect
 * here, and it CANNOT be fixed from the global mount — per-route or
 * per-router placement is required.
 *
 * Actual coverage when mounted globally:
 *
 *     req.body.<alias>     ->  YES
 *     req.query.<alias>    ->  YES
 *     req.params.companyId ->  NO   (nested sub-router: invisible)
 *
 * Two agents independently concluded this gate mitigated the `:companyId`
 * IDOR in #1016/#1019 and nearly had both de-prioritised. The reasoning was
 * superficially sound, so guard against repeating it:
 *
 *   - The route 401s unauthenticated. True, but that is `authenticateToken`,
 *     which runs before param matching. AN UNAUTHENTICATED PROBE CANNOT
 *     DISTINGUISH "company-scoped" FROM "merely requires a token", which is
 *     exactly the distinction at issue.
 *   - This function reads `req.params`, so it LOOKS covered. The read is real;
 *     the object is empty at the time it runs under the global mount. It is
 *     kept for the per-route mounting case, where params ARE populated.
 *   - Testing with a body or query companyId shows the gate working, which
 *     reinforces the wrong conclusion.
 *
 * A `:companyId` route is protected only by whatever its own controller does.
 * The boundary is pinned in tests/security/verifyCompanyAccessCoverage.test.js
 * so it stays a checked property rather than folklore.
 * ============================================================================
 */

const logger = require('../utils/logger');
const { PLATFORM_ROLES, COMPANY_ID_ALIASES } = require('./companyScope');

/**
 * Extract a request-supplied companyId, under any spelling the rest of the
 * system treats as tenancy.
 *
 * Issue #1050 axis 2: this matched the literal key `companyId` only, while
 * `resourceCompanyId` has read six spellings since #970 and
 * `stripTenancyFields`/`resolveTargetCompanyId` cover all of them since
 * #999/#1001. So a payload naming its tenancy `company_id` or
 * `ownerCompanyId` passed this gate completely untested — the same asymmetry
 * #1001 fixed on the write-side resolver, still live here. Sharing
 * COMPANY_ID_ALIASES rather than restating the list, so the two halves cannot
 * drift apart again (the #1007/#1008 and #984 lesson).
 *
 * `req.params` is still consulted, and still matters, for routers that mount
 * this middleware per-route — see the #1050 note above for why it is empty
 * under the global mount.
 *
 * @param {Object} req - Express request
 * @returns {string|null} The companyId found in the request
 */
function extractRequestCompanyId(req) {
    for (const source of [req.body, req.params, req.query]) {
        if (!source || typeof source !== 'object') continue;
        for (const alias of COMPANY_ID_ALIASES) {
            const value = source[alias];
            if (value !== undefined && value !== null && value !== '') return value;
        }
    }
    return null;
}

/**
 * Middleware to verify the requesting user belongs to the company they're accessing.
 *
 * Behavior:
 * - If no companyId in request, auto-inject user's companyId into req.query
 * - If companyId in request doesn't match user's companyId, return 403
 * - Admin users bypass the check
 * - If user has no companyId (new user), allow read-only (GET) but block mutations
 *
 * @param {Object} options - Configuration options
 * @param {boolean} options.allowMissing - If true, don't block when no companyId in request
 * @param {boolean} options.injectCompanyId - If true, auto-inject user's companyId into req.query
 * @returns {Function} Express middleware function
 */
function verifyCompanyAccess(options = {}) {
    const { allowMissing = false, injectCompanyId = true } = options;

    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: 'Authentication required' });
        }

        // Issue #1007/#1008: this used to read "Admin users bypass company
        // scope check" and exempted plain `admin` as well. That comment stated
        // the intent accurately and the intent was wrong: `admin` is a
        // per-company role in this product, since rbacMiddleware reserves
        // `platform:manage_tenants` to super_admin alone. Only platform roles
        // bypass company scope now.
        //
        // This middleware is the broadest of the three sites corrected, because
        // it gates by request-supplied companyId across every route it is
        // mounted on — so a plain admin bypassing it bypassed tenancy
        // everywhere it applies, not just on one resource.
        if (PLATFORM_ROLES.has(String(req.user.role || '').toLowerCase())) {
            return next();
        }

        const userCompanyId = req.user.companyId;
        const requestCompanyId = extractRequestCompanyId(req);

        // If request specifies a companyId, verify it matches the user's
        if (requestCompanyId && userCompanyId) {
            if (requestCompanyId !== userCompanyId) {
                logger.warn(`[CompanyAuth] Access denied: user ${req.user.userId} (company: ${userCompanyId}) attempted to access company ${requestCompanyId}`);
                return res.status(403).json({
                    error: 'Access denied: you do not have permission to access this company\'s data'
                });
            }
        }

        // If no companyId in request and user has one, auto-inject it
        if (!requestCompanyId && userCompanyId && injectCompanyId) {
            if (!req.query) req.query = {};
            req.query.companyId = userCompanyId;
        }

        // If user has no companyId and request has none, allow if configured
        if (!requestCompanyId && !userCompanyId && !allowMissing) {
            // Allow GET requests (read) but block mutations for users without company
            if (req.method !== 'GET') {
                return res.status(403).json({
                    error: 'Company association required to perform this action'
                });
            }
        }

        next();
    };
}

module.exports = {
    verifyCompanyAccess,
    extractRequestCompanyId
};
