/**
 * Document Template Service
 * Issue #193: Implement Document Template System
 *
 * Provides template management functionality including:
 * - CRUD operations for templates
 * - Variable extraction and substitution
 * - Template generation with variable values
 * - Category management
 */

const { v4: uuidv4 } = require('uuid');
const databaseAdapter = require('./databaseAdapter');
// Issue #1971: the model's validateVariables/generate/preview are MODULE-LEVEL
// functions taking the template as their first argument — NOT instance methods
// on a row. This service called them as `template.validateVariables(vars)`,
// which is both the wrong shape and a property that never exists, so the
// validation never ran. Imported as a whole here so the real functions are
// reachable; TEMPLATE_CATEGORIES stays destructured for its existing callers.
const DocumentTemplate = require('../models/DocumentTemplate');
const { TEMPLATE_CATEGORIES } = DocumentTemplate;

class DocumentTemplateService {
  /**
   * Generate a unique template ID
   * @returns {string} Template ID
   */
  _generateTemplateId() {
    const timestamp = Date.now().toString(36);
    const random = uuidv4().slice(0, 8);
    return `TMPL-${timestamp}-${random}`.toUpperCase();
  }

  /**
   * Create a new document template
   * @param {Object} templateData - Template data
   * @returns {Promise<Object>} Created template
   */
  async createTemplate(templateData) {
    const {
      companyId,
      name,
      description,
      category,
      content,
      htmlContent,
      variables,
      tags,
      metadata,
      createdBy
    } = templateData;

    // Validate required fields
    if (!companyId) {
      throw new Error('companyId is required');
    }
    if (!name) {
      throw new Error('name is required');
    }
    if (!category) {
      throw new Error('category is required');
    }
    if (!content) {
      throw new Error('content is required');
    }
    if (!createdBy) {
      throw new Error('createdBy is required');
    }

    const templateRecord = {
      templateId: templateData.templateId || this._generateTemplateId(),
      companyId,
      name,
      description,
      category,
      content,
      htmlContent,
      variables: variables || [],
      tags: tags || [],
      version: 1,
      isActive: true,
      metadata: metadata || {},
      createdBy
    };

    return await databaseAdapter.create('DocumentTemplate', templateRecord);
  }

  /**
   * Get templates with filtering and pagination
   * @param {Object} options - Query options
   * @returns {Promise<Object>} Templates list with metadata
   */
  async getTemplates(options = {}) {
    const {
      companyId,
      category,
      tags,
      isActive,
      skip = 0,
      limit = 50,
      sort = { createdAt: -1 }
    } = options;

    const query = {};

    if (companyId) {
      query.companyId = companyId;
    }

    if (category) {
      query.category = category;
    }

    if (tags && tags.length > 0) {
      query.tags = { $in: tags };
    }

    if (isActive !== undefined) {
      query.isActive = isActive;
    }

    const templates = await databaseAdapter.find('DocumentTemplate', query, {
      skip,
      limit,
      sort
    });

    return {
      templates,
      count: templates.length,
      skip,
      limit
    };
  }

  /**
   * Get a template by its ID
   * @param {string} templateId - The template ID
   * @returns {Promise<Object|null>} Template or null
   */
  async getTemplateById(templateId) {
    return await databaseAdapter.findById('DocumentTemplate', templateId);
  }

  /**
   * Update a template
   * @param {string} templateId - The template ID
   * @param {Object} updateData - Data to update
   * @returns {Promise<Object>} Updated template
   */
  async updateTemplate(templateId, updateData) {
    const { name, description, category, content, htmlContent, variables, tags, metadata, updatedBy } = updateData;

    const updateFields = {};

    if (name !== undefined) updateFields.name = name;
    if (description !== undefined) updateFields.description = description;
    if (category !== undefined) updateFields.category = category;
    if (content !== undefined) updateFields.content = content;
    if (htmlContent !== undefined) updateFields.htmlContent = htmlContent;
    if (variables !== undefined) updateFields.variables = variables;
    if (tags !== undefined) updateFields.tags = tags;
    if (metadata !== undefined) updateFields.metadata = metadata;
    if (updatedBy !== undefined) updateFields.updatedBy = updatedBy;

    // Increment version on content changes
    updateFields.$inc = { version: 1 };

    const result = await databaseAdapter.findByIdAndUpdate(
      'DocumentTemplate',
      templateId,
      updateFields,
      { new: true }
    );

    if (!result) {
      throw new Error('Template not found');
    }

    return result;
  }

  /**
   * Delete a template (soft or hard delete)
   * @param {string} templateId - The template ID
   * @param {Object} options - Delete options
   * @returns {Promise<Object>} Deleted template or delete result
   */
  async deleteTemplate(templateId, options = {}) {
    const { hard = false } = options;

    if (hard) {
      const result = await databaseAdapter.findByIdAndDelete('DocumentTemplate', templateId);
      if (!result) {
        throw new Error('Template not found');
      }
      return result;
    }

    // Soft delete - set isActive to false
    const result = await databaseAdapter.findByIdAndUpdate(
      'DocumentTemplate',
      templateId,
      { isActive: false },
      { new: true }
    );

    if (!result) {
      throw new Error('Template not found');
    }

    return result;
  }

  /**
   * Generate a document from a template with variable substitution
   * @param {string} templateId - The template ID
   * @param {Object} variables - Variables to substitute
   * @returns {Promise<Object>} Generated document content
   */
  async generateDocument(templateId, variables) {
    const template = await databaseAdapter.findById('DocumentTemplate', templateId);

    if (!template) {
      throw new Error('Template not found');
    }

    // Validate required variables.
    //
    // Issue #1971: this was `if (template.validateVariables) { … }`, and that
    // property NEVER exists — the model declares
    // validateVariables/generate/preview as module-level functions taking the
    // template first, `databaseAdapter.findById` returns a plain unwrapped
    // row, and the model does no hydration at all. So the guard was dead and
    // validation never ran: a template rendered with literal
    // `{{placeholders}}` and this method answered success.
    //
    // Worse than a 500, because equityGrantController:60 generates a Stock
    // Option Agreement through here and PERSISTS it with
    // `status: 'pending_signature'` — a stored legal document, queued for
    // signature, carrying unsubstituted template syntax where a party name or
    // share count belongs. The tell was documentTemplateController:233's
    // correct `400 Missing required variables` branch, which could never fire.
    //
    // NO TRUTHINESS GUARD, deliberately: `if (DocumentTemplate.validateVariables)`
    // would be the same bug with a longer name. A step that must always run
    // must not sit behind a condition, and the function is statically imported.
    const validation = DocumentTemplate.validateVariables(template, variables);
    if (!validation.isValid) {
      throw new Error(`Missing required variables: ${validation.missingVariables.join(', ')}`);
    }

    // Generate the document with variable substitution.
    //
    // Routed through the model rather than this file's `_processTemplate`,
    // which was a BYTE-EQUIVALENT duplicate of DocumentTemplate.generate:
    // same /\{\{([^}]+)\}\}/g, same dotted-path nested access, same
    // defaultValue fallback, same { content, htmlContent } return. Verified
    // before changing the call — had the two differed, this would have altered
    // the output of every document the system produces rather than only
    // restoring a validation.
    //
    // That duplication is also what hid the defect: the fallback worked, so
    // nothing looked broken. Two copies of one rule is the #984/#1130 shape.
    return DocumentTemplate.generate(template, variables);
  }

  /**
   * Process template content with variable substitution (fallback method)
   * @param {Object} template - The template object
   * @param {Object} variables - Variables to substitute
   * @returns {Object} Processed content
   */
  _processTemplate(template, variables) {
    const processText = (text) => {
      if (!text) return text;
      return text.replace(/\{\{([^}]+)\}\}/g, (match, varName) => {
        const trimmedName = varName.trim();
        const parts = trimmedName.split('.');
        let value = variables;
        for (const part of parts) {
          if (value && typeof value === 'object' && part in value) {
            value = value[part];
          } else {
            const varDef = (template.variables || []).find(v => v.name === trimmedName);
            return varDef && varDef.defaultValue ? varDef.defaultValue : match;
          }
        }
        return value !== undefined ? String(value) : match;
      });
    };

    return {
      content: processText(template.content),
      htmlContent: processText(template.htmlContent)
    };
  }

  /**
   * Get all available template categories
   * @returns {Promise<Array<string>>} List of categories
   */
  async getCategories() {
    return TEMPLATE_CATEGORIES;
  }

  /**
   * Get categories with template counts for a company
   * @param {string} companyId - The company ID
   * @returns {Promise<Array<Object>>} Categories with counts
   */
  async getCategoriesWithCounts(companyId) {
    const templates = await databaseAdapter.find('DocumentTemplate', {
      companyId,
      isActive: true
    });

    const counts = {};
    for (const template of templates) {
      const category = template.category;
      counts[category] = (counts[category] || 0) + 1;
    }

    return Object.entries(counts).map(([category, count]) => ({
      category,
      count
    }));
  }

  /**
   * Generate a preview with sample values
   * @param {string} templateId - The template ID
   * @returns {Promise<Object>} Preview content
   */
  async previewTemplate(templateId) {
    const template = await databaseAdapter.findById('DocumentTemplate', templateId);

    if (!template) {
      throw new Error('Template not found');
    }

    if (template.preview) {
      return template.preview();
    }

    // Fallback: build sample values from variable definitions
    const sampleVariables = {};
    for (const varDef of (template.variables || [])) {
      sampleVariables[varDef.name] = varDef.sampleValue || varDef.defaultValue || `[${varDef.name}]`;
    }

    return this._processTemplate(template, sampleVariables);
  }

  /**
   * Clone an existing template
   * @param {string} sourceTemplateId - Source template ID
   * @param {Object} options - Clone options
   * @returns {Promise<Object>} Cloned template
   */
  async cloneTemplate(sourceTemplateId, options) {
    const { name, createdBy } = options;

    const sourceTemplate = await databaseAdapter.findById('DocumentTemplate', sourceTemplateId);

    if (!sourceTemplate) {
      throw new Error('Source template not found');
    }

    const cloneData = {
      templateId: this._generateTemplateId(),
      companyId: sourceTemplate.companyId,
      name: name || `Copy of ${sourceTemplate.name}`,
      description: sourceTemplate.description,
      category: sourceTemplate.category,
      content: sourceTemplate.content,
      htmlContent: sourceTemplate.htmlContent,
      variables: sourceTemplate.variables || [],
      tags: sourceTemplate.tags || [],
      version: 1,
      isActive: true,
      metadata: { clonedFrom: sourceTemplateId },
      createdBy
    };

    return await databaseAdapter.create('DocumentTemplate', cloneData);
  }

  /**
   * Search templates by name and description
   * @param {string} companyId - The company ID
   * @param {string} searchTerm - Search term
   * @param {Object} options - Search options
   * @returns {Promise<Object>} Search results
   */
  async searchTemplates(companyId, searchTerm, options = {}) {
    const { skip = 0, limit = 50 } = options;

    // Issue #2017 (site 1 of four). This built:
    //
    //   const searchRegex = new RegExp(searchTerm, 'i');
    //   { companyId, isActive: true,
    //     $or: [{ name: searchRegex }, { description: searchRegex },
    //           { tags: searchRegex }] }
    //
    // and ZeroDB implements NEITHER `$or` NOR `$regex`. Both of its matchers
    // get it wrong, in opposite directions:
    //
    //   _localMatchesFilter (zerodbService.js:2526) has no `$or` branch, so it
    //     falls through to `actual === value` with `actual` undefined and
    //     `value` an array — never equal, so a true hit is DISCARDED.
    //   _rowMatchesFilterExactly (:1368) does
    //     `if (val && typeof val === 'object') return true; // skip $operators`
    //     and `typeof [] === 'object'`, so the `$or` is SKIPPED and a true miss
    //     is KEPT.
    //
    // So the local path returned zero rows and the remote path returned every
    // active template in the company, whatever `q` was. The search box was
    // decorative.
    //
    // AND SITE 1 WAS WORSE THAN THE OTHER THREE: a bare `RegExp`, not even
    // `{ $regex }`. Measured —
    //
    //   JSON.stringify({ $or: [{ name: /Series/i }] })
    //     -> {"$or":[{"name":{}}]}
    //
    // `JSON.stringify` renders a RegExp as `{}`, so the search term was
    // PHYSICALLY ABSENT from the request body. That is why this site is fixed
    // here while #2017's other three wait on its shared decision: whichever
    // option is chosen for them, there would still be no term on the wire for
    // it to act on, so for this one endpoint fetch-then-filter is not a
    // preference, it is the only thing that can work.
    //
    // Fetch-then-filter is also already this codebase's settled answer to this
    // exact gap, with four reference implementations that each say so in a
    // comment: `authController` (4 sites), `valuationPartnerController:200`,
    // `models/DocumentFolder.js:203`, `services/valuationAuditService.js:211`.
    // Not inventing a fifth approach.
    //
    // PAGINATION MOVED, AND IT HAD TO. `skip`/`limit` were passed to the
    // adapter, i.e. applied BEFORE any matching. With the match in JS, paging
    // first would page an unfiltered set and return a page of the wrong 50
    // templates — the search would look like it worked and be answering a
    // different question. The adapter call is now scope-only and paging is
    // applied to the matched set.
    //
    // LOAD, stated rather than implied: this reads one company's active
    // templates per search. That is the performance question #2017's shared
    // decision exists to answer for the other three sites, and this fix does
    // NOT settle it for them — a company's template library is a bounded,
    // human-curated set, which is not true of the report library or financial
    // reports.
    const matches = (await databaseAdapter.find(
      'DocumentTemplate',
      { companyId, isActive: true },
      { sort: { name: 1 } }
    )) || [];

    const matched = matches.filter((t) => this._templateMatchesSearch(t, searchTerm));

    const offset = Number.isFinite(skip) && skip > 0 ? skip : 0;
    const size = Number.isFinite(limit) && limit > 0 ? limit : 50;
    const templates = matched.slice(offset, offset + size);

    return {
      templates,
      // The size of THIS page, as before — `templates.length` was the previous
      // contract and the controller returns it to the client unchanged. The
      // matched total is reported separately so a caller can page without
      // having to infer it.
      count: templates.length,
      totalCount: matched.length,
      searchTerm
    };
  }

  /**
   * Does one template row match a free-text search term?
   *
   * Issue #2017: a plain case-insensitive substring test, not a RegExp built
   * from the term. The term is user-supplied via `?q=`, and `new
   * RegExp(userInput)` is both a ReDoS surface and wrong for a search box — a
   * user typing `C++ Agreement` or `(draft)` would get "Invalid regular
   * expression" or silently different semantics from what they typed. The old
   * code's RegExp never reached the store, so this is not a behaviour anyone
   * could have depended on.
   *
   * `tags` is declared `type: 'array'` (models/DocumentTemplate.js:47), so it
   * is matched per element. The original `{ tags: searchRegex }` would have
   * needed Mongo's implicit array semantics, which ZeroDB does not have either.
   *
   * @param {Object} template - a DocumentTemplate row as stored
   * @param {string} searchTerm
   * @returns {boolean}
   */
  _templateMatchesSearch(template, searchTerm) {
    if (!template || typeof template !== 'object') return false;

    const term = String(searchTerm == null ? '' : searchTerm).trim().toLowerCase();
    // An empty term matches nothing rather than everything. The controller
    // already refuses a missing `q` with a 400, so this is the defensive half:
    // "match every template" is the exact wrong answer this issue is about.
    if (!term) return false;

    const contains = (value) =>
      typeof value === 'string' && value.toLowerCase().includes(term);

    if (contains(template.name)) return true;
    if (contains(template.description)) return true;

    const tags = template.tags;
    if (Array.isArray(tags)) return tags.some(contains);
    // A row whose `tags` is a bare string rather than an array is storable
    // (#1189: the base model enforces no declared schema), so it is matched
    // rather than skipped.
    return contains(tags);
  }
}

module.exports = new DocumentTemplateService();
