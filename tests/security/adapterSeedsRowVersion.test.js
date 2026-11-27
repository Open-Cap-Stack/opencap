/**
 * Issue #1604 — `databaseAdapter.create` never seeded `__v`, so every row it
 * wrote was born outside the optimistic-locking guard.
 *
 * ## The gap this closes
 *
 * #1550 made `ZeroDBModel.updateOne`'s locking fail CLOSED on a row with no
 * `__v`: the row is treated as version 0 and backfilled on the write. That is
 * correct, and it works — but it heals a row on its **first** guarded write,
 * not retroactively. #1550's own suite says so honestly
 * (`tests/unit/models/zerodbOptimisticLockFailOpen.test.js`, "the honest
 * limit: the FIRST guarded write is still unprotected").
 *
 * So the residual exposure is exactly the set of rows that have never had a
 * guarded write. And the two creation paths disagreed about whose job it was to
 * seed a version:
 *
 *     ZeroDBModel.create    -> sets `__v: 0`   (ZeroDBModel.js:308)
 *     databaseAdapter.create -> set NOTHING    (0 occurrences of `__v`)
 *
 * Four models that take guarded writes have a live `databaseAdapter.create`
 * path — BoardResolution, EquityPlan, Termination, VestingSchedule — so their
 * tables really do contain versionless rows. `securities` is the uncomfortable
 * case: SAFE and SAFEConversion are model-created, but EquityPlan writes the
 * same table through the adapter, so one table holds a mix.
 *
 * ## Why seeding on create is the part worth doing first
 *
 * A backfill migration alone would be a snapshot of a moving target: every new
 * adapter-created row would reopen the window for itself the moment the
 * migration finished. Seeding on create is what makes the eventual backfill a
 * one-time catch-up on a shrinking set rather than a treadmill.
 *
 * The backfill itself (and the decision about which tables count) is
 * deliberately NOT part of this change — it needs the row count #1409 is
 * blocked on, and a migration whose effect cannot be measured is the guessed
 * repair #1365 warns against.
 *
 * ## Why this is a ratchet and not just a unit test
 *
 * The defect was an ABSENCE — nobody removed the seeding, it was simply never
 * there, and nothing noticed for the lifetime of the adapter. A test that only
 * checked a return value could pass while the field was dropped somewhere
 * between here and the wire. So this asserts the version reaches
 * `zerodbService.insertRow` — the actual boundary to storage.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn().mockResolvedValue(true),
  insertRow: jest.fn(),
  queryTable: jest.fn().mockResolvedValue({ data: [] }),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  createTable: jest.fn().mockResolvedValue(true),
  client: { put: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project',
}));

const databaseAdapter = require('../../services/databaseAdapter');
const zerodbService = require('../../services/zerodbService');

/** What actually reached the storage boundary on the Nth insert. */
const insertedDoc = (n = 0) => zerodbService.insertRow.mock.calls[n][1];

describe('#1604 databaseAdapter.create seeds the optimistic-locking version', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.insertRow.mockImplementation(async (table, doc) => ({
      data: [{ row_id: 'row_1', row_data: { ...doc } }],
    }));
  });

  it('writes __v: 0 on a new row', async () => {
    await databaseAdapter.create('BoardResolution', {
      companyId: 'COMP-1604',
      title: 'Approve the option pool increase',
    });

    // Asserted at the storage boundary, not on the return value: the defect
    // was an absence, so the test has to prove the field travels all the way
    // to insertRow rather than being added and then dropped.
    expect(zerodbService.insertRow).toHaveBeenCalledTimes(1);
    expect(insertedDoc()).toMatchObject({ __v: 0 });
  });

  it.each([
    ['BoardResolution', 'board_resolution'],
    ['EquityPlan', 'equity_plans'],
    ['Termination', 'terminations'],
    ['VestingSchedule', 'vesting_schedules'],
  ])('seeds __v for %s, a guarded model with a live adapter-create path', async (model) => {
    // These four are the MEASURED at-risk set: each takes guarded writes
    // (guardedMerge/guardedTransition) AND is created through the adapter, so
    // each really does have versionless rows in production today.
    await databaseAdapter.create(model, { companyId: 'COMP-1604' });
    expect(insertedDoc()).toHaveProperty('__v', 0);
  });

  it('does not overwrite a caller-supplied __v', async () => {
    // Same precedence as ZeroDBModel.create, which spreads `...data` AFTER its
    // own `__v: 0`. A migration or an import replaying a row at a known
    // version must be able to say so, and silently resetting it to 0 would
    // make the guard compare against the wrong baseline.
    await databaseAdapter.create('BoardResolution', { companyId: 'C', __v: 7 });
    expect(insertedDoc()).toHaveProperty('__v', 7);
  });

  it('leaves every other field exactly as the caller passed it', async () => {
    // Seeding a version must not become a quiet rewrite of the payload — the
    // adapter is the write path for ~55 model names and a surprise mutation
    // here would surface far from this change.
    const payload = {
      companyId: 'COMP-1604',
      title: 'Adopt the 2026 equity plan',
      votesFor: 3,
      nested: { a: 1 },
    };

    await databaseAdapter.create('BoardResolution', { ...payload });

    expect(insertedDoc()).toMatchObject(payload);
  });

  it('still seeds __v on the retry that follows an auto-created table', async () => {
    // The create path swallows a 404/500, creates the table, and retries. That
    // second insert is a separate call and could easily miss the seeding — it
    // is exactly the branch a narrow fix forgets.
    zerodbService.insertRow
      .mockRejectedValueOnce(new Error('404 table not found'))
      .mockImplementationOnce(async (table, doc) => ({
        data: [{ row_id: 'row_1', row_data: { ...doc } }],
      }));

    await databaseAdapter.create('Termination', { companyId: 'COMP-1604' });

    expect(zerodbService.createTable).toHaveBeenCalled();
    expect(zerodbService.insertRow).toHaveBeenCalledTimes(2);
    // Both attempts must carry it, since either could be the one that lands.
    expect(insertedDoc(0)).toHaveProperty('__v', 0);
    expect(insertedDoc(1)).toHaveProperty('__v', 0);
  });

  it('is robust to a null or undefined payload rather than throwing', async () => {
    // Callers in this repo do pass sparse objects. A TypeError here would turn
    // a hardening change into an outage on a path that previously worked.
    await expect(databaseAdapter.create('BoardResolution', undefined))
      .resolves.toBeDefined();
    expect(insertedDoc()).toHaveProperty('__v', 0);
  });
});

describe('#1604 the ratchet: the seeding cannot be removed silently', () => {
  it('databaseAdapter.js references __v, so the seeding is visible in the source', () => {
    // The original defect was that `grep -c "__v" services/databaseAdapter.js`
    // returned 0 for the lifetime of the file and nothing noticed, because an
    // absence has no failing test. This is the cheap, direct guard against
    // returning to that state.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../../services/databaseAdapter.js'), 'utf8'
    );
    expect(src).toMatch(/__v/);
  });

  it('agrees with ZeroDBModel.create, so the two write paths cannot drift apart', () => {
    // The whole bug was the two creation paths disagreeing about whose job the
    // version was. Pinning that they both seed it is what stops the
    // disagreement reappearing from the other side.
    const fs = require('fs');
    const path = require('path');
    const model = fs.readFileSync(
      path.join(__dirname, '../../models/base/ZeroDBModel.js'), 'utf8'
    );
    expect(model).toMatch(/__v:\s*0/);
  });
});
