/**
 * Document Template Catalog Routes (v1)
 * Issue #2275: expose the document-template library over the API.
 *
 * Read-only routes for the global grant-letter / legal document template
 * library, mounted at /api/v1/document-templates.
 *
 * Routes:
 *   GET /api/v1/document-templates            — list the library (metadata)
 *   GET /api/v1/document-templates?category=  — filtered by category label/slug
 *   GET /api/v1/document-templates/categories — distinct categories
 *   GET /api/v1/document-templates/:id        — one template with body + merge fields
 *
 * JWT is required on every route (authenticateToken → 401 when absent). The
 * catalog is global/shared boilerplate, not company data, so there is no
 * tenant scoping — every authenticated role may read it, mirroring the
 * read-tier of reportLibraryRoutes (Issue #918).
 *
 * This is DISTINCT from documentTemplateRoutes.js (Issue #193, mounted at
 * /api/v1/templates), which is the per-company CRUD template store, and from
 * /api/v1/equity-grants/templates, which serves grant-config/vesting presets.
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const documentTemplateCatalogController = require('../../controllers/documentTemplateCatalogController');

// Every route requires authentication.
router.use(authenticateToken);

// Read-tier: all roles may read the shared library (defence-in-depth role gate;
// no mutation routes exist here).
const READ_ROLES = [
  'super_admin',
  'admin',
  'founder',
  'accountant',
  'manager',
  'service_provider',
  'investor',
  'employee',
  'client',
];

// Categories must be declared before the parameterised /:id route so the
// literal 'categories' is not matched as a template id.
router.get('/categories', hasRole(READ_ROLES), documentTemplateCatalogController.listCategories);

// List the template library (supports ?category= filter).
router.get('/', hasRole(READ_ROLES), documentTemplateCatalogController.listTemplates);

// Fetch one template (with body + merge fields).
router.get('/:id', hasRole(READ_ROLES), documentTemplateCatalogController.getTemplateById);

module.exports = router;
