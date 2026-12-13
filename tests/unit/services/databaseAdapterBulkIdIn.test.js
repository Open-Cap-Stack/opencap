'use strict';

/**
 * Issue #978 — bulk `{ _id: { $in: [...] } }` lookups match nothing.
 *
 * THE DEFECT, AND WHERE THE ISSUE'S PREMISE NEEDED CORRECTING
 *
 * #964 fixed the SINGLE-record case: findById/findByIdAndUpdate/
 * findByIdAndDelete each try `_id`, then `row_id`, then a business-id field.
 * `find()` got no such treatment — it passes the filter straight through to
 * `zerodbService.queryTable`.
 *
 * #978 states the cause as "`_id` is never a real field on any stored row".
 * That is only HALF true, and the half that is false is what makes the naive
 * fix dangerous:
 *
 *   - `databaseAdapter.create` POSTs `data` unchanged, injecting no `_id`. Rows
 *     created that way have ONLY `row_id`. Confirmed against production:
 *     share_classes rows come back with `row_id` and no `_id`.
 *   - `models/base/ZeroDBModel.create` does `_id: this._generateId()` and
 *     stores it INSIDE row_data. 122 models construct themselves through that
 *     base class, so rows created that way DO carry a real `_id`, and it is a
 *     different value from their `row_id`.
 *
 * So the stored population is mixed, and a fix that merely renames the filter
 * key `_id` -> `row_id` would break every lookup against a model-created row —
 * turning six dead endpoints into six differently-dead endpoints. The ids a
 * caller holds may be either kind, and nothing at the call site knows which.
 *
 * THE SECOND, LARGER UNKNOWN
 *
 * `$in` is handed to the remote verbatim (`_normalizeFilterForZeroDB` recurses
 * into it but does not translate it), and #979's exact-match post-filter
 * deliberately SKIPS object-valued filter keys because string equality cannot
 * decide `{ $in: [...] }`. So nothing in this codebase verifies that the remote
 * implements `$in` at all. If it does not, these queries are broken
 * independently of the `_id`/`row_id` question — and per #1260, a filter key
 * the remote does not resolve fails as a silent empty result that looks exactly
 * like a correct, empty answer.
 *
 * I could not settle that empirically (no reachable ZeroDB credential in this
 * pass; the ZeroDB MCP servers were down). So the fix is deliberately chosen to
 * be correct WHETHER OR NOT the remote honours `$in` or `_id`: the id clause is
 * removed from the wire filter entirely, the remaining constraints are sent,
 * and ids are matched client-side against both `_id` and `row_id`. Nothing is
 * left depending on an unverified remote behaviour.
 */

jest.unmock('../../../services/zerodbService');
jest.unmock('../../../services/databaseAdapter');

const SERVICE = '../../../services/zerodbService';
const ADAPTER = '../../../services/databaseAdapter';

/**
 * Stub whose POST records the filter it was given and returns rows that match
 * only the NON-`$in` parts of it — i.e. it models a remote that does NOT
 * implement `$in` (the pessimistic, unverified case). A stub that implemented
 * `$in` would let a wire-level fix pass while production stayed broken.
 */
const adapterWithRows = (rows, { bodies = [] } = {}) => {
  jest.resetModules();
  const svc = require(SERVICE);
  svc.useLocalFallback = false;
  svc.projectId = 'P';
  svc.initialized = true;

  svc.client = {
    post: jest.fn(async (url, body) => {
      bodies.push(body);
      const filter = body.filter || {};
      const matched = rows.filter((r) =>
        Object.entries(filter).every(([k, v]) => {
          if (v === null || v === undefined) return true;
          if (v && typeof v === 'object') return false;  // remote ignores $in → no match
          const rv = r.row_data[k] !== undefined ? r.row_data[k] : r[k];
          return rv !== undefined && rv !== null && String(rv).includes(String(v));
        })
      );
      return { data: { data: matched.slice(0, body.limit), total: matched.length } };
    }),
    get: jest.fn(), put: jest.fn(), delete: jest.fn(),
  };

  const adapter = require(ADAPTER);
  adapter._ensureInitialized = async () => {};
  return { adapter, svc, bodies };
};

/**
 * The mixed population the fix has to serve. `m1`/`m2` are
 * ZeroDBModel.create-shaped (a real `_id` in row_data, distinct from row_id);
 * `a1`/`a2` are databaseAdapter.create-shaped (row_id only, no `_id`).
 */
const MIXED_ROWS = [
  { row_id: 'rid-m1', row_data: { _id: 'mid-1', companyId: 'c1', name: 'model-one' } },
  { row_id: 'rid-m2', row_data: { _id: 'mid-2', companyId: 'c1', name: 'model-two' } },
  { row_id: 'rid-a1', row_data: { companyId: 'c1', name: 'adapter-one' } },
  { row_id: 'rid-a2', row_data: { companyId: 'c2', name: 'other-tenant' } },
];

const names = (rows) => rows.map((r) => r.name).sort();

describe('#978 — bulk { _id: { $in } } resolves against both id kinds', () => {
  it('matches rows by their row_id (the adapter-created shape)', async () => {
    // These rows have NO `_id` at all. Production share_classes rows look
    // exactly like this — verified live.
    const { adapter } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.find('Stakeholder', { _id: { $in: ['rid-a1'] } });

    expect(names(found)).toEqual(['adapter-one']);
  });

  it('matches rows by their row_data._id (the ZeroDBModel-created shape)', async () => {
    // The half of the population #978's premise says does not exist. A fix
    // that rewrote `_id` -> `row_id` on the wire would return nothing here.
    const { adapter } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.find('Stakeholder', { _id: { $in: ['mid-1', 'mid-2'] } });

    expect(names(found)).toEqual(['model-one', 'model-two']);
  });

  it('matches a MIXED list of row_ids and _ids in one query', async () => {
    // The realistic case: a caller holds ids it got from different endpoints
    // and cannot know which kind each is.
    const { adapter } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.find('Stakeholder', { _id: { $in: ['mid-1', 'rid-a1'] } });

    expect(names(found)).toEqual(['adapter-one', 'model-one']);
  });

  it('returns [] for ids that match nothing, without returning everything', async () => {
    // The dangerous failure direction. Stripping the id clause from the wire
    // filter means the remote sees a BROADER query, so if the client-side
    // match were skipped the caller would receive every row in the table.
    const { adapter } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.find('Stakeholder', { _id: { $in: ['nope'] } });

    expect(found).toEqual([]);
  });

  it('returns [] for an EMPTY $in list rather than every row', async () => {
    // `{ $in: [] }` means "none" in Mongo. Getting this wrong is a
    // platform-wide disclosure: triggerEngineService passes
    // `recipientConfig.specificUsers`, which can legitimately be empty.
    const { adapter } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.find('Stakeholder', { _id: { $in: [] } });

    expect(found).toEqual([]);
  });

  it('still applies the OTHER filter keys — tenancy is not widened', async () => {
    // triggerEngineService:554 sends
    //   { _id: { $in: specificUsers }, companyId: triggerCompanyId }
    // The companyId constraint MUST survive. If stripping the id clause also
    // dropped the tenancy clause, this fix would manufacture a cross-tenant
    // leak out of a correctness bug.
    const { adapter, bodies } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.find('Stakeholder', {
      _id: { $in: ['mid-1', 'rid-a2'] },
      companyId: 'c1',
    });

    expect(names(found)).toEqual(['model-one']);
    expect(JSON.stringify(found)).not.toContain('other-tenant');
    // and the surviving constraint really did go on the wire
    expect(bodies[0].filter).toMatchObject({ companyId: 'c1' });
  });

  it('does not send the unresolvable id clause to the remote', async () => {
    const { adapter, bodies } = adapterWithRows(MIXED_ROWS);

    await adapter.find('Stakeholder', { _id: { $in: ['mid-1'] } });

    expect(bodies).toHaveLength(1);
    expect(bodies[0].filter).not.toHaveProperty('_id');
  });

  it('handles row_id: { $in } the same way', async () => {
    // Some call sites already query row_id directly; they deserve the same
    // client-side resolution rather than depending on remote $in support.
    const { adapter } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.find('Stakeholder', { row_id: { $in: ['rid-m2'] } });

    expect(names(found)).toEqual(['model-two']);
  });

  it('leaves a BARE id-only filter on the wire for _resolveById to handle', async () => {
    // THE IMPORTANT NEGATIVE CASE, and the one that caught a real regression
    // in the first draft of this fix.
    //
    // `_resolveById` (#964's chain) calls _findInZeroDB with `{ _id: id }` and
    // then `{ row_id: id }` — bare key, nothing else. If #978's handling
    // intercepted that, stripping the id key would send `{}`: the exact
    // "constraint evaporated, matches every row of every tenant" shape #1033
    // exists to detect, manufactured deliberately. Even with client-side
    // filtering afterwards, that pulls an unbounded slice of other tenants'
    // rows across the wire to find one record, and the first bug in the
    // client-side filter becomes a cross-tenant leak.
    //
    // So a bare id-only filter must reach the wire UNCHANGED. The first draft
    // broke this and `databaseAdapter.test.js`'s findById case caught it.
    const { adapter, bodies } = adapterWithRows(MIXED_ROWS);

    await adapter.find('Stakeholder', { _id: 'rid-a1' });

    expect(bodies[0].filter).toEqual({ _id: 'rid-a1' });
  });

  it('a bare id filter WITH another constraint is still resolved here', async () => {
    // Because the surviving constraint keeps the wire query bounded, so the
    // objection above does not apply — and a bare `_id` alongside a companyId
    // is otherwise just as dead as the $in form.
    const { adapter, bodies } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.find('Stakeholder', { _id: 'rid-a1', companyId: 'c1' });

    expect(names(found)).toEqual(['adapter-one']);
    expect(bodies[0].filter).toEqual({ companyId: 'c1' });
  });

  it('a single-element $in IS resolved here, unlike the bare form', async () => {
    // `_resolveById` only ever sends a bare key, so `{ _id: { $in: [one] } }`
    // is resolved by nothing today and is just as dead as the multi-id case.
    // This asymmetry is deliberate; pinning it so it is not "simplified" away.
    const { adapter } = adapterWithRows(MIXED_ROWS);

    const byRowId = await adapter.find('Stakeholder', { _id: { $in: ['rid-a1'] } });
    const byModelId = await adapter.find('Stakeholder', { _id: { $in: ['mid-1'] } });

    expect(names(byRowId)).toEqual(['adapter-one']);
    expect(names(byModelId)).toEqual(['model-one']);
  });

  it('does not confuse a prefix id with the real one', async () => {
    // The #979 lesson applied here: client-side id matching must be exact.
    const { adapter } = adapterWithRows([
      { row_id: 'abc', row_data: { name: 'target' } },
      { row_id: 'abcdef', row_data: { name: 'DECOY' } },
    ]);

    const found = await adapter.find('Stakeholder', { _id: { $in: ['abc'] } });

    expect(names(found)).toEqual(['target']);
  });

  it('coerces id values to strings before comparing', async () => {
    const { adapter } = adapterWithRows([
      { row_id: '7', row_data: { name: 'seven' } },
      { row_id: '77', row_data: { name: 'DECOY' } },
    ]);

    const found = await adapter.find('Stakeholder', { _id: { $in: [7] } });

    expect(names(found)).toEqual(['seven']);
  });

  it('leaves a query with no id clause completely untouched', async () => {
    const { adapter, bodies } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.find('Stakeholder', { companyId: 'c1' });

    expect(names(found)).toEqual(['adapter-one', 'model-one', 'model-two']);
    expect(bodies[0].filter).toEqual({ companyId: 'c1' });
  });

  it('leaves a non-id $in clause alone (it is not ours to resolve)', async () => {
    // `{ status: { $in: ['a','b'] } }` is a different problem (#1260's family)
    // and must not be silently stripped — doing so would widen the query.
    const { adapter, bodies } = adapterWithRows(MIXED_ROWS);

    await adapter.find('Stakeholder', { status: { $in: ['active'] } });

    expect(bodies[0].filter).toHaveProperty('status');
  });

  it('findOne gets the same resolution', async () => {
    const { adapter } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.findOne('Stakeholder', { _id: { $in: ['mid-2'] } });

    expect(found).not.toBeNull();
    expect(found.name).toBe('model-two');
  });

  it('findOne returns null, not a wrong row, when the id matches nothing', async () => {
    // The failure that would be worst: findOne returning whatever row the
    // broadened wire query happened to put first.
    const { adapter } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.findOne('Stakeholder', { _id: { $in: ['nope'] } });

    expect(found).toBeNull();
  });

  it('honours the caller limit after client-side id resolution', async () => {
    const { adapter } = adapterWithRows(MIXED_ROWS);

    const found = await adapter.find(
      'Stakeholder',
      { _id: { $in: ['mid-1', 'mid-2', 'rid-a1'] } },
      { limit: 2 }
    );

    expect(found).toHaveLength(2);
  });
});

describe('#978 — the six affected call-site shapes, verbatim', () => {
  /**
   * Each of these is the exact filter shape read off the cited line, so a
   * future refactor that breaks one of them fails here by name.
   */
  it('waterfallAnalysisController.compareScenarios: { _id: { $in: scenarioIds } }', async () => {
    const { adapter } = adapterWithRows([
      { row_id: 'w1', row_data: { _id: 'an-1', companyId: 'c1', name: 'scenario-a' } },
      { row_id: 'w2', row_data: { companyId: 'c1', name: 'scenario-b' } },
    ]);

    const found = await adapter.find('WaterfallAnalysis', { _id: { $in: ['an-1', 'w2'] } });

    expect(names(found)).toEqual(['scenario-a', 'scenario-b']);
  });

  it('triggerEngineService: { _id: { $in: specificUsers }, companyId }', async () => {
    const { adapter } = adapterWithRows([
      { row_id: 'u1', row_data: { _id: 'uid-1', companyId: 'c1', name: 'in-company' } },
      { row_id: 'u2', row_data: { _id: 'uid-2', companyId: 'c2', name: 'OTHER-TENANT' } },
    ]);

    const found = await adapter.find('User', {
      _id: { $in: ['uid-1', 'uid-2'] },
      companyId: 'c1',
    });

    expect(names(found)).toEqual(['in-company']);
  });

  it('investorCommunicationService: query._id = { $in: investorIds }', async () => {
    const { adapter } = adapterWithRows([
      { row_id: 'i1', row_data: { companyId: 'c1', name: 'investor-one' } },
    ]);

    const found = await adapter.find('Investor', { _id: { $in: ['i1'] } });

    expect(names(found)).toEqual(['investor-one']);
  });
});
