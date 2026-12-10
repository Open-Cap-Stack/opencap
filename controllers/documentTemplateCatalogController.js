/**
 * Document Template Catalog Controller
 * Issue #2275: expose the document-template library over the API.
 *
 * Thin controller: it reads the request, delegates to
 * documentTemplateCatalogService, and shapes the response. All catalog logic
 * (filtering, lookup) lives in the service.
 *
 * Endpoints (mounted at /api/v1/document-templates):
 *   GET /                 — list the template library (id, name, category, description)
 *   GET /?category=equity — same, filtered by category label or slug
 *   GET /categories       — the distinct categories (for UI filter tabs)
 *   GET /:id              — one template with its body + merge fields
 *
 * Read-only. JWT is required (enforced by the route's authenticateToken); the
 * catalog is global/shared, so there is no tenant scoping.
 */

const documentTemplateCatalogService = require('../services/documentTemplateCatalogService');

/**
 * GET /api/v1/document-templates
 * Optional ?category= filter (label or slug, case-insensitive).
 */
const listTemplates = (req, res) => {
  try {
    const templates = documentTemplateCatalogService.listTemplates({
      category: req.query.category,
    });
    return res.status(200).json({
      success: true,
      data: templates,
      count: templates.length,
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * GET /api/v1/document-templates/categories
 * Declared before the /:id handler by the route file so 'categories' is not
 * swallowed as a template id.
 */
const listCategories = (req, res) => {
  try {
    const categories = documentTemplateCatalogService.listCategories();
    return res.status(200).json({
      success: true,
      data: categories,
      count: categories.length,
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * GET /api/v1/document-templates/:id
 * Returns the full template including body and merge fields, or 404.
 */
const getTemplateById = (req, res) => {
  try {
    const template = documentTemplateCatalogService.getTemplateById(req.params.id);
    if (!template) {
      return res.status(404).json({
        success: false,
        error: `Document template not found: ${req.params.id}`,
      });
    }
    return res.status(200).json({ success: true, data: template });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

module.exports = {
  listTemplates,
  listCategories,
  getTemplateById,
};
