'use strict';

/**
 * Issue #2221 — a partial share-class UPDATE must MERGE into the existing
 * row_data, never REPLACE it.
 *
 * THE PRODUCTION INCIDENT
 *
 * Setting a single field (votesPerShare) on a share_classes row issued a
 * ZeroDB row PUT of `{ row_data: { votesPerShare, updatedAt } }`. ZeroDB's row
 * PUT REPLACES row_data wholesale (there is no server-side merge), so every
 * unspecified field — name, companyId, classType, authorizedShares, parValue —
 * was wiped. The two ainative-studio share classes survived as rows but lost
 * `companyId`, so `/share-classes` (which queries by companyId) returned 0 and
 * showed empty: the #1104-class reachability failure, caused by an update
 * rather than a missing insert.
 *
 * WHY THIS TEST DRIVES THE REAL PATH OVER A FAITHFUL TRANSPORT
 *
 * The controller's update is `databaseAdapter.findByIdAndUpdate('ShareClass',
 * rowId, updateBody, { new: true })`. The replace-vs-merge decision does NOT
 * live in the controller — it lives in `zerodbService.updateRows`, reached
 * through `databaseAdapter._updateInZeroDB`. So the only test that can prove
 * the fix exercises the REAL adapter and the REAL service, with only the HTTP
 * transport (`svc.client`) stubbed.
 *
 * The stub models ZeroDB honestly: a row PUT stores `body.row_data` WHOLESALE
 * (no merge). Any code path that forwards a partial row_data straight to the
 * PUT therefore wipes the row in this harness exactly as it did in production.
 * Asserting on the STORED ROW — not on the return value — is the whole point:
 * the return value (`modified_count: 1`) is identical whether the row was
 * merged or wiped, so a test that only inspects the result passes against the
 * broken code (the #972/#818 lesson).
 */

jest.unmock('../../services/zerodbService');
jest.unmock('../../services/databaseAdapter');

const SERVICE = '../../services/zerodbService';
const ADAPTER = '../../services/databaseAdapter';

/**
 * Real zerodbService + real databaseAdapter, with an in-memory HTTP transport.
 *
 *  - get  /rows/:id        -> the stored row (what _readModifyWriteRow reads)
 *  - put  /rows/:id        -> REPLACES the stored row_data wholesale (ZeroDB's
 *                             real semantics; the trap under test)
 *  - post /.../query       -> substring match, ZeroDB-style, over row_data and
 *                             the top-level row_id column (so _resolveById's
 *                             `{ row_id }` leg and the post-update re-read work)
 */
const adapterWithRows = (rows) => {
  jest.resetModules();
  const svc = require(SERVICE);
  svc.useLocalFallback = false;
  svc.projectId = 'P';
  svc.initialized = true;

  const store = new Map(
    rows.map((r) => [r.row_id, JSON.parse(JSON.stringify(r))])
  );

  const matchesSubstring = (row, filter) =>
    Object.entries(filter).every(([k, v]) => {
      if (v === null || v === undefined) return true;
      if (v && typeof v === 'object') return true; // operators: leave to post-filter
      const rv = row.row_data[k] !== undefined ? row.row_data[k] : row[k];
      return rv !== undefined && rv !== null && String(rv).includes(String(v));
    });

  svc.client = {
    get: jest.fn(async (url) => {
      const id = url.split('/rows/')[1];
      if (!store.has(id)) {
        const err = new Error('Request failed with status code 404');
        err.response = { status: 404, data: { detail: 'Not found' } };
        throw err;
      }
      return { data: store.get(id) };
    }),
    // ZeroDB REPLACES row_data on PUT — model it exactly so.
    put: jest.fn(async (url, body) => {
      const id = url.split('/rows/')[1];
      store.set(id, { row_id: id, row_data: body.row_data });
      return { data: store.get(id) };
    }),
    post: jest.fn(async (url, body) => {
      const filter = body.filter || {};
      const matched = [...store.values()].filter((r) => matchesSubstring(r, filter));
      return { data: { data: matched.slice(0, body.limit || 100), total: matched.length } };
    }),
    delete: jest.fn(),
  };

  const adapter = require(ADAPTER);
  adapter._ensureInitialized = async () => {};

  svc.__row = (id) => store.get(id) && store.get(id).row_data;
  return { adapter, svc };
};

/**
 * The exact shape of the two ainative-studio rows that were damaged live: a
 * full field set, including the tenant key whose loss orphaned them.
 */
const CLASS_B = {
  row_id: 'sc-class-b',
  row_data: {
    shareClassId: 'SC-CLASS-B',
    name: 'Class B Founder Super-Voting',
    companyId: 'ainative-studio',
    classType: 'COMMON',
    authorizedShares: 5000000,
    parValue: 0.0001,
    votesPerShare: 10,
  },
};

describe('#2221 — a single-field share-class update merges and preserves every other field', () => {
  it('setting ONLY votesPerShare changes that field and WIPES NOTHING', async () => {
    const { adapter, svc } = adapterWithRows([CLASS_B]);

    // The controller's exact call: a partial update by the row's internal id.
    const updated = await adapter.findByIdAndUpdate(
      'ShareClass',
      'sc-class-b',
      { votesPerShare: 1, updatedAt: '2026-12-05T00:00:00.000Z' },
      { new: true }
    );

    const stored = svc.__row('sc-class-b');

    // The one field that changed.
    expect(stored.votesPerShare).toBe(1);
    expect(stored.updatedAt).toBe('2026-12-05T00:00:00.000Z');

    // The tenant key whose loss caused the outage — asserted first and loudest.
    expect(stored.companyId).toBe('ainative-studio');

    // Every other field the PUT did not mention must survive untouched.
    expect(stored.name).toBe('Class B Founder Super-Voting');
    expect(stored.classType).toBe('COMMON');
    expect(stored.authorizedShares).toBe(5000000);
    expect(stored.parValue).toBe(0.0001);
    expect(stored.shareClassId).toBe('SC-CLASS-B');

    // And the row the caller gets back reflects the merged row, not the patch.
    expect(updated).toMatchObject({
      name: 'Class B Founder Super-Voting',
      companyId: 'ainative-studio',
      classType: 'COMMON',
      authorizedShares: 5000000,
      votesPerShare: 1,
    });
  });

  it('a row stays queryable by companyId after a single-field update', async () => {
    // The user-visible symptom was the empty /share-classes page: the orphaned
    // row was invisible to the tenant-scoped query. Prove the row is still
    // reachable by companyId once a partial update has run.
    const { adapter } = adapterWithRows([CLASS_B]);

    await adapter.findByIdAndUpdate(
      'ShareClass',
      'sc-class-b',
      { votesPerShare: 1 },
      { new: true }
    );

    const byTenant = await adapter.find('ShareClass', { companyId: 'ainative-studio' });
    expect(byTenant).toHaveLength(1);
    expect(byTenant[0].name).toBe('Class B Founder Super-Voting');
  });
});
