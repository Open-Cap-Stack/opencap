/**
 * Integration Marketplace Service
 * Issue #202: Build Integration Marketplace Backend
 */
const databaseAdapter = require('./databaseAdapter');
const crypto = require('crypto');
// Issue #1661: adapter-created rows carry row_id, NOT _id — in production.
// zerodbService's LOCAL FALLBACK invents an _id (zerodbService.js:520-523); the
// REMOTE branch stores row_data verbatim (:531-535) and the fallback is gated
// out of production (:382-384). So `doc._id` is defined in every test and
// undefined on the real API, and the by-id writers throw on a falsy id
// (databaseAdapter.js:412-414). Every handler below was therefore broken in
// production and green in CI: install left an InstalledIntegration row and
// reported failure, uninstall could delete nothing at all, and installCount was
// never maintained.
const { rowKey } = require('../utils/rowKey');

const INTEGRATION_CATEGORIES = [
  { id: 'payments', name: 'Payments', description: 'Payment processing and billing integrations' },
  { id: 'accounting', name: 'Accounting', description: 'Financial and accounting software integrations' },
  { id: 'communication', name: 'Communication', description: 'Team communication and messaging tools' },
  { id: 'crm', name: 'CRM', description: 'Customer relationship management platforms' },
  { id: 'hr', name: 'HR', description: 'Human resources and payroll systems' },
  { id: 'legal', name: 'Legal', description: 'Legal document and compliance tools' },
  { id: 'analytics', name: 'Analytics', description: 'Business intelligence and analytics platforms' },
  { id: 'storage', name: 'Storage', description: 'Cloud storage and file management' },
  { id: 'productivity', name: 'Productivity', description: 'Productivity and project management tools' },
  { id: 'security', name: 'Security', description: 'Security and identity management' },
  { id: 'other', name: 'Other', description: 'Other integrations' }
];

function generateWebhookSecret() {
  return 'whsec_' + crypto.randomBytes(32).toString('hex');
}

/**
 * Issue #1736 (sites-table item 11): resolve whichever id the caller supplied
 * to the ONE value an InstalledIntegration row is actually stamped with.
 *
 * THE DEFECT THIS EXISTS TO CLOSE
 *
 * `installIntegration` normalised its URL id through the catalog row —
 * `integrationId: integration.integrationId || integrationId` — so the
 * installation row always carried the catalog's BUSINESS key (`INT-…`, minted
 * by models/IntegrationMarketplaceItem.create). The four post-install handlers
 * did not normalise; they filtered on the RAW URL param:
 *
 *     findOne('InstalledIntegration', { integrationId: <raw param>, companyId })
 *
 * `databaseAdapter.findById` resolves either form for the CATALOG read, so an
 * install addressed by `row_id` returned 201 — and then uninstall, both config
 * handlers and testConnection 404'd forever. The row existed and nothing could
 * address it.
 *
 * That is not cosmetic, because `installationData.webhookSecret` is minted per
 * installation row: an unaddressable row is a LIVE `whsec_…` for a company
 * that believes it uninstalled. `installCount` desynchronised too, since the
 * decrement is gated on having found the row.
 *
 * In production `row_id` is the ONLY id a ZeroDB row carries (#1661), so it is
 * the id a client holding a catalog listing actually has — this was the
 * reachable direction, not a corner case.
 *
 * WHY THE FIX IS HERE AND NOT ONLY IN `_businessIdField`
 *
 * Adding `IntegrationMarketplaceItem: 'integrationId'` to that map is also
 * required (see databaseAdapter.js) — without it `findById` cannot resolve the
 * id the API advertises, so installing by `INT-…` failed the OTHER way with
 * `NOT_FOUND`. But the map is consulted only by `_resolveById`. `findOne` passes
 * its query straight to ZeroDB (databaseAdapter.js:253), so a filter-position
 * read on `{ integrationId }` is unaffected by it. #1748 recorded exactly this
 * read/write asymmetry. Both halves are therefore load-bearing, and neither
 * one alone closes the defect.
 *
 * Returns the resolved business key, or null when the id names no catalog row —
 * so a genuinely unknown id stays a miss rather than being normalised into
 * something that matches (the #1764 fail-open/fail-closed hazard).
 */
async function resolveIntegrationKey(integrationId) {
  const integration = await databaseAdapter.findById('IntegrationMarketplaceItem', integrationId);
  if (!integration) return null;
  return { integration, key: integration.integrationId || integrationId };
}

/**
 * The installation row for a company, addressed by EITHER id form.
 *
 * Keeps the company term in the filter unconditionally: normalising the
 * integration id must never widen the tenancy scope, and `companyId` is
 * resolved server-side by the controller (#1176).
 */
async function findInstallation(integrationId, companyId) {
  const resolved = await resolveIntegrationKey(integrationId);
  if (!resolved) return { installation: null, integration: null, key: null };
  const installation = await databaseAdapter.findOne('InstalledIntegration', {
    integrationId: resolved.key,
    companyId,
  });
  return { installation, integration: resolved.integration, key: resolved.key };
}

function validateConfiguration(configuration, schema) {
  const errors = [];
  const schemaMap = schema instanceof Map ? Object.fromEntries(schema) : schema;
  for (const [fieldName, fieldSchema] of Object.entries(schemaMap)) {
    const value = configuration[fieldName];
    if (fieldSchema.required && (value === undefined || value === null || value === '')) {
      errors.push({ field: fieldName, message: 'Required configuration field "' + fieldName + '" is missing' });
    }
  }
  return { valid: errors.length === 0, errors };
}

async function installIntegration(integrationId, data) {
  const { companyId, configuration, installedBy, permissions } = data;
  const integration = await databaseAdapter.findById('IntegrationMarketplaceItem', integrationId);
  if (!integration) {
    const error = new Error('Integration not found');
    error.code = 'NOT_FOUND';
    throw error;
  }
  // #1736: the guard resolves through the same key the row is stamped with, so
  // installing once by row_id and again by INT-… is recognised as the SAME
  // integration. Previously both legs used a raw param, so the second call saw
  // no existing row and minted a SECOND webhookSecret for one integration.
  const installationKey = integration.integrationId || integrationId;
  const existingInstallation = await databaseAdapter.findOne('InstalledIntegration', { companyId, integrationId: installationKey });
  if (existingInstallation) {
    const error = new Error('Integration already installed');
    error.code = 'ALREADY_INSTALLED';
    throw error;
  }
  if (integration.configurationSchema) {
    const validationResult = validateConfiguration(configuration || {}, integration.configurationSchema);
    if (!validationResult.valid) {
      const error = new Error(validationResult.errors[0].message);
      error.code = 'VALIDATION_ERROR';
      error.details = validationResult.errors;
      throw error;
    }
  }
  const installationData = { companyId, integrationId: installationKey, integrationRef: rowKey(integration), status: 'pending', configuration: configuration || {}, permissions: permissions || integration.permissions || [], installedBy, installedAt: new Date(), webhookSecret: generateWebhookSecret(), syncSettings: { enabled: true, frequency: 'realtime' }, usageMetrics: { apiCallsTotal: 0, apiCallsThisMonth: 0, errorCount: 0, successRate: 100 } };
  const installedIntegration = await databaseAdapter.create('InstalledIntegration', installationData);
  await databaseAdapter.findByIdAndUpdate('IntegrationMarketplaceItem', rowKey(integration), { $inc: { installCount: 1 } });
  return installedIntegration;
}

async function uninstallIntegration(integrationId, companyId) {
  // #1736: resolve EITHER id form, so an integration installed by row_id can be
  // uninstalled. Previously this filtered the raw param against a row stamped
  // with the business key, leaving the row — and its live webhookSecret —
  // permanently undeletable.
  const { installation, integration } = await findInstallation(integrationId, companyId);
  if (!installation) return null;
  await databaseAdapter.findByIdAndDelete('InstalledIntegration', rowKey(installation));
  if (integration && integration.installCount > 0) {
    await databaseAdapter.findByIdAndUpdate('IntegrationMarketplaceItem', rowKey(integration), { $inc: { installCount: -1 } });
  }
  return { success: true, message: 'Integration uninstalled successfully', integrationId, companyId };
}

async function updateConfiguration(integrationId, companyId, configuration, userId) {
  // #1736: resolve EITHER id form. This is the handler #1176 called the most
  // severe in this file — InstalledIntegration holds OAuth/API config for
  // QuickBooks, Stripe and Mercury — so it failing to address its own row meant
  // a tenant could not rotate a credential it had installed.
  const { installation, integration } = await findInstallation(integrationId, companyId);
  if (!installation) return null;
  if (integration && integration.configurationSchema) {
    const validationResult = validateConfiguration(configuration, integration.configurationSchema);
    if (!validationResult.valid) {
      const error = new Error(validationResult.errors[0].message);
      error.code = 'VALIDATION_ERROR';
      error.details = validationResult.errors;
      throw error;
    }
  }
  const updated = await databaseAdapter.findByIdAndUpdate('InstalledIntegration', rowKey(installation), { configuration, configuredBy: userId, configuredAt: new Date(), updatedBy: userId }, { new: true });
  return updated;
}

async function testConnection(integrationId, companyId) {
  // #1736: resolve EITHER id form.
  const { installation, integration } = await findInstallation(integrationId, companyId);
  if (!installation) return null;
  const startTime = Date.now();
  const hasRequiredConfig = integration && integration.configurationSchema ? Object.entries(integration.configurationSchema).every(([key, schema]) => { if (schema.required) { const value = installation.configuration && installation.configuration.get ? installation.configuration.get(key) : (installation.configuration && installation.configuration[key]); return value !== undefined && value !== null && value !== ''; } return true; }) : true;
  const testResult = hasRequiredConfig ? { success: true, message: 'Connection successful', responseTime: Date.now() - startTime, details: { version: integration && integration.version ? integration.version : 'unknown', status: 'connected' } } : { success: false, message: 'Connection failed', responseTime: Date.now() - startTime, error: 'Missing required configuration' };
  await databaseAdapter.findByIdAndUpdate('InstalledIntegration', rowKey(installation), { lastConnectionTest: { timestamp: new Date(), success: testResult.success, responseTime: testResult.responseTime, error: testResult.error }, status: testResult.success ? 'active' : installation.status });
  return testResult;
}

async function getCategories() {
  const categories = [];
  for (const category of INTEGRATION_CATEGORIES) {
    const count = await databaseAdapter.count('IntegrationMarketplaceItem', { category: category.id, status: 'active' });
    categories.push({ ...category, count });
  }
  return categories;
}

async function getIntegrationDetails(integrationId, companyId) {
  const integration = await databaseAdapter.findById('IntegrationMarketplaceItem', integrationId);
  if (!integration) return null;
  const result = { ...integration, isInstalled: false, installationStatus: null, installedAt: null };
  if (companyId) {
    // Already normalised through the catalog row before #1736, so this handler
    // was correct. Left as-is rather than routed through findInstallation to
    // avoid a second redundant catalog read; pinned by a test either way.
    const installation = await databaseAdapter.findOne('InstalledIntegration', { integrationId: integration.integrationId || integrationId, companyId });
    if (installation) { result.isInstalled = true; result.installationStatus = installation.status; result.installedAt = installation.installedAt; }
  }
  return result;
}

module.exports = { installIntegration, uninstallIntegration, updateConfiguration, testConnection, getCategories, getIntegrationDetails, validateConfiguration, generateWebhookSecret, findInstallation, INTEGRATION_CATEGORIES };
