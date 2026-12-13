'use strict';

/**
 * Issue #1326 — #1082's queryFailed marker is dropped by every copy of the
 * unwrap-and-map idiom, so a failed query still reads as "no rows".
 *
 * WHY THE MARKER IS SO EASY TO LOSE
 *
 * #1082 tags a failed query's empty result with NON-ENUMERABLE `queryFailed`,
 * `error` and `tableName`. Non-enumerable was the right call — it keeps
 * `Array.isArray`, `.length`, spread, iteration and `JSON.stringify`
 * unchanged, which is what made the fix safe against ~150 call sites.
 *
 * But it also means the marker does not survive ANY operation that builds a
 * new container:
 *
 *     rows.map(...)      -> new array, unmarked
 *     rows.filter(...)   -> new array, unmarked
 *     { ...payload }     -> new object, marker gone
 *
 * #1320 had to add explicit propagation inside `databaseAdapter._findInZeroDB`
 * for exactly this reason. Every hand-rolled copy of that idiom has the same
 * hole. I hit it independently while building #979's read post-filter —
 * `_applyReadExactMatch` has to re-attach the marker after rebuilding the
 * wrapper — so this is a confirmed property of the design, not a theory.
 *
 * THE WORST CASE, AND IT IS A WRITE PATH
 *
 * `updateRows` and `deleteRows` call `queryTable` internally, then
 * `rows.filter(...)`. The filter returns a new array, so a 404 from that
 * internal query reaches
 *
 *     if (rows.length === 0) return { modified_count: 0, matched_count: 0 };
 *
 * A FAILED QUERY IS REPORTED AS A SUCCESSFUL NO-OP WRITE — two methods below
 * #1082's own fix, in the same file. A caller cannot distinguish "the filter
 * matched nothing" from "the table does not exist", and the second is a
 * configuration or migration fault that must not be swallowed.
 *
 * THE ASYMMETRY
 *
 * `ZeroDBModel.find()` is the base class for ~122 models — the second major
 * data-access path alongside `databaseAdapter` — and drops the marker
 * unconditionally. #1320's own reasoning was that "almost every controller
 * reaches ZeroDB through this adapter"; this is the other half of that
 * surface, and until now it behaved differently.
 *
 * STRUCTURALLY IMMUNE, DELIBERATELY UNCHANGED
 *
 * `databaseAdapter.findOne`/`findById` return `results[0] || null`, so a
 * marked empty array becomes `null` and the marker is discarded by design.
 * That is correct — a single-record miss is unambiguous — and it means the
 * whole findOne-consuming surface needs no change. Asserted below so nobody
 * "fixes" it later.
 */

jest.unmock('../../../services/zerodbService');
jest.unmock('../../../services/databaseAdapter');
jest.unmock('../../../models/base/ZeroDBModel');

const SERVICE = '../../../services/zerodbService';
const ADAPTER = '../../../services/databaseAdapter';
const MODEL_BASE = '../../../models/base/ZeroDBModel';
// Issue #1326: the helpers live in their OWN module, deliberately — see the
// note at the top of services/zerodbRowUnwrap.js. 108 test files mock
// zerodbService with hand-written factories, so a pure helper reached through
// it is absent in all of them.
const ROW_UNWRAP = '../../../services/zerodbRowUnwrap';

/** A 404 shaped exactly like ZeroDB's missing-table response. */
const tableNotFound = (table) => {
  const err = new Error('Request failed with status code 404');
  err.response = {
    status: 404,
    data: { detail: `Not found: /api/v1/projects/P/database/tables/${table}/query` },
  };
  return err;
};

/**
 * A service whose transport raises the real missing-table 404 for queries.
 * `rows` lets a test serve real data instead, to pin the happy path.
 */
const serviceFor = ({ fail = true, rows = [] } = {}) => {
  jest.resetModules();
  const svc = require(SERVICE);
  svc.useLocalFallback = false;
  svc.projectId = 'P';
  svc.initialized = true;

  const put = jest.fn(async () => ({ data: {} }));
  const del = jest.fn(async () => ({ data: {} }));

  svc.client = {
    post: jest.fn(async (url) => {
      if (fail) throw tableNotFound(url.split('/tables/')[1].split('/')[0]);
      return { data: { data: rows, total: rows.length } };
    }),
    get: jest.fn(async () => ({ data: rows[0] })),
    put,
    delete: del,
  };
  return { svc, put, del };
};

describe('#1326.1 — updateRows must not report a FAILED query as a no-op write', () => {
  it('surfaces the failure instead of returning modified_count: 0', async () => {
    // The worst case in the issue. Before: `{ modified_count: 0 }`, which a
    // controller checking `if (!result)` reads as a successful 200.
    const { svc, put } = serviceFor({ fail: true });

    await expect(
      svc.updateRows('nonexistent_table', {
        filter: { companyId: 'ainative-studio' },
        update: { status: 'x' },
      })
    ).rejects.toThrow(/TABLE_NOT_FOUND|does not exist|not found/i);

    // and nothing was written
    expect(put).not.toHaveBeenCalled();
  });

  it('names the table in the failure, so the cause is actionable', async () => {
    const { svc } = serviceFor({ fail: true });

    await expect(
      svc.updateRows('api_key', { filter: { keyHash: 'h' }, update: { revoked: true } })
    ).rejects.toThrow(/api_key/);
  });

  it('still returns modified_count: 0 for a REAL empty match', async () => {
    // The distinction that matters: a genuine no-match must stay a quiet zero.
    // Failing on both would be the #1007 trap — an over-eager failure is its
    // own outage.
    const { svc, put } = serviceFor({ fail: false, rows: [] });

    const out = await svc.updateRows('things', {
      filter: { companyId: 'ainative-studio' },
      update: { status: 'x' },
    });

    expect(out).toEqual({ modified_count: 0, matched_count: 0 });
    expect(put).not.toHaveBeenCalled();
  });

  it('still updates a matching row normally', async () => {
    const { svc, put } = serviceFor({
      fail: false,
      rows: [{ row_id: 'r1', row_data: { companyId: 'ainative-studio', status: 'old' } }],
    });

    const out = await svc.updateRows('things', {
      filter: { companyId: 'ainative-studio' },
      update: { status: 'new' },
    });

    expect(out.modified_count).toBe(1);
    expect(put).toHaveBeenCalled();
  });
});

describe('#1326.2 — deleteRows must not report a FAILED query as deleting nothing', () => {
  it('surfaces the failure instead of returning deleted_count: 0', async () => {
    const { svc, del } = serviceFor({ fail: true });

    await expect(
      svc.deleteRows('nonexistent_table', { filter: { companyId: 'ainative-studio' } })
    ).rejects.toThrow(/TABLE_NOT_FOUND|does not exist|not found/i);

    expect(del).not.toHaveBeenCalled();
  });

  it('still returns deleted_count: 0 for a REAL empty match', async () => {
    const { svc, del } = serviceFor({ fail: false, rows: [] });

    const out = await svc.deleteRows('things', { filter: { companyId: 'ainative-studio' } });

    expect(out).toEqual({ deleted_count: 0 });
    expect(del).not.toHaveBeenCalled();
  });

  it('still deletes a matching row normally', async () => {
    const { svc, del } = serviceFor({
      fail: false,
      rows: [{ row_id: 'r1', row_data: { companyId: 'ainative-studio' } }],
    });

    const out = await svc.deleteRows('things', { filter: { companyId: 'ainative-studio' } });

    expect(out.deleted_count).toBe(1);
    expect(del).toHaveBeenCalled();
  });
});

describe('#1326.3 — ZeroDBModel.find propagates the marker, like _findInZeroDB', () => {
  const model = (svc, table = 'things') => {
    const { ZeroDBModel } = require(MODEL_BASE);
    const m = new ZeroDBModel(table, {});
    m._initialized = true;
    expect(require(SERVICE)).toBe(svc);
    return m;
  };

  it('a missing table returns a MARKED empty array, not a bare one', async () => {
    // The 122-model path. Previously identical to "this table has no rows".
    const { svc } = serviceFor({ fail: true });
    const Thing = model(svc);

    const rows = await Thing.find({ companyId: 'ainative-studio' });

    expect(rows).toEqual([]);
    expect(rows.queryFailed).toBe(true);
    expect(rows.error).toBe('TABLE_NOT_FOUND');
  });

  it('the marker is still NON-enumerable, so no caller is changed by it', async () => {
    // The property that made #1082 safe against ~150 call sites, preserved
    // here: nothing serialises the marker into an API response or a row.
    const { svc } = serviceFor({ fail: true });
    const Thing = model(svc);

    const rows = await Thing.find({});

    expect(Object.keys(rows)).toEqual([]);
    expect(JSON.stringify(rows)).toBe('[]');
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBe(0);
  });

  it('a genuinely empty table returns an UNMARKED empty array', async () => {
    const { svc } = serviceFor({ fail: false, rows: [] });
    const Thing = model(svc);

    const rows = await Thing.find({});

    expect(rows).toEqual([]);
    expect(rows.queryFailed).toBeUndefined();
  });

  it('real rows are unwrapped exactly as before', async () => {
    const { svc } = serviceFor({
      fail: false,
      rows: [{ row_id: 'r1', row_data: { name: 'a' } }],
    });
    const Thing = model(svc);

    const rows = await Thing.find({});

    expect(rows).toEqual([{ name: 'a', row_id: 'r1' }]);
    expect(rows.queryFailed).toBeUndefined();
  });

  it('assertRealQuery can now be used on a model read', async () => {
    // The point of propagating it: a caller whose CONCLUSION depends on the
    // count being real can finally tell the two cases apart.
    const { svc } = serviceFor({ fail: true });
    const Thing = model(svc, 'api_keys');

    const rows = await Thing.find({});

    expect(() => svc.assertRealQuery(rows, 'api_keys')).toThrow(/api_keys/);
  });
});

describe('#1326.4 — one shared unwrap helper, so the ~14 copies cannot drift', () => {
  /**
   * Step 3 of the issue, and the only part that keeps this fixed. A 15-site
   * copy-paste drifts — that is #984 and #1007/#1008 and #972 all over again.
   */
  it('the unwrap helper lives in a module tests do not mock', () => {
    jest.resetModules();

    expect(typeof require(ROW_UNWRAP).unwrapRows).toBe('function');
    // and zerodbService re-exports it for convenience
    expect(typeof require(SERVICE).unwrapRows).toBe('function');
  });

  it('the helper module is NOT reached through zerodbService by production code', () => {
    // The lesson that cost 4 controller suites: `zerodbService.unwrapRows is
    // not a function` in every suite with its own inline jest.mock factory,
    // and there is no central fix for that — each factory is a closed object
    // literal. A pure function production code shares must not sit behind a
    // module tests routinely mock. Pinned so it is not "tidied" back.
    const fs = require('fs');
    const path = require('path');
    const read = (p) => fs.readFileSync(path.join(__dirname, '../../../', p), 'utf8');

    for (const file of [
      'models/base/ZeroDBModel.js',
      'controllers/apiKeyController.js',
      'controllers/accessPolicyController.js',
      'controllers/accessGroupController.js',
      'controllers/Company.js',
      'controllers/messageController.js',
    ]) {
      const src = read(file);
      expect(src).toMatch(/require\(.*zerodbRowUnwrap.*\)/);
      expect(src).not.toMatch(/zerodbService\.unwrapRows/);
    }
  });

  it('unwrapRows flattens row_data and preserves row_id', () => {
    const svc = require(ROW_UNWRAP);

    const out = svc.unwrapRows({ data: [{ row_id: 'r1', row_data: { a: 1 } }] });

    expect(out).toEqual([{ a: 1, row_id: 'r1' }]);
  });

  it('unwrapRows carries the marker across the map', () => {
    const svc = require(ROW_UNWRAP);
    const marked = svc.markRowsFailed([], 'TABLE_NOT_FOUND', 'api_keys');

    const out = svc.unwrapRows(marked, 'api_keys');

    expect(out.queryFailed).toBe(true);
    expect(out.error).toBe('TABLE_NOT_FOUND');
    expect(out.tableName).toBe('api_keys');
  });

  it('unwrapRows reads a marker on the WRAPPER as well as on the array', () => {
    // queryTable returns `{ data, total }` on success and a marked bare array
    // on failure, and _applyReadExactMatch (#979) can re-mark the wrapper. The
    // helper has to handle both placements or it silently misses one.
    const svc = require(ROW_UNWRAP);
    const wrapper = { data: [] };
    Object.defineProperty(wrapper, 'queryFailed', { value: true, enumerable: false });
    Object.defineProperty(wrapper, 'error', { value: 'TABLE_NOT_FOUND', enumerable: false });

    const out = svc.unwrapRows(wrapper, 'things');

    expect(out.queryFailed).toBe(true);
  });

  it('idFields reproduces the consolidated callers\' id shapes EXACTLY', () => {
    // The consolidation is only safe if the shared helper is byte-equivalent
    // to the copies it replaces, because those ids are in API responses.
    //
    // The subtle one, and a real bug in my first version: the originals wrote
    //     _id: item.row_id || item.row_data._id || item.row_data.id
    // so a row with NO row_id and only an `id` still gets an `_id`. Checking
    // only row_data[field] left it undefined. Caught by diffing the two
    // implementations on that exact input, not by reading them.
    const svc = require(ROW_UNWRAP);

    // accessPolicy / accessGroup / Company: id and _id, row_id preferred
    expect(svc.unwrapRows(
      { data: [{ row_id: 'R1', row_data: { name: 'a', id: 'APP-1', _id: 'X' } }] },
      undefined, { idFields: ['id', '_id'] }
    )).toEqual([{ name: 'a', id: 'R1', _id: 'R1', row_id: 'R1' }]);

    // the no-row_id case that exposed the bug
    expect(svc.unwrapRows(
      { data: [{ row_id: undefined, row_data: { name: 'b', id: 'APP-2' } }] },
      undefined, { idFields: ['id', '_id'] }
    )).toEqual([{ name: 'b', id: 'APP-2', _id: 'APP-2', row_id: undefined }]);

    // messageController deliberately PREFERS the application-level id
    expect(svc.unwrapRows(
      { data: [{ row_id: 'R9', row_data: { id: 'MSG-1', body: 'hi' } }] },
      undefined, { idFields: ['id'], preferRowDataId: true }
    )).toEqual([{ id: 'MSG-1', body: 'hi', row_id: 'R9' }]);
  });

  it('idFields still propagates the marker', () => {
    const svc = require(ROW_UNWRAP);
    const marked = svc.markRowsFailed([], 'TABLE_NOT_FOUND', 'access_policies');

    const out = svc.unwrapRows(marked, 'access_policies', { idFields: ['id', '_id'] });

    expect(out.queryFailed).toBe(true);
  });

  it('unwrapRows leaves a healthy result unmarked', () => {
    const svc = require(ROW_UNWRAP);

    const out = svc.unwrapRows({ data: [{ row_id: 'r', row_data: { x: 1 } }], total: 1 });

    expect(out.queryFailed).toBeUndefined();
  });

  it('unwrapRows tolerates a bare array, null and undefined', () => {
    const svc = require(ROW_UNWRAP);

    expect(svc.unwrapRows([{ row_id: 'r', row_data: { x: 1 } }])).toEqual([{ x: 1, row_id: 'r' }]);
    expect(svc.unwrapRows(null)).toEqual([]);
    expect(svc.unwrapRows(undefined)).toEqual([]);
  });

  it('the hand-rolled copies are gone from the highest-impact sites', () => {
    // apiKeyController is called out specifically by the issue: its `unwrap()`
    // over `api_keys` feeds `existing.length >= MAX_KEYS_PER_USER`, so a 404
    // there evaluates false — a false clean result on the very table whose
    // ambiguous count motivated #1082.
    const fs = require('fs');
    const path = require('path');
    const read = (p) => fs.readFileSync(path.join(__dirname, '../../../', p), 'utf8');

    for (const file of [
      'controllers/apiKeyController.js',
      'models/base/ZeroDBModel.js',
    ]) {
      expect(read(file)).toMatch(/unwrapRows|markRowsFailed|queryFailed/);
    }
  });
});

describe('#1326 — findOne/findById stay structurally immune, deliberately', () => {
  it('findOne returns null for a missing table, discarding the marker by design', async () => {
    // A single-record miss is unambiguous, so there is nothing to
    // disambiguate. Asserted so nobody "propagates" a marker onto null later
    // and breaks every `if (!found)` in the codebase.
    const { svc } = serviceFor({ fail: true });
    const adapter = require(ADAPTER);
    adapter._ensureInitialized = async () => {};
    expect(require(SERVICE)).toBe(svc);

    const found = await adapter.findOne('Stakeholder', { name: 'x' });

    expect(found).toBeNull();
  });
});
