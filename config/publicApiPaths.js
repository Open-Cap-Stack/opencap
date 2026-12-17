'use strict';

/**
 * The single source of truth for which /api/v1 paths bypass the global gates.
 * Issue #1563.
 *
 * ## The bug this exists to stop recurring
 *
 * `app.js` has three global `/api/v1` middleware gates — `authenticateToken`,
 * `verifyCompanyAccess`, `enforceCompanyScope` — and each carried its own
 * hardcoded `skipPaths` literal. All three listed `/employees/accept-invite`.
 * NONE listed `/service-providers/accept-invite`, even though
 * `routes/v1/serviceProviderRoutes.js` declares that route public, in a comment
 * that says so explicitly.
 *
 * The result was a LIVE PRODUCTION OUTAGE, not a hardening gap: every invited
 * service provider got a 401 and could never set their password, so Phase 4
 * onboarding was dead on arrival. Confirmed against opencapstack.com.
 *
 * Three copies of one list is #984's drift shape. A route's author declares it
 * public in their router and has no reason to know that three unrelated arrays
 * in app.js also have to be edited — and nothing failed when they weren't.
 *
 * ## Why TWO lists and not one
 *
 * The three literals were NOT identical, and the difference is deliberate:
 * `/companies` appeared in the two company-scope lists but not the auth one.
 * A user creating their first company is authenticated but has no companyId
 * yet, so company-scope must stand down while authentication must not
 * (commit eef2ffc8, "allow company creation for new users without companyId").
 *
 * Collapsing all three into one flat constant would therefore have made
 * `POST /api/v1/companies` either unauthenticated or unusable, depending on
 * which list won. Measured before consolidating rather than assumed — the
 * asymmetry is load-bearing.
 *
 * So:
 *   UNAUTHENTICATED_PATHS — no token required at all. The invite token, signing
 *     token or webhook signature IS the credential.
 *   COMPANY_SCOPE_EXEMPT_PATHS — the above, PLUS authenticated paths where a
 *     caller legitimately has no company yet.
 *
 * ## Adding a public route
 *
 * Add it here. `tests/security/publicApiPathsCoverage.test.js` asserts that
 * every route a router declares without `authenticateToken` is listed, so a
 * new public route that is forgotten here FAILS A TEST rather than returning
 * 401 in production.
 */

/**
 * Paths served with no authentication.
 *
 * Matched by `String.prototype.startsWith` against `req.path` (the path AFTER
 * the `/api/v1` mount), so `/auth` covers `/auth/login`, `/auth/register` and
 * so on. That prefix semantics is why entries are deliberately specific where
 * being broad would expose siblings: `/employees/accept-invite` rather than
 * `/employees`, and `/digital-signatures/public` rather than
 * `/digital-signatures`.
 */
const UNAUTHENTICATED_PATHS = Object.freeze([
  '/auth',
  '/health',
  '/agents',
  '/exports',
  '/mcp',
  '/plugin',
  '/webhooks',
  '/reconstruct',
  '/readiness',
  '/connect',
  // The invite token is the credential — see controllers/employeeInviteController
  // and services/inviteRedemptionService (#1546).
  '/employees/accept-invite',
  // #1563: the omission that caused the outage. Declared public in
  // routes/v1/serviceProviderRoutes.js:33 since Phase 4, and gated by the same
  // single-use token redemption as the employee endpoint.
  '/service-providers/accept-invite',
  '/billing/plans',
  '/billing/webhook',
  '/newsletter',
  '/support',
  '/spv/join',
  '/digital-signatures/public',
  // #2242: GET /api/v1/terms/current must be readable with no token — a visitor
  // needs the current terms_version before they have an account to authenticate
  // with. Only this public router mounts under /terms; the authenticated accept
  // endpoint lives under /auth (/auth/me/terms/accept) and keeps its own
  // authenticateToken.
  '/terms',
  // opencap-frontend#530: Intuit's OAuth redirect lands here as a plain
  // cross-site GET from the end user's browser — it carries no Authorization
  // header and no session of ours (this app keeps its session in
  // localStorage, not a cookie), so there is no token for this global gate to
  // find even in principle. routes/v1/quickbooksRoutes.js already mounts
  // /callback ahead of its own router.use(authenticateToken) for the same
  // reason, but THIS global gate runs first, in app.js, before any router is
  // reached — fixing only the router left this one still answering 401
  // first. The signed, HMAC-verified OAuth `state` parameter is this route's
  // actual credential (see quickbooksOAuthController.callback's docblock) —
  // deliberately specific (not '/integrations', which would also exempt
  // /connect, /status, /sync and disconnect, all of which must stay
  // authenticated).
  '/integrations/quickbooks/callback',
]);

/**
 * Paths exempt from the company-scope gates.
 *
 * Everything unauthenticated (an anonymous caller has no company to compare
 * against), plus `/companies` — authenticated, but reached by a user who does
 * not have a companyId yet precisely because they are creating one.
 */
const COMPANY_SCOPE_EXEMPT_PATHS = Object.freeze([
  ...UNAUTHENTICATED_PATHS,
  '/companies',
  /**
   * Issue #1609: KYC SELF-SERVICE only.
   *
   * Self-registration grants `role: investor` with no companyId (#851), and
   * the company-scope gate blocks every non-GET from a caller without one — so
   * both KYC write endpoints answered 403 and accreditation was unreachable
   * for the only role that needs it. Confirmed in production.
   *
   * These two paths are AUTHENTICATED (they are absent from
   * UNAUTHENTICATED_PATHS above, and their routes keep their own `hasRole`);
   * what stands down is only the "must belong to a company" requirement.
   *
   * THE PREFIXES ARE DELIBERATELY SPECIFIC — the same trap /spv/join and
   * /digital-signatures/public document. Listing '/kyc' would take the admin
   * REVIEW endpoints (/kyc/review/:id, /kyc/pending, /kyc/audit-log) out of
   * company scoping too, and those decide whose accreditation is approved. A
   * reviewer with no company must NOT be able to act on another tenant's
   * verification, so they stay gated.
   *
   * The control on these two is `selfOnly` in kycController — the caller
   * proving from their JWT that they are the investor being certified — not
   * company membership, which was never what defended this path.
   */
  '/kyc/self-certify',
  '/kyc/documents',
]);

/**
 * Does `reqPath` match one of `paths`?
 *
 * Kept here rather than inlined three times so the matching semantics cannot
 * drift between the gates the way the lists themselves did.
 */
function matchesPublicPath(reqPath, paths) {
  if (typeof reqPath !== 'string') return false;
  return paths.some((p) => reqPath.startsWith(p));
}

module.exports = {
  UNAUTHENTICATED_PATHS,
  COMPANY_SCOPE_EXEMPT_PATHS,
  matchesPublicPath,
};
