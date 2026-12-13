/**
 * Stakeholder Routes
 * Migrated to use ZeroDB model
 */

const express = require('express');
const multer = require('multer');
const router = express.Router();
const stakeholderController = require('../../controllers/stakeholderController');
const stakeholderImportController = require('../../controllers/stakeholderImportController');
const bulkReportsController = require('../../controllers/bulkReportsController');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const { auditAction } = require('../../middleware/auditLog');
const qsbsEligibilityService = require('../../services/qsbsEligibilityService');

// Issue #2254: CSV/XLSX upload for bulk import. Memory storage (the buffer is
// parsed in-process, never written to disk) with a 10 MB cap — a 350-row sheet
// is a few hundred KB, so this is generous while bounding memory per request.
const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  // Spreadsheets only. Browsers disagree on CSV mimetypes, so the extension
  // also counts.
  fileFilter: (req, file, cb) => {
    if (/\.(csv|xlsx|xls)$/i.test(file.originalname) || /csv|spreadsheet|ms-excel/.test(file.mimetype)) {
      return cb(null, true);
    }
    return cb(new Error('Only CSV or XLSX files can be imported'));
  },
});

// Report a rejected or oversized upload as the caller's error, not a 500.
const receiveImportFile = (req, res, next) => importUpload.single('file')(req, res, (err) => (
  err ? res.status(400).json({ error: err.message }) : next()
));

// Apply authentication to all stakeholder routes
router.use(authenticateToken);

/**
 * POST /api/v1/stakeholders/reports/bulk
 * Generate bulk reports for multiple stakeholders
 */
router.post('/reports/bulk', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), bulkReportsController.generateBulkReports);

/**
 * GET /api/v1/stakeholders/import/template
 * Issue #2254: download a CSV (or ?format=xlsx) template whose headers
 * round-trip through POST /stakeholders/import. Declared BEFORE `/:id` so the
 * literal path is not captured by the id param route.
 */
router.get('/import/template', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), stakeholderImportController.getImportTemplate);

/**
 * POST /api/v1/stakeholders/import
 * Issue #2254 + #2263: bulk import stakeholders from a CSV/XLSX upload (multipart
 * field `file`) OR a JSON `rows` array. Company-scoped from the auth context
 * only; idempotent by email within the company. Starts a BACKGROUND job and
 * returns 202 + { jobId } immediately (#2263) — a 350–500 row import no longer
 * blocks the request past the gateway timeout. Declared BEFORE `/:id` for the
 * same reason as the template route.
 */
router.post('/import', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), receiveImportFile, auditAction('import_stakeholders', 'stakeholder'), stakeholderImportController.importStakeholders);

/**
 * GET /api/v1/stakeholders/import/status/:jobId
 * Issue #2263: poll the progress and final result of an import job started by
 * POST /stakeholders/import. Company-scoped — a job is only readable by the
 * company that created it (another tenant's job id returns 404). Declared BEFORE
 * `/:id` so `/import/status/...` is not captured by the id param route.
 */
router.get('/import/status/:jobId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), stakeholderImportController.getImportStatus);

/**
 * GET /api/v1/stakeholders
 * Get all stakeholders (supports companyId, projectId, role, status filters + pagination)
 */
router.get('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'employee', 'service_provider']), stakeholderController.getAllStakeholders);

/**
 * GET /api/v1/stakeholders/:id/qsbs-eligibility
 * Issue #656: QSBS Section 1202 eligibility check for a stakeholder
 * Query params: entityType, grossAssetsAtIssuance, acquisitionDate, businessType,
 *               sharesAcquired, acquisitionPrice
 */
router.get('/:id/qsbs-eligibility', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const { entityType, grossAssetsAtIssuance, acquisitionDate, businessType, sharesAcquired, acquisitionPrice } = req.query;
    const eligibilityData = {
      stakeholderId: req.params.id,
      entityType,
      grossAssetsAtIssuance: grossAssetsAtIssuance ? parseFloat(grossAssetsAtIssuance) : undefined,
      acquisitionDate,
      businessType,
      sharesAcquired: sharesAcquired ? parseInt(sharesAcquired, 10) : undefined,
      acquisitionPrice: acquisitionPrice ? parseFloat(acquisitionPrice) : undefined
    };
    const result = qsbsEligibilityService.evaluateEligibility(eligibilityData);
    res.status(200).json(result);
  } catch (error) {
    console.error('QSBS eligibility check failed:', error);
    res.status(500).json({ message: error.message });
  }
});

/**
 * GET /api/v1/stakeholders/:id
 * Get stakeholder by ID (_id or stakeholderId)
 */
router.get('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'employee', 'service_provider']), stakeholderController.getStakeholderById);

/**
 * POST /api/v1/stakeholders
 * Create a new stakeholder
 */
router.post('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), auditAction('create_stakeholder', 'stakeholder'), stakeholderController.createStakeholder);

/**
 * PUT /api/v1/stakeholders/:id
 * Update a stakeholder
 */
router.put('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), auditAction('update_stakeholder', 'stakeholder'), stakeholderController.updateStakeholderById);

/**
 * DELETE /api/v1/stakeholders/:id
 * Delete a stakeholder
 */
router.delete('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), auditAction('delete_stakeholder', 'stakeholder'), stakeholderController.deleteStakeholderById);

module.exports = router;
