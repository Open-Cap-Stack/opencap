'use strict';

/**
 * Issue #1591 — #1573's `$inc` race is still live on the MULTI-ROW path, which
 * is the path almost all real traffic takes.
 *
 * WHY THE FAST PATH WAS THE MINORITY
 *
 * #1573's fix (PR #1586) guarded `updateRows`' row_id fast path. But
 * `databaseAdapter.findByIdAndUpdate` tries `{ _id: id }` FIRST
 * (`databaseAdapter.js:380-383`), and that is not a single-key `row_id` filter,
 * so it falls through to query-then-update. `zerodbService.js` already said so
 * in its own #972 comment — "the more commonly taken path, since
 * databaseAdapter resolves business ids into non-row_id filters" — and that
 * applies verbatim to the race.
 *
 * The window here is WIDER than the fast path's: `row.row_data` is the snapshot
 * from the earlier `queryTable`, so read-to-write spans the whole query plus
 * every preceding row's PUT.
 *
 * THE MEASUREMENT #1591 ASKED FOR, DONE STATICALLY
 *
 * Before choosing between per-row retry and refusing multi-row relative
 * updates, I checked what the nine live `$inc` sites actually target:
 *
 *   integrationMarketplaceService.js:63,73  findByIdAndUpdate(_, integration._id, …)
 *   triggerEngineService.js:339             findByIdAndUpdate(_, trigger._id, …)
 *   messageTriggerController.js:666         by trigger id
 *   emailTrackingService.js:201,253         by the tracking record
 *   documentTemplateService.js:161          by template id
 *   zerodbSyncService.js:444                a MONGOOSE model — not this path at all
 *
 * Every one targets a SINGLE logical record, by `_id` or by a unique business
 * key. None is a bulk "increment a counter across many rows" operation, and it
 * is hard to construct a sane one — a relative update fanned across an
 * unbounded row set is almost always a modelling error.
 *
 * SO THE FIX IS THE NARROW ONE
 *
 * A relative update that resolves to exactly ONE row is routed through the
 * guarded single-row helper #1573 already added. A relative update matching
 * MORE than one row is REFUSED, loudly, rather than silently applied unguarded.
 *
 * That is deliberately not "retry per row". Per-row retry would turn one query
 * into N+1 reads on hot paths (`emailTrackingService.openCount` fires per email
 * open), and it has no answer for partial application — rows 1..k succeeding
 * and k+1 failing leaves `modified_count` either lying or meaningless, which is
 * the #1550 failure (reporting success for a write that did not happen).
 * Refusing is honest, cheap, and reversible if a legitimate multi-row caller
 * ever appears.
 *
 * `$set` and bare-field updates are UNTOUCHED on this path — multi-row `$set`
 * is a real, used operation and last-writer-wins is its defined behaviour.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

const TABLE = 'integration_marketplace_items';

/**
 * Fake transport over a set of rows, matched by a row_data field so the
 * query-then-update path is genuinely exercised rather than the fast path.
 */
function makeTransport(rows, { gate = false } = {}) {
  const state = new Map(rows.map((r) => [r.row_id, { ...r.row_data }]));
  const reads = [];
  let release;
  const opened = new Promise((r) => { release = r; });

  return {
    state,
    reads,
    releaseReads: () => release(),
    client: {
      // queryTable goes through POST .../query
      post: jest.fn(async (url, body) => {
        if (!url.endsWith('/query')) return { data: {} };
        const filter = (body && body.filter) || {};
        const data = [...state.entries()]
          .filter(([, rd]) => Object.entries(filter)
            .every(([k, v]) => v === null || v === undefined
              || (v && typeof v === 'object') || String(rd[k]) === String(v)))
          .map(([row_id, rd]) => ({ row_id, row_data: { ...rd } }));
        return { data: { data, total: data.length } };
      }),
      get: jest.fn(async (url) => {
        const id = url.split('/rows/')[1];
        const rd = { ...(state.get(id) || {}) };
        reads.push(rd);
        if (gate) await opened;
        return { data: { row_id: id, row_data: rd } };
      }),
      put: jest.fn(async (url, body) => {
        const id = url.split('/rows/')[1];
        state.set(id, { ...body.row_data });
        return { data: { row_id: id, row_data: state.get(id) } };
      }),
    },
  };
}

function install(t) {
  zerodbService.useLocalFallback = false;
  zerodbService.projectId = 'test-project';
  zerodbService.client = t.client;
}

let saved;
beforeEach(() => {
  saved = {
    client: zerodbService.client,
    fallback: zerodbService.useLocalFallback,
    project: zerodbService.projectId,
  };
});
afterEach(() => {
  zerodbService.client = saved.client;
  zerodbService.useLocalFallback = saved.fallback;
  zerodbService.projectId = saved.project;
});

describe('#1591: a single-row relative update on the multi-row path is guarded', () => {
  it('still applies the increment', async () => {
    const t = makeTransport([
      { row_id: 'r1', row_data: { _id: 'ITEM-1', installCount: 4 } },
    ]);
    install(t);

    await zerodbService.updateRows(TABLE, {
      filter: { _id: 'ITEM-1' },
      update: { $inc: { installCount: 1 } },
    });

    expect(t.state.get('r1').installCount).toBe(5);
  });

  it('does NOT lose a concurrent increment — the #1573 race, on this path', async () => {
    // This is what #1591 is for. Before the fix both callers read the snapshot
    // from their own query and both wrote 1.
    const t = makeTransport(
      [{ row_id: 'r1', row_data: { _id: 'ITEM-1', installCount: 0 } }],
      { gate: true }
    );
    install(t);

    const a = zerodbService.updateRows(TABLE, {
      filter: { _id: 'ITEM-1' },
      update: { $inc: { installCount: 1 } },
    });
    const b = zerodbService.updateRows(TABLE, {
      filter: { _id: 'ITEM-1' },
      update: { $inc: { installCount: 1 } },
    });

    await new Promise((r) => setImmediate(r));
    t.releaseReads();
    await Promise.all([a, b]);

    // eslint-disable-next-line no-console
    console.log(
      `[#1591] two concurrent $inc(+1) via a NON-row_id filter -> `
      + `${t.state.get('r1').installCount} (2 is correct)`
    );
    expect(t.state.get('r1').installCount).toBe(2);
  });

  it('does not lose a decrement either — installCount is decremented on uninstall', async () => {
    const t = makeTransport(
      [{ row_id: 'r1', row_data: { _id: 'ITEM-1', installCount: 10 } }],
      { gate: true }
    );
    install(t);

    const a = zerodbService.updateRows(TABLE, {
      filter: { _id: 'ITEM-1' }, update: { $inc: { installCount: -1 } },
    });
    const b = zerodbService.updateRows(TABLE, {
      filter: { _id: 'ITEM-1' }, update: { $inc: { installCount: -1 } },
    });

    await new Promise((r) => setImmediate(r));
    t.releaseReads();
    await Promise.all([a, b]);

    expect(t.state.get('r1').installCount).toBe(8);
  });

  it('bumps __v so a model-layer guard has a version to check', async () => {
    const t = makeTransport([
      { row_id: 'r1', row_data: { _id: 'ITEM-1', installCount: 1, __v: 3 } },
    ]);
    install(t);

    await zerodbService.updateRows(TABLE, {
      filter: { _id: 'ITEM-1' }, update: { $inc: { installCount: 1 } },
    });

    expect(t.state.get('r1').__v).toBe(4);
  });
});

describe('#1591: a MULTI-row relative update is refused, not silently applied', () => {
  it('throws rather than applying an unguarded increment across rows', async () => {
    const t = makeTransport([
      { row_id: 'r1', row_data: { category: 'crm', installCount: 1 } },
      { row_id: 'r2', row_data: { category: 'crm', installCount: 5 } },
    ]);
    install(t);

    await expect(zerodbService.updateRows(TABLE, {
      filter: { category: 'crm' },
      update: { $inc: { installCount: 1 } },
    })).rejects.toThrow(/relative update/i);

    // And critically: NOTHING was written. A partial application would leave
    // `modified_count` either lying or meaningless (#1550).
    expect(t.state.get('r1').installCount).toBe(1);
    expect(t.state.get('r2').installCount).toBe(5);
    expect(t.client.put).not.toHaveBeenCalled();
  });

  it('names the operator and the row count, so the refusal is actionable', async () => {
    const t = makeTransport([
      { row_id: 'r1', row_data: { category: 'crm', n: 0 } },
      { row_id: 'r2', row_data: { category: 'crm', n: 0 } },
      { row_id: 'r3', row_data: { category: 'crm', n: 0 } },
    ]);
    install(t);

    let err;
    try {
      await zerodbService.updateRows(TABLE, {
        filter: { category: 'crm' }, update: { $inc: { n: 1 } },
      });
    } catch (e) { err = e; }

    expect(err.code).toBe('MULTIROW_RELATIVE_UPDATE');
    expect(err.message).toContain('$inc');
    expect(err.message).toContain('3');
  });

  it('refuses $push and $addToSet across rows too, not just $inc', async () => {
    const t = makeTransport([
      { row_id: 'r1', row_data: { category: 'crm', tags: [] } },
      { row_id: 'r2', row_data: { category: 'crm', tags: [] } },
    ]);
    install(t);

    for (const update of [{ $push: { tags: 'x' } }, { $addToSet: { tags: 'x' } }]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(zerodbService.updateRows(TABLE, { filter: { category: 'crm' }, update }))
        .rejects.toThrow(/relative update/i);
    }
  });
});

describe('#1591: multi-row $set is UNTOUCHED', () => {
  it('still applies a bulk $set across every matched row', async () => {
    // Real, used, and last-writer-wins is its DEFINED behaviour. Refusing it
    // would be an outage, and is the opposite mistake to the one being fixed.
    const t = makeTransport([
      { row_id: 'r1', row_data: { category: 'crm', status: 'draft' } },
      { row_id: 'r2', row_data: { category: 'crm', status: 'draft' } },
    ]);
    install(t);

    const res = await zerodbService.updateRows(TABLE, {
      filter: { category: 'crm' },
      update: { $set: { status: 'published' } },
    });

    expect(res.modified_count).toBe(2);
    expect(t.state.get('r1').status).toBe('published');
    expect(t.state.get('r2').status).toBe('published');
  });

  it('still applies a bulk bare-field update across rows', async () => {
    const t = makeTransport([
      { row_id: 'r1', row_data: { category: 'crm', status: 'draft' } },
      { row_id: 'r2', row_data: { category: 'crm', status: 'draft' } },
    ]);
    install(t);

    await zerodbService.updateRows(TABLE, {
      filter: { category: 'crm' }, update: { status: 'archived' },
    });

    expect(t.state.get('r1').status).toBe('archived');
    expect(t.state.get('r2').status).toBe('archived');
  });

  it('reports zero matches without throwing when nothing matches', async () => {
    const t = makeTransport([{ row_id: 'r1', row_data: { category: 'erp', n: 0 } }]);
    install(t);

    const res = await zerodbService.updateRows(TABLE, {
      filter: { category: 'crm' }, update: { $inc: { n: 1 } },
    });

    // Zero rows is not a multi-row relative update, so it must not throw.
    expect(res.modified_count).toBe(0);
    expect(res.matched_count).toBe(0);
  });
});

describe('#1591: the measurement behind the design choice', () => {
  const fs = require('fs');
  const path = require('path');
  const REPO_ROOT = path.resolve(__dirname, '..', '..');

  it('every live $inc site targets a single logical record', () => {
    // The evidence for refusing rather than retrying. If a legitimate bulk
    // relative update ever appears, this test is where it will be noticed —
    // and the refusal can then be revisited with a real caller to design for.
    //
    // #1661 UPDATE: this used to assert the literal substrings
    // `integration._id` and `trigger._id`, and went red on main the moment
    // #1661 rewrote all 26 such sites to the shared `rowKey(doc)` helper —
    // because `databaseAdapter`-created rows carry only `row_id`, so `doc._id`
    // was always undefined in production and `findByIdAndUpdate` threw on it.
    //
    // That change does not weaken this test's premise, it strengthens it: both
    // sites still address ONE logical record, now by an id that actually
    // resolves. But pinning the old spelling meant a correct fix broke an
    // unrelated assertion — the hazard of asserting on an expression's exact
    // TEXT rather than on the property it stands in for. Which is this file's
    // own #979/#984 lesson, applied to its own test.
    //
    // So assert the PROPERTY: each site passes a single-record id expression to
    // a by-id write, under either the legacy `doc._id` spelling or the
    // `rowKey(doc)` helper that replaced it. A genuinely bulk relative update
    // would match neither, which is what this test exists to catch.
    const byIdSites = [
      ['services/integrationMarketplaceService.js', 'integration'],
      ['services/triggerEngineService.js', 'trigger'],
    ];

    for (const [rel, docVar] of byIdSites) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(src).toMatch(new RegExp(`(${docVar}\\._id|rowKey\\(\\s*${docVar}\\s*\\))`));
    }

    // And where `rowKey` is used it must be the SHARED helper, not a fourth
    // local copy of the row_id-or-_id expression — #1661's own reason for
    // existing, and the drift this file's notes are about.
    for (const [rel] of byIdSites) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      if (src.includes('rowKey(')) {
        expect(src).toMatch(/require\(['"][^'"]*utils\/rowKey['"]\)/);
      }
    }

    // zerodbSyncService's $inc is on a MONGOOSE schema, so it never reaches
    // this path at all — worth pinning so nobody "fixes" it here.
    const sync = fs.readFileSync(path.join(REPO_ROOT, 'services/zerodbSyncService.js'), 'utf8');
    expect(sync).toMatch(/mongoose/i);
  });
});
