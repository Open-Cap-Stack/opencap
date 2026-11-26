/**
 * Issue #1264 — `ZeroDBModel.updateOne`'s optimistic locking could not tell
 * "my write won" from "a concurrent writer's write won".
 *
 * The read-after-write verification compared the stored `__v` against
 * `expectedNewVersion`, the value THIS call computed as `doc.__v + 1`. ZeroDB
 * has no compare-and-swap (a write is a read-then-PUT of the whole row), so two
 * callers that both read version N both compute N+1, both PUT, and both then
 * read back N+1 and conclude they won. The loser's write was silently
 * discarded while its caller was told `modifiedCount: 1`.
 *
 * That made `expectedVersion` — the mechanism three models and
 * `services/companyClaimService.js` rely on for single-winner semantics —
 * ineffective against the exact concurrency it exists to stop. The version
 * number is not a discriminator: both writers' expected values are identical
 * by construction.
 *
 * The fix stamps each opted-in write with a token unique to that call and
 * verifies THAT token survived, so the read-back answers "is the stored row the
 * one I wrote?". These tests pin that behaviour at the primitive, independently
 * of any model that uses it.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn(),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const { createModel } = require('../../../models/base/ZeroDBModel');
const zerodbService = require('../../../services/zerodbService');

describe('Issue #1264 — ZeroDBModel.updateOne optimistic locking', () => {
  let rows;
  let nextRowId;
  let Widget;

  beforeEach(() => {
    jest.clearAllMocks();
    rows = [];
    nextRowId = 0;

    zerodbService.insertRow.mockImplementation(async (table, doc) => {
      const row_id = `row_${++nextRowId}`;
      rows.push({ row_id, row_data: { ...doc } });
      return { data: [{ row_id, row_data: { ...doc } }] };
    });

    zerodbService.queryTable.mockImplementation(async (table, { filter = {} } = {}) => {
      await Promise.resolve();
      const matched = rows.filter((r) =>
        Object.entries(filter).every(([k, v]) => r.row_data[k] === v)
      );
      return { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })) };
    });

    // ZeroDB semantics: whole-row PUT, last write wins, no CAS.
    zerodbService.client.put.mockImplementation(async (url, { row_data }) => {
      await Promise.resolve();
      const rowId = url.split('/rows/')[1];
      const entry = rows.find((r) => r.row_id === rowId);
      if (entry) entry.row_data = { ...row_data };
      return { data: { row_data } };
    });

    zerodbService.updateRows.mockImplementation(async (table, { filter = {}, update = {} } = {}) => {
      await Promise.resolve();
      const set = update.$set || update;
      let modified = 0;
      for (const r of rows) {
        if (Object.entries(filter).every(([k, v]) => r.row_data[k] === v)) {
          r.row_data = { ...r.row_data, ...set };
          modified += 1;
        }
      }
      return { modified_count: modified, matched_count: modified };
    });

    Widget = createModel('widgets', { key: { type: 'string' }, owner: { type: 'string' } });
  });

  const stored = (key) => rows.find((r) => r.row_data.key === key)?.row_data;

  it('lets exactly one of two concurrent expectedVersion writes succeed', async () => {
    const doc = await Widget.create({ key: 'w1', owner: 'none' });
    expect(doc.__v).toBe(0);

    const results = await Promise.allSettled([
      Widget.updateOne({ key: 'w1' }, { $set: { owner: 'alice' } }, { expectedVersion: 0 }),
      Widget.updateOne({ key: 'w1' }, { $set: { owner: 'bob' } }, { expectedVersion: 0 })
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    // Pre-fix: both resolved with modifiedCount 1, because both read back
    // __v === 1 and both believed that was their own increment.
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.code).toBe('VERSION_CONFLICT');

    // The surviving row is one caller's write, whole — not a blend.
    expect(['alice', 'bob']).toContain(stored('w1').owner);
  });

  it('lets exactly one of five concurrent expectedVersion writes succeed', async () => {
    await Widget.create({ key: 'w5', owner: 'none' });

    const results = await Promise.allSettled(
      ['a', 'b', 'c', 'd', 'e'].map((owner) =>
        Widget.updateOne({ key: 'w5' }, { $set: { owner } }, { expectedVersion: 0 })
      )
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(4);
    results
      .filter((r) => r.status === 'rejected')
      .forEach((r) => expect(r.reason.code).toBe('VERSION_CONFLICT'));
  });

  it('still rejects a stale expectedVersion before writing anything', async () => {
    await Widget.create({ key: 'w2', owner: 'none' });
    await Widget.updateOne({ key: 'w2' }, { $set: { owner: 'first' } }, { expectedVersion: 0 });

    await expect(
      Widget.updateOne({ key: 'w2' }, { $set: { owner: 'stale' } }, { expectedVersion: 0 })
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    // The refused write must not have touched the row.
    expect(stored('w2').owner).toBe('first');
  });

  it('succeeds and increments the version for a lone expectedVersion write', async () => {
    await Widget.create({ key: 'w3', owner: 'none' });

    const result = await Widget.updateOne(
      { key: 'w3' },
      { $set: { owner: 'solo' } },
      { expectedVersion: 0 }
    );

    expect(result.modifiedCount).toBe(1);
    expect(stored('w3').owner).toBe('solo');
    expect(stored('w3').__v).toBe(1);
  });

  it('allows sequential expectedVersion writes that each read the current version', async () => {
    await Widget.create({ key: 'w4', owner: 'none' });

    for (let i = 0; i < 3; i += 1) {
      const current = await Widget.findOne({ key: 'w4' });
      await Widget.updateOne(
        { key: 'w4' },
        { $set: { owner: `owner_${i}` } },
        { expectedVersion: current.__v }
      );
    }

    expect(stored('w4').owner).toBe('owner_2');
    expect(stored('w4').__v).toBe(3);
  });

  it('does not change behaviour for callers that do not pass expectedVersion', async () => {
    await Widget.create({ key: 'w6', owner: 'none' });

    // Two concurrent unguarded writes: still last-write-wins, still no throw.
    // Deliberately unchanged — making these throw would turn latent races
    // across the codebase into new runtime errors rather than fixing them.
    const results = await Promise.allSettled([
      Widget.updateOne({ key: 'w6' }, { $set: { owner: 'x' } }),
      Widget.updateOne({ key: 'w6' }, { $set: { owner: 'y' } })
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(['x', 'y']).toContain(stored('w6').owner);
    // No write-identity token is stamped on unguarded writes.
    expect(stored('w6').__wtok).toBeUndefined();
  });

  it('reports no match without throwing when the row does not exist', async () => {
    const result = await Widget.updateOne(
      { key: 'missing' },
      { $set: { owner: 'nobody' } },
      { expectedVersion: 0 }
    );

    expect(result.matchedCount).toBe(0);
    expect(result.modifiedCount).toBe(0);
  });
});
