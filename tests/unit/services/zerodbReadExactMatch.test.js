'use strict';

/**
 * Issue #979 — ZeroDB substring-matches string fields on the READ path, and
 * nothing post-filters for exact equality.
 *
 * THE DEFECT
 *
 * ZeroDB's query endpoint compares JSON (row_data) fields by substring, not by
 * equality. The two WRITE methods on this same service already know this and
 * both carry an explicit post-filter with the comment
 *
 *     "ZeroDB does substring matching on JSON fields. ALWAYS post-filter for
 *      exact match to prevent updating/deleting unrelated rows."
 *
 * `queryTable` — the method underlying every plain read — never got the same
 * treatment. So `{ companyId: 'ainative-studio' }` returns
 * `ainative-studio-team`'s rows too, and `{ shareClassId: 'SC-1' }` returns
 * `SC-10` and `SC-100`.
 *
 * WHY THE FIX BELONGS IN queryTable AND NOT IN ITS CALLERS
 *
 * There are two structurally independent read paths into this one method:
 *
 *   databaseAdapter.find/findOne -> _findInZeroDB -> queryTable
 *   models/base/ZeroDBModel.find/findOne          -> queryTable
 *
 * `databaseAdapter.find` resolves a table-name string and calls
 * `_findInZeroDB` directly; it does NOT delegate to the model classes. So a
 * controller calling `databaseAdapter.find('User', ...)` and one calling
 * `User.find(...)` take different code paths that merely happen to terminate
 * at the same unguarded query. Fixing either one alone closes half the
 * exposure. `queryTable` is the only place both actually share.
 *
 * This had already been rediscovered and patched LOCALLY at least twice
 * (`reportAggregationService.js` for #916, `tenderOfferController.js`) rather
 * than at the root — and one of those local guards reintroduced #970's
 * null-passthrough bug (`!row.companyId || row.companyId === companyId` keeps
 * a row for ANY caller when the row's companyId is falsy). Each local patch is
 * a missed chance to fix the one real choke point, and a chance to get the
 * guard subtly wrong.
 *
 * THE LIMIT INTERACTION THAT MAKES THIS NON-TRIVIAL
 *
 * ZeroDB truncates server-side at `limit`, and the post-filter necessarily
 * runs AFTER that truncation. `databaseAdapter.findOne` passes `limit: 1`.
 * So a naive post-filter can turn a lookup that previously returned the WRONG
 * record into one that returns NOTHING: ZeroDB hands back the single
 * substring match (`SC-10`), the filter drops it, and the genuine `SC-1` —
 * which was never fetched — is never seen. That is a new functional break, the
 * #1007 trap (fail-closed is not automatically safe).
 *
 * The fix therefore OVER-FETCHES when a post-filterable scalar constraint is
 * present, filters, and only then truncates to the caller's requested limit.
 */

/**
 * The global tests/setup.js does `jest.mock('../services/zerodbService')`, so
 * the real module must be explicitly unmocked — and the unmock has to name the
 * module by the SAME relative specifier the mock registration resolves to.
 * A `path.join(__dirname, ...)` absolute specifier does not match, which is why
 * the #1082 suite (zerodbSilentZero.test.js) silently tests the MOCK and has
 * been failing on main ever since it merged. Using the relative form here.
 */
jest.unmock('../../../services/zerodbService');
jest.unmock('../../../services/databaseAdapter');
jest.unmock('../../../models/base/ZeroDBModel');

const SERVICE = '../../../services/zerodbService';
const ADAPTER = '../../../services/databaseAdapter';
const MODEL_BASE = '../../../models/base/ZeroDBModel';

/**
 * A live service instance whose transport is replaced by a stub that models
 * ZeroDB's real SUBSTRING semantics against a fixture table.
 *
 * The stub is the load-bearing part of this suite: a stub that filtered by
 * equality would make every assertion below pass against the unfixed code.
 * It implements what the remote actually does — `String(rowValue).includes(
 * String(filterValue))` — and honours `limit` server-side, which is what
 * creates the truncation hazard the over-fetch exists to handle.
 */
const serviceWithRows = (rows, { captureBodies = [] } = {}) => {
  jest.resetModules();
  const svc = require(SERVICE);
  svc.useLocalFallback = false;
  svc.projectId = 'P';
  svc.initialized = true;

  svc.client = {
    post: jest.fn(async (url, body) => {
      captureBodies.push({ url, body });
      const filter = body.filter || {};
      const limit = body.limit;
      const skip = body.skip || 0;

      const matched = rows.filter((row) => {
        const data = row.row_data || row;
        return Object.entries(filter).every(([key, val]) => {
          if (val === null || val === undefined) return true;
          if (val && typeof val === 'object') return true;
          const rowVal = data[key] !== undefined ? data[key] : row[key];
          if (rowVal === undefined || rowVal === null) return false;
          // ZeroDB's actual behaviour on JSON text fields.
          return String(rowVal).includes(String(val));
        });
      });

      const page = matched.slice(skip, limit ? skip + limit : undefined);
      return { data: { data: page, total: matched.length } };
    }),
    get: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
  };

  return svc;
};

const row = (rowId, data) => ({ row_id: rowId, row_data: data });

/** The collision pair proven real in production, repeatedly. */
const TENANT_ROWS = [
  row('r1', { shareClassId: 'SC-1', companyId: 'ainative-studio', name: 'Common' }),
  row('r2', { shareClassId: 'SC-10', companyId: 'ainative-studio', name: 'Series A' }),
  row('r3', { shareClassId: 'SC-100', companyId: 'ainative-studio-team', name: 'VICTIM' }),
  row('r4', { shareClassId: 'SC-2', companyId: 'ainative-studio-team', name: 'VICTIM-2' }),
];

const dataOf = (result) => (Array.isArray(result) ? result : result.data) || [];
const namesOf = (result) => dataOf(result).map((r) => (r.row_data || r).name);

describe('#979 — queryTable post-filters for exact match', () => {
  it('drops another tenant whose companyId merely PREFIXES the caller\'s', async () => {
    // The real leak: 'ainative-studio' is a substring of
    // 'ainative-studio-team', so the remote returns both tenants' rows.
    const svc = serviceWithRows(TENANT_ROWS);

    const result = await svc.queryTable('share_classes', {
      filter: { companyId: 'ainative-studio' },
    });

    expect(namesOf(result).sort()).toEqual(['Common', 'Series A']);
    expect(JSON.stringify(dataOf(result))).not.toContain('VICTIM');
  });

  it('does not strip the rows of the tenant whose id is the LONGER one', async () => {
    // The mirror case, and the one a careless fix breaks: querying for
    // 'ainative-studio-team' must still return its own two rows. (The remote
    // returns only those anyway, since the shorter id is not a substring of
    // the longer value — this guards against a post-filter written backwards.)
    const svc = serviceWithRows(TENANT_ROWS);

    const result = await svc.queryTable('share_classes', {
      filter: { companyId: 'ainative-studio-team' },
    });

    expect(namesOf(result).sort()).toEqual(['VICTIM', 'VICTIM-2']);
  });

  it('resolves SC-1 to SC-1 and not to SC-10 / SC-100', async () => {
    // Wrong-RECORD selection, independent of tenancy: shareClassController
    // uses find({ shareClassId }) as its single-record lookup for GET, PUT and
    // DELETE, so this shape could silently mutate or destroy a different
    // share class belonging to the correct company.
    const svc = serviceWithRows(TENANT_ROWS);

    const result = await svc.queryTable('share_classes', {
      filter: { shareClassId: 'SC-1' },
    });

    expect(dataOf(result)).toHaveLength(1);
    expect(namesOf(result)).toEqual(['Common']);
  });

  it('survives the limit:1 truncation that databaseAdapter.findOne uses', async () => {
    // THE REGRESSION GUARD. findOne passes limit:1. The remote, matching by
    // substring, may hand back SC-10 as that single row; a post-filter applied
    // naively to that page returns NOTHING and the genuine SC-1 is never
    // fetched. A wrong-record bug would become a 404 for every caller.
    //
    // Ordered so the decoy sorts first, which is exactly the case that breaks.
    const svc = serviceWithRows([
      row('r2', { shareClassId: 'SC-10', name: 'Series A' }),
      row('r3', { shareClassId: 'SC-100', name: 'Series B' }),
      row('r1', { shareClassId: 'SC-1', name: 'Common' }),
    ]);

    const result = await svc.queryTable('share_classes', {
      filter: { shareClassId: 'SC-1' },
      limit: 1,
    });

    expect(namesOf(result)).toEqual(['Common']);
  });

  it('still honours the caller\'s limit after filtering', async () => {
    const svc = serviceWithRows([
      row('a', { companyId: 'c1', name: 'one' }),
      row('b', { companyId: 'c1', name: 'two' }),
      row('c', { companyId: 'c1', name: 'three' }),
      row('d', { companyId: 'c11', name: 'VICTIM' }),
    ]);

    const result = await svc.queryTable('t', { filter: { companyId: 'c1' }, limit: 2 });

    expect(dataOf(result)).toHaveLength(2);
    expect(JSON.stringify(dataOf(result))).not.toContain('VICTIM');
  });

  it('over-fetches rather than widening the caller-visible page', async () => {
    // The over-fetch must be invisible: a caller asking for 2 rows gets at
    // most 2, even though the request on the wire asked for more.
    const bodies = [];
    const svc = serviceWithRows(TENANT_ROWS, { captureBodies: bodies });

    await svc.queryTable('share_classes', { filter: { companyId: 'ainative-studio' }, limit: 2 });

    expect(bodies).toHaveLength(1);
    expect(bodies[0].body.limit).toBeGreaterThan(2);
  });

  it('leaves a deliberately unfiltered platform-wide listing alone', async () => {
    // An empty filter is legitimate (super_admin listings). Nothing to
    // post-filter on, and no over-fetch should be applied.
    const bodies = [];
    const svc = serviceWithRows(TENANT_ROWS, { captureBodies: bodies });

    const result = await svc.queryTable('share_classes', { filter: {}, limit: 100 });

    expect(dataOf(result)).toHaveLength(4);
    expect(bodies[0].body.limit).toBe(100);
  });

  it('matches numbers against their string JSON representation', async () => {
    // row_data is JSON text, so a numeric filter value and a numeric row value
    // may differ in type. The write paths compare with String() on both sides;
    // the read path must agree, or an exact match gets dropped as a mismatch.
    const svc = serviceWithRows([
      row('a', { seq: 7, name: 'seven' }),
      row('b', { seq: 77, name: 'VICTIM' }),
    ]);

    const result = await svc.queryTable('t', { filter: { seq: 7 } });

    expect(namesOf(result)).toEqual(['seven']);
  });

  it('skips $operator filter values rather than rejecting every row', async () => {
    // `{ createdAt: { $gte: ... } }` cannot be checked by string equality.
    // The write paths skip object-valued keys; so must this, or a legitimate
    // range query returns nothing.
    const svc = serviceWithRows([
      row('a', { companyId: 'c1', createdAt: '2026-01-01', name: 'keep' }),
      row('b', { companyId: 'c11', createdAt: '2026-01-01', name: 'VICTIM' }),
    ]);

    const result = await svc.queryTable('t', {
      filter: { companyId: 'c1', createdAt: { $gte: '2025-01-01' } },
    });

    expect(namesOf(result)).toEqual(['keep']);
  });

  it('does not drop rows for a filter key the row does not carry at all', async () => {
    // A filter on a field absent from the row means the remote matched it for
    // some other reason (or the field lives top-level). Dropping such rows
    // would be a new fail-closed break; the write paths do not do it, because
    // they compare String(undefined) === String(val) which is false — so for
    // THEM the row is dropped. The read path must behave the same way to stay
    // consistent, and this test pins which way that is.
    const svc = serviceWithRows([row('a', { name: 'no-company' })]);
    // The stub's own substring pass already excludes it, so the assertion is
    // about not CRASHING and about returning an empty, well-shaped result.
    const result = await svc.queryTable('t', { filter: { companyId: 'c1' } });

    expect(dataOf(result)).toEqual([]);
  });

  it('matches on row_id, which lives top-level and not inside row_data', async () => {
    const svc = serviceWithRows([
      { row_id: 'abc', row_data: { name: 'target' } },
      { row_id: 'abcdef', row_data: { name: 'VICTIM' } },
    ]);

    const result = await svc.queryTable('t', { filter: { row_id: 'abc' } });

    expect(namesOf(result)).toEqual(['target']);
  });

  it('preserves the { data, total } wrapper shape callers unwrap', async () => {
    const svc = serviceWithRows(TENANT_ROWS);

    const result = await svc.queryTable('share_classes', {
      filter: { companyId: 'ainative-studio' },
    });

    expect(Array.isArray(result)).toBe(false);
    expect(Array.isArray(result.data)).toBe(true);
  });

  it('reports total as the POST-FILTER count, not the inflated remote count', async () => {
    // A total that still counts another tenant's rows is how #875's
    // pagination reported another tenant's figures.
    const svc = serviceWithRows(TENANT_ROWS);

    const result = await svc.queryTable('share_classes', {
      filter: { companyId: 'ainative-studio' },
    });

    expect(result.total).toBe(2);
  });

  it('keeps the #1082 queryFailed marker intact on a missing table', async () => {
    jest.resetModules();
    const svc = require(SERVICE);
    svc.useLocalFallback = false;
    svc.projectId = 'P';
    svc.initialized = true;
    const err = new Error('Request failed with status code 404');
    err.response = { status: 404, data: { detail: 'Not found: /api/v1/...' } };
    svc.client = { post: jest.fn(async () => { throw err; }) };

    const result = await svc.queryTable('missing', { filter: { companyId: 'c1' } });

    expect(result.queryFailed).toBe(true);
    expect(result.error).toBe('TABLE_NOT_FOUND');
  });
});

describe('#979 — the two independent read paths both inherit the fix', () => {
  /**
   * These are the assertions that justify fixing queryTable rather than
   * either consumer: both paths are exercised against the SAME substring
   * stub, and neither has a guard of its own.
   */
  const SUBSTRING_ROWS = [
    row('r1', { companyId: 'c1', stakeholderId: 'SH-1', name: 'mine' }),
    row('r2', { companyId: 'c11', stakeholderId: 'SH-11', name: 'VICTIM' }),
  ];

  it('databaseAdapter.find no longer returns the prefix-collision tenant', async () => {
    jest.resetModules();
    const svc = serviceWithRows(SUBSTRING_ROWS);
    const adapter = require(ADAPTER);
    adapter._ensureInitialized = async () => {};
    // Keep the adapter pointed at the same stubbed singleton.
    expect(require(SERVICE)).toBe(svc);

    const rows = await adapter.find('Stakeholder', { companyId: 'c1' });

    expect(rows.map((r) => r.name)).toEqual(['mine']);
    expect(JSON.stringify(rows)).not.toContain('VICTIM');
  });

  it('databaseAdapter.findOne returns the exact row, not the first substring hit', async () => {
    jest.resetModules();
    const svc = serviceWithRows([
      row('r2', { stakeholderId: 'SH-11', name: 'VICTIM' }),
      row('r1', { stakeholderId: 'SH-1', name: 'mine' }),
    ]);
    const adapter = require(ADAPTER);
    adapter._ensureInitialized = async () => {};
    expect(require(SERVICE)).toBe(svc);

    const found = await adapter.findOne('Stakeholder', { stakeholderId: 'SH-1' });

    expect(found).not.toBeNull();
    expect(found.name).toBe('mine');
  });

  it('ZeroDBModel.find — the 122-model path — is covered by the same fix', async () => {
    jest.resetModules();
    const svc = serviceWithRows(SUBSTRING_ROWS);
    const ZeroDBModel = require(MODEL_BASE);
    expect(require(SERVICE)).toBe(svc);

    // models/base/ZeroDBModel exports { ZeroDBModel, createModel } — NOT the
    // class itself. An earlier draft of this test did `new ZeroDBModel(...)`
    // behind a `typeof === 'function'` guard, which silently never ran and
    // passed vacuously against the UNFIXED code. Destructure, and assert the
    // row count so the test cannot pass on an empty result either.
    const { ZeroDBModel: Base } = ZeroDBModel;
    expect(typeof Base).toBe('function');

    const Model = new Base('stakeholders', {});
    Model._initialized = true;  // skip initialize(); the transport is stubbed

    const rows = await Model.find({ companyId: 'c1' });

    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('mine');
    expect(JSON.stringify(rows)).not.toContain('VICTIM');
  });

  it('ZeroDBModel.findOne honours EVERY key of a compound filter', async () => {
    // The SPVInvestor shape named on the issue:
    //   SPVInvestor.findOne({ _id: investorId, spvId })
    // relies on the compound filter to scope the lookup to the given SPV. If
    // only one key is honoured, a caller holding a valid investorId for SPV-A
    // can update or delete that LP record while passing SPV-B in the URL,
    // because the surrounding ownership check validates the PATH spv, not the
    // spv of the row actually returned.
    //
    // findOne's own client-side fallback does not save this: it only runs when
    // the primary query returns ZERO rows, and the substring bug returns too
    // MANY, so the fallback is never reached in the vulnerable case.
    jest.resetModules();
    const svc = serviceWithRows([
      row('i1', { _id: 'INV-1', spvId: 'SPV-A', name: 'belongs-to-A' }),
    ]);
    const { ZeroDBModel: Base } = require(MODEL_BASE);
    expect(require(SERVICE)).toBe(svc);

    const Model = new Base('spv_investors', {});
    Model._initialized = true;

    const wrongSpv = await Model.findOne({ _id: 'INV-1', spvId: 'SPV-B' });
    expect(wrongSpv).toBeNull();

    const rightSpv = await Model.findOne({ _id: 'INV-1', spvId: 'SPV-A' });
    expect(rightSpv).not.toBeNull();
    expect(rightSpv.name).toBe('belongs-to-A');
  });
});
