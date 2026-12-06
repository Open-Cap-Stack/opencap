/**
 * TermsAcceptance Model — Issue #2242
 *
 * Append-only record of a user accepting a legal document at a specific
 * version. ONE ROW PER DOCUMENT PER ACCEPTANCE — rows are never updated in
 * place, so the full history (who accepted which document at which version,
 * when, from where) is preserved for audit.
 *
 * Follows the repo's ZeroDB `createModel` convention (see models/Stakeholder.js,
 * models/Activity.js).
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

const termsAcceptanceSchema = {
  _id: { type: 'string', required: true, unique: true },
  acceptanceId: { type: 'string', required: true, unique: true },

  // Who accepted. `user_id` is the OCS user's userId (or _id).
  user_id: { type: 'string', required: true },

  // Which document ('terms' | 'privacy') and at what version.
  document: { type: 'string', required: true },
  version: { type: 'string', required: true },

  // When, and from where.
  accepted_at: { type: 'string', required: true },
  ip: { type: 'string' },
  user_agent: { type: 'string' },

  // How the acceptance was collected: 'register' | 'login' | 'sso' | 'accept_endpoint'.
  source: { type: 'string' },

  createdAt: { type: 'date' },
  updatedAt: { type: 'date' },
};

const baseModel = createModel('terms_acceptances', termsAcceptanceSchema);

const TermsAcceptance = {
  ...baseModel,
  tableName: 'terms_acceptances',
  schema: termsAcceptanceSchema,

  /**
   * Record ONE acceptance row (append-only). Never updates an existing row.
   *
   * @param {Object} data - { user_id, document, version, accepted_at?, ip?, user_agent?, source? }
   * @returns {Object} the created row
   */
  async create(data) {
    if (!data || !data.user_id) {
      throw new Error('user_id is required');
    }
    if (!data.document) {
      throw new Error('document is required');
    }
    if (!data.version) {
      throw new Error('version is required');
    }

    const row = {
      acceptanceId: data.acceptanceId || `terms_${uuidv4()}`,
      user_id: data.user_id,
      document: data.document,
      version: data.version,
      accepted_at: data.accepted_at || new Date().toISOString(),
      ip: data.ip || null,
      user_agent: data.user_agent || null,
      source: data.source || null,
    };

    return baseModel.create.call(baseModel, row);
  },

  /**
   * All acceptance rows for a user (every document, every version ever
   * accepted). Append-only history, newest-or-oldest order not guaranteed.
   *
   * @param {string} userId
   * @returns {Array}
   */
  async findByUser(userId) {
    if (!userId) return [];
    return baseModel.find.call(baseModel, { user_id: userId });
  },

  /**
   * Has the user accepted this exact document at this exact version?
   *
   * @param {string} userId
   * @param {string} document
   * @param {string} version
   * @returns {boolean}
   */
  async hasAccepted(userId, document, version) {
    if (!userId || !document || !version) return false;
    const rows = await baseModel.find.call(baseModel, {
      user_id: userId,
      document,
      version,
    });
    return Array.isArray(rows) && rows.length > 0;
  },
};

module.exports = TermsAcceptance;
