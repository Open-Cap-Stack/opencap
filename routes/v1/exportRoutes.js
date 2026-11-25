/**
 * Export Routes
 *
 * Provides CSV/XLSX download endpoints for cap table, stakeholders,
 * and documents.
 */

const express = require('express');
const router = express.Router();
const exportController = require('../../controllers/exportController');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole, hasAgentCapability } = require('../../middleware/rbacMiddleware');
const { requirePaymentOrAuth } = require('../../middleware/x402PaymentMiddleware');

/**
 * Authorize /cap-table for both human users and agent-typed tokens.
 *
 * hasRole() alone (issue #792) rejects every agent token outright: an agent
 * JWT carries `type: 'agent'` + `capabilities`, never a `role`, so
 * `roles.includes(req.user.role)` is always false for it — hasAgentCapability()
 * was fully implemented but never wired to any route, making self-provisioned
 * agent tokens unable to reach the one resource x402 actually meters, no
 * matter how correctly they were issued or what they paid.
 *
 * hasAgentCapability() already no-ops (calls next()) for non-agent requests,
 * so it can't simply be stacked in front of hasRole() — an authorized human
 * would sail through it, but hasRole() still can't be skipped for an
 * authorized agent. Branching on req.user.type here keeps each check exactly
 * as strict as before for its own principal type.
 */
function authorizeCapTableExport(req, res, next) {
  if (req.user?.type === 'agent') {
    return hasAgentCapability('read:cap-table')(req, res, next);
  }
  return hasRole(['super_admin', 'admin', 'founder', 'accountant'])(req, res, next);
}

// /cap-table is OpenCap Stack's one metered, agent-purchasable resource
// (issue #201; terms published in public/.well-known/ucp and
// public/.well-known/x402). requirePaymentOrAuth sits in FRONT of
// authenticateToken and fires only for requests carrying no credential at
// all, turning what would be a bare 401 into a real x402 402 challenge an
// agent can act on. Any request with a credential falls straight through to
// the unchanged authenticateToken + authorizeCapTableExport chain — payment
// never substitutes for authentication or authorization.
router.get('/cap-table', requirePaymentOrAuth(), authenticateToken, authorizeCapTableExport, exportController.exportCapTable);
router.get('/stakeholders', authenticateToken, hasRole(['super_admin', 'admin', 'founder', 'accountant']), exportController.exportStakeholders);
router.get('/documents', authenticateToken, hasRole(['super_admin', 'admin', 'founder', 'accountant']), exportController.exportDocuments);

module.exports = router;
