/**
 * Integration Marketplace Routes
 * Issue #202: Build Integration Marketplace Backend
 */
const express = require('express');
const router = express.Router();

// Issue #1339: the three catalog-mutation routes below are gated to
// 'super_admin' ONLY. IntegrationMarketplaceItem is the shared platform
// catalog every tenant browses and installs from, and it carries no tenancy
// field — so mutating it is a platform action, and per #1007/#1008 plain
// 'admin' is company-scoped. The handlers refuse independently as well, so
// this gate is defence in depth rather than the sole control; narrowing it
// here means a tenant admin gets a clear 403 from the gate instead of reaching
// a handler that has to refuse them.
//
// The READ routes deliberately still admit company-scoped roles: a tenant
// admin choosing an integration to install must be able to browse the catalog.
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const integrationMarketplaceController = require('../../controllers/integrationMarketplaceController');
const integrationConnectController = require('../../controllers/integrationConnectController');
const clerkIntegrationController = require('../../controllers/clerkIntegrationController');
const githubIntegrationController = require('../../controllers/githubIntegrationController');

// Apply authentication middleware to all routes
router.use(authenticateToken);

// --- User integration connections (#582) ---
// GET /api/v1/integrations/connected
router.get('/connected', hasRole(['super_admin', 'admin']), integrationConnectController.getConnectedIntegrations);
// POST /api/v1/integrations/connect
router.post('/connect', hasRole(['super_admin', 'admin']), integrationConnectController.connectIntegration);
// POST /api/v1/integrations/disconnect
router.post('/disconnect', hasRole(['super_admin', 'admin']), integrationConnectController.disconnectIntegration);

// Get all marketplace listings
// GET /api/v1/integrations/marketplace
router.get('/marketplace', hasRole(['super_admin', 'admin']), integrationMarketplaceController.getMarketplaceListings);

// Get integration categories
// GET /api/v1/integrations/categories
router.get('/categories', hasRole(['super_admin', 'admin']), integrationMarketplaceController.getCategories);

// Get installed integrations for a company
// GET /api/v1/integrations/installed
router.get('/installed', hasRole(['super_admin', 'admin']), integrationMarketplaceController.getInstalledIntegrations);

// --- Clerk integration (Issues #618, #619) ---
// GET  /api/v1/integrations/clerk/status
router.get('/clerk/status', hasRole(['super_admin', 'admin']), clerkIntegrationController.getStatus);
// POST /api/v1/integrations/clerk/connect  — customer pastes their sk_live_xxx key
router.post('/clerk/connect', hasRole(['super_admin', 'admin']), clerkIntegrationController.connect);
// DELETE /api/v1/integrations/clerk/disconnect
router.delete('/clerk/disconnect', hasRole(['super_admin', 'admin']), clerkIntegrationController.disconnect);
// POST /api/v1/integrations/clerk/import  — bulk import with rate-limit safeguards
router.post('/clerk/import', hasRole(['super_admin', 'admin']), clerkIntegrationController.importUsers);

// --- GitHub integration (Issue #2323) — Personal Access Token, same shape as Clerk ---
// GET  /api/v1/integrations/github/status
router.get('/github/status', hasRole(['super_admin', 'admin']), githubIntegrationController.getStatus);
// POST /api/v1/integrations/github/connect  — customer pastes their ghp_xxx / github_pat_xxx token
router.post('/github/connect', hasRole(['super_admin', 'admin']), githubIntegrationController.connect);
// DELETE /api/v1/integrations/github/disconnect
router.delete('/github/disconnect', hasRole(['super_admin', 'admin']), githubIntegrationController.disconnect);

// Get integration details
// GET /api/v1/integrations/:id
router.get('/:id', hasRole(['super_admin', 'admin']), integrationMarketplaceController.getIntegrationDetails);

// Get integration statistics
// GET /api/v1/integrations/:id/stats
router.get('/:id/stats', hasRole(['super_admin', 'admin']), integrationMarketplaceController.getIntegrationStats);

// Get configuration for an installed integration
// GET /api/v1/integrations/:id/config
router.get('/:id/config', hasRole(['super_admin', 'admin']), integrationMarketplaceController.getConfiguration);

// Create a new marketplace item
// POST /api/v1/integrations
router.post('/', hasRole(['super_admin']), integrationMarketplaceController.createMarketplaceItem);

// Install an integration
// POST /api/v1/integrations/:id/install
router.post('/:id/install', hasRole(['super_admin', 'admin']), integrationMarketplaceController.installIntegration);

// Test connection for an installed integration
// POST /api/v1/integrations/:id/test
router.post('/:id/test', hasRole(['super_admin', 'admin']), integrationMarketplaceController.testConnection);

// Update a marketplace item
// PUT /api/v1/integrations/:id
router.put('/:id', hasRole(['super_admin']), integrationMarketplaceController.updateMarketplaceItem);

// Update configuration for an installed integration
// PUT /api/v1/integrations/:id/config
router.put('/:id/config', hasRole(['super_admin', 'admin']), integrationMarketplaceController.updateConfiguration);

// Delete a marketplace item
// DELETE /api/v1/integrations/:id
router.delete('/:id', hasRole(['super_admin']), integrationMarketplaceController.deleteMarketplaceItem);

// Uninstall an integration
// DELETE /api/v1/integrations/:id/uninstall
router.delete('/:id/uninstall', hasRole(['super_admin', 'admin']), integrationMarketplaceController.uninstallIntegration);

module.exports = router;
