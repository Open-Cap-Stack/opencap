/**
 * SPVTimeline Model
 * Issue #269: SPV Timeline Events
 *
 * Tracks timeline events for an SPV including status changes,
 * LP activity, document events, and system events.
 */

const { createModel } = require('./base/ZeroDBModel');

/**
 * Valid event types.
 *
 * ISSUE #2088: `'funding'` AND `'investor'` WERE MISSING, AND THEIR ABSENCE WAS
 * SILENT.
 *
 * This list was written for #269, before the wire flow (#749) and the LP
 * commitment flow existed. Those flows then shipped writing types this enum did
 * not contain, and `create` below throws on an out-of-enum type — so three live
 * audit writes had NEVER succeeded:
 *
 *   controllers/SPVWire.js:190      'funding'   wire instructions updated
 *   controllers/SPVWire.js:433      'funding'   wire funds received
 *   controllers/SPVInvestor.js:947  'investor'  LP commitment submitted
 *
 * Every one of the three wraps the call in `try { } catch { /* Non-critical. *\/ }`
 * — correct for its own purpose, a timeline write must not fail the money
 * operation — so the throw was swallowed with no log and the event vanished.
 *
 * The events are the money events on an SPV, and what was lost is the
 * reconstruction. `confirmWireReceived` mutates a CUMULATIVE `wiredAmount` in
 * place, so after two tranches nothing records either one or which
 * administrator confirmed them; the timeline entry carried the amount, the
 * actor and the time and was the only audit trail for it. Likewise a
 * commitment overwrites `committedAmount`/`status`, and the timeline entry was
 * the only history of the transition.
 *
 * Widening the enum rather than rewriting the three call sites: the names are
 * right, consistent with the existing members' granularity, and more useful to
 * a timeline filter than folding both into `'lp_activity'` would be.
 *
 * The enum is KEPT — tests/security/spvTimelineEventTypes.test.js pins that an
 * undeclared type is still refused. Dropping the check would make every call
 * site "work" and leave a timeline UI's filters meaningless.
 *
 * THE REAL FAILURE WAS THE MISSING RECONCILIATION, not the two members: this
 * list and its only writers live in different files with nothing checking them
 * against each other (the #2050 shape). That suite's static ratchet is what
 * closes the class — it sweeps every `type:` literal handed to
 * `SPVTimeline.create` across the tree, so the next flow to add an event type
 * cannot reintroduce this silently while the swallow is still there.
 */
const VALID_TYPES = [
  'status_change',
  'lp_activity',
  'document',
  'system',
  'wizard',
  'funding',
  'investor',
];

const validators = {
  isValidType: (type) => VALID_TYPES.includes(type)
};

// Schema definition for documentation and validation
const spvTimelineSchema = {
  spvId: { type: 'string', required: true },
  companyId: { type: 'string', required: true },
  type: { type: 'string', required: true, enum: VALID_TYPES },
  description: { type: 'string' },
  message: { type: 'string' },
  userName: { type: 'string' },
  userId: { type: 'string' },
  timestamp: { type: 'date' },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('spv_timeline', spvTimelineSchema);

// Extended SPVTimeline model with business logic
const SPVTimeline = {
  ...baseModel,
  tableName: 'spv_timeline',
  schema: spvTimelineSchema,
  validators,
  VALID_TYPES,

  /**
   * Create a new timeline event with validation
   * @param {Object} data - Event data
   * @returns {Object} Created event
   */
  async create(data) {
    if (!data.spvId) {
      throw new Error('spvId is required');
    }
    if (!data.companyId) {
      throw new Error('companyId is required');
    }
    if (!data.type) {
      throw new Error('type is required');
    }
    if (!validators.isValidType(data.type)) {
      throw new Error(`Invalid type. Valid values: ${VALID_TYPES.join(', ')}`);
    }

    const doc = {
      ...data,
      timestamp: data.timestamp || new Date().toISOString()
    };

    return baseModel.create.call(baseModel, doc);
  },

  /**
   * Find all timeline events for a given SPV, sorted by createdAt desc
   * @param {string} spvId - SPV identifier
   * @param {Object} options - Query options (limit)
   * @returns {Array} Matching events sorted newest first
   */
  async findBySPV(spvId, options = {}) {
    const { limit = 50 } = options;
    const events = await baseModel.find.call(baseModel, { spvId }, { limit });
    // Sort by createdAt descending (newest first)
    return events.sort((a, b) => {
      const dateA = new Date(a.createdAt || a.timestamp || 0);
      const dateB = new Date(b.createdAt || b.timestamp || 0);
      return dateB - dateA;
    });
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

module.exports = SPVTimeline;
