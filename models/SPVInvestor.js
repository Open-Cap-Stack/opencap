/**
 * SPVInvestor Model
 * Issue #590: SPV LP Management
 *
 * Manages LP (Limited Partner) investors on a per-SPV basis.
 * Tracks invite status, commitment amounts, and wiring for each investor.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const { isValidEmailFormat } = require('../utils/emailFormat');

// Valid investor statuses (lifecycle)
const VALID_STATUSES = ['invited', 'applied', 'committed', 'wired', 'declined'];

const validators = {
  isValidStatus: (status) => VALID_STATUSES.includes(status),
  // Issue #1583: this was #1440's original regex verbatim. #1440's header named
  // this file as part of its sweep and never converted it, so it stayed live on
  // the create path below — and on the BULK-INVITE path in
  // controllers/SPVInvestor.js, which calls this validator directly and so
  // admitted a whole uploaded list of undeliverable addresses in one request.
  //
  // Kept as a named validator delegating to the shared one, rather than
  // inlining isValidEmailFormat at each call site: this function is part of the
  // model's public surface (`SPVInvestor.validators.isValidEmail`) and the
  // controller depends on it, so delegating here is what makes the single
  // definition reach both callers.
  isValidEmail: (email) => isValidEmailFormat(email)
};

// Schema definition for documentation and validation
const spvInvestorSchema = {
  spvId: { type: 'string', required: true },
  userId: { type: 'string' },
  email: { type: 'string', required: true },
  name: { type: 'string', required: true },
  status: { type: 'string', required: true, enum: VALID_STATUSES, default: 'invited' },
  committedAmount: { type: 'number', default: 0 },
  wiredAmount: { type: 'number', default: 0 },
  invitedAt: { type: 'date' },
  committedAt: { type: 'date' },
  wiredAt: { type: 'date' },
  // When this LP accepted the SPV's LP terms as part of submitting their own
  // commitment (#748). Distinct from committedAt: an admin can set an LP's
  // status to 'committed' on their behalf after a wet-ink subscription, in
  // which case there is no in-app acceptance to record. Absent on every row
  // predating self-service commitment, and a missing value means "no in-app
  // acceptance on file", never "accepted".
  lpTermsAcceptedAt: { type: 'date' },
  tags: { type: 'array', default: [] },
  accreditation: { type: 'string' },
  notes: { type: 'string' },
  inviteToken: { type: 'string', unique: true },
  // When the invite token stops being accepted. Set for shareable invite
  // links, which are handed out without a known recipient and so must not
  // stay valid forever (#755). Absent on older rows and on email invites,
  // which are addressed to a specific person; a missing value means no
  // expiry rather than already-expired.
  inviteTokenExpiry: { type: 'date' },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('spv_investors', spvInvestorSchema);

/**
 * Generate a cryptographically secure invite token.
 * @returns {string} A URL-safe random token
 */
function generateInviteToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Extended SPVInvestor model with business logic
const SPVInvestor = {
  ...baseModel,
  tableName: 'spv_investors',
  schema: spvInvestorSchema,
  validators,
  VALID_STATUSES,
  generateInviteToken,

  /**
   * Create a new SPV investor record with validation
   * @param {Object} data - Investor data
   * @returns {Object} Created investor
   */
  async create(data) {
    if (!data.spvId) {
      throw new Error('spvId is required');
    }
    if (!data.email) {
      throw new Error('email is required');
    }
    if (!data.name) {
      throw new Error('name is required');
    }
    if (!validators.isValidEmail(data.email)) {
      throw new Error('Invalid email format');
    }
    if (data.status && !validators.isValidStatus(data.status)) {
      throw new Error(`Invalid status. Valid values: ${VALID_STATUSES.join(', ')}`);
    }

    const doc = {
      ...data,
      status: data.status || 'invited',
      committedAmount: data.committedAmount || 0,
      wiredAmount: data.wiredAmount || 0,
      tags: data.tags || [],
      inviteToken: data.inviteToken || generateInviteToken(),
      invitedAt: data.invitedAt || new Date().toISOString()
    };

    return baseModel.create.call(baseModel, doc);
  },

  /**
   * Find all investors for a given SPV
   * @param {string} spvId - SPV identifier
   * @param {Object} filter - Additional filters (e.g. { status: 'committed' })
   * @returns {Array} Matching investors
   */
  async findBySPV(spvId, filter = {}) {
    return baseModel.find.call(baseModel, { spvId, ...filter });
  },

  /**
   * Find an investor by invite token
   * @param {string} token - Invite token
   * @returns {Object|null} Investor or null
   */
  async findByInviteToken(token) {
    return baseModel.findOne.call(baseModel, { inviteToken: token });
  },

  // Expose base model methods
  find: baseModel.find.bind(baseModel),
  findOne: baseModel.findOne.bind(baseModel),
  findById: baseModel.findById.bind(baseModel),
  updateOne: baseModel.updateOne.bind(baseModel),
  findOneAndUpdate: baseModel.findOneAndUpdate.bind(baseModel),
  findByIdAndUpdate: baseModel.findByIdAndUpdate.bind(baseModel),
  deleteOne: baseModel.deleteOne.bind(baseModel),
  findOneAndDelete: baseModel.findOneAndDelete.bind(baseModel),
  findByIdAndDelete: baseModel.findByIdAndDelete.bind(baseModel),
  countDocuments: baseModel.countDocuments.bind(baseModel),
  exists: baseModel.exists.bind(baseModel)
};

module.exports = SPVInvestor;
