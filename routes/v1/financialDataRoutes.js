/**
 * Financial Data Import/Export Routes
 * 
 * [Feature] OCDI-201: Implement financial data import/export
 * 
 * API endpoints for importing and exporting financial data in various formats
 * including CSV, Excel, JSON, and integration with external accounting systems.
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const financialDataService = require('../../services/financialDataService');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const { securityLogger } = require('../../middleware/securityAuditLogger');
const { isPlatformRole, resolveTargetCompanyId } = require('../../middleware/companyScope');
// Issue #1352: the import-template download builds its Content-Disposition
// filename from a query parameter.
const { safeHeaderFilename } = require('../../utils/safeHeaderFilename');

// Configure multer for file uploads (use /tmp for Railway compatibility)
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = process.env.RAILWAY_ENVIRONMENT
      ? '/tmp/uploads/imports'
      : path.join(__dirname, '../../uploads/imports');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    // Generate unique filename
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, `import-${uniqueSuffix}${path.extname(file.originalname)}`);
  }
});

const upload = multer({
  storage: storage,
  limits: {
    fileSize: 50 * 1024 * 1024 // 50MB limit
  },
  fileFilter: (req, file, cb) => {
    // Check file type
    const allowedTypes = ['.csv', '.json', '.xlsx', '.xls'];
    const fileExt = path.extname(file.originalname).toLowerCase();

    if (allowedTypes.includes(fileExt)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${fileExt}`), false);
    }
  }
});

// Apply authentication to all routes
router.use(authenticateToken);

/**
 * @swagger
 * /api/v1/financial-data/import:
 *   post:
 *     tags: [Financial Data]
 *     summary: Import financial data
 *     description: Import financial data from CSV, Excel, or JSON files
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: The file to import
 *               importType:
 *                 type: string
 *                 enum: [transactions, financial_reports, spv_data, chart_of_accounts]
 *                 description: Type of data being imported
 *               companyId:
 *                 type: string
 *                 description: Company ID for the imported data
 *               format:
 *                 type: string
 *                 enum: [csv, json, xlsx]
 *                 description: File format
 *     responses:
 *       200:
 *         description: Import completed successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 recordsProcessed:
 *                   type: integer
 *                 recordsSuccessful:
 *                   type: integer
 *                 recordsFailed:
 *                   type: integer
 *                 errors:
 *                   type: array
 *                   items:
 *                     type: string
 *       400:
 *         description: Invalid request or validation errors
 *       403:
 *         description: Insufficient permissions
 */
router.post('/import', hasRole(['super_admin', 'admin', 'founder', 'accountant']), upload.single('file'), async (req, res) => {
  let filePath = null;

  try {
    const { importType, companyId, format } = req.body;

    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    if (!importType) {
      return res.status(400).json({ error: 'Import type is required' });
    }

    filePath = req.file.path;
    const fileFormat = format || path.extname(req.file.originalname).slice(1);

    // Issue #1069: the guard was `if (companyId && ...)`, so OMITTING companyId
    // skipped it entirely and the import was then filed under `undefined`.
    // Combined with the always-true stub this meant an import could be
    // attributed to any company, or to none. Resolve from the JWT instead, so
    // there is always a company and it is always the caller's (a platform role
    // may still target another company explicitly).
    const targetCompanyId = resolveTargetCompanyId(req);
    if (!targetCompanyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }
    if (!validateCompanyAccess(req.user, targetCompanyId)) {
      return res.status(403).json({ error: 'Access denied to specified company' });
    }

    // Perform import
    const importResult = await financialDataService.importFinancialData(
      filePath, 
      fileFormat, 
      {
        companyId: targetCompanyId,
        userId: req.user.id,
        importType
      }
    );

    // Clean up uploaded file
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    res.json({
      success: true,
      message: 'Import completed',
      ...importResult
    });

  } catch (error) {
    // Clean up uploaded file on error
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    console.error('Import error:', error);
    res.status(500).json({ 
      error: error.message,
      success: false
    });
  }
});

/**
 * @swagger
 * /api/v1/financial-data/export:
 *   get:
 *     tags: [Financial Data]
 *     summary: Export financial data
 *     description: Export financial data in various formats
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: exportType
 *         required: true
 *         schema:
 *           type: string
 *           enum: [transactions, financial_reports, spv_performance, compliance_report]
 *         description: Type of data to export
 *       - in: query
 *         name: format
 *         required: true
 *         schema:
 *           type: string
 *           enum: [csv, json, xlsx, pdf]
 *         description: Export format
 *       - in: query
 *         name: companyId
 *         schema:
 *           type: string
 *         description: Filter by company ID
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Start date for date range filter
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *         description: End date for date range filter
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10000
 *         description: Maximum number of records to export
 *     responses:
 *       200:
 *         description: Export completed successfully
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 *           application/json:
 *             schema:
 *               type: object
 *           application/vnd.openxmlformats-officedocument.spreadsheetml.sheet:
 *             schema:
 *               type: string
 *               format: binary
 *       400:
 *         description: Invalid export parameters
 *       403:
 *         description: Insufficient permissions
 */
router.get('/export', hasRole(['super_admin', 'admin', 'founder', 'accountant', 'manager']), async (req, res) => {
  try {
    const { exportType, format, companyId, startDate, endDate, limit } = req.query;

    if (!exportType || !format) {
      return res.status(400).json({ error: 'Export type and format are required' });
    }

    // Issue #1069: `companyId` went into the query UNCONDITIONALLY, so omitting
    // it produced `{ companyId: undefined }` — the #1033 shape, where an
    // undefined filter value serialises away and matches EVERY TENANT. On a
    // financial-data EXPORT endpoint that is a platform-wide dump of every
    // company's financials, and it needed no companyId at all to trigger:
    // the `if (companyId && ...)` guard below was skipped precisely in the
    // case that leaked everything.
    //
    // Resolved from the JWT and validated before the query is built, so the
    // filter can never carry undefined.
    const targetCompanyId = resolveTargetCompanyId(req);
    if (!targetCompanyId && !isPlatformRole(req.user?.role)) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }
    if (targetCompanyId && !validateCompanyAccess(req.user, targetCompanyId)) {
      return res.status(403).json({ error: 'Access denied to specified company' });
    }

    // Build query from parameters
    const query = {
      startDate,
      endDate,
      limit: parseInt(limit) || 10000
    };
    // Only set the key when there is a real value: a platform operator
    // deliberately exporting across companies omits it, which is distinct from
    // an unscoped caller accidentally doing so.
    if (targetCompanyId) {
      query.companyId = targetCompanyId;
    } else {
      // Issue #1185: state that intent EXPLICITLY instead of leaving it implied
      // by an absent key. `generateComplianceReport` used to read a missing
      // scope as "every company" by default — the
      // #845/#846/#848/#849/#854/#856 shape — and now refuses unless the
      // cross-company read is actually requested. Reaching this branch requires
      // the isPlatformRole check above to have passed, so the flag is derived
      // from a decision already made and validated here; it is never read from
      // client input.
      query.allCompanies = true;
    }

    // Perform export
    const exportedData = await financialDataService.exportFinancialData(
      query,
      format,
      {
        userId: req.user.id,
        exportType
      }
    );

    // Set appropriate headers based on format
    const timestamp = new Date().toISOString().split('T')[0];
    // Issue #1352: `exportType` is a raw query parameter. It is currently
    // UNREACHABLE as an injection — the awaited exportFinancialData() above
    // throws on an unknown export type before any header is set, which is why
    // the issue correctly excluded this site. Sanitised anyway, because that
    // safety is an accident of call ordering: moving the header block above
    // the service call, or the service gaining a permissive default branch,
    // would silently make it exploitable. One function call removes the
    // dependency on ordering entirely.
    const filename = safeHeaderFilename(`${exportType}-export-${timestamp}.${format}`);

    switch (format.toLowerCase()) {
      case 'csv':
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        break;
      case 'json':
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        break;
      case 'xlsx':
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        break;
      case 'pdf':
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        break;
    }

    res.send(exportedData);

  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/v1/financial-data/templates/{importType}:
 *   get:
 *     tags: [Financial Data]
 *     summary: Get import template
 *     description: Download a template file for importing specific data types
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: importType
 *         required: true
 *         schema:
 *           type: string
 *           enum: [transactions, financial_reports, spv_data, chart_of_accounts]
 *         description: Type of import template
 *       - in: query
 *         name: format
 *         schema:
 *           type: string
 *           enum: [csv, json]
 *           default: csv
 *         description: Template format
 *     responses:
 *       200:
 *         description: Template file downloaded successfully
 *       400:
 *         description: Invalid import type
 */
router.get('/templates/:importType', async (req, res) => {
  try {
    const { importType } = req.params;
    const { format = 'csv' } = req.query;

    // Issue #1352: this site is NOT in that issue's list of five, and it is
    // reached through a different parameter than the uploader-filename vector
    // the issue describes. `format` is a raw query parameter that nothing
    // validated: the branch below is `if (format === 'csv') … else …`, so ANY
    // other value fell through to the else and was interpolated verbatim into
    // the Content-Disposition header — `?format=json"; filename="pwned.exe`
    // produced two filename directives. (`importType` is safe: the service
    // looks it up in a fixed map and throws on a miss.)
    //
    // Validated against the enum the swagger block above already documents,
    // rather than only sanitised, so the header value is server-chosen. The
    // sanitiser stays as defence in depth for the filename as a whole.
    if (format !== 'csv' && format !== 'json') {
      return res.status(400).json({
        error: `Unsupported format: expected 'csv' or 'json'`
      });
    }

    const template = await financialDataService.generateImportTemplate(importType, format);

    const filename = safeHeaderFilename(`${importType}-template.${format}`);

    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(template);
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.json(template);
    }

  } catch (error) {
    console.error('Template generation error:', error);
    res.status(400).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/v1/financial-data/import-status/{importId}:
 *   get:
 *     tags: [Financial Data]
 *     summary: Get import status
 *     description: Check the status of a long-running import operation
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: importId
 *         required: true
 *         schema:
 *           type: string
 *         description: Import operation ID
 *     responses:
 *       200:
 *         description: Import status retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 importId:
 *                   type: string
 *                 status:
 *                   type: string
 *                   enum: [pending, processing, completed, failed]
 *                 progress:
 *                   type: number
 *                   minimum: 0
 *                   maximum: 100
 *                 recordsProcessed:
 *                   type: integer
 *                 totalRecords:
 *                   type: integer
 *                 errors:
 *                   type: array
 *                   items:
 *                     type: string
 *       404:
 *         description: Import operation not found
 */
router.get('/import-status/:importId', async (req, res) => {
  try {
    const { importId } = req.params;

    // This would typically check a job queue or database for import status
    // For now, return a placeholder response
    res.json({
      importId,
      status: 'completed',
      progress: 100,
      recordsProcessed: 0,
      totalRecords: 0,
      errors: []
    });

  } catch (error) {
    console.error('Import status error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/v1/financial-data/validate:
 *   post:
 *     tags: [Financial Data]
 *     summary: Validate import data
 *     description: Validate import data without actually importing it
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *               importType:
 *                 type: string
 *                 enum: [transactions, financial_reports, spv_data, chart_of_accounts]
 *               format:
 *                 type: string
 *                 enum: [csv, json, xlsx]
 *     responses:
 *       200:
 *         description: Validation completed
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 valid:
 *                   type: boolean
 *                 totalRecords:
 *                   type: integer
 *                 validRecords:
 *                   type: integer
 *                 errors:
 *                   type: array
 *                   items:
 *                     type: string
 *       400:
 *         description: Validation failed
 */
router.post('/validate', upload.single('file'), async (req, res) => {
  let filePath = null;

  try {
    const { importType, format } = req.body;

    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    if (!importType) {
      return res.status(400).json({ error: 'Import type is required' });
    }

    filePath = req.file.path;
    const fileFormat = format || path.extname(req.file.originalname).slice(1);

    // Parse and validate data without importing
    let rawData;
    switch (fileFormat.toLowerCase()) {
      case 'csv':
        rawData = await financialDataService.parseCsvFile(filePath);
        break;
      case 'json':
        rawData = await financialDataService.parseJsonFile(filePath);
        break;
      default:
        throw new Error(`Unsupported format for validation: ${fileFormat}`);
    }

    const validation = await financialDataService.validateImportData(rawData, importType);

    // Clean up file
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    res.json({
      valid: validation.errors.length === 0,
      totalRecords: validation.totalRecords,
      validRecords: validation.validRecords,
      errors: validation.errors
    });

  } catch (error) {
    // Clean up file on error
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    console.error('Validation error:', error);
    res.status(400).json({ error: error.message });
  }
});

/**
 * Helper function to validate company access
 */
/**
 * Issue #1069: this function used to be
 *
 *     // This would implement proper authorization logic
 *     // For now, return true as placeholder
 *     return true;
 *
 * i.e. the import and export gates read as real authorization at both call
 * sites — `if (companyId && !await validateCompanyAccess(...)) return 403` —
 * while permitting everything. That is the #1002/#1099 shape: a control that
 * LOOKS enforced is worse than a missing one, because a reviewer grepping for
 * an ownership check finds it and moves on.
 *
 * Now a real comparison, taking `req.user` rather than a bare userId: the
 * original signature could not do its job at all, since a userId alone cannot
 * answer "is this the caller's company" without another lookup. Keeping that
 * signature would have meant adding a DB round-trip to re-derive what the JWT
 * already carries.
 *
 * Platform roles (super_admin only, post-#1007/#1008) may export across
 * companies, which is the legitimate operator use for a data-export endpoint.
 */
function validateCompanyAccess(user, companyId) {
  if (isPlatformRole(user?.role)) {
    return true;
  }
  if (!user?.companyId || !companyId) {
    return false;
  }
  return String(companyId) === String(user.companyId);
}

module.exports = router;