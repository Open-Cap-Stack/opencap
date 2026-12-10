'use strict';

/**
 * Integration-ish tests for the stakeholder import CONTROLLER (Issue #2254).
 *
 * The Stakeholder model and the activity-log service are mocked, so these
 * assert the controller's contract: company scope is resolved server-side,
 * cross-tenant import is impossible, an audit activity is written per created
 * row, and the response shape is { created, updated, skipped, errors }.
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

function makeReqRes(overrides = {}) {
  const req = httpMocks.createRequest({
    method: 'POST',
    user: { userId: 'u1', companyId: 'company_1', role: 'founder', email: 'founder@x.io' },
    ...overrides,
  });
  const res = httpMocks.createResponse();
  return { req, res };
}

beforeEach(() => {
  jest.clearAllMocks();
  Stakeholder.__reset();
});

describe('POST /stakeholders/import — JSON rows body', () => {
  it('imports valid rows and reports invalid ones with row+field', async () => {
    const { req, res } = makeReqRes({
      body: {
        rows: [
          { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', role: 'employee' },
          { firstName: 'No', lastName: 'Email', email: '', role: 'employee' }, // invalid
          { firstName: 'Bad', lastName: 'Role', email: 'bad@example.com', role: 'wizard' }, // invalid
        ],
      },
    });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(200);
    const data = res._getJSONData();
    expect(data.created).toBe(1);
    expect(data.total).toBe(3);
    expect(data.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 2, field: 'email' }),
      expect.objectContaining({ row: 3, field: 'role' }),
    ]));
  });

  it('writes a StakeholderCreated activity per created row', async () => {
    const { req, res } = makeReqRes({
      body: { rows: [
        { name: 'A', email: 'a@example.com', role: 'employee' },
        { name: 'B', email: 'b@example.com', role: 'employee' },
      ] },
    });
    await controller.importStakeholders(req, res);
    expect(logActivityFromReq).toHaveBeenCalledTimes(2);
    expect(logActivityFromReq).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ activityType: 'StakeholderCreated' }),
    );
  });

  it('is idempotent: re-importing the same email updates and does not duplicate', async () => {
    const body = { rows: [{ name: 'Jane', email: 'jane@example.com', role: 'employee' }] };
    const first = makeReqRes({ body });
    await controller.importStakeholders(first.req, first.res);
    expect(Stakeholder.__rows).toHaveLength(1);

    const second = makeReqRes({ body: { rows: [{ name: 'Jane', email: 'jane@example.com', role: 'manager' }] } });
    await controller.importStakeholders(second.req, second.res);
    const data = second.res._getJSONData();
    expect(data.created).toBe(0);
    expect(data.updated).toBe(1);
    expect(Stakeholder.__rows).toHaveLength(1);
    expect(Stakeholder.__rows[0].role).toBe('manager');
  });

  it('imports a 350-row file end-to-end, aggregating the full result (#2257)', async () => {
    // The whole file in one request — this is Gcore's scale. The controller must
    // return a single aggregated { created, total } for all 350 rows, not just a
    // first chunk, and must write one StakeholderCreated audit per created row.
    const rows = [];
    for (let i = 0; i < 350; i += 1) {
      rows.push({ name: `User ${i}`, email: `user${i}@example.com`, role: 'employee' });
    }
    const { req, res } = makeReqRes({ body: { rows } });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(200);
    const data = res._getJSONData();
    expect(data.total).toBe(350);
    expect(data.created).toBe(350);
    expect(data.errors).toHaveLength(0);
    expect(Stakeholder.__rows).toHaveLength(350);
    expect(logActivityFromReq).toHaveBeenCalledTimes(350);
  });

  it('a 500-row file with scattered invalid rows reports the full count (#2257)', async () => {
    const rows = [];
    for (let i = 0; i < 500; i += 1) {
      rows.push(i % 10 === 0
        ? { name: `Bad ${i}`, email: `not-an-email-${i}`, role: 'employee' } // invalid
        : { name: `User ${i}`, email: `user${i}@example.com`, role: 'employee' });
    }
    const { req, res } = makeReqRes({ body: { rows } });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(200);
    const data = res._getJSONData();
    expect(data.total).toBe(500);
    expect(data.created).toBe(450);
    expect(data.errors).toHaveLength(50);
    // Errors are reported in file order with row + field.
    expect(data.errors[0]).toEqual(expect.objectContaining({ row: 1, field: 'email' }));
    expect(Stakeholder.__rows).toHaveLength(450);
  });

  it('cross-tenant import is impossible — body/row companyId is ignored', async () => {
    const { req, res } = makeReqRes({
      body: {
        companyId: 'ATTACKER_CO', // ignored: non-platform role pinned to JWT
        rows: [{ name: 'X', email: 'x@example.com', role: 'employee', companyId: 'ATTACKER_CO' }],
      },
    });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(200);
    expect(Stakeholder.__rows).toHaveLength(1);
    expect(Stakeholder.__rows[0].companyId).toBe('company_1'); // JWT company, not attacker
  });

  it('accepts a bare JSON array body', async () => {
    const { req, res } = makeReqRes({
      body: [{ name: 'Solo', email: 'solo@example.com', role: 'founder' }],
    });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(200);
    expect(res._getJSONData().created).toBe(1);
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

  it('500s when the underlying import throws unexpectedly', async () => {
    const importService = require('../../../services/stakeholderImportService');
    const spy = jest.spyOn(importService, 'importRows').mockRejectedValueOnce(new Error('fatal'));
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
  it('parses an uploaded CSV buffer and imports it', async () => {
    const csv = 'firstName,lastName,email,role\nAda,Lovelace,ada@example.com,advisor\n';
    const { req, res } = makeReqRes({
      file: { buffer: Buffer.from(csv), originalname: 'people.csv', mimetype: 'text/csv' },
    });
    await controller.importStakeholders(req, res);
    expect(res.statusCode).toBe(200);
    expect(res._getJSONData().created).toBe(1);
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
