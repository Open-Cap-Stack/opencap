'use strict';

/**
 * Issue #953 — `PUT /api/v1/vesting-schedules/:id` always 400s, and it is not a
 * vesting bug at all.
 *
 * THE SYMPTOM, AND WHY IT SURVIVED THREE INVESTIGATIONS
 *
 * The issue reports a 100%-reproducible 400 on every edit of a vesting
 * schedule, with a body that says "not found", on a record that was read
 * successfully and passed its company-ownership check one line earlier. Three
 * agents investigated and each correctly cleared the obvious suspects: no
 * validation middleware is on the route, `stripTenancyFields` does not throw,
 * the controller is not the #1556 "read one key / write another" shape, and
 * the existing 27-test controller suite is green. All true. All irrelevant,
 * because the fault is two layers below the controller and is triggered by the
 * SHAPE OF THE ID, not by anything in the request body — which is exactly why
 * "click Edit, change nothing, click Save" fails identically to a real edit,
 * and why a curl with an id lifted from a working listing sometimes works.
 *
 * THE MECHANISM
 *
 * `databaseAdapter.findByIdAndUpdate` is a three-step fallback CHAIN:
 *
 *   1. `{ _id: id }`    -> `updateRows` -> queryTable -> no match, because an
 *                          adapter-created row has no `_id` at all, only a
 *                          `row_id`. Returns modified_count 0. Correct.
 *   2. `{ row_id: id }` -> `updateRows` -> this IS a single-key `row_id`
 *                          filter, so it takes the row_id FAST PATH added for
 *                          #829 -> `_readModifyWriteRow` -> `GET .../rows/<id>`
 *                          -> ZeroDB 404s, because the caller's id is a
 *                          BUSINESS id (`VS-…`, `GRANT-…`, `SAFE-…`), not a
 *                          row_id -> THREW.
 *   3. #964's business-id resolution — the step that resolves `scheduleId` to
 *                          the row's real internal key and writes it — was
 *                          NEVER REACHED, because step 2 raised instead of
 *                          reporting "nothing matched".
 *
 * A controller's generic `catch` then renders that transport 404 as HTTP 400.
 *
 * So step 2 destroyed step 3: the fast path treated "there is no row with this
 * row_id" as a hard error, when in this chain it means only "the caller's id
 * is not a row_id" — a no-match the chain already knows how to recover from.
 *
 * SCOPE: NOT A VESTING BUG
 *
 * Nothing in the broken path is vesting-specific. Every
 * `databaseAdapter.findByIdAndUpdate` caller that addresses a record by the
 * business id the API handed it — the documented usage #964 exists to
 * support — hit this. `_businessIdField` lists 20 such models
 * (`VestingSchedule`, `EquityGrant`, `SAFE`, `Termination`,
 * `WaterfallAnalysis`, `DigitalSignature`, `DocumentTemplate`, …).
 *
 * WHAT THE FIX IS NOT
 *
 * It is NOT "swallow the 404 and carry on with an empty object". A missing row
 * must not fall through to the PUT: `_applyUpdateToRowData({}, update)` yields
 * the update's own fields, and PUT-ing those to a nonexistent row id would
 * manufacture a row out of a typo — a failed update silently becoming a
 * phantom insert. The read failing and the write proceeding are two separate
 * decisions, and only the first is recoverable. Hence an explicit no-match
 * return.
 *
 * And it is narrow: only a genuine 404 is a no-match. A 5xx, a timeout or an
 * auth failure still raises, because reporting those as "matched nothing" is
 * the #1082/#1326 mistake of letting a failed request masquerade as a real
 * empty result.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

const TABLE = 'vesting_schedule';

/**
 * A transport that behaves the way production ZeroDB does in the two respects
 * that matter here:
 *
 *   - `row_id` is a top-level column, NOT a key inside `row_data`, so a
 *     `/query` filtered on `row_id` matches nothing (this is #829's premise and
 *     the reason the fast path exists at all);
 *   - `GET /rows/<id>` 404s for an id that is not a real row_id.
 */
function makeTransport(rows, { getError } = {}) {
  const state = new Map(rows.map((r) => [r.row_id, { ...r.row_data }]));
  const calls = [];

  const notFound = () => {
    // The real capitalised body, deliberately: a lower-cased paraphrase is
    // what let two earlier case-sensitive 404 matchers pass review while
    // never firing against a real payload.
    const err = new Error('Request failed with status code 404');
    err.response = { status: 404, data: { detail: `Not found: /rows/` } };
    return err;
  };

  return {
    state,
    calls,
    client: {
      post: jest.fn(async (url, body) => {
        calls.push(`POST ${url}`);
        if (!url.endsWith('/query')) return { data: {} };
        const filter = (body && body.filter) || {};
        const data = [...state.entries()]
          .filter(([, rd]) => Object.entries(filter).every(([k, v]) => {
            if (v === null || v === undefined) return true;
            if (v && typeof v === 'object') return true;
            // row_id/_id are not in row_data: an undefined field cannot match.
            if (rd[k] === undefined) return false;
            return String(rd[k]) === String(v);
          }))
          .map(([row_id, rd]) => ({ row_id, row_data: { ...rd } }));
        return { data: { data, total: data.length } };
      }),
      get: jest.fn(async (url) => {
        calls.push(`GET ${url}`);
        if (getError) throw getError;
        const id = url.split('/rows/')[1];
        if (!state.has(id)) throw notFound();
        return { data: { row_id: id, row_data: { ...state.get(id) } } };
      }),
      put: jest.fn(async (url, body) => {
        calls.push(`PUT ${url}`);
        const id = url.split('/rows/')[1];
        if (!state.has(id)) throw notFound();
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

const ROW_ID = '11111111-2222-3333-4444-555555555555';
const schedule = () => ([{
  row_id: ROW_ID,
  row_data: {
    scheduleId: 'VS-ABCD1234',
    companyId: 'ainative-studio',
    totalShares: 1,
    status: 'active',
  },
}]);

describe('#953: the row_id fast path reports a no-match instead of raising', () => {
  it('returns modified_count 0 when the id is not a real row_id', async () => {
    // PRE-FIX: this REJECTS with 'Request failed with status code 404', which
    // is the 400 the issue reports once a controller's catch renders it.
    const t = makeTransport(schedule());
    install(t);

    const result = await zerodbService.updateRows(TABLE, {
      filter: { row_id: 'VS-ABCD1234' },
      update: { totalShares: 2 },
    });

    expect(result).toEqual({ modified_count: 0, matched_count: 0 });
  });

  it('does NOT create a phantom row when the target does not exist', async () => {
    // The whole reason the fix is an explicit no-match RETURN rather than
    // defaulting the read to `{}`: a defaulted read would compute row_data
    // from the update alone and PUT it, turning a failed update into an insert
    // at an id nobody asked for.
    const t = makeTransport(schedule());
    install(t);

    await zerodbService.updateRows(TABLE, {
      filter: { row_id: 'VS-ABCD1234' },
      update: { totalShares: 2 },
    });

    expect(t.state.has('VS-ABCD1234')).toBe(false);
    expect(t.state.size).toBe(1);
    expect(t.client.put).not.toHaveBeenCalled();
    // And the real row is untouched.
    expect(t.state.get(ROW_ID).totalShares).toBe(1);
  });

  it('still applies the update when the row_id IS real', async () => {
    // The fast path's happy case must be byte-for-byte unchanged — this is the
    // guard against "fixed the 404 by breaking #829".
    const t = makeTransport(schedule());
    install(t);

    const result = await zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW_ID },
      update: { totalShares: 7 },
    });

    expect(result).toEqual({ modified_count: 1, matched_count: 1 });
    expect(t.state.get(ROW_ID).totalShares).toBe(7);
    // Unrelated fields survive the read-modify-write.
    expect(t.state.get(ROW_ID).scheduleId).toBe('VS-ABCD1234');
  });

  it('a relative update on a missing row is a no-match, not an insert', async () => {
    // The retry loop reads too, and had the same defect. A `$inc` against an
    // absent row must not invent one seeded at the delta.
    const t = makeTransport(schedule());
    install(t);

    const result = await zerodbService.updateRows(TABLE, {
      filter: { row_id: 'VS-NOPE' },
      update: { $inc: { totalShares: 1 } },
    });

    expect(result).toEqual({ modified_count: 0, matched_count: 0 });
    expect(t.state.has('VS-NOPE')).toBe(false);
    expect(t.client.put).not.toHaveBeenCalled();
  });

  it('a relative update on a REAL row still increments', async () => {
    const t = makeTransport(schedule());
    install(t);

    const result = await zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW_ID },
      update: { $inc: { totalShares: 4 } },
    });

    expect(result).toEqual({ modified_count: 1, matched_count: 1 });
    expect(t.state.get(ROW_ID).totalShares).toBe(5);
  });
});

describe('#953: only a genuine 404 is a no-match — every other fault still raises', () => {
  it('a 500 raises rather than reporting "matched nothing"', async () => {
    const boom = new Error('Request failed with status code 500');
    boom.response = { status: 500, data: { detail: 'Internal Server Error' } };
    const t = makeTransport(schedule(), { getError: boom });
    install(t);

    await expect(zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW_ID },
      update: { totalShares: 2 },
    })).rejects.toThrow(/500/);
  });

  it('an auth failure raises rather than reporting "matched nothing"', async () => {
    // The #1409 shape: an expired credential answering every read must never
    // be indistinguishable from a clean "nothing to do".
    const denied = new Error('Request failed with status code 401');
    denied.response = { status: 401, data: { detail: 'AUTH_REQUIRED' } };
    const t = makeTransport(schedule(), { getError: denied });
    install(t);

    await expect(zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW_ID },
      update: { totalShares: 2 },
    })).rejects.toThrow(/401/);
  });

  it('a transport timeout raises', async () => {
    const timeout = new Error('timeout of 30000ms exceeded');
    timeout.code = 'ECONNABORTED';
    const t = makeTransport(schedule(), { getError: timeout });
    install(t);

    await expect(zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW_ID },
      update: { totalShares: 2 },
    })).rejects.toThrow(/timeout/);
  });
});

describe('#953: isRowNotFound has one definition, and it is case-insensitive', () => {
  // Two earlier copies of this matcher tested `.includes('not found')` against
  // ZeroDB's CAPITALISED body and were therefore dead on arrival. Pinned here
  // so a fourth hand-written copy cannot quietly reintroduce that.
  const { isRowNotFound } = zerodbService;

  it('matches the structured 404 status', () => {
    expect(isRowNotFound({ response: { status: 404 } })).toBe(true);
  });

  it("matches ZeroDB's real CAPITALISED detail body", () => {
    expect(isRowNotFound({
      response: { status: 503, data: { detail: 'Not found: /api/v1/projects/p/database/tables/t/rows/x' } },
    })).toBe(true);
  });

  it('matches a not-found message with no response at all', () => {
    expect(isRowNotFound(new Error('Row Not Found'))).toBe(true);
  });

  it('does not match a 500', () => {
    expect(isRowNotFound({ response: { status: 500, data: { detail: 'boom' } }, message: 'boom' })).toBe(false);
  });

  it('does not match a 401', () => {
    expect(isRowNotFound({ response: { status: 401, data: { detail: 'AUTH_REQUIRED' } }, message: 'unauthorized' })).toBe(false);
  });

  it('does not match a null/undefined error', () => {
    expect(isRowNotFound(null)).toBe(false);
    expect(isRowNotFound(undefined)).toBe(false);
  });
});

describe('#953 end to end: findByIdAndUpdate resolves a BUSINESS id again', () => {
  // The actual regression this issue is about. The adapter's three-step chain
  // must reach step 3 and write the right row.
  const databaseAdapter = require('../../services/databaseAdapter');

  it('updates a VestingSchedule addressed by its scheduleId', async () => {
    const t = makeTransport(schedule());
    install(t);
    const savedInit = databaseAdapter._ensureInitialized;
    databaseAdapter._ensureInitialized = async () => {};

    try {
      const row = await databaseAdapter.findByIdAndUpdate(
        'VestingSchedule',
        'VS-ABCD1234',
        { totalShares: 9 },
        { new: true },
      );

      // PRE-FIX this REJECTS at step 2 with the transport 404.
      expect(row).not.toBeNull();
      expect(row.totalShares).toBe(9);
      // Written to the REAL row, not to a phantom keyed by the business id.
      expect(t.state.get(ROW_ID).totalShares).toBe(9);
      expect(t.state.has('VS-ABCD1234')).toBe(false);
    } finally {
      databaseAdapter._ensureInitialized = savedInit;
    }
  });

  it('still returns null for an id that matches nothing at all', async () => {
    // The fix must not turn "no such record" into a success. #1452's null-on-
    // no-match contract is what makes 12 controllers' `if (!row) return 404`
    // guards fire, and it has to survive this change.
    const t = makeTransport(schedule());
    install(t);
    const savedInit = databaseAdapter._ensureInitialized;
    databaseAdapter._ensureInitialized = async () => {};

    try {
      const row = await databaseAdapter.findByIdAndUpdate(
        'VestingSchedule',
        'VS-DOES-NOT-EXIST',
        { totalShares: 9 },
        { new: true },
      );
      expect(row).toBeNull();
      expect(t.client.put).not.toHaveBeenCalled();
    } finally {
      databaseAdapter._ensureInitialized = savedInit;
    }
  });
});
