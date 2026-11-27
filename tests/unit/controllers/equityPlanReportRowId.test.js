/**
 * Issue #1696 — equity-plan report records are written by `databaseAdapter.create`,
 * whose unwrap is `{ ...row_data, row_id }`. There is no `_id` on the result, so the
 * four generators' `reportRecord._id` was `undefined`, `findByIdAndUpdate`'s #818
 * falsy-id guard threw, and every generator answered 500 — leaving the row it had
 * already written permanently at `status: 'pending'`, which in turn made
 * `GET /:id/export` 400 for every row that exists.
 *
 * WHY THIS SUITE EXISTS ALONGSIDE equityPlanReportController.test.js.
 *
 * That suite passes against the defect, and would keep passing against a
 * reintroduction of it, because all 14 of its fixtures hand-write
 * `{ _id: 'report123' }` — a row shape `databaseAdapter.create` cannot produce —
 * and it mocks the service wholesale, so `findByIdAndUpdate`'s real precondition
 * never runs. That is the trap documented on #1650 and #1657: a test that mocks the
 * adapter (or anything above it) cannot reproduce this family at all, because the
 * broken value only exists in the row shape the REAL adapter returns.
 *
 * So this suite fakes only `zerodbService`'s transport. `databaseAdapter.create`'s
 * unwrap, its `__v`/timestamp seeding (#1604/#1676), `findByIdAndUpdate`'s falsy-id
 * guard (#818) and `_resolveById`'s business-id lookup plus exact-match post-filter
 * (#964) all execute exactly as they do in production. A future author cannot
 * express an `_id` here, because nothing in the fake ever writes one.
 */

process.env.ENABLE_ZERODB = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn().mockResolvedValue({}),
  createTable: jest.fn().mockResolvedValue({}),
  insertRow: jest.fn(),
  queryRows: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));

const zerodbService = require('../../../services/zerodbService');
const databaseAdapter = require('../../../services/databaseAdapter');
const equityPlanReportService = require('../../../services/equityPlanReportService');
const controller = require('../../../controllers/equityPlanReportController');

// ---------------------------------------------------------------------------
// An in-memory ZeroDB that answers in the real wire shape.
//
// Rows are stored as `{ row_id, row_data }` and reads go back through
// `databaseAdapter`'s own unwrap, so the object a handler sees is the object
// production hands it — notably WITHOUT an `_id`.
//
// `matches` deliberately uses `includes`, not equality, on string fields: ZeroDB
// substring-matches, which is the whole reason `_resolveById` carries an
// exact-match post-filter. Testing against an equality-matching fake would make
// that post-filter untestable and the collision case below vacuous.
// ---------------------------------------------------------------------------
const TABLES = {};
let rowCounter = 0;

const matches = (row, filter) =>
  Object.entries(filter || {}).every(([k, v]) => {
    if (v === undefined || v === null) return true;
    if (k === 'row_id') return row.row_id === v;
    if (k === '_id') return row.row_data._id === v;
    return String(row.row_data[k] ?? '').includes(String(v));
  });

const installFake = () => {
  for (const key of Object.keys(TABLES)) delete TABLES[key];
  rowCounter = 0;

  zerodbService.insertRow.mockImplementation(async (table, doc) => {
    const row_id = `row-${++rowCounter}`;
    (TABLES[table] = TABLES[table] || []).push({ row_id, row_data: { ...doc } });
    return { data: [{ row_id, row_data: { ...doc } }] };
  });

  zerodbService.queryRows.mockImplementation(async (table, filter) => ({
    data: (TABLES[table] || []).filter((r) => matches(r, filter)),
  }));

  // NOTE the signature. `_updateInZeroDB`/`_deleteInZeroDB` call these as
  // `(tableName, { filter, update })`, NOT `(table, filter, update)`. Getting
  // this wrong gives a fake whose writes silently no-op while every call still
  // "succeeds" — the exact silent-no-op shape this issue's family is about, so
  // it is worth matching the real contract rather than a plausible one.
  zerodbService.updateRows.mockImplementation(async (table, { filter, update }) => {
    let modified_count = 0;
    (TABLES[table] || []).forEach((r) => {
      if (matches(r, filter)) {
        Object.assign(r.row_data, update);
        modified_count += 1;
      }
    });
    return { modified_count };
  });

  zerodbService.deleteRows.mockImplementation(async (table, { filter }) => {
    const before = (TABLES[table] || []).length;
    TABLES[table] = (TABLES[table] || []).filter((r) => !matches(r, filter));
    return { deleted_count: before - TABLES[table].length };
  });
};

// `_findInZeroDB` owns the query/unwrap plumbing; pointing it at the fake keeps
// every id-resolution and guard path above it real while avoiding the network.
const installAdapterTransport = () => {
  databaseAdapter._ensureInitialized = async () => {};
  databaseAdapter._findInZeroDB = async (table, filter) => {
    const res = await zerodbService.queryRows(table, filter);
    return (res.data || []).map((r) => ({ ...r.row_data, row_id: r.row_id }));
  };
};

const REPORTS_TABLE = 'equity_plan_reports';
const reportRows = () => TABLES[REPORTS_TABLE] || [];

const makeReqRes = (overrides = {}) => {
  const req = {
    body: {},
    query: {},
    params: {},
    user: { userId: 'u1', role: 'founder', companyId: 'COMP-1696' },
    ...overrides,
  };
  const captured = {};
  const res = {
    status(code) { captured.status = code; return this; },
    json(payload) { captured.payload = payload; return this; },
    setHeader() { return this; },
  };
  return { req, res, result: () => captured };
};

const GENERATORS = [
  ['generateOptionPoolSummary', 'generateOptionPoolSummary', 'option_pool_summary'],
  ['generateGrantStatusReport', 'generateGrantStatusReport', 'grant_status'],
  ['generateVestingScheduleReport', 'generateVestingScheduleReport', 'vesting_schedule'],
  ['generateDilutionAnalysis', 'generateDilutionAnalysis', 'dilution_analysis'],
];

describe('#1696 equity-plan reports resolve the row key the adapter actually returns', () => {
  let generatorSpies;

  beforeEach(() => {
    installFake();
    installAdapterTransport();
    // Stub only the DATA generation. The record lifecycle — create, status
    // transition, read back, export gate — stays real, because that is what
    // this issue is about.
    generatorSpies = GENERATORS.map(([, svcMethod]) =>
      jest.spyOn(equityPlanReportService, svcMethod).mockResolvedValue({ generated: true })
    );
  });

  afterEach(() => {
    generatorSpies.forEach((s) => s.mockRestore());
  });

  // -------------------------------------------------------------------------
  // Part 1 — the four generators. Pre-fix each answered
  // 500 "findByIdAndUpdate called with no id for model EquityPlanReport".
  // -------------------------------------------------------------------------
  describe.each(GENERATORS)('%s', (handler, _svcMethod, reportType) => {
    it('answers 200 rather than 500 on a row that has row_id and no _id', async () => {
      const { req, res, result } = makeReqRes();
      await controller[handler](req, res);

      expect(result().status).toBe(200);
      // Name the pre-fix failure explicitly, so a regression reports the cause
      // rather than only "expected 200, got 500".
      expect(result().payload?.error).toBeUndefined();
    });

    it('transitions the stored row out of pending to completed', async () => {
      const { req, res } = makeReqRes();
      await controller[handler](req, res);

      const rows = reportRows().filter((r) => r.row_data.reportType === reportType);
      expect(rows).toHaveLength(1);
      expect(rows[0].row_data.status).toBe('completed');
      expect(rows[0].row_data.generatedAt).toBeDefined();
    });

    it('returns the generated data alongside the updated record', async () => {
      const { req, res, result } = makeReqRes();
      await controller[handler](req, res);

      expect(result().payload.generatedData).toEqual({ generated: true });
      expect(result().payload.status).toBe('completed');
    });
  });

  it('leaves no row stranded at pending after all four generators run', async () => {
    for (const [handler] of GENERATORS) {
      const { req, res } = makeReqRes();
      await controller[handler](req, res);
    }
    expect(reportRows()).toHaveLength(4);
    expect(reportRows().filter((r) => r.row_data.status === 'pending')).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // Part 2 — the row shape itself. These assert the premise the whole issue
  // rests on, so a future change to `adapter.create`'s unwrap that reintroduces
  // an `_id` cannot make the suite above quietly stop testing anything.
  // -------------------------------------------------------------------------
  describe('the row shape this bug depends on', () => {
    it('databaseAdapter.create returns row_id and no _id', async () => {
      const row = await databaseAdapter.create('EquityPlanReport', { companyId: 'COMP-1696' });
      expect(row.row_id).toBeDefined();
      expect(row._id).toBeUndefined();
    });

    it('findByIdAndUpdate still rejects a falsy id (the #818 guard that caught this)', async () => {
      await expect(
        databaseAdapter.findByIdAndUpdate('EquityPlanReport', undefined, { status: 'completed' })
      ).rejects.toThrow('findByIdAndUpdate called with no id for model EquityPlanReport');
    });
  });

  // -------------------------------------------------------------------------
  // Part 3 — the RPT- business id. Pre-fix `getReportById('RPT-…')` 404'd,
  // because EquityPlanReport was absent from `_businessIdField`.
  // -------------------------------------------------------------------------
  describe('the RPT- id the API hands back is the id the API accepts', () => {
    const createOne = async () => {
      const { req, res, result } = makeReqRes({ body: { reportType: 'grant_status' } });
      await controller.createReport(req, res);
      expect(result().status).toBe(201);
      return result().payload;
    };

    it('createReport returns a reportId', async () => {
      const created = await createOne();
      expect(created.reportId).toMatch(/^RPT-/);
    });

    it('getReportById resolves the reportId', async () => {
      const created = await createOne();
      const { req, res, result } = makeReqRes({ params: { id: created.reportId } });
      await controller.getReportById(req, res);

      expect(result().status).toBe(200);
      expect(result().payload.reportId).toBe(created.reportId);
    });

    it('getReportById still resolves the row_id', async () => {
      const created = await createOne();
      const { req, res, result } = makeReqRes({ params: { id: created.row_id } });
      await controller.getReportById(req, res);
      expect(result().status).toBe(200);
    });

    it('deleteReport resolves the reportId', async () => {
      const created = await createOne();
      const { req, res, result } = makeReqRes({ params: { id: created.reportId } });
      await controller.deleteReport(req, res);

      expect(result().status).toBe(200);
      expect(reportRows()).toHaveLength(0);
    });

    it('a prefix of a real reportId does NOT resolve to its longer sibling', async () => {
      // ZeroDB substring-matches, and RPT- ids share a long common prefix, so
      // this model is squarely in the collision class `_resolveById`'s
      // exact-match post-filter exists for. Asserting it here rather than
      // trusting the post-filter, because the fake above substring-matches too.
      const created = await createOne();
      const prefix = created.reportId.slice(0, created.reportId.length - 2);
      expect(prefix).not.toBe(created.reportId);

      const { req, res, result } = makeReqRes({ params: { id: prefix } });
      await controller.getReportById(req, res);

      expect(result().status).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Part 4 — the export gate. This is the downstream consequence that made the
  // feature dead rather than merely failing: nothing could reach `completed`,
  // so `exportReport` 400'd on every row in the table.
  // -------------------------------------------------------------------------
  describe('export becomes reachable once a report can complete', () => {
    it('exports a generated report by its reportId', async () => {
      const gen = makeReqRes();
      await controller.generateOptionPoolSummary(gen.req, gen.res);
      expect(gen.result().status).toBe(200);

      const reportId = reportRows()[0].row_data.reportId;
      const { req, res, result } = makeReqRes({
        params: { id: reportId },
        query: { format: 'json' },
      });
      await controller.exportReport(req, res);

      expect(result().status).toBe(200);
      expect(result().payload.format).toBe('json');
    });

    it('still refuses to export a report that is genuinely not completed', async () => {
      // The 400 is correct behaviour for a pending report — the bug was that
      // EVERY report was pending, not that the gate existed. Pinning it so the
      // fix cannot be mistaken for "remove the status check".
      const { req: cReq, res: cRes, result: cResult } = makeReqRes({
        body: { reportType: 'grant_status' },
      });
      await controller.createReport(cReq, cRes);
      const created = cResult().payload;

      const { req, res, result } = makeReqRes({
        params: { id: created.reportId },
        query: { format: 'json' },
      });
      await controller.exportReport(req, res);

      expect(result().status).toBe(400);
      expect(result().payload.error).toMatch(/not ready for export/);
    });
  });

  // -------------------------------------------------------------------------
  // Part 5 — a generator whose DATA step fails must leave a row that says so.
  // `updateReportStatus` has always supported 'failed' with an errorMessage and
  // nothing has ever called it that way, so a failed generation was
  // indistinguishable from one still in flight.
  // -------------------------------------------------------------------------
  describe('a failed generation records itself', () => {
    it('marks the row failed with the error, instead of leaving it pending', async () => {
      generatorSpies[0].mockRejectedValue(new Error('cap table unavailable'));

      const { req, res, result } = makeReqRes();
      await controller.generateOptionPoolSummary(req, res);

      expect(result().status).toBe(500);
      expect(reportRows()).toHaveLength(1);
      expect(reportRows()[0].row_data.status).toBe('failed');
      expect(reportRows()[0].row_data.errorMessage).toBe('cap table unavailable');
    });

    it('still reports the ORIGINAL error when the failure bookkeeping also fails', async () => {
      // If marking the row failed throws too, the caller must hear about the
      // real cause — not about the bookkeeping. Swallowing one error inside the
      // handler for another is how #1650's family stayed invisible.
      generatorSpies[0].mockRejectedValue(new Error('cap table unavailable'));
      zerodbService.updateRows.mockRejectedValue(new Error('zerodb down'));

      const { req, res, result } = makeReqRes();
      await controller.generateOptionPoolSummary(req, res);

      expect(result().status).toBe(500);
      expect(result().payload.error).toBe('cap table unavailable');
    });
  });

  // -------------------------------------------------------------------------
  // Part 6 — anti-vacuity (#1635). If the fake ever stops producing rows, every
  // assertion above would pass against nothing.
  // -------------------------------------------------------------------------
  describe('anti-vacuity', () => {
    it('the fake actually stores rows', async () => {
      const { req, res } = makeReqRes();
      await controller.generateOptionPoolSummary(req, res);
      expect(reportRows().length).toBeGreaterThan(0);
      expect(reportRows()[0].row_id).toMatch(/^row-/);
    });

    it('the generator spy is actually consulted', async () => {
      const { req, res } = makeReqRes();
      await controller.generateOptionPoolSummary(req, res);
      expect(generatorSpies[0]).toHaveBeenCalled();
    });
  });
});
