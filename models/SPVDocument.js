/**
 * SPVDocument Model
 * Issue #269: SPV Document Management
 *
 * Manages documents attached to a specific SPV, including
 * deal documents, data room files, LP documents, and compliance docs.
 */

const { createModel } = require('./base/ZeroDBModel');

// Valid document categories
const VALID_CATEGORIES = ['Deal documents', 'Data room', 'LP documents', 'Compliance'];

// Valid document statuses
const VALID_STATUSES = ['draft', 'pending', 'signed', 'executed'];

const validators = {
  isValidCategory: (cat) => VALID_CATEGORIES.includes(cat),
  isValidStatus: (status) => VALID_STATUSES.includes(status)
};

// Schema definition for documentation and validation
const spvDocumentSchema = {
  spvId: { type: 'string', required: true },
  companyId: { type: 'string', required: true },
  name: { type: 'string', required: true },
  fileName: { type: 'string' },
  category: { type: 'string', enum: VALID_CATEGORIES, default: 'Deal documents' },
  status: { type: 'string', enum: VALID_STATUSES, default: 'draft' },
  url: { type: 'string' },
  fileUrl: { type: 'string' },
  // Issue #902: the file's actual bytes, base64-encoded.
  //
  // Uploads previously stored ONLY `url` — a path under /tmp/uploads/spv-docs
  // on Railway, whose filesystem is ephemeral. The bytes were gone on the next
  // deploy, so nothing could serve the file even once a download endpoint
  // existed. Issue #235 fixed the identical problem for regular documents the
  // same way; this is the SPV table's version of that field, deliberately
  // named identically so documentController's resolveBase64Content and this
  // controller agree on the spelling.
  //
  // Absent on every row uploaded before this change — those files are
  // unrecoverable and downloadDocument says so explicitly rather than 404ing
  // as if the document did not exist.
  fileContentBase64: { type: 'string' },
  contentType: { type: 'string' },
  fileSize: { type: 'number' },
  uploadDate: { type: 'date' },
  uploaderName: { type: 'string' },
  uploaderId: { type: 'string' },
  signatories: { type: 'array', default: [] },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('spv_documents', spvDocumentSchema);

// Extended SPVDocument model with business logic
const SPVDocument = {
  ...baseModel,
  tableName: 'spv_documents',
  schema: spvDocumentSchema,
  validators,
  VALID_CATEGORIES,
  VALID_STATUSES,

  /**
   * Create a new SPV document record with validation
   * @param {Object} data - Document data
   * @returns {Object} Created document
   */
  async create(data) {
    if (!data.spvId) {
      throw new Error('spvId is required');
    }
    if (!data.companyId) {
      throw new Error('companyId is required');
    }
    if (!data.name) {
      throw new Error('name is required');
    }
    if (data.category && !validators.isValidCategory(data.category)) {
      throw new Error(`Invalid category. Valid values: ${VALID_CATEGORIES.join(', ')}`);
    }
    if (data.status && !validators.isValidStatus(data.status)) {
      throw new Error(`Invalid status. Valid values: ${VALID_STATUSES.join(', ')}`);
    }

    const doc = {
      ...data,
      category: data.category || 'Deal documents',
      status: data.status || 'draft',
      signatories: data.signatories || [],
      uploadDate: data.uploadDate || new Date().toISOString()
    };

    return baseModel.create.call(baseModel, doc);
  },

  /**
   * Find all documents for a given SPV
   * @param {string} spvId - SPV identifier
   * @param {Object} filter - Additional filters, or pagination (limit, skip) — see #2325
   * @returns {Array} Matching documents
   */
  async findBySPV(spvId, filter = {}) {
    // Issue #2325: same fix as SPVInvestor.findBySPV above — see that
    // comment for the root cause (ZeroDBModel.find is a two-argument call;
    // limit/skip belong in options, not merged into the query).
    const { limit, skip, ...rest } = filter;
    const options = {};
    if (limit !== undefined) options.limit = limit;
    if (skip !== undefined) options.skip = skip;
    return baseModel.find.call(baseModel, { spvId, ...rest }, options);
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

module.exports = SPVDocument;
