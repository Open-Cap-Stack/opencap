'use strict';

/**
 * PendingExtraction Model
 * Issue #616: Structured extraction from data room PDFs into draft OpenCap records
 *
 * Stores AI-extracted records in a pending review queue before they are
 * committed to the main tables (Stakeholder, ShareClass, EquityGrant, SAFE).
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

/**
 * Valid record types that can be extracted.
 *
 * DELIBERATELY NOT WIDENED — see #2076.
 *
 * `clerkyDocumentParser`'s DOC_TYPE_TO_RECORD_TYPE also emits `boardConsent`
 * and `generic`, which are absent here, so those rows violate this enum.
 * Schema enforcement is opt-in and this model does not opt in, so the
 * violation is logged (#1189) and the write proceeds.
 *
 * #2050 originally added both members here. That is #2076's option (1), and
 * #2076 argues against it: `recordType` is consumed when an extraction is
 * APPROVED into a real record, so making it carry both "which table does this
 * go to" and "we could not classify this document" conflates two different
 * states into one field. The classification is ALREADY recorded separately, in
 * `metadata.documentType` (clerkyDocumentParser:334), which is the foundation
 * #2076's preferred option (3) builds on.
 *
 * So the enum stays as it is and the decision stays with #2076, which owns it.
 * What #2050 does fix is the half that needs no decision: `commitRecord` no
 * longer throws an opaque `Unknown record type` for these rows — see
 * NON_COMMITTING_RECORD_TYPES in services/extractionVocabulary.js. That is
 * true under any of #2076's three options.
 */
const RECORD_TYPES = ['stakeholder', 'shareClass', 'equityGrant', 'safe'];

// Extraction review statuses
const EXTRACTION_STATUSES = ['pending', 'approved', 'rejected'];

const pendingExtractionSchema = {
  extractionId: { type: 'string', required: true, unique: true },
  dataRoomId: { type: 'string', required: true, index: true },
  companyId: { type: 'string', required: true, index: true },
  recordType: { type: 'string', required: true, enum: RECORD_TYPES },
  extractedData: { type: 'object', required: true },
  sourceDocument: { type: 'string' },
  confidence: { type: 'number', min: 0, max: 1, default: 0 },
  status: { type: 'string', enum: EXTRACTION_STATUSES, default: 'pending' },
  reviewedBy: { type: 'string' },
  reviewedAt: { type: 'string' },
  rejectionReason: { type: 'string' },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' },
};

const baseModel = createModel('pending_extractions', pendingExtractionSchema);

const PendingExtraction = {
  ...baseModel,
  tableName: 'pending_extractions',
  schema: pendingExtractionSchema,

  RECORD_TYPES,
  EXTRACTION_STATUSES,

  /**
   * Create a new pending extraction record
   * @param {Object} data - Extraction data
   * @returns {Object} Created record
   */
  async create(data) {
    if (!data.extractionId) {
      data.extractionId = `ext_${uuidv4()}`;
    }
    if (!data.status) {
      data.status = 'pending';
    }
    return baseModel.create.call(baseModel, data);
  },

  /**
   * Find extraction by extractionId
   * @param {string} extractionId
   * @returns {Object|null}
   */
  async findByExtractionId(extractionId) {
    return baseModel.findOne.call(baseModel, { extractionId });
  },

  /**
   * Find all extractions for a data room
   * @param {string} dataRoomId
   * @param {string} [status] - Optional status filter
   * @returns {Array}
   */
  async findByDataRoom(dataRoomId, status = null) {
    const query = { dataRoomId };
    if (status) query.status = status;
    return baseModel.find.call(baseModel, query);
  },

  // Expose base model methods
  find: baseModel.find.bind(baseModel),
  findOne: baseModel.findOne.bind(baseModel),
  findById: baseModel.findById.bind(baseModel),
  updateOne: baseModel.updateOne.bind(baseModel),
  deleteOne: baseModel.deleteOne.bind(baseModel),
  countDocuments: baseModel.countDocuments.bind(baseModel),
  exists: baseModel.exists.bind(baseModel),
};

module.exports = PendingExtraction;
