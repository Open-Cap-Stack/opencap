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
  const existingInstallation = await databaseAdapter.findOne('InstalledIntegration', { companyId, integrationId: integration.integrationId || integrationId });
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
  const installationData = { companyId, integrationId: integration.integrationId || integrationId, integrationRef: rowKey(integration), status: 'pending', configuration: configuration || {}, permissions: permissions || integration.permissions || [], installedBy, installedAt: new Date(), webhookSecret: generateWebhookSecret(), syncSettings: { enabled: true, frequency: 'realtime' }, usageMetrics: { apiCallsTotal: 0, apiCallsThisMonth: 0, errorCount: 0, successRate: 100 } };
  const installedIntegration = await databaseAdapter.create('InstalledIntegration', installationData);
  await databaseAdapter.findByIdAndUpdate('IntegrationMarketplaceItem', rowKey(integration), { $inc: { installCount: 1 } });
  return installedIntegration;
}

async function uninstallIntegration(integrationId, companyId) {
  const installation = await databaseAdapter.findOne('InstalledIntegration', { integrationId, companyId });
  if (!installation) return null;
  await databaseAdapter.findByIdAndDelete('InstalledIntegration', rowKey(installation));
  const integration = await databaseAdapter.findOne('IntegrationMarketplaceItem', { integrationId });
  if (integration && integration.installCount > 0) {
    await databaseAdapter.findByIdAndUpdate('IntegrationMarketplaceItem', rowKey(integration), { $inc: { installCount: -1 } });
  }
  return { success: true, message: 'Integration uninstalled successfully', integrationId, companyId };
}

async function updateConfiguration(integrationId, companyId, configuration, userId) {
  const installation = await databaseAdapter.findOne('InstalledIntegration', { integrationId, companyId });
  if (!installation) return null;
  const integration = await databaseAdapter.findOne('IntegrationMarketplaceItem', { integrationId });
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
  const installation = await databaseAdapter.findOne('InstalledIntegration', { integrationId, companyId });
  if (!installation) return null;
  const integration = await databaseAdapter.findOne('IntegrationMarketplaceItem', { integrationId });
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
    const installation = await databaseAdapter.findOne('InstalledIntegration', { integrationId: integration.integrationId || integrationId, companyId });
    if (installation) { result.isInstalled = true; result.installationStatus = installation.status; result.installedAt = installation.installedAt; }
  }
  return result;
}

module.exports = { installIntegration, uninstallIntegration, updateConfiguration, testConnection, getCategories, getIntegrationDetails, validateConfiguration, generateWebhookSecret, INTEGRATION_CATEGORIES };
