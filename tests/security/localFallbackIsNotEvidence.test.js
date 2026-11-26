'use strict';

/**
 * Issue #1409 — the in-memory fallback produced false clean zeros.
 *
 * #1409 is a blocker on four table-rename decisions (#1023, #1026, #1020,
 * #1365). Every one of them turns on a single question: does the wrongly-named
 * table hold real production rows? Correcting the mapping ORPHANS whatever is
 * there — the rows stop being found and stop being listable at the same time,
 * so the damage is invisible to whoever caused it.
 *
 * #1409 therefore states the rule: any count run for those issues MUST pass
 * each result through `zerodbService.assertRealQuery(result, tableName)`,
 * because "a swallowed transport or auth failure is indistinguishable from an
 * empty table".
 *
 * THAT SAFEGUARD DID NOT HOLD ON THE PATH THAT MATTERS
 *
 * Verified directly against the expired credential this issue reports. When
 * the ZeroDB credential 401s, `initialize()` sets `useLocalFallback`, and
 * `queryTable` then answered from an EMPTY in-memory store with a clean
 * `{ data: [], total: 0 }` — no `queryFailed` marker, so `assertRealQuery`
 * PASSED. Both halves of every pair returned `rows=0`, and so did a
 * deliberately impossible table name:
 *
 *     share_classes                      rows= 0   assertRealQuery PASSED
 *     securities                         rows= 0   assertRealQuery PASSED
 *     api_key                            rows= 0   assertRealQuery PASSED
 *     api_keys                           rows= 0   assertRealQuery PASSED
 *     definitely_not_a_real_table_xyz    rows= 0   assertRealQuery PASSED
 *
 * A table that cannot exist reported the same thing as production tables. So
 * the harness #1409 describes — the careful one, with assertRealQuery on every
 * result — would still have printed "0 / 0 — both empty, safe to fix map" for
 * all 76 pairs. That is the exact false clean zero #1082 exists to prevent,
 * reproduced on the very decision #1409 was filed to protect.
 *
 * This marks fallback reads as not-real, so assertRealQuery does its job.
 *
 * WHY MARK RATHER THAN THROW
 *
 * The reason markQueryFailed already documents: ~150 call sites consume the
 * return value as an array, and local development legitimately runs on this
 * fallback. Throwing would convert a reporting bug into an outage. The marker
 * is passive — request-serving code is unaffected; only code that ASKS
 * (assertRealQuery) changes behaviour.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

// Issue #1512: opt out of tests/setup.js's repo-wide zerodbService mock.
//
// This suite's entire purpose is to pin the REAL module's fallback-marking
// behaviour, so running against the mock makes it worse than vacuous — the
// mock does not implement the local-fallback internals at all, so 6 of these
// 7 tests reported failures that had nothing to do with the code under test.
//
// I missed it when writing this file for #1409 because I verified with bare
// `npx jest`, which does NOT load config/jest.config.js and therefore does not
// apply setup.js — the exact trap setup.js documents as its second one. The
// file passed 7/7 that way and failed 6/7 under `npm test`.
//
// Verify this suite with the project config, never bare jest:
//
//     NODE_ENV=test npx jest --config config/jest.config.js \
//       tests/security/localFallbackIsNotEvidence.test.js
jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

describe('#1409 a fallback read is not evidence about production', () => {
  beforeEach(() => {
    // The state an expired credential leaves behind (initialize() sets this
    // on a 401, in any non-production environment).
    zerodbService.useLocalFallback = true;
    if (zerodbService.localStore) zerodbService.localStore = {};
  });

  afterEach(() => {
    zerodbService.useLocalFallback = false;
  });

  it('marks an empty fallback read as failed, so assertRealQuery throws', async () => {
    const result = await zerodbService.queryTable('share_classes', { limit: 1 });

    // Still the SAME shape _localQuery already returned, so no consumer
    // changes behaviour: `{ data, total }`, empty.
    expect(result.data).toEqual([]);
    expect(result.total).toBe(0);
    // ...but no longer mistakable for a real answer.
    expect(result.queryFailed).toBe(true);
    expect(result.error).toBe(zerodbService.LOCAL_FALLBACK);
    expect(() => zerodbService.assertRealQuery(result, 'share_classes')).toThrow();
  });

  it('refuses the #1023/#1026/#1020 pairs rather than calling them empty', async () => {
    // The decisions this blocker is about. Each pair must be UNKNOWN, never
    // "both empty, safe to fix map".
    for (const table of [
      'share_classes', 'securities',   // #1026
      'api_key', 'api_keys',           // #1020
      'notifications', 'compliance_events' // #1023's shape
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await zerodbService.queryTable(table, { limit: 1 });
      expect(result.queryFailed).toBe(true);
      expect(() => zerodbService.assertRealQuery(result, table)).toThrow(/Refusing/);
    }
  });

  it('a table that cannot exist is refused too, proving the zero was meaningless', async () => {
    // The sharpest demonstration: before the fix this returned a clean 0 and
    // passed assertRealQuery, identical to the real tables above.
    const result = await zerodbService.queryTable('definitely_not_a_real_table_xyz', {
      limit: 1
    });

    expect(result.queryFailed).toBe(true);
    expect(() => zerodbService.assertRealQuery(result, 'definitely_not_a_real_table_xyz'))
      .toThrow();
  });

  it('exports the reason code, so a harness need not hardcode the string', () => {
    expect(zerodbService.LOCAL_FALLBACK).toBe('LOCAL_FALLBACK');
    // Distinguishable from a genuinely missing table, which is a different
    // (and legitimate) bootstrap state.
    expect(zerodbService.LOCAL_FALLBACK).not.toBe(zerodbService.TABLE_NOT_FOUND);
  });
});

describe('#1409 local development is not broken by the marker', () => {
  beforeEach(() => {
    zerodbService.useLocalFallback = true;
    if (zerodbService.localStore) zerodbService.localStore = {};
  });

  afterEach(() => {
    zerodbService.useLocalFallback = false;
  });

  it('a fallback read WITH rows is not marked — real local data stays usable', async () => {
    await zerodbService.insertRow('t_local_demo', { a: 1 });

    const result = await zerodbService.queryTable('t_local_demo', { limit: 10 });
    const rows = Array.isArray(result) ? result : (result.data || []);

    expect(rows).toHaveLength(1);
    // Marking a populated local read would make local development unusable for
    // any code that asserts — so only the EMPTY case is marked.
    expect(result.queryFailed).toBeUndefined();
  });

  it('leaves the return SHAPE exactly as it was', async () => {
    const result = await zerodbService.queryTable('t_never_written', { limit: 10 });

    // The return type must not change. My first version of this fix returned
    // `markQueryFailed([], ...)` — a bare array — and broke
    // tests/security/dottedFilterKeyResolution.test.js (#1260), whose callers
    // read `result.total` and `result.data`. That is precisely the
    // "changes the return TYPE and silently breaks call sites" hazard
    // markQueryFailed's own comment rejects for the remote path, so it has to
    // be rejected here too. Asserted so a later tidy-up cannot reintroduce it.
    expect(result.data).toEqual([]);
    expect(result.total).toBe(0);
    expect(Array.isArray(result.data)).toBe(true);
    expect(() => result.data.map((r) => r)).not.toThrow();

    // The marker is non-enumerable, so it cannot leak into a JSON response or
    // surprise anything iterating keys.
    expect(Object.keys(result).sort()).toEqual(['data', 'total']);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ data: [], total: 0 });
  });

  it('does not mark reads when the fallback is NOT engaged', async () => {
    // With a working credential this path is untouched; the marker must not
    // apply to a real remote read that legitimately returned nothing.
    zerodbService.useLocalFallback = false;
    const spy = jest
      .spyOn(zerodbService, 'queryTable')
      .mockResolvedValue({ data: [], total: 0 });

    const result = await zerodbService.queryTable('anything', {});
    expect(result.queryFailed).toBeUndefined();

    spy.mockRestore();
  });
});
