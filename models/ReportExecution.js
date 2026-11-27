/**
 * ReportExecution Model
 * Issue #112: Create Report Scheduling System
 *
 * Data model for tracking report execution history with support for:
 * - Execution status tracking
 * - File storage metadata
 * - Delivery status per recipient
 * - Error tracking
 *
 * Migrated to ZeroDB
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

// Valid statuses
const VALID_STATUSES = ['pending', 'running', 'completed', 'failed'];

/**
 * Valid delivery statuses.
 *
 * Issue #2051 part 2: `'sent'` was being WRITTEN by
 * `reportSchedulingService.js:553` and was not in this list, so a row marked
 * `'sent'` was counted by nothing — `getDeliverySuccessRate` returned 0% for
 * an execution where every recipient succeeded, and `deliveredAt` stayed null.
 *
 * `'sent'` IS ADDED RATHER THAN RELABELLED TO `'delivered'`. The tidier option
 * is the wrong one, and this was measured rather than assumed:
 * `reportSchedulingService` contains no email service, no transporter and no
 * send call of any kind — grep for `sendEmail|emailService|transporter`
 * returns nothing. It marks recipients immediately after generating an
 * artifact. So the code knows it produced and handed over a report; it does
 * not know anything was delivered.
 *
 * Writing `'delivered'` there would be #1900 exactly — `verificationEmailSent:
 * true` for mail that was accepted and then dropped. #1917/#1923 exist because
 * the gap between "handed to the transport" and "delivered" is where that
 * incident lived, so collapsing the two states here would re-manufacture it in
 * a different report.
 *
 * Order reflects the real lifecycle: pending -> sent -> delivered, with failed
 * terminal from either.
 */
const DELIVERY_STATUSES = ['pending', 'sent', 'delivered', 'failed'];

/**
 * Statuses that count toward the delivery success rate.
 *
 * `'sent'` counts. A report handed to its delivery path is a success for this
 * metric; the alternative is a rate reading 0% on every healthy execution,
 * which is what #2051 reported and is a worse answer than a slightly
 * optimistic one. When a real delivery confirmation exists, `'delivered'` is
 * the stronger signal, and both are counted.
 */
const DELIVERY_SUCCESS_STATUSES = ['sent', 'delivered'];

// Schema definition for documentation and validation
const reportExecutionSchema = {
  executionId: { type: 'string', required: true, unique: true },
  scheduleId: { type: 'string', required: true },
  startedAt: { type: 'date', required: true },
  completedAt: { type: 'date', default: null },
  status: { type: 'string', enum: VALID_STATUSES, default: 'pending' },
  fileUrl: { type: 'string', default: null },
  fileSize: { type: 'number', default: null },
  fileName: { type: 'string', default: null },
  error: { type: 'string', default: null },
  deliveryStatus: { type: 'array', default: [] },
  reportParameters: { type: 'object', default: {} },
  metadata: { type: 'object', default: {} },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('report_executions', reportExecutionSchema);

// Extended ReportExecution model with business logic
const ReportExecution = {
  ...baseModel,
  tableName: 'report_executions',
  schema: reportExecutionSchema,

  // Export constants
  VALID_STATUSES,
  DELIVERY_STATUSES,
  // #2051: exported so a consumer shares this definition rather than
  // re-deriving which statuses count as success — the writer/reader split
  // that caused this bug in the first place.
  DELIVERY_SUCCESS_STATUSES,

  /**
   * Create a new report execution with defaults
   * @param {Object} data - Execution data
   * @returns {Object} Created execution
   */
  async create(data) {
    if (!data.executionId) {
      data.executionId = `exec_${uuidv4()}`;
    }

    if (!data.startedAt) {
      data.startedAt = new Date().toISOString();
    }

    if (!data.status) {
      data.status = 'pending';
    }

    return baseModel.create.call(baseModel, data);
  },

  /**
   * Find execution by executionId
   * @param {string} executionId - Execution ID
   * @returns {Object|null} Execution or null
   */
  async findByExecutionId(executionId) {
    return baseModel.findOne.call(baseModel, { executionId });
  },

  /**
   * Find executions by schedule
   * @param {string} scheduleId - Schedule ID
   * @param {Object} options - Query options
   * @returns {Array} Executions for schedule
   */
  async findBySchedule(scheduleId, options = {}) {
    const query = { scheduleId };
    if (options.status) {
      query.status = options.status;
    }
    return baseModel.find.call(baseModel, query);
  },

  /**
   * Get execution duration in ms
   * @param {Object} execution - Execution object
   * @returns {number|null} Duration in ms
   */
  getDuration(execution) {
    if (!execution.startedAt) return null;
    const endTime = execution.completedAt ? new Date(execution.completedAt) : new Date();
    return endTime.getTime() - new Date(execution.startedAt).getTime();
  },

  /**
   * Check if execution is complete
   * @param {Object} execution - Execution object
   * @returns {boolean} True if complete
   */
  isComplete(execution) {
    return execution.status === 'completed' || execution.status === 'failed';
  },

  /**
   * Get delivery success rate
   * @param {Object} execution - Execution object
   * @returns {number|null} Success rate percentage
   */
  getDeliverySuccessRate(execution) {
    if (!execution.deliveryStatus || execution.deliveryStatus.length === 0) {
      return null;
    }
    // #2051 part 2: counts 'sent' as well as 'delivered'. The only producer
    // writes 'sent', so testing for 'delivered' alone returned 0% for every
    // successful execution. See DELIVERY_SUCCESS_STATUSES for why the two
    // states are kept distinct rather than merged.
    const delivered = execution.deliveryStatus
      .filter(d => DELIVERY_SUCCESS_STATUSES.includes(d.status)).length;
    return (delivered / execution.deliveryStatus.length) * 100;
  },

  /**
   * Start execution
   * @param {string} executionId - Execution ID
   * @returns {Object} Updated execution
   */
  async start(executionId) {
    return baseModel.updateOne.call(baseModel,
      { executionId },
      { $set: { status: 'running', startedAt: new Date().toISOString() } }
    );
  },

  /**
   * Complete execution
   * @param {string} executionId - Execution ID
   * @param {Object} fileDetails - File details
   * @returns {Object} Updated execution
   */
  async complete(executionId, fileDetails = {}) {
    return baseModel.updateOne.call(baseModel,
      { executionId },
      {
        $set: {
          status: 'completed',
          completedAt: new Date().toISOString(),
          fileUrl: fileDetails.fileUrl,
          fileSize: fileDetails.fileSize,
          fileName: fileDetails.fileName
        }
      }
    );
  },

  /**
   * Mark execution as failed
   * @param {string} executionId - Execution ID
   * @param {string} error - Error message
   * @returns {Object} Updated execution
   */
  async fail(executionId, error) {
    return baseModel.updateOne.call(baseModel,
      { executionId },
      {
        $set: {
          status: 'failed',
          completedAt: new Date().toISOString(),
          error
        }
      }
    );
  },

  /**
   * Update delivery status
   * @param {string} executionId - Execution ID
   * @param {string} recipient - Recipient email
   * @param {string} status - Delivery status
   * @param {string} error - Error message (if failed)
   * @returns {Object} Updated execution
   */
  async updateDeliveryStatus(executionId, recipient, status, error = null) {
    const execution = await this.findByExecutionId(executionId);
    if (!execution) {
      throw new Error('Execution not found');
    }

    const deliveryStatus = execution.deliveryStatus || [];
    const existingIndex = deliveryStatus.findIndex(d => d.recipient === recipient);

    // #2051 part 2: `deliveredAt` stays gated on 'delivered' DELIBERATELY.
    //
    // Stamping it for 'sent' would assert a delivery that nothing confirmed —
    // the same overclaim the enum comment rejects, and the field name is the
    // claim. `sentAt` records the thing that actually happened, so a 'sent'
    // row now carries a real timestamp without lying about which event it is.
    const nowIso = new Date().toISOString();
    const deliveryEntry = {
      recipient,
      status,
      sentAt: (status === 'sent' || status === 'delivered') ? nowIso : null,
      deliveredAt: status === 'delivered' ? nowIso : null,
      error
    };

    if (existingIndex >= 0) {
      deliveryStatus[existingIndex] = deliveryEntry;
    } else {
      deliveryStatus.push(deliveryEntry);
    }

    return baseModel.updateOne.call(baseModel,
      { executionId },
      { $set: { deliveryStatus } }
    );
  },

  // Expose base model methods
  find: baseModel.find.bind(baseModel),
  findOne: baseModel.findOne.bind(baseModel),
  findById: baseModel.findById.bind(baseModel),
  updateOne: baseModel.updateOne.bind(baseModel),
  updateMany: baseModel.updateMany.bind(baseModel),
  findOneAndUpdate: baseModel.findOneAndUpdate.bind(baseModel),
  findByIdAndUpdate: baseModel.findByIdAndUpdate.bind(baseModel),
  deleteOne: baseModel.deleteOne.bind(baseModel),
  deleteMany: baseModel.deleteMany.bind(baseModel),
  findOneAndDelete: baseModel.findOneAndDelete.bind(baseModel),
  findByIdAndDelete: baseModel.findByIdAndDelete.bind(baseModel),
  countDocuments: baseModel.countDocuments.bind(baseModel),
  exists: baseModel.exists.bind(baseModel),
  distinct: baseModel.distinct.bind(baseModel),
  aggregate: baseModel.aggregate.bind(baseModel)
};

module.exports = ReportExecution;
