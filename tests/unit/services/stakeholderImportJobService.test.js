'use strict';

/**
 * Unit tests for the stakeholder async import JOB service (Issue #2263).
 *
 * Covers: createJob returns a jobId synchronously; the job progresses
 * queued/running -> completed in the background; the final result aggregates
 * created/updated/skipped/errors over ALL rows (including 350 and 500 row runs);
 * idempotent re-import does not duplicate; validation errors are seeded and
 * reported; and getJob is COMPANY-SCOPED so one tenant cannot read another's
 * job. The write layer is a MOCK model — no real ZeroDB writes, no network.
 */

const svc = require('../../../services/stakeholderImportService');
const jobSvc = require('../../../services/stakeholderImportJobService');

// ---------------------------------------------------------------------------
// In-memory Stakeholder model double. Same two-method surface importRows uses:
// findOne({companyId,email}), create(), findOneAndUpdate(). No network.
// ---------------------------------------------------------------------------
function makeModel(seed = []) {
  const rows = seed.map((r, i) => ({ row_id: `row_${i}`, stakeholderId: `sh_${i}`, ...r }));
  let counter = rows.length;
  return {
    rows,
    create: jest.fn(async (data) => {
      const row = { row_id: `row_${counter}`, stakeholderId: `sh_${counter}`, ...data };
      counter += 1;
      rows.push(row);
      return row;
    }),
    findOne: jest.fn(async (query) => rows.find(
      (r) => r.companyId === query.companyId && r.email === query.email
    ) || null),
    findOneAndUpdate: jest.fn(async (key, update) => {
      const data = update.$set || update;
      const row = rows.find((r) => (key.row_id && r.row_id === key.row_id)
        || (key.stakeholderId && r.stakeholderId === key.stakeholderId)
        || (key._id && r._id === key._id));
      if (!row) return null;
      Object.assign(row, data);
      return row;
    }),
  };
}

/**
 * Drive a job to a terminal state. The job runs via setImmediate + awaited model
 * calls (all resolved, no real I/O), so a short poll loop reaches completion
 * deterministically without a real timer. Fails loudly rather than hanging.
 */
async function waitForTerminal(jobId, companyId, { tries = 2000 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    const job = jobSvc.getJob(jobId, companyId);
    if (job && (job.status === jobSvc.STATUS.COMPLETED || job.status === jobSvc.STATUS.FAILED)) {
      return job;
    }
    // Yield to the event loop so setImmediate/microtasks can advance.
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Job ${jobId} did not reach a terminal state`);
}

function startJob({ rows, companyId = 'company_1', model, onCreated } = {}) {
  const parsed = svc.parseRows(rows);
  return jobSvc.createJob({
    companyId,
    valid: parsed.valid,
    parseErrors: parsed.errors,
    total: parsed.total,
    model,
    onCreated,
  });
}

beforeEach(() => {
  jobSvc._reset();
});

describe('stakeholderImportJobService — createJob returns immediately', () => {
  it('returns a jobId and a queued status synchronously (no await of writes)', () => {
    const model = makeModel();
    const { jobId, status } = startJob({
      rows: [{ name: 'A', email: 'a@example.com', role: 'employee' }],
      model,
    });
    expect(typeof jobId).toBe('string');
    expect(jobId.length).toBeGreaterThan(0);
    expect(status).toBe(jobSvc.STATUS.QUEUED);
    // Writes have NOT happened yet — createJob did not block on them.
    expect(model.create).not.toHaveBeenCalled();
  });

  it('refuses to create a job without a companyId (never an unscoped job)', () => {
    const model = makeModel();
    const parsed = svc.parseRows([{ name: 'A', email: 'a@example.com', role: 'employee' }]);
    expect(() => jobSvc.createJob({
      companyId: '', valid: parsed.valid, total: parsed.total, model,
    })).toThrow(/companyId is required/i);
  });
});

describe('stakeholderImportJobService — job completes in the background', () => {
  it('progresses to completed and reports created/total for all rows', async () => {
    const model = makeModel();
    const { jobId } = startJob({
      rows: [
        { name: 'A', email: 'a@example.com', role: 'employee' },
        { name: 'B', email: 'b@example.com', role: 'founder' },
      ],
      model,
    });
    const job = await waitForTerminal(jobId, 'company_1');
    expect(job.status).toBe(jobSvc.STATUS.COMPLETED);
    expect(job.total).toBe(2);
    expect(job.processed).toBe(2);
    expect(job.created).toBe(2);
    expect(job.errors).toHaveLength(0);
    expect(model.rows).toHaveLength(2);
    expect(model.rows.every((r) => r.companyId === 'company_1')).toBe(true);
  });

  it('seeds validation errors and reports them with row+field on completion', async () => {
    const model = makeModel();
    const { jobId } = startJob({
      rows: [
        { name: 'Good', email: 'good@example.com', role: 'employee' },
        { name: 'No Email', email: '', role: 'employee' }, // invalid
        { name: 'Bad Role', email: 'bad@example.com', role: 'wizard' }, // invalid
      ],
      model,
    });
    const job = await waitForTerminal(jobId, 'company_1');
    expect(job.status).toBe(jobSvc.STATUS.COMPLETED);
    expect(job.total).toBe(3);
    expect(job.created).toBe(1);
    expect(job.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 2, field: 'email' }),
      expect.objectContaining({ row: 3, field: 'role' }),
    ]));
    // An invalid row is NEVER written.
    expect(model.rows).toHaveLength(1);
    // processed folds the invalid rows into the count, reaching the full total.
    expect(job.processed).toBe(3);
  });

  it('a row with TWO bad fields counts as ONE processed row (not two)', async () => {
    const model = makeModel();
    const { jobId } = startJob({
      rows: [
        { name: 'Good', email: 'good@example.com', role: 'employee' },
        { name: '', email: '', role: 'wizard' }, // name+email+role all invalid -> 3 errors, 1 row
      ],
      model,
    });
    const job = await waitForTerminal(jobId, 'company_1');
    expect(job.total).toBe(2);
    expect(job.processed).toBe(2); // not 1 valid + 3 errors
    expect(job.created).toBe(1);
  });

  it('invokes the onCreated audit hook once per created row', async () => {
    const model = makeModel();
    const onCreated = jest.fn().mockResolvedValue();
    const { jobId } = startJob({
      rows: [
        { name: 'A', email: 'a@example.com', role: 'employee' },
        { name: 'B', email: 'b@example.com', role: 'employee' },
      ],
      model,
      onCreated,
    });
    await waitForTerminal(jobId, 'company_1');
    expect(onCreated).toHaveBeenCalledTimes(2);
  });
});

describe('stakeholderImportJobService — 350 and 500 row scale (mocked writes)', () => {
  it('completes a 350-row import to completed with created=350', async () => {
    const model = makeModel();
    const rows = [];
    for (let i = 0; i < 350; i += 1) {
      rows.push({ name: `User ${i}`, email: `user${i}@example.com`, role: 'employee' });
    }
    const { jobId } = startJob({ rows, model });
    const job = await waitForTerminal(jobId, 'company_1');
    expect(job.status).toBe(jobSvc.STATUS.COMPLETED);
    expect(job.total).toBe(350);
    expect(job.processed).toBe(350);
    expect(job.created).toBe(350);
    expect(job.errors).toHaveLength(0);
    expect(model.rows).toHaveLength(350);
  });

  it('completes a 500-row import with scattered invalid rows reported', async () => {
    const model = makeModel();
    const rows = [];
    for (let i = 0; i < 500; i += 1) {
      rows.push(i % 10 === 0
        ? { name: `Bad ${i}`, email: `not-an-email-${i}`, role: 'employee' } // invalid
        : { name: `User ${i}`, email: `user${i}@example.com`, role: 'employee' });
    }
    const { jobId } = startJob({ rows, model });
    const job = await waitForTerminal(jobId, 'company_1');
    expect(job.status).toBe(jobSvc.STATUS.COMPLETED);
    expect(job.total).toBe(500);
    expect(job.created).toBe(450);
    expect(job.errors).toHaveLength(50);
    // Errors read in file order: row 1 is the first invalid email.
    expect(job.errors[0]).toEqual(expect.objectContaining({ row: 1, field: 'email' }));
    expect(model.rows).toHaveLength(450);
  });
});

describe('stakeholderImportJobService — idempotent re-import', () => {
  it('re-importing the same file updates, does not duplicate; counts show it', async () => {
    const model = makeModel();
    const rows = [{ name: 'Jane', email: 'jane@example.com', role: 'employee' }];

    const first = startJob({ rows, model });
    const firstJob = await waitForTerminal(first.jobId, 'company_1');
    expect(firstJob.created).toBe(1);
    expect(model.rows).toHaveLength(1);

    const second = startJob({
      rows: [{ name: 'Jane', email: 'jane@example.com', role: 'manager' }],
      model,
    });
    const secondJob = await waitForTerminal(second.jobId, 'company_1');
    expect(secondJob.created).toBe(0);
    expect(secondJob.updated).toBe(1);
    expect(model.rows).toHaveLength(1);
    expect(model.rows[0].role).toBe('manager');
  });

  it('de-dupes repeated emails within one file (one create, one skip)', async () => {
    const model = makeModel();
    const { jobId } = startJob({
      rows: [
        { name: 'First', email: 'dup@example.com', role: 'employee' },
        { name: 'Second', email: 'dup@example.com', role: 'employee' },
      ],
      model,
    });
    const job = await waitForTerminal(jobId, 'company_1');
    expect(job.created).toBe(1);
    expect(job.skipped).toBe(1);
    expect(model.rows).toHaveLength(1);
  });
});

describe('stakeholderImportJobService — company-scoped status reads', () => {
  it('a different company cannot read another company job (returns null)', async () => {
    const model = makeModel();
    const { jobId } = startJob({
      rows: [{ name: 'A', email: 'a@example.com', role: 'employee' }],
      companyId: 'company_1',
      model,
    });
    await waitForTerminal(jobId, 'company_1');

    // The owning company reads it fine...
    expect(jobSvc.getJob(jobId, 'company_1')).not.toBeNull();
    // ...a different company gets null (cross-tenant denial).
    expect(jobSvc.getJob(jobId, 'company_2')).toBeNull();
  });

  it('getJob returns null for an unknown id and for a missing companyId', () => {
    expect(jobSvc.getJob('does-not-exist', 'company_1')).toBeNull();
    expect(jobSvc.getJob('whatever', '')).toBeNull();
    expect(jobSvc.getJob('', 'company_1')).toBeNull();
  });

  it('does not expose the internal companyId in the public job view', async () => {
    const model = makeModel();
    const { jobId } = startJob({
      rows: [{ name: 'A', email: 'a@example.com', role: 'employee' }],
      model,
    });
    const job = await waitForTerminal(jobId, 'company_1');
    expect(job).not.toHaveProperty('companyId');
    expect(job).toHaveProperty('jobId');
    expect(job).toHaveProperty('status');
  });
});

describe('stakeholderImportJobService — failure handling', () => {
  it('marks the job failed if importRows throws an unexpected fatal error', async () => {
    // A model missing create() makes importRows throw before any row — an
    // unexpected fatal, which must mark the job failed, not crash the process.
    const badModel = {};
    const parsed = svc.parseRows([{ name: 'A', email: 'a@example.com', role: 'employee' }]);
    const { jobId } = jobSvc.createJob({
      companyId: 'company_1',
      valid: parsed.valid,
      parseErrors: parsed.errors,
      total: parsed.total,
      model: badModel,
    });
    const job = await waitForTerminal(jobId, 'company_1');
    expect(job.status).toBe(jobSvc.STATUS.FAILED);
    expect(job.error).toMatch(/Stakeholder model/i);
  });

  it('a per-row create failure is reported but the job still completes', async () => {
    const model = makeModel();
    model.create.mockImplementationOnce(async () => { throw new Error('zerodb boom'); });
    const { jobId } = startJob({
      rows: [
        { name: 'Boom', email: 'boom@example.com', role: 'employee' },
        { name: 'Fine', email: 'fine@example.com', role: 'employee' },
      ],
      model,
    });
    const job = await waitForTerminal(jobId, 'company_1');
    expect(job.status).toBe(jobSvc.STATUS.COMPLETED);
    expect(job.created).toBe(1);
    expect(job.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 1, message: expect.stringMatching(/boom/i) }),
    ]));
  });
});

describe('stakeholderImportJobService — TTL sweep of terminal jobs', () => {
  it('sweeps a completed job out of the store (the TTL timer decision)', async () => {
    const model = makeModel();
    const { jobId } = startJob({
      rows: [{ name: 'A', email: 'a@example.com', role: 'employee' }],
      model,
    });
    await waitForTerminal(jobId, 'company_1');
    expect(jobSvc.getJob(jobId, 'company_1')).not.toBeNull();

    // Run the sweep decision directly (what the hour-long TTL timer runs).
    expect(jobSvc._sweepIfTerminal(jobId)).toBe(true);
    expect(jobSvc.getJob(jobId, 'company_1')).toBeNull();
  });

  it('does not sweep an unknown job id', () => {
    expect(jobSvc._sweepIfTerminal('nope')).toBe(false);
  });
});
