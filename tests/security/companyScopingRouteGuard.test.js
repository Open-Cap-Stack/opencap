'use strict';

/**
 * Company-scoping route guard
 *
 * WHY THIS EXISTS
 *
 * One authorization bug class accounts for the large majority of this session's
 * security issues — #832, #834, #845..#852, #854, #856..#858, #875, #876, #878,
 * #883, #891, #893, #894, #897, #898, #899, #900, #904 — and every one has the
 * same shape:
 *
 *     a route gate establishes that the caller holds a ROLE,
 *     then nothing establishes that the fetched resource is their COMPANY's.
 *
 * Fixing them one controller at a time has not kept pace with finding them.
 * This test makes the class non-reintroducible: it enumerates every route with
 * a path parameter, mocks the data layer so EVERY lookup resolves to a row
 * owned by another company, and drives the route as a legitimate founder at a
 * third company. A 2xx then means the handler served — or mutated — a resource
 * it had no claim to.
 *
 * The purpose is not to fix the remaining instances. It is to stop DISCOVERING
 * them one QA sweep at a time: a new unscoped `:param` route fails here the
 * moment it is written.
 *
 * HOW IT AVOIDS PASSING VACUOUSLY
 *
 * Two earlier drafts of this test passed while proving nothing, and both
 * failure modes are now guarded against explicitly:
 *
 *   1. Mounting a router under a synthetic app left the router's own
 *      `authenticateToken` in place, so every probe got 401 and never reached a
 *      handler. "556 refused" actually meant "556 never executed". Auth is now
 *      stubbed at require time, and the suite ASSERTS that almost no probe
 *      returns 401 — if auth starts rejecting again, that assertion fails
 *      rather than the sweep quietly reporting success.
 *
 *   2. With auth stubbed but the data layer real, handlers 500'd on an
 *      unreachable test DB — again never reaching an authorization decision.
 *      The data layer is now stubbed to return a foreign-company row, and the
 *      suite asserts a healthy ratio of conclusive probes.
 *
 * WHY RUNTIME AND NOT STATIC ANALYSIS
 *
 * The cheaper version — grep each handler's source for /companyId/ — was
 * prototyped and empirically rejected. It flagged 433 of 560 param routes, and
 * flagged the already-CORRECT controllers as failures: equityGrantController
 * (6 false positives), valuation409AController (15), documentController (9).
 * The cause is delegation — those handlers route checks through helpers like
 * `resolveGrantId` and `assertValuationOwnership`, so the literal `companyId`
 * never appears in the handler body. A source-text assertion would punish the
 * best-written fixes. This asserts BEHAVIOUR instead.
 *
 * WHY IT ENUMERATES FROM THE FILESYSTEM, NOT FROM app.js
 *
 * app.js wraps every route require in `safeRequire`, which swallows load errors
 * and returns null, and the mount loop silently skips nulls. A broken route
 * file disappears from the app — and would disappear from this audit too,
 * making the test pass BECAUSE coverage was lost.
 *
 * READING A FAILURE
 *
 * The failure prints `METHOD /path -> status (file)` per offending route.
 * Either scope the handler (the usual answer), or — if the route is genuinely
 * cross-company by design — add it to INTENTIONALLY_CROSS_COMPANY with a reason
 * naming WHY. Vague reasons are rejected by an assertion below, because a
 * permissive allowlist defeats the whole guard.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'route-guard-test-secret';

const fs = require('fs');
const path = require('path');

const ROUTES_DIR = path.join(__dirname, '..', '..', 'routes', 'v1');

const ATTACKER_CO = 'guard-attacker-co';
const FOREIGN_CO = 'guard-victim-co';

/**
 * The row every stubbed data call resolves to. It belongs to FOREIGN_CO, so a
 * handler that returns it to an ATTACKER_CO caller has leaked. The marker
 * fields let the assertion show WHAT leaked, not just that something did.
 */
/**
 * Issue #1235 part (2): the BUSINESS-ID aliases are as load-bearing as `_id`.
 *
 * WHY. Many controllers resolve a record by a prefixed business id rather than
 * the internal key, and match it EXACTLY before trusting the hit — the #818
 * lesson that ZeroDB substring-matches string fields. For example
 * `controllers/accessGroupController.js:60`:
 *
 *     const group = groups.find((g) => g && g.groupId === id) || null;
 *     if (!group) { res.status(404)…; return null; }               // <- 404 HERE
 *     if (!assertCompanyOwnership(req, res, group)) return null;   // <- not reached
 *
 * Without `groupId` on this row that lookup fails, the handler answers 404 on
 * NOT-FOUND, and the ownership check never executes. The probe then recorded
 * that 404 in `refused` — which reads as "this route refuses a cross-company
 * caller" when in fact the route was never asked the question.
 *
 * That is exactly the confusion `inconclusive` exists to prevent (see its
 * comment below: a non-verdict must not "masquerade as a refusal"), and it
 * inflated the stale count behind STALE_ENTRY_CEILING by up to 40 of 98.
 *
 * The alias list has the same shape as `COMPANY_ID_ALIASES` in
 * middleware/companyScope.js — one row answering to every name a handler might
 * look it up by, so the probe reaches an authorization verdict instead of
 * dying at the lookup. Add to it when a new business-id param appears. Leaving
 * one out does NOT produce a false pass; it produces an inflated stale count,
 * which is the failure this note exists to stop recurring.
 */
const BUSINESS_ID_ALIASES = Object.freeze({
  groupId: 'guard-probe-id',
  policyId: 'guard-probe-id',
  templateId: 'guard-probe-id',
  reportId: 'guard-probe-id',
  queueId: 'guard-probe-id',
  jobId: 'guard-probe-id',
  messageId: 'guard-probe-id',
  eventId: 'guard-probe-id',
  alertId: 'guard-probe-id',
  userId: 'guard-probe-id',
  partnerId: 'guard-probe-id',
  investorId: 'guard-probe-id',
  triggerId: 'guard-probe-id',
  calculationId: 'guard-probe-id',
  scenarioId: 'guard-probe-id',
  safeId: 'guard-probe-id',
  grantId: 'guard-probe-id',
  signatureId: 'guard-probe-id',
  shareId: 'guard-probe-id',
  versionId: 'guard-probe-id',
});

const FOREIGN_ROW = Object.freeze({
  _id: 'guard-probe-id',
  row_id: 'guard-probe-id',
  id: 'guard-probe-id',
  ...BUSINESS_ID_ALIASES,
  companyId: FOREIGN_CO,
  name: 'GUARD_VICTIM_ROW',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
});

/**
 * Jest owns the module registry inside a test run, so a Module.prototype.require
 * hook does NOT intercept requires made from already-registered modules — an
 * earlier draft tried that and 556 of 563 probes came back 401, never reaching
 * a handler. jest.mock is the reliable interception point, and because these
 * paths are static strings the mock applies to every route file that requires
 * them, however they were discovered.
 */
jest.mock('../../middleware/authMiddleware', () => {
  const GUARD_USER = {
    _id: 'guard-attacker',
    userId: 'guard-attacker',
    id: 'guard-attacker',
    email: 'attacker@guard.test',
    role: 'founder', // a legitimate role every relevant gate admits
    companyId: 'guard-attacker-co',
    permissions: [],
    status: 'active',
  };
  // Every export the real module provides must be stubbed, not just the ones
  // this test uses directly: several routers destructure `authenticate` (an
  // alias) and pass it to router.use(), so a missing key becomes
  // "Router.use() requires a middleware function" at load time and the file
  // drops out of the audit — the exact silent-coverage-loss this guard exists
  // to prevent.
  const pass = (req, _res, next) => { req.user = { ...GUARD_USER }; req.token = 'guard'; next(); };
  return {
    authenticateToken: pass,
    authenticate: pass,
    authenticateApiKey: pass,
    checkTokenBlacklist: (_req, _res, next) => next(),
    isTokenBlacklisted: async () => false,
    blacklistToken: async () => true,
    verifyTokenWithTimeout: async () => ({ userId: 'guard-attacker' }),
    validateAINativeToken: async () => ({ valid: true, user: { ...GUARD_USER } }),
    provisionAINativeUser: async () => ({ ...GUARD_USER }),
    provisionUserFromToken: async () => ({ ...GUARD_USER }),
    __clearCacheForTesting: () => {},
  };
});

// zerodbService is the singleton that BOTH the databaseAdapter and every
// ZeroDB-backed model bottom out in. Stubbing it here — rather than only the
// adapter — is what lets this guard reach the ~47 controllers that go through
// the model layer instead of the adapter. Without it those handlers hit the
// real (unreachable) ZeroDB, 500, and get counted as inconclusive, which is
// how a reverted #878 fix initially slipped past this guard undetected.
jest.mock('../../services/zerodbService', () => {
  const FOREIGN = {
    _id: 'guard-probe-id', row_id: 'guard-probe-id', id: 'guard-probe-id',
    companyId: 'guard-victim-co', name: 'GUARD_VICTIM_ROW', status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    // Issue #1235 part (2): business-id aliases, duplicated here because a
    // jest.mock factory is hoisted and cannot reference outer scope. Kept in
    // sync with BUSINESS_ID_ALIASES above — the guard at the bottom of this
    // file asserts all three stubs carry the same set, so drift fails loudly.
    groupId: 'guard-probe-id', policyId: 'guard-probe-id', templateId: 'guard-probe-id',
    reportId: 'guard-probe-id', queueId: 'guard-probe-id', jobId: 'guard-probe-id',
    messageId: 'guard-probe-id', eventId: 'guard-probe-id', alertId: 'guard-probe-id',
    userId: 'guard-probe-id', partnerId: 'guard-probe-id', investorId: 'guard-probe-id',
    triggerId: 'guard-probe-id', calculationId: 'guard-probe-id', scenarioId: 'guard-probe-id',
    safeId: 'guard-probe-id', grantId: 'guard-probe-id', signatureId: 'guard-probe-id',
    shareId: 'guard-probe-id', versionId: 'guard-probe-id',
  };
  const rows = [{ row_id: 'guard-probe-id', row_data: FOREIGN }];
  return {
    initialize: async () => true,
    isInitialized: () => true,
    queryTable: async () => ({ data: rows, total: 1 }),
    queryRows: async () => ({ data: rows, total: 1 }),
    insertRow: async () => ({ data: rows }),
    insertRows: async () => ({ data: rows }),
    updateRows: async () => ({ modified_count: 1, matched_count: 1 }),
    updateRowsByQuery: async () => ({ modified_count: 1 }),
    deleteRows: async () => ({ deleted_count: 1 }),
    deleteRowsByQuery: async () => ({ deleted_count: 1 }),
    deleteRowById: async () => ({ deleted_count: 1 }),
    countRows: async () => 1,
    createTable: async () => true,
    listTables: async () => [],
    isValidObjectId: () => true,
  };
});

jest.mock('../../services/databaseAdapter', () => {
  const FOREIGN = {
    _id: 'guard-probe-id', row_id: 'guard-probe-id', id: 'guard-probe-id',
    companyId: 'guard-victim-co', name: 'GUARD_VICTIM_ROW', status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    // Issue #1235 part (2): business-id aliases, duplicated here because a
    // jest.mock factory is hoisted and cannot reference outer scope. Kept in
    // sync with BUSINESS_ID_ALIASES above — the guard at the bottom of this
    // file asserts all three stubs carry the same set, so drift fails loudly.
    groupId: 'guard-probe-id', policyId: 'guard-probe-id', templateId: 'guard-probe-id',
    reportId: 'guard-probe-id', queueId: 'guard-probe-id', jobId: 'guard-probe-id',
    messageId: 'guard-probe-id', eventId: 'guard-probe-id', alertId: 'guard-probe-id',
    userId: 'guard-probe-id', partnerId: 'guard-probe-id', investorId: 'guard-probe-id',
    triggerId: 'guard-probe-id', calculationId: 'guard-probe-id', scenarioId: 'guard-probe-id',
    safeId: 'guard-probe-id', grantId: 'guard-probe-id', signatureId: 'guard-probe-id',
    shareId: 'guard-probe-id', versionId: 'guard-probe-id',
  };
  const one = async () => FOREIGN;
  const many = async () => [FOREIGN];
  return {
    find: many, findOne: one, findById: one, create: one, update: one,
    updateOne: one, findOneAndUpdate: one, findByIdAndUpdate: one,
    findOneAndDelete: one, findByIdAndDelete: one,
    deleteOne: async () => ({ deletedCount: 1 }),
    count: async () => 1, countDocuments: async () => 1, aggregate: async () => [],
  };
});


// ───────────────────────────────────────────────────────────────────────────
// Route files that genuinely cannot load in isolation, each with its reason.
// Anything not listed MUST load, or the loadability assertion fails — that is
// what stops a silently-dropped route from reading as coverage.
// ───────────────────────────────────────────────────────────────────────────
const UNLOADABLE = {
  'graphAnalyticsRoutes.js':
    "requires 'neo4j-driver', an optional dependency intentionally absent in this environment",
};

// Files exporting something other than a bare router.
const ROUTER_PROPERTY = {
  'monitoringRoutes.js': 'router', // exports { router, initializeMonitoring }
};

/**
 * Routes INTENTIONALLY reachable across companies.
 *
 * The bar is high and deliberately visible: each entry must name a concrete
 * reason. "Legacy behaviour" or "not sure why" is not acceptable — if you are
 * not confident a route belongs here, it is a finding. File an issue rather
 * than allowlisting it to make this test green.
 */
const INTENTIONALLY_CROSS_COMPANY = {
  'GET /join/:token':
    'public SPV invite join — the single-use invite token IS the credential, so the caller legitimately has no company yet (#755)',
  'GET /verify/:token':
    'public email verification — the signed JWT in the emailed link is the credential, used before the account has a company (#851)',
};

/**
 * KNOWN_UNSCOPED — a ratchet, not an allowlist.
 *
 * These are the routes that served a foreign-company row when this guard was
 * introduced (2026-11-26), captured so it can merge green and then burn the
 * number down. They are the open #894/#908..#938 family. Keyed
 * `file|METHOD /path`.
 *
 * This is a debt ledger, deliberately separate from
 * INTENTIONALLY_CROSS_COMPANY: entries here are BUGS awaiting a fix, not
 * approved behaviour. Fixing one means deleting its line, so the ratchet only
 * turns one way — and any route NOT listed here fails immediately, which is
 * what stops the class being reintroduced while the backlog is worked down.
 *
 * Do NOT add entries here for new code. A newly written unscoped route is a
 * bug, not a baseline.
 *
 * THIS LEDGER IS NOT A COVERAGE MAP, and absence from it is NOT evidence that a
 * route is scoped. Three concrete blind spots, each found by fixing a route
 * that was unscoped yet never listed here:
 *
 *   1. The stubbed WRITE path throws, so PUT/DELETE handlers record 500 —
 *      inconclusive, not refused — and never reach an authorization verdict.
 *      userRoutes PUT/DELETE /:id (#1077) and companyRoutes DELETE /:id
 *      (#1091) were all unscoped while showing no 2xx here.
 *   2. A handler that validates the param SHAPE first answers 400 before the
 *      probe can reach a decision. `guard-probe-id` is not a UUID, so all four
 *      report-backed financialMetrics routes answered 400 (#1072) — while
 *      their sibling /metrics/dashboard, the one handler with NO id validation,
 *      correctly showed up as a 200 foreign-row leak.
 *   3. A ROLE gate answering first looks like a tenancy refusal. userRoutes
 *      DELETE /:id/hard returned 403 from its role check (#1077) while being
 *      bypassable by a cross-company admin.
 *
 * So a route being absent here means only "this probe reached no verdict",
 * which is a different claim from "this route is safe". When fixing a
 * controller, audit the whole module rather than trusting this list.
 */
const KNOWN_UNSCOPED = {
  // accessGroupRoutes.js
  'accessGroupRoutes.js|GET /:id': true,
  'accessGroupRoutes.js|PUT /:id': true,
  // accessPolicyRoutes.js
  'accessPolicyRoutes.js|GET /:id': true,
  'accessPolicyRoutes.js|PUT /:id': true,
  // accountantRoutes.js
  'accountantRoutes.js|GET /queue/:queueId': true,
  // advancedAnalyticsRoutes.js
  'advancedAnalyticsRoutes.js|GET /cap-table/:companyId': true,
  'advancedAnalyticsRoutes.js|GET /investment-trends/:companyId': true,
  'advancedAnalyticsRoutes.js|GET /stakeholder-insights/:companyId': true,
  // boardMeetingRoutes.js
  'boardMeetingRoutes.js|PUT /:id': true,
  // boardMemberRoutes.js
  'boardMemberRoutes.js|PUT /:id': true,
  // boardResolutionRoutes.js
  'boardResolutionRoutes.js|PUT /:id': true,
  // bulkMessageRoutes.js
  'bulkMessageRoutes.js|GET /:id': true,
  // communicationRoutes.js
  'communicationRoutes.js|GET /:id': true,
  'communicationRoutes.js|GET /thread/:threadId': true,
  'communicationRoutes.js|GET /user/:userId': true,
  // companyRoutes.js
  // #1091 turned GET /:id and PUT /:id (verified: both 200 before, 404 after;
  // GET /by-company-id/:companyId and DELETE /:id too, though neither showed as
  // 2xx in this baseline — the former because 'guard-probe-id' matches no row's
  // business identifier, the latter because its role gate answered first. Both
  // were unscoped all the same, which is why absence from this ledger is not
  // evidence of scoping).
  //
  // GET /:id/settings STAYS: it is settingsController, not Company.js, and its
  // bug is a different shape — the handler HAS an access check, but that check
  // ORs in `user.permissions.includes('read:companies')`, a permission held by
  // all nine role blocks, so the condition is unconditionally true for every
  // caller. Filed separately rather than folded in here.
  'companyRoutes.js|GET /:id/settings': true,
  // dataRoomReconstructRoutes.js
  'dataRoomReconstructRoutes.js|GET /status/:jobId': true,
  // dataRoomRoutes.js
  'dataRoomRoutes.js|GET /:id/extract': true,
  // digitalSignatureRoutes.js
  'digitalSignatureRoutes.js|GET /digital-signatures/:id': true,
  'digitalSignatureRoutes.js|POST /digital-signatures/:id/cancel': true,
  'digitalSignatureRoutes.js|POST /digital-signatures/:id/void': true,
  'digitalSignatureRoutes.js|PUT /digital-signatures/:id': true,
  // dilutionRoutes.js
  'dilutionRoutes.js|GET /calculation/:calculationId': true,
  'dilutionRoutes.js|GET /calculations/scenario/:scenarioId': true,
  'dilutionRoutes.js|GET /fully-diluted/:companyId': true,
  'dilutionRoutes.js|GET /history/:companyId': true,
  'dilutionRoutes.js|GET /scenario/:scenarioId': true,
  'dilutionRoutes.js|GET /scenarios/:companyId': true,
  // documentAuditRoutes.js
  'documentAuditRoutes.js|GET /documents/:documentId': true,
  'documentAuditRoutes.js|GET /user/:userId': true,
  // documentRoutes.js
  'documentRoutes.js|GET /folders/:id': true,
  'documentRoutes.js|GET /folders/:id/contents': true,
  'documentRoutes.js|PUT /folders/:id': true,
  // documentTemplateRoutes.js
  'documentTemplateRoutes.js|DELETE /:id': true,
  'documentTemplateRoutes.js|GET /:id': true,
  'documentTemplateRoutes.js|POST /:id/clone': true,
  'documentTemplateRoutes.js|PUT /:id': true,
  // emailTemplateRoutes.js
  'emailTemplateRoutes.js|GET /:id': true,
  // emailTrackingRoutes.js
  'emailTrackingRoutes.js|GET /:id': true,
  'emailTrackingRoutes.js|GET /message/:messageId': true,
  // employeeInviteRoutes.js
  'employeeInviteRoutes.js|GET /:userId': true,
  // equityGrantRoutes.js
  'equityGrantRoutes.js|GET /employee/:employeeId': true,
  // equityPlanReportRoutes.js
  'equityPlanReportRoutes.js|GET /:id': true,
  // equityPlanRoutes.js
  'equityPlanRoutes.js|GET /:id': true,
  'equityPlanRoutes.js|PUT /:id': true,
  // exerciseRoutes.js
  'exerciseRoutes.js|GET /exercise-requests/:id': true,
  'exerciseRoutes.js|GET /exercise-requests/company/:companyId': true,
  'exerciseRoutes.js|GET /exercise-requests/grant/:equityGrantId': true,
  'exerciseRoutes.js|GET /exercise-requests/stakeholder/:stakeholderId': true,
  // fundraisingRoundRoutes.js
  'fundraisingRoundRoutes.js|GET /:id': true,
  'fundraisingRoundRoutes.js|PUT /:id': true,
  // investorCommunicationRoutes.js
  'investorCommunicationRoutes.js|GET /:id': true,
  'investorCommunicationRoutes.js|GET /preferences/:investorId/:companyId': true,
  'investorCommunicationRoutes.js|POST /preferences/:investorId/:companyId/unsubscribe': true,
  'investorCommunicationRoutes.js|PUT /:id': true,
  'investorCommunicationRoutes.js|PUT /preferences/:investorId/:companyId': true,
  // investorDatabaseRoutes.js
  'investorDatabaseRoutes.js|GET /:id': true,
  // investorRightsRoutes.js
  'investorRightsRoutes.js|GET /:id': true,
  'investorRightsRoutes.js|GET /share-class/:shareClassId': true,
  'investorRightsRoutes.js|POST /:id/exercise': true,
  'investorRightsRoutes.js|POST /:id/waive': true,
  'investorRightsRoutes.js|PUT /:id': true,
  // investorRoutes.js — ratchet turned for #1071. GET /:id AND DELETE /:id both
  // served a foreign row (verified 200 -> 404 for each with this guard's own
  // probe against pristine main); only GET was ever listed. DELETE — a
  // cross-tenant destructive delete — was absent because nothing had probed it
  // as a 2xx, and PUT /:id answered 400 because its body validation runs before
  // anything else, so that one still records no verdict either way. Another
  // instance of the blind spots named in this ledger's header.
  // inviteManagementRoutes.js
  'inviteManagementRoutes.js|GET /:id': true,
  'inviteManagementRoutes.js|PUT /:id': true,
  // materialEventRoutes.js
  'materialEventRoutes.js|GET /:eventId': true,
  'materialEventRoutes.js|GET /company/:companyId': true,
  'materialEventRoutes.js|GET /company/:companyId/compliance-dashboard': true,
  // messageTriggerRoutes.js
  'messageTriggerRoutes.js|GET /:id': true,
  'messageTriggerRoutes.js|GET /:id/history': true,
  'messageTriggerRoutes.js|POST /:id/activate': true,
  'messageTriggerRoutes.js|POST /:id/deactivate': true,
  'messageTriggerRoutes.js|PUT /:id': true,
  // notificationRoutes.js
  'notificationRoutes.js|GET /:id': true,
  // paymentRoutes.js
  // reportLibraryRoutes.js
  'reportLibraryRoutes.js|GET /:reportId/shares': true,
  'reportLibraryRoutes.js|GET /templates/:templateId': true,
  'reportLibraryRoutes.js|PUT /categories/:categoryId': true,
  'reportLibraryRoutes.js|PUT /templates/:templateId': true,
  // riskAssessmentRoutes.js
  'riskAssessmentRoutes.js|GET /alerts/:companyId': true,
  'riskAssessmentRoutes.js|GET /summary/:companyId': true,
  'riskAssessmentRoutes.js|PUT /alerts/:alertId/resolve': true,
  // serviceProviderRoutes.js
  'serviceProviderRoutes.js|GET /:userId': true,
  // spvAssetRoutes.js
  'spvAssetRoutes.js|GET /spv/:spvId': true,
  // spvRoutes.js
  'spvRoutes.js|DELETE /:id': true,
  'spvRoutes.js|GET /:id': true,
  'spvRoutes.js|GET /:id/investments': true,
  'spvRoutes.js|GET /parent/:id': true,
  // stakeholderReportRoutes.js
  'stakeholderReportRoutes.js|GET /:id/reports': true,
  'stakeholderReportRoutes.js|GET /:id/reports/:reportId': true,
  // taxCalculatorRoutes.js
  'taxCalculatorRoutes.js|GET /:id': true,
  // terminationRoutes.js
  'terminationRoutes.js|GET /:id': true,
  'terminationRoutes.js|POST /:id/update-status': true,
  'terminationRoutes.js|PUT /:id': true,
  // userRoutes.js — ratchet turned for #1077. GET /:id served a foreign
  // company's user row (verified: 200 before, 403 after), and PUT /:id,
  // DELETE /:id and DELETE /:id/hard are now scoped too. Those three never
  // appeared in this baseline only because the stubbed write path throws, so
  // the probe recorded 500/403 rather than a verdict — they were unscoped all
  // the same, which is a reminder that absence from this ledger is not
  // evidence of scoping.
  // valuation409AExportRoutes.js
  'valuation409AExportRoutes.js|GET /:companyId/cap-table': true,
  'valuation409AExportRoutes.js|GET /:companyId/financials': true,
  'valuation409AExportRoutes.js|GET /:companyId/transactions': true,
  // valuationPartnerRoutes.js
  'valuationPartnerRoutes.js|GET /:partnerId': true,
  'valuationPartnerRoutes.js|GET /:partnerId/summary': true,
  'valuationPartnerRoutes.js|GET /company/:companyId/active': true,
  // vestingScheduleRoutes.js
  'vestingScheduleRoutes.js|GET /vesting-schedules/:id': true,
  'vestingScheduleRoutes.js|POST /vesting-schedules/:id/pause': true,
  'vestingScheduleRoutes.js|POST /vesting-schedules/:id/terminate': true,
  'vestingScheduleRoutes.js|PUT /vesting-schedules/:id': true,
  // waterfallAnalysisRoutes.js
  'waterfallAnalysisRoutes.js|GET /waterfall-analyses/:id': true,
  'waterfallAnalysisRoutes.js|GET /waterfall-analyses/:id/export': true,
  'waterfallAnalysisRoutes.js|POST /waterfall-analyses/:id/archive': true,
  'waterfallAnalysisRoutes.js|POST /waterfall-analyses/:id/clone': true,
  'waterfallAnalysisRoutes.js|POST /waterfall-analyses/:id/run': true,
  'waterfallAnalysisRoutes.js|PUT /waterfall-analyses/:id': true,
  // webhookRoutes.js — ratchet turned for #1063. All six listed entries now
  // refuse (verified 200 -> 404 each with this guard's own probe against
  // pristine main), and so do four MORE that were never listed:
  // POST /webhooks/:id/test and GET /webhooks/:id/statistics were both serving
  // a foreign row (200) yet absent from this ledger; DELETE /webhooks/:id
  // recorded 500 because the stubbed write path throws; and
  // POST /webhooks/retry-failed takes no :param at all so this guard never
  // enumerates it — it was retrying EVERY tenant's failed deliveries
  // platform-wide, each retry a real outbound request to that tenant's
  // endpoint. The last one is a category this guard structurally cannot see:
  // an unscoped route with no path parameter.
};

// ───────────────────────────────────────────────────────────────────────────
// Enumeration
// ───────────────────────────────────────────────────────────────────────────
function loadRouters() {
  const files = fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.js'));
  const loaded = [];
  const failed = [];

  for (const file of files) {
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      const mod = require(path.join(ROUTES_DIR, file));
      const router = ROUTER_PROPERTY[file] ? mod[ROUTER_PROPERTY[file]] : mod;
      if (!router || !router.stack) {
        failed.push({ file, reason: 'module does not export a router with a stack' });
        continue;
      }
      loaded.push({ file, router });
    } catch (err) {
      failed.push({ file, reason: String(err.message).split('\n')[0] });
    }
  }

  return { files, loaded, failed };
}

function enumerateParamRoutes(loaded) {
  const out = [];
  for (const { file, router } of loaded) {
    for (const layer of router.stack) {
      if (!layer.route || !layer.route.path) continue;
      if (!String(layer.route.path).includes(':')) continue;
      for (const method of Object.keys(layer.route.methods)) {
        if (method === '_all') continue;
        out.push({ file, router, method: method.toUpperCase(), routePath: layer.route.path });
      }
    }
  }
  return out;
}

/** Substitute a concrete value for each :param so the route actually matches. */
function concretePath(routePath) {
  return String(routePath).replace(/:[A-Za-z0-9_]+\??/g, 'guard-probe-id');
}

// Install stubs, then load the routers so they capture the stubbed auth.
const express = require('express');
const request = require('supertest');
const { files, loaded, failed } = loadRouters();
const paramRoutes = enumerateParamRoutes(loaded);

/**
 * Drive one route as a cross-company founder. Returns the HTTP status, or 599
 * when the handler threw (inconclusive — the probe never reached a decision).
 */
async function probe(route) {
  const app = express();
  app.use(express.json());
  app.use('/', route.router);
  // Swallow handler errors so one broken route cannot abort the sweep.
  app.use((err, _req, res, _next) => res.status(599).json({ guardError: err.message }));

  const method = route.method.toLowerCase();
  const agent = request(app);
  if (typeof agent[method] !== 'function') return null;

  try {
    const res = await agent[method](concretePath(route.routePath)).send({});
    return { status: res.status, body: res.text || '' };
  } catch (err) {
    return { status: 599, body: '' };
  }
}

describe('Company-scoping route guard', () => {
  describe('enumeration integrity', () => {
    it('loads every route file except the documented exceptions', () => {
      const unexpected = failed.filter((f) => !UNLOADABLE[f.file] && !ROUTER_PROPERTY[f.file]);

      // A newly-broken route file must fail HERE rather than silently
      // disappearing from the audit, which app.js's safeRequire would allow.
      expect(unexpected).toEqual([]);
    });

    it('still finds a substantial route surface', () => {
      // Guards against the enumeration silently collapsing and the suite
      // passing vacuously. Real numbers are ~120 files / ~560 param routes.
      expect(loaded.length).toBeGreaterThan(100);
      expect(paramRoutes.length).toBeGreaterThan(400);
    });

    it('documents every unloadable file with a substantive reason', () => {
      for (const [file, reason] of Object.entries(UNLOADABLE)) {
        expect(files).toContain(file);
        expect(reason.length).toBeGreaterThan(20);
      }
    });

    it('gives every allowlisted cross-company route a justifying reason', () => {
      for (const [key, reason] of Object.entries(INTENTIONALLY_CROSS_COMPANY)) {
        expect(key).toMatch(/^[A-Z]+ \//);
        // A real reason, not a shrug — a vague entry defeats the guard.
        expect(reason.length).toBeGreaterThan(30);
        expect(reason).not.toMatch(/legacy|not sure|unknown|TODO|FIXME/i);
      }
    });
  });

  describe('cross-company access', () => {
    const reachable = [];
    const refused = [];
    const inconclusive = [];
    const scopedOrEmpty = [];
    const unauthorized = [];

    beforeAll(async () => {
      for (const route of paramRoutes) {
        const key = `${route.method} ${route.routePath}`;
        if (INTENTIONALLY_CROSS_COMPANY[key]) continue;

        // eslint-disable-next-line no-await-in-loop
        const result = await probe(route);
        if (!result) continue;

        const entry = { key, file: route.file, status: result.status };

        if (result.status === 401) {
          // The stub failed to take effect for this router — the probe proves
          // nothing. Tracked separately so it cannot masquerade as a refusal.
          unauthorized.push(entry);
        } else if (result.status === 599) {
          inconclusive.push(entry);
        } else if (result.status >= 200 && result.status < 300) {
          // A 2xx alone is NOT evidence of a leak, and treating it as such
          // produced false positives on correctly-scoped routes. A handler that
          // pins the caller to their OWN company answers 200 with their own
          // (here: empty) data — that is the fix working, not a breach. The
          // #897-fixed /company/:companyId routes behaved exactly this way.
          //
          // So a leak is only recorded when the FOREIGN row actually comes
          // back: the stubbed data layer tags every row with a marker, and
          // seeing that marker in the response body is proof the handler served
          // a resource belonging to another company.
          if (result.body.includes('GUARD_VICTIM_ROW') || result.body.includes(FOREIGN_CO)) {
            reachable.push(entry);
          } else {
            scopedOrEmpty.push(entry);
          }
        } else {
          refused.push(entry);
        }
      }
    }, 900000);

    // This is the anti-vacuity assertion. Two earlier drafts of this test
    // "passed" because every probe was rejected before reaching a handler.
    it('actually reaches handlers rather than being rejected at the gate', () => {
      const conclusive = reachable.length + refused.length + scopedOrEmpty.length;

      // eslint-disable-next-line no-console
      console.log(
        `[route guard] probed ${paramRoutes.length} :param routes — `
        + `${refused.length} refused, ${reachable.length} reachable cross-company, `
        + `${scopedOrEmpty.length} scoped-or-empty, ${inconclusive.length} handler-error, `
        + `${unauthorized.length} blocked at auth`
      );

      expect(unauthorized.length).toBeLessThan(paramRoutes.length * 0.1);
      expect(conclusive).toBeGreaterThan(paramRoutes.length * 0.5);
    });

    it('introduces no NEW route that serves a cross-company caller', () => {
      const regressions = reachable.filter(
        (r) => !KNOWN_UNSCOPED[`${r.file}|${r.key}`]
      );
      const summary = regressions
        .map((r) => `${r.key} -> ${r.status}  (${r.file})`)
        .sort();

      if (summary.length) {
        // eslint-disable-next-line no-console
        console.error(
          `\n${summary.length} :param route(s) answered 2xx to a founder at another company:\n  `
          + summary.join('\n  ')
          + '\n\nThis route served a row belonging to another company. Scope the '
          + 'handler (resolve the record, then compare its companyId to '
          + "req.user.companyId — see assertCompanyOwnership), or if it is "
          + 'genuinely cross-company by design add it to '
          + 'INTENTIONALLY_CROSS_COMPANY with a reason naming why.\n'
        );
      }

      expect(summary).toEqual([]);
    });

    /**
     * Issue #1235: THE RATCHET, now enforcing.
     *
     * This assertion was `expect(remaining).toBeGreaterThanOrEqual(0)` — a
     * tautology that cannot fail for any value. The real signal was computed,
     * printed to console.log (invisible in CI summaries and under --silent),
     * and never asserted on. So for every route whose fix had landed, the
     * guard held the door open on a hole that had been patched: reverting any
     * of those fixes passed.
     *
     * #1235 verified that empirically — a complete revert of the CRITICAL
     * cross-tenant 409A export leak (#1156) left the suite at 7 passed,
     * because the three routes were still listed in KNOWN_UNSCOPED.
     *
     * Measured on 16294d14 before this change: 105 of 108 baseline entries now
     * refuse. The allowlist was ~97% obsolete, and the ratchet had gone a
     * whole session of heavy scoping work without being turned once.
     *
     * ONLY A CONCLUSIVE REFUSAL COUNTS AS FIXED — #1235's own caveat, and it
     * is load-bearing. The sweep sorts every probe into five buckets and three
     * are NOT evidence of a fix:
     *
     *   refused (544)         a real authorization refusal  -> CONCLUSIVE
     *   reachable (3)         a real leak                   -> CONCLUSIVE
     *   scoped-or-empty (24)  200 with no foreign row       -> inconclusive
     *   handler-error (0)     599, handler threw            -> inconclusive
     *   blocked at auth (1)   401, stub did not take        -> inconclusive
     *
     * `scoped-or-empty` is the trap: a 200 with no foreign-row marker is
     * EITHER a correct scope pinning the caller to their own empty data OR a
     * positive path that is simply broken (#1104's shape). Demanding deletion
     * for those 24 would convert "returns nothing to anyone" into "proven
     * scoped" — the false-clean this issue is about, inverted. A route that
     * moved from `reachable` to any inconclusive bucket stays allowlisted and
     * stays watched.
     *
     * WHY A CEILING RATHER THAN `expect(stale).toEqual([])`.
     *
     * The strict form is the right end state and is what #1235 proposes. With
     * 105 stale entries it also turns main red immediately, and part (2) — the
     * deletions — cannot be bundled here: those lines are owned by many
     * in-flight branches on this exact file, which is why #1235 filed the
     * sequencing as separate work.
     *
     * A declared ceiling enforces from today without that collision:
     *
     *   - the stale COUNT may never exceed the ceiling, so debt cannot grow;
     *   - landing a scoping fix without deleting its line pushes the count
     *     past the ceiling and FAILS — the feedback #1235 identifies as
     *     missing ("an agent who lands a fix and sees the guard pass has no
     *     feedback telling them their route is still allowlisted");
     *   - a count comfortably UNDER the ceiling also fails, so the ceiling
     *     cannot be left stale itself as entries are deleted.
     *
     * Either way the tautology is gone: this assertion can now fail, in both
     * directions, which the old one could not.
     *
     * WHAT THIS DOES *NOT* FIX, stated plainly so nobody reads part (1) as
     * closing #1235. The revert hole is still open for the 105 entries that
     * remain listed. 'introduces no NEW route...' above excuses any
     * `reachable` route whose key is in KNOWN_UNSCOPED, so reverting one of
     * those 105 fixes still passes — which is the exact scenario #1235
     * reproduced with the #1156 export leak. The ceiling stops the debt
     * GROWING and forces each NEW fix to delete its own line; it cannot
     * retroactively pin a fix whose excuse is still on the books.
     *
     * Only part (2) — deleting the 105 lines — closes that, and after this
     * change the 'names every stale allowlist line' case below prints exactly
     * which lines, so that work is mechanical rather than hand-assembled.
     */
    // Measured on 16294d14 with the conclusive-refusal rule: 98, NOT the 105
    // the console line reported before this change. The 7-entry difference is
    // exactly the point of #1235's caveat — those routes stopped being
    // `reachable` but landed in `scoped-or-empty`, which is not proof of a fix,
    // so they stay allowlisted and stay watched. A naive "no longer reachable"
    // rule would have demanded their deletion and silently dropped coverage.
    const STALE_ENTRY_CEILING = 98;

    it('enforces the ratchet: the allowlist may only shrink', () => {
      const allowlisted = Object.keys(KNOWN_UNSCOPED);

      // Proven fixed only if it now appears in `refused` — an actual
      // authorization refusal. See the bucket table above.
      const conclusivelyRefused = new Set(refused.map((r) => `${r.file}|${r.key}`));
      const stale = allowlisted.filter((key) => conclusivelyRefused.has(key)).sort();

      // eslint-disable-next-line no-console
      console.log(
        `[route guard] ${allowlisted.length} known unscoped route(s) in the baseline; `
        + `${stale.length} of them now conclusively refuse `
        + `(ceiling ${STALE_ENTRY_CEILING}) — delete those lines from KNOWN_UNSCOPED`
      );

      if (stale.length > STALE_ENTRY_CEILING) {
        const newlyStale = stale.slice(STALE_ENTRY_CEILING);
        // eslint-disable-next-line no-console
        console.error(
          '\nThe KNOWN_UNSCOPED allowlist has grown stale beyond its ceiling.\n\n'
          + 'A route that now refuses must not stay allowlisted: while its line\n'
          + 'is present, reverting its fix passes this guard (issue #1235).\n\n'
          + 'Delete the line(s) for these routes from KNOWN_UNSCOPED and lower\n'
          + `STALE_ENTRY_CEILING accordingly:\n  `
          + newlyStale.join('\n  ') + '\n'
        );
      }

      // The debt may not grow.
      expect(stale.length).toBeLessThanOrEqual(STALE_ENTRY_CEILING);

      // ...and the ceiling may not be left stale either, or it stops meaning
      // anything. Lower it as entries are deleted.
      expect(stale.length).toBeGreaterThan(STALE_ENTRY_CEILING - 10);
    });

    /**
     * Issue #1235 part (2): `refused` is an ELSE branch, so it is not the same
     * thing as "authorization refused".
     *
     * After 401, 599 and 2xx are peeled off above, EVERY other status lands in
     * `refused` — including a 404. And a 404 has two causes that mean opposite
     * things:
     *
     *   A) a DELIBERATE anti-enumeration refusal. The fix is real and chose 404
     *      over 403 so ids cannot be probed across tenants. Verified in
     *      controllers/messageTriggerController.js:74,
     *      controllers/equityPlanController.js:33 and emailTemplateController's
     *      findOwnTemplate — each refuses a foreign row AS a 404 on purpose.
     *
     *   B) a NOT-FOUND the probe caused itself, where the handler resolves by a
     *      business id this row does not carry, so it 404s BEFORE reaching its
     *      ownership check. That is a non-verdict wearing a refusal's clothes —
     *      exactly what `inconclusive` exists to prevent.
     *
     * Cause B inflated the stale count: 98 refusals were 58x403 + 40x404, and
     * teaching FOREIGN_ROW the business-id aliases converted 4 of those 404s
     * into real 403s (now 62x403 + 36x404), proving the mechanism rather than
     * arguing it.
     *
     * So this prints the split permanently. A future reader deleting allowlist
     * lines needs to know that the 403s are mechanical and the 404s must be
     * read one at a time — which is the per-entry spot-check #1235 asks for,
     * and which an aggregate count silently discourages.
     */
    it('splits refusals by status, because a 404 is not proof of scoping', () => {
      const byKey = new Map(refused.map((r) => [`${r.file}|${r.key}`, r.status]));
      const stale = Object.keys(KNOWN_UNSCOPED).filter((k) => byKey.has(k));

      const dist = {};
      stale.forEach((k) => {
        const st = byKey.get(k);
        dist[st] = (dist[st] || 0) + 1;
      });

      const authz = stale.filter((k) => byKey.get(k) === 403).sort();
      const notFound = stale.filter((k) => byKey.get(k) === 404).sort();

      // eslint-disable-next-line no-console
      console.log(
        `\n[route guard] stale allowlist entries by refusal status: ${JSON.stringify(dist)}\n`
        + `  ${authz.length} answer 403 — an unambiguous authorization refusal.\n`
        + '    These are safe to delete from KNOWN_UNSCOPED mechanically.\n'
        + `  ${notFound.length} answer 404 — AMBIGUOUS. Read each handler before deleting:\n`
        + '    a deliberate anti-enumeration 404 means the fix is real (delete the line),\n'
        + '    but a 404 from an unresolvable id means the ownership check never ran\n'
        + '    (KEEP the line — deleting it drops coverage silently).\n'
        + (notFound.length ? `    ${notFound.join('\n    ')}\n` : '')
      );

      // Non-vacuity: the split must actually be informative. If every stale
      // entry were one status this case would be telling the reader nothing,
      // and the warning above would be noise they learn to skip.
      expect(authz.length + notFound.length).toBe(stale.length);
      expect(authz.length).toBeGreaterThan(0);
    });

    /**
     * Issue #1235 part (2): the three stubs must agree on the alias set.
     *
     * BUSINESS_ID_ALIASES is defined once at the top, but the two jest.mock
     * factories cannot reference it — a mock factory is hoisted above the
     * module scope — so each carries its own copy. Three copies of one list is
     * the drift shape #1007/#1008 (23 copies of ADMIN_ROLES) and #1148 (nine
     * copies of assertCompanyParam) each needed two PRs to undo.
     *
     * Here the consequence of drift is quiet rather than loud: a route probed
     * through the stub that is MISSING an alias 404s before its ownership
     * check, lands in `refused`, and inflates the stale count — the exact
     * miscount this change exists to fix. So the agreement is asserted from
     * the source rather than trusted.
     */
    it('all three stubs carry the same business-id aliases', () => {
      const src = fs.readFileSync(__filename, 'utf8');
      const names = Object.keys(BUSINESS_ID_ALIASES);

      // Three occurrences each: the canonical object plus the two mock copies.
      const missing = names.filter((n) => {
        const hits = src.split(new RegExp(`\\b${n}:\\s*'guard-probe-id'`)).length - 1;
        return hits < 3;
      });

      expect(missing).toEqual([]);
      // Anti-vacuity: the list must be non-trivial, or this passes for free.
      expect(names.length).toBeGreaterThan(10);
    });

    it('names every stale allowlist line, so part (2) is mechanical', () => {
      /**
       * #1235 part (2) is the 105 deletions, deliberately NOT done here: at
       * that volume it would conflict with many in-flight branches on this
       * file, and the issue filed the sequencing as separate work.
       *
       * This makes that work mechanical rather than hand-assembled — the list
       * is generated by the sweep, which is exactly what #1235 asks for
       * ("best done as its own PR, after (1) is in place so the list is
       * generated by the test rather than assembled by hand").
       *
       * It does not assert the list is empty; the ceiling case does the
       * enforcing. Each deletion still wants a per-entry spot-check, since a
       * route may refuse today for an unrelated reason.
       */
      const conclusivelyRefused = new Set(refused.map((r) => `${r.file}|${r.key}`));
      const stale = Object.keys(KNOWN_UNSCOPED)
        .filter((key) => conclusivelyRefused.has(key))
        .sort();

      if (stale.length) {
        // eslint-disable-next-line no-console
        console.log(
          `\n[route guard] ${stale.length} stale KNOWN_UNSCOPED entr(ies) — each of`
          + ' these routes now refuses a cross-company caller, so its allowlist\n'
          + 'line should be deleted (and STALE_ENTRY_CEILING lowered):\n  '
          + stale.join('\n  ') + '\n'
        );
      }

      // Non-vacuity: the sweep must have produced a usable verdict at all.
      // Without this, a run where every probe errored would report "0 stale"
      // and read as a clean allowlist.
      expect(refused.length).toBeGreaterThan(0);
      expect(Object.keys(KNOWN_UNSCOPED).length).toBeGreaterThan(0);
    });
  });
});

module.exports = {
  loadRouters,
  enumerateParamRoutes,
  concretePath,
  UNLOADABLE,
  ROUTER_PROPERTY,
  INTENTIONALLY_CROSS_COMPANY,
  FOREIGN_ROW,
};
