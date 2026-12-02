'use strict';

/**
 * Issue #1676 residual — LEGACY email_tracking rows are never swept.
 *
 * #1676 made new rows carry `createdAt` (seeded by the adapter, and stated
 * explicitly in createEmailRecord), so the retention sweep's
 * `{ createdAt: { $lt: cutoff } }` now matches them. But rows written BEFORE
 * that fix carry only `queuedAt`. An absent field satisfies no range bound in
 * either matcher (`_localMatchesFilter` locally, `_rowMatchesRangeFilters` on
 * the remote delete path), so those rows match nothing and the table keeps
 * every one of them forever, which is the unbounded growth #1676 reported.
 *
 * The fix adds a second pass for rows that LACK `createdAt`, keyed on
 * `queuedAt`. It does not use `$or` (#2017: neither matcher implements it), and
 * it does not use `$exists` (neither matcher implements that either). It
 * reads `queuedAt < cutoff`, keeps in JS only the rows with no `createdAt` whose
 * `queuedAt` really is older than the cutoff (the remote read path does not
 * verify range operators, by design: #1823), and deletes each by `row_id`.
 *
 * Both engines are driven through the REAL service and adapter.
 */

const path = require('path');

// tests/setup.js mocks zerodbService globally. Both engines are under test
// here, so the real modules are needed. A RELATIVE specifier is required:
// see tests/security/adapterTimestampSeeding.test.js.
jest.unmock('../../services/zerodbService');
jest.unmock('../../services/databaseAdapter');

const REPO = path.join(__dirname, '../..');
const DAY = 86400000;
const iso = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString();

/** Rows as they exist in the table: two legacy (no createdAt), two current. */
const fixtureRows = () => ([
  // Legacy, queued 400 days ago: must be swept.
  { row_id: 'legacy-old', row_data: { trackingId: 'T-LEGACY-OLD', queuedAt: iso(400) } },
  // Legacy, queued 5 days ago: inside the window, must be kept.
  { row_id: 'legacy-new', row_data: { trackingId: 'T-LEGACY-NEW', queuedAt: iso(5) } },
  // Current row, old by createdAt: swept by the existing pass.
  { row_id: 'current-old', row_data: { trackingId: 'T-CUR-OLD', queuedAt: iso(400), createdAt: iso(400) } },
  // Current row with a RECENT createdAt but an OLD queuedAt. createdAt is the
  // authoritative field for such a row, so the queuedAt pass must leave it.
  { row_id: 'current-new', row_data: { trackingId: 'T-CUR-NEW', queuedAt: iso(400), createdAt: iso(5) } }
]);

const loadService = () => {
  // eslint-disable-next-line global-require
  const adapter = require(path.join(REPO, 'services/databaseAdapter'));
  adapter.initialized = true;
  adapter._ensureInitialized = async () => {};
  // eslint-disable-next-line global-require
  const svc = require(path.join(REPO, 'services/emailTrackingService'));
  return { adapter, svc };
};

describe('#1676 residual — legacy rows without createdAt are swept by queuedAt', () => {
  describe('local engine', () => {
    const run = async () => {
      jest.resetModules();
      // eslint-disable-next-line global-require
      const zerodb = require(path.join(REPO, 'services/zerodbService'));
      zerodb.useLocalFallback = true;
      zerodb.projectId = 'local-dev';
      zerodb._ensureInitialized = async () => {};
      zerodb.initialize = async () => {};
      const { adapter, svc } = loadService();
      const table = adapter._modelToTableName('EmailTracking');
      zerodb._localStore = { [table]: fixtureRows() };

      const result = await svc.cleanupOldRecords(90);
      const left = zerodb._localStore[table].map((r) => r.row_data.trackingId).sort();
      return { result, left };
    };

    it('sweeps the old legacy row and keeps every row inside the window', async () => {
      const { left } = await run();
      expect(left).toEqual(['T-CUR-NEW', 'T-LEGACY-NEW']);
    });

    it('reports both passes in deleted_count', async () => {
      const { result } = await run();
      expect(result.deleted_count).toBe(2);
      expect(result.legacy_deleted_count).toBe(1);
    });
  });

  describe('remote engine — one that IGNORES every filter operator', () => {
    /**
     * The worst case the remote can present: it returns every row for any
     * query. If the legacy pass trusted the wire filter it would delete the
     * recent legacy row and the createdAt-bearing rows too.
     */
    const run = async () => {
      jest.resetModules();
      // eslint-disable-next-line global-require
      const zerodb = require(path.join(REPO, 'services/zerodbService'));
      zerodb.useLocalFallback = false;
      zerodb.projectId = 'p';
      zerodb._ensureInitialized = async () => {};
      zerodb.initialize = async () => {};
      zerodb._withRetry = async (f) => f();

      let rows = fixtureRows();
      const deleted = [];
      zerodb.client = {
        async post(url) {
          if (url.endsWith('/query')) {
            return { data: { data: rows.map((r) => ({ ...r })), total: rows.length } };
          }
          return { data: {} };
        },
        async get(url) {
          const id = url.split('/rows/')[1];
          const row = rows.find((r) => r.row_id === id);
          return { data: row ? { ...row } : {} };
        },
        async delete(url) {
          const id = url.split('/rows/')[1];
          deleted.push(id);
          rows = rows.filter((r) => r.row_id !== id);
          return { data: {} };
        }
      };

      const { svc } = loadService();
      const result = await svc.cleanupOldRecords(90);
      return { result, deleted: deleted.sort() };
    };

    it('deletes exactly the two old rows, one per pass', async () => {
      const { deleted } = await run();
      expect(deleted).toEqual(['current-old', 'legacy-old']);
    });

    it('never deletes the recent legacy row or a row whose createdAt is recent', async () => {
      const { deleted } = await run();
      expect(deleted).not.toContain('legacy-new');
      expect(deleted).not.toContain('current-new');
    });
  });
});
