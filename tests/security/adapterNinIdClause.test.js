/**
 * Regression tests for #1735 — `_extractIdClause` has no `$nin` handling, so
 * an investor exclusion is silently ignored.
 *
 * `databaseAdapter._extractIdClause` resolves `_id`/`row_id` clauses
 * client-side (#978), because ZeroDB rows carry `row_id` at the top level and
 * nothing resolvable inside `row_data`. It only ever read `value.$in`.
 *
 * TWO FAILURES, both reproduced end-to-end against the real adapter with a
 * stubbed transport before this file was written:
 *
 *   Case A — `{ _id: { $in: [a,b,c], $nin: [b] } }`
 *     The `$in` is extracted and then `delete rest[key]` removes the WHOLE
 *     `_id` object, `$nin` included. Measured: wire `{"companyId":"c1"}`,
 *     returned `a,b,c` — the excluded investor came back.
 *
 *   Case B — `{ _id: { $nin: [b] } }` with no `$in`
 *     `Array.isArray(value.$in)` is false, so the function returns null, the
 *     clause is NOT stripped, and `{ _id: { $nin: [...] } }` goes to the wire
 *     as a `row_data` filter. Measured: wire
 *     `{"companyId":"c1","_id":{"$nin":["b"]}}`, returned `a,b,c`.
 *
 *     Case B is WORSE than "breaks the query", which is how the issue framed
 *     it: because no row has `_id` inside `row_data`, the unsatisfiable-looking
 *     filter matched EVERYTHING rather than nothing. The exclusion did not
 *     merely fail, it inverted into a no-op.
 *
 * WHY THE REGRESSION GUARDS BELOW CARRY MORE WEIGHT THAN THE NEW BEHAVIOUR
 *
 * `_extractIdClause` is the one choke point EVERY adapter read passes through.
 * An id clause that starts matching shapes it should leave alone would strip
 * filters off unrelated queries and silently WIDEN them — which on a tenancy
 * key is a cross-tenant leak, exactly what this function's own docstring warns
 * about ("dropping the tenancy clause along with the id clause would turn a
 * correctness bug into a cross-tenant leak"). That is a far worse outcome than
 * the bug being fixed here, so the untouched shapes are asserted individually.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.AINATIVE_API_TOKEN = process.env.AINATIVE_API_TOKEN || 'test-token-not-a-credential';

let wireFilters = [];
let wireLimits = [];

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn().mockResolvedValue(true),
  queryTable: jest.fn()
}));

const zerodbService = require('../../services/zerodbService');
const adapter = require('../../services/databaseAdapter');

const ROWS = [
  { row_id: 'a', row_data: { name: 'Alice', companyId: 'c1' } },
  { row_id: 'b', row_data: { name: 'Bob', companyId: 'c1' } },
  { row_id: 'c', row_data: { name: 'Carol', companyId: 'c1' } }
];

beforeEach(() => {
  wireFilters = [];
  wireLimits = [];
  zerodbService.queryTable.mockImplementation(async (table, opts) => {
    wireFilters.push(opts.filter);
    wireLimits.push(opts.limit);
    return { data: ROWS };
  });
});

const ids = (rows) => rows.map((r) => r.row_id).sort().join(',');

describe('#1735 an $nin exclusion is actually applied', () => {
  it('Case A: excludes an id named in BOTH $in and $nin', async () => {
    // Pre-fix: returned a,b,c. The caller asked to keep a,b,c and drop b.
    const query = { companyId: 'c1', _id: { $in: ['a', 'b', 'c'] } };
    query._id.$nin = ['b'];

    const out = await adapter.find('Investor', query, {});

    expect(ids(out)).toBe('a,c');
  });

  it('Case B: excludes an id when $nin is the ONLY id criterion', async () => {
    // Pre-fix: the clause reached the wire unresolved and matched everything,
    // so this returned a,b,c — the exclusion inverted into a no-op.
    const out = await adapter.find('Investor', { companyId: 'c1', _id: { $nin: ['b'] } }, {});

    expect(ids(out)).toBe('a,c');
  });

  it('Case B: strips the unresolvable $nin off the wire query', async () => {
    // The clause must not be sent: no row carries `_id` inside row_data, so
    // the remote cannot evaluate it. Asserting the WIRE, not just the result,
    // because a result that happens to be right while the wire is wrong is
    // the shape that broke here in the first place.
    await adapter.find('Investor', { companyId: 'c1', _id: { $nin: ['b'] } }, {});

    expect(wireFilters[0]).toEqual({ companyId: 'c1' });
    expect(JSON.stringify(wireFilters[0])).not.toContain('$nin');
  });

  it('never sends an EMPTY filter when the id clause is stripped', async () => {
    // The constraint that shapes the whole #978 design, restated for $nin: an
    // empty wire filter is the "the constraint evaporated and the query now
    // matches every tenant" shape #1033 exists to detect. The tenancy term
    // must survive.
    await adapter.find('Investor', { companyId: 'c1', _id: { $nin: ['b'] } }, {});

    expect(Object.keys(wireFilters[0]).length).toBeGreaterThan(0);
    expect(wireFilters[0].companyId).toBe('c1');
  });

  it('resolves $nin against row_id, which is what the rows actually carry', async () => {
    // The exclusion list holds ids the API handed out. Those match `row_id`
    // on an adapter row, not `_id` — #1714's filter-position finding.
    const out = await adapter.find('Investor', { companyId: 'c1', row_id: { $nin: ['a', 'c'] } }, {});

    expect(ids(out)).toBe('b');
  });

  it('excluding everything returns nothing, rather than everything', async () => {
    const out = await adapter.find(
      'Investor',
      { companyId: 'c1', _id: { $nin: ['a', 'b', 'c'] } },
      {}
    );

    expect(out).toHaveLength(0);
  });

  it('an empty $nin excludes nobody', async () => {
    // `{ $nin: [] }` means "exclude none" — the mirror of `{ $in: [] }`
    // meaning "match none". Getting this backwards would drop every row.
    const out = await adapter.find('Investor', { companyId: 'c1', _id: { $nin: [] } }, {});

    expect(ids(out)).toBe('a,b,c');
  });

  it('$in and $nin naming the same single id yields nothing', async () => {
    // Contradictory but well-formed. Must be empty, not "the $in wins".
    const query = { companyId: 'c1', _id: { $in: ['b'] } };
    query._id.$nin = ['b'];

    const out = await adapter.find('Investor', query, {});

    expect(out).toHaveLength(0);
  });
});

describe('#1735 the shapes this function must NOT start claiming', () => {
  // These are the guards that matter more than the fix. _extractIdClause is
  // the choke point for every adapter read; a clause that over-matches strips
  // filters off unrelated queries and silently widens them.

  it('leaves an $in on a NON-id field on the wire', () => {
    // Stripping this would silently widen the query — the function's own
    // docstring calls this out.
    expect(adapter._extractIdClause({ status: { $in: ['active'] } })).toBeNull();
  });

  it('leaves an $nin on a NON-id field on the wire', () => {
    // The new handling must be as narrow as the old: only `_id`/`row_id`.
    expect(adapter._extractIdClause({ status: { $nin: ['archived'] } })).toBeNull();
  });

  it('still refuses operators that are not ours ($gt on _id)', () => {
    expect(adapter._extractIdClause({ _id: { $gt: 5 } })).toBeNull();
  });

  it('still refuses $ne on _id', () => {
    // A single-value negation is NOT $nin and is deliberately not claimed —
    // widening scope opportunistically is how this function would start
    // mis-handling shapes nobody tested.
    expect(adapter._extractIdClause({ _id: { $ne: 'b' } })).toBeNull();
  });

  it('still returns null for an unconstrained id key', () => {
    expect(adapter._extractIdClause({ _id: undefined })).toBeNull();
    expect(adapter._extractIdClause({ _id: null })).toBeNull();
  });

  it('still treats a bare equality as bare', () => {
    // `bare` gates _findInZeroDB's #964 resolution chain. Breaking it would
    // send `{}` to the wire — the exact hazard #978 was written to avoid.
    expect(adapter._extractIdClause({ _id: 'x' })).toEqual({
      ids: ['x'],
      excludeIds: null,
      rest: {},
      bare: true
    });
  });

  it('still extracts a plain $in unchanged', () => {
    expect(adapter._extractIdClause({ companyId: 'c1', _id: { $in: ['a', 'b'] } })).toEqual({
      ids: ['a', 'b'],
      // #1735 added this key. `null` is "no exclusion asked for", which is
      // deliberately NOT the same as `[]` ("exclude nobody") — see the
      // empty-$nin case above.
      excludeIds: null,
      rest: { companyId: 'c1' },
      bare: false
    });
  });

  it('still extracts a bare array as an id list', () => {
    expect(adapter._extractIdClause({ _id: ['a', 'b'] })).toEqual({
      ids: ['a', 'b'],
      excludeIds: null,
      rest: {},
      bare: false
    });
  });

  it('keeps the $in-only read path behaving exactly as before', async () => {
    const out = await adapter.find('Investor', { companyId: 'c1', _id: { $in: ['a', 'c'] } }, {});

    expect(ids(out)).toBe('a,c');
    expect(wireFilters[0]).toEqual({ companyId: 'c1' });
  });

  it('keeps a query with NO id clause completely untouched', async () => {
    await adapter.find('Investor', { companyId: 'c1', status: 'active' }, {});

    expect(wireFilters[0]).toEqual({ companyId: 'c1', status: 'active' });
  });

  it('still short-circuits an empty $in to no rows', async () => {
    // `{ $in: [] }` means "none", and the wire call must be skipped entirely
    // rather than fetching rows to discard.
    const out = await adapter.find('Investor', { companyId: 'c1', _id: { $in: [] } }, {});

    expect(out).toHaveLength(0);
    expect(wireFilters).toHaveLength(0);
  });

  it('still over-fetches when a clause was stripped, so rows are not truncated', async () => {
    // #978's over-fetch: the wire question is broader than the caller's, so
    // the wanted rows may sit past the caller's limit.
    await adapter.find('Investor', { companyId: 'c1', _id: { $nin: ['b'] } }, { limit: 1 });

    expect(wireLimits[0]).toBeGreaterThan(1);
  });
});
