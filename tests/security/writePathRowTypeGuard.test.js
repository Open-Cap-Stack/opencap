/**
 * Issue #1675 — row-type guards were READ-ONLY, so a write could reach a row
 * the guard on the very same model had just refused.
 *
 * The shared-physical-table series (#1398 `securities`, #1613
 * `financial_reports`, #1626 `stakeholders`, #1636 items 1-3
 * `audit_logs`/`valuations`/`companies`) added row-type predicates to each
 * model's `find`/`findOne`/`findById`. The base class's four write seams
 * resolve their target row independently:
 *
 *     models/base/ZeroDBModel.js
 *       updateOne(query, …)   ->  const doc  = await this.findOne(query);
 *       updateMany(query, …)  ->  const docs = await this.find(query);
 *       deleteOne(query)      ->  const doc  = await this.findOne(query);
 *       deleteMany(query)     ->  const docs = await this.find(query);
 *
 * ## Why the model's guard never applied there — two different objects
 *
 * Each model exports a plain object literal (`{ ...baseModel, … }`). Its
 * guarded `findOne` is an own property OF THAT LITERAL. Its `deleteOne` is the
 * base method already bound to the base INSTANCE (`createModel` pre-binds every
 * prototype method, `ZeroDBModel.js:1223`). So `this.findOne` inside
 * `deleteOne` resolves on the base instance, which never received the guard.
 * The guard and the lookup live on different objects.
 *
 * Recorded because the obvious reading is wrong and cost a retraction while
 * filing #1675: the pre-binding does NOT by itself cause this. `bind` fixes the
 * receiver, but `this.findOne` is still a dynamic property lookup, so patching
 * `findOne` *on the base instance* IS observed by `updateOne`. A test below
 * pins that distinction so nobody re-derives it the wrong way.
 *
 * ## The fix: an OPT-IN predicate registered on the base instance
 *
 * A model registers its existing read predicate via `setRowTypeGuard`, and the
 * four seams honour it. Opt-in, defaulting to exactly today's behaviour, which
 * is deliberate rather than timid: ~122 models share this base class, and a
 * default-on filter would be the availability regression #1658 correctly warns
 * about — a legitimate update that silently stops landing is worse than the
 * current state. A write guard destroys availability where a read guard merely
 * hides rows.
 *
 * Predicates stay per-model and re-use each model's read predicate, so the two
 * sides cannot drift apart — and so `ValuationPartner`'s deliberate
 * `companyId: null` global partners stay handled by its own `partnerId`
 * predicate rather than by a shared rule that would silently drop them.
 */
process.env.SKIP_DB_SETUP = 'true';

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Drive a real base-model instance with a stubbed transport, capturing the
 * WRITES it issues.
 *
 * Stubs the transport rather than the model, so what is under test is the base
 * class's own resolution behaviour. `_ensureInitialized` is stubbed because it
 * reaches the network before any read and 401s on the expired credential
 * tracked by #1409 — without that, none of these paths is reachable at all.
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

  // `updateOne`/`updateMany` do not go through a named service method: they
  // call `zerodbService._withRetry(() => zerodbService.client.put(url, …))`
  // directly (ZeroDBModel:756). So the update seam has to be stubbed at the
  // HTTP client, and the row id is recovered from the URL path.
  original._withRetry = zerodb._withRetry;
  zerodb._withRetry = async (fn) => fn();
  original.client = zerodb.client;
  original.projectId = zerodb.projectId;
  zerodb.projectId = zerodb.projectId || 'proj-test';
  zerodb.client = {
    put: async (url, body) => {
      const rowId = String(url).split('/rows/')[1];
      writes.push({ method: 'client.put', table: 'rows', args: [rowId, body] });
      return { data: { ok: true } };
    },
    patch: async (url, body) => {
      const rowId = String(url).split('/rows/')[1];
      writes.push({ method: 'client.patch', table: 'rows', args: [rowId, body] });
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

/** A Company row: the row that must never be written through Migration. */
const companyRow = () => ({
  companyId: 'company_real_1',
  CompanyName: 'Real Co',
  name: '001-initial',
  row_id: 'row-company'
});

/** A genuine migration row, for the legitimate-write path. */
const migrationRow = () => ({
  name: '001-initial',
  applied: false,
  _type: 'migration',
  row_id: 'row-migration'
});

describe('Issue #1675 — write seams honour the model row-type guard', () => {
  // ========================================================================
  // The reproduction from the issue body, as a test.
  // ========================================================================
  describe('the reported destructive case', () => {
    it('Migration.deleteByName does NOT delete a Company row carrying a colliding name', async () => {
      // On main at 4ba7433c this issued deleteRowById("companies", "row-company")
      // while Migration.findByName correctly returned null for the same key.
      const { writes, result } = await withStubbedTransport([companyRow()], async () => {
        const Migration = require(path.join(REPO, 'models/Migration'));

        // The guarded READ already refuses it — asserted here so the test
        // cannot be read as being about the read guard.
        const read = await Migration.findByName('001-initial');
        expect(read).toBeNull();

        return Migration.deleteByName('001-initial');
      });

      const companyDeletes = writes.filter(
        (w) => w.method === 'deleteRowById' && w.args.includes('row-company')
      );

      expect(companyDeletes).toHaveLength(0);
      expect(result.deletedCount).toBe(0);
    });

    it('Migration.deleteByName STILL deletes a genuine migration row', async () => {
      // The availability half, which matters at least as much: the guard must
      // refuse only rows positively belonging to another model.
      const { writes, result } = await withStubbedTransport([migrationRow()], async () => {
        const Migration = require(path.join(REPO, 'models/Migration'));
        return Migration.deleteByName('001-initial');
      });

      expect(result.deletedCount).toBe(1);
      expect(
        writes.some((w) => w.method === 'deleteRowById' && w.args.includes('row-migration'))
      ).toBe(true);
    });

    it('with BOTH rows present, only the migration row is deleted', async () => {
      const { writes } = await withStubbedTransport([companyRow(), migrationRow()], async () => {
        const Migration = require(path.join(REPO, 'models/Migration'));
        return Migration.deleteByName('001-initial');
      });

      const targets = writes
        .filter((w) => w.method === 'deleteRowById')
        .flatMap((w) => w.args);

      expect(targets).toContain('row-migration');
      expect(targets).not.toContain('row-company');
    });
  });

  // ========================================================================
  // The base-class contract, exercised directly rather than through a model.
  // ========================================================================
  describe('the base seams, driven directly', () => {
    const guardTo = (keyField) => (row) => Boolean(row && typeof row === 'object' && row[keyField]);

    it('deleteOne refuses a row the registered guard rejects', async () => {
      const { writes, result } = await withStubbedTransport([companyRow()], async ({ base }) => {
        const m = base.createModel('companies', {});
        m.setRowTypeGuard(guardTo('TrackID'));
        return m.deleteOne({ name: '001-initial' });
      });

      expect(result.deletedCount).toBe(0);
      expect(writes).toHaveLength(0);
    });

    it('updateOne refuses a row the registered guard rejects', async () => {
      const { writes, result } = await withStubbedTransport([companyRow()], async ({ base }) => {
        const m = base.createModel('companies', {});
        m.setRowTypeGuard(guardTo('TrackID'));
        return m.updateOne({ name: '001-initial' }, { $set: { applied: true } });
      });

      expect(result.modifiedCount).toBe(0);
      expect(result.matchedCount).toBe(0);
      expect(writes).toHaveLength(0);
    });

    it('deleteMany refuses rows the registered guard rejects — the unbounded case', async () => {
      const { writes, result } = await withStubbedTransport(
        [companyRow(), companyRow(), companyRow()],
        async ({ base }) => {
          const m = base.createModel('companies', {});
          m.setRowTypeGuard(guardTo('TrackID'));
          return m.deleteMany({});
        }
      );

      expect(result.deletedCount).toBe(0);
      expect(writes).toHaveLength(0);
    });

    it('updateMany refuses rows the registered guard rejects — the unbounded case', async () => {
      const { writes, result } = await withStubbedTransport(
        [companyRow(), companyRow()],
        async ({ base }) => {
          const m = base.createModel('companies', {});
          m.setRowTypeGuard(guardTo('TrackID'));
          return m.updateMany({}, { $set: { applied: true } });
        }
      );

      expect(result.modifiedCount).toBe(0);
      expect(writes).toHaveLength(0);
    });

    it('deleteMany writes only the rows the guard ACCEPTS, not all-or-nothing', async () => {
      // A mixed batch must not be refused wholesale: the legitimate rows still
      // have to be written, or the guard becomes an availability outage on any
      // table that happens to hold a foreign row.
      const { writes } = await withStubbedTransport(
        [companyRow(), migrationRow()],
        async ({ base }) => {
          const m = base.createModel('companies', {});
          m.setRowTypeGuard((row) => Boolean(row && !row.companyId && row.name));
          return m.deleteMany({});
        }
      );

      const targets = writes.filter((w) => w.method === 'deleteRowById').flatMap((w) => w.args);
      expect(targets).toContain('row-migration');
      expect(targets).not.toContain('row-company');
    });
  });

  // ========================================================================
  // Opt-in, and the default must be exactly today's behaviour. ~122 models
  // share this base class; a default-on filter would be an availability
  // regression, which is the one outcome worse than the bug.
  // ========================================================================
  describe('opt-in: a model that registers nothing is unchanged', () => {
    it('deleteOne still writes when no guard is registered', async () => {
      const { writes, result } = await withStubbedTransport([companyRow()], async ({ base }) => {
        const m = base.createModel('companies', {});
        return m.deleteOne({ name: '001-initial' });
      });

      expect(result.deletedCount).toBe(1);
      expect(writes.some((w) => w.args.includes('row-company'))).toBe(true);
    });

    it('updateOne still writes when no guard is registered', async () => {
      const { result } = await withStubbedTransport([companyRow()], async ({ base }) => {
        const m = base.createModel('companies', {});
        return m.updateOne({ name: '001-initial' }, { $set: { applied: true } });
      });

      expect(result.matchedCount).toBe(1);
    });

    it('a guard that accepts everything is equivalent to no guard', async () => {
      const { result } = await withStubbedTransport([companyRow()], async ({ base }) => {
        const m = base.createModel('companies', {});
        m.setRowTypeGuard(() => true);
        return m.deleteOne({ name: '001-initial' });
      });

      expect(result.deletedCount).toBe(1);
    });
  });

  // ========================================================================
  // Robustness. A guard that throws, or is handed junk, must not take the
  // write path down — and must not fail OPEN either.
  // ========================================================================
  describe('the guard itself cannot break the write path', () => {
    it('a non-function passed to setRowTypeGuard is ignored rather than fatal', async () => {
      const { result } = await withStubbedTransport([companyRow()], async ({ base }) => {
        const m = base.createModel('companies', {});
        m.setRowTypeGuard('not a function');
        return m.deleteOne({ name: '001-initial' });
      });

      // Ignored => behaves as un-guarded, which is the documented default.
      expect(result.deletedCount).toBe(1);
    });

    it('a guard that THROWS fails closed, and does not propagate', async () => {
      // Failing closed is the right call for a write: refusing a write that
      // might be wrong is recoverable; performing one that is wrong is not.
      const { writes, result } = await withStubbedTransport([companyRow()], async ({ base }) => {
        const m = base.createModel('companies', {});
        m.setRowTypeGuard(() => {
          throw new Error('predicate blew up');
        });
        return m.deleteOne({ name: '001-initial' });
      });

      expect(result.deletedCount).toBe(0);
      expect(writes).toHaveLength(0);
    });

    it('setRowTypeGuard can be cleared with null, restoring the default', async () => {
      const { result } = await withStubbedTransport([companyRow()], async ({ base }) => {
        const m = base.createModel('companies', {});
        m.setRowTypeGuard((row) => Boolean(row.TrackID));
        m.setRowTypeGuard(null);
        return m.deleteOne({ name: '001-initial' });
      });

      expect(result.deletedCount).toBe(1);
    });
  });

  // ========================================================================
  // The availability regression this fix's OWN first revision introduced.
  // Kept as its own block because it is the failure mode most likely to be
  // reintroduced by someone simplifying the guard.
  // ========================================================================
  describe('a foreign row must not HIDE a genuine one', () => {
    it('deleteOne reaches the genuine row even when a foreign row sorts first', async () => {
      // First revision: `findOne` fetched `limit: 1`, got the foreign row,
      // the guard correctly refused to write it — and nothing was deleted at
      // all, including the genuine row that was right behind it. A guard that
      // turns into an availability outage is worse than the bug.
      const { writes } = await withStubbedTransport([companyRow(), migrationRow()], async () => {
        const Migration = require(path.join(REPO, 'models/Migration'));
        return Migration.deleteByName('001-initial');
      });

      const targets = writes.filter((w) => w.method === 'deleteRowById').flatMap((w) => w.args);
      expect(targets).toContain('row-migration');
      expect(targets).not.toContain('row-company');
    });

    it('findOne skips a foreign row rather than returning null', async () => {
      const { result } = await withStubbedTransport(
        [companyRow(), migrationRow()],
        async ({ base }) => {
          const m = base.createModel('companies', {});
          m.setRowTypeGuard((row) => Boolean(row && !row.companyId && row.name));
          return m.findOne({ name: '001-initial' });
        }
      );

      expect(result).not.toBeNull();
      expect(result.row_id).toBe('row-migration');
    });

    it('with NO guard registered, findOne still fetches limit 1 — unchanged for ~122 models', async () => {
      // The probe limit widens only when a guard is registered. Asserted so a
      // later simplification cannot quietly make every model on this base
      // class read 200 rows per findOne.
      let observedLimit;
      await withStubbedTransport([companyRow()], async ({ base, zerodb }) => {
        const m = base.createModel('companies', {});
        const realFind = m.find;
        m.find = async (q, o) => {
          if (observedLimit === undefined) observedLimit = o && o.limit;
          return realFind(q, o);
        };
        return m.findOne({ name: '001-initial' });
      });

      expect(observedLimit).toBe(1);
    });
  });

  // ========================================================================
  // The mechanism itself, pinned so the wrong derivation is not repeated.
  // ========================================================================
  describe('the mechanism, pinned', () => {
    it('a model exports a guarded findOne on the literal but a base-bound deleteOne', () => {
      const Migration = require(path.join(REPO, 'models/Migration'));

      // This asymmetry IS the bug: the guard is on the literal, the receiver
      // is the base instance.
      expect(Migration.findOne.name).not.toMatch(/bound /);
      expect(Migration.deleteOne.name).toMatch(/bound /);
    });

    it('patching findOne on the BASE INSTANCE is observed — so pre-binding alone is not the cause', async () => {
      // The correction recorded in #1675: `bind` fixes the receiver but
      // `this.findOne` is still a dynamic lookup. Asserting it so a future
      // reader does not "fix" this by unbinding, which would not help.
      await withStubbedTransport([companyRow()], async ({ base }) => {
        const m = base.createModel('companies', {});
        let hits = 0;
        m.findOne = async () => {
          hits += 1;
          return null;
        };

        await m.deleteOne({ name: '001-initial' });
        expect(hits).toBeGreaterThan(0);
      });
    });

    it('setRowTypeGuard is available on every model built by createModel', () => {
      const base = require(path.join(REPO, 'models/base/ZeroDBModel'));
      const m = base.createModel('anything', {});

      expect(typeof m.setRowTypeGuard).toBe('function');
    });
  });
});
