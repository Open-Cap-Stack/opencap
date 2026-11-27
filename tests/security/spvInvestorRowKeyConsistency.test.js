/**
 * Regression tests for #1714 — SPVInvestor resolves the same LP record's id
 * three different ways, one of them against `rowKey`'s documented order.
 *
 * WHAT THIS IS, STATED HONESTLY
 *
 * This is NOT a live bug today, and the tests are written to say so rather
 * than to imply a break that does not exist. `req.lpRecord` is set by
 * `requireLPMembership` from `SPVInvestor.find`/`findOne`, which are
 * `ZeroDBModel` reads, and `ZeroDBModel.create` writes a real `_id` INTO
 * row_data (models/base/ZeroDBModel.js:407, read back at :424) — so `_id`
 * survives the read and all three spellings work.
 *
 * The distinction that makes that true is the one #1695 turned on, and it is
 * not visible at any of these three call sites:
 *
 *   rows from databaseAdapter  ->  row_id, NO _id
 *   rows from models/*.js      ->  BOTH
 *
 * So the risk is a future change routing any of these reads through
 * `databaseAdapter` — the direction this codebase has been moving. That would
 * silently break `updateMyInvestorRecord` while `projectOwnLPRecord` and the
 * wire handler kept working, with the three lines sitting in one file looking
 * interchangeable.
 *
 * The valuable assertion is therefore CONSISTENCY under the adapter row shape,
 * not "this endpoint is broken". The `row_id`-only fixture is what an adapter
 * row looks like; before the fix, line 565 resolved `undefined` from it while
 * its two siblings resolved the real id.
 *
 * `rowKey` also uses `??` rather than `||`, which the three hand-rolled chains
 * did not — the falsy slip its own doc comment calls "how this bug class
 * survives its own fix". Pinned below with an empty-string `_id`.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SPVInvestor', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn()
}));
jest.mock('../../models/SPV', () => ({ findOne: jest.fn(), find: jest.fn() }));
jest.mock('../../models/SPVTimeline', () => ({ create: jest.fn(), find: jest.fn() }));
jest.mock('../../services/emailService', () => ({ sendSPVStatusChange: jest.fn() }));

const SPVInvestor = require('../../models/SPVInvestor');
const controller = require('../../controllers/SPVInvestor');

const SPV_ID = 'SPV-1';

const res = () => {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
};

/** The id `findOneAndUpdate` was actually asked to address. */
const addressedId = () => SPVInvestor.findOneAndUpdate.mock.calls[0]?.[0]?._id;

beforeEach(() => {
  jest.clearAllMocks();
  SPVInvestor.findOneAndUpdate.mockResolvedValue({ status: 'committed', spvId: SPV_ID });
});

describe('#1714 updateMyInvestorRecord addresses the LP row by a real id', () => {
  const run = (lpRecord) =>
    controller.updateMyInvestorRecord(
      {
        params: { id: SPV_ID },
        body: { status: 'committed' },
        lpRecord,
        user: { userId: 'U-1', email: 'lp@example.com' }
      },
      res()
    );

  it('resolves an adapter-shaped row (row_id, no _id) to its row_id', async () => {
    // Pre-fix: `lpRecord._id || lpRecord.id || lpRecord.row_id` with `_id`
    // first still reaches row_id here, because `||` skips the two undefined
    // keys. The breakage is the ORDER, which the next case isolates.
    await run({ row_id: 'row-lp-1', spvId: SPV_ID, status: 'invited' });

    expect(addressedId()).toBe('row-lp-1');
  });

  it('prefers _id over row_id when a row carries BOTH', async () => {
    /**
     * ISSUE #2101: THIS ASSERTION WAS INVERTED, AND IT PINNED A LIVE OUTAGE.
     *
     * It previously expected `'row-lp-1'` — the `row_id` — and called the `_id`
     * "stale". The opposite is true in a FILTER VALUE. `row_id` is a top-level
     * ZeroDB column, not a field inside `row_data`, so the filter (which is
     * evaluated against `row_data`) cannot match on it — see
     * `services/zerodbService.js:1713` — and `ZeroDBModel` has no
     * `_id`<->`row_id` re-application, unlike `databaseAdapter`. So addressing
     * the row by `row_id` matched nothing, `findOneAndUpdate` returned null,
     * and both LP self-service writes answered 404 with nothing persisted.
     *
     * `utils/rowKey.js`'s `row_id`-first order is NOT wrong — it is answering a
     * different question. It emits an id TO A CLIENT, where `row_id` is the
     * addressable one, and the file's other two call sites (`projectCoInvestor`,
     * `projectOwnLPRecord`) are right to use it. Only the two filter sites were
     * wrong, and they now go through `lpFilter`.
     *
     * WHY THIS SUITE COULD NOT SEE THE OUTAGE: it mocks `findOneAndUpdate`
     * (`:41`), `mockResolvedValue`s a success (`:65`) so the handler's 404
     * branch is unreachable, and asserts only which id was PASSED (`:60`). The
     * persistence is pinned in `spvInvestorSelfServicePersists.test.js`
     * instead, which drives the real model against a `row_data`-only filter
     * store. This test is kept because the id CHOICE is still worth asserting —
     * with the expectation corrected.
     */
    await run({ row_id: 'row-lp-1', _id: 'model-id-1', spvId: SPV_ID, status: 'invited' });

    expect(addressedId()).toBe('model-id-1');
  });

  it('does not let an empty-string id fall through to a different key', async () => {
    // `rowKey` uses `??`-style skipping of undefined/null/'' per key rather
    // than `||` over the whole chain, so an empty `_id` is skipped but a
    // legitimate falsy-ish id is not silently swapped for another field.
    // The hand-rolled `||` chains could not express this.
    await run({ row_id: '', _id: 'real-id', spvId: SPV_ID, status: 'invited' });

    expect(addressedId()).toBe('real-id');
  });

  it('still works for a model-shaped row carrying only _id', async () => {
    // Back-compat: ZeroDBModel.create DOES write an _id, and that population
    // must keep resolving. A fix that only looked at row_id would break it.
    await run({ _id: 'U-model-1', spvId: SPV_ID, status: 'invited' });

    expect(addressedId()).toBe('U-model-1');
  });
});

describe('#1714 all three LP-id resolutions in the file agree', () => {
  // The point of the issue: three spellings of one question. Under the adapter
  // row shape they must give the SAME answer, or a future provenance change
  // breaks one site and not the others.
  const ADAPTER_ROW = {
    row_id: 'row-lp-9',
    spvId: SPV_ID,
    status: 'invited',
    name: 'Example LP',
    email: 'lp@example.com'
  };

  it('projectOwnLPRecord exposes the same id updateMyInvestorRecord writes to', async () => {
    await controller.updateMyInvestorRecord(
      {
        params: { id: SPV_ID },
        body: { status: 'committed' },
        lpRecord: { ...ADAPTER_ROW },
        user: { userId: 'U-1' }
      },
      res()
    );
    const writtenTo = addressedId();

    // getMyInvestorRecord projects the same record through projectOwnLPRecord
    // and returns it directly (:702). `role: 'investor'` is load-bearing: a
    // staff role is routed through verifySPVOwnership first (:692) and would
    // never reach the projection, so a test without it measures nothing.
    SPVInvestor.findOne.mockResolvedValue({ ...ADAPTER_ROW });
    const r = res();
    await controller.getMyInvestorRecord(
      {
        params: { id: SPV_ID },
        lpRecord: { ...ADAPTER_ROW },
        user: { userId: 'U-1', role: 'investor' }
      },
      r
    );

    const projected = r.json.mock.calls[0]?.[0];
    const exposedId = projected?.id;

    // An LP handed `id` by the read endpoint must be able to address the same
    // row on the write endpoint. Two different answers here is the latent bug.
    expect(exposedId).toBe('row-lp-9');
    expect(writtenTo).toBe(exposedId);
  });
});
