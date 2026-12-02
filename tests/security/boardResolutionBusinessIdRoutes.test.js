'use strict';

/**
 * Issue #2173 — every /board-resolutions/:id route 404'd on the resolution's
 * own `resolutionId` in production.
 *
 * Measured live (backend main 69f3b106): POST /board-resolutions answered 201
 * with `resolutionId: "RES-9865D0EF"` and a distinct `row_id`; then
 * GET /board-resolutions/RES-9865D0EF and POST .../RES-9865D0EF/vote both
 * answered 404 "Resolution not found", while GET by the row_id answered 200.
 * opencap-frontend's CastVoteModal (#438) votes by `resolutionId`, so every
 * vote cast from the UI failed.
 *
 * The cause: the routes resolve `:id` through databaseAdapter.findById /
 * findByIdAndUpdate / findByIdAndDelete, whose `_resolveById` only reaches a
 * business id when the model is in `_businessIdField`'s map — and
 * BoardResolution was not. The vote handler's own comment claimed the lookup
 * accepted the business id; it did not.
 *
 * WHY THIS SUITE DOES NOT MOCK THE ADAPTER
 *
 * tests/security/boardResolutionVoteEndpoint.test.js mocks
 * `databaseAdapter.findById` wholesale, so it returned the fixture for ANY id
 * and could never notice that the real lookup misses a RES- id. Here only the
 * ZeroDB transport is faked; the real router, real guards, real adapter and
 * real model run, against rows stored in the shape production stores them
 * (`row_id` assigned by the store, `resolutionId` minted by the route, the two
 * never equal, no `_id`).
 *
 * The store reproduces ZeroDB's SUBSTRING matching on string filters, because
 * that is what makes an unscoped `{ resolutionId }` write dangerous (see the
 * cross-tenant vote case at the bottom).
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.AINATIVE_API_TOKEN = process.env.AINATIVE_API_TOKEN || 'test-token';
process.env.ZERODB_API_KEY = process.env.ZERODB_API_KEY || 'test-token';

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn().mockResolvedValue(true),
  isInitialized: jest.fn(() => true),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  markQueryFailed: jest.fn(),
  client: { put: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project',
}));

// Identity comes from a header so each request can act as a different tenant;
// the guards under test (requireBoardScope, assertCompanyOwnership) run for real.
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
const resolutionRoutes = require('../../routes/v1/boardResolutionRoutes');

const OWN = 'company-own-2173';
const OTHER = 'company-other-2173';

const userOf = (companyId, userId = 'u-director-1') => JSON.stringify({
  userId, id: userId, role: 'founder', companyId,
});

function installStore() {
  let rows = [];
  let next = 0;

  // ZeroDB substring-matches string fields; row_id is the store's own key.
  const matches = (r, filter) => Object.entries(filter).every(([k, v]) => {
    if (k === 'row_id') return r.row_id === v;
    const actual = r.row_data[k];
    if (typeof actual === 'string' && typeof v === 'string') return actual.includes(v);
    return actual === v;
  });
  const out = (r) => ({ row_id: r.row_id, row_data: { ...r.row_data } });

  zerodbService.insertRow.mockImplementation(async (table, doc) => {
    next += 1;
    const row_id = `8ec034e1-0000-4000-8000-${String(next).padStart(12, '0')}`;
    const entry = { table, row_id, row_data: { ...doc } };
    rows.push(entry);
    return { data: [out(entry)] };
  });
  zerodbService.queryTable.mockImplementation(async (table, { filter = {} } = {}) => ({
    data: rows.filter((r) => r.table === table && matches(r, filter)).map(out),
  }));
  zerodbService.updateRows.mockImplementation(async (table, { filter = {}, update = {} } = {}) => {
    const set = update.$set || update;
    let n = 0;
    for (const r of rows) {
      if (r.table === table && matches(r, filter)) {
        r.row_data = { ...r.row_data, ...set };
        n += 1;
      }
    }
    return { modified_count: n, matched_count: n };
  });
  zerodbService.deleteRows.mockImplementation(async (table, { filter = {} } = {}) => {
    const before = rows.length;
    rows = rows.filter((r) => !(r.table === table && matches(r, filter)));
    return { deleted_count: before - rows.length };
  });
  zerodbService.client.put.mockImplementation(async (url, { row_data }) => {
    const entry = rows.find((r) => r.row_id === url.split('/rows/')[1]);
    if (entry) entry.row_data = { ...row_data };
    return { data: { row_data } };
  });

  return {
    byRowId: (id) => rows.find((r) => r.row_id === id),
    count: () => rows.length,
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

describe('Issue #2173 — /board-resolutions/:id resolves the resolutionId it hands out', () => {
  let store;
  let created;

  beforeEach(async () => {
    jest.clearAllMocks();
    store = installStore();
    created = await create(OWN);
  });

  it('stores the production shape: a minted resolutionId distinct from row_id', () => {
    // If these ever coincided the suite below would pass without proving
    // anything — the gap between them IS the bug.
    expect(created.resolutionId).toMatch(/^RES-[0-9A-F]{8}$/);
    expect(created.row_id).toBeTruthy();
    expect(created.resolutionId).not.toBe(created.row_id);
    expect(created._id).toBeUndefined();
  });

  describe('GET /:id', () => {
    it('resolves by resolutionId (404 in production before the fix)', async () => {
      const res = await request(app)
        .get(`/api/v1/board-resolutions/${created.resolutionId}`)
        .set('x-test-user', userOf(OWN));
      expect(res.status).toBe(200);
      expect(res.body.row_id).toBe(created.row_id);
    });

    it('still resolves by row_id', async () => {
      const res = await request(app)
        .get(`/api/v1/board-resolutions/${created.row_id}`)
        .set('x-test-user', userOf(OWN));
      expect(res.status).toBe(200);
      expect(res.body.resolutionId).toBe(created.resolutionId);
    });

    it('refuses another company by resolutionId exactly as it does by row_id', async () => {
      const byRow = await request(app)
        .get(`/api/v1/board-resolutions/${created.row_id}`)
        .set('x-test-user', userOf(OTHER));
      const byBiz = await request(app)
        .get(`/api/v1/board-resolutions/${created.resolutionId}`)
        .set('x-test-user', userOf(OTHER));
      expect(byRow.status).toBe(403);
      expect(byBiz.status).toBe(byRow.status);
      expect(byBiz.body).toEqual(byRow.body);
    });

    it('404s an unknown resolutionId and a partial one', async () => {
      for (const id of ['RES-00000000', created.resolutionId.slice(0, 6)]) {
        const res = await request(app)
          .get(`/api/v1/board-resolutions/${id}`)
          .set('x-test-user', userOf(OWN));
        expect(res.status).toBe(404);
      }
    });
  });

  describe('POST /:id/vote', () => {
    it('records a vote by resolutionId — the id CastVoteModal sends', async () => {
      const res = await request(app)
        .post(`/api/v1/board-resolutions/${created.resolutionId}/vote`)
        .set('x-test-user', userOf(OWN))
        .send({ vote: 'for' });
      expect(res.status).toBe(200);
      expect(res.body.votesFor).toBe(1);
      expect(store.byRowId(created.row_id).row_data.votesFor).toBe(1);
      expect(store.byRowId(created.row_id).row_data.votes).toEqual([
        expect.objectContaining({ voterId: 'u-director-1', vote: 'for' }),
      ]);
    });

    it('still records a vote by row_id', async () => {
      const res = await request(app)
        .post(`/api/v1/board-resolutions/${created.row_id}/vote`)
        .set('x-test-user', userOf(OWN))
        .send({ vote: 'against' });
      expect(res.status).toBe(200);
      expect(res.body.votesAgainst).toBe(1);
    });

    it('refuses another company by resolutionId and writes nothing', async () => {
      const res = await request(app)
        .post(`/api/v1/board-resolutions/${created.resolutionId}/vote`)
        .set('x-test-user', userOf(OTHER, 'u-intruder'))
        .send({ vote: 'for' });
      expect(res.status).toBe(403);
      expect(store.byRowId(created.row_id).row_data.votesFor).toBe(0);
    });

    it('never lands a vote on another company\'s row whose resolutionId the caller\'s id is a substring of', async () => {
      // POST honours a client-supplied resolutionId, and ZeroDB substring-
      // matches. The caller owns `RES-1`; the other company owns
      // `RES-1ABCDEF0`, created FIRST so an unscoped `{ resolutionId: 'RES-1' }`
      // filter finds it first. The ownership check passes on the caller's own
      // row, so only the write's own filter stands between the vote and the
      // other company's governance record.
      store = installStore();
      const victim = await create(OTHER, { resolutionId: 'RES-1ABCDEF0' });
      const mine = await create(OWN, { resolutionId: 'RES-1' });

      const res = await request(app)
        .post(`/api/v1/board-resolutions/${mine.row_id}/vote`)
        .set('x-test-user', userOf(OWN))
        .send({ vote: 'for' });

      expect(store.byRowId(victim.row_id).row_data.votesFor).toBe(0);
      expect(store.byRowId(victim.row_id).row_data.votes || []).toEqual([]);
      if (res.status === 200) {
        expect(res.body.row_id).toBe(mine.row_id);
        expect(res.body.companyId).toBe(OWN);
      }
    });
  });

  describe('PUT /:id', () => {
    it('updates by resolutionId', async () => {
      const res = await request(app)
        .put(`/api/v1/board-resolutions/${created.resolutionId}`)
        .set('x-test-user', userOf(OWN))
        .send({ status: 'passed' });
      expect(res.status).toBe(200);
      expect(store.byRowId(created.row_id).row_data.status).toBe('passed');
    });

    it('refuses another company by resolutionId and writes nothing', async () => {
      const res = await request(app)
        .put(`/api/v1/board-resolutions/${created.resolutionId}`)
        .set('x-test-user', userOf(OTHER))
        .send({ status: 'failed' });
      expect(res.status).toBe(403);
      expect(store.byRowId(created.row_id).row_data.status).toBe('pending');
    });
  });

  describe('DELETE /:id', () => {
    it('refuses another company by resolutionId and deletes nothing', async () => {
      const res = await request(app)
        .delete(`/api/v1/board-resolutions/${created.resolutionId}`)
        .set('x-test-user', userOf(OTHER));
      expect(res.status).toBe(403);
      expect(store.byRowId(created.row_id)).toBeDefined();
    });

    it('deletes by resolutionId', async () => {
      const res = await request(app)
        .delete(`/api/v1/board-resolutions/${created.resolutionId}`)
        .set('x-test-user', userOf(OWN));
      expect(res.status).toBe(200);
      expect(store.byRowId(created.row_id)).toBeUndefined();
    });
  });
});
