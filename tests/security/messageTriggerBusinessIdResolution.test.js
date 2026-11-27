'use strict';

/**
 * Issue #1748 Finding 2, part 3 — `MessageTrigger`.
 *
 * `models/MessageTrigger.js:137` mints `triggerId = \`trg_${uuidv4()}\``,
 * `createTrigger` returns the created row (so the client holds `trg_…`), and
 * all NINE `:id` handlers in `controllers/messageTriggerController.js` resolve
 * through `resolveOwnedTrigger` -> `findById('MessageTrigger', req.params.id)`.
 * The model was absent from `databaseAdapter._businessIdField`, so
 * `_resolveById`'s third step could not run and every one of them answered 404
 * on the only id the API hands out.
 *
 * ## WHY THIS MODEL GETS ITS OWN SUITE
 *
 * `unmappedBusinessIdWrites.test.js` covers this family at the ADAPTER level,
 * which is the right altitude for the four models it handles: their routes are
 * unmounted, so adapter behaviour is all there is to assert.
 *
 * `MessageTrigger`'s route IS mounted (`app.js:1234` ->
 * `/api/v1/message-triggers`), and that is its distinguishing fact — it is the
 * only model in this issue that was reachable in production. An adapter-level
 * test cannot show that, so the second describe below drives the REAL
 * controller handlers and asserts the HTTP status a client actually received.
 *
 * ## THIS IS THE 404 CLASS, NOT THE SILENT-NO-OP CLASS
 *
 * Asserted explicitly below, because the distinction is the whole severity
 * argument and this issue has already had it stated wrongly once. `Webhook`
 * and `ScheduledReport` wrote by a raw business id with no prior resolve, so
 * the write silently missed and the caller was told it succeeded.
 * `resolveOwnedTrigger` (added by #1102 for ownership) runs BEFORE every write
 * and returns early on null, which converts the same root cause into a loud
 * 404. A 404 is much better than a silent no-op; the tests pin that it stays a
 * 404 and never becomes a false success.
 *
 * The one genuinely silent site is `triggerEngineService.js:687`, whose own
 * comment says "`triggerId` is the business id — `databaseAdapter._resolveById`
 * can look it up". It could not: that is Finding 1's shape (a fix written
 * against a map entry nobody added), and it is covered here too.
 */

const path = require('path');

// tests/setup.js mocks zerodbService repo-wide; this suite drives the REAL
// adapter against a real-shaped store, so it must opt out. The path spelling
// matters — #1512 records four suites that produced false failures by getting
// this relative path wrong.
jest.unmock('../../services/zerodbService');

const REPO = path.join(__dirname, '../..');

const TRIGGER_ID = 'trg_11111111-2222-3333-4444-555555555555';
const ROW_ID = 'row-abc';

/**
 * A store that behaves like ZeroDB: `row_id` is a top-level column and the only
 * thing a write can be addressed by; business fields live in `row_data` and are
 * matchable only in FILTER position. Mirrors `zerodbService.updateRows`'
 * fast path, and is the same shape `unmappedBusinessIdWrites.test.js` uses.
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
            (k === 'row_id' ? r.row_id === v : r.row_data[k] === v)));
        const skip = o.skip || 0;
        return { data: matched.slice(skip, skip + (o.limit || 100)), total: matched.length };
      };
      zerodb.queryRows = zerodb.queryTable;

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

const SEED = {
  triggerId: TRIGGER_ID,
  name: 'Vesting reminder',
  description: '',
  eventType: 'vesting',
  triggerType: 'immediate',
  companyId: 'COMP-A',
  isActive: true,
  fireCount: 0,
  messageTemplate: { subject: 'Vesting', body: 'Your shares vested', variables: [] },
  deliveryChannels: ['in_app']
};

const withRig = async (fn) => {
  jest.resetModules();
  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const store = makeStore();
  store.install(zerodb);

  // eslint-disable-next-line global-require
  const adapter = require(path.join(REPO, 'services/databaseAdapter'));
  adapter.initialized = true; // the token guard, not the behaviour under test

  // eslint-disable-next-line global-require
  const controller = require(path.join(REPO, 'controllers/messageTriggerController'));

  return fn({ adapter, store, controller });
};

/** Minimal Express double that records the status and body a client would see. */
const makeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

// `admin` is company-scoped, not platform-wide, so this user passes
// `isCompanyScopeSatisfied` for COMP-A only — the scope check is not what is
// under test here, and must not be what makes these pass.
const USER = { _id: 'u1', role: 'admin', companyId: 'COMP-A' };

describe('Issue #1748 — MessageTrigger resolves by the triggerId its API hands out', () => {
  describe('adapter level', () => {
    it("is mapped to 'triggerId'", async () => {
      await withRig(async ({ adapter }) => {
        expect(adapter._businessIdField('MessageTrigger')).toBe('triggerId');
      });
    });

    it('findOne by triggerId works — the read in FILTER position was never broken', async () => {
      // This is precisely why the bug was confusing rather than obvious: the
      // list/create paths and every `find({ triggerId })` in
      // triggerEngineService worked, so the model looked fine.
      await withRig(async ({ adapter, store }) => {
        store.add(ROW_ID, SEED);
        const found = await adapter.findOne('MessageTrigger', { triggerId: TRIGGER_ID });
        expect(found?.triggerId).toBe(TRIGGER_ID);
      });
    });

    it('THE SYMPTOM: findById by the advertised triggerId returns the row', async () => {
      await withRig(async ({ adapter, store }) => {
        store.add(ROW_ID, SEED);
        const found = await adapter.findById('MessageTrigger', TRIGGER_ID);
        // Pre-fix: null, because `_resolveById`'s third step needs a map entry.
        expect(found).not.toBeNull();
        expect(found.triggerId).toBe(TRIGGER_ID);
      });
    });

    it('still resolves by row_id — the entry must not displace the real column', async () => {
      await withRig(async ({ adapter, store }) => {
        store.add(ROW_ID, SEED);
        const found = await adapter.findById('MessageTrigger', ROW_ID);
        expect(found?.triggerId).toBe(TRIGGER_ID);
      });
    });

    it('an unknown id still misses rather than matching something', async () => {
      // The availability/safety pair: an entry must not widen a lookup into
      // matching the wrong row. #818 was a real data-loss incident of that
      // shape. ZeroDB substring-matches string fields, so the suffix case below
      // is the one that actually bites — `_resolveById` re-checks exact
      // equality for this reason.
      await withRig(async ({ adapter, store }) => {
        store.add(ROW_ID, SEED);
        expect(await adapter.findById('MessageTrigger', `${TRIGGER_ID}-NOPE`)).toBeNull();
        expect(await adapter.findById('MessageTrigger', 'trg_')).toBeNull();
      });
    });

    it('a prefix of a real triggerId does not resolve to it', async () => {
      // Non-vacuity for the exact-match re-check in `_resolveById`: the faked
      // store matches exactly, so to exercise that branch the store must
      // substring-match the way ZeroDB really does.
      await withRig(async ({ adapter, store }) => {
        store.add(ROW_ID, SEED);
        // eslint-disable-next-line global-require
        const zerodb = require(path.join(REPO, 'services/zerodbService'));
        const exact = zerodb.queryTable;
        zerodb.queryTable = async (t, o = {}) => {
          const f = o.filter || {};
          if (typeof f.triggerId === 'string') {
            const matched = [...store.rows.values()]
              .filter((r) => String(r.row_data.triggerId).includes(f.triggerId));
            return { data: matched.slice(0, o.limit || 100), total: matched.length };
          }
          return exact(t, o);
        };
        zerodb.queryRows = zerodb.queryTable;

        expect(await adapter.findById('MessageTrigger', 'trg_1111')).toBeNull();
        // ...and the exact id still resolves through the same substring store.
        expect(await adapter.findById('MessageTrigger', TRIGGER_ID)).not.toBeNull();
      });
    });
  });

  describe('through the real controller — the mounted route is this model\'s point', () => {
    // `app.js:1234` mounts this controller at `/api/v1/message-triggers`, which
    // is what separates MessageTrigger from the four models in
    // unmappedBusinessIdWrites.test.js: all of theirs are unmounted and
    // therefore latent, this one was reachable in production.
    const ID_HANDLERS = [
      ['getTriggerById', 'GET /:id'],
      ['updateTrigger', 'PUT /:id'],
      ['activateTrigger', 'POST /:id/activate'],
      ['deactivateTrigger', 'POST /:id/deactivate'],
      ['testTrigger', 'POST /:id/test'],
      ['getTriggerHistory', 'GET /:id/history'],
      ['deleteTrigger', 'DELETE /:id']
    ];

    it.each(ID_HANDLERS)(
      '%s (%s) does not 404 on the advertised triggerId',
      async (handler) => {
        await withRig(async ({ store, controller }) => {
          store.add(ROW_ID, SEED);
          const res = makeRes();
          await controller[handler](
            { params: { id: TRIGGER_ID }, body: { name: 'renamed' }, query: {}, user: USER },
            res
          );
          // Pre-fix: every one of these answered 404 "Trigger not found",
          // because resolveOwnedTrigger's findById could not resolve `trg_…`.
          expect(res.statusCode).not.toBe(404);
        });
      }
    );

    it('activate by triggerId CHANGES THE STORED ROW, not just the response', async () => {
      // A fix that made the handler answer 200 without the write landing would
      // be worse than the 404. Asserting the store is the only way to tell.
      await withRig(async ({ store, controller }) => {
        store.add(ROW_ID, { ...SEED, isActive: false });
        const res = makeRes();
        await controller.activateTrigger(
          { params: { id: TRIGGER_ID }, body: {}, query: {}, user: USER }, res
        );
        expect(res.statusCode).toBe(200);
        expect(store.field(ROW_ID, 'isActive')).toBe(true);
      });
    });

    it('deactivate by triggerId CHANGES THE STORED ROW', async () => {
      await withRig(async ({ store, controller }) => {
        store.add(ROW_ID, SEED);
        const res = makeRes();
        await controller.deactivateTrigger(
          { params: { id: TRIGGER_ID }, body: {}, query: {}, user: USER }, res
        );
        expect(res.statusCode).toBe(200);
        expect(store.field(ROW_ID, 'isActive')).toBe(false);
      });
    });

    it('delete by triggerId actually removes the row', async () => {
      await withRig(async ({ store, controller }) => {
        store.add(ROW_ID, SEED);
        const res = makeRes();
        await controller.deleteTrigger(
          { params: { id: TRIGGER_ID }, body: {}, query: {}, user: USER }, res
        );
        expect(res.statusCode).toBe(200);
        expect(store.rows.has(ROW_ID)).toBe(false);
      });
    });

    it('update by triggerId persists the new field value', async () => {
      await withRig(async ({ store, controller }) => {
        store.add(ROW_ID, SEED);
        const res = makeRes();
        await controller.updateTrigger(
          { params: { id: TRIGGER_ID }, body: { name: 'Renamed trigger' }, query: {}, user: USER },
          res
        );
        expect(res.statusCode).toBe(200);
        expect(store.field(ROW_ID, 'name')).toBe('Renamed trigger');
      });
    });

    it('the ownership 404 is NOT weakened — a foreign company still gets 404', async () => {
      // The map entry must not become a way around #1102's scope check. This is
      // the regression that would matter most: `resolveOwnedTrigger` now
      // actually finds the row, so the scope branch is reached for the first
      // time and has to be the thing that denies.
      await withRig(async ({ store, controller }) => {
        store.add(ROW_ID, SEED); // companyId COMP-A
        const res = makeRes();
        await controller.deactivateTrigger(
          {
            params: { id: TRIGGER_ID },
            body: {},
            query: {},
            user: { _id: 'u2', role: 'admin', companyId: 'COMP-B' }
          },
          res
        );
        expect(res.statusCode).toBe(404);
        expect(store.field(ROW_ID, 'isActive')).toBe(true);
      });
    });

    it('a genuinely unknown triggerId still answers 404', async () => {
      await withRig(async ({ store, controller }) => {
        store.add(ROW_ID, SEED);
        const res = makeRes();
        await controller.getTriggerById(
          { params: { id: 'trg_does-not-exist' }, body: {}, query: {}, user: USER }, res
        );
        expect(res.statusCode).toBe(404);
      });
    });
  });

  describe('triggerEngineService:687 — the one genuinely silent site (Finding 1 shape)', () => {
    it('fire bookkeeping by triggerId lands, instead of being swallowed', async () => {
      // That site's own comment reads "`triggerId` is the business id —
      // databaseAdapter._resolveById can look it up". It could not, so the
      // `lastFiredAt`/`fireCount` update resolved to null and its surrounding
      // catch reported nothing. Exercising the adapter call that site makes,
      // rather than the whole send pipeline, because the send path is not what
      // this issue changes.
      await withRig(async ({ adapter, store }) => {
        store.add(ROW_ID, SEED);
        const result = await adapter.findByIdAndUpdate(
          'MessageTrigger',
          TRIGGER_ID,
          { lastFiredAt: new Date('2026-11-27T00:00:00Z') },
          { new: true }
        );
        expect(result).not.toBeNull();
        expect(store.field(ROW_ID, 'lastFiredAt')).toBeInstanceOf(Date);
      });
    });
  });

  describe('the WebhookDelivery parent/child hazard does not apply here', () => {
    it('ScheduledTrigger stays unmapped — its writes already pass a row key', async () => {
      // All five sites pass `rowKey(scheduled)` (triggerEngineService
      // :427 :439 :458 :474), so there is no call site a map entry would fix:
      // the BulkMessage/Invoice false-positive class. Pinned so a later sweep
      // adding entries "for consistency" has to argue with this test.
      await withRig(async ({ adapter }) => {
        expect(adapter._businessIdField('ScheduledTrigger')).toBeNull();
      });
    });

    it('and if it were ever mapped it must NOT be to triggerId', async () => {
      // A ScheduledTrigger row carries BOTH its own `scheduleId` (`sched_…` /
      // `delay_…`) and its PARENT's `triggerId`, so `triggerId` would resolve a
      // schedule by its parent trigger and write the wrong record — exactly the
      // hazard #1748's Webhook/WebhookDelivery entries were split to avoid.
      // This is why the guard's ledger says `scheduleId`.
      await withRig(async ({ adapter }) => {
        expect(adapter._businessIdField('ScheduledTrigger')).not.toBe('triggerId');
      });
    });

    it('MessageTrigger and ScheduledTrigger are different tables', async () => {
      // So the new entry cannot reach a ScheduledTrigger row at all, however
      // the parent/child ids overlap.
      await withRig(async ({ adapter }) => {
        expect(adapter._modelToTableName('MessageTrigger'))
          .not.toBe(adapter._modelToTableName('ScheduledTrigger'));
      });
    });

    it('a MessageTrigger row carries no other model\'s id to collide on', async () => {
      // The check that makes `triggerId` the safe choice: unlike
      // ReportExecution (executionId + scheduleId) or WebhookDelivery
      // (deliveryId + webhookId), this model's schema declares exactly one
      // business id. Read off the schema so a field added later fails here.
      // eslint-disable-next-line global-require
      const model = require(path.join(REPO, 'models/MessageTrigger'));
      const idFields = Object.keys(model.schema || {})
        .filter((k) => /Id$/.test(k) && k !== 'companyId');
      expect(idFields).toEqual(['triggerId']);
    });
  });

  describe('the table-name drift is NOT touched here (#1023)', () => {
    it('MessageTrigger still resolves to the SINGULAR fallback table name', async () => {
      // Recorded, not fixed — a sixth instance of #1023, which is blocked on an
      // escalated credential. `_modelToTableName` has no entry for this model,
      // so the pluralisation fallback yields `message_trigger` while
      // `models/MessageTrigger.js:119` declares `message_triggers`.
      //
      // It is harmless TODAY only because that model file has zero runtime
      // requires anywhere in the repo (the single reference is a comment at
      // messageTriggerController.js:674), so every production path is
      // adapter-only and therefore self-consistent about which table it uses.
      // A map entry does not fix the split and fixing the split would not make
      // `trg_` resolvable: the two bugs are independent. Pinned so nobody
      // "tidies" it as a side effect of touching the business-id map and
      // silently changes which table is read.
      await withRig(async ({ adapter }) => {
        expect(adapter._modelToTableName('MessageTrigger')).toBe('message_trigger');
      });
    });

    it('no runtime code requires models/MessageTrigger, which is what makes that safe', async () => {
      // The load-bearing half of the claim above. If this ever stops being
      // true, the table split stops being latent and #1023 becomes urgent for
      // this model — so it is asserted rather than asserted-in-a-comment.
      // `git grep` exits 1 for "no match", which execFileSync throws on. Status
      // must be read explicitly rather than treating any throw as a pass — a
      // missing git or a bad pathspec also throws, and would make this assert
      // nothing. #1635's vacuous-test family in one line.
      const { execFileSync } = require('child_process');
      const run = (pattern) => {
        try {
          return {
            status: 0,
            out: execFileSync('git', [
              'grep', '-l', '-E', pattern, '--',
              'services', 'controllers', 'routes', 'middleware', 'app.js'
            ], { cwd: REPO, encoding: 'utf8' }).trim()
          };
        } catch (e) {
          // 1 is "no match"; anything else is a broken invocation, not a result.
          if (e.status !== 1) throw e;
          return { status: 1, out: '' };
        }
      };

      // Non-vacuity first: the same invocation over the same pathspec DOES
      // find model requires that exist (controllers/SPV*.js and others), so an
      // empty result below means "no match", not "grep did nothing".
      //
      // This check earned its place immediately: my first control probed for
      // `models/base/ZeroDBModel`, which is only ever required from inside
      // `models/` — outside this pathspec — so the control found nothing and
      // the test failed. Without it I would have shipped a green assertion that
      // proved nothing.
      const control = run('require\\(.*models/[A-Z]');
      expect(control.status).toBe(0);
      expect(control.out).not.toBe('');

      expect(run('require\\(.*models/MessageTrigger').out).toBe('');
    });
  });
});
