'use strict';

/**
 * Stakeholder Import Controller (Issues #2254, #2257, #2263)
 *
 * THIN by design — every parsing / validation / persistence decision lives in
 * services/stakeholderImportService.js, and the background-job orchestration in
 * services/stakeholderImportJobService.js. This file only:
 *   - resolves the company scope from the AUTH context (never the body),
 *   - gets the rows (multipart file buffer OR a JSON `rows` array),
 *   - validates them cheaply (parse only — no writes),
 *   - starts an ASYNC import job and returns 202 + { jobId } immediately, and
 *   - exposes the job's progress/result on a company-scoped status endpoint.
 *
 * The audit-log hook (one StakeholderCreated activity per created row, the same
 * contract the single-create path uses — #2229) is handed to the job so the
 * change history still reflects a bulk import. It is captured at request time so
 * logActivityFromReq keeps the user/company context even though the writes run
 * in the background.
 *
 * WHY ASYNC (#2263): #2257's bounded-concurrency writes were not enough — a
 * 350-row synchronous import still ran past the ~110s gateway budget and
 * returned no result. Detaching the writes from the request (202 now, poll for
 * the result) is the only way Gcore's 350-employee onboarding completes
 * reliably. See stakeholderImportJobService for the full rationale.
 */

const Stakeholder = require('../models/Stakeholder');
const importService = require('../services/stakeholderImportService');
const importJobService = require('../services/stakeholderImportJobService');
const { resolveTargetCompanyId } = require('../middleware/companyScope');
const { logActivityFromReq } = require('../services/activityLogService');
const logger = require('../utils/logger');

/**
 * POST /api/v1/stakeholders/import
 * Accepts either:
 *   - multipart/form-data with a `file` field (CSV or XLSX), or
 *   - application/json with a `rows` array of row objects.
 *
 * Validates the file/rows cheaply, starts a background import job, and responds
 * 202 Accepted with { jobId, status, total } immediately — well inside the
 * gateway timeout even for a 350–500 row file. The client polls
 * GET /stakeholders/import/status/:jobId for progress and the final result.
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

    // Cheap, synchronous validation (no writes) — this is what makes the 202
    // safe to return before any ZeroDB round-trip. parseRows throws only on a
    // structurally bad input (not an array, over the row cap), which is a 400.
    let parsed;
    try {
      parsed = importService.parseRows(rows);
    } catch (validationErr) {
      return res.status(400).json({ error: validationErr.message });
    }

    // Start the background job. The row writes happen on a later tick; this
    // returns a jobId at once. The audit hook is captured here so it keeps the
    // request's user/company context when it runs in the background.
    const { jobId, status } = importJobService.createJob({
      companyId,
      valid: parsed.valid,
      parseErrors: parsed.errors,
      total: parsed.total,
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

    return res.status(202).json({
      jobId,
      status,
      total: parsed.total,
      statusUrl: `/api/v1/stakeholders/import/status/${jobId}`,
    });
  } catch (error) {
    logger.error('Stakeholder import failed', { error: error.message });
    return res.status(500).json({ error: 'Error importing stakeholders' });
  }
};

/**
 * GET /api/v1/stakeholders/import/status/:jobId
 *
 * Returns the progress and (on completion) the final result of an import job
 * started by POST /stakeholders/import. COMPANY-SCOPED: a job is only readable by
 * the company that created it — a job id belonging to another tenant returns 404
 * (same as an unknown id, so status cannot probe another company's job ids).
 *
 * Responds 200 with
 *   { jobId, status: queued|running|completed|failed, processed, total,
 *     created, updated, skipped, errors: [{row, field, message}] }.
 */
exports.getImportStatus = async (req, res) => {
  try {
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(400).json({ error: 'companyId could not be resolved from the authenticated context' });
    }

    const { jobId } = req.params;
    const job = importJobService.getJob(jobId, companyId);
    if (!job) {
      // Unknown id OR another company's job — collapsed to 404 so a caller
      // cannot distinguish the two and probe for another tenant's job ids.
      return res.status(404).json({ error: 'Import job not found' });
    }

    return res.status(200).json(job);
  } catch (error) {
    logger.error('Stakeholder import status failed', { error: error.message });
    return res.status(500).json({ error: 'Error reading import job status' });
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
