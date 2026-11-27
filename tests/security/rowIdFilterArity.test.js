'use strict';

/**
 * Issue #1623 — the ARITY GATE on the remote row_id fast path.
 *
 * `row_id` is a top-level ZeroDB store column, NOT a key inside `row_data`, so
 * the remote `/query` endpoint cannot match on it. `updateRows` and
 * `deleteRows` handle that with a fast path that reads the row by id — but the
 * fast path was gated on `Object.keys(filter).length === 1`, i.e. on the
 * filter's ARITY. Add a second, sensible constraint and the call fell through
 * to `queryTable`, which POSTs the filter — row_id included — as a row_data
 * query ZeroDB cannot satisfy. Zero rows matched, zero PUTs issued, and
 * `{ modified_count: 0 }` returned with no error.
 *
 * SCOPE: this is the remote half only. #1624's fallback-engine twin (a row_id
 * filter matching nothing locally, because `_localMatchesFilter` was handed
 * `entry.row_data` and row_id lives on the wrapper) landed separately as
 * PR #1656, and is covered by `tests/security/localEngineRowIdFilter.test.js`.
 * See the note further down for why it is not re-tested here.
 *
 * WHY THIS ONE IS THE EXPENSIVE HALF
 *
 * The arity gate turned a HARDENING change into an outage. #1055 fixed a real
 * tenancy bug on `PUT /api/v1/email-templates/:id` (the write carried no
 * company term at all), added an ownership pre-check, and then added
 * `companyId` to the already-correct row_id filter as belt and braces. The
 * belt took the whole write offline. The handler checked no write count, so it
 * answered 200 with the submitted fields echoed back and the UI showed the edit
 * as saved. The template never changed.
 *
 * A fix that makes a working write a silent no-op is worse than the shape it
 * replaced, and `Object.keys(filter).length === 1` is why: it is a fragile
 * trigger for a correctness-critical path, and every caller that adds a
 * redundant-but-correct constraint falls off it.
 *
 * PR #1643 fixed that handler — by removing the second key and refusing to
 * report a zero-count write as success — and deliberately scoped itself there,
 * naming this change as the follow-up it was leaving:
 *
 *   "making the fast path arity-independent (fetch by row_id, verify remaining
 *    terms against the fetched row) would remove the trap rather than document
 *    it."
 *
 * So: #1643 disarmed today's instance, this disarms the trap. Its 13 handler
 * cases live in `tests/security/emailTemplateUpdateWriteLands.test.js` and are
 * not duplicated here.
 *
 * WHAT THE FIX DOES — split the filter, do not refuse the shape
 *
 * Address the row by `row_id`, then VERIFY the remaining terms against the row
 * actually fetched. Correct for any arity, and the extra term keeps its meaning:
 * a row_id belonging to another tenant now reports zero matched and is NOT
 * written. That is strictly stronger than the pre-fix behaviour, which only
 * "held the line" because the entire operation was a no-op.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

const TABLE = 'notifications';

/**
 * Fake transport that emulates ZeroDB's DOCUMENTED behaviour, which is the only
 * thing that makes this test evidence rather than a tautology:
 *
 *   - `/query` filters apply to `row_data` only; `row_id` is not a row_data key,
 *     so a filter naming it matches nothing.
 *   - a row is addressable directly at `/rows/:row_id` via GET/PUT/DELETE.
 */
function makeTransport(rows) {
  const state = new Map(rows.map((r) => [r.row_id, { ...r.row_data }]));
  const puts = [];
  const deletes = [];
  const queries = [];

  return {
    state,
    puts,
    deletes,
    queries,
    client: {
      post: jest.fn(async (url, body) => {
        if (!url.endsWith('/query')) return { data: {} };
        const filter = (body && body.filter) || {};
        queries.push(filter);
        const data = [...state.entries()]
          .filter(([, rd]) => Object.entries(filter).every(([k, v]) => (
            v === null || v === undefined || (v && typeof v === 'object')
              || String(rd[k]) === String(v)
          )))
          .map(([row_id, rd]) => ({ row_id, row_data: { ...rd } }));
        return { data: { data, total: data.length } };
      }),
      get: jest.fn(async (url, config) => {
        // `queryRows` reads the collection: GET .../rows?filter=<json>. Same
        // row_data-only filtering as /query, so a row_id term matches nothing
        // here too.
        if (url.endsWith('/rows')) {
          const filter = config?.params?.filter ? JSON.parse(config.params.filter) : {};
          queries.push(filter);
          const data = [...state.entries()]
            .filter(([, rd]) => Object.entries(filter).every(([k, v]) => (
              v === null || v === undefined || (v && typeof v === 'object')
                || String(rd[k]) === String(v)
            )))
            .map(([row_id, rd]) => ({ row_id, row_data: { ...rd } }));
          return { data: { data, total: data.length } };
        }
        const id = url.split('/rows/')[1];
        if (!state.has(id)) {
          const err = new Error('Not Found');
          err.response = { status: 404 };
          throw err;
        }
        return { data: { row_id: id, row_data: { ...state.get(id) } } };
      }),
      put: jest.fn(async (url, body) => {
        const id = url.split('/rows/')[1];
        puts.push(id);
        state.set(id, { ...body.row_data });
        return { data: { row_id: id, row_data: state.get(id) } };
      }),
      delete: jest.fn(async (url) => {
        const id = url.split('/rows/')[1];
        deletes.push(id);
        state.delete(id);
        return { data: {} };
      }),
    },
  };
}

function installRemote(t) {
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
    store: zerodbService._localStore,
  };
});
afterEach(() => {
  zerodbService.client = saved.client;
  zerodbService.useLocalFallback = saved.fallback;
  zerodbService.projectId = saved.project;
  zerodbService._localStore = saved.store;
});

describe('#1623: the transport fake is faithful — row_id is not queryable', () => {
  it('a /query on row_id matches nothing, which is why the fast path exists', async () => {
    // Without this, every assertion below could be passing for the wrong reason.
    const t = makeTransport([{ row_id: 'row-abc', row_data: { companyId: 'c1' } }]);
    installRemote(t);

    const res = await zerodbService.queryTable(TABLE, { filter: { row_id: 'row-abc' } });
    expect((res?.data || []).length).toBe(0);

    // The control: the same row IS found by a row_data field.
    const ok = await zerodbService.queryTable(TABLE, { filter: { companyId: 'c1' } });
    expect((ok?.data || []).length).toBe(1);
  });
});

describe('#1623: updateRows honours a multi-key row_id filter instead of no-opping', () => {
  it('WRITES when row_id is accompanied by a matching second constraint', async () => {
    // The exact shape emailTemplateController:166 sends. Pre-fix: 0 PUTs.
    const t = makeTransport([
      { row_id: 'row-abc', row_data: { _id: 'tpl-1', companyId: 'c1', name: 'old', body: 'keep' } },
    ]);
    installRemote(t);

    const res = await zerodbService.updateRows(TABLE, {
      filter: { row_id: 'row-abc', companyId: 'c1' },
      update: { name: 'NEW' },
    });

    expect(res.modified_count).toBe(1);
    expect(res.matched_count).toBe(1);
    expect(t.puts).toEqual(['row-abc']);
    expect(t.state.get('row-abc').name).toBe('NEW');
    // And the untouched field survives — a read-modify-write, not a replace.
    expect(t.state.get('row-abc').body).toBe('keep');
  });

  it('REFUSES when the second constraint names another tenant', async () => {
    // The extra term is verified, not discarded: this is the behaviour that
    // makes #1055's belt-and-braces instinct actually pay off.
    const t = makeTransport([
      { row_id: 'row-abc', row_data: { companyId: 'c1', name: 'old' } },
    ]);
    installRemote(t);

    const res = await zerodbService.updateRows(TABLE, {
      filter: { row_id: 'row-abc', companyId: 'other-co' },
      update: { name: 'HACKED' },
    });

    expect(res.modified_count).toBe(0);
    expect(res.matched_count).toBe(0);
    expect(t.puts).toEqual([]);
    expect(t.state.get('row-abc').name).toBe('old');

    // Non-vacuity: pre-fix this assertion passed for the WRONG reason — the
    // whole operation was a no-op, so "did not write" was true of the right
    // tenant too. Prove the engine CAN write this row, so the refusal above is
    // a decision rather than an outage.
    const allowed = await zerodbService.updateRows(TABLE, {
      filter: { row_id: 'row-abc', companyId: 'c1' },
      update: { name: 'LEGITIMATE' },
    });
    expect(allowed.modified_count).toBe(1);
    expect(t.state.get('row-abc').name).toBe('LEGITIMATE');
  });

  it('reports zero, not an error, for a row_id that does not exist', async () => {
    const t = makeTransport([{ row_id: 'row-abc', row_data: { companyId: 'c1' } }]);
    installRemote(t);

    const res = await zerodbService.updateRows(TABLE, {
      filter: { row_id: 'row-does-not-exist', companyId: 'c1' },
      update: { name: 'x' },
    });

    expect(res).toEqual({ modified_count: 0, matched_count: 0 });
    expect(t.puts).toEqual([]);

    // Non-vacuity: the existing row, same filter arity, DOES write.
    await zerodbService.updateRows(TABLE, {
      filter: { row_id: 'row-abc', companyId: 'c1' }, update: { name: 'x' },
    });
    expect(t.puts).toEqual(['row-abc']);
  });

  it('propagates a real transport fault rather than laundering it into a no-op', async () => {
    // #1326/#1550: a 500 must not be reported as "matched nothing".
    const t = makeTransport([{ row_id: 'row-abc', row_data: { companyId: 'c1' } }]);
    installRemote(t);
    const boom = new Error('upstream exploded');
    boom.response = { status: 500 };
    t.client.get.mockRejectedValue(boom);

    await expect(zerodbService.updateRows(TABLE, {
      filter: { row_id: 'row-abc', companyId: 'c1' },
      update: { name: 'x' },
    })).rejects.toThrow(/upstream exploded/);
    expect(t.puts).toEqual([]);
  });

  it('still takes the single-key path with no extra GET, so the common case is unchanged', async () => {
    const t = makeTransport([{ row_id: 'row-abc', row_data: { name: 'old' } }]);
    installRemote(t);

    await zerodbService.updateRows(TABLE, {
      filter: { row_id: 'row-abc' },
      update: { name: 'NEW' },
    });

    // One read (the RMW read), one write, and NO /query round trip.
    expect(t.client.get).toHaveBeenCalledTimes(1);
    expect(t.puts).toEqual(['row-abc']);
    expect(t.queries).toEqual([]);
  });

  it('applies a relative update through the guarded helper on the multi-key shape too', async () => {
    // #1573/#1591's $inc guard must not be lost by routing through the new path.
    const t = makeTransport([
      { row_id: 'row-abc', row_data: { companyId: 'c1', openCount: 4, __v: 2 } },
    ]);
    installRemote(t);

    const res = await zerodbService.updateRows(TABLE, {
      filter: { row_id: 'row-abc', companyId: 'c1' },
      update: { $inc: { openCount: 1 } },
    });

    expect(res.modified_count).toBe(1);
    expect(t.state.get('row-abc').openCount).toBe(5);
    expect(t.state.get('row-abc').__v).toBe(3);
  });
});

describe('#1623: deleteRows honours a multi-key row_id filter', () => {
  it('DELETES when the second constraint matches', async () => {
    const t = makeTransport([{ row_id: 'row-abc', row_data: { companyId: 'c1' } }]);
    installRemote(t);

    const res = await zerodbService.deleteRows(TABLE, {
      filter: { row_id: 'row-abc', companyId: 'c1' },
    });

    expect(res.deleted_count).toBe(1);
    expect(t.deletes).toEqual(['row-abc']);
    expect(t.state.size).toBe(0);
  });

  it('REFUSES to delete another tenant\'s row addressed by row_id', async () => {
    const t = makeTransport([{ row_id: 'row-abc', row_data: { companyId: 'c1' } }]);
    installRemote(t);

    const res = await zerodbService.deleteRows(TABLE, {
      filter: { row_id: 'row-abc', companyId: 'other-co' },
    });

    expect(res.deleted_count).toBe(0);
    expect(t.deletes).toEqual([]);
    expect(t.state.has('row-abc')).toBe(true);

    // Non-vacuity, as above: the same row deletes under its OWN company, so
    // the refusal is the constraint doing its job, not the operation being
    // dead. Pre-fix this test passed with the delete path entirely offline.
    const allowed = await zerodbService.deleteRows(TABLE, {
      filter: { row_id: 'row-abc', companyId: 'c1' },
    });
    expect(allowed.deleted_count).toBe(1);
    expect(t.state.has('row-abc')).toBe(false);
  });

  it('still deletes on the single-key shape with no GET and no /query', async () => {
    const t = makeTransport([{ row_id: 'row-abc', row_data: { companyId: 'c1' } }]);
    installRemote(t);

    const res = await zerodbService.deleteRows(TABLE, { filter: { row_id: 'row-abc' } });

    expect(res.deleted_count).toBe(1);
    expect(t.client.get).not.toHaveBeenCalled();
    expect(t.queries).toEqual([]);
  });

  it('reports zero for a row_id that does not exist, rather than throwing', async () => {
    const t = makeTransport([{ row_id: 'row-abc', row_data: { companyId: 'c1' } }]);
    installRemote(t);

    const res = await zerodbService.deleteRows(TABLE, {
      filter: { row_id: 'gone', companyId: 'c1' },
    });

    expect(res.deleted_count).toBe(0);
    expect(t.deletes).toEqual([]);

    // Non-vacuity: the real row, same filter arity, DOES delete.
    await zerodbService.deleteRows(TABLE, {
      filter: { row_id: 'row-abc', companyId: 'c1' },
    });
    expect(t.deletes).toEqual(['row-abc']);
  });

  it('still refuses an all-undefined filter — #818\'s whole-table delete guard holds', async () => {
    const t = makeTransport([{ row_id: 'row-abc', row_data: { companyId: 'c1' } }]);
    installRemote(t);

    await expect(zerodbService.deleteRows(TABLE, {
      filter: { row_id: undefined, companyId: undefined },
    })).rejects.toThrow(/no non-null\/undefined constraints/);
    expect(t.state.size).toBe(1);
  });
});

/**
 * Issue #1624, the fallback engine — NOT re-tested here.
 *
 * PR #1656 landed that half while this was in progress, with the same fix this
 * branch had (resolve row_data first, fall back to the wrapper, and pass the
 * whole wrapper at all three call sites) and a better suite for it: 15 cases in
 * `tests/security/localEngineRowIdFilter.test.js`, non-vacuity proven in TWO
 * directions, and a pin that the local and remote matchers AGREE — which is the
 * property that stops the next change touching only one of them, as #1260 did.
 * Not duplicated.
 *
 * That fix also removes this suite's main awkwardness, noted in #1656's own
 * commit: the remote cases below have to stub the HTTP client because the
 * fallback engine could not prove a row_id write lands. They still stub it, for
 * a different and still-valid reason — ZeroDB's remote /query semantics are
 * precisely what the arity bug turns on, so they must be modelled explicitly
 * (see the fidelity test at the top of this file).
 */

describe('#1623: the trap #1643 had to document is now gone', () => {
  it('the two-key filter #1643 was forced to remove is now SAFE to write', async () => {
    // #1643's controller comment has to say "do not add a second constraint
    // here, however defensible it looks". That warning was load-bearing only
    // because the arity gate existed. With the gate gone, the shape #1055
    // reached for works — so the next person who reaches for it, in this
    // handler or any other, gets tenancy enforcement instead of an outage.
    const t = makeTransport([
      { row_id: 'row-tpl-1', row_data: { companyId: 'COMP-A', subject: 'Hi' } },
    ]);
    installRemote(t);

    const ok = await zerodbService.updateRows('notifications', {
      filter: { row_id: 'row-tpl-1', companyId: 'COMP-A' },
      update: { subject: 'Updated' },
    });
    expect(ok.modified_count).toBe(1);
    expect(t.state.get('row-tpl-1').subject).toBe('Updated');

    const refused = await zerodbService.updateRows('notifications', {
      filter: { row_id: 'row-tpl-1', companyId: 'COMP-B' },
      update: { subject: 'HACKED' },
    });
    expect(refused.modified_count).toBe(0);
    expect(t.state.get('row-tpl-1').subject).toBe('Updated');
  });

  it('the other row_id writers in the repo keep working unchanged', async () => {
    // #1643's sibling audit found apiKeyController and securityIssuanceController
    // all passing row_id ALONE. Those are the callers this change must not
    // disturb: same result, same call count, no new round trip.
    const t = makeTransport([
      { row_id: 'row-1', row_data: { status: 'active' } },
    ]);
    installRemote(t);

    const res = await zerodbService.updateRows('api_keys', {
      filter: { row_id: 'row-1' }, update: { status: 'revoked' },
    });

    expect(res).toEqual({ modified_count: 1, matched_count: 1 });
    expect(t.state.get('row-1').status).toBe('revoked');
    expect(t.client.get).toHaveBeenCalledTimes(1);
    expect(t.queries).toEqual([]);
  });
});

describe('#1623: the arity gate is gone from both write paths', () => {
  const fs = require('fs');
  const path = require('path');

  it('no row_id fast path is still conditioned on Object.keys(filter).length === 1', () => {
    // A ratchet. The gate is the bug; if it comes back, so does #1623.
    const src = fs.readFileSync(
      path.resolve(__dirname, '..', '..', 'services', 'zerodbService.js'), 'utf8'
    );
    const offenders = src.split('\n')
      .map((line, i) => [i + 1, line])
      .filter(([, line]) => /filter\.row_id/.test(line)
        && /Object\.keys\(filter\)\.length === 1/.test(line));
    expect(offenders).toEqual([]);
  });
});
