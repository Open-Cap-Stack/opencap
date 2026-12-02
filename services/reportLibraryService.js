/**
 * Report Library Service
 * Issue #199: Add Report Library Categorization
 *
 * Service for managing report library including:
 * - Category management (CRUD operations)
 * - Template management (CRUD operations)
 * - Library listing with search and filtering
 * - Report sharing functionality
 */

const databaseAdapter = require('./databaseAdapter');
const { v4: uuidv4 } = require('uuid');
const { isValidEmailFormat } = require('../utils/emailFormat');
// Issue #1889: ZeroDB returns numeric fields as STRINGS (#1220) and `+`
// concatenates. #1784 made this the single definition of the rule.
const { numericField } = require('../utils/numericField');
const { KEYWORD_SEARCH_SCAN_LIMIT, rowMatchesKeyword } = require('../utils/keywordSearch');

/**
 * Default report categories
 */
const DEFAULT_CATEGORIES = [
  {
    slug: 'financial',
    name: 'Financial Reports',
    description: 'Financial statements, metrics, and analysis reports',
    icon: 'chart-line',
    order: 1
  },
  {
    slug: 'compliance',
    name: 'Compliance Reports',
    description: 'Regulatory compliance and audit reports',
    icon: 'shield-check',
    order: 2
  },
  {
    slug: 'operational',
    name: 'Operational Reports',
    description: 'Operational metrics, KPIs, and performance reports',
    icon: 'cog',
    order: 3
  },
  {
    slug: 'equity',
    name: 'Equity Reports',
    description: 'Cap table, vesting, and equity-related reports',
    icon: 'pie-chart',
    order: 4
  },
  {
    slug: 'investor',
    name: 'Investor Reports',
    description: 'Investor communications and updates',
    icon: 'users',
    order: 5
  },
  {
    slug: 'custom',
    name: 'Custom Reports',
    description: 'User-defined custom reports',
    icon: 'file-plus',
    order: 99
  }
];

class ReportLibraryService {
  /**
   * Validate email format
   * @private
   */
  static _validateEmail(email) {
    // Issue #1440: delegates to the one shared validator. The copy that used
    // to live here accepted `user..name@example.com` and a 1-character TLD.
    return isValidEmailFormat(email);
  }

  /**
   * Validate field definition
   * @private
   */
  static _validateFieldDefinition(field) {
    if (!field.name || !field.label || !field.type) {
      return false;
    }
    const validTypes = ['string', 'number', 'currency', 'percentage', 'date', 'datetime', 'boolean', 'array', 'object'];
    return validTypes.includes(field.type);
  }

  // ============================================================================
  // Category Management
  // ============================================================================

  /**
   * Get all report categories
   * @param {Object} filters - Optional filters (status, etc.)
   * @returns {Array} Categories
   */
  static async getCategories(filters = {}) {
    const query = { ...filters };
    return await databaseAdapter.find('ReportCategory', query);
  }

  /**
   * Create a new category
   * @param {Object} data - Category data
   * @returns {Object} Created category
   */
  static async createCategory(data) {
    // Validate required fields
    if (!data.name || !data.slug) {
      throw new Error('Missing required fields: name and slug are required');
    }

    // Check for duplicate slug
    const existing = await databaseAdapter.findOne('ReportCategory', { slug: data.slug });
    if (existing) {
      throw new Error('Category with this slug already exists');
    }

    const categoryData = {
      ...data,
      categoryId: `CAT-${uuidv4().slice(0, 8).toUpperCase()}`,
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date()
    };

    return await databaseAdapter.create('ReportCategory', categoryData);
  }

  /**
   * Update an existing category
   * @param {string} categoryId - Category ID
   * @param {Object} updateData - Data to update
   * @returns {Object} Updated category
   */
  static async updateCategory(categoryId, updateData) {
    const existing = await databaseAdapter.findOne('ReportCategory', { categoryId });
    if (!existing) {
      throw new Error('Category not found');
    }

    // Don't allow updating categoryId
    delete updateData.categoryId;

    // Add updatedAt timestamp
    updateData.updatedAt = new Date();

    await databaseAdapter.findByIdAndUpdate(
      'ReportCategory',
      categoryId,
      updateData,
      { new: true }
    );

    // findByIdAndUpdate returns ZeroDB's modified-count object, never the row;
    // its `new: true` is accepted but has no effect. Returning that straight to
    // the controller is why PUT answered 200 with a body the client can't use.
    // Re-read so callers get the updated record they are documented to receive
    // (issue #961; the lookup itself was fixed at the adapter in #964).
    return await databaseAdapter.findOne('ReportCategory', { categoryId });
  }

  /**
   * Delete a category
   * @param {string} categoryId - Category ID
   * @returns {Object} Deleted category
   */
  static async deleteCategory(categoryId) {
    const existing = await databaseAdapter.findOne('ReportCategory', { categoryId });
    if (!existing) {
      throw new Error('Category not found');
    }

    // Check for associated templates
    const templates = await databaseAdapter.find('ReportTemplate', { categoryId });
    if (templates && templates.length > 0) {
      throw new Error('Cannot delete category with associated templates');
    }

    return await databaseAdapter.findByIdAndDelete('ReportCategory', categoryId);
  }

  /**
   * Get default categories
   * @returns {Array} Default categories configuration
   */
  static getDefaultCategories() {
    return DEFAULT_CATEGORIES;
  }

  /**
   * Initialize default categories if they don't exist
   * @returns {Object} Initialization result
   */
  static async initializeDefaultCategories() {
    const results = {
      created: 0,
      skipped: 0,
      categories: []
    };

    for (const defaultCat of DEFAULT_CATEGORIES) {
      const existing = await databaseAdapter.findOne('ReportCategory', { slug: defaultCat.slug });
      if (!existing) {
        const created = await this.createCategory(defaultCat);
        results.created++;
        results.categories.push(created);
      } else {
        results.skipped++;
      }
    }

    return results;
  }

  // ============================================================================
  // Template Management
  // ============================================================================

  /**
   * Get all report templates
   * @param {Object} filters - Optional filters (categoryId, status, etc.)
   * @param {Object} options - Query options (page, limit, sort)
   * @returns {Array} Templates
   */
  static async getTemplates(filters = {}, options = {}) {
    const query = { ...filters };
    const queryOptions = {
      limit: options.limit || 50,
      skip: options.page ? (options.page - 1) * (options.limit || 50) : 0,
      sort: options.sort || { name: 1 }
    };

    return await databaseAdapter.find('ReportTemplate', query, queryOptions);
  }

  /**
   * Create a new template
   * @param {Object} data - Template data
   * @returns {Object} Created template
   */
  static async createTemplate(data) {
    // Validate required fields
    if (!data.name || !data.categoryId) {
      throw new Error('Missing required fields: name and categoryId are required');
    }

    // Verify category exists
    const category = await databaseAdapter.findOne('ReportCategory', { categoryId: data.categoryId });
    if (!category) {
      throw new Error('Category not found');
    }

    // Validate field definitions if provided
    if (data.fields && data.fields.length > 0) {
      for (const field of data.fields) {
        if (!this._validateFieldDefinition(field)) {
          throw new Error('Invalid field definition: fields must have name, label, and valid type');
        }
      }
    }

    const templateData = {
      ...data,
      templateId: `TPL-${uuidv4().slice(0, 8).toUpperCase()}`,
      status: 'active',
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date()
    };

    return await databaseAdapter.create('ReportTemplate', templateData);
  }

  /**
   * Get template by ID
   * @param {string} templateId - Template ID
   * @returns {Object|null} Template or null
   */
  static async getTemplateById(templateId) {
    return await databaseAdapter.findOne('ReportTemplate', { templateId });
  }

  /**
   * Update an existing template
   * @param {string} templateId - Template ID
   * @param {Object} updateData - Data to update
   * @returns {Object} Updated template
   */
  static async updateTemplate(templateId, updateData) {
    const existing = await databaseAdapter.findOne('ReportTemplate', { templateId });
    if (!existing) {
      throw new Error('Template not found');
    }

    // Don't allow updating templateId
    delete updateData.templateId;

    // Validate field definitions if being updated
    if (updateData.fields && updateData.fields.length > 0) {
      for (const field of updateData.fields) {
        if (!this._validateFieldDefinition(field)) {
          throw new Error('Invalid field definition: fields must have name, label, and valid type');
        }
      }
    }

    // Add updatedAt timestamp and increment version
    updateData.updatedAt = new Date();
    // Issue #1889: this was `(existing.version || 1) + 1` on a value the
    // findOne above had just read back from ZeroDB as a STRING, so it
    // CONCATENATED and persisted — a template created at version 1 went
    // 1 -> '11' -> '111' -> '1111', one digit per edit. Version history was
    // unusable after the first edit, and any `version > N` comparison on it
    // was lexicographic.
    //
    // numericField rather than `$inc` here, deliberately: `updateData` is the
    // CALLER's object and is merged wholesale into the write, so introducing
    // an operator key into it would mean a caller could supply one too. $inc
    // is the better tool where the update object is ours (see CustomReport's
    // recordExecution); it is the wrong tool on a pass-through.
    //
    // The explicit `1` fallback is load-bearing and is why numericField's
    // fallback is NOT an ES default parameter (see its header): the original
    // `|| 1` deliberately treats an absent version as 1, and
    // `numericField(x)` alone would make it 0.
    //
    // But the fallback alone is NOT sufficient to preserve `|| 1`, and this is
    // worth stating because it is easy to get wrong by one step. numericField
    // returns the fallback only when `Number(value)` is non-finite — and
    // `Number(null)` is 0 and `Number('')` is 0, both FINITE. So
    // `numericField(null, 1)` is 0, where `(null || 1)` was 1. Three of the
    // four absent-ish shapes a ZeroDB field can arrive in (#1189: absent,
    // null, '', garbage) would therefore have produced a first edit at
    // version 1 instead of 2 — a silent off-by-one introduced by the fix.
    //
    // `|| 1` applied to the coerced number restores the original intent
    // exactly: any falsy result (0 from null/'' , or the 1 fallback's own
    // path) becomes 1, and a real stored 0 — not a value this field ever
    // legitimately holds, since templates are created at 1 — also becomes 1,
    // which is what the pre-fix code did too.
    updateData.version = (numericField(existing.version, 1) || 1) + 1;

    await databaseAdapter.findByIdAndUpdate(
      'ReportTemplate',
      templateId,
      updateData,
      { new: true }
    );

    // Re-read for the same reason as updateCategory above (issue #961).
    return await databaseAdapter.findOne('ReportTemplate', { templateId });
  }

  /**
   * Delete a template
   * @param {string} templateId - Template ID
   * @returns {Object} Deleted template
   */
  static async deleteTemplate(templateId) {
    const existing = await databaseAdapter.findOne('ReportTemplate', { templateId });
    if (!existing) {
      throw new Error('Template not found');
    }

    return await databaseAdapter.findByIdAndDelete('ReportTemplate', templateId);
  }

  // ============================================================================
  // Report Library
  // ============================================================================

  /**
   * Get report library with categories and templates
   * @param {Object} filters - Optional filters (search, categoryId)
   * @returns {Object} Library with categories and reports
   */
  static async getLibrary(filters = {}) {
    // Get categories
    const categories = await databaseAdapter.find('ReportCategory', { status: 'active' });

    // Build template query
    const templateQuery = { status: 'active' };

    if (filters.categoryId) {
      templateQuery.categoryId = filters.categoryId;
    }

    // Issue #2017 (site 2). This used to add
    //   templateQuery.$or = [{ name: { $regex } }, { description: { $regex } }]
    // and ZeroDB implements neither `$or` nor `$regex`: the local matcher
    // returned zero templates and the remote post-filter returned every active
    // one, whatever the term. The store now gets equality terms only and the
    // keyword is matched in JS — see utils/keywordSearch.js.
    //
    // Scan bound: a search reads at most KEYWORD_SEARCH_SCAN_LIMIT templates
    // (the unparameterised read is silently capped at 100). `scanTruncated`
    // reports when that bound was reached, so a possibly-partial result is
    // never presented as complete. The non-search listing is unchanged.
    //
    // Tenancy is unchanged: this service has no company term (templates are a
    // shared library); the controller filters `reports` per caller with
    // canReadTemplate (#918) AFTER this returns, and recomputes counts.
    const findOptions = { sort: { name: 1 } };
    if (filters.search) {
      findOptions.limit = KEYWORD_SEARCH_SCAN_LIMIT;
    }

    const scanned = (await databaseAdapter.find('ReportTemplate', templateQuery, findOptions)) || [];

    const templates = filters.search
      ? scanned.filter((t) => rowMatchesKeyword(t, filters.search, ['name', 'description']))
      : scanned;

    // Group templates by category
    const templatesByCategory = {};
    for (const template of templates) {
      if (!templatesByCategory[template.categoryId]) {
        templatesByCategory[template.categoryId] = [];
      }
      templatesByCategory[template.categoryId].push(template);
    }

    return {
      categories: categories.map(cat => ({
        ...cat,
        reportCount: (templatesByCategory[cat.categoryId] || []).length
      })),
      reports: templates,
      totalCount: templates.length,
      ...(filters.search ? { scanTruncated: scanned.length >= KEYWORD_SEARCH_SCAN_LIMIT } : {})
    };
  }

  // ============================================================================
  // Report Sharing
  // ============================================================================

  /**
   * Share a report with recipients
   * @param {string} reportId - Report ID
   * @param {Object} shareData - Share data (recipients, permissions, expiresAt, message)
   * @returns {Object} Created share
   */
  static async shareReport(reportId, shareData) {
    // Verify report exists (check both generated reports and templates).
    // Issue #918: goes through findReportForScope so this resolution chain has
    // exactly one definition — the controller authorises against the same
    // lookup this write uses, which is what stops it authorising one table
    // while writing against the other.
    const report = await this.findReportForScope(reportId);

    if (!report) {
      throw new Error('Report not found');
    }

    // Validate required fields
    if (!shareData.recipients || shareData.recipients.length === 0) {
      throw new Error('At least one recipient is required');
    }

    // Validate email formats
    for (const email of shareData.recipients) {
      if (!this._validateEmail(email)) {
        throw new Error(`Invalid email format: ${email}`);
      }
    }

    const shareRecord = {
      shareId: `SHR-${uuidv4().slice(0, 8).toUpperCase()}`,
      reportId,
      recipients: shareData.recipients,
      permissions: shareData.permissions || ['view'],
      message: shareData.message || null,
      expiresAt: shareData.expiresAt || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // Default 30 days
      status: 'active',
      sharedBy: shareData.sharedBy || null,
      createdAt: new Date()
    };

    return await databaseAdapter.create('ReportShare', shareRecord);
  }

  /**
   * Get all shares for a report
   * @param {string} reportId - Report ID
   * @returns {Array} Shares
   */
  static async getShares(reportId) {
    return await databaseAdapter.find('ReportShare', { reportId });
  }

  /**
   * Issue #918: resolve the REPORT behind a reportId so the controller can
   * decide tenancy before sharing, listing or revoking.
   *
   * This exists as its own method rather than inline in the controller because
   * `shareReport` already performs exactly this two-table lookup (a reportId
   * may name a GeneratedReport OR a ReportTemplate) and the controller must
   * make the same resolution to check ownership. Two copies of a fallback
   * chain drift; the share path would then authorise against one table while
   * writing against the other.
   *
   * Returns the row with no filtering — the tenancy DECISION belongs to the
   * controller, which is the only place `req.user` exists.
   *
   * @param {string} reportId
   * @returns {Promise<Object|null>} the GeneratedReport or ReportTemplate row
   */
  static async findReportForScope(reportId) {
    return await databaseAdapter.findOne('GeneratedReport', { reportId }) ||
           await databaseAdapter.findOne('ReportTemplate', { templateId: reportId });
  }

  /**
   * Issue #918: fetch a share by id without mutating it, so revokeShare and
   * validateShareAccess can be ownership-checked before they act.
   *
   * Both previously resolved the share only INSIDE the mutating/answering
   * call, leaving the controller nothing to authorise against.
   *
   * @param {string} shareId
   * @returns {Promise<Object|null>}
   */
  static async getShareById(shareId) {
    return await databaseAdapter.findOne('ReportShare', { shareId });
  }

  /**
   * Revoke a share
   * @param {string} shareId - Share ID
   * @returns {Object} Revoked share
   */
  static async revokeShare(shareId) {
    const existing = await databaseAdapter.findOne('ReportShare', { shareId });
    if (!existing) {
      throw new Error('Share not found');
    }

    await databaseAdapter.findByIdAndUpdate(
      'ReportShare',
      shareId,
      { status: 'revoked', revokedAt: new Date() },
      { new: true }
    );

    // Re-read so the caller can confirm status actually became 'revoked'
    // (issue #961). This is the one of the three where the stale return value
    // was most dangerous: revoking access to a shared report reported success
    // while the share stayed live.
    return await databaseAdapter.findOne('ReportShare', { shareId });
  }

  /**
   * Validate share access for a user
   * @param {string} shareId - Share ID
   * @param {string} email - User email
   * @returns {boolean} Whether access is valid
   */
  static async validateShareAccess(shareId, email) {
    const share = await databaseAdapter.findOne('ReportShare', { shareId });

    if (!share) {
      return false;
    }

    // Check if share is active
    if (share.status !== 'active') {
      return false;
    }

    // Check if share has expired
    if (share.expiresAt && new Date(share.expiresAt) < new Date()) {
      return false;
    }

    // Check if email is in recipients
    if (!share.recipients.includes(email)) {
      return false;
    }

    return true;
  }
}

module.exports = ReportLibraryService;
