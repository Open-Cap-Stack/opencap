'use strict';

/**
 * #1452's sibling on the DELETE path, found while working #953.
 *
 * `databaseAdapter.findByIdAndDelete` returned its ZeroDB result
 * unconditionally:
 *
 *     this._recordMetric(Date.now() - startTime, true);
 *     return result;                       // { deleted_count: 0, ... } is TRUTHY
 *
 * A ZeroDB delete response is `{ deleted_count, ... }`, which is truthy even
 * when nothing was deleted. So the guard every caller writes —
 *
 *     const row = await databaseAdapter.findByIdAndDelete(MODEL, id);
 *     if (!row) return res.status(404).json({ message: 'Not found' });
 *
 * — could never fire. **24 such call sites** across the controllers, each
 * reporting `HTTP 200 "deleted"` for a delete that matched no row.
 *
 * WHY THIS IS THE WORSE HALF OF THE #1142 PAIR
 *
 * #1142 was the same divergence in the other direction: a false **404** on a
 * record that exists and the caller owns. Bad, but self-announcing — the caller
 * retries, or files a bug.
 *
 * A false **200** is worse. The caller is told the record is gone and stops
 * looking. For a cap-table product that means a stakeholder, grant or share
 * class the user believes they deleted is still live in the data, and nothing
 * surfaces it. Deletion is also exactly where a user is most likely to act on
 * the confirmation — "I removed them" — and least likely to re-check.
 *
 * WHY THE FIX IS AT THE ADAPTER, NOT THE 24 CALL SITES
 *
 * The call sites are already written correctly: `if (!row) 404` is the right
 * guard, and it is what #1452 made work for `findByIdAndUpdate`. The defect is
 * that the adapter never returns a falsy value for a no-op. Fixing it at the
 * choke point makes all 24 guards work as written, with no call-site changes
 * and nothing for a future 25th caller to get wrong.
 *
 * It is also the precedent: #1452 fixed precisely this for the update path
 * ("report that as null so a caller's `if (!row) return 404` fires, instead of
 * handing back a truthy count object that made a no-op look like a success")
 * and simply did not reach the delete.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(async () => ({ data: [] })),
  deleteRows: jest.fn(),
  updateRows: jest.fn(),
  insertRows: jest.fn(),
  createTable: jest.fn(async () => ({})),
}));

const zerodbService = require('../../services/zerodbService');
const databaseAdapter = require('../../services/databaseAdapter');

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(databaseAdapter, '_ensureInitialized').mockResolvedValue(undefined);
});
afterEach(() => jest.restoreAllMocks());

// ---------------------------------------------------------------------------
// The bug
// ---------------------------------------------------------------------------

describe('#1452 (delete path) a no-op delete is reported as a no-op', () => {
  test('deleted_count 0 returns null, so a caller\'s `if (!row)` fires', async () => {
    // Every attempt misses. Previously this handed back { deleted_count: 0 },
    // which is truthy, so the caller answered 200 "deleted".
    zerodbService.deleteRows.mockResolvedValue({ deleted_count: 0 });

    const result = await databaseAdapter.findByIdAndDelete('Stakeholder', 'does-not-exist');

    expect(result).toBeNull();
    // Pin the premise, so the test documents WHY rather than just asserting.
    expect(Boolean({ deleted_count: 0 })).toBe(true);
  });

  test('an absent response also returns null', async () => {
    zerodbService.deleteRows.mockResolvedValue(undefined);

    expect(await databaseAdapter.findByIdAndDelete('Stakeholder', 'x')).toBeNull();
  });

  test('a real delete still returns a truthy result', async () => {
    // The fix must not break the success path — a caller that got a row before
    // must still get one, or every working delete starts 404ing.
    zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });

    const result = await databaseAdapter.findByIdAndDelete('Stakeholder', 'row-1');

    expect(result).toBeTruthy();
    expect(result.deleted_count).toBe(1);
  });

  test('a delete that succeeds on the row_id fallback is still truthy', async () => {
    // First attempt (_id) misses, second (row_id) hits. The intermediate
    // deleted_count: 0 must not be mistaken for an overall no-op.
    zerodbService.deleteRows
      .mockResolvedValueOnce({ deleted_count: 0 })
      .mockResolvedValueOnce({ deleted_count: 1 });

    const result = await databaseAdapter.findByIdAndDelete('Stakeholder', 'row-1');

    expect(result).toBeTruthy();
    expect(result.deleted_count).toBe(1);
  });

  test('the falsy-id guard still throws rather than deleting everything', async () => {
    // #818 was a real production data-loss incident: an undefined filter value
    // matched every row. This guard predates the fix and must survive it.
    for (const bad of [undefined, null, '']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(databaseAdapter.findByIdAndDelete('Stakeholder', bad)).rejects.toThrow(/no id/i);
    }
    expect(zerodbService.deleteRows).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The behaviour the 24 call sites depend on
// ---------------------------------------------------------------------------

describe('#1452 (delete path) a real controller now 404s on a missed delete', () => {
  test('shareClassController.deleteShareClassById answers 404, not 200', async () => {
    /**
     * Driven through a real caller rather than asserting on the adapter alone,
     * because the adapter returning null is only useful if a controller's guard
     * actually consumes it. This is the shape repeated at 24 sites.
     */
    jest.resetModules();
    jest.doMock('../../services/databaseAdapter', () => ({
      find: jest.fn(async () => []),
      findOne: jest.fn(async () => null),
      findById: jest.fn(async () => ({
        row_id: 'sc-1', shareClassId: 'SC-1', companyId: 'co-A', name: 'Series A',
      })),
      findByIdAndUpdate: jest.fn(),
      // The fixed behaviour: a missed delete reports null.
      findByIdAndDelete: jest.fn(async () => null),
      create: jest.fn(),
    }));

    const adapter = require('../../services/databaseAdapter');
    const controller = require('../../controllers/shareClassController');

    const res = { statusCode: null, body: null };
    res.status = jest.fn((c) => { res.statusCode = c; return res; });
    res.json = jest.fn((b) => { res.body = b; return res; });

    await controller.deleteShareClassById(
      {
        params: { id: 'SC-1' }, body: {}, query: {},
        user: { userId: 'u1', role: 'founder', companyId: 'co-A' },
      },
      res,
    );

    expect(adapter.findByIdAndDelete).toHaveBeenCalled();
    // Previously 200 "deleted" for a delete that removed nothing.
    expect(res.statusCode).toBe(404);
    expect(JSON.stringify(res.body)).not.toMatch(/deleted/i);
  });
});

// ---------------------------------------------------------------------------
// Parity with the update path #1452 already fixed
// ---------------------------------------------------------------------------

describe('#1452 update and delete now behave consistently', () => {
  const fs = require('fs');
  const path = require('path');
  const SRC = fs.readFileSync(
    path.join(__dirname, '../../services/databaseAdapter.js'), 'utf8');

  test('both no-op paths return null', () => {
    // The asymmetry was the bug: #1452 fixed the update and not the delete, so
    // two adjacent methods disagreed about how to report "nothing happened".
    const upd = SRC.slice(SRC.indexOf('async findByIdAndUpdate'));
    const updBody = upd.slice(0, upd.indexOf('\n  }\n'));
    expect(updBody).toMatch(/modified_count === 0[\s\S]{0,80}return null/);

    const del = SRC.slice(SRC.indexOf('async findByIdAndDelete'));
    const delBody = del.slice(0, del.indexOf('\n  }\n'));
    expect(delBody).toMatch(/deleted_count === 0[\s\S]{0,80}return null/);
  });

  test('neither reports a count object as a success', async () => {
    zerodbService.updateRows.mockResolvedValue({ modified_count: 0 });
    zerodbService.deleteRows.mockResolvedValue({ deleted_count: 0 });
    jest.spyOn(databaseAdapter, 'findById').mockResolvedValue(null);

    expect(await databaseAdapter.findByIdAndUpdate('Stakeholder', 'x', { $set: { a: 1 } })).toBeNull();
    expect(await databaseAdapter.findByIdAndDelete('Stakeholder', 'x')).toBeNull();
  });
});
