/**
 * AccountingConnection Model
 * Issue #761 (epic #759): QuickBooks Integration + Capital Reconciliation
 * Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md section 7
 *
 * One row per accounting provider a company has connected. Holds the OAuth
 * tokens for that connection, encrypted at rest.
 *
 * Naming note: the PRD writes this field as `organization_id`. This codebase
 * has no `organization_id` anywhere — tenancy is `companyId` across every
 * model, and every company-scoping fix (#832/#834/#845-858) keys on it. The
 * PRD also says to follow existing OpenCap conventions rather than introduce
 * a separate pattern, so `companyId` wins. Same reasoning for camelCase
 * fields generally.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');
const { encrypt, decrypt } = require('../utils/tokenEncryption');

/**
 * Providers this model can represent. QuickBooks is the only one implemented
 * for the MVP; the field exists so a second provider does not require a
 * schema change (Xero is already listed in SUPPORTED_INTEGRATIONS).
 */
const VALID_PROVIDERS = ['quickbooks', 'xero'];

/**
 * Connection lifecycle.
 *   active       — tokens valid, syncing allowed
 *   expired      — refresh token rejected; user must reconnect
 *   revoked      — disconnected by the user or by the provider
 *   error        — last sync failed in a way that needs attention
 */
const VALID_STATUSES = ['active', 'expired', 'revoked', 'error'];

const validators = {
  isValidProvider: (p) => VALID_PROVIDERS.includes(p),
  isValidStatus: (s) => VALID_STATUSES.includes(s),
};

const accountingConnectionSchema = {
  connectionId: { type: 'string', required: true, unique: true },
  companyId: { type: 'string', required: true },
  provider: { type: 'string', required: true, enum: VALID_PROVIDERS },
  // The provider's own id for the connected company (QuickBooks realmId).
  externalCompanyId: { type: 'string', required: true },
  // Stored as AES-256-GCM ciphertext, never plaintext. The PRD's "never store
  // QuickBooks credentials" refers to the user's login; OAuth tokens are
  // what we hold instead, and they are encrypted.
  accessTokenEncrypted: { type: 'string' },
  refreshTokenEncrypted: { type: 'string' },
  tokenExpiresAt: { type: 'date' },
  status: { type: 'string', required: true, enum: VALID_STATUSES, default: 'active' },
  lastSyncedAt: { type: 'date' },
  // Why the connection last failed, surfaced in the "Sync failed" UI state.
  lastSyncError: { type: 'string' },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' },
};

const baseModel = createModel('accounting_connections', accountingConnectionSchema);

/** Fields that must never reach a client response. */
const SECRET_FIELDS = ['accessTokenEncrypted', 'refreshTokenEncrypted'];

const AccountingConnection = {
  ...baseModel,
  tableName: 'accounting_connections',
  schema: accountingConnectionSchema,
  validators,
  VALID_PROVIDERS,
  VALID_STATUSES,

  /**
   * Create a connection, encrypting the tokens on the way in.
   *
   * @param {Object} data - connection fields; accessToken/refreshToken are
   *   accepted in plaintext and stored encrypted.
   * @returns {Object} the created row
   */
  async create(data) {
    if (!data || !data.companyId) {
      throw new Error('companyId is required');
    }
    if (!validators.isValidProvider(data.provider)) {
      throw new Error(`Invalid provider. Must be one of: ${VALID_PROVIDERS.join(', ')}`);
    }
    if (!data.externalCompanyId) {
      throw new Error('externalCompanyId is required');
    }
    if (data.status && !validators.isValidStatus(data.status)) {
      throw new Error(`Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}`);
    }

    const now = new Date().toISOString();
    const { accessToken, refreshToken, ...rest } = data;

    const row = {
      ...rest,
      connectionId: data.connectionId || `conn-${uuidv4()}`,
      status: data.status || 'active',
      createdAt: data.createdAt || now,
      updatedAt: now,
    };

    if (accessToken) row.accessTokenEncrypted = encrypt(accessToken);
    if (refreshToken) row.refreshTokenEncrypted = encrypt(refreshToken);

    return baseModel.create.call(baseModel, row);
  },

  /**
   * The active connection for a company and provider, or null.
   * Always scoped by companyId — there is no unscoped lookup by design.
   */
  async findByCompany(companyId, provider = 'quickbooks') {
    if (!companyId) return null;
    return baseModel.findOne.call(baseModel, { companyId, provider });
  },

  /**
   * Look up by the model's own id, still scoped to a company so one tenant
   * cannot read another's connection by guessing an id.
   */
  async findByConnectionId(connectionId, companyId) {
    if (!connectionId || !companyId) return null;
    return baseModel.findOne.call(baseModel, { connectionId, companyId });
  },

  /**
   * Decrypt the stored tokens for use by the API client.
   * Kept separate from the read path so tokens are only ever decrypted where
   * a caller explicitly asks for them.
   *
   * @returns {{accessToken: string|null, refreshToken: string|null}}
   */
  decryptTokens(connection) {
    if (!connection) return { accessToken: null, refreshToken: null };
    return {
      accessToken: connection.accessTokenEncrypted
        ? decrypt(connection.accessTokenEncrypted)
        : null,
      refreshToken: connection.refreshTokenEncrypted
        ? decrypt(connection.refreshTokenEncrypted)
        : null,
    };
  },

  /**
   * Encrypt a single token for storage.
   *
   * Issue #762: the API client writes a rotated token back on every refresh —
   * Intuit invalidates the refresh token it was just given — so something
   * outside `create` has to produce ciphertext. Exposing it here keeps every
   * encrypt/decrypt decision for this model in one file; the service importing
   * `utils/tokenEncryption` directly would be a second place obliged to stay
   * in step with the storage format.
   *
   * @param {string} token - plaintext token
   * @returns {string} AES-256-GCM ciphertext
   */
  encryptToken(token) {
    return encrypt(token);
  },

  /**
   * Strip encrypted tokens before a connection is returned to a client.
   * The ciphertext is not a secret on its own, but there is no reason for it
   * to leave the server and every reason not to normalise sending it.
   */
  sanitize(connection) {
    if (!connection || typeof connection !== 'object') return connection;
    const safe = { ...connection };
    for (const field of SECRET_FIELDS) delete safe[field];
    return safe;
  },

  // No passthrough block needed: createModel() copies every prototype method
  // onto the instance as a bound own property precisely so that the
  // { ...baseModel } spread above keeps them.
};

module.exports = AccountingConnection;
module.exports.SECRET_FIELDS = SECRET_FIELDS;
