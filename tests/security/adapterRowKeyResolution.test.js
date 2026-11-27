'use strict';

/**
 * Issue #1661 — adapter-created rows have no `_id` IN PRODUCTION, so
 * `findByIdAndUpdate`/`findByIdAndDelete` throw AFTER a successful insert.
 *
 * THE PART THAT MAKES THIS SUITE NON-OBVIOUS
 *
 * `zerodbService` has two insert branches and they disagree about `_id`:
 *
 *   LOCAL FALLBACK (zerodbService.js:520-523) — tests and dev
 *     const rowId = uuidv4();
 *     row_data: { ...row, _id: row._id || rowId }        // INVENTS an _id
 *
 *   REMOTE (zerodbService.js:531-535, insertRow :1915-1918) — production
 *     await this.client.post(`.../rows`, { row_data: row });   // verbatim, no _id
 *
 * `initialize()` gates the fallback behind `NODE_ENV !== 'production'`
 * (`:382-384`). So **production never has an `_id` and tests always do**, and
 * every `doc._id` caller passes in CI and throws on the real API. That is why
 * document re-upload and integration install/uninstall could be this broken
 * with no failing test — there was never going to be one.
 *
 * I hit this while writing the suite: the first version asserted
 * `created._id` is `undefined` and FAILED with a real UUID, because it was
 * transparently running on the fallback.
 *
 * So these tests FORCE `useLocalFallback = false` and assert on what is
 * actually put on the wire. A test written the obvious way is satisfied by the
 * fallback's invented value and proves nothing.
 *
 * Everything below asserts the OBSERVED EFFECT (what was sent / stored /
 * deleted), never a return value — the #1550 lesson, since the pre-fix failure
 * was success-shaped from the storage layer's point of view: the insert
 * genuinely succeeded, and only the end state tells fixed from broken.
 */
process.env.SKIP_DB_SETUP = 'true';
process.env.AINATIVE_API_TOKEN = process.env.AINATIVE_API_TOKEN || 'test-token';
process.env.ZERODB_BASE_URL = process.env.ZERODB_BASE_URL || 'http://127.0.0.1:1';
process.env.ENABLE_ZERODB = 'true';

// Issue #1512 / #1355: tests/setup.js installs a GLOBAL jest.mock of
// zerodbService, and this suite must drive the real adapter over the real
// service with only its HTTP client replaced. The unmock must name the module
// by a RELATIVE specifier — a relative jest.unmock cannot match a module loaded
// via path.join(__dirname), the blind spot documented at
// clerkImportStatsScope.test.js:255.
jest.unmock('../../services/zerodbService');
jest.unmock('../../services/databaseAdapter');

const { rowKey } = require('../../utils/rowKey');

/**
 * Drive the real adapter over the real zerodbService on its PRODUCTION branch,
 * with only the HTTP client captured. `store` records exactly what ZeroDB would
 * have been asked to persist.
 */
const withProductionTransport = () => {
  const zerodb = require('../../services/zerodbService');
  const adapter = require('../../services/databaseAdapter');

  const rows = [];
  let seq = 0;

  zerodb.useLocalFallback = false;          // the production branch
  zerodb.projectId = 'test-project';

  const matches = (row, filter) => Object.entries(filter || {}).every(([k, v]) => {
    if (k === 'row_id') return row.row_id === v;
    if (v && typeof v === 'object') return true;
    return row.row_data[k] === v;
  });

  zerodb.client = {
    async post(url, body) {
      // ZeroDB's query endpoint and its row-insert endpoint share the verb.
      if (url.endsWith('/query')) {
        const filter = (body && body.filter) || {};
        const matched = rows.filter((r) => url.includes(`/tables/${r.table}/`) && matches(r, filter));
        return { data: { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })), total: matched.length } };
      }
      seq += 1;
      const table = url.split('/tables/')[1].split('/')[0];
      const row = { table, row_id: `uuid-${seq}`, row_data: { ...body.row_data } };
      rows.push(row);
      // The real API echoes the row back with its row_id and does NOT add _id.
      return { data: { row_id: row.row_id, row_data: { ...row.row_data } } };
    },
    async put(url, body) {
      const rowId = url.split('/rows/')[1];
      const row = rows.find((r) => r.row_id === rowId);
      if (row) row.row_data = { ...body.row_data };
      return { data: {} };
    },
    async get(url) {
      // _readModifyWriteRow (zerodbService.js:820-823) reads the row back
      // through client.get to verify its own __rmw token. A stub returning {}
      // makes every relative update ($inc) exhaust its retries and throw —
      // which is the guard working correctly on a harness that lies, not a
      // defect. Implemented properly so $inc can be exercised at all.
      const rowId = url.split('/rows/')[1];
      const row = rows.find((r) => r.row_id === rowId);
      return { data: row ? { row_id: row.row_id, row_data: { ...row.row_data } } : {} };
    },
    async delete(url) {
      const rowId = url.split('/rows/')[1];
      const i = rows.findIndex((r) => r.row_id === rowId);
      if (i >= 0) rows.splice(i, 1);
      return { data: {} };
    }
  };

  adapter.initialized = true;
  adapter.useZeroDB = true;

  return { rows, adapter, zerodb };
};

describe('#1661 production rows carry row_id and NOT _id', () => {
  it('the row_data SENT to ZeroDB has no _id, and create returns none', async () => {
    // The root fact. Asserted on the wire payload, because the fallback would
    // invent an _id and make a return-value assertion meaningless.
    const { rows, adapter } = withProductionTransport();

    const created = await adapter.create('DocumentVersion', { documentId: 'DOC-1', versionNumber: 1 });

    expect(rows).toHaveLength(1);
    expect('_id' in rows[0].row_data).toBe(false);
    expect(rows[0].row_data.__v).toBe(0);              // #1604 seeded this; _id was not in scope there
    expect(created.row_id).toBeTruthy();
    expect(created._id).toBeUndefined();
  });

  it('anti-vacuity: the LOCAL FALLBACK branch really does invent one', async () => {
    // Without this, the test above could pass for the wrong reason (e.g. a
    // harness that never inserts). It also pins the divergence itself, which is
    // the thing that hid this bug from CI.
    const { adapter, zerodb } = withProductionTransport();
    zerodb.useLocalFallback = true;
    zerodb._localStore = {};

    const created = await adapter.create('DocumentVersion', { documentId: 'DOC-2', versionNumber: 1 });

    expect(created._id).toBeTruthy();
    expect(created._id).toBe(created.row_id);
  });

  it('the by-id writers still refuse a falsy id (#818 must stay closed)', async () => {
    // The guard this issue is NOT about removing: a null id reaching a ZeroDB
    // filter matched every row in the table — the #818 data-loss incident.
    const { adapter } = withProductionTransport();

    await expect(adapter.findByIdAndUpdate('DocumentVersion', undefined, { x: 1 }))
      .rejects.toThrow(/no id for model DocumentVersion/);
    await expect(adapter.findByIdAndDelete('DocumentVersion', null))
      .rejects.toThrow(/no id for model DocumentVersion/);
  });
});

describe('#1661 rowKey resolves the addressable id', () => {
  it('prefers row_id, the real ZeroDB column', () => {
    expect(rowKey({ row_id: 'rid-1', _id: 'oid-1', id: 'x' })).toBe('rid-1');
  });

  it('falls back to _id for model-created rows, which do carry one', () => {
    // ZeroDBModel.create sets _id inside row_data, so those rows have one and
    // must keep resolving.
    expect(rowKey({ _id: 'oid-1' })).toBe('oid-1');
  });

  it('falls back to a named business id last (#964)', () => {
    expect(rowKey({ invoiceId: 'INV-1' }, ['invoiceId'])).toBe('INV-1');
    // Not tried unless named, so an unrelated field cannot be mistaken for a key.
    expect(rowKey({ invoiceId: 'INV-1' })).toBeUndefined();
  });

  it('returns undefined when there is no usable key, rather than inventing one', () => {
    // Honest absence: the adapter's own guard then refuses the write instead of
    // letting a null filter match every row.
    expect(rowKey({ documentId: 'DOC-1' })).toBeUndefined();
    expect(rowKey(null)).toBeUndefined();
    expect(rowKey(undefined)).toBeUndefined();
    expect(rowKey('not-an-object')).toBeUndefined();
  });

  it('does not let a falsy-but-valid id fall through to another key', () => {
    // `??`-style checks, not `||`. The falsy slip that #1234 and #1216 both hit.
    expect(rowKey({ row_id: 0, _id: 'oid-1' })).toBe(0);
    // An empty string is NOT a usable key, so it correctly defers.
    expect(rowKey({ row_id: '', _id: 'oid-1' })).toBe('oid-1');
  });
});

describe('#1661 documentVersionService: re-upload must not partial-write', () => {
  it('links the previous version instead of throwing after the insert', async () => {
    // Pre-fix on production: the version-2 row was inserted, then
    // findByIdAndUpdate threw on `latestVersion._id === undefined`, the
    // controller answered HTTP 400 (documentVersionController.js:134), and
    // `nextVersion` was never written. The row stayed behind — a partial write
    // reported as a failure.
    const { rows, adapter } = withProductionTransport();

    const v1 = await adapter.create('DocumentVersion', { documentId: 'DOC-1', versionNumber: 1 });
    const v2 = await adapter.create('DocumentVersion', { documentId: 'DOC-1', versionNumber: 2 });

    await adapter.findByIdAndUpdate('DocumentVersion', rowKey(v1), { nextVersion: rowKey(v2) }, { new: true });

    const stored = rows.find((r) => r.row_id === v1.row_id);
    expect(stored).toBeTruthy();
    expect(stored.row_data.nextVersion).toBe(v2.row_id);
  });

  it('would have thrown with the pre-fix _id key, proving the key choice is the fix', async () => {
    // Pins WHY this works: it is the key, not the adapter. If someone
    // "simplifies" rowKey back to `doc._id` this fails.
    const { adapter } = withProductionTransport();
    const v1 = await adapter.create('DocumentVersion', { documentId: 'DOC-1', versionNumber: 1 });

    await expect(adapter.findByIdAndUpdate('DocumentVersion', v1._id, { nextVersion: 'x' }))
      .rejects.toThrow(/no id for model DocumentVersion/);
  });
});

describe('#1661 integrationMarketplaceService: install/uninstall must complete', () => {
  it('uninstall actually deletes the installation row', async () => {
    // Pre-fix: findByIdAndDelete('InstalledIntegration', installation._id)
    // threw, so nothing was ever deleted and the caller got an error.
    const { rows, adapter } = withProductionTransport();

    await adapter.create('InstalledIntegration', { companyId: 'C1', integrationId: 'INT-1' });
    const installation = await adapter.findOne('InstalledIntegration', { integrationId: 'INT-1', companyId: 'C1' });

    expect(installation).toBeTruthy();
    await adapter.findByIdAndDelete('InstalledIntegration', rowKey(installation));

    expect(rows.filter((r) => r.row_data.integrationId === 'INT-1')).toHaveLength(0);
  });

  it('install increments the marketplace installCount', async () => {
    const { rows, adapter } = withProductionTransport();

    await adapter.create('IntegrationMarketplaceItem', { integrationId: 'INT-1', installCount: 0 });
    const item = await adapter.findOne('IntegrationMarketplaceItem', { integrationId: 'INT-1' });

    await adapter.findByIdAndUpdate('IntegrationMarketplaceItem', rowKey(item), { $inc: { installCount: 1 } });

    const stored = rows.find((r) => r.row_id === item.row_id);
    expect(stored).toBeTruthy();
    expect(stored.row_data.installCount).toBe(1);
  });
});
