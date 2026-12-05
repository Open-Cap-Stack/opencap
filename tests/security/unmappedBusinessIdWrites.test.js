'use strict';

/**
 * Issue #1748 Finding 2, part 2 — four more models minted a prefixed business
 * id, were absent from `databaseAdapter._businessIdField`, and passed that raw
 * id to `findByIdAndUpdate`/`findByIdAndDelete`. 14 write sites between them.
 *
 * `findById*` resolves `_id`, then `row_id`, then the model's business-id
 * field. With no map entry the third step cannot run, so `_resolveById`
 * returns `null` — which since #1452 means "matched nothing". The write never
 * issues and the caller is told nothing.
 *
 * ## WHY THIS SUITE EXISTS ALONGSIDE businessIdResolutionGuard
 *
 * That guard derives its cases from the map, so it already proves each new
 * entry RESOLVES. What it does not prove is that the resolution reaches the
 * WRITE and changes the stored row — which is the whole symptom. A map entry
 * that resolved but whose write still missed would leave that guard green.
 *
 * So these tests assert THE STORED ROW after the call, over a store that
 * honours a `row_id` filter and refuses anything else — the way the real
 * `updateRows` behaves (services/zerodbService.js:1586).
 *
 * ## THE READ/WRITE ASYMMETRY IS THE POINT
 *
 * Every one of these services reads the record first via
 * `findOne({ <businessId> })` — which WORKS, because that is filter position —
 * runs its ownership check on the result, and then writes by id. So the guard
 * passes, the handler is confident, and the write silently does nothing. Each
 * test below asserts the read still works as well as the write, because a fix
 * that broke the read would be an availability regression (#1007).
 */

const path = require('path');

// tests/setup.js mocks zerodbService repo-wide; this suite drives the REAL
// adapter against a real-shaped store, so it must opt out (that file's own
// docblock asks for exactly this). #1512 records four suites that produced
// false failures by getting this path spelling wrong.
jest.unmock('../../services/zerodbService');

const REPO = path.join(__dirname, '../..');

/**
 * A store that behaves like ZeroDB: `row_id` is a top-level column and the only
 * thing a write can be addressed by; business fields live in `row_data` and are
 * matchable only in FILTER position.
 */
const makeStore = () => {
  const rows = new Map();
  return {
    rows,
    add(rowId, data) {
      rows.set(rowId, { row_id: rowId, row_data: { ...data } });
      return rowId;
    },
    field(rowId, key) {
      return rows.get(rowId)?.row_data?.[key];
    },
    install(zerodb) {
      zerodb.useLocalFallback = false;
      zerodb.projectId = 'guard-proj';
      zerodb._ensureInitialized = async () => {};
      zerodb.initialize = async () => {};

      zerodb.queryTable = async (_t, o = {}) => {
        const f = o.filter || {};
        const matched = [...rows.values()].filter((r) =>
          Object.entries(f).every(([k, v]) =>
            (k === 'row_id' ? r.row_id === v : r.row_data[k] === v))
        );
        const skip = o.skip || 0;
        return { data: matched.slice(skip, skip + (o.limit || 100)), total: matched.length };
      };
      zerodb.queryRows = zerodb.queryTable;

      // Mirrors the real fast path: ONLY a row_id filter can write.
      zerodb.updateRows = async (_t, o) => {
        const f = o.filter || {};
        if (f.row_id && rows.has(f.row_id)) {
          Object.assign(rows.get(f.row_id).row_data, o.update);
          return { modified_count: 1, matched_count: 1 };
        }
        return { modified_count: 0, matched_count: 0 };
      };
      zerodb.deleteRows = async (_t, o) => {
        const f = o.filter || {};
        return rows.delete(f.row_id) ? { deleted_count: 1 } : { deleted_count: 0 };
      };
      zerodb.deleteRowById = async (_t, id) =>
        (rows.delete(id) ? { deleted_count: 1 } : { deleted_count: 0 });
    }
  };
};

const withAdapter = async (fn) => {
  jest.resetModules();
  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const store = makeStore();
  store.install(zerodb);

  // eslint-disable-next-line global-require
  const adapter = require(path.join(REPO, 'services/databaseAdapter'));
  adapter.initialized = true; // the token guard, not the behaviour under test

  return fn({ adapter, store });
};

/**
 * Each model: the business-id field, a realistic prefixed value, and the field
 * a write actually mutates in production.
 */
// #2189: ScheduledReport and ReportExecution were the first two CASES here,
// exercising their entries in databaseAdapter's _businessIdField map. The whole
// report-scheduling subsystem is dead (no route, no job, no caller) and was
// deleted, including those two adapter map entries, so the cases and the two
// dedicated describes below (ReportExecution own-id, ScheduledReport delete)
// are removed with it. The remaining SecondaryTransaction / SecondaryMarketListing
// cases are unaffected.
const CASES = [
  {
    model: 'SecondaryTransaction',
    field: 'transactionId',
    businessId: 'TXN-AAAA1111',
    seed: { companyId: 'COMP-A', status: 'in_escrow', numberOfShares: 500 },
    write: { status: 'completed' },
    assertField: 'status',
    was: 'in_escrow',
    becomes: 'completed',
    why: 'a share transfer stays recorded as pending after it completed'
  },
  {
    model: 'SecondaryMarketListing',
    field: 'listingId',
    businessId: 'LST-BBBB2222',
    seed: { companyId: 'COMP-A', status: 'active', numberOfShares: 1000 },
    write: { status: 'withdrawn' },
    assertField: 'status',
    was: 'active',
    becomes: 'withdrawn',
    why: 'a withdrawn listing stays live on the secondary market'
  }
];

describe('Issue #1748 — a raw business id must reach the write, not silently miss', () => {
  describe.each(CASES)('$model ($why)', (c) => {
    it(`is mapped to '${c.field}'`, async () => {
      await withAdapter(async ({ adapter }) => {
        expect(adapter._businessIdField(c.model)).toBe(c.field);
      });
    });

    it('findOne by the business id works — the read was never the problem', async () => {
      // Asserted so a later "fix" that changed the read instead of the write
      // cannot pass. The read working is precisely why this was silent.
      await withAdapter(async ({ adapter, store }) => {
        store.add('row-1', { [c.field]: c.businessId, ...c.seed });
        const found = await adapter.findOne(c.model, { [c.field]: c.businessId });
        expect(found?.[c.field]).toBe(c.businessId);
      });
    });

    it('THE SYMPTOM: findByIdAndUpdate by the business id CHANGES THE STORED ROW', async () => {
      await withAdapter(async ({ adapter, store }) => {
        store.add('row-1', { [c.field]: c.businessId, ...c.seed });
        expect(store.field('row-1', c.assertField)).toBe(c.was);

        const result = await adapter.findByIdAndUpdate(
          c.model, c.businessId, c.write, { new: true }
        );

        // Pre-fix: result null, stored value unchanged, caller told nothing.
        expect(result).not.toBeNull();
        expect(store.field('row-1', c.assertField)).toBe(c.becomes);
      });
    });

    it('resolves by row_id too — the map entry must not displace the real column', async () => {
      await withAdapter(async ({ adapter, store }) => {
        store.add('row-1', { [c.field]: c.businessId, ...c.seed });
        const result = await adapter.findByIdAndUpdate(
          c.model, 'row-1', c.write, { new: true }
        );
        expect(result).not.toBeNull();
        expect(store.field('row-1', c.assertField)).toBe(c.becomes);
      });
    });

    it('a genuinely unknown id still misses, rather than matching something', async () => {
      // The availability/safety pair: a map entry must not widen a lookup into
      // matching the wrong row. #818 was a real data-loss incident of that
      // shape, and #1142 the false-404 mirror.
      await withAdapter(async ({ adapter, store }) => {
        store.add('row-1', { [c.field]: c.businessId, ...c.seed });
        const result = await adapter.findByIdAndUpdate(
          c.model, `${c.businessId}-NOPE`, c.write, { new: true }
        );
        expect(result).toBeNull();
        expect(store.field('row-1', c.assertField)).toBe(c.was);
      });
    });

    it('does not resolve a row belonging to another model on the same id space', async () => {
      // Each of these tables is its own; this asserts the entry keys on the
      // model's OWN field rather than anything it merely carries.
      await withAdapter(async ({ adapter, store }) => {
        store.add('row-1', { [c.field]: c.businessId, ...c.seed });
        const result = await adapter.findByIdAndUpdate(
          c.model, 'RS-DEADBEEF-WRONG', c.write, { new: true }
        );
        expect(result).toBeNull();
      });
    });
  });

  describe('Invoice is deliberately NOT mapped', () => {
    it('stays unmapped, because its call sites pass a resolved row key', async () => {
      // Both billingService sites pass `billingRowKey(existing)`, not a raw
      // `INV-`. A map entry would be a change with no call site to justify it.
      // Pinned so a later sweep adding entries "for consistency" has to argue
      // with this test — #1748's own ledger flags the same false positive for
      // BulkMessage, and the per-call-site check is the only way to tell.
      await withAdapter(async ({ adapter }) => {
        expect(adapter._businessIdField('Invoice')).toBeNull();
      });
    });
  });

  describe('the table-name drift is NOT touched here (#1023)', () => {
    it('both still resolve to a SINGULAR fallback table name', async () => {
      // Recorded, not fixed. `_modelToTableName`'s pluralisation fallback gives
      // singular names for these while the models declare the plurals — that
      // split is #1023's subject and is blocked on an escalated credential.
      // Adding a map entry does not fix it, and fixing it would not make a
      // business id resolvable: the two bugs are independent. Pinned so nobody
      // "tidies" it as a side effect of touching the business-id map and
      // silently changes which table is read.
      //
      // #2189: ScheduledReport and ReportExecution were also pinned here (the
      // latter as the one case with an explicit plural map entry). Both models
      // are deleted with the dead report-scheduling subsystem — including
      // ReportExecution's `_modelToTableName` entry — so their assertions are
      // removed. The two below are unaffected by that deletion.
      await withAdapter(async ({ adapter }) => {
        expect(adapter._modelToTableName('SecondaryTransaction')).toBe('secondary_transaction');
        expect(adapter._modelToTableName('SecondaryMarketListing'))
          .toBe('secondary_market_listing');
      });
    });
  });
});
