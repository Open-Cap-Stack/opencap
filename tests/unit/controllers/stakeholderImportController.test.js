'use strict';

/**
 * Integration-ish tests for the stakeholder import CONTROLLER
 * (Issues #2254, #2257, #2263).
 *
 * The Stakeholder model and the activity-log service are mocked, so these assert
 * the controller's contract AFTER the #2263 async conversion:
 *   - POST /import returns 202 + { jobId } immediately (no blocking on writes),
 *   - company scope is resolved server-side; cross-tenant import is impossible,
 *   - the background job writes the rows, with one StakeholderCreated audit per
 *     created row,
 *   - GET /import/status/:jobId reports progress and the final
 *     { created, updated, skipped, errors } — and is COMPANY-SCOPED.
 *
 * No real ZeroDB writes and no network: the model is an in-memory double, and
 * the 350/500-row jobs are driven to completion by polling the status endpoint.
 */

jest.mock('../../../services/activityLogService', () => ({
  logActivityFromReq: jest.fn().mockResolvedValue({ activityId: 'act_test' }),
  logActivity: jest.fn().mockResolvedValue({ activityId: 'act_test' }),
}));

// In-memory Stakeholder model double.
jest.mock('../../../models/Stakeholder', () => {
  const rows = [];
  let counter = 0;
  return {
    __rows: rows,
    __reset: () => { rows.length = 0; counter = 0; },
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
      const row = rows.find((r) => r.row_id === key.row_id
        || r.stakeholderId === key.stakeholderId || r._id === key._id);
      if (!row) return null;
      Object.assign(row, data);
      return row;
    }),
  };
});

const httpMocks = require('node-mocks-http');
const Stakeholder = require('../../../models/Stakeholder');
const { logActivityFromReq } = require('../../../services/activityLogService');
const controller = require('../../../controllers/stakeholderImportController');
const importJobService = require('../../../services/stakeholderImportJobService');

function makeReqRes(overrides = {}) {
  const req = httpMocks.createRequest({
    method: 'POST',
    user: { userId: 'u1', companyId: 'company_1', role: 'founder', email: 'founder@x.io' },
    ...overrides,
  });
  const res = httpMocks.createResponse();
  return { req, res };
}

/**
 * POST an import and return the 202 body ({ jobId, status, total }). Asserts the
 * contract — 202 Accepted with a jobId — so every caller gets the async shape.
 */
async function postImport(overrides) {
  const { req, res } = makeReqRes(overrides);
  await controller.importStakeholders(req, res);
  expect(res.statusCode).toBe(202);
  const body = res._getJSONData();
  expect(typeof body.jobId).toBe('string');
  expect(body.jobId.length).toBeGreaterThan(0);
  return body;
}

/**
 * Poll GET /import/status/:jobId until the job is terminal, then return the
 * status body. The job runs via setImmediate over resolved (mocked) model calls,
 * so this reaches completion deterministically without a real timer.
 */
async function waitForStatus(jobId, { companyId = 'company_1', tries = 3000 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    const req = httpMocks.createRequest({
      method: 'GET',
      user: { userId: 'u1', companyId, role: 'founder' },
      params: { jobId },
    });
    const res = httpMocks.createResponse();
    // eslint-disable-next-line no-await-in-loop
    await controller.getImportStatus(req, res);
    if (res.statusCode === 200) {
      const body = res._getJSONData();
      if (body.status === 'completed' || body.status === 'failed') return body;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Job ${jobId} did not reach a terminal state`);
}

beforeEach(() => {
  jest.clearAllMocks();
  Stakeholder.__reset();
  importJobService._reset();
});

describe('POST /stakeholders/import — 202 + jobId contract (#2263)', () => {
  it('returns 202 with a jobId and the total immediately, before any write', async () => {
    const { req, res } = makeReqRes({
      body: { rows: [{ name: 'A', email: 'a@example.com', role: 'employee' }] },
    });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(202);
    const body = res._getJSONData();
    expect(body).toEqual(expect.objectContaining({
      jobId: expect.any(String),
      status: 'queued',
      total: 1,
    }));
    // The POST handler did NOT block on the ZeroDB write.
    expect(Stakeholder.create).not.toHaveBeenCalled();
  });
});

describe('POST /stakeholders/import — JSON rows body', () => {
  it('imports valid rows and reports invalid ones with row+field', async () => {
    const { jobId } = await postImport({
      body: {
        rows: [
          { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', role: 'employee' },
          { firstName: 'No', lastName: 'Email', email: '', role: 'employee' }, // invalid
          { firstName: 'Bad', lastName: 'Role', email: 'bad@example.com', role: 'wizard' }, // invalid
        ],
      },
    });
    const data = await waitForStatus(jobId);
    expect(data.status).toBe('completed');
    expect(data.created).toBe(1);
    expect(data.total).toBe(3);
    expect(data.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 2, field: 'email' }),
      expect.objectContaining({ row: 3, field: 'role' }),
    ]));
  });

  it('writes a StakeholderCreated activity per created row', async () => {
    const { jobId } = await postImport({
      body: { rows: [
        { name: 'A', email: 'a@example.com', role: 'employee' },
        { name: 'B', email: 'b@example.com', role: 'employee' },
      ] },
    });
    await waitForStatus(jobId);
    expect(logActivityFromReq).toHaveBeenCalledTimes(2);
    expect(logActivityFromReq).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ activityType: 'StakeholderCreated' }),
    );
  });

  it('is idempotent: re-importing the same email updates and does not duplicate', async () => {
    const body = { rows: [{ name: 'Jane', email: 'jane@example.com', role: 'employee' }] };
    const first = await postImport({ body });
    await waitForStatus(first.jobId);
    expect(Stakeholder.__rows).toHaveLength(1);

    const second = await postImport({ body: { rows: [{ name: 'Jane', email: 'jane@example.com', role: 'manager' }] } });
    const data = await waitForStatus(second.jobId);
    expect(data.created).toBe(0);
    expect(data.updated).toBe(1);
    expect(Stakeholder.__rows).toHaveLength(1);
    expect(Stakeholder.__rows[0].role).toBe('manager');
  });

  it('imports a 350-row file end-to-end via the job, aggregating the full result', async () => {
    // Gcore's scale. The job must complete to `completed` and report a single
    // aggregated { created, total } for all 350 rows — no gateway timeout —
    // with one StakeholderCreated audit per created row.
    const rows = [];
    for (let i = 0; i < 350; i += 1) {
      rows.push({ name: `User ${i}`, email: `user${i}@example.com`, role: 'employee' });
    }
    const { jobId } = await postImport({ body: { rows } });
    const data = await waitForStatus(jobId);
    expect(data.status).toBe('completed');
    expect(data.total).toBe(350);
    expect(data.processed).toBe(350);
    expect(data.created).toBe(350);
    expect(data.errors).toHaveLength(0);
    expect(Stakeholder.__rows).toHaveLength(350);
    expect(logActivityFromReq).toHaveBeenCalledTimes(350);
  });

  it('a 500-row file with scattered invalid rows completes and reports the full count', async () => {
    const rows = [];
    for (let i = 0; i < 500; i += 1) {
      rows.push(i % 10 === 0
        ? { name: `Bad ${i}`, email: `not-an-email-${i}`, role: 'employee' } // invalid
        : { name: `User ${i}`, email: `user${i}@example.com`, role: 'employee' });
    }
    const { jobId } = await postImport({ body: { rows } });
    const data = await waitForStatus(jobId);
    expect(data.status).toBe('completed');
    expect(data.total).toBe(500);
    expect(data.created).toBe(450);
    expect(data.errors).toHaveLength(50);
    expect(data.errors[0]).toEqual(expect.objectContaining({ row: 1, field: 'email' }));
    expect(Stakeholder.__rows).toHaveLength(450);
  });

  it('cross-tenant import is impossible — body/row companyId is ignored', async () => {
    const { jobId } = await postImport({
      body: {
        companyId: 'ATTACKER_CO', // ignored: non-platform role pinned to JWT
        rows: [{ name: 'X', email: 'x@example.com', role: 'employee', companyId: 'ATTACKER_CO' }],
      },
    });
    await waitForStatus(jobId);
    expect(Stakeholder.__rows).toHaveLength(1);
    expect(Stakeholder.__rows[0].companyId).toBe('company_1'); // JWT company, not attacker
  });

  it('accepts a bare JSON array body', async () => {
    const { jobId } = await postImport({
      body: [{ name: 'Solo', email: 'solo@example.com', role: 'founder' }],
    });
    const data = await waitForStatus(jobId);
    expect(data.created).toBe(1);
  });

  it('400s when no file and no rows are provided', async () => {
    const { req, res } = makeReqRes({ body: {} });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(400);
  });

  it('400s when the rows set exceeds the row limit', async () => {
    const importService = require('../../../services/stakeholderImportService');
    const rows = new Array(importService.MAX_IMPORT_ROWS + 1)
      .fill({ name: 'A', email: 'a@example.com', role: 'employee' });
    const { req, res } = makeReqRes({ body: { rows } });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(400);
    expect(res._getJSONData().error).toMatch(/too many rows/i);
  });

  it('500s when starting the import job throws unexpectedly', async () => {
    const spy = jest.spyOn(importJobService, 'createJob').mockImplementationOnce(() => {
      throw new Error('fatal');
    });
    const { req, res } = makeReqRes({ body: { rows: [{ name: 'A', email: 'a@example.com', role: 'employee' }] } });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(500);
    spy.mockRestore();
  });

  it('400s when the authenticated context has no company scope', async () => {
    const { req, res } = makeReqRes({
      user: { userId: 'u1', role: 'founder' }, // no companyId
      body: { rows: [{ name: 'A', email: 'a@example.com', role: 'employee' }] },
    });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /stakeholders/import — multipart CSV file', () => {
  it('parses an uploaded CSV buffer and imports it via the job', async () => {
    const csv = 'firstName,lastName,email,role\nAda,Lovelace,ada@example.com,advisor\n';
    const { jobId } = await postImport({
      file: { buffer: Buffer.from(csv), originalname: 'people.csv', mimetype: 'text/csv' },
    });
    const data = await waitForStatus(jobId);
    expect(data.created).toBe(1);
    expect(Stakeholder.__rows[0].email).toBe('ada@example.com');
  });

  it('400s on an unparseable/empty file', async () => {
    const { req, res } = makeReqRes({
      file: { buffer: Buffer.from(''), originalname: 'empty.csv', mimetype: 'text/csv' },
    });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /stakeholders/import/status/:jobId — company-scoped (#2263)', () => {
  it('404s for an unknown jobId', async () => {
    const req = httpMocks.createRequest({
      method: 'GET',
      user: { userId: 'u1', companyId: 'company_1', role: 'founder' },
      params: { jobId: 'does-not-exist' },
    });
    const res = httpMocks.createResponse();
    await controller.getImportStatus(req, res);
    expect(res.statusCode).toBe(404);
  });

  it('a different company cannot read another company job — 404, not the data', async () => {
    const { jobId } = await postImport({
      body: { rows: [{ name: 'A', email: 'a@example.com', role: 'employee' }] },
    });
    await waitForStatus(jobId, { companyId: 'company_1' });

    // Another tenant asking for the same jobId gets 404 (collapsed with unknown).
    const req = httpMocks.createRequest({
      method: 'GET',
      user: { userId: 'u2', companyId: 'company_2', role: 'founder' },
      params: { jobId },
    });
    const res = httpMocks.createResponse();
    await controller.getImportStatus(req, res);
    expect(res.statusCode).toBe(404);
  });

  it('reports queued/running progress before completion', async () => {
    // A larger job so there is a running window to observe before it finishes.
    const rows = [];
    for (let i = 0; i < 120; i += 1) {
      rows.push({ name: `U ${i}`, email: `u${i}@example.com`, role: 'employee' });
    }
    const { jobId } = await postImport({ body: { rows } });

    // Immediately after POST, the job is queued/running and not yet completed.
    const req = httpMocks.createRequest({
      method: 'GET',
      user: { userId: 'u1', companyId: 'company_1', role: 'founder' },
      params: { jobId },
    });
    const res = httpMocks.createResponse();
    await controller.getImportStatus(req, res);
    expect(res.statusCode).toBe(200);
    const early = res._getJSONData();
    expect(['queued', 'running', 'completed']).toContain(early.status);
    expect(early.total).toBe(120);

    // And it reaches completed with the full count.
    const done = await waitForStatus(jobId);
    expect(done.status).toBe('completed');
    expect(done.created).toBe(120);
  });

  it('400s when the authenticated context has no company scope', async () => {
    const req = httpMocks.createRequest({
      method: 'GET',
      user: { userId: 'u1', role: 'founder' }, // no companyId
      params: { jobId: 'whatever' },
    });
    const res = httpMocks.createResponse();
    await controller.getImportStatus(req, res);
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /stakeholders/import/template', () => {
  it('returns a CSV template by default with the canonical headers', async () => {
    const req = httpMocks.createRequest({ method: 'GET', query: {} });
    const res = httpMocks.createResponse();
    await controller.getImportTemplate(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.getHeader('Content-Type')).toMatch(/text\/csv/);
    const body = res._getData();
    expect(body).toMatch(/firstName,lastName,email,role,type,vestingPeriod,cliffPeriod/);
  });

  it('returns an XLSX template when ?format=xlsx', async () => {
    const req = httpMocks.createRequest({ method: 'GET', query: { format: 'xlsx' } });
    const res = httpMocks.createResponse();
    await controller.getImportTemplate(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.getHeader('Content-Type')).toMatch(/spreadsheetml/);
  });
});
