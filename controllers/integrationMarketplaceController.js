/**
 * Integration Marketplace Controller
 * Issue #202: Build Integration Marketplace Backend
 */
const databaseAdapter = require('../services/databaseAdapter');
const integrationMarketplaceService = require('../services/integrationMarketplaceService');
const { isPlatformRole, COMPANY_ID_ALIASES } = require('../middleware/companyScope');

/**
 * Issue #1951 — the ONE definition of what an InstalledIntegration row may
 * reveal, even to its own company's admin.
 *
 * THE ASYMMETRY THIS REPLACES
 *
 * `getConfiguration` masked secret-shaped config values and returned an
 * explicit four-field subset. Three sibling handlers returned the row verbatim:
 *
 *   getInstalledIntegrations  GET  /installed      EVERY row, raw
 *   installIntegration        POST /:id/install    the created row, raw
 *   updateConfiguration       PUT  /:id/config     the updated row, raw
 *
 * `models/InstalledIntegration.js` declares `configuration` (the caller's
 * submitted API keys), `encryptedSecrets`, and `webhookSecret` — and
 * `services/integrationMarketplaceService.js:71` MINTS a fresh `webhookSecret`
 * on install, which the create path then echoed straight back.
 *
 * The list endpoint is the worst of the three, and was the one missing from
 * this issue's original filing: it needs no write, is a plain GET (so it
 * reaches browser history, proxy logs and any response-body-capturing APM),
 * and returns N secrets per call rather than one.
 *
 * SEVERITY, BOUNDED HONESTLY: same-tenant. `resolveCompanyId(req)` is resolved
 * server-side with a `!companyId` refusal, so this was never a cross-tenant
 * leak. The cost is a secret that exists to stay server-side taking an extra
 * trip through the places secrets accumulate — and `webhookSecret` is the one
 * that matters, because it authenticates INBOUND webhook calls, so a leaked
 * one can be used to forge them. No caller needs it echoed back.
 *
 * ALLOWLIST, NOT DENYLIST — the load-bearing choice. A denylist silently leaks
 * the next secret-bearing field added to the model; an allowlist fails closed.
 * `getConfiguration` already demonstrated the allowlist shape here, so this
 * extends an existing convention rather than inventing one — and it is now the
 * single definition all four handlers share, because a second copy of a masker
 * is exactly how two drift (#1938, #1917, #984/#1148).
 *
 * `configuration` is MASKED rather than dropped: the install UI legitimately
 * shows which fields are populated, so non-secret values stay readable and
 * secret-shaped ones are reduced to their last four characters, identically to
 * the read path.
 */
const INSTALLED_INTEGRATION_PUBLIC_FIELDS = [
  'installationId',
  'integrationId',
  'integrationRef',
  'companyId',
  'status',
  'permissions',
  'installedAt',
  'installedBy',
  'configuredAt',
  'configuredBy',
  'activatedAt',
  'deactivatedAt',
  'deactivatedBy',
  'deactivationReason',
  'syncSettings',
  'usageMetrics',
  'lastConnectionTest',
  'webhookUrl',
  'notes',
  'metadata',
  'createdAt',
  'updatedAt',
  'updatedBy',
  // Deliberately ABSENT: webhookSecret, encryptedSecrets, connectionLogs.
  // `configuration` is handled separately below — masked, not dropped.
];

/** True for a config key whose value must never be returned in full. */
function isSecretConfigKey(key) {
  const k = String(key).toLowerCase();
  return k.includes('key') || k.includes('secret') || k.includes('password')
    || k.includes('token') || k.includes('credential');
}

/**
 * Mask secret-shaped values in a configuration object, leaving the rest
 * readable. The rule the read path has always used, widened to cover
 * `token`/`credential`, which it did not.
 */
function maskConfiguration(configuration) {
  const masked = {};
  // A `Map` form is handled because the read path already did — a row loaded
  // through a model layer can arrive that way, and dropping that branch while
  // consolidating would have silently emptied the configuration object.
  let config;
  if (configuration instanceof Map) {
    config = Object.fromEntries(configuration);
  } else if (configuration && typeof configuration.toObject === 'function') {
    config = configuration.toObject();
  } else {
    config = configuration || {};
  }
  for (const [key, value] of Object.entries(config)) {
    masked[key] = isSecretConfigKey(key)
      ? (value ? `***${value.toString().slice(-4)}` : '')
      : value;
  }
  return masked;
}

/**
 * An InstalledIntegration row reduced to what a response may carry. Passes a
 * missing row straight through so callers keep their own 404 handling.
 */
function sanitizeInstalledIntegration(row) {
  if (!row || typeof row !== 'object') return row;
  const plain = (typeof row.toObject === 'function') ? row.toObject() : row;
  const out = {};
  for (const field of INSTALLED_INTEGRATION_PUBLIC_FIELDS) {
    if (plain[field] !== undefined) out[field] = plain[field];
  }
  // ZeroDB's own row id is not a secret, and callers address rows by it (#1661:
  // there is no `_id` to consider).
  if (plain.row_id !== undefined) out.row_id = plain.row_id;
  if (plain.configuration !== undefined) out.configuration = maskConfiguration(plain.configuration);
  return out;
}

/** The list form. */
function sanitizeInstalledIntegrations(rows) {
  return Array.isArray(rows) ? rows.map(sanitizeInstalledIntegration) : rows;
}

/**
 * Issue #1176 — these handlers took `companyId` straight from req.query or
 * req.body with no comparison to the caller, in seven places.
 *
 * NOT LIVE TODAY, AND WORTH SAYING SO. `/api/v1/integrations` is in no skip
 * list, so the global `enforceCompanyScope` (app.js:727) runs here, and unlike
 * #1121 these handlers DO read the key it rewrites — so a forged companyId is
 * already replaced with the caller's own before reaching the data layer.
 * Verified end-to-end against the real middleware: a plain `admin` sending
 * {companyId: VICTIM} to updateConfiguration reaches the service with OWN.
 *
 * This is therefore defence-in-depth, not an exploit fix. The controller was
 * correct only BY INHERITANCE: its safety depended on a global middleware
 * staying mounted ahead of it with unchanged semantics. That breaks if a
 * skip-list entry is added for any `/integrations/*` subpath (that list already
 * contains '/connect', and these routes include `/integrations/connect`), if a
 * handler moves to req.params or a nested body field (neither of which the
 * middleware rewrites), or if a handler is called directly from a job or
 * another module.
 *
 * Resolving here makes each handler independently correct.
 *
 * Blast radius had it ever become reachable: InstalledIntegration stores
 * OAuth/API configuration for QuickBooks, Stripe and Mercury, so
 * updateConfiguration would be a cross-tenant credential overwrite.
 */
/**
 * Issue #1673: the six spellings come from the shared list, not a local copy.
 *
 * This file carried its own correct copy. The hazard is not that it was wrong
 * — it is that a correction to the shared list does not reach a copy, and #970
 * was exactly such a correction (it ADDED `ownerCompanyId` and
 * `ParentCompanyID`). A seventh spelling would leave this file enforcing six
 * while reading as hardened.
 */
const TENANCY_ALIASES = COMPANY_ID_ALIASES;

/**
 * A platform role may name a target company; everyone else is pinned to their
 * own, and a caller with no company resolves to null so the handler refuses
 * rather than querying with an undefined filter — the #1146 shape, where an
 * absent filter value matched everything instead of nothing.
 */
const resolveCompanyId = (req) => {
  if (isPlatformRole(req.user?.role)) {
    const named = TENANCY_ALIASES
      .map((a) => req.body?.[a] || req.query?.[a])
      .find(Boolean);
    return named || req.user?.companyId || null;
  }
  return req.resolvedCompanyId || req.user?.companyId || null;
};

const SCOPE_REQUIRED = { success: false, message: 'companyId is required' };

/**
 * Issue #1339: the shared catalog is a PLATFORM resource, so mutating it is a
 * platform action and the role tier is the only available control.
 *
 * IntegrationMarketplaceItem carries no tenancy field — unlike
 * InstalledIntegration, which #1176 correctly scoped per company in this same
 * file. There is therefore no owner to compare a caller against, and ownership
 * scoping is not available as a fix here.
 *
 * The three mutation routes were gated hasRole(['super_admin', 'admin']), and
 * per #1007/#1008 plain `admin` is company-scoped. So any company's own admin
 * could add, rewrite or delete listings that EVERY other tenant browses and
 * installs from. Same shape as #1118/#1181/#1191.
 *
 * Not cosmetic: configurationSchema drives what the install UI asks a tenant
 * for, and `provider`/`documentation` are what a tenant relies on to decide an
 * integration is legitimate before handing it credentials. A writable catalog
 * is a credential-phishing surface aimed at other tenants, and a deletable one
 * is a platform-wide denial of the integration feature.
 *
 * Enforced HERE as well as on the route. Narrowing the route's hasRole list
 * alone would leave these handlers correct only BY INHERITANCE — the exact
 * criticism #1176 recorded about this file, where safety depended on a
 * middleware staying mounted ahead of it with unchanged semantics. Refusing
 * independently means a re-mount, a direct call from a job, or a second route
 * pointing at the same handler cannot reopen it.
 *
 * isPlatformRole rather than a bare PLATFORM_ROLES.has(): roles read from a DB
 * user record do not guarantee casing (#1252), and a casing miss here would
 * lock the only tier that can curate the catalog out of doing so.
 *
 * Returns true when the response has already been sent and the caller must
 * return without acting.
 */
const refuseNonPlatformCatalogWrite = (req, res) => {
  if (isPlatformRole(req.user?.role)) return false;
  res.status(403).json({
    success: false,
    message: 'Editing the integration marketplace catalog requires a platform role',
    details:
      'The marketplace catalog is shared by every tenant and has no ' +
      'per-company owner, so it is curated by platform operators only ' +
      '(issue #1339). Installing an integration for your own company is ' +
      'unaffected.',
  });
  return true;
};

/**
 * Get all marketplace listings
 * GET /marketplace
 */
async function getMarketplaceListings(req, res, next) {
  try {
    const { category, search, page = 1, limit = 20 } = req.query;
    const query = { status: 'active' };

    if (category) {
      query.category = category;
    }

    if (search) {
      query.$text = { $search: search };
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const options = { limit: parseInt(limit), skip, sort: { installCount: -1 } };

    let integrations = [];
    let total = 0;

    try {
      integrations = await databaseAdapter.find('IntegrationMarketplaceItem', query, options);
      total = await databaseAdapter.count('IntegrationMarketplaceItem', query);
    } catch (dbError) {
      // Table may not exist yet - return empty data
      console.warn('IntegrationMarketplaceItem table not found, returning empty data');
    }

    return res.status(200).json({
      success: true,
      data: integrations,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Get installed integrations for a company
 * GET /installed
 */
async function getInstalledIntegrations(req, res, next) {
  try {
    // Issue #1176: resolved server-side; a forged query value is ignored.
    const companyId = resolveCompanyId(req);

    // Return empty array if no companyId (instead of error)
    if (!companyId) {
      return res.status(200).json({
        success: true,
        data: []
      });
    }

    let installedIntegrations = [];
    try {
      installedIntegrations = await databaseAdapter.find('InstalledIntegration', { companyId });
    } catch (dbError) {
      // Table may not exist yet - return empty data
      console.warn('InstalledIntegration table not found, returning empty data');
    }

    return res.status(200).json({
      success: true,
      // Issue #1951: sanitised — this returns EVERY installed integration,
      // so the raw form leaked one webhookSecret per row in a single GET.
      data: sanitizeInstalledIntegrations(installedIntegrations)
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Install an integration
 * POST /:id/install
 */
async function installIntegration(req, res, next) {
  try {
    const { id } = req.params;
    const { configuration, installedBy, permissions } = req.body;
    // Issue #1176: resolved server-side; a forged body value is ignored.
    const companyId = resolveCompanyId(req);

    // This handler never validated companyId at all — the other six do. A
    // scopeless caller would have installed with companyId null, creating an
    // InstalledIntegration row that no company owns and no company-scoped read
    // can ever return (the #1188 bucket-3 shape). Refuse instead of writing an
    // unattributable row.
    if (!companyId) {
      return res.status(400).json(SCOPE_REQUIRED);
    }

    const integration = await databaseAdapter.findById('IntegrationMarketplaceItem', id);
    if (!integration) {
      return res.status(404).json({ success: false, message: 'Integration not found' });
    }
    
    const installedIntegration = await integrationMarketplaceService.installIntegration(id, {
      companyId,
      configuration,
      installedBy,
      permissions
    });
    
    return res.status(201).json({
      success: true,
      // Issue #1951: sanitised — the install path MINTS a webhookSecret
      // (integrationMarketplaceService.js:71) which this echoed back.
      data: sanitizeInstalledIntegration(installedIntegration),
      message: 'Integration installed successfully'
    });
  } catch (error) {
    if (error.code === 'ALREADY_INSTALLED') {
      return res.status(409).json({ success: false, message: error.message });
    }
    if (error.code === 'VALIDATION_ERROR' || error.message.includes('Required configuration')) {
      return res.status(400).json({ success: false, message: error.message, details: error.details });
    }
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Uninstall an integration
 * DELETE /:id/uninstall
 */
async function uninstallIntegration(req, res, next) {
  try {
    const { id } = req.params;
    // Issue #1176: resolved server-side; a forged query value is ignored.
    const companyId = resolveCompanyId(req);
    
    if (!companyId) {
      return res.status(400).json({ success: false, message: 'companyId is required' });
    }
    
    const result = await integrationMarketplaceService.uninstallIntegration(id, companyId);
    
    if (!result) {
      return res.status(404).json({ success: false, message: 'Integration not installed' });
    }
    
    return res.status(200).json({
      success: true,
      message: 'Integration uninstalled successfully'
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Get configuration for an installed integration
 * GET /:id/config
 */
async function getConfiguration(req, res, next) {
  try {
    const { id } = req.params;
    // Issue #1176: resolved server-side; a forged query value is ignored.
    const companyId = resolveCompanyId(req);
    
    if (!companyId) {
      return res.status(400).json({ success: false, message: 'companyId is required' });
    }
    
    // Issue #1736: resolve EITHER id form through the shared service resolver,
    // the same one uninstall/updateConfiguration/testConnection now use. This
    // handler read the adapter directly with the raw param, so an integration
    // installed by the catalog row id could not have its config read back —
    // and since the response masks secrets, this was the one surface where a
    // tenant could confirm which credential it had actually stored.
    const { installation } = await integrationMarketplaceService.findInstallation(id, companyId);

    if (!installation) {
      return res.status(404).json({ success: false, message: 'Integration not installed' });
    }
    
    // Issue #1951: through the SHARED masker. This handler's inline copy was
    // the only correct one in the file, and the three write/list handlers had
    // no masking at all — a second copy is exactly how the two diverged.
    // Consolidating here also widens this response to cover `token` and
    // `credential` keys, which the local rule did not.
    return res.status(200).json({
      success: true,
      data: {
        configuration: maskConfiguration(installation.configuration),
        status: installation.status,
        installedAt: installation.installedAt,
        configuredAt: installation.configuredAt
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Update configuration for an installed integration
 * PUT /:id/config
 */
async function updateConfiguration(req, res, next) {
  try {
    const { id } = req.params;
    const { configuration, updatedBy } = req.body;
    // Issue #1176: resolved server-side. This is the most severe handler —
    // InstalledIntegration holds OAuth/API config for QuickBooks, Stripe and
    // Mercury, so a forged company here would be a cross-tenant credential
    // overwrite rather than a read.
    const companyId = resolveCompanyId(req);
    
    if (!companyId) {
      return res.status(400).json({ success: false, message: 'companyId is required' });
    }
    
    const updated = await integrationMarketplaceService.updateConfiguration(id, companyId, configuration, updatedBy);
    
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Integration not installed' });
    }
    
    return res.status(200).json({
      success: true,
      // Issue #1951: sanitised — the just-submitted configuration came back
      // verbatim, including any API key in it, plus the stored webhookSecret.
      data: sanitizeInstalledIntegration(updated),
      message: 'Configuration updated successfully'
    });
  } catch (error) {
    if (error.code === 'VALIDATION_ERROR' || error.message.includes('Invalid configuration')) {
      return res.status(400).json({ success: false, message: error.message, details: error.details });
    }
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Test connection for an installed integration
 * POST /:id/test
 */
async function testConnection(req, res, next) {
  try {
    const { id } = req.params;
    // Issue #1176: resolved server-side; a forged body value is ignored.
    const companyId = resolveCompanyId(req);
    
    if (!companyId) {
      return res.status(400).json({ success: false, message: 'companyId is required' });
    }
    
    const testResult = await integrationMarketplaceService.testConnection(id, companyId);
    
    if (!testResult) {
      return res.status(404).json({ success: false, message: 'Integration not installed' });
    }
    
    return res.status(200).json({
      success: true,
      data: testResult
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Get integration categories
 * GET /categories
 */
async function getCategories(req, res, next) {
  try {
    const categories = await integrationMarketplaceService.getCategories();
    
    return res.status(200).json({
      success: true,
      data: categories
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Get integration details
 * GET /:id
 */
async function getIntegrationDetails(req, res, next) {
  try {
    const { id } = req.params;
    // Issue #1176: resolved server-side; a forged query value is ignored.
    const companyId = resolveCompanyId(req);
    
    const integration = await databaseAdapter.findById('IntegrationMarketplaceItem', id);
    
    if (!integration) {
      return res.status(404).json({ success: false, message: 'Integration not found' });
    }
    
    const result = { ...integration, isInstalled: false, installationStatus: null };
    
    if (companyId) {
      const installation = await databaseAdapter.findOne('InstalledIntegration', { 
        integrationId: integration.integrationId || id, 
        companyId 
      });
      if (installation) {
        result.isInstalled = true;
        result.installationStatus = installation.status;
        result.installedAt = installation.installedAt;
      }
    }
    
    return res.status(200).json({
      success: true,
      data: result
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Create a new marketplace item
 * POST /
 */
async function createMarketplaceItem(req, res, next) {
  try {
    if (refuseNonPlatformCatalogWrite(req, res)) return undefined;

    const { name, description, category, configurationSchema, provider, icon, version, features, pricing, documentation } = req.body;
    
    if (!name || !description || !category || !provider) {
      return res.status(400).json({ 
        success: false, 
        message: 'Required fields missing: name, description, category, and provider are required' 
      });
    }
    
    const integrationData = {
      name,
      description,
      category,
      provider,
      configurationSchema: configurationSchema || {},
      icon: icon || '',
      version: version || '1.0.0',
      features: features || [],
      pricing: pricing || { type: 'free' },
      documentation: documentation || '',
      status: 'active',
      installCount: 0
    };
    
    const integration = await databaseAdapter.create('IntegrationMarketplaceItem', integrationData);
    
    return res.status(201).json({
      success: true,
      data: integration,
      message: 'Integration created successfully'
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ success: false, message: 'Integration with this name already exists' });
    }
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Update a marketplace item
 * PUT /:id
 */
async function updateMarketplaceItem(req, res, next) {
  try {
    if (refuseNonPlatformCatalogWrite(req, res)) return undefined;

    const { id } = req.params;
    const updates = req.body;
    
    const updated = await databaseAdapter.findByIdAndUpdate(
      'IntegrationMarketplaceItem',
      id,
      updates,
      { new: true }
    );
    
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Integration not found' });
    }
    
    return res.status(200).json({
      success: true,
      data: updated,
      message: 'Integration updated successfully'
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Delete a marketplace item
 * DELETE /:id
 */
async function deleteMarketplaceItem(req, res, next) {
  try {
    if (refuseNonPlatformCatalogWrite(req, res)) return undefined;

    const { id } = req.params;
    
    const integration = await databaseAdapter.findById('IntegrationMarketplaceItem', id);
    if (!integration) {
      return res.status(404).json({ success: false, message: 'Integration not found' });
    }
    
    // Check if there are any active installations
    const activeInstallation = await databaseAdapter.findOne('InstalledIntegration', { 
      integrationId: integration.integrationId || id 
    });
    
    if (activeInstallation) {
      return res.status(400).json({ 
        success: false, 
        message: 'Cannot delete integration that is currently installed by companies' 
      });
    }
    
    await databaseAdapter.findByIdAndDelete('IntegrationMarketplaceItem', id);
    
    return res.status(200).json({
      success: true,
      message: 'Integration deleted successfully'
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Get integration statistics
 * GET /:id/stats
 */
async function getIntegrationStats(req, res, next) {
  try {
    const { id } = req.params;
    
    const integration = await databaseAdapter.findById('IntegrationMarketplaceItem', id);
    if (!integration) {
      return res.status(404).json({ success: false, message: 'Integration not found' });
    }
    
    const totalInstallations = await databaseAdapter.count('InstalledIntegration', { 
      integrationId: integration.integrationId || id 
    });
    
    return res.status(200).json({
      success: true,
      data: {
        integrationId: integration.integrationId || id,
        name: integration.name,
        totalInstallations,
        rating: integration.rating || { average: 0, count: 0 }
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

module.exports = {
  getMarketplaceListings,
  getInstalledIntegrations,
  installIntegration,
  uninstallIntegration,
  getConfiguration,
  updateConfiguration,
  testConnection,
  getCategories,
  getIntegrationDetails,
  createMarketplaceItem,
  updateMarketplaceItem,
  deleteMarketplaceItem,
  getIntegrationStats
};
