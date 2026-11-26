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
 * /callback carries the same gate as /connect. It is reached by a browser
 * redirect from Intuit, so it must still be an authenticated session of the
 * company whose signed state it presents — the state check alone would let any
 * authenticated caller complete a flow they did not start.
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const quickbooksSyncController = require('../../controllers/quickbooksSyncController');
const quickbooksOAuthController = require('../../controllers/quickbooksOAuthController');

router.use(authenticateToken);

const SYNC_ROLES = ['super_admin', 'admin', 'founder', 'accountant'];
const READ_ROLES = ['super_admin', 'admin', 'founder', 'accountant', 'manager'];
const CONNECT_ROLES = ['super_admin', 'admin', 'founder'];

// #760 — OAuth lifecycle
router.get('/connect', hasRole(CONNECT_ROLES), quickbooksOAuthController.connect);
router.get('/callback', hasRole(CONNECT_ROLES), quickbooksOAuthController.callback);
router.delete('/', hasRole(CONNECT_ROLES), quickbooksOAuthController.disconnect);

// #763 — sync + status
router.post('/sync', hasRole(SYNC_ROLES), quickbooksSyncController.syncNow);
router.get('/status', hasRole(READ_ROLES), quickbooksSyncController.getStatus);

module.exports = router;
module.exports.SYNC_ROLES = SYNC_ROLES;
module.exports.READ_ROLES = READ_ROLES;
module.exports.CONNECT_ROLES = CONNECT_ROLES;
