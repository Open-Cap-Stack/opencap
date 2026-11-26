/**
 * Partner API Controller
 * Issue #119: Create API Access for Partners
 *
 * API controller for managing partner API keys:
 * - CRUD operations for API keys
 * - Key lifecycle management (create, revoke, refresh)
 * - Usage statistics
 * - Suspension and reactivation
 */

const partnerApiService = require('../services/partnerApiService');
const { resolveTargetCompanyId, isPlatformRole } = require('../middleware/companyScope');

/**
 * Issue #1095: this file had zero `req.user` references. Every by-id handler
 * passed req.params.id straight into a service function that looked the key up
 * by id alone, and createApiKey/getApiKeys took companyId/partnerId from the
 * client with nothing to compare them against.
 *
 * The enforcement itself lives in services/partnerApiService.js, deliberately:
 * all six by-apiKeyId functions took only the id, so a guard here would have
 * left every other caller open (#973). This layer's job is to decide WHICH
 * company the caller may act as, and hand that to the service.
 *
 * STILL NOT MOUNTED, AND THAT IS THE POINT OF THE ORDERING. No route file
 * references this controller. Because the gaps were all in the service, adding
 * a router would have taken every one live in the same commit, with no
 * separate security review — so the fix lands first and no route is added
 * here. Whether these endpoints should exist at all is #1020's question
 * (partner keys may belong in the self-service key system instead).
 */

/**
 * The company a non-platform caller is confined to, or null for a platform
 * role — meaning "no filter", deliberately cross-tenant.
 *
 * Returns undefined when the caller has no usable company scope, which every
 * handler refuses rather than passing through: null means "no company filter"
 * in the service, which on deleteApiKey is the difference between deleting
 * your own key and deleting anyone's (#1033/#1146).
 */
const scopeFor = (req) => {
  if (isPlatformRole(req.user?.role)) return null;
  return resolveTargetCompanyId(req) || undefined;
};

const SCOPE_DENIED = { error: 'Access denied: no company scope for this request' };

/**
 * Create a new API key
 */
const createApiKey = async (req, res) => {
  try {
    const { partnerId, name, description, permissions, rateLimit, expiresAt, ipWhitelist } = req.body;

    // Validate required fields. companyId is no longer among them: it comes
    // from the caller, not the body, so demanding it in the payload would ask
    // for a value that is then ignored.
    if (!partnerId || !name) {
      return res.status(400).json({
        error: 'Missing required fields: partnerId and name are required'
      });
    }

    // Issue #1095: companyId was taken from the body, so the payload named the
    // tenant a partner API key was minted for. Worse than a plain override —
    // the by-id handlers check that same companyId, so a key planted with an
    // attacker-named company then satisfies its own ownership check.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json(SCOPE_DENIED);
    }

    const result = await partnerApiService.generateApiKey({
      partnerId,
      companyId,
      name,
      description,
      permissions,
      rateLimit,
      expiresAt,
      ipWhitelist
    });

    res.status(201).json({
      ...result,
      message: 'API key created successfully. Store the key and secret securely - the secret will not be shown again.'
    });
  } catch (error) {
    console.error('Error creating API key:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get all API keys for a partner
 */
const getApiKeys = async (req, res) => {
  try {
    const { partnerId } = req.query;

    if (!partnerId) {
      return res.status(400).json({ error: 'Partner ID required' });
    }

    // partnerId is not a tenancy boundary — one partner integrates with many
    // companies, which is the whole point of a partner API — so listing by it
    // alone returned every tenant's keys for that partner, keyHash and
    // secretHash included.
    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const apiKeys = await partnerApiService.getApiKeysByPartner(partnerId, scope);
    res.status(200).json(apiKeys);
  } catch (error) {
    console.error('Error getting API keys:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get API key by ID
 */
const getApiKeyById = async (req, res) => {
  try {
    const { id } = req.params;

    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const apiKey = await partnerApiService.getApiKeyById(id, scope);

    if (!apiKey) {
      return res.status(404).json({ error: 'API key not found' });
    }

    res.status(200).json(apiKey);
  } catch (error) {
    console.error('Error getting API key:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update API key
 */
const updateApiKey = async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body;

    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const updatedApiKey = await partnerApiService.updateApiKey(id, updates, scope);

    if (!updatedApiKey) {
      return res.status(404).json({ error: 'API key not found' });
    }

    res.status(200).json(updatedApiKey);
  } catch (error) {
    console.error('Error updating API key:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Delete API key
 */
const deleteApiKey = async (req, res) => {
  try {
    const { id } = req.params;

    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await partnerApiService.deleteApiKey(id, scope);

    if (!result.success) {
      return res.status(404).json({ error: result.error });
    }

    res.status(200).json({ message: 'API key deleted' });
  } catch (error) {
    console.error('Error deleting API key:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Revoke API key
 */
const revokeApiKey = async (req, res) => {
  try {
    const { id } = req.params;

    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await partnerApiService.revokeApiKey(id, scope);

    if (!result.success) {
      if (result.error === 'API key not found') {
        return res.status(404).json({ error: result.error });
      }
      return res.status(400).json({ error: result.error });
    }

    res.status(200).json({ message: 'API key revoked' });
  } catch (error) {
    console.error('Error revoking API key:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Refresh API key secret
 */
const refreshApiKey = async (req, res) => {
  try {
    const { id } = req.params;

    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await partnerApiService.refreshApiKey(id, scope);

    if (!result.success) {
      if (result.error === 'API key not found') {
        return res.status(404).json({ error: result.error });
      }
      return res.status(400).json({ error: result.error });
    }

    res.status(200).json({
      newSecret: result.newSecret,
      message: 'API key secret refreshed. Store the new secret securely - it will not be shown again.'
    });
  } catch (error) {
    console.error('Error refreshing API key:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get API key usage statistics
 */
const getApiKeyUsage = async (req, res) => {
  try {
    const { id } = req.params;

    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const usage = await partnerApiService.getApiKeyUsage(id, scope);

    if (usage.error) {
      return res.status(404).json({ error: usage.error });
    }

    res.status(200).json(usage);
  } catch (error) {
    console.error('Error getting API key usage:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Suspend API key
 */
const suspendApiKey = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await partnerApiService.suspendApiKey(id, reason, { expectedCompanyId: scope });

    if (!result.success) {
      if (result.error === 'API key not found') {
        return res.status(404).json({ error: result.error });
      }
      return res.status(400).json({ error: result.error });
    }

    res.status(200).json({ message: 'API key suspended' });
  } catch (error) {
    console.error('Error suspending API key:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Reactivate suspended API key
 */
const reactivateApiKey = async (req, res) => {
  try {
    const { id } = req.params;

    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const result = await partnerApiService.reactivateApiKey(id, scope);

    if (!result.success) {
      if (result.error === 'API key not found') {
        return res.status(404).json({ error: result.error });
      }
      return res.status(400).json({ error: result.error });
    }

    res.status(200).json({ message: 'API key reactivated' });
  } catch (error) {
    console.error('Error reactivating API key:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Validate API key
 */
const validateApiKey = async (req, res) => {
  try {
    const { key, secret } = req.body;

    if (!key || !secret) {
      return res.status(400).json({
        error: 'Key and secret are required'
      });
    }

    const result = await partnerApiService.validateApiKey(key, secret);

    res.status(200).json(result);
  } catch (error) {
    console.error('Error validating API key:', error);
    res.status(500).json({ error: error.message });
  }
};

module.exports = {
  createApiKey,
  getApiKeys,
  getApiKeyById,
  updateApiKey,
  deleteApiKey,
  revokeApiKey,
  refreshApiKey,
  getApiKeyUsage,
  suspendApiKey,
  reactivateApiKey,
  validateApiKey
};
