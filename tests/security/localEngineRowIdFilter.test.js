/**
 * Issue #1624 — a `row_id` filter matches NOTHING in the in-memory fallback
 * engine, silently, with a success-shaped return.
 *
 * ## The cause
 *
 * The local store's shape is `{ row_id, row_data }` (`zerodbService.js:295`),
 * so `row_id` lives on the WRAPPER and is not a `row_data` key. But all three
 * local call sites hand `_localMatchesFilter` the inner object:
 *
 *     :2059   this._localMatchesFilter(entry.row_data, filter)   // _localQuery
 *     :2095   ...filter((entry) => this._localMatchesFilter(entry.row_data, filter))
 *     :2121   entry => !this._localMatchesFilter(entry.row_data, filter)
 *
 * so the matcher never sees `row_id`, every comparison reads `undefined`, and
 * the filter matches zero rows.
 *
 * `_id` filtering works only by accident of insertion: `:522` copies `_id` INTO
 * `row_data` (`row_data: { ...row, _id: row._id || rowId }`). `row_id` gets no
 * such copy, which is exactly why one works and the other does not.
 *
 * ## The fix already existed twelve lines away
 *
 * The REMOTE post-filter `_rowMatchesFilterExactly` (`:1047-1048`) handles this
 * correctly:
 *
 *     const fromData = resolveFilterPath(data, key);
 *     const rowVal = fromData !== undefined ? fromData : resolveFilterPath(row, key);
 *
 * That fallback-to-wrapper is what the local matcher was missing. Same shape as
 * #1260, which fixed dotted-path resolution in BOTH matchers but did not
 * revisit the wrapper/data split.
 *
 * ## Why this is worth fixing even though it is not a production bug
 *
 * `initialize()` gates the fallback behind `NODE_ENV !== 'production'`
 * (`:382-384`), so production always runs the remote path where `row_id`
 * filtering works. The cost is test and dev-mode FIDELITY — and
 * `{ filter: { row_id } }` is not an exotic shape, it is the canonical
 * single-row write that several merged fixes deliberately converted to (#835,
 * #829, #1603).
 *
 * So on the fallback engine those fixed handlers are no-ops that report
 * success, and a test exercising them can neither prove the write happened nor
 * catch a regression that stops it happening. `_localUpdate`'s own #972 comment
 * makes this argument explicitly:
 *
 *   "the local store backs dev mode and a large part of the test suite, so
 *    tests would pass on semantics production does not have — the same class of
 *    false confidence #1355 documents for the global ZeroDB mock."
 *
 * ## Related, and the reason this matters to me concretely
 *
 * #1623 was the REMOTE twin of this bug: a two-key `row_id` filter fell off
 * `updateRows`' arity-gated fast path and wrote nothing while answering 200.
 * Its regression test had to stub the HTTP client, because the fallback engine
 * could not be used to prove a `row_id` write lands. Fixing this removes that
 * obstacle.
 *
 * Every test here asserts the EFFECT on the store, never the return value: the
 * failure is success-shaped (`{modified_count: 0}`, `{deleted_count: 0}`), so a
 * test reading only the response passes against the broken code.
 */

process.env.SKIP_DB_SETUP = 'true';

// REQUIRED. tests/setup.js mocks services/zerodbService for EVERY suite in the
// repo, and its factory does not implement the local-fallback internals at all.
// Without this opt-out the suite asserts against a reimplementation rather than
// the engine it exists to pin — vacuous in exactly the way tests/setup.js's own
// comment warns about, and the way #1355 documents.
//
// Written as a relative path deliberately, matching the spelling the setup file
// prescribes. #1512 records that the unmock guard has a blind spot for absolute
// paths, so the prescribed form is also the one the guard can see.
jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

/** Force the in-memory engine and start from an empty store. */
const useLocalEngine = () => {
  zerodbService.useLocalFallback = true;
  zerodbService._localStore = {};
};

const insert = async (table, row) => {
  const result = await zerodbService.insertRow(table, row);
  return result.data[0].row_id;
};

const storeRows = (table) => zerodbService._localStore[table] || [];

describe('#1624 the premise: row_id lives on the wrapper, not in row_data', () => {
  beforeEach(useLocalEngine);

  it('the local store wraps each row as { row_id, row_data }', async () => {
    const rowId = await insert('t', { companyId: 'c1' });
    const [entry] = storeRows('t');

    expect(entry.row_id).toBe(rowId);
    // The whole bug in one assertion: the key callers filter on is not in the
    // object the matcher is given.
    expect(entry.row_data.row_id).toBeUndefined();
  });

  it('_id works only because insertRow copies it INTO row_data', async () => {
    // Explains why `_id` filtering was never broken and `row_id` always was,
    // so the fix is not mistaken for "ids do not work in the local engine".
    await insert('t', { companyId: 'c1' });
    const [entry] = storeRows('t');

    expect(entry.row_data._id).toBeDefined();
    expect(entry.row_data._id).toBe(entry.row_id);
  });
});

describe('#1624 reads must find a row by row_id', () => {
  beforeEach(useLocalEngine);

  it('queryTable returns the row when filtered on row_id', async () => {
    const rowId = await insert('q', { companyId: 'c1', name: 'target' });
    await insert('q', { companyId: 'c1', name: 'other' });

    const result = await zerodbService.queryTable('q', { filter: { row_id: rowId } });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].row_data.name).toBe('target');
  });

  it('queryTable still returns nothing for a row_id that does not exist', async () => {
    // The fix must not make `row_id` match everything — which is the failure
    // direction that would turn a no-op into cross-row corruption.
    await insert('q', { companyId: 'c1' });

    const result = await zerodbService.queryTable('q', { filter: { row_id: 'nope' } });

    expect(result.data).toHaveLength(0);
  });

  it('row_data fields keep working (the control)', async () => {
    await insert('q', { companyId: 'c1' });
    const result = await zerodbService.queryTable('q', { filter: { companyId: 'c1' } });
    expect(result.data).toHaveLength(1);
  });
});

describe('#1624 updates must reach the row addressed by row_id', () => {
  beforeEach(useLocalEngine);

  it('updateRows applies $set to the row named by row_id', async () => {
    const rowId = await insert('t', { companyId: 'c1', openCount: 1 });

    const result = await zerodbService.updateRows('t', {
      filter: { row_id: rowId },
      update: { $set: { openCount: 5 } },
    });

    // Asserted on the STORE, not the return value — the failure is
    // success-shaped, so the response alone cannot distinguish them.
    expect(storeRows('t')[0].row_data.openCount).toBe(5);
    expect(result.modified_count).toBe(1);
  });

  it('updateRows applies $inc to the row named by row_id', async () => {
    // $inc is the operator #972 fixed in this engine, and the shape email
    // tracking uses — the original report's own reproduction case.
    const rowId = await insert('t', { companyId: 'c1', openCount: 1 });

    await zerodbService.updateRows('t', {
      filter: { row_id: rowId },
      update: { $inc: { openCount: 1 } },
    });

    expect(storeRows('t')[0].row_data.openCount).toBe(2);
  });

  it('updateRows touches ONLY the row named, not its siblings', async () => {
    // The important safety property. A wrapper-fallback implemented as "if the
    // key is missing from row_data, ignore it" would match every row — turning
    // a silent no-op into a silent mass update, which is strictly worse.
    const first = await insert('t', { companyId: 'c1', openCount: 1 });
    await insert('t', { companyId: 'c1', openCount: 1 });
    await insert('t', { companyId: 'c1', openCount: 1 });

    const result = await zerodbService.updateRows('t', {
      filter: { row_id: first },
      update: { $set: { openCount: 99 } },
    });

    expect(result.modified_count).toBe(1);
    const counts = storeRows('t').map((e) => e.row_data.openCount);
    expect(counts.filter((c) => c === 99)).toHaveLength(1);
    expect(counts.filter((c) => c === 1)).toHaveLength(2);
  });

  it('updateRows modifies nothing for an unknown row_id', async () => {
    await insert('t', { companyId: 'c1', openCount: 1 });

    const result = await zerodbService.updateRows('t', {
      filter: { row_id: 'nope' },
      update: { $set: { openCount: 42 } },
    });

    expect(result.modified_count).toBe(0);
    expect(storeRows('t')[0].row_data.openCount).toBe(1);
  });

  it('honours row_id ALONGSIDE a row_data term', async () => {
    // #1623's shape, on this engine. Both terms must be applied: the row is
    // addressed by row_id AND must satisfy the company constraint.
    const rowId = await insert('t', { companyId: 'c1', openCount: 1 });

    const matching = await zerodbService.updateRows('t', {
      filter: { row_id: rowId, companyId: 'c1' },
      update: { $set: { openCount: 7 } },
    });
    expect(matching.modified_count).toBe(1);
    expect(storeRows('t')[0].row_data.openCount).toBe(7);

    const mismatched = await zerodbService.updateRows('t', {
      filter: { row_id: rowId, companyId: 'other-tenant' },
      update: { $set: { openCount: 999 } },
    });
    expect(mismatched.modified_count).toBe(0);
    expect(storeRows('t')[0].row_data.openCount).toBe(7);
  });
});

describe('#1624 deletes must remove the row addressed by row_id', () => {
  beforeEach(useLocalEngine);

  it('deleteRows removes the row named by row_id', async () => {
    const rowId = await insert('d', { companyId: 'c1' });

    const result = await zerodbService.deleteRows('d', { filter: { row_id: rowId } });

    expect(result.deleted_count).toBe(1);
    expect(storeRows('d')).toHaveLength(0);
  });

  it('deleteRows removes ONLY the row named', async () => {
    // Destructive direction of the mass-match hazard above. Getting this wrong
    // deletes rows a filter was meant to protect.
    const first = await insert('d', { companyId: 'c1', tag: 'a' });
    await insert('d', { companyId: 'c1', tag: 'b' });

    const result = await zerodbService.deleteRows('d', { filter: { row_id: first } });

    expect(result.deleted_count).toBe(1);
    expect(storeRows('d')).toHaveLength(1);
    expect(storeRows('d')[0].row_data.tag).toBe('b');
  });

  it('deleteRows removes nothing for an unknown row_id', async () => {
    await insert('d', { companyId: 'c1' });

    const result = await zerodbService.deleteRows('d', { filter: { row_id: 'nope' } });

    expect(result.deleted_count).toBe(0);
    expect(storeRows('d')).toHaveLength(1);
  });
});

describe('#1624 the two matchers must not drift apart again', () => {
  beforeEach(useLocalEngine);

  it('the local and remote matchers agree about a wrapper key', () => {
    // #1260 fixed dotted-path resolution in BOTH matchers and did not revisit
    // the wrapper/data split in either — which is how the local one ended up
    // twelve lines from its own fix. Pinning the agreement is cheaper than
    // hoping the next change touches both.
    const row = { row_id: 'r1', row_data: { companyId: 'c1', nested: { k: 'v' } } };

    for (const filter of [
      { row_id: 'r1' },
      { companyId: 'c1' },
      { 'nested.k': 'v' },
      { row_id: 'r1', companyId: 'c1' },
    ]) {
      expect(zerodbService._rowMatchesFilterExactly(row, filter))
        .toBe(zerodbService._localMatchesFilter(row, filter));
    }
  });

  it('both matchers reject a wrong wrapper key', () => {
    const row = { row_id: 'r1', row_data: { companyId: 'c1' } };
    expect(zerodbService._rowMatchesFilterExactly(row, { row_id: 'other' })).toBe(false);
    expect(zerodbService._localMatchesFilter(row, { row_id: 'other' })).toBe(false);
  });
});
