/**
 * Semantic Search Controller
 *
 * [Feature] OCAE-23: Semantic Document Search
 * Handles HTTP requests for semantic document search functionality
 */

const SemanticSearchService = require('../services/semanticSearchService');
const { isValidObjectId } = require('../utils/inputSanitizer');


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
 * Configuration constants
 */
const CONFIG = {
  MIN_QUERY_LENGTH: 2,
  MAX_QUERY_LENGTH: 1000,
  DEFAULT_PAGE: 1,
  DEFAULT_PAGE_SIZE: 10,
  MAX_PAGE_SIZE: 100
};

/**
 * Sanitize and normalize query string
 * @param {string} query - The raw query string
 * @returns {string} - Sanitized query
 */
const sanitizeQuery = (query) => {
  if (!query || typeof query !== 'string') return '';
  return query.trim().replace(/\s+/g, ' ');
};

/**
 * Search documents using semantic search
 * POST /api/v1/documents/search
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const searchDocuments = async (req, res) => {
  try {
    const { query, filters, page, pageSize, minRelevance, highlight, includeContent } = req.body;

    // Validate query
    const validationError = validateSearchQuery(query);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    // Validate pagination
    const paginationError = validatePagination(page, pageSize);
    if (paginationError) {
      return res.status(400).json({ error: paginationError });
    }

    // Validate filters
    const filterError = validateFilters(filters);
    if (filterError) {
      return res.status(400).json({ error: filterError });
    }

    // Validation above runs FIRST, so a malformed filter still answers 400
    // rather than having the scope check convert it into an empty result.
    // A falsy company must mean "nothing", not "no filter" — an absent
    // companyId in a ZeroDB filter matches every tenant (#1033).
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId && !isScopeAdmin(req)) {
      res.set('X-Total-Count', '0');
      return res.status(200).json({ results: [], totalCount: 0, page: 1, pageSize: 0 });
    }

    // Sanitize query
    const sanitizedQuery = sanitizeQuery(query);

    // Build search options
    const searchOptions = {
      pagination: {
        page: page || CONFIG.DEFAULT_PAGE,
        pageSize: Math.min(pageSize || CONFIG.DEFAULT_PAGE_SIZE, CONFIG.MAX_PAGE_SIZE)
      },
      // Issue #1136: `filters` went through untouched, so a caller could set
      // `filters.companyId` to another tenant and search their documents. The
      // global verifyCompanyAccess gate cannot help: it reads a LITERAL
      // top-level `companyId` key, and this one is NESTED inside `filters` —
      // the same key-source blind spot as #1019's plural `companyIds` and
      // #1001's field-name aliases. A shared resolver only knows the shapes it
      // was told about.
      //
      // The company is applied AFTER the spread of the client's filters so it
      // wins. Spreading the client's object over a resolved value is how #1041
      // went wrong: resolving and then spreading is worse than not resolving,
      // because the handler then reads as fixed.
      //
      // Siblings getSuggestions and getSearchAnalytics already had this rule;
      // searchDocuments was missed. Mirroring theirs rather than inventing a
      // second one.
      filters: scopedCompanyId
        ? { ...(filters || {}), companyId: scopedCompanyId }
        : { ...(filters || {}) },
      // Issue #1982: the service now scopes RETRIEVAL by per-tenant namespace,
      // because the underlying vector search takes no tenant parameter and
      // truncates to a shared LIMIT before any filter can run. That makes an
      // unscoped search unexpressible by construction, which is the point —
      // but it must not turn this platform-tier path into a 500.
      //
      // Only a platform caller reaches here with no `scopedCompanyId` (the
      // guard above returns an empty 200 for everyone else), and for that
      // caller the absence is intentional. `platformScope` names the companies
      // to fan out across, so "platform search" is an explicit list rather
      // than the absence of a constraint — the two were indistinguishable by
      // the time a post-filter saw them, which is the shape #1041/#1033 warn
      // about.
      //
      // The list comes from the request because there is no namespace- or
      // company-enumeration call available here, and inventing a companies
      // table read in this controller is a change this issue does not cover
      // (#1104 also records unreachable rows in that table). A platform caller
      // that names no companies gets an empty result, which is what this path
      // already returns today — verified: nothing is currently indexed at all,
      // so unscoped platform document search returns 0 on main regardless.
      platformScope: !scopedCompanyId && isScopeAdmin(req)
        ? (Array.isArray(req.body?.companyIds) ? req.body.companyIds : [])
        : undefined,
      userId: req.user?.userId,
      minRelevance: minRelevance || 0,
      highlight: highlight || false,
      includeContent: includeContent || false
    };

    // Perform search.
    //
    // #1982: a platform caller that named no companies cannot be scoped, and
    // the service refuses an unscopeable search rather than silently searching
    // everything. Answer the same empty 200 this path already produces instead
    // of surfacing that as a 500.
    if (!scopedCompanyId && searchOptions.platformScope?.length === 0) {
      res.set('X-Total-Count', '0');
      return res.status(200).json({ results: [], totalCount: 0, page: 1, pageSize: 0 });
    }

    const results = await SemanticSearchService.search(sanitizedQuery, searchOptions);

    // Set response headers
    res.set('X-Total-Count', results.totalCount.toString());
    res.set('X-Search-Time-Ms', results.searchTimeMs.toString());

    return res.status(200).json(results);
  } catch (error) {
    console.error('Search documents error:', error);

    // Don't expose internal error details in production
    const errorMessage = process.env.NODE_ENV === 'production'
      ? 'An error occurred while processing your search request'
      : error.message;

    return res.status(500).json({
      error: `Failed to search documents: ${errorMessage}`
    });
  }
};

/**
 * Get search suggestions for autocomplete
 * GET /api/v1/documents/search/suggestions
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getSuggestions = async (req, res) => {
  try {
    const { q, limit, companyId } = req.query;

    // Validate query parameter
    if (!q) {
      return res.status(400).json({ error: 'Query parameter "q" is required' });
    }

    // Validate companyId if provided
    if (companyId && !isValidObjectId(companyId)) {
      return res.status(400).json({ error: 'Invalid companyId format' });
    }

    // Issue #989: companyId was format-validated but never compared to the
    // caller's own, so suggestions could be drawn from another tenant's
    // documents. Format validation is not authorization.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId && !isScopeAdmin(req)) {
      return res.status(200).json({ suggestions: [] });
    }

    const options = {
      limit: parseInt(limit, 10) || 10,
      companyId: scopedCompanyId
    };

    const suggestions = await SemanticSearchService.getSuggestions(q, options);

    return res.status(200).json({ suggestions });
  } catch (error) {
    console.error('Get suggestions error:', error);

    return res.status(500).json({
      error: 'Failed to get search suggestions'
    });
  }
};

/**
 * Get search analytics
 * GET /api/v1/documents/search/analytics
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getSearchAnalytics = async (req, res) => {
  try {
    const { companyId, startDate, endDate } = req.query;

    // Validate companyId if provided
    if (companyId && !isValidObjectId(companyId)) {
      return res.status(400).json({ error: 'Invalid companyId format' });
    }

    // Issue #989: same as getSuggestions — pinned server-side.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId && !isScopeAdmin(req)) {
      return res.status(200).json({ analytics: {} });
    }

    const options = {};

    if (scopedCompanyId) {
      options.companyId = scopedCompanyId;
    }

    if (startDate && endDate) {
      options.dateRange = {
        start: startDate,
        end: endDate
      };
    }

    const analytics = await SemanticSearchService.getSearchAnalytics(options);

    return res.status(200).json(analytics);
  } catch (error) {
    console.error('Get search analytics error:', error);

    return res.status(500).json({
      error: 'Failed to get search analytics'
    });
  }
};

/**
 * Validate search query
 * @param {string} query - The search query
 * @returns {string|null} - Error message or null if valid
 */
const validateSearchQuery = (query) => {
  if (!query) {
    return 'Search query is required';
  }

  if (typeof query !== 'string') {
    return 'Search query must be a string';
  }

  const trimmedQuery = query.trim();

  if (trimmedQuery.length === 0) {
    return 'Search query cannot be empty';
  }

  if (trimmedQuery.length < CONFIG.MIN_QUERY_LENGTH) {
    return `Search query must be at least ${CONFIG.MIN_QUERY_LENGTH} characters (minimum length)`;
  }

  if (trimmedQuery.length > CONFIG.MAX_QUERY_LENGTH) {
    return `Search query cannot exceed ${CONFIG.MAX_QUERY_LENGTH} characters (maximum length)`;
  }

  return null;
};

/**
 * Validate pagination parameters
 * @param {number} page - Page number
 * @param {number} pageSize - Page size
 * @returns {string|null} - Error message or null if valid
 */
const validatePagination = (page, pageSize) => {
  if (page !== undefined) {
    if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) {
      return 'page must be a positive integer';
    }
  }

  if (pageSize !== undefined) {
    if (typeof pageSize !== 'number' || !Number.isInteger(pageSize) || pageSize < 1) {
      return 'pageSize must be a positive integer';
    }
  }

  return null;
};

/**
 * Validate filter parameters
 * @param {Object} filters - Filter object
 * @returns {string|null} - Error message or null if valid
 */
const validateFilters = (filters) => {
  if (!filters) return null;

  // Validate companyId
  if (filters.companyId) {
    if (!isValidObjectId(filters.companyId)) {
      return 'Invalid companyId format';
    }
  }

  // Validate category
  if (filters.category !== undefined && typeof filters.category !== 'string') {
    return 'category must be a string';
  }

  // Validate categories array
  if (filters.categories !== undefined) {
    if (!Array.isArray(filters.categories)) {
      return 'categories must be an array';
    }
    if (!filters.categories.every(c => typeof c === 'string')) {
      return 'All categories must be strings';
    }
  }

  // Validate date range
  if (filters.dateRange) {
    const { start, end } = filters.dateRange;

    if (!start || !end) {
      return 'dateRange must include both start and end dates';
    }

    const startDate = new Date(start);
    const endDate = new Date(end);

    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      return 'Invalid date format in dateRange';
    }

    if (startDate > endDate) {
      return 'dateRange start date must be before end date';
    }
  }

  // Validate tags
  if (filters.tags !== undefined) {
    if (!Array.isArray(filters.tags)) {
      return 'tags must be an array';
    }
    if (!filters.tags.every(t => typeof t === 'string')) {
      return 'All tags must be strings';
    }
  }

  // Validate status
  if (filters.status !== undefined && typeof filters.status !== 'string') {
    return 'status must be a string';
  }

  return null;
};

module.exports = {
  searchDocuments,
  getSuggestions,
  getSearchAnalytics
};
