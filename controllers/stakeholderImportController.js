'use strict';

/**
 * Stakeholder Import Controller (Issue #2254)
 *
 * THIN by design — every parsing / validation / persistence decision lives in
 * services/stakeholderImportService.js. This file only:
 *   - resolves the company scope from the AUTH context (never the body),
 *   - gets the rows (multipart file buffer OR a JSON `rows` array),
 *   - hands them to the service, and
 *   - writes one audit-log activity (StakeholderCreated) per created row, the
 *     same contract the single-create path uses (#2229), so the change history
 *     reflects a bulk import.
 */

const Stakeholder = require('../models/Stakeholder');
const importService = require('../services/stakeholderImportService');
const { resolveTargetCompanyId } = require('../middleware/companyScope');
const { logActivityFromReq } = require('../services/activityLogService');
const logger = require('../utils/logger');

/**
 * POST /api/v1/stakeholders/import
 * Accepts either:
 *   - multipart/form-data with a `file` field (CSV or XLSX), or
 *   - application/json with a `rows` array of row objects.
 *
 * Responds 200 with { created, updated, skipped, errors, total }.
 */
exports.importStakeholders = async (req, res) => {
  try {
    // #1145: company scope comes from the auth context only. A `companyId` in
    // the body or a row is never trusted — cross-tenant import is impossible.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(400).json({ error: 'companyId could not be resolved from the authenticated context' });
    }

    // Source the rows: an uploaded file takes precedence over a JSON body.
    let rows;
    if (req.file && req.file.buffer) {
      try {
        rows = await importService.parseBuffer(req.file.buffer, {
          mimetype: req.file.mimetype,
          filename: req.file.originalname,
        });
      } catch (parseErr) {
        return res.status(400).json({ error: parseErr.message });
      }
    } else if (Array.isArray(req.body?.rows)) {
      rows = req.body.rows;
    } else if (Array.isArray(req.body)) {
      // Allow a bare JSON array body too.
      rows = req.body;
    } else {
      return res.status(400).json({
        error: 'No import data: provide a CSV/XLSX file in the "file" field or a JSON "rows" array',
      });
    }

    let parsed;
    try {
      parsed = importService.parseRows(rows);
    } catch (validationErr) {
      return res.status(400).json({ error: validationErr.message });
    }

    const importResult = await importService.importRows({
      valid: parsed.valid,
      companyId,
      model: Stakeholder,
      onCreated: async (stakeholder) => {
        const name = stakeholder?.name;
        const id = stakeholder?.stakeholderId || stakeholder?.row_id || stakeholder?._id;
        await logActivityFromReq(req, {
          activityType: 'StakeholderCreated',
          changesMade: `Imported stakeholder ${name || id || ''}`.trim(),
          relatedObjects: id ? [id] : [],
        });
      },
    });

    // Merge validation errors (bad rows) with per-row persistence errors.
    const errors = [...parsed.errors, ...importResult.errors]
      .sort((a, b) => (a.row || 0) - (b.row || 0));

    return res.status(200).json({
      total: parsed.total,
      created: importResult.created,
      updated: importResult.updated,
      skipped: importResult.skipped,
      errors,
    });
  } catch (error) {
    logger.error('Stakeholder import failed', { error: error.message });
    return res.status(500).json({ error: 'Error importing stakeholders' });
  }
};

/**
 * GET /api/v1/stakeholders/import/template
 * Returns a CSV (default) or XLSX template with the correct headers. The headers
 * round-trip back through POST /stakeholders/import.
 * Query: ?format=xlsx for the Excel template.
 */
exports.getImportTemplate = async (req, res) => {
  try {
    const format = (req.query.format || 'csv').toLowerCase();

    if (format === 'xlsx' || format === 'xls') {
      const buffer = await importService.buildTemplateXlsx();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="stakeholder-import-template.xlsx"');
      return res.status(200).send(Buffer.from(buffer));
    }

    const csv = importService.buildTemplateCsv();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="stakeholder-import-template.csv"');
    return res.status(200).send(csv);
  } catch (error) {
    logger.error('Stakeholder import template failed', { error: error.message });
    return res.status(500).json({ error: 'Error generating import template' });
  }
};
