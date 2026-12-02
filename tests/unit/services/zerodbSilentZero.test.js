'use strict';

/**
 * Issue #1082 — two compounding defects in services/zerodbService.js that
 * together manufacture a FALSE CLEAN RESULT.
 *
 * 1. PATH DOUBLING. `ZERODB_BASE_URL` is taken verbatim as the axios baseURL,
 *    and every call then prepends its own `/api/v1/...`. The documented value
 *    of that variable (CLAUDE.md, .env.example) already ends in `/api/v1`, so
 *    the request URL becomes
 *      /api/v1/api/v1/projects/<id>/database/tables/<t>/query
 *    which 404s without ever reaching a table.
 *
 * 2. THE 404 SWALLOW. queryTable catches that 404 and returns a bare `[]`.
 *    A caller cannot distinguish "this table has no rows" from "this request
 *    never reached a table".
 *
 * Why the pair matters more than either half: #1020's remediation needs a row
 * count in `api_key` vs `api_keys` before correcting a table mapping, because
 * if the singular table holds partner keys, fixing the mapping ORPHANS them.
 * That count was run and returned:
 *
 *     api_key    rows=0
 *     api_keys   rows=0
 *
 * which reads as "both empty, nothing to migrate, safe to ship" — and was
 * actually two swallowed transport failures. Defect 1 meant the request never
 * reached a table; defect 2 turned that into valid-looking empty data. Either
 * alone is recoverable; together they produce a zero indistinguishable from a
 * real empty table, on exactly the question a migration decision rests on.
 *
 * This is the same silent-zero family as #1033 (JSON serialisation dropping an
 * undefined filter key). Every member fails toward "nothing is wrong".
 *
 * DESIGN NOTE ON THE FIX SHAPE. queryTable's return value is consumed as an
 * array by ~150 call sites, and a missing table is a legitimate bootstrap
 * state, so throwing unconditionally would convert a reporting bug into an
 * outage — the #1007 trap. The fix therefore keeps the array contract and
 * attaches the failure as a NON-ENUMERABLE marker property, so:
 *   - `result.length`, iteration, spread and `.map` all behave as before;
 *   - `JSON.stringify(result)` is unchanged (non-enumerable);
 *   - but an auditor, and the new `assertRealQuery` helper, can tell the two
 *     cases apart.
 */

/**
 * Issue #1355: OPT OUT OF THE GLOBAL MOCKS — and note the specifier form.
 *
 * `tests/setup.js` registers `jest.mock('../services/zerodbService', ...)` for
 * EVERY suite, via `setupFilesAfterEnv` in `config/jest.config.js`. A suite
 * wanting the real module must `jest.unmock` it — and **the unmock must name
 * the module by a specifier resolving to the same module as the registration**.
 *
 * (`databaseAdapter` is NOT globally mocked — it is the only other module this
 * suite loads by absolute path, and it comes through real already. No unmock
 * needed for it; the guard added in this change enumerates the mocked set from
 * tests/setup.js rather than relying on anyone remembering which is which.)
 *
 * The RELATIVE form below is what works. An absolute specifier built with
 * `path.join(__dirname, ...)` does NOT match the registration, so an unmock
 * written that way is a silent no-op and the suite runs against the fake.
 *
 * That is what happened here. This file required its subject only via the
 * absolute `SERVICE` constant, with no unmock at all, so it asserted against a
 * fake having neither the real `queryTable` nor the real constructor. It failed
 * 15 of 22 under the project config and had never passed — so #1082's fix,
 * which this suite was written to prove, had no test evidence behind it.
 *
 * The `path.join` constants stay: the body pairs them with `jest.resetModules()`
 * to reload a fresh singleton per ZERODB_BASE_URL case. They resolve to the
 * same files, so unmocking by the relative form here is what makes those
 * requires return the real module.
 *
 * WHY THIS WAS REPORTED TWICE WITH OPPOSITE RESULTS: bare `npx jest` does not
 * load `config/jest.config.js`, so it never applies `tests/setup.js` and this
 * suite passes 22/22 that way. Under the project's own config it was 15/22.
 * Both QA reports were honest observations of different invocations. Verify with:
 *
 *     NODE_ENV=test npx jest --config config/jest.config.js <path>
 */
jest.unmock('../../../services/zerodbService');

const path = require('path');

const SERVICE = path.join(__dirname, '../../../services/zerodbService.js');

/**
 * Load a fresh singleton with a chosen ZERODB_BASE_URL.
 *
 * jest.resetModules(), not `delete require.cache[...]`: jest maintains its own
 * module registry, so busting require.cache alone returns the FIRST instance
 * and every "unchanged URL" assertion then reads the previous test's baseURL.
 * That produced five confusing failures before the fix was even written —
 * worth recording, since zerodbService is a singleton and any future test of
 * its constructor hits the same wall.
 */
// Issue #2152: the service now resolves ZERODB_BASE_URL per request instead of
// freezing it at require time, so the variable must stay set for as long as
// the test uses the service — it is restored after each test, not straight
// after the require.
const ORIGINAL_BASE_URL = process.env.ZERODB_BASE_URL;
afterEach(() => {
  if (ORIGINAL_BASE_URL === undefined) delete process.env.ZERODB_BASE_URL;
  else process.env.ZERODB_BASE_URL = ORIGINAL_BASE_URL;
});

const freshService = (baseUrl) => {
  if (baseUrl === undefined) delete process.env.ZERODB_BASE_URL;
  else process.env.ZERODB_BASE_URL = baseUrl;

  jest.resetModules();
  return require(SERVICE);
};

/**
 * A 404 shaped exactly like the one ZeroDB returns for a missing table.
 *
 * The capital N in 'Not found' is load-bearing and is quoted verbatim from the
 * payload in the issue report. Both services matched `.includes('not found')`
 * — lower-case, and String.includes is case-sensitive — so against the REAL
 * body those checks were dead. Writing the fixture as lower-cased 'not found'
 * would have made the tests pass while the production path stayed broken.
 */
const tableNotFound = (tableName) => {
  const err = new Error(`Request failed with status code 404`);
  err.response = {
    status: 404,
    data: { detail: `Not found: /api/v1/projects/P/database/tables/${tableName}/query` },
  };
  return err;
};

/**
 * The same missing-table failure as surfaced by a transport that gives us the
 * capitalised detail but NO numeric status — the case the string fallbacks
 * exist for, and the one that proves they are matched case-insensitively.
 */
const tableNotFoundNoStatus = (tableName) => {
  const err = new Error('Request failed');
  err.response = {
    data: { detail: `Not found: /api/v1/projects/P/database/tables/${tableName}/query` },
  };
  return err;
};

describe('#1082 defect 1 — the doubled /api/v1 path', () => {
  it('normalises a base URL that already ends in /api/v1 (the DOCUMENTED value)', () => {
    // CLAUDE.md and .env.example both document ZERODB_BASE_URL as ending in
    // /api/v1. Taking it verbatim produced /api/v1/api/v1/... — reproduced
    // before the fix by executing the constructor, not by reading it.
    const svc = freshService('https://api.ainative.studio/api/v1');

    expect(svc.baseURL).toBe('https://api.ainative.studio');
    expect(`${svc.baseURL}/api/v1/projects/P/database/tables/t/query`)
      .toBe('https://api.ainative.studio/api/v1/projects/P/database/tables/t/query');
  });

  it('tolerates a trailing slash after /api/v1', () => {
    const svc = freshService('https://api.ainative.studio/api/v1/');

    expect(svc.baseURL).toBe('https://api.ainative.studio');
  });

  it('leaves a base URL with no /api/v1 suffix alone', () => {
    const svc = freshService('https://api.ainative.studio');

    expect(svc.baseURL).toBe('https://api.ainative.studio');
  });

  it('still adds the https:// scheme to a bare host', () => {
    const svc = freshService('api.ainative.studio');

    expect(svc.baseURL).toBe('https://api.ainative.studio');
  });

  it('normalises a bare host that also carries the /api/v1 suffix', () => {
    const svc = freshService('api.ainative.studio/api/v1');

    expect(svc.baseURL).toBe('https://api.ainative.studio');
  });

  it('does not strip a path segment that merely CONTAINS api/v1', () => {
    // Only a trailing /api/v1 is the documented duplication. A base URL
    // pointing at a proxy path like /zerodb/api/v1-gateway must survive.
    const svc = freshService('https://proxy.example.com/api/v1-gateway');

    expect(svc.baseURL).toBe('https://proxy.example.com/api/v1-gateway');
  });

  it('defaults unchanged when ZERODB_BASE_URL is unset', () => {
    const svc = freshService(undefined);

    expect(svc.baseURL).toBe('https://api.ainative.studio');
  });
});

describe('#1082 defect 2 — a missing table must not be indistinguishable from an empty one', () => {
  let svc;

  beforeEach(() => {
    svc = freshService('https://api.ainative.studio/api/v1');
    svc.projectId = 'PROJ';
    svc.useLocalFallback = false;
  });

  it('still returns an array-shaped result, so the ~150 call sites keep working', async () => {
    svc.client = { post: jest.fn().mockRejectedValue(tableNotFound('api_keys')) };

    const result = await svc.queryTable('api_keys', { filter: {} });

    // The contract every caller relies on. Breaking it would convert a
    // reporting bug into an outage across the whole app.
    expect(Array.isArray(result)).toBe(true);
    expect(result.length).toBe(0);
    expect([...result]).toEqual([]);
    expect(result.map((r) => r)).toEqual([]);
    expect(JSON.stringify(result)).toBe('[]');
  });

  it('marks the result so a caller CAN tell it was not a real empty table', async () => {
    svc.client = { post: jest.fn().mockRejectedValue(tableNotFound('api_keys')) };

    const result = await svc.queryTable('api_keys', { filter: {} });

    // This is the whole point of the issue: the two cases must be
    // distinguishable. Before the fix there was no way at all.
    expect(result.queryFailed).toBe(true);
    expect(result.error).toBe('TABLE_NOT_FOUND');
    expect(result.tableName).toBe('api_keys');
  });

  it('attaches the marker NON-enumerably, so no caller is changed by it', async () => {
    svc.client = { post: jest.fn().mockRejectedValue(tableNotFound('api_keys')) };

    const result = await svc.queryTable('api_keys', { filter: {} });

    // Object.keys / for..in / spread-into-object / JSON must not see it.
    expect(Object.keys(result)).toEqual([]);
    expect(Object.entries({ ...result })).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(result, 'queryFailed')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result, 'queryFailed').enumerable).toBe(false);
  });

  it('a genuinely empty table is NOT marked — emptiness alone is not the signal', async () => {
    // Note the double wrap: queryTable returns `response.data`, so the axios
    // mock resolves { data: <the API payload> }. Getting this wrong is what
    // made three of these tests fail against a correct implementation.
    svc.client = { post: jest.fn().mockResolvedValue({ data: [] }) };

    const result = await svc.queryTable('api_keys', { filter: {} });

    expect(result).toEqual([]);
    expect(result.queryFailed).toBeUndefined();
  });

  it('a table with rows is untouched', async () => {
    const rows = [{ row_id: 'r1', row_data: { a: 1 } }];
    svc.client = { post: jest.fn().mockResolvedValue({ data: rows }) };

    const result = await svc.queryTable('api_keys', { filter: {} });

    expect(result).toBe(rows);
    expect(result.queryFailed).toBeUndefined();
  });

  it("matches ZeroDB's CAPITALISED 'Not found' body when no status is present", async () => {
    // Both services tested `.includes('not found')` against a body that reads
    // 'Not found: ...'. String.includes is case-sensitive, so that check was
    // dead against the real payload. queryTable survived only because its
    // `status === 404` test came first; the adapter had no such test and so
    // never matched a real ZeroDB 404 at all. Pinned case-insensitively here.
    svc.client = { post: jest.fn().mockRejectedValue(tableNotFoundNoStatus('api_keys')) };

    const result = await svc.queryTable('api_keys', { filter: {} });

    expect(Array.isArray(result)).toBe(true);
    expect(result.queryFailed).toBe(true);
    expect(result.error).toBe('TABLE_NOT_FOUND');
  });

  it('a non-404 error still throws rather than becoming an empty result', async () => {
    const err = new Error('boom');
    err.response = { status: 500, data: { detail: 'INTERNAL' } };
    svc.client = { post: jest.fn().mockRejectedValue(err) };

    await expect(svc.queryTable('api_keys', { filter: {} })).rejects.toThrow('boom');
  });
});

describe('#1082 — assertRealQuery, the audit-safe accessor', () => {
  let svc;

  beforeEach(() => {
    svc = freshService('https://api.ainative.studio/api/v1');
    svc.projectId = 'PROJ';
    svc.useLocalFallback = false;
  });

  it('throws on a swallowed result, so a script cannot report a false zero', async () => {
    svc.client = { post: jest.fn().mockRejectedValue(tableNotFound('api_key')) };
    const result = await svc.queryTable('api_key', { filter: {} });

    // This is the call an audit/migration script should use. #1020's count
    // would have raised instead of printing "api_key rows=0".
    expect(() => svc.assertRealQuery(result, 'api_key')).toThrow(/TABLE_NOT_FOUND/);
    expect(() => svc.assertRealQuery(result, 'api_key')).toThrow(/api_key/);
  });

  it('passes a real empty result straight through', async () => {
    svc.client = { post: jest.fn().mockResolvedValue({ data: [] }) };
    const result = await svc.queryTable('x', { filter: {} });

    expect(svc.assertRealQuery(result, 'x')).toBe(result);
  });

  it('passes a populated result straight through', async () => {
    const rows = [{ row_id: 'r1', row_data: {} }];
    svc.client = { post: jest.fn().mockResolvedValue({ data: rows }) };
    const result = await svc.queryTable('x', { filter: {} });

    expect(svc.assertRealQuery(result, 'x')).toBe(rows);
  });
});

describe('#1082 — databaseAdapter._findInZeroDB carries the SAME swallow', () => {
  // The issue named zerodbService only. The identical console.warn string and
  // bare `return []` also sit in services/databaseAdapter.js:671, which is the
  // path almost every controller actually reaches ZeroDB through — so fixing
  // only the service would have left the consequential half unfixed. Found by
  // grepping the warning string rather than by reading the issue.
  const ADAPTER = path.join(__dirname, '../../../services/databaseAdapter.js');

  it('marks a missing-table find so the adapter layer is distinguishable too', async () => {
    jest.resetModules();
    const zerodbService = require(SERVICE);
    const adapter = require(ADAPTER);

    jest.spyOn(zerodbService, 'queryTable').mockRejectedValue(tableNotFound('api_keys'));

    const result = await adapter._findInZeroDB('api_keys', {}, {});

    expect(Array.isArray(result)).toBe(true);
    expect(result.length).toBe(0);
    expect(result.queryFailed).toBe(true);
    expect(result.error).toBe('TABLE_NOT_FOUND');
    expect(Object.keys(result)).toEqual([]);

    zerodbService.queryTable.mockRestore();
  });

  it('propagates an already-marked empty array from queryTable rather than losing the marker', async () => {
    jest.resetModules();
    const zerodbService = require(SERVICE);
    const adapter = require(ADAPTER);

    // queryTable now RESOLVES with a marked array instead of rejecting, so the
    // adapter's catch block never runs. Without explicit propagation the
    // marker would be silently dropped by the unwrap+map step — which would
    // reintroduce exactly the bug at the layer that matters most.
    const marked = [];
    Object.defineProperty(marked, 'queryFailed', { value: true, enumerable: false });
    Object.defineProperty(marked, 'error', { value: 'TABLE_NOT_FOUND', enumerable: false });
    jest.spyOn(zerodbService, 'queryTable').mockResolvedValue(marked);

    const result = await adapter._findInZeroDB('api_keys', {}, {});

    expect(result.queryFailed).toBe(true);
    expect(result.error).toBe('TABLE_NOT_FOUND');

    zerodbService.queryTable.mockRestore();
  });

  it('does NOT mark a real empty find', async () => {
    jest.resetModules();
    const zerodbService = require(SERVICE);
    const adapter = require(ADAPTER);

    jest.spyOn(zerodbService, 'queryTable').mockResolvedValue({ data: [] });

    const result = await adapter._findInZeroDB('api_keys', {}, {});

    expect(result).toEqual([]);
    expect(result.queryFailed).toBeUndefined();

    zerodbService.queryTable.mockRestore();
  });

  it("matches the CAPITALISED 'Not found' body — the adapter branch that never fired", async () => {
    // The sharpest finding of this issue, and not in the report. The adapter's
    // catch read:
    //
    //   if (error.response?.data?.detail?.includes('not found') ||
    //       error.message?.includes('not found'))
    //
    // with NO status check. ZeroDB's body is 'Not found: ...' and the axios
    // message is 'Request failed with status code 404' — neither contains the
    // lower-case literal. So this branch never matched a real ZeroDB 404: the
    // adapter RETHREW, and the "handle table not found gracefully" comment
    // above it described behaviour that had never once executed.
    jest.resetModules();
    const zerodbService = require(SERVICE);
    const adapter = require(ADAPTER);

    jest.spyOn(zerodbService, 'queryTable')
      .mockRejectedValue(tableNotFoundNoStatus('api_keys'));

    const result = await adapter._findInZeroDB('api_keys', {}, {});

    expect(Array.isArray(result)).toBe(true);
    expect(result.queryFailed).toBe(true);
    expect(result.error).toBe('TABLE_NOT_FOUND');

    zerodbService.queryTable.mockRestore();
  });

  it('still marks when zerodbService is replaced by a mock LACKING markQueryFailed', async () => {
    // Regression guard for a trap this fix walked into once. tests/setup.js
    // replaces the whole zerodbService module with a hand-written object
    // literal, which naturally does not carry markQueryFailed. An earlier
    // revision of this adapter called `zerodbService.markQueryFailed(...)`,
    // which under that mock is `undefined` — so the 404 path would have raised
    // `TypeError: zerodbService.markQueryFailed is not a function` from inside
    // the core data-access layer, on the error path, where it is hardest to
    // attribute. The adapter therefore defines the marker LOCALLY.
    //
    // This test reproduces the mock shape rather than trusting the real
    // module, so the hazard cannot silently return.
    jest.resetModules();
    jest.doMock(SERVICE, () => ({
      projectId: 'PROJ',
      // deliberately NO markQueryFailed / assertRealQuery — mirrors setup.js
      queryTable: jest.fn().mockRejectedValue(tableNotFound('api_keys')),
    }));

    const adapter = require(ADAPTER);
    const result = await adapter._findInZeroDB('api_keys', {}, {});

    expect(Array.isArray(result)).toBe(true);
    expect(result.queryFailed).toBe(true);
    expect(result.error).toBe('TABLE_NOT_FOUND');

    jest.dontMock(SERVICE);
  });
});
