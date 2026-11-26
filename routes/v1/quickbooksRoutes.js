'use strict';

/**
 * QuickBooks Integration Routes - v1
 * Issue #763 (epic #759)
 * Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md section 8
 *
 * Mounted at /api/v1/integrations/quickbooks
 *
 *   POST /sync    — pull transactions (initial / incremental / manual)
 *   GET  /status   — connection state for the settings panel
 *
 * The OAuth connect/callback and DELETE endpoints from PRD section 8 belong to
 * #760 and are deliberately not stubbed here: an unimplemented route that
 * answers 200 is worse than one that 404s, because the UI cannot tell the
 * difference between "connected" and "not built yet".
 *
 * RBAC: a sync reads a company's entire accounting ledger and writes rows that
 * drive reconciliation, so it is restricted to the roles that own financial
 * configuration. `service_provider` is deliberately EXCLUDED — an outside
 * accountant or law firm holding that role should not be able to trigger a
 * pull of the full general ledger. `accountant` is included because
 * reconciliation is precisely their job.
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const quickbooksSyncController = require('../../controllers/quickbooksSyncController');

router.use(authenticateToken);

const SYNC_ROLES = ['super_admin', 'admin', 'founder', 'accountant'];
const READ_ROLES = ['super_admin', 'admin', 'founder', 'accountant', 'manager'];

router.post('/sync', hasRole(SYNC_ROLES), quickbooksSyncController.syncNow);
router.get('/status', hasRole(READ_ROLES), quickbooksSyncController.getStatus);

module.exports = router;
module.exports.SYNC_ROLES = SYNC_ROLES;
module.exports.READ_ROLES = READ_ROLES;
