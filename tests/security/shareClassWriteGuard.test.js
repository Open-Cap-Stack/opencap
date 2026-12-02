'use strict';

/**
 * Issue #1675 residual — `models/ShareClass.js` exports the base model's write
 * seams (updateOne / updateMany / deleteOne / deleteMany, plus the
 * findOneAnd* / findByIdAnd* wrappers built on them) with NO row-type guard.
 *
 * `ShareClass` shares the physical `securities` table with SAFE, SAFEConversion
 * and EquityPlan (#1398). Its reads were fixed with `isShareClassRow`, but that
 * predicate lives on the exported literal; the write seams resolve their target
 * through the base INSTANCE's `findOne`/`find`, which never saw it — the exact
 * mechanism #1675 documents at `ZeroDBModel.setRowTypeGuard`.
 *
 * Two shapes, both pinned here:
 *
 *   1. A foreign row (SAFE, equity plan) matching an inert wire filter is
 *      reached by `deleteMany` / `updateMany` — e.g. a `{ companyId }` sweep
 *      deletes every SAFE and equity plan the company has.
 *
 *   2. A SAFE CONVERSION carries `shareClassId` itself — it is the conversion's
 *      required OUTPUT field (models/SAFEConversion.js schema). So the
 *      presence-of-`shareClassId` predicate as first written ACCEPTED it, and
 *      `ShareClass.deleteOne({ shareClassId: 'SC-1' })` could delete the
 *      conversion that issued shares INTO SC-1. The predicate now also rejects
 *      a row carrying `conversionId`, on reads and writes alike.
 */

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Stubs the TRANSPORT, not the model, so what is under test is the base class's
 * own write-path resolution. Mirrors `tests/security/writePathRowTypeGuard.test.js`
 * deliberately: a second private harness for the same mechanism is how two
 * tests for one behaviour drift apart.
 *
 * `_ensureInitialized` is stubbed because it reaches the network before any
 * read and 401s on the expired credential tracked by #1409 — without it none of
 * these paths is reachable at all.
 */
const withStubbedTransport = async (rows, fn) => {
  jest.resetModules();
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const base = require(path.join(REPO, 'models/base/ZeroDBModel'));

  const writes = [];
  const original = {};

  for (const method of ['queryTable', 'queryRows']) {
    if (typeof zerodb[method] === 'function') {
      original[method] = zerodb[method];
      zerodb[method] = async () => ({ rows: typeof rows === 'function' ? rows() : rows });
    }
  }
  for (const method of ['deleteRowById', 'deleteRows', 'updateRows', 'updateRowById']) {
    if (typeof zerodb[method] === 'function') {
      original[method] = zerodb[method];
      zerodb[method] = async (table, ...args) => {
        writes.push({ method, table, args });
        return { ok: true, updated: 1, deleted: 1 };
      };
    }
  }

  original._withRetry = zerodb._withRetry;
  zerodb._withRetry = async (f) => f();
  original.client = zerodb.client;
  original.projectId = zerodb.projectId;
  zerodb.projectId = zerodb.projectId || 'proj-test';
  zerodb.client = {
    put: async (url, body) => {
      writes.push({ method: 'client.put', table: 'rows', args: [String(url).split('/rows/')[1], body] });
      return { data: { ok: true } };
    },
    patch: async (url, body) => {
      writes.push({ method: 'client.patch', table: 'rows', args: [String(url).split('/rows/')[1], body] });
      return { data: { ok: true } };
    }
  };

  const realEnsure = base.ZeroDBModel.prototype._ensureInitialized;
  base.ZeroDBModel.prototype._ensureInitialized = async function stubEnsure() {
    this._initialized = true;
  };

  try {
    const result = await fn({ base, zerodb, writes });
    return { writes, result };
  } finally {
    base.ZeroDBModel.prototype._ensureInitialized = realEnsure;
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

const COMPANY = 'COMP-1675';

/** A genuine share class, as models/ShareClass.js writes one. */
const shareClassRow = (overrides = {}) => ({
  shareClassId: 'SC-1',
  companyId: COMPANY,
  name: 'Series A Preferred',
  classType: 'preferred',
  authorizedShares: 1000000,
  row_id: 'row-share-class',
  ...overrides
});

/** A SAFE, written by models/SAFE.js into the SAME table. */
const safeRow = () => ({
  safeId: 'SAFE-1',
  companyId: COMPANY,
  investmentAmount: 250000,
  row_id: 'row-safe'
});

/**
 * A SAFE conversion, written by models/SAFEConversion.js into the SAME table.
 * Carries `shareClassId` because its schema REQUIRES it (the output class).
 */
const conversionRow = () => ({
  conversionId: 'CONV-1',
  companyId: COMPANY,
  safeId: 'SAFE-1',
  shareClassId: 'SC-1',
  sharesIssued: 100000,
  row_id: 'row-conversion'
});

/** An equity plan, written by models/EquityPlanModel.js into the SAME table. */
const equityPlanRow = () => ({
  planId: 'PLAN-1',
  companyId: COMPANY,
  _type: 'equity_plan',
  row_id: 'row-plan'
});

const deletedRowIds = (writes) => writes
  .filter((w) => w.method === 'deleteRowById')
  .map((w) => w.args[0]);

/** Every row id any write method touched, whatever transport it used. */
const touchedRowIds = (writes) => writes.map((w) => JSON.stringify(w.args)).join('\n');

const loadShareClass = () => require(path.join(REPO, 'models/ShareClass'));

describe('#1675 residual — ShareClass registers a write-side row-type guard', () => {
  describe('deleteOne', () => {
    it('does NOT delete a SAFE conversion carrying the same shareClassId', async () => {
      const { writes } = await withStubbedTransport([conversionRow()], async () => (
        loadShareClass().deleteOne({ shareClassId: 'SC-1' })
      ));
      expect(deletedRowIds(writes)).not.toContain('row-conversion');
      expect(writes).toHaveLength(0);
    });

    it('skips the conversion and deletes the genuine share class behind it', async () => {
      // Availability half: the guard must SKIP a foreign row, not stop at it.
      const { writes } = await withStubbedTransport(
        [conversionRow(), shareClassRow()],
        async () => loadShareClass().deleteOne({ shareClassId: 'SC-1' })
      );
      expect(deletedRowIds(writes)).toEqual(['row-share-class']);
    });

    it('STILL deletes a genuine share class', async () => {
      const { writes } = await withStubbedTransport([shareClassRow()], async () => (
        loadShareClass().deleteOne({ shareClassId: 'SC-1' })
      ));
      expect(deletedRowIds(writes)).toContain('row-share-class');
    });
  });

  describe('deleteMany — unbounded, so the worst seam to leave open', () => {
    it('a companyId sweep deletes only share classes, never SAFEs/conversions/plans', async () => {
      const { writes } = await withStubbedTransport(
        [safeRow(), conversionRow(), equityPlanRow(), shareClassRow()],
        async () => loadShareClass().deleteMany({ companyId: COMPANY })
      );
      expect(deletedRowIds(writes)).toEqual(['row-share-class']);
    });
  });

  describe('updateOne / updateMany', () => {
    it('updateOne does NOT write a SAFE conversion carrying the same shareClassId', async () => {
      const { writes, result } = await withStubbedTransport([conversionRow()], async () => (
        loadShareClass().updateOne({ shareClassId: 'SC-1' }, { $set: { name: 'Renamed' } })
      ));
      expect(writes).toHaveLength(0);
      expect(result.matchedCount).toBe(0);
    });

    it('updateOne STILL writes a genuine share class', async () => {
      const { writes } = await withStubbedTransport([shareClassRow()], async () => (
        loadShareClass().updateOne({ shareClassId: 'SC-1' }, { $set: { name: 'Renamed' } })
      ));
      expect(writes.length).toBeGreaterThan(0);
      expect(touchedRowIds(writes)).toContain('row-share-class');
    });

    it('updateMany over a companyId touches only the share class', async () => {
      const { writes } = await withStubbedTransport(
        [safeRow(), conversionRow(), equityPlanRow(), shareClassRow()],
        async () => loadShareClass().updateMany({ companyId: COMPANY }, { $set: { name: 'X' } })
      );
      const touched = touchedRowIds(writes);
      expect(touched).toContain('row-share-class');
      for (const foreign of ['row-safe', 'row-conversion', 'row-plan']) {
        expect(touched).not.toContain(foreign);
      }
    });
  });

  describe('reads share the predicate, so the two sides cannot drift', () => {
    it('findOne skips a conversion carrying the same shareClassId', async () => {
      const { result } = await withStubbedTransport(
        [conversionRow(), shareClassRow()],
        async () => loadShareClass().findOne({ shareClassId: 'SC-1' })
      );
      expect(result.row_id).toBe('row-share-class');
    });

    it('findByCompany excludes a conversion even though it carries shareClassId', async () => {
      const { result } = await withStubbedTransport(
        [conversionRow(), shareClassRow()],
        async () => loadShareClass().findByCompany(COMPANY)
      );
      expect(result.map((r) => r.row_id)).toEqual(['row-share-class']);
    });
  });
});
