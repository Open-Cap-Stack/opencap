/**
 * Partner API Service
 * Issue #119: Create API Access for Partners
 *
 * Business logic for partner API key management including:
 * - API key generation and validation
 * - Rate limiting
 * - Permission checking
 * - Usage tracking
 */

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const databaseAdapter = require('./databaseAdapter');
// Issue #1661: adapter-created rows carry row_id, NOT _id — in PRODUCTION.
// zerodbService's local fallback invents an _id (zerodbService.js:520-523); the
// remote branch stores row_data verbatim (:531-535) and the fallback is gated out
// of production (:382-384). So `doc._id` is defined in every test and undefined on
// the real API, and the by-id writers throw on a falsy id
// (databaseAdapter.js:412-414). Shared resolver, not a local copy: this class has
// been fixed four times one subsystem at a time (#818, #1618, #1629, #1661).
const { rowKey } = require('../utils/rowKey');
const { numericField } = require('../utils/numericField');


/**
 * Generate a cryptographically secure random string
 * @param {number} length - Length of the string
 * @returns {string} Random string
 */
const generateSecureString = (length = 32) => {
  return crypto.randomBytes(length).toString('hex');
};

/**
 * Hash a string using SHA-256
 * @param {string} value - Value to hash
 * @returns {string} Hashed value
 */
const hashValue = (value) => {
  return crypto.createHash('sha256').update(value).digest('hex');
};

/**
 * Issue #1095: resolve an API key by its business id, confined to one company.
 *
 * Every by-apiKeyId function here did a bare
 * `findOne('ApiKey', { apiKeyId })` and then read or mutated, with no company
 * anywhere in the filter. The enforcement belongs HERE rather than in the
 * controller: the functions take only the id, so a controller-only guard would
 * leave every other caller — a job, another service, a future router — open.
 * That is #973's lesson, where a controller was guarded, the issue closed, and
 * it was correctly reopened.
 *
 * Two things this does beyond the company comparison:
 *
 * EXACT MATCH. apiKeyId is `APIK-${uuid.slice(0,8).toUpperCase()}` — the short
 * business-id shape ZeroDB's substring matching collides on (#977/#979). A
 * lookup for APIK-A1B2C3D4 can return APIK-A1B2C3D4E5: a different key, very
 * possibly another tenant's. Acting on it would be a cross-tenant write that
 * the company comparison alone would not catch, because the row returned
 * genuinely belongs to whoever owns it.
 *
 * DENY WHEN companyId IS ABSENT. This is the opposite of the valuationPartner
 * convention, where a null company means "platform-wide, visible to all" and
 * denying would hide real rows. The model settles it rather than a judgement
 * call: models/ApiKey.js declares `companyId: { type: 'string', required: true }`,
 * and generateApiKey is the only writer. So an ApiKey row with no company is
 * corrupt data, not a deliberate global, and must not be reachable by whoever
 * asks first.
 *
 * @param {string} apiKeyId
 * @param {string|null} [expectedCompanyId] - when set, the key must belong to
 *   this company. null/undefined preserves platform-wide behaviour, for
 *   platform callers and already-authorised internal callers.
 * @returns {Promise<Object|null>} the key, or null if absent or not theirs
 */
const resolveOwnedApiKey = async (apiKeyId, expectedCompanyId = null) => {
  if (!apiKeyId) return null;

  let apiKey = await databaseAdapter.findOne('ApiKey', { apiKeyId });

  if (!apiKey || apiKey.apiKeyId !== apiKeyId) {
    // findOne returned a substring neighbour (or nothing) — widen and pick the
    // exact row, which need not be first in the result set.
    const candidates = await databaseAdapter.find('ApiKey', { apiKeyId });
    apiKey = (candidates || []).find(k => k && k.apiKeyId === apiKeyId) || null;
  }

  if (!apiKey) return null;

  if (expectedCompanyId) {
    if (!apiKey.companyId || String(apiKey.companyId) !== String(expectedCompanyId)) {
      return null;
    }
  }

  return apiKey;
};

/*
 * Issue #1661: this file's local `rowKey` was
 *
 *     const rowKey = (apiKey) => apiKey._id || apiKey.row_id || apiKey.id;
 *
 * — the right idea with the PRECEDENCE INVERTED. Its own comment says "ZeroDB
 * rows carry `row_id`, not `_id`", and it then tries `_id` first. It happened
 * to work only because `_id` is undefined on an adapter-created row so `||`
 * fell through; the moment a row carried both (a model-created row does) it
 * would have preferred the wrong key. It was also the FIFTH local copy of this
 * expression in the repo. Replaced by the shared resolver, which prefers
 * row_id, keeps `_id` for genuinely model-created rows, and uses explicit
 * nullish checks so a legitimate 0 cannot fall through.
 */

/**
 * Strip the hashes before anything leaves the service.
 *
 * keyHash/secretHash are offline-crackable material: the plaintexts are
 * `oc_`/`ocs_` + hex from generateSecureString, hashed with a single
 * unsalted SHA-256 pass. Not newly broken by #1095, but these functions now
 * return rows to callers where previously some returned adapter count
 * objects, so the hashes would have started reaching responses.
 */
const publicApiKey = (apiKey) => {
  if (!apiKey) return apiKey;
  const { keyHash, secretHash, ...rest } = apiKey;
  return rest;
};

/**
 * Generate a new API key pair
 * @param {Object} partnerData - Partner data
 * @returns {Object} Generated API key info
 */
const generateApiKey = async (partnerData) => {
  const {
    partnerId,
    companyId,
    name,
    description = '',
    permissions = [],
    rateLimit = { requestsPerMinute: 60, requestsPerHour: 1000 },
    expiresAt = null,
    ipWhitelist = []
  } = partnerData;

  // Generate unique API key ID
  const apiKeyId = `APIK-${uuidv4().slice(0, 8).toUpperCase()}`;

  // Generate key and secret
  const key = `oc_${generateSecureString(16)}`;
  const secret = `ocs_${generateSecureString(24)}`;

  // Hash key and secret for storage
  const keyHash = hashValue(key);
  const secretHash = hashValue(secret);

  // Create API key record
  const apiKeyData = {
    apiKeyId,
    partnerId,
    companyId,
    keyHash,
    secretHash,
    name,
    description,
    permissions,
    rateLimit,
    status: 'active',
    expiresAt,
    ipWhitelist,
    lastUsedAt: null,
    usageCount: 0,
    usageHistory: []
  };

  const savedApiKey = await databaseAdapter.create('ApiKey', apiKeyData);

  // Return the plaintext key and secret (only shown once)
  return {
    apiKeyId: savedApiKey.apiKeyId || apiKeyId,
    key,
    secret,
    partnerId,
    companyId,
    name,
    permissions,
    rateLimit,
    status: 'active',
    expiresAt,
    createdAt: savedApiKey.createdAt
  };
};

/**
 * Validate an API key and secret
 * @param {string} key - API key
 * @param {string} secret - API secret
 * @returns {Object} Validation result
 */
const validateApiKey = async (key, secret) => {
  try {
    // Hash the provided key to search
    const keyHash = hashValue(key);

    // Find API key by hash
    const apiKey = await databaseAdapter.findOne('ApiKey', { keyHash });

    if (!apiKey) {
      return { valid: false, reason: 'Invalid API key' };
    }

    // Verify secret
    const secretHash = hashValue(secret);
    if (apiKey.secretHash !== secretHash) {
      return { valid: false, reason: 'Invalid API secret' };
    }

    // Check status
    if (apiKey.status === 'suspended') {
      return { valid: false, reason: 'API key is suspended' };
    }

    if (apiKey.status === 'revoked') {
      return { valid: false, reason: 'API key is revoked' };
    }

    // Check expiration
    if (apiKey.expiresAt && new Date(apiKey.expiresAt) < new Date()) {
      return { valid: false, reason: 'API key has expired' };
    }

    // Update last used timestamp
    await databaseAdapter.findByIdAndUpdate(
      'ApiKey',
      rowKey(apiKey),
      { lastUsedAt: new Date() },
      { new: true }
    );

    return {
      valid: true,
      apiKey: {
        apiKeyId: apiKey.apiKeyId,
        partnerId: apiKey.partnerId,
        companyId: apiKey.companyId,
        permissions: apiKey.permissions,
        rateLimit: apiKey.rateLimit,
        ipWhitelist: apiKey.ipWhitelist
      }
    };
  } catch (error) {
    console.error('Error validating API key:', error);
    throw error;
  }
};

/**
 * Revoke an API key
 * @param {string} apiKeyId - API key ID
 * @returns {Object} Result
 */
const revokeApiKey = async (apiKeyId, expectedCompanyId = null) => {
  // Not-theirs and does-not-exist deliberately return the SAME error: apiKeyIds
  // are APIK- plus 8 hex, so a distinguishable refusal would confirm which ids
  // name real keys somewhere on the platform.
  const apiKey = await resolveOwnedApiKey(apiKeyId, expectedCompanyId);

  if (!apiKey) {
    return { success: false, error: 'API key not found' };
  }

  if (apiKey.status === 'revoked') {
    return { success: false, error: 'API key is already revoked' };
  }

  await databaseAdapter.findByIdAndUpdate(
    'ApiKey',
    rowKey(apiKey),
    { status: 'revoked', revokedAt: new Date() },
    { new: true }
  );

  return { success: true, message: 'API key revoked' };
};

/**
 * Refresh an API key secret
 * @param {string} apiKeyId - API key ID
 * @returns {Object} Result with new secret
 */
const refreshApiKey = async (apiKeyId, expectedCompanyId = null) => {
  // The sharpest function in this file: it rotates secretHash AND returns the
  // new plaintext secret, so an unguarded call handed the caller a working
  // credential for another tenant's partner integration — credential issuance,
  // not a data read. It also rotated the victim's secret out from under their
  // live integration, so the same call was a denial of service on them.
  const apiKey = await resolveOwnedApiKey(apiKeyId, expectedCompanyId);

  if (!apiKey) {
    return { success: false, error: 'API key not found' };
  }

  if (apiKey.status === 'revoked') {
    return { success: false, error: 'Cannot refresh a revoked API key' };
  }

  // Generate new secret
  const newSecret = `ocs_${generateSecureString(24)}`;
  const secretHash = hashValue(newSecret);

  await databaseAdapter.findByIdAndUpdate(
    'ApiKey',
    rowKey(apiKey),
    { secretHash },
    { new: true }
  );

  return {
    success: true,
    newSecret,
    message: 'API key secret refreshed. Store the new secret securely.'
  };
};

/**
 * Get API key usage statistics
 * @param {string} apiKeyId - API key ID
 * @returns {Object} Usage statistics
 */
const getApiKeyUsage = async (apiKeyId, expectedCompanyId = null) => {
  const apiKey = await resolveOwnedApiKey(apiKeyId, expectedCompanyId);

  if (!apiKey) {
    return { error: 'API key not found' };
  }

  return {
    apiKeyId: apiKey.apiKeyId,
    totalRequests: apiKey.usageCount || 0,
    lastUsedAt: apiKey.lastUsedAt,
    usageHistory: apiKey.usageHistory || []
  };
};

/**
 * Check if request is within rate limits
 * @param {Object} apiKey - API key object
 * @param {Object} currentUsage - Current usage counts
 * @returns {Object} Rate limit check result
 */
const checkRateLimit = async (apiKey, currentUsage) => {
  const { requestsPerMinute, requestsPerHour } = apiKey.rateLimit;
  const { minuteCount, hourCount } = currentUsage;

  if (minuteCount > requestsPerMinute) {
    return {
      allowed: false,
      reason: 'Rate limit exceeded (per minute)',
      retryAfter: 60
    };
  }

  if (hourCount > requestsPerHour) {
    return {
      allowed: false,
      reason: 'Rate limit exceeded (per hour)',
      retryAfter: 3600
    };
  }

  return {
    allowed: true,
    remaining: {
      minute: requestsPerMinute - minuteCount,
      hour: requestsPerHour - hourCount
    }
  };
};

/**
 * Suspend an API key
 * @param {string} apiKeyId - API key ID
 * @param {string} reason - Suspension reason
 * @returns {Object} Result
 */
/**
 * Note the signature: `reason` keeps position 2 and the company arrives in an
 * options object. Inserting expectedCompanyId as the second positional
 * parameter would have silently reinterpreted every existing
 * `suspendApiKey(id, 'some reason')` call as a company filter — the reason
 * string becomes the expected companyId, matches nothing, and the call starts
 * returning "API key not found". A security parameter that breaks callers
 * quietly, in the direction of refusing legitimate work, is the wrong shape
 * even when it fails closed.
 */
const suspendApiKey = async (apiKeyId, reason = 'No reason provided', { expectedCompanyId = null } = {}) => {
  const apiKey = await resolveOwnedApiKey(apiKeyId, expectedCompanyId);

  if (!apiKey) {
    return { success: false, error: 'API key not found' };
  }

  if (apiKey.status === 'revoked') {
    return { success: false, error: 'Cannot suspend a revoked API key' };
  }

  await databaseAdapter.findByIdAndUpdate(
    'ApiKey',
    rowKey(apiKey),
    {
      status: 'suspended',
      suspendedAt: new Date(),
      suspensionReason: reason
    },
    { new: true }
  );

  return { success: true, message: 'API key suspended' };
};

/**
 * Reactivate a suspended API key
 * @param {string} apiKeyId - API key ID
 * @returns {Object} Result
 */
const reactivateApiKey = async (apiKeyId, expectedCompanyId = null) => {
  const apiKey = await resolveOwnedApiKey(apiKeyId, expectedCompanyId);

  if (!apiKey) {
    return { success: false, error: 'API key not found' };
  }

  if (apiKey.status !== 'suspended') {
    return { success: false, error: 'API key is not suspended' };
  }

  await databaseAdapter.findByIdAndUpdate(
    'ApiKey',
    rowKey(apiKey),
    {
      status: 'active',
      reactivatedAt: new Date(),
      suspendedAt: null,
      suspensionReason: null
    },
    { new: true }
  );

  return { success: true, message: 'API key reactivated' };
};

/**
 * Get all API keys for a partner
 * @param {string} partnerId - Partner ID
 * @returns {Array} API keys
 */
const getApiKeysByPartner = async (partnerId, expectedCompanyId = null) => {
  // partnerId is not a tenancy boundary: one partner integrates with many
  // companies, which is the whole point of a partner API. Scoped at the QUERY
  // rather than by filtering the result, since a cross-tenant read narrowed
  // afterwards has still read the rows — and these rows carry keyHash and
  // secretHash.
  const filter = { partnerId };
  if (expectedCompanyId) filter.companyId = expectedCompanyId;
  const rows = await databaseAdapter.find('ApiKey', filter);
  return (rows || [])
    // Exact-match post-filter: ZeroDB filters are substring-style (#979), so a
    // filtered read can still surface a neighbouring tenant's rows.
    .filter(k => !expectedCompanyId || String(k.companyId) === String(expectedCompanyId))
    .map(publicApiKey);
};

/**
 * Get API key by ID
 * @param {string} apiKeyId - API key ID
 * @returns {Object} API key
 */
const getApiKeyById = async (apiKeyId, expectedCompanyId = null) => {
  const apiKey = await resolveOwnedApiKey(apiKeyId, expectedCompanyId);
  return apiKey ? publicApiKey(apiKey) : null;
};

/**
 * Update API key
 * @param {string} apiKeyId - API key ID
 * @param {Object} updates - Updates to apply
 * @returns {Object} Updated API key
 */
const updateApiKey = async (apiKeyId, updates, expectedCompanyId = null) => {
  // `permissions` is in the allowed list with no validation, so an unguarded
  // call could widen another company's key — a '*' wildcard, for instance.
  const apiKey = await resolveOwnedApiKey(apiKeyId, expectedCompanyId);

  if (!apiKey) {
    return null;
  }

  // Don't allow updating sensitive fields. companyId is deliberately absent
  // from this list, so an update can never reassign a key to another tenant.
  const allowedUpdates = ['name', 'description', 'permissions', 'rateLimit', 'ipWhitelist', 'expiresAt'];
  const filteredUpdates = {};

  for (const key of allowedUpdates) {
    if (updates[key] !== undefined) {
      filteredUpdates[key] = updates[key];
    }
  }

  await databaseAdapter.findByIdAndUpdate(
    'ApiKey',
    rowKey(apiKey),
    filteredUpdates,
    { new: true }
  );

  // Issue #1095 (handoff point 2): this used to RETURN findByIdAndUpdate's
  // result. The adapter resolves to ZeroDB's count object ({ modified_count }),
  // not the document — so callers were handed a count presented as "the updated
  // API key", and any `if (!result)` guard on it would be dead code since the
  // object is truthy even when nothing matched. Success is determined by the
  // pre-fetch above; the merged row is built locally.
  return publicApiKey({ ...apiKey, ...filteredUpdates });
};

/**
 * Delete API key
 * @param {string} apiKeyId - API key ID
 * @returns {Object} Result
 */
const deleteApiKey = async (apiKeyId, expectedCompanyId = null) => {
  // A hard delete, so there is no recovering the row and no audit trail of
  // which key was removed — the victim's partner integration simply stops
  // authenticating with no record of why.
  const apiKey = await resolveOwnedApiKey(apiKeyId, expectedCompanyId);

  if (!apiKey) {
    return { success: false, error: 'API key not found' };
  }

  await databaseAdapter.findByIdAndDelete('ApiKey', rowKey(apiKey));

  return { success: true };
};

/**
 * Check if API key has required permission
 * @param {Object} apiKey - API key object
 * @param {string} requiredPermission - Required permission
 * @returns {boolean} Has permission
 */
const checkPermission = (apiKey, requiredPermission) => {
  const { permissions } = apiKey;

  if (!permissions || permissions.length === 0) {
    return false;
  }

  // Check for wildcard permission
  if (permissions.includes('*')) {
    return true;
  }

  // Check for exact match
  if (permissions.includes(requiredPermission)) {
    return true;
  }

  // Check for category wildcard (e.g., 'read:*' matches 'read:companies')
  const [action] = requiredPermission.split(':');
  if (permissions.includes(`${action}:*`)) {
    return true;
  }

  return false;
};

/**
 * Record API usage
 * @param {string} apiKeyId - API key ID
 */
const recordApiUsage = async (apiKeyId) => {
  const today = new Date().toISOString().split('T')[0];
  const apiKey = await databaseAdapter.findOne('ApiKey', { apiKeyId });

  if (!apiKey) {
    return;
  }

  // Update usage count
  const usageHistory = apiKey.usageHistory || [];
  const todayEntry = usageHistory.find(entry => entry.date === today);

  if (todayEntry) {
    todayEntry.count++;
  } else {
    usageHistory.push({ date: today, count: 1 });
    // Keep only last 30 days
    if (usageHistory.length > 30) {
      usageHistory.shift();
    }
  }

  await databaseAdapter.findByIdAndUpdate(
    'ApiKey',
    rowKey(apiKey),
    {
      // Issue #1892: `apiKey` is a ZeroDB read (`databaseAdapter.findOne`
      // above), so `usageCount` is a string and `+` concatenated it, then wrote
      // it back — compounding one digit per API call: 1, "11", "111", "1111".
      // This is billing-adjacent accounting, so the stored number being wrong
      // is the whole point of the field.
      //
      // `todayEntry.count++` above is incidentally safe: `++` coerces to a
      // number. Another instance of one counter in a pair staying right while
      // its neighbour does not, which is why reading past this is easy.
      usageCount: numericField(apiKey.usageCount, 0) + 1,
      usageHistory,
      lastUsedAt: new Date()
    },
    { new: true }
  );
};

module.exports = {
  generateApiKey,
  validateApiKey,
  revokeApiKey,
  refreshApiKey,
  getApiKeyUsage,
  checkRateLimit,
  suspendApiKey,
  reactivateApiKey,
  getApiKeysByPartner,
  getApiKeyById,
  updateApiKey,
  deleteApiKey,
  checkPermission,
  recordApiUsage
};
