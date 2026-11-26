/**
 * DocumentTemplate Controller
 * Issue #193: Implement Document Template System
 *
 * API controller for managing document templates including:
 * - CRUD operations for templates
 * - Template generation with variable substitution
 * - Category management
 * - Template preview and clone functionality
 */

const documentTemplateService = require('../services/documentTemplateService');


// Issues #988 / #989: companyId arrived from the client and was never compared
// against req.user.companyId. The route gate only proves the caller holds a
// privileged role at SOME company. resolveTargetCompanyId honours an override
// only for admin/super_admin; everyone else is pinned to their JWT company,
// and a non-admin with no resolvable company gets nothing rather than
// everything (the #834 falsy-fallback shape).
const { resolveTargetCompanyId,
  PLATFORM_ROLES,
} = require('../middleware/companyScope');
// Issue #1007/#1008: this file used to define its own
// `SCOPE_ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const SCOPE_ADMIN_ROLES = PLATFORM_ROLES;
const isScopeAdmin = (req) =>
  SCOPE_ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Create a new document template
 */
exports.createTemplate = async (req, res) => {
  try {
    const templateData = {
      ...req.body,
      createdBy: req.user._id || req.body.createdBy
    };

    const template = await documentTemplateService.createTemplate(templateData);
    res.status(201).json(template);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get templates with filtering and pagination
 */
exports.getTemplates = async (req, res) => {
  try {
    // Issue #1030: documentTemplateService.getTemplates builds its query as
    // `if (companyId) query.companyId = companyId`, so a FALSY company means
    // no company filter — every tenant's templates. Pinning the company
    // (#988) was necessary but not sufficient; the absence case has to be
    // refused too.
    const scopedCompanyIdOrRefuse = resolveTargetCompanyId(req);
    if (!scopedCompanyIdOrRefuse && !isScopeAdmin(req)) {
      return res.status(200).json({ templates: [], count: 0, skip: 0, limit: 0 });
    }

    const options = {
      companyId: scopedCompanyIdOrRefuse,
      category: req.query.category,
      isActive: req.query.isActive !== undefined ? req.query.isActive === 'true' : undefined,
      tags: req.query.tags ? (Array.isArray(req.query.tags) ? req.query.tags : [req.query.tags]) : undefined,
      skip: req.query.skip ? parseInt(req.query.skip, 10) : 0,
      limit: req.query.limit ? parseInt(req.query.limit, 10) : 50
    };

    const result = await documentTemplateService.getTemplates(options);
    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get a template by ID
 */
exports.getTemplateById = async (req, res) => {
  try {
    const { id } = req.params;
    const template = await documentTemplateService.getTemplateById(id);

    if (!template) {
      return res.status(404).json({ message: 'Template not found' });
    }

    res.status(200).json(template);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update a template
 */
exports.updateTemplate = async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = {
      ...req.body,
      updatedBy: req.user._id || req.body.updatedBy
    };

    const template = await documentTemplateService.updateTemplate(id, updateData);
    res.status(200).json(template);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Delete a template (soft or hard)
 */
exports.deleteTemplate = async (req, res) => {
  try {
    const { id } = req.params;
    const hard = req.query.hard === 'true';

    const result = await documentTemplateService.deleteTemplate(id, { hard });

    res.status(200).json({
      message: hard ? 'Template permanently deleted' : 'Template deactivated',
      ...result
    });
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Generate a document from a template with variable substitution
 */
exports.generateDocument = async (req, res) => {
  try {
    const { id } = req.params;
    const { variables } = req.body;

    const generatedDoc = await documentTemplateService.generateDocument(id, variables || {});
    res.status(200).json(generatedDoc);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    if (error.message.includes('Missing required variables')) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get template categories
 */
exports.getCategories = async (req, res) => {
  try {
    const { companyId } = req.query;

    if (companyId) {
      // Return categories with counts for the company
      const categoriesWithCounts = await documentTemplateService.getCategoriesWithCounts(companyId);
      return res.status(200).json({ categories: categoriesWithCounts });
    }

    // Return all available categories
    const categories = await documentTemplateService.getCategories();
    res.status(200).json({ categories });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Generate a preview of a template with sample values
 */
exports.previewTemplate = async (req, res) => {
  try {
    const { id } = req.params;

    const preview = await documentTemplateService.previewTemplate(id);
    res.status(200).json(preview);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Clone an existing template
 */
exports.cloneTemplate = async (req, res) => {
  try {
    const { id } = req.params;
    const { name } = req.body;

    const clonedTemplate = await documentTemplateService.cloneTemplate(id, {
      name,
      createdBy: req.user._id || req.body.createdBy
    });

    res.status(201).json(clonedTemplate);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Search templates
 */
exports.searchTemplates = async (req, res) => {
  try {
    const { companyId, q: searchTerm, skip, limit } = req.query;

    if (!searchTerm) {
      return res.status(400).json({ error: 'Search term (q) is required' });
    }

    const options = {
      skip: skip ? parseInt(skip, 10) : 0,
      limit: limit ? parseInt(limit, 10) : 50
    };

    const results = await documentTemplateService.searchTemplates(companyId, searchTerm, options);
    res.status(200).json(results);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
