/**
 * Data Room Reconstruct Controller
 * Issue #631: AI Data Room Reconstruction — REST API controller
 *
 * Manages reconstruction job lifecycle:
 *   POST   /start          — create job
 *   POST   /:jobId/upload  — attach files before pipeline starts
 *   GET    /status/:jobId  — poll job status
 *   POST   /:jobId/run     — kick off pipeline (async, non-blocking)
 *   POST   /:jobId/finalize — push result into DataRoom / Stakeholders / etc.
 *   GET    /jobs           — list all jobs for company
 *   DELETE /:jobId         — cancel/delete job
 */

const { v4: uuidv4 } = require('uuid');
const ReconstructionJob = require('../models/ReconstructionJob');
const zipExtractionService = require('../services/zipExtractionService');
const fileStorageService = require('../services/fileStorageService');


// Issue #988: both handlers below resolved the company as
// `req.user?.companyId || req.<query|body>.companyId || 'default'`. That is
// worse than a plain override: an unscoped caller was silently pooled into a
// SHARED 'default' tenant, so unrelated companies' reconstruction jobs landed
// in one bucket and listJobs returned all of them to anyone unscoped.
const { resolveTargetCompanyId, isPlatformRole } = require('../middleware/companyScope');

// Issue #1148 (follow-up to #1519): this file used to carry its own
// `const PLATFORM_ROLES = new Set(['superadmin', 'super_admin'])` here, read
// via a bare `.has()` on a hand-lowercased role.
//
// #1007/#1008 spent PR #1076 eliminating local copies of the tenancy role set,
// and tests/security/platformRoleBoundary.test.js guards against them — but
// that guard greps for the THREE-element PRE-#1007 spelling
// (`['admin','superadmin','super_admin']`). #1007's whole purpose was to drop
// 'admin', so a copy written afterwards has two elements and is invisible to
// it. Six controllers had escaped that way; the new semantic ratchet in
// tests/security/platformRoleSetSemanticRatchet.test.js matches the set's
// MEMBERS rather than one source form, so no third spelling can hide.
//
// Worth getting right HERE in particular: resolveOwnedJob below is the only
// access gate on these handlers. `/reconstruct` is on app.js's skip-list for
// both the global authenticateToken and verifyCompanyAccess gates, so there is
// no middleware safety net underneath this check (#1045).
const isPlatformCaller = (req) => isPlatformRole(req.user?.role);

/**
 * Confirm the reconstruction job named by :jobId belongs to the caller's
 * company, before any read or mutation (issue #1045).
 *
 * There is NO middleware safety net here, unlike most of this codebase:
 * `/reconstruct` is on app.js's skip-list for both the global
 * authenticateToken and verifyCompanyAccess gates (app.js:711, :720), so the
 * router's own `router.use(authenticate)` is the only thing in front of these
 * handlers and nothing anywhere compared the job's company to the caller's.
 * That makes this a genuine cross-tenant hole rather than the
 * already-mitigated shape — and it would have been invisible to anyone
 * reasoning from "everything under /api/v1 is gated", which is the mistake
 * documented in #1050.
 *
 * A reconstruction job ingests documents and finalises into real cap-table
 * data, so cross-tenant access here is both a confidentiality and an
 * integrity problem.
 *
 * Returns the job when access is allowed, or null once a 404/403 has been
 * sent — callers must bail out immediately on null. Answers 404 rather than
 * 403 for a foreign job so job ids cannot be enumerated across tenants.
 *
 * @param {Object} req - Express request (reads req.params.jobId)
 * @param {Object} res - Express response
 * @returns {Promise<Object|null>} The authorized job, or null if refused
 */
const resolveOwnedJob = async (req, res) => {
  const { jobId } = req.params;
  const job = await ReconstructionJob.findByJobId(jobId);

  if (!job) {
    res.status(404).json({ success: false, error: `Job ${jobId} not found` });
    return null;
  }

  if (isPlatformCaller(req)) return job;

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    return null;
  }
  if (job.companyId !== callerCompanyId) {
    res.status(404).json({ success: false, error: `Job ${jobId} not found` });
    return null;
  }

  return job;
};

// Lazy-loaded OCF export service
let _ocfExportService;
function getOCFExportService() {
  if (!_ocfExportService) {
    _ocfExportService = require('../services/ocfExportService');
  }
  return _ocfExportService;
}

// Lazy-loaded so the module can be required before it is written
let _reconstructorService;
function getReconstructorService() {
  if (!_reconstructorService) {
    _reconstructorService = require('../services/dataRoomReconstructorService');
  }
  return _reconstructorService;
}

// ---------------------------------------------------------------------------
// POST /api/v1/reconstruct/start
// Body: { companyName, founderEmail, targetDataRoomId?, sources? }
// ---------------------------------------------------------------------------
exports.startJob = async (req, res) => {
  try {
    const userId    = req.user?.userId || req.user?.id || 'anonymous';
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    const { companyName, founderEmail, targetDataRoomId, sources } = req.body;

    if (!companyName || !founderEmail) {
      return res.status(400).json({
        success: false,
        error: 'companyName and founderEmail are required',
      });
    }

    // Pre-generate jobId so it can be passed to credentialVault before DB write
    const jobId = `rj_${uuidv4()}`;

    // Detect and vault Carta credentials ephemerally — NEVER persisted to ZeroDB
    // Security: Morgan logs only method/URL/status/response-time — NOT request bodies,
    // so credentials in req.body are not exposed via the logging middleware.
    // Lazy-load vault to avoid circular deps
    const credentialVault = require('../services/credentialVault');

    const cartaSource = (sources && sources.carta) ? { ...sources.carta } : {};
    if (cartaSource.credentials) {
      // Store credentials ephemerally — NEVER persisted to ZeroDB
      credentialVault.store(jobId, cartaSource.credentials);
      delete cartaSource.credentials; // strip before DB write
      cartaSource.automationMode = 'browser';
      if (sources) sources.carta = cartaSource;
    }

    const job = await ReconstructionJob.createJob({
      jobId, // pre-generated
      companyId,
      userId,
      intakeConfig: {
        jobId,  // pipeline reads this to pass to connectors
        userId, // the real Drive/Gmail connectors need this to look up the user's stored Google token
        companyName,
        founderEmail,
        targetDataRoomId: targetDataRoomId || null,
        sources: sources || {
          gmail:  { enabled: false, oauthCode: null },
          drive:  { enabled: false, oauthCode: null },
          carta:  { enabled: false, oauthCode: null },
          stripe: { enabled: false, oauthCode: null },
        },
      },
    });

    return res.status(201).json({ success: true, jobId: job.jobId, job });
  } catch (err) {
    console.error('[reconstruct] startJob error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ---------------------------------------------------------------------------
// POST /api/v1/reconstruct/:jobId/upload
// Multipart: field "files" — processed by dataRoomUpload middleware upstream
// ---------------------------------------------------------------------------
exports.uploadFiles = async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await resolveOwnedJob(req, res);
    if (!job) return;
    if (!['queued', 'intake'].includes(job.status)) {
      return res.status(409).json({
        success: false,
        error: `Cannot upload files to a job with status "${job.status}"`,
      });
    }

    const files = req.files || [];
    if (files.length === 0) {
      return res.status(400).json({ success: false, error: 'No files received' });
    }

    // Expand ZIPs into individual entries, keep others as-is
    const expanded = [];
    for (const f of files) {
      if (f.mimetype === 'application/zip' || f.originalname.toLowerCase().endsWith('.zip')) {
        try {
          const entries = await zipExtractionService.extractZip(f.buffer, f.originalname);
          for (const e of entries) {
            expanded.push({
              originalName:  e.filename,
              mimeType:      e.mimeType,
              sizeBytes:     e.sizeBytes,
              extractedFrom: e.extractedFrom,
              buffer:        e.buffer, // kept in memory, not persisted to DB
            });
          }
        } catch (zipErr) {
          // Log but don't fail — attach the raw zip instead
          console.warn(`[reconstruct] ZIP extraction failed for ${f.originalname}: ${zipErr.message}`);
          expanded.push({
            originalName: f.originalname,
            mimeType:     f.mimetype,
            sizeBytes:    f.size,
            extractedFrom: null,
            buffer:       f.buffer,
          });
        }
      } else {
        expanded.push({
          originalName:  f.originalname,
          mimeType:      f.mimetype,
          sizeBytes:     f.size,
          extractedFrom: null,
          buffer:        f.buffer,
        });
      }
    }

    // Issue #2357: buffers used to be stashed on `req` "so /run can use them
    // in-process" -- but the frontend calls /upload and /run as two SEPARATE
    // HTTP requests, so /run's own req object never had them; every file a
    // user has ever uploaded through this wizard (including a real Stripe
    // Atlas ZIP) was silently discarded before the pipeline ever saw it.
    // Persisted for real now, through the same fileStorageService every
    // other durable upload in this codebase uses (e.g. company logos), so a
    // later request (/run, or a retry) can fetch the actual bytes back by id
    // instead of relying on in-process request state that does not survive.
    const companyId = job.companyId || req.user?.companyId;
    const uploadedBy = req.user?.userId || req.user?.id || 'anonymous';
    const fileMeta = [];
    for (const entry of expanded) {
      const { buffer, ...meta } = entry;
      try {
        const stored = await fileStorageService.uploadFile(buffer, meta.originalName, {
          companyId,
          uploadedBy,
          category: 'reconstruction_upload',
          metadata: { jobId, extractedFrom: meta.extractedFrom },
        });
        fileMeta.push({ ...meta, fileId: stored.id });
      } catch (storeErr) {
        // Keep the metadata even if storage failed, but mark it so /run can
        // tell "no content available" apart from "content present but
        // unfetched" -- surfaced to the pipeline rather than silently
        // treated as a successful, empty upload.
        console.error(`[reconstruct] Failed to persist uploaded file "${meta.originalName}": ${storeErr.message}`);
        fileMeta.push({ ...meta, fileId: null, storageError: storeErr.message });
      }
    }

    const existing = job.uploadedFiles || [];

    await ReconstructionJob.updateOne(
      { jobId },
      {
        $set: {
          uploadedFiles: [...existing, ...fileMeta],
          status: 'intake',
          updatedAt: new Date().toISOString(),
        },
      }
    );

    return res.status(200).json({
      success: true,
      jobId,
      filesReceived: files.length,
      filesExpanded: expanded.length,
      files: fileMeta,
    });
  } catch (err) {
    console.error('[reconstruct] uploadFiles error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ---------------------------------------------------------------------------
// POST /api/v1/reconstruct/:jobId/run
// Kicks off the async pipeline — returns immediately with 202 Accepted.
// ---------------------------------------------------------------------------
exports.runJob = async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await resolveOwnedJob(req, res);
    if (!job) return;
    if (job.status === 'running') {
      return res.status(409).json({ success: false, error: 'Pipeline already running' });
    }
    if (job.status === 'complete') {
      return res.status(409).json({ success: false, error: 'Job already complete. Check /status.' });
    }

    // Update status to running immediately
    await ReconstructionJob.updateStatus(jobId, 'running', 0, job.progress);

    // Issue #2357: uploaded buffers used to be read from req._uploadedBuffers,
    // which is scoped to the /upload request and was ALWAYS undefined here --
    // /run is a separate HTTP request from a separate frontend call. The real
    // file content now lives in file storage (persisted by /upload, see
    // uploadFiles above); fetch it back by the fileId recorded on the job.
    const uploadedMeta = job.uploadedFiles || [];
    const uploadedFiles = [];
    for (const meta of uploadedMeta) {
      if (!meta.fileId) continue; // storage failed for this one at upload time
      try {
        const stored = await fileStorageService.downloadFile(meta.fileId);
        uploadedFiles.push({
          originalname: meta.originalName,
          mimetype: meta.mimeType,
          buffer: Buffer.isBuffer(stored.data) ? stored.data : Buffer.from(stored.data),
          size: meta.sizeBytes,
        });
      } catch (fetchErr) {
        console.error(`[reconstruct] Failed to fetch uploaded file "${meta.originalName}" (${meta.fileId}) for job ${jobId}: ${fetchErr.message}`);
      }
    }

    // Fire-and-forget pipeline
    setImmediate(async () => {
      try {
        const { reconstructDataRoom } = getReconstructorService();
        // normalizeUploadedFiles converts multer-shaped {originalname, mimetype,
        // buffer, size} entries → AgentInputDocument[]. uploadedFiles above is
        // built in exactly that shape (see #2357 -- the old expanded-ZIP shape
        // used originalName/mimeType, which this function never read).
        const { normalizeUploadedFiles } = require('../services/intakeNormalizerService');
        const gatheredDocuments = await normalizeUploadedFiles(uploadedFiles);
        const result = await reconstructDataRoom(job.intakeConfig, gatheredDocuments);
        await ReconstructionJob.setResult(jobId, result);
      } catch (pipelineErr) {
        console.error(`[reconstruct] Pipeline failed for ${jobId}:`, pipelineErr);
        await ReconstructionJob.setError(jobId, pipelineErr.message).catch(() => {});
      }
    });

    return res.status(202).json({
      success: true,
      jobId,
      status: 'running',
      message: 'Pipeline started. Poll GET /status/:jobId every 3s.',
    });
  } catch (err) {
    console.error('[reconstruct] runJob error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ---------------------------------------------------------------------------
// GET /api/v1/reconstruct/status/:jobId
// ---------------------------------------------------------------------------
exports.getStatus = async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await resolveOwnedJob(req, res);
    if (!job) return;
    return res.status(200).json({ success: true, job });
  } catch (err) {
    console.error('[reconstruct] getStatus error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ---------------------------------------------------------------------------
// POST /api/v1/reconstruct/:jobId/finalize
// Pushes reconstruction result into OpenCap models (DataRoom, Stakeholders, etc.)
// ---------------------------------------------------------------------------
exports.finalizeJob = async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await resolveOwnedJob(req, res);
    if (!job) return;
    if (job.status !== 'complete') {
      return res.status(409).json({
        success: false,
        error: `Job must be "complete" to finalize. Current status: "${job.status}"`,
      });
    }
    if (!job.result) {
      return res.status(409).json({ success: false, error: 'Job has no result to finalize' });
    }

    const { finalizeReconstructionResult } = getReconstructorService();
    const finalizeResult = await finalizeReconstructionResult(job, job.result);

    await ReconstructionJob.updateOne(
      { jobId },
      { $set: { 'progress.finalizeComplete': true, updatedAt: new Date().toISOString() } }
    );

    // Optional OCF export when format=ocf is requested
    const exportFormat = req.query.format || req.body.exportFormat;
    if (exportFormat === 'ocf') {
      const companyId = job.companyId || req.user?.companyId;
      if (companyId) {
        const { exportToOCF } = getOCFExportService();
        const ocfResult = await exportToOCF(companyId);
        return res.status(200).json({ success: true, jobId, ...finalizeResult, ocf: ocfResult });
      }
    }

    return res.status(200).json({ success: true, jobId, ...finalizeResult });
  } catch (err) {
    console.error('[reconstruct] finalizeJob error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ---------------------------------------------------------------------------
// GET /api/v1/reconstruct/jobs
// ---------------------------------------------------------------------------
exports.listJobs = async (req, res) => {
  try {
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(200).json({ success: true, jobs: [], total: 0 });
    }
    const limit  = parseInt(req.query.limit, 10)  || 20;
    const offset = parseInt(req.query.offset, 10) || 0;

    const jobs = await ReconstructionJob.findByCompany(companyId, { limit, skip: offset });
    return res.status(200).json({ success: true, jobs, total: jobs.length });
  } catch (err) {
    console.error('[reconstruct] listJobs error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ---------------------------------------------------------------------------
// GET /api/v1/reconstruct/:jobId/export/ocf
// Streams the full OCF JSON package for a completed reconstruction job.
// ---------------------------------------------------------------------------
exports.exportOCF = async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await resolveOwnedJob(req, res);
    if (!job) return;
    if (job.status !== 'complete') {
      return res.status(409).json({
        success: false,
        error: `Job must be "complete" to export. Current status: "${job.status}"`,
      });
    }

    const companyId = job.companyId || req.user?.companyId;
    if (!companyId) {
      return res.status(400).json({ success: false, error: 'Cannot determine companyId for export' });
    }

    const { exportToOCF } = getOCFExportService();
    const { ocfPackage, stats } = await exportToOCF(companyId);

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="ocf-export-${companyId}.json"`);

    return res.status(200).json({ success: true, jobId, ocfPackage, stats });
  } catch (err) {
    console.error('[reconstruct] exportOCF error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ---------------------------------------------------------------------------
// DELETE /api/v1/reconstruct/:jobId
// ---------------------------------------------------------------------------
exports.deleteJob = async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await resolveOwnedJob(req, res);
    if (!job) return;

    // Mark as cancelled (soft delete) rather than hard-deleting to preserve audit trail
    await ReconstructionJob.updateOne(
      { jobId },
      { $set: { status: 'cancelled', updatedAt: new Date().toISOString() } }
    );

    return res.status(200).json({ success: true, jobId, message: 'Job cancelled' });
  } catch (err) {
    console.error('[reconstruct] deleteJob error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};
