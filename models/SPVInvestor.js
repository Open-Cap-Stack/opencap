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
   * @param {Object} filter - Additional filters (e.g. { status: 'committed' }),
   *   or pagination (limit, skip) — see #2325
   * @returns {Array} Matching investors
   */
  async findBySPV(spvId, filter = {}) {
    // Issue #2325: same shape as #2315's findByCompany fix. ZeroDBModel.find
    // is find(query, options) — options.limit/skip are the real pagination
    // params. Merging the whole filter into query would ask ZeroDB to match
    // rows whose `limit` field equals N (no real row has one), silently
    // returning zero instead of a page. Latent today — every current caller
    // only passes {}, { status }, or a companyId filter — but the landmine
    // is identical to #2315's, so it is fixed the same way rather than left
    // for the next caller that adds pagination to trip over.
    const { limit, skip, ...rest } = filter;
    const options = {};
    if (limit !== undefined) options.limit = limit;
    if (skip !== undefined) options.skip = skip;
    return baseModel.find.call(baseModel, { spvId, ...rest }, options);
  },

  /**
   * Find an investor by invite token
   * @param {string} token - Invite token
   * @returns {Object|null} Investor or null
   */
  async findByInviteToken(token) {
    const found = await baseModel.findOne.call(baseModel, { inviteToken: token });

    /**
     * Issue #2099: re-compare the token EXACTLY.
     *
     * #979: ZeroDB substring-matches string fields on reads, and
     * `ZeroDBModel.find` applies no client-side exact-match post-filter — it
     * passes the filter to the store and unwraps the rows. So a value that is
     * merely a SUBSTRING of a real token returned that token's row.
     *
     * For this field that was a pre-auth disclosure and an enumeration
     * oracle. `generateInviteToken` above produces
     * `crypto.randomBytes(32).toString('hex')` — a 64-char hex string — so a
     * short guessed prefix is a plausible value, and the sole caller is
     * `GET /api/v1/spv/join/:token`, declared BEFORE
     * `router.use(authenticateToken)` (routes/v1/spvRoutes.js:71 vs :74) and
     * documented "Public — intentionally unauthenticated ... The 32-byte
     * token is the credential". A matched prefix returned the SPV's SPVID,
     * Name, Purpose, Status, targetSize/allocation and lpMinimumInvestment to
     * an unauthenticated caller, for any SPV on the platform — no tenancy
     * involved, since the token is the only scope. Measured: a 6-character
     * prefix matched a real 64-character token.
     *
     * It also restores a property the route's docblock already claimed but
     * did not hold: "answers 404 identically for an unknown and a revoked
     * token so the endpoint cannot be used to probe which tokens exist".
     * Short prefixes were exactly that probe, and a successful probe returned
     * data rather than a 404.
     *
     * THIS IS #1546, on the copy that sweep did not reach.
     * `services/inviteRedemptionService.js:126` carries the identical remedy
     * for `User.inviteToken`, pinned by
     * tests/security/inviteRedemptionSingleUse.test.js:263 — same field name,
     * same generator, same `findOne({ inviteToken })` shape.
     *
     * `String(... ?? '')` on both sides deliberately: a row with no stored
     * token must not compare equal to a caller's `''`, and a non-string
     * argument (an object such as `{ $ne: null }` — the operator-injection
     * shape #999/#1001 closed on the write side) must be refused rather than
     * coerced into a match.
     *
     * Read-side only: this method's single caller performs no write, so a
     * matched prefix never let anyone join an SPV or alter a record.
     */
    if (!found || String(found.inviteToken ?? '') !== String(token ?? '')) {
      return null;
    }

    return found;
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
