'use strict';

/**
 * Issue #1602 — `queryRows` was the only read method with no local-fallback
 * branch.
 *
 * `queryTable`, `countRows` and `listTables` all check `useLocalFallback` and
 * serve from the in-memory store. `queryRows` did not: it went straight to the
 * network, so with the fallback engaged — which is what an expired credential
 * leaves behind (#1409) — an identical read succeeded through one method and
 * raised a bare 401 through the other.
 *
 * Found while diagnosing tests/security/zerodb-security.test.js. Its
 * round-trip cases insert through `insertRow` and read back through
 * `queryRows`: the write was served locally while the read went to the
 * network, so the two halves of a single test disagreed about which store they
 * were even using.
 *
 *     $ node -e "z.useLocalFallback = true;
 *                await z.insertRow(...); await z.queryRows(...)"
 *     Error querying rows: Request failed with status code 401
 *
 * WHAT THIS DOES NOT FIX
 *
 * Not zerodb-security.test.js. That suite requires AINATIVE_API_TOKEN, calls
 * `initialize(testToken)` and creates real tables — it was written against a
 * live ZeroDB instance and is blocked on the same credential as #1409. Making
 * it pass against a local store would make it vacuous, which is worse than
 * red. The 7 round-trip failures there stay as they are; this fixes the
 * service-level inconsistency they exposed, which matters on its own for any
 * local-development code path using `queryRows`.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

// This suite pins the REAL service's fallback behaviour, so it must opt out of
// tests/setup.js's repo-wide mock (#1512). Verify with the project config —
// bare `npx jest` does not load setup.js at all:
//
//     NODE_ENV=test npx jest --config config/jest.config.js \
//       tests/security/queryRowsFallbackParity.test.js
jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

/** Keys of the first row, whichever wrapper shape came back. */
const firstRowKeys = (result) => {
  const rows = Array.isArray(result) ? result : (result?.data || []);
  return JSON.stringify(Object.keys(rows[0] || {}));
};

const rowsOf = (result) => (Array.isArray(result) ? result : (result?.data || []));

describe('#1602 queryRows honours the local fallback, like its siblings', () => {
  beforeEach(() => {
    zerodbService.useLocalFallback = true;
  });

  afterEach(() => {
    zerodbService.useLocalFallback = false;
  });

  it('reads back a row it just wrote, instead of raising a 401', async () => {
    const table = `t_1602_${Date.now()}`;
    await zerodbService.insertRow(table, { id: 'r1', username: 'literal-value' });

    // The regression: this threw `Request failed with status code 401`,
    // because the write went to the local store and the read went to the net.
    const result = await zerodbService.queryRows(table, { id: 'r1' });

    expect(rowsOf(result)).toHaveLength(1);
  });

  it('returns the SAME row shape as queryTable, so callers need no special case', async () => {
    const table = `t_1602_parity_${Date.now()}`;
    await zerodbService.insertRow(table, { id: 'p1', username: 'val' });

    const viaTable = await zerodbService.queryTable(table, { filter: { id: 'p1' } });
    const viaRows = await zerodbService.queryRows(table, { id: 'p1' });

    // `{ row_id, row_data }` — ZeroDB's wire format, which is what the remote
    // path returns too, so unwrapping stays the caller's job either way. A
    // flat-row fallback here would have been a shape mismatch that only showed
    // up when the credential expired.
    expect(firstRowKeys(viaRows)).toBe(firstRowKeys(viaTable));
    expect(firstRowKeys(viaRows)).toBe('["row_id","row_data"]');
  });

  it('marks an empty local read as LOCAL_FALLBACK, not as a real empty table', async () => {
    // #1409's rule applies to this path too: a read served from an empty local
    // store is not evidence about production.
    const result = await zerodbService.queryRows(`t_1602_absent_${Date.now()}`, {});

    expect(rowsOf(result)).toHaveLength(0);
    expect(result.queryFailed).toBe(true);
    expect(result.error).toBe(zerodbService.LOCAL_FALLBACK);
    expect(() => zerodbService.assertRealQuery(result, 'anything')).toThrow();
  });

  it('applies the filter rather than returning the whole table', async () => {
    // A fallback that ignored the query would "pass" the round-trip test above
    // while quietly matching everything — the #1033 evaporation shape.
    const table = `t_1602_filter_${Date.now()}`;
    await zerodbService.insertRow(table, { id: 'keep', username: 'a' });
    await zerodbService.insertRow(table, { id: 'drop', username: 'b' });

    const result = await zerodbService.queryRows(table, { id: 'keep' });
    const rows = rowsOf(result);

    expect(rows).toHaveLength(1);
    expect(rows[0].row_data.id).toBe('keep');
  });

  it('preserves an injection payload as literal data', async () => {
    // The property zerodb-security.test.js is actually trying to assert. It
    // cannot run without a live credential, but the local path can at least
    // confirm the value is stored verbatim rather than interpreted.
    const table = `t_1602_payload_${Date.now()}`;
    const payload = "'; DROP TABLE users; --";
    await zerodbService.insertRow(table, { id: 'inj', username: payload });

    const rows = rowsOf(await zerodbService.queryRows(table, { id: 'inj' }));

    expect(rows[0].row_data.username).toBe(payload);
  });
});

describe('#1602 every read method now has a fallback branch', () => {
  const fs = require('fs');
  const path = require('path');

  it('no read method is left going straight to the network', () => {
    // The guard for the class: queryRows was the odd one out, and nothing
    // flagged it. Derived from source so a new read method added without the
    // branch fails here.
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'services', 'zerodbService.js'),
      'utf8'
    );

    const missing = [];
    for (const method of ['queryTable', 'queryRows', 'countRows', 'listTables']) {
      const start = src.indexOf(`async ${method}(`);
      expect(start).toBeGreaterThan(-1);
      // Look only at the head of the method, before its try block.
      const head = src.slice(start, start + 1400);
      if (!/this\.useLocalFallback/.test(head)) missing.push(method);
    }

    expect(missing).toEqual([]);
  });
});
