'use strict';

/**
 * QuickBooks Integration Routes - v1
 * Issue #763 (epic #759)
 * Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md section 8
 *
 * Mounted at /api/v1/integrations/quickbooks
 *
 *   GET    /connect  — redirect to Intuit OAuth consent        (#760)
 *   GET    /callback — exchange code for tokens, store conn    (#760)
 *   GET    /status   — connection state for the settings panel (#763)
 *   POST   /sync     — pull transactions (initial/incremental/manual) (#763)
 *   DELETE /         — disconnect and revoke tokens            (#760)
 *
 * Issue #760 implemented the OAuth endpoints this header previously reserved,
 * and the token exchange is REAL. `googleIntegrationRoutes.js` still carries
 * `// TODO: exchange code via Google token endpoint`, and #760 names not
 * repeating that gap as an explicit requirement — the same reason this file
 * already refused to stub: a route that answers 200 without storing anything
 * leaves the UI unable to tell "connected" from "not built yet".
 *
 * `/status` stays on the SYNC controller. #760's controller carries its own
 * status handler, deliberately unmounted, because two handlers for one path is
 * the drift shape #1007/#1008 keep costing this repo — see the note on
 * `quickbooksOAuthController.status` for the shape difference and how to swap
 * it if #765's settings panel needs the flat payload.
 *
 * RBAC: a sync reads a company's entire accounting ledger and writes rows that
 * drive reconciliation, so it is restricted to the roles that own financial
 * configuration. `service_provider` is deliberately EXCLUDED — an outside
 * accountant or law firm holding that role should not be able to trigger a
 * pull of the full general ledger. `accountant` is included because
 * reconciliation is precisely their job.
 *
 * CONNECT/DISCONNECT is narrower still: CONNECT_ROLES omits `accountant` and
 * `manager`, because authorising an OAuth grant binds the company's books to a
 * third-party app and is an ownership decision, not an operational one — #760
 * specifies admin/founder. Note `admin` here is COMPANY-scoped (#1007/#1008),
 * and every handler re-resolves the company server-side with
 * resolveTargetCompanyId, so the role gate is a floor rather than the boundary.
 *
 * /callback is NOT behind authenticateToken (opencap-frontend#530). It is
 * reached by Intuit's OWN redirect straight to the user's browser — a plain
 * cross-site GET that carries no Authorization header and no session of
 * ours (this app keeps its session in localStorage, not a cookie, so there
 * is no session for the browser to present here even in principle). This
 * router used to apply `authenticateToken` here too, but that meant the
 * route could never actually complete for a real user: it doesn't gate this
 * route and fail safe, it makes the state check UNREACHABLE, 100% of the
 * time, for every caller. Authenticity instead comes entirely from the
 * signed `state` the controller verifies (HMAC'd with
 * QUICKBOOKS_OAUTH_STATE_SECRET, bound to the companyId+userId that started
 * the flow, single-use, time-limited) — the standard OAuth2 pattern, where
 * the callback leg is defined to be unauthenticated and `state` carries the
 * CSRF/identity binding instead of a session. See the callback() docblock
 * in quickbooksOAuthController.js for the full reasoning.
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
// Issue #768: a sync pulls external financial data into this tenant and
// re-runs reconciliation matching against the cap table — a state change worth
// recording in the platform audit trail, not just in sync-status fields.
const { auditAction } = require('../../middleware/auditLog');
const { hasRole } = require('../../middleware/rbacMiddleware');
const quickbooksSyncController = require('../../controllers/quickbooksSyncController');
const quickbooksOAuthController = require('../../controllers/quickbooksOAuthController');
const accountingTransactionController = require('../../controllers/accountingTransactionController');

// Mounted BEFORE router.use(authenticateToken) below, and with no hasRole
// gate — hasRole itself 401s on a missing req.user, so it is exactly as
// unreachable as authenticateToken was for this one route. The controller
// is the actual gate here, via the signed state (see its docblock).
router.get('/callback', auditAction('complete_quickbooks_oauth', 'accounting_connection'), quickbooksOAuthController.callback);

router.use(authenticateToken);

const SYNC_ROLES = ['super_admin', 'admin', 'founder', 'accountant'];
const READ_ROLES = ['super_admin', 'admin', 'founder', 'accountant', 'manager'];
const CONNECT_ROLES = ['super_admin', 'admin', 'founder'];

// #760 — OAuth lifecycle.
//
// Issue #768: these are audited too. Connecting or disconnecting an accounting
// provider changes which external ledger this tenant's capital records are
// reconciled against, and a disconnect destroys stored tokens — both are
// exactly the kind of state change the platform audit trail exists for.
router.get('/connect', hasRole(CONNECT_ROLES), auditAction('connect_quickbooks', 'accounting_connection'), quickbooksOAuthController.connect);
router.delete('/', hasRole(CONNECT_ROLES), auditAction('disconnect_quickbooks', 'accounting_connection'), quickbooksOAuthController.disconnect);

// #763 — sync + status
router.post('/sync', hasRole(SYNC_ROLES), auditAction('sync_quickbooks', 'accounting_connection'), quickbooksSyncController.syncNow);
router.get('/status', hasRole(READ_ROLES), quickbooksSyncController.getStatus);

// #1683 (epic #759 criterion 3) — list what was actually imported.
//
// An EXPLICIT path and method on THIS router, which is already mounted and
// already serving /sync and /status at this prefix. Nothing is mounted in
// app.js and no `router.use` is added: #1563 showed that a `router.use` with
// no path filter at a shared prefix can silently apply to a DIFFERENT router
// mounted later, and `/api/v1/integrations` (integrationMarketplaceRoutes,
// which carries a `GET /:id`) is exactly such a shared prefix here.
//
// READ_ROLES, matching `GET /status`: this reads data the company already
// owns, and gating it more tightly than the connection state that describes it
// would leave `manager` able to see that a sync ran but not what it pulled.
// Deliberately NOT SYNC_ROLES — reading an import is not authorising one — and
// `service_provider` stays excluded for the same reason it is excluded from
// /sync: an outside accountant or law firm should not read the general ledger.
//
// Not audited, unlike its neighbours on this router. `auditAction` is carried
// by the state-CHANGING routes here (#768); an audit row per page view would
// bury the connect/sync/disconnect entries that trail exists to surface.
router.get('/transactions', hasRole(READ_ROLES), accountingTransactionController.listTransactions);

module.exports = router;
module.exports.SYNC_ROLES = SYNC_ROLES;
module.exports.READ_ROLES = READ_ROLES;
module.exports.CONNECT_ROLES = CONNECT_ROLES;
