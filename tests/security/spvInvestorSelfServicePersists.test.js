'use strict';

/**
 * Issue #2101: both LP self-service write endpoints returned 404 and persisted
 * NOTHING, on every request.
 *
 *   PATCH /api/v1/spv/:id/investors/me       (routes/v1/spvRoutes.js:143)
 *   POST  /api/v1/spv/:id/investors/me/commit (routes/v1/spvRoutes.js:163)
 *
 * `controllers/SPVInvestor.js:573` and `:922` built the filter as
 * `{ _id: rowKey(lpRecord), spvId }`. `rowKey` tries `row_id` FIRST
 * (utils/rowKey.js:63) — correct for emitting an id TO a client, wrong in a
 * filter VALUE: `row_id` is a top-level ZeroDB column, not a field inside
 * `row_data`, so `queryTable` cannot match on it (zerodbService.js:1713), and
 * `ZeroDBModel` has no `_id`<->`row_id` re-application. The client-side
 * fallback compares `item._id === value` (ZeroDBModel.js:1032) where `item._id`
 * is `row_data._id`, generated independently at `:613`. So the filter matched
 * nothing and both handlers turned the null into a 404.
 *
 * WHY THIS SUITE EXISTS, AND WHY IT IS NOT spvInvestorRowKeyConsistency.
 *
 * That suite mocks `SPVInvestor.findOneAndUpdate` away entirely (`:41`),
 * `mockResolvedValue`s a success (`:65`) so the 404 branch is unreachable, and
 * asserts only WHICH ID WAS PASSED (`:60 addressedId()`). Its test at `:89-97`
 * goes further and pins the defect as correct, calling the only matchable key
 * "a stale `_id`".
 *
 * So this suite does the one thing that catches it: it drives the REAL model
 * against a store with ZeroDB's real `row_data`-only filter semantics, and
 * asserts the row PERSISTED — not which id the controller chose.
 */

jest.mock('../../services/zerodbService');
jest.mock('../../services/emailService', () => ({
  sendSPVStatusChange: jest.fn().mockResolvedValue(undefined),
  sendSPVCommitmentConfirmed: jest.fn().mockResolvedValue(undefined),
  sendSPVWireInstructions: jest.fn().mockResolvedValue(undefined),
}));

const zerodbService = require('../../services/zerodbService');
const SPVInvestor = require('../../models/SPVInvestor');
const SPV = require('../../models/SPV');
const controller = require('../../controllers/SPVInvestor');

const SPV_ID = 'SPV_X';
const ROW_ID = 'rid_lp_1';
const ROW_DATA_ID = 'f70c5caa-d3ea-4e68-a6f2-2524d8528ac0';

/**
 * A store with ZeroDB's REAL semantics, which is the whole point of the suite:
 *
 *   - `row_id` is a TOP-LEVEL column and is NOT filterable, because the filter
 *     is evaluated against `row_data`.
 *   - `row_data._id` is a separate value the model generated itself.
 *
 * A mock that filtered on both keys indiscriminately would make the broken
 * filter look fine, which is exactly how this shipped.
 */
function installStore(initialRowData) {
  const row = { row_id: ROW_ID, row_data: { ...initialRowData } };

  zerodbService.queryTable = jest.fn(async (table, opts) => {
    const filter = (opts && opts.filter) || {};
    const keys = Object.keys(filter);
    // Unfilterable key -> the row cannot be found by it. Not an error, just a miss.
    const matches = keys.every((k) => String(row.row_data[k]) === String(filter[k]));
    return { data: keys.length === 0 || matches ? [{ row_id: row.row_id, row_data: { ...row.row_data } }] : [] };
  });
  zerodbService._withRetry = jest.fn((fn) => fn());
  zerodbService.projectId = 'proj';
  zerodbService.useLocalFallback = false;
  zerodbService.client = {
    put: jest.fn(async (url, body) => {
      row.row_data = { ...body.row_data };
      return { data: {} };
    }),
    get: jest.fn(async () => ({ data: {} })),
  };

  return { persisted: () => ({ ...row.row_data }) };
}

/** The LP record as `requireLPMembership` hands it to the handler: unwrapped. */
function lpRecord(overrides = {}) {
  return {
    row_id: ROW_ID,
    _id: ROW_DATA_ID,
    spvId: SPV_ID,
    email: 'lp@example.com',
    name: 'Real LP',
    status: 'invited',
    committedAmount: 0,
    wiredAmount: 0,
    __v: 0,
    ...overrides,
  };
}

function storedRowData(overrides = {}) {
  return {
    _id: ROW_DATA_ID,
    spvId: SPV_ID,
    email: 'lp@example.com',
    name: 'Real LP',
    status: 'invited',
    committedAmount: 0,
    wiredAmount: 0,
    __v: 0,
    ...overrides,
  };
}

function mockRes() {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
}

const statusOf = (res) => res.status.mock.calls.map((c) => c[0]);

beforeEach(() => {
  jest.clearAllMocks();
  // The SPV the LP is acting on. `lpMinimumInvestment` as a STRING, which is
  // what ZeroDB returns, so the minimum-commitment gate is exercised honestly.
  jest.spyOn(SPV, 'findOne').mockResolvedValue({
    SPVID: SPV_ID,
    Name: 'Fund I',
    Status: 'Active',
    ParentCompanyID: 'sponsor-co',
    lpMinimumInvestment: '25000',
    lpTerms: 'Standard LP terms apply.',
  });
  if (typeof SPV.findBySPVID === 'function') {
    jest.spyOn(SPV, 'findBySPVID').mockResolvedValue({
      SPVID: SPV_ID,
      Name: 'Fund I',
      Status: 'Active',
      ParentCompanyID: 'sponsor-co',
      lpMinimumInvestment: '25000',
      lpTerms: 'Standard LP terms apply.',
    });
  }
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('#2101 POST /spv/:id/investors/me/commit persists the commitment', () => {
  it('writes committedAmount, status, committedAt and lpTermsAcceptedAt', async () => {
    const { persisted } = installStore(storedRowData());

    const res = mockRes();
    await controller.submitCommitment(
      {
        params: { id: SPV_ID },
        body: { committedAmount: 50000, acceptLPTerms: true },
        query: {},
        user: { userId: 'u_lp', id: 'u_lp', role: 'investor', email: 'lp@example.com' },
        lpRecord: lpRecord(),
      },
      res
    );

    // Before the fix this was 404 — the handler's own `if (!updated)` branch.
    expect(statusOf(res)).not.toContain(404);
    expect(statusOf(res)).toContain(200);

    const row = persisted();
    expect(row.committedAmount).toBe(50000);
    expect(row.status).toBe('committed');
    expect(row.committedAt).toBeTruthy();
    // models/SPVInvestor.js:45-51 — the in-app LP-terms acceptance record,
    // explicitly distinct from committedAt, where absent means "no acceptance
    // on file" and never "accepted". Losing it loses the compliance evidence,
    // which is why it is asserted separately rather than folded into the above.
    expect(row.lpTermsAcceptedAt).toBeTruthy();
  });

  it('still refuses a commitment below the SPV minimum', async () => {
    // Guards against "fixing" this by loosening the filter so broadly that the
    // handler's real gates stop being reached.
    const { persisted } = installStore(storedRowData());

    const res = mockRes();
    await controller.submitCommitment(
      {
        params: { id: SPV_ID },
        body: { committedAmount: 100, acceptLPTerms: true },
        query: {},
        user: { userId: 'u_lp', id: 'u_lp', role: 'investor', email: 'lp@example.com' },
        lpRecord: lpRecord(),
      },
      res
    );

    expect(statusOf(res)).toContain(400);
    expect(persisted().status).toBe('invited');
    expect(persisted().committedAmount).toBe(0);
  });
});

describe('#2101 PATCH /spv/:id/investors/me persists the LP self-update', () => {
  it('writes the self-service fields it was given', async () => {
    const { persisted } = installStore(storedRowData());

    const res = mockRes();
    await controller.updateMyInvestorRecord(
      {
        params: { id: SPV_ID },
        // SELF_SERVICE_FIELDS is exactly ['status', 'committedAmount']
        // (controllers/SPVInvestor.js:492), so those are what a real request
        // can move. Anything else is dropped by the allowlist, not by this bug.
        body: { status: 'committed', committedAmount: 75000 },
        query: {},
        user: { userId: 'u_lp', id: 'u_lp', role: 'investor', email: 'lp@example.com' },
        lpRecord: lpRecord(),
      },
      res
    );

    expect(statusOf(res)).not.toContain(404);

    const row = persisted();
    expect(row.status).toBe('committed');
    expect(row.committedAmount).toBe(75000);
    expect(row.committedAt).toBeTruthy();
  });

  it('still refuses a status outside the self-service set', async () => {
    // 'wired' requires admin confirmation of funds received
    // (SELF_SERVICE_STATUSES, :499). Pinned so a fix to the filter cannot be
    // mistaken for a loosening of what an LP may set on themselves.
    const { persisted } = installStore(storedRowData());

    const res = mockRes();
    await controller.updateMyInvestorRecord(
      {
        params: { id: SPV_ID },
        body: { status: 'wired' },
        query: {},
        user: { userId: 'u_lp', id: 'u_lp', role: 'investor', email: 'lp@example.com' },
        lpRecord: lpRecord(),
      },
      res
    );

    expect(statusOf(res)).toContain(400);
    expect(persisted().status).toBe('invited');
  });
});

describe('#2101 the row is addressed by a key the store can actually match', () => {
  /**
   * The mechanism, pinned directly, so a future refactor of `rowKey` or of the
   * controllers cannot quietly reintroduce the same mismatch while the
   * end-to-end tests above still happen to pass for another reason.
   */
  it('a filter carrying row_id in the _id position matches nothing', async () => {
    installStore(storedRowData());

    const byRowId = await SPVInvestor.findOne({ _id: ROW_ID, spvId: SPV_ID });
    const byRowDataId = await SPVInvestor.findOne({ _id: ROW_DATA_ID, spvId: SPV_ID });

    // Not an assertion about what SHOULD be — it is the store's real behaviour,
    // and the reason the controllers must not use `row_id` here.
    expect(byRowId).toBeNull();
    expect(byRowDataId).not.toBeNull();
  });

  /**
   * Both of the tests below were added because a mutant SURVIVED: dropping the
   * `rowKey` fallback, and dropping `spvId`, each left the suite green. A
   * surviving mutant means the suite was not actually pinning that half of the
   * fix, so the tests are tightened rather than the survivors accepted.
   */
  it('still addresses a row that carries only row_id, as databaseAdapter returns', async () => {
    // Kills the "drop the rowKey fallback" mutant. A row read through
    // `databaseAdapter` has `row_id` and NO `_id`, and for that row the adapter
    // DOES resolve the id clause — so preferring `_id` must not become
    // requiring it, or this fix would break the other data path.
    const { persisted } = installStore(storedRowData({ _id: ROW_ID }));

    const res = mockRes();
    await controller.submitCommitment(
      {
        params: { id: SPV_ID },
        body: { committedAmount: 50000, acceptLPTerms: true },
        query: {},
        user: { userId: 'u_lp', id: 'u_lp', role: 'investor', email: 'lp@example.com' },
        // No `_id` at all — only `row_id`, the adapter-shaped row.
        lpRecord: { row_id: ROW_ID, spvId: SPV_ID, email: 'lp@example.com', name: 'Real LP', status: 'invited', committedAmount: 0, __v: 0 },
      },
      res
    );

    expect(statusOf(res)).not.toContain(404);
    expect(persisted().committedAmount).toBe(50000);
  });

  it('cannot address an LP record belonging to a DIFFERENT SPV', async () => {
    // Kills the "drop spvId from the filter" mutant, and it is a tenancy
    // property rather than a tidiness one: the id is the caller's own, but the
    // SPV in the path is not the one that record belongs to (#883/#1174). The
    // write must not land.
    const { persisted } = installStore(storedRowData({ spvId: 'SPV_OTHER' }));

    const res = mockRes();
    await controller.submitCommitment(
      {
        params: { id: SPV_ID },
        body: { committedAmount: 50000, acceptLPTerms: true },
        query: {},
        user: { userId: 'u_lp', id: 'u_lp', role: 'investor', email: 'lp@example.com' },
        lpRecord: lpRecord({ spvId: 'SPV_OTHER' }),
      },
      res
    );

    expect(statusOf(res)).toContain(404);
    expect(persisted().committedAmount).toBe(0);
    expect(persisted().status).toBe('invited');
  });
});
