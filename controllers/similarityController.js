/**
 * Similarity Controller
 *
 * API endpoints for stakeholder and company similarity search.
 *
 * [Feature] Issue #25: Implement stakeholder/company similarity search
 */

const similarityService = require('../services/similarityService');
const { resolveTargetCompanyId, isPlatformRole } = require('../middleware/companyScope');

/**
 * Issue #1109: neither this file nor services/similarityService.js contained a
 * single company comparison — `companyId` appeared only as a data field.
 *
 * Both vector namespaces ('stakeholders' and 'companies') are SHARED across
 * tenants with no per-company partition, so every search in the service
 * searched every tenant's embeddings and returned their metadata — names,
 * roles, equity holdings, industries, company types — ordered by similarity.
 * Same shape #959 fixed in investmentSimilarityService.
 *
 * Checked before porting that fix: these two files are NOT duplicates of each
 * other, which the issue's first comment raised as a possibility.
 * investmentSimilarityService operates on investments; this one on
 * stakeholders and companies, with no method in common. Same pattern,
 * different data — so there is no dead-code fork to collapse, and #959's
 * approach is the right model rather than a second copy of the same feature.
 *
 * Routes are gated hasRole(['super_admin','admin','founder','manager',
 * 'service_provider']) — five roles, four company-scoped. A role gate proves
 * the caller is a founder SOMEWHERE, never HERE.
 *
 * Dead code today: routes/v1/similarityRoutes.js is referenced by nothing, and
 * app.js has no "similarity" anywhere. No route is added here; a test asserts
 * that, so wiring it up stays a deliberate separate decision.
 */

/**
 * The company a non-platform caller is confined to, or null for a platform
 * role — meaning "no filter", deliberately cross-tenant.
 *
 * Returns undefined when the caller has no usable scope, which every handler
 * refuses: null means "no company filter" in the service, so passing a
 * scopeless caller through would reinstate the exact leak (#1033/#1146). On
 * the index-all endpoints that is also the difference between reindexing your
 * own data and reindexing the entire platform.
 */
const similarityScopeFor = (req) => {
  if (isPlatformRole(req.user?.role)) return null;
  return resolveTargetCompanyId(req) || undefined;
};

const SCOPE_DENIED = { error: 'Access denied: no company scope for this request' };

/**
 * Find similar stakeholders to a given stakeholder
 * POST /api/similarity/stakeholders/search
 */
exports.findSimilarStakeholders = async (req, res) => {
  try {
    const { stakeholder, limit = 5 } = req.body;

    if (!stakeholder) {
      return res.status(400).json({
        error: 'Stakeholder data is required'
      });
    }

    if (!stakeholder.stakeholderId) {
      return res.status(400).json({
        error: 'Stakeholder ID is required'
      });
    }

    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.findSimilarStakeholders(stakeholder, limit, scope);

    res.status(200).json(result);
  } catch (error) {
    console.error('Error finding similar stakeholders:', error);
    res.status(500).json({
      error: 'Error finding similar stakeholders',
      message: error.message
    });
  }
};

/**
 * Find similar stakeholders by stakeholder ID
 * GET /api/similarity/stakeholders/:id/similar
 */
exports.findSimilarStakeholdersById = async (req, res) => {
  try {
    const { id } = req.params;
    const limit = parseInt(req.query.limit) || 5;

    if (!id) {
      return res.status(400).json({
        error: 'Stakeholder ID is required'
      });
    }

    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.findSimilarStakeholdersById(id, limit, scope);

    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Stakeholder not found') {
      return res.status(404).json({
        error: 'Stakeholder not found'
      });
    }

    console.error('Error finding similar stakeholders by ID:', error);
    res.status(500).json({
      error: 'Error finding similar stakeholders',
      message: error.message
    });
  }
};

/**
 * Search stakeholders by role query
 * GET /api/similarity/stakeholders/search/role
 */
exports.searchStakeholdersByRole = async (req, res) => {
  try {
    const { query, limit = 10, role, industry } = req.query;

    if (!query) {
      return res.status(400).json({
        error: 'Search query is required'
      });
    }

    const filters = {};
    if (role) filters.role = role;
    if (industry) filters.industry = industry;

    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.searchStakeholdersByRole(
      query,
      parseInt(limit),
      filters,
      scope
    );

    res.status(200).json(result);
  } catch (error) {
    console.error('Error searching stakeholders by role:', error);
    res.status(500).json({
      error: 'Error searching stakeholders',
      message: error.message
    });
  }
};

/**
 * Index a stakeholder for similarity search
 * POST /api/similarity/stakeholders/index
 */
exports.indexStakeholder = async (req, res) => {
  try {
    const stakeholder = req.body;

    if (!stakeholder || !stakeholder.stakeholderId) {
      return res.status(400).json({
        error: 'Valid stakeholder data with stakeholderId is required'
      });
    }

    // Pin the company server-side: a body-supplied companyId would choose
    // whose namespace the vector is indexed into.
    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);
    const result = await similarityService.indexStakeholder({
      ...stakeholder,
      companyId: scope || stakeholder.companyId,
    });

    res.status(201).json(result);
  } catch (error) {
    console.error('Error indexing stakeholder:', error);
    res.status(500).json({
      error: 'Error indexing stakeholder',
      message: error.message
    });
  }
};

/**
 * Find similar companies to a given company
 * POST /api/similarity/companies/search
 */
exports.findSimilarCompanies = async (req, res) => {
  try {
    const { company, limit = 5 } = req.body;

    if (!company) {
      return res.status(400).json({
        error: 'Company data is required'
      });
    }

    if (!company.companyId) {
      return res.status(400).json({
        error: 'Company ID is required'
      });
    }

    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.findSimilarCompanies(company, limit, scope);

    res.status(200).json(result);
  } catch (error) {
    console.error('Error finding similar companies:', error);
    res.status(500).json({
      error: 'Error finding similar companies',
      message: error.message
    });
  }
};

/**
 * Find similar companies by company ID
 * GET /api/similarity/companies/:id/similar
 */
exports.findSimilarCompaniesById = async (req, res) => {
  try {
    const { id } = req.params;
    const limit = parseInt(req.query.limit) || 5;

    if (!id) {
      return res.status(400).json({
        error: 'Company ID is required'
      });
    }

    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.findSimilarCompaniesById(id, limit, scope);

    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Company not found') {
      return res.status(404).json({
        error: 'Company not found'
      });
    }

    console.error('Error finding similar companies by ID:', error);
    res.status(500).json({
      error: 'Error finding similar companies',
      message: error.message
    });
  }
};

/**
 * Search companies by type query
 * GET /api/similarity/companies/search/type
 */
exports.searchCompaniesByType = async (req, res) => {
  try {
    const { query, limit = 10, companyType, industry, stage } = req.query;

    if (!query) {
      return res.status(400).json({
        error: 'Search query is required'
      });
    }

    const filters = {};
    if (companyType) filters.companyType = companyType;
    if (industry) filters.industry = industry;
    if (stage) filters.stage = stage;

    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.searchCompaniesByType(
      query,
      parseInt(limit),
      filters,
      scope
    );

    res.status(200).json(result);
  } catch (error) {
    console.error('Error searching companies by type:', error);
    res.status(500).json({
      error: 'Error searching companies',
      message: error.message
    });
  }
};

/**
 * Index a company for similarity search
 * POST /api/similarity/companies/index
 */
exports.indexCompany = async (req, res) => {
  try {
    const company = req.body;

    if (!company || !company.companyId) {
      return res.status(400).json({
        error: 'Valid company data with companyId is required'
      });
    }

    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);
    const result = await similarityService.indexCompany({
      ...company,
      companyId: scope || company.companyId,
    });

    res.status(201).json(result);
  } catch (error) {
    console.error('Error indexing company:', error);
    res.status(500).json({
      error: 'Error indexing company',
      message: error.message
    });
  }
};

/**
 * Index all stakeholders from database
 * POST /api/similarity/stakeholders/index-all
 */
exports.indexAllStakeholders = async (req, res) => {
  try {
    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.indexAllStakeholders(scope);

    res.status(200).json(result);
  } catch (error) {
    console.error('Error indexing all stakeholders:', error);
    res.status(500).json({
      error: 'Error indexing stakeholders',
      message: error.message
    });
  }
};

/**
 * Index all companies from database
 * POST /api/similarity/companies/index-all
 */
exports.indexAllCompanies = async (req, res) => {
  try {
    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.indexAllCompanies(scope);

    res.status(200).json(result);
  } catch (error) {
    console.error('Error indexing all companies:', error);
    res.status(500).json({
      error: 'Error indexing companies',
      message: error.message
    });
  }
};

/**
 * Find network connections for a stakeholder
 * POST /api/similarity/network/connections
 */
exports.findNetworkConnections = async (req, res) => {
  try {
    const { stakeholder, limit = 10 } = req.body;

    if (!stakeholder) {
      return res.status(400).json({
        error: 'Stakeholder data is required'
      });
    }

    if (!stakeholder.stakeholderId) {
      return res.status(400).json({
        error: 'Stakeholder ID is required'
      });
    }

    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.findNetworkConnections(stakeholder, limit, scope);

    res.status(200).json(result);
  } catch (error) {
    console.error('Error finding network connections:', error);
    res.status(500).json({
      error: 'Error finding network connections',
      message: error.message
    });
  }
};

/**
 * Find companies for a stakeholder (investor matching)
 * POST /api/similarity/match/companies
 */
exports.findCompaniesForStakeholder = async (req, res) => {
  try {
    const { stakeholder, limit = 10 } = req.body;

    if (!stakeholder) {
      return res.status(400).json({
        error: 'Stakeholder data is required'
      });
    }

    if (!stakeholder.stakeholderId) {
      return res.status(400).json({
        error: 'Stakeholder ID is required'
      });
    }

    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.findCompaniesForStakeholder(stakeholder, limit, scope);

    res.status(200).json(result);
  } catch (error) {
    console.error('Error finding companies for stakeholder:', error);
    res.status(500).json({
      error: 'Error finding companies',
      message: error.message
    });
  }
};

/**
 * Get similarity analytics
 * GET /api/similarity/analytics
 */
exports.getAnalytics = async (req, res) => {
  try {
    const scope = similarityScopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await similarityService.getSimilarityAnalytics(scope);

    res.status(200).json(result);
  } catch (error) {
    console.error('Error getting similarity analytics:', error);
    res.status(500).json({
      error: 'Error getting analytics',
      message: error.message
    });
  }
};
