const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { requireUserNotAgent, hasRole } = require('../../middleware/rbacMiddleware');
const apiKeyController = require('../../controllers/apiKeyController');

// Agents cannot create, list, or revoke API keys
router.use(authenticateToken);
router.use(requireUserNotAgent);

// Issue #2198: 'founder' is the role every self-registered company's owner
// actually holds — a distinct role from 'admin' in rbacMiddleware (not an
// alias). It is the company-owner role, carrying read/write on companies,
// equity, compliance and documents at parity with admin for everything else
// company-scoped, and sibling owner-gated routers (accessGroupRoutes,
// accountantRoutes, accessPolicyRoutes, advancedAnalyticsRoutes, ...) already
// list it. Omitting it here made the Claude MCP integration the dashboard
// advertises to exactly that role unreachable for a single-founder company.
// API keys are company-scoped in the controller itself (listApiKeys/
// revokeApiKey confine to req.user.companyId), so admitting the owner role at
// the gate does not widen cross-tenant access.
const API_KEY_OWNER_ROLES = ['super_admin', 'admin', 'founder'];

router.post('/', hasRole(API_KEY_OWNER_ROLES), apiKeyController.createApiKey);
router.get('/', hasRole(API_KEY_OWNER_ROLES), apiKeyController.listApiKeys);
router.delete('/:keyId', hasRole(API_KEY_OWNER_ROLES), apiKeyController.revokeApiKey);

module.exports = router;
