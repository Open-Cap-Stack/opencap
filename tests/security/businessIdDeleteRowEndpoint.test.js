'use strict';

/**
 * Issue #2175 — DELETE by a business id answered HTTP 500, and the row survived.
 *
 * MEASURED LIVE (production, backend a380455b, 2026-12-02)
 *
 *   DELETE /api/v1/board-resolutions/<row_id>        -> 200 "Resolution deleted successfully"
 *   DELETE /api/v1/board-resolutions/RES-CCDF6BF2    -> 500 {"error":"Request failed with status code 422"}
 *   GET    /api/v1/board-resolutions/RES-CCDF6BF2    -> 200, the row is still there
 *
 * GET, PUT and vote by `resolutionId` all work since #2174 added
 * `BoardResolution: 'resolutionId'` to databaseAdapter's `_businessIdField`
 * map. DELETE did not, and the reason is a layer BELOW that map.
 *
 * THE MECHANISM
 *
 * `databaseAdapter.findByIdAndDelete` already carries #964's business-id
 * resolution (databaseAdapter.js:745) — but it is unreachable, because the
 * attempt BEFORE it throws:
 *
 *   1. `_deleteInZeroDB(table, { _id: id })`     -> query path, harmless
 *   2. `_deleteInZeroDB(table, { row_id: id })`  -> zerodbService.deleteRows
 *        sees a `row_id` key and takes the #1623 fast path
 *        `_deleteRowByIdWithFilter`, which with no extra filter terms issues
 *        `DELETE /tables/<t>/rows/RES-CCDF6BF2` DIRECTLY.
 *        ZeroDB answers 422: that path segment must be a UUID.
 *   3. the #964 resolution at :745 — NEVER RUNS, the throw at step 2 escaped
 *        the whole `try` block.
 *
 * So the business-id leg of the delete was dead code the entire time, and the
 * controller's `catch` turned the transport 422 into a 500.
 *
 * WHY #2174's SUITE PASSES WHILE PRODUCTION 500s — AND WHY THIS ONE FAKES
 * THE HTTP TRANSPORT INSTEAD
 *
 * tests/security/boardResolutionBusinessIdRoutes.test.js mocks
 * `services/zerodbService` wholesale, including a `deleteRows` that applies
 * the filter itself. That mock is ONE LAYER ABOVE the bug: the real
 * `deleteRows` never applies a `row_id` filter, it addresses the row endpoint,
 * and a hand-written filter-matching mock can never exhibit a 422 from a URL
 * it does not build. Its "deletes by resolutionId" case therefore passes on a
 * tree whose production delete is broken.
 *
 * Here the fake stops at `zerodbService.client` — the axios instance. The real
 * `zerodbService`, the real `databaseAdapter` and the real router all run, and
 * the fake answers the two endpoints the way the deployed ZeroDB answers them:
 *
 *   DELETE|GET|PUT /tables/<t>/rows/<id>  -> 422 when <id> is not a UUID
 *   POST           /tables/<t>/query      -> substring-matching rows
 *
 * The 422-on-a-non-UUID rule is the single fact the whole bug rests on, so it
 * is modelled explicitly rather than approximated with a 404.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.AINATIVE_API_TOKEN = process.env.AINATIVE_API_TOKEN || 'test-token';
process.env.ZERODB_API_KEY = process.env.ZERODB_API_KEY || 'test-token';

// setup.js mocks zerodbService globally; this suite needs the real one, since
// the defect lives inside it.
jest.unmock('../../services/zerodbService');

jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    req.user = JSON.parse(req.headers['x-test-user']);
    next();
  },
}));
jest.mock('../../middleware/rbacMiddleware', () => ({
  hasRole: () => (req, res, next) => next(),
}));

const express = require('express');
const request = require('supertest');
const zerodbService = require('../../services/zerodbService');
const databaseAdapter = require('../../services/databaseAdapter');
const resolutionRoutes = require('../../routes/v1/boardResolutionRoutes');

const OWN = 'company-own-2175';
const OTHER = 'company-other-2175';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const userOf = (companyId, userId = 'u-director-1') => JSON.stringify({
  userId, id: userId, role: 'founder', companyId,
});

/**
 * A fake ZeroDB HTTP transport.
 *
 * Only the four endpoints this flow touches are implemented. The important
 * behaviours, each matched to what production does:
 *
 *   - `/rows/<id>` REJECTS a non-UUID id with 422 (FastAPI path validation).
 *     This is the fact the bug rests on.
 *   - `/rows/<uuid>` for an absent row answers 404.
 *   - `/query` substring-matches string values inside row_data, and cannot see
 *     top-level columns such as `row_id` at all — which is exactly why the
 *     row_id fast path exists.
 */
function installTransport() {
  const rows = [];
  let seq = 0;

  const httpError = (status, detail) => {
    const err = new Error(`Request failed with status code ${status}`);
    err.response = { status, data: { detail } };
    return err;
  };

  const rowIdOf = (url) => {
    const m = url.match(/\/tables\/([^/]+)\/rows\/([^/?]+)$/);
    return m ? { table: m[1], id: decodeURIComponent(m[2]) } : null;
  };

  // `row_id` is a top-level ZeroDB column, not a `row_data` key, so the remote
  // `/query` endpoint cannot evaluate a filter term naming it — it IGNORES the
  // term and answers the broader question. (`zerodbService._applyReadExactMatch`
  // then post-filters the returned `{ row_id, row_data }` wrappers locally,
  // which is why `findById(<row_id>)` works in production at all — see #1624.)
  // Modelled as "ignored", not as "matches nothing": the latter would make the
  // row_id read path fail here for a reason production does not have.
  const matchesQueryFilter = (row, filter) => Object.entries(filter || {})
    .every(([k, v]) => {
      if (v === null || v === undefined) return true;
      if (k === 'row_id') return true;
      const actual = row.row_data[k];
      if (typeof actual === 'string' && typeof v === 'string') return actual.includes(v);
      return actual === v;
    });

  const calls = [];

  const client = {
    async post(url, body) {
      calls.push(['POST', url]);
      const q = url.match(/\/tables\/([^/]+)\/query$/);
      if (q) {
        const table = q[1];
        const data = rows
          .filter((r) => r.table === table && matchesQueryFilter(r, body?.filter))
          .map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } }));
        return { data: { data, total: data.length } };
      }
      const ins = url.match(/\/tables\/([^/]+)\/rows$/);
      if (ins) {
        seq += 1;
        const row_id = `8ec034e1-0000-4000-8000-${String(seq).padStart(12, '0')}`;
        const entry = { table: ins[1], row_id, row_data: { ...(body?.row_data || body) } };
        rows.push(entry);
        return { data: { row_id, row_data: { ...entry.row_data } } };
      }
      throw httpError(404, `Not found: ${url}`);
    },

    async get(url) {
      calls.push(['GET', url]);
      const addressed = rowIdOf(url);
      if (!addressed) throw httpError(404, `Not found: ${url}`);
      if (!UUID_RE.test(addressed.id)) {
        // What production actually answers — see the suite header.
        throw httpError(422, [{
          loc: ['path', 'row_id'], msg: 'value is not a valid uuid', type: 'type_error.uuid',
        }]);
      }
      const entry = rows.find((r) => r.row_id === addressed.id);
      if (!entry) throw httpError(404, 'Row not found');
      return { data: { row_id: entry.row_id, row_data: { ...entry.row_data } } };
    },

    async put(url, body) {
      calls.push(['PUT', url]);
      const addressed = rowIdOf(url);
      if (!addressed) throw httpError(404, `Not found: ${url}`);
      if (!UUID_RE.test(addressed.id)) {
        throw httpError(422, [{
          loc: ['path', 'row_id'], msg: 'value is not a valid uuid', type: 'type_error.uuid',
        }]);
      }
      const entry = rows.find((r) => r.row_id === addressed.id);
      if (!entry) throw httpError(404, 'Row not found');
      entry.row_data = { ...(body?.row_data || {}) };
      return { data: { row_id: entry.row_id, row_data: { ...entry.row_data } } };
    },

    async delete(url) {
      calls.push(['DELETE', url]);
      const addressed = rowIdOf(url);
      if (!addressed) throw httpError(404, `Not found: ${url}`);
      if (!UUID_RE.test(addressed.id)) {
        throw httpError(422, [{
          loc: ['path', 'row_id'], msg: 'value is not a valid uuid', type: 'type_error.uuid',
        }]);
      }
      const i = rows.findIndex((r) => r.row_id === addressed.id);
      if (i === -1) throw httpError(404, 'Row not found');
      rows.splice(i, 1);
      return { data: { deleted: true } };
    },
  };

  zerodbService.client = client;
  zerodbService.token = 'test-token';
  zerodbService.projectId = 'test-project';
  zerodbService.useLocalFallback = false;
  zerodbService.initialized = true;
  // No table bootstrapping over a fake transport.
  zerodbService.initialize = jest.fn().mockResolvedValue(true);
  zerodbService.createTable = jest.fn().mockResolvedValue(true);
  databaseAdapter.isInitialized = true;
  databaseAdapter.useZeroDB = true;

  return {
    byRowId: (id) => rows.find((r) => r.row_id === id),
    // Resolutions only: a successful write also appends an activity-log row.
    count: () => rows.filter((r) => r.row_data.resolutionId).length,
    calls,
    rowEndpointCalls: () => calls.filter(([, u]) => /\/rows\/[^/?]+$/.test(u)),
  };
}

const app = express();
app.use(express.json());
app.use('/api/v1/board-resolutions', resolutionRoutes);

const create = async (companyId, body = {}) => {
  const res = await request(app)
    .post('/api/v1/board-resolutions')
    .set('x-test-user', userOf(companyId))
    .send({ title: 'Approve option pool increase', resolutionType: 'ordinary', ...body });
  expect(res.status).toBe(201);
  return res.body;
};

describe('Issue #2175 — DELETE by business id over the real ZeroDB row endpoint', () => {
  let store;
  let created;

  beforeEach(async () => {
    jest.clearAllMocks();
    store = installTransport();
    created = await create(OWN);
  });

  it('reproduces the production row shape: a RES- business id that is not a UUID', () => {
    // The whole defect is that this id cannot appear in a `/rows/<id>` path.
    // If the fixture ever minted a UUID-shaped business id, every case below
    // would pass without proving anything.
    expect(created.resolutionId).toMatch(/^RES-[0-9A-F]{8}$/);
    expect(UUID_RE.test(created.resolutionId)).toBe(false);
    expect(UUID_RE.test(created.row_id)).toBe(true);
  });

  describe('the live symptom', () => {
    it('DELETE by resolutionId returns 200 and removes the row (was 500, row survived)', async () => {
      const res = await request(app)
        .delete(`/api/v1/board-resolutions/${created.resolutionId}`)
        .set('x-test-user', userOf(OWN));

      expect(res.status).toBe(200);
      expect(store.byRowId(created.row_id)).toBeUndefined();
      expect(store.count()).toBe(0);
    });

    it('DELETE by row_id still returns 200 and removes the row', async () => {
      const res = await request(app)
        .delete(`/api/v1/board-resolutions/${created.row_id}`)
        .set('x-test-user', userOf(OWN));

      expect(res.status).toBe(200);
      expect(store.byRowId(created.row_id)).toBeUndefined();
    });

    it('a 500 is never the answer — the two ids agree on the status code', async () => {
      const a = await create(OWN);
      const byBiz = await request(app)
        .delete(`/api/v1/board-resolutions/${a.resolutionId}`)
        .set('x-test-user', userOf(OWN));
      const b = await create(OWN);
      const byRow = await request(app)
        .delete(`/api/v1/board-resolutions/${b.row_id}`)
        .set('x-test-user', userOf(OWN));

      expect(byBiz.status).toBe(byRow.status);
      expect(byBiz.status).toBeLessThan(500);
    });
  });

  describe('no unvalidated id reaches the destructive row endpoint', () => {
    it('a resolvable business id never addresses /rows/<non-uuid> at all', async () => {
      await request(app)
        .delete(`/api/v1/board-resolutions/${created.resolutionId}`)
        .set('x-test-user', userOf(OWN));

      // The primary fix is ORDER, not error tolerance: resolve the id to a real
      // row_id BEFORE building a `/rows/<id>` URL. Tolerating the 422 alone
      // would make the delete work while still firing a malformed destructive
      // request at the store on every single business-id delete — so assert the
      // malformed request is not made, not merely that it is survived.
      const bad = store.rowEndpointCalls()
        .filter(([, url]) => !UUID_RE.test(url.split('/rows/')[1]));
      expect(bad).toEqual([]);
    });

    it('an UNRESOLVABLE non-uuid id degrades to a no-match, not a throw', async () => {
      // The raw-id fallback is kept UNCONDITIONALLY — gating it on the id's
      // SHAPE would mean guessing which strings are row ids, and a wrong guess
      // silently stops resolving an id that works today. So an id nothing
      // resolves DOES still reach the row endpoint and DOES still provoke the
      // 422. That is the case `isRowNotFound`'s new 422 arm exists for: the
      // transport error becomes "no such row" rather than escaping as a 500.
      //
      // Driven at the ADAPTER rather than through the route, because
      // `resolveOwnedBoardRecord` answers 404 for an unknown id before
      // `findByIdAndDelete` is ever called — so via HTTP this fallback is
      // unreachable, and asserting it there would prove nothing.
      await expect(databaseAdapter.findByIdAndDelete('BoardResolution', 'RES-NOSUCHID'))
        .resolves.toBeNull();

      expect(store.count()).toBe(1);

      // Confirm the premise rather than assuming it: the malformed request
      // really was made and really did 422, so this is not passing merely
      // because the call was skipped.
      const malformed = store.rowEndpointCalls()
        .filter(([, url]) => !UUID_RE.test(url.split('/rows/')[1]));
      expect(malformed.length).toBeGreaterThan(0);
    });
  });

  describe('guards are unchanged', () => {
    it('another company gets 403 by resolutionId, exactly as by row_id, and nothing is deleted', async () => {
      const byBiz = await request(app)
        .delete(`/api/v1/board-resolutions/${created.resolutionId}`)
        .set('x-test-user', userOf(OTHER));
      const byRow = await request(app)
        .delete(`/api/v1/board-resolutions/${created.row_id}`)
        .set('x-test-user', userOf(OTHER));

      expect(byBiz.status).toBe(403);
      expect(byRow.status).toBe(403);
      expect(byBiz.body).toEqual(byRow.body);
      expect(store.byRowId(created.row_id)).toBeDefined();
    });

    it('an unknown business id is 404, not 500', async () => {
      const res = await request(app)
        .delete('/api/v1/board-resolutions/RES-00000000')
        .set('x-test-user', userOf(OWN));

      expect(res.status).toBe(404);
      expect(store.count()).toBe(1);
    });

    it('a PREFIX of a real business id is 404 and deletes nothing', async () => {
      // ZeroDB substring-matches, so `RES-CCDF` finds the row whose
      // resolutionId is `RES-CCDF6BF2`. `_resolveById` re-checks exact
      // equality; this asserts the delete inherits that and does not remove a
      // row the caller only partially named.
      const res = await request(app)
        .delete(`/api/v1/board-resolutions/${created.resolutionId.slice(0, 8)}`)
        .set('x-test-user', userOf(OWN));

      expect(res.status).toBe(404);
      expect(store.byRowId(created.row_id)).toBeDefined();
    });

    it('an unknown UUID row_id is 404, not 500', async () => {
      const res = await request(app)
        .delete('/api/v1/board-resolutions/00000000-0000-4000-8000-000000000000')
        .set('x-test-user', userOf(OWN));

      expect(res.status).toBe(404);
      expect(store.count()).toBe(1);
    });
  });

  describe('the same hazard on the update path', () => {
    it('PUT by resolutionId does not fire a non-uuid row endpoint call either', async () => {
      // `findByIdAndUpdate` reaches `_updateRowByIdWithFilter` ->
      // `_readModifyWriteRow`, whose opening read tolerates a 404 (#953) but
      // NOT a 422 — so the same class of transport error escapes there.
      // Production PUT by resolutionId happens to work because the preceding
      // `{ _id: id }` query-path attempt is what matches, but that is
      // incidental; assert the malformed call is simply never made.
      const res = await request(app)
        .put(`/api/v1/board-resolutions/${created.resolutionId}`)
        .set('x-test-user', userOf(OWN))
        .send({ status: 'passed' });

      expect(res.status).toBe(200);
      expect(store.byRowId(created.row_id).row_data.status).toBe('passed');

      const bad = store.rowEndpointCalls()
        .filter(([, url]) => !UUID_RE.test(url.split('/rows/')[1]));
      expect(bad).toEqual([]);
    });
  });
});

describe('Issue #2175 — the adapter contract, model-agnostic', () => {
  // The route cases above prove BoardResolution. The issue notes the hazard is
  // generic to every model in `_businessIdField`, so these drive the adapter
  // directly: the fix must not be a BoardResolution special case.
  const MODELS = ['BoardResolution', 'Investor', 'MessageTrigger'];

  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installTransport();
  });

  it.each(MODELS)('findByIdAndDelete(%s, <business id>) deletes the row without a malformed call', async (modelName) => {
    const field = databaseAdapter._businessIdField(modelName);
    expect(typeof field).toBe('string');

    const bizId = `BIZ-2175-${modelName.toUpperCase()}`;
    const inserted = await databaseAdapter.create(modelName, {
      [field]: bizId,
      companyId: OWN,
      name: 'fixture',
    });
    const rowId = inserted.row_id || inserted._id;
    expect(UUID_RE.test(rowId)).toBe(true);

    const result = await databaseAdapter.findByIdAndDelete(modelName, bizId);

    expect(result).not.toBeNull();
    expect(store.byRowId(rowId)).toBeUndefined();

    const bad = store.rowEndpointCalls()
      .filter(([, url]) => !UUID_RE.test(url.split('/rows/')[1]));
    expect(bad).toEqual([]);
  });

  it('findByIdAndDelete returns null for an unknown business id rather than throwing', async () => {
    await expect(databaseAdapter.findByIdAndDelete('BoardResolution', 'RES-DEADBEEF'))
      .resolves.toBeNull();
  });

  it('findByIdAndDelete still refuses a falsy id (#818)', async () => {
    for (const id of [undefined, null, '']) {
      await expect(databaseAdapter.findByIdAndDelete('BoardResolution', id)).rejects.toThrow(/no id/);
    }
  });
});
