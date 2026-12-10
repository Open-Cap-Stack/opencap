'use strict';

/**
 * Stakeholder Import Job Service (Issue #2263)
 *
 * Runs a stakeholder bulk import AS AN ASYNCHRONOUS JOB so the HTTP request can
 * return immediately.
 *
 * WHY THIS EXISTS — #2257 added bounded-concurrency parallel writes, which cut a
 * 350-row import from "minutes, strictly serial" to "tens of batches". That was
 * necessary but NOT sufficient: verified live on prod after #2257 shipped, the
 * same 350-row CSV posted synchronously STILL ran past ~110s and returned no
 * result (gateway timeout). 350–500 ZeroDB round-trips simply exceed the HTTP /
 * gateway request budget no matter how they are parallelized. Gcore's real scale
 * (350 employees) must not block on one synchronous request. So the import is
 * detached from the request: POST returns 202 + { jobId } after cheap
 * validation, the rows are written in the background, and the client polls a
 * status endpoint for progress and the final { created, skipped, errors }.
 *
 * DESIGN — deliberately lightweight, following the proven in-memory pattern of
 * services/jobQueueService.js (a Map keyed by jobId, kicked off with
 * setImmediate so the HTTP handler is never blocked), but PURPOSE-BUILT and
 * COMPANY-SCOPED:
 *
 *   - A job record is a plain object in an in-process Map. No new infra.
 *   - COMPANY SCOPE IS A FIRST-CLASS FIELD. The companyId is captured from the
 *     auth context at createJob() time (never from a row — the #1145 pattern is
 *     already enforced inside importRows). getJob() returns a job ONLY when the
 *     caller's companyId matches the job's; a different tenant gets null, so one
 *     company can never read another company's import progress or results.
 *   - ALL the import semantics stay in stakeholderImportService.importRows:
 *     idempotent-by-email within company, server-side companyId, StakeholderCreated
 *     audit via onCreated, per-row error reporting, in-file email dedup. This
 *     service only orchestrates the background run and tracks progress/results.
 *
 * NOT persisted across restarts — same trade-off jobQueueService already makes
 * for this product. A restart mid-import loses the job record; the client simply
 * re-imports (which is idempotent by email, so no duplicates). If a future issue
 * needs durability, swap the Map for a company-scoped ZeroDB job row; the public
 * surface (createJob / getJob) is shaped so that swap is local to this file.
 */

const { v4: uuidv4 } = require('uuid');
const importService = require('./stakeholderImportService');
const logger = require('../utils/logger');

// In-process job store. Key: jobId, Value: job record. See module doc for the
// restart trade-off.
const jobs = new Map();

// Terminal jobs are swept after this long so a long-lived process does not grow
// the Map without bound. An hour is generous — a client polls for seconds.
const JOB_TTL_MS = 60 * 60 * 1000;

const STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
});

/**
 * Create and start an async import job.
 *
 * The caller (the thin controller) has already: resolved companyId from the auth
 * context, parsed the upload into rows, and run parseRows() to split valid rows
 * from validation errors. Those validation errors are seeded into the job up
 * front so the final error list is the FULL set (bad rows + per-row write
 * failures), exactly as the synchronous #2254 path returned.
 *
 * Returns synchronously with { jobId, status } — the row writes happen later, on
 * the next tick, via setImmediate — so the HTTP handler can respond 202 at once.
 *
 * @param {Object} params
 * @param {string} params.companyId - resolved server-side; scopes the job
 * @param {Array<{rowNumber,data}>} params.valid - from parseRows().valid
 * @param {Array<{row,field,message}>} [params.parseErrors] - from parseRows().errors
 * @param {number} params.total - parseRows().total (all rows, valid + invalid)
 * @param {Object} params.model - the Stakeholder model (injectable for tests)
 * @param {Function} [params.onCreated] - async audit hook, passed to importRows
 * @param {number} [params.concurrency] - passed to importRows
 * @returns {{ jobId: string, status: string }}
 */
function createJob({
  companyId,
  valid = [],
  parseErrors = [],
  total = 0,
  model,
  onCreated,
  concurrency,
} = {}) {
  if (!companyId) {
    // Defense in depth: the controller already guarantees this, but a job with
    // no tenant could be read by anyone, so refuse to create one.
    throw new Error('companyId is required to create an import job');
  }

  const jobId = uuidv4();
  const now = new Date();
  const job = {
    jobId,
    companyId,
    status: STATUS.QUEUED,
    total,
    processed: 0,
    created: 0,
    updated: 0,
    skipped: 0,
    // Seed with validation errors so progress reflects the full picture and the
    // final errors array needs no second merge by the reader.
    errors: parseErrors.slice(),
    // Rows that ALREADY failed validation (they never reach importRows). Counted
    // as distinct row numbers up front — parseRows emits one error per failing
    // field, so a row with two bad fields is two error entries but ONE processed
    // row. Folded into `processed` so the client sees a count advancing toward
    // `total`, not one that stalls at the valid-row count.
    invalidRowCount: countDistinctRows(parseErrors),
    createdAt: now,
    startedAt: null,
    completedAt: null,
  };
  jobs.set(jobId, job);

  // Detach the actual work from the request. setImmediate (not await) is what
  // lets the controller return 202 before a single row is written.
  setImmediate(() => {
    runJob(job, { valid, model, onCreated, concurrency }).catch((err) => {
      // runJob already captures its own failure into the job record; this catch
      // is only a last-resort guard so an unexpected throw cannot become an
      // unhandled rejection that crashes the process.
      logger.error('Stakeholder import job crashed', { jobId, error: err && err.message });
      job.status = STATUS.FAILED;
      job.error = err && err.message ? err.message : 'Import job crashed';
      job.completedAt = new Date();
      scheduleCleanup(jobId);
    });
  });

  return { jobId, status: job.status };
}

/**
 * Execute the import for one job, updating its record as it goes. Never throws
 * for an expected failure — importRows captures per-row errors itself; a thrown
 * error here is an UNEXPECTED fatal (e.g. a bad model) and marks the job failed.
 * @private
 */
async function runJob(job, { valid, model, onCreated, concurrency }) {
  job.status = STATUS.RUNNING;
  job.startedAt = new Date();

  try {
    const result = await importService.importRows({
      valid,
      companyId: job.companyId,
      model,
      onCreated,
      concurrency,
      // Live progress: importRows ticks this once per resolved VALID row. Add
      // the up-front invalid-row count so the client sees progress advance
      // toward `total` rather than stalling at the valid-row count.
      onProgress: (processedValidRows) => {
        const next = processedValidRows + job.invalidRowCount;
        // Guard: never report more processed than total.
        job.processed = next > job.total ? job.total : next;
      },
    });

    job.created = result.created;
    job.updated = result.updated;
    job.skipped = result.skipped;
    // Merge the seeded validation errors with the per-row write errors, in file
    // order — the same contract the synchronous #2254/#2257 response had.
    job.errors = [...job.errors, ...result.errors].sort((a, b) => (a.row || 0) - (b.row || 0));
    job.processed = job.total;
    job.status = STATUS.COMPLETED;
    job.completedAt = new Date();
  } catch (err) {
    // Unexpected fatal (not a per-row error). The job fails; the partial counts
    // captured so far remain readable.
    logger.error('Stakeholder import job failed', { jobId: job.jobId, error: err && err.message });
    job.status = STATUS.FAILED;
    job.error = err && err.message ? err.message : 'Import failed';
    job.completedAt = new Date();
  } finally {
    scheduleCleanup(job.jobId);
  }
}

/**
 * Count DISTINCT data-row numbers in an error list. parseRows emits one error
 * per failing field, so a row with two bad fields yields two entries but is ONE
 * row — de-dupe by row number so a progress count built on this can never
 * overshoot the row total.
 * @private
 */
function countDistinctRows(errors) {
  const distinct = new Set();
  for (const e of errors || []) {
    if (e && typeof e.row === 'number') distinct.add(e.row);
  }
  return distinct.size;
}

/**
 * Read a job by id, SCOPED TO A COMPANY. Returns the job's public view only when
 * the requesting company owns it; otherwise null (both "not found" and
 * "belongs to another tenant" collapse to null so status cannot be used to probe
 * whether another company's job id exists).
 *
 * @param {string} jobId
 * @param {string} companyId - the requesting company, from the auth context
 * @returns {Object|null} public job view, or null
 */
function getJob(jobId, companyId) {
  if (!jobId || !companyId) return null;
  const job = jobs.get(jobId);
  if (!job) return null;
  if (job.companyId !== companyId) return null; // cross-tenant denial
  return toPublic(job);
}

/**
 * Shape a job record into the response the status endpoint returns. The internal
 * companyId and bookkeeping fields are NOT exposed.
 * @private
 */
function toPublic(job) {
  const view = {
    jobId: job.jobId,
    status: job.status,
    total: job.total,
    processed: job.processed,
    created: job.created,
    updated: job.updated,
    skipped: job.skipped,
    errors: job.errors,
  };
  if (job.status === STATUS.FAILED && job.error) view.error = job.error;
  return view;
}

/**
 * Schedule a terminal job for removal after JOB_TTL_MS. Only terminal jobs are
 * swept; a still-running job is left alone.
 * @private
 */
function scheduleCleanup(jobId) {
  const timer = setTimeout(() => sweepIfTerminal(jobId), JOB_TTL_MS);
  // Do not keep the event loop alive just to sweep a job (matters for tests and
  // graceful shutdown).
  if (typeof timer.unref === 'function') timer.unref();
}

/**
 * Remove a job from the store IFF it is in a terminal state. A still-running job
 * is left alone (its own scheduleCleanup fires when it finishes). Extracted from
 * the timer callback so the sweep decision is unit-testable without waiting the
 * full TTL.
 * @private
 */
function sweepIfTerminal(jobId) {
  const job = jobs.get(jobId);
  if (job && (job.status === STATUS.COMPLETED || job.status === STATUS.FAILED)) {
    jobs.delete(jobId);
    return true;
  }
  return false;
}

/**
 * Clear all jobs. FOR TESTS ONLY — lets a suite start from an empty store.
 * @private
 */
function _reset() {
  jobs.clear();
}

module.exports = {
  STATUS,
  createJob,
  getJob,
  _reset,
  // Exposed for tests: the sweep decision run by the TTL timer.
  _sweepIfTerminal: sweepIfTerminal,
};
