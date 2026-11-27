'use strict';

/**
 * Issue #1745 — `vestingCronJob` addressed every schedule by `schedule._id`,
 * a field `databaseAdapter.find` never returns.
 *
 *     const schedules = await databaseAdapter.find('VestingSchedule', {...});
 *     ...
 *     await databaseAdapter.findByIdAndUpdate(
 *       'VestingSchedule', schedule._id, updateData, { new: true });
 *
 * `_findInZeroDB` unwraps rows as `{ ...row_data, row_id }`, so `_id` is
 * `undefined` for every row this job reads.
 *
 * ## WHY THIS THROWS RATHER THAN MIS-UPDATING
 *
 * `findByIdAndUpdate` opens with a falsy-id guard (`if (!id) throw`, #818 —
 * a real data-loss incident in which a null id reached a ZeroDB filter and
 * matched every row). That guard runs BEFORE the
 * `_id` -> `row_id` -> business-id fallback cascade, and the cascade only
 * rescues a truthy-but-wrong id. So the update throws immediately.
 *
 * `processVestingSchedules` catches per schedule and increments
 * `results.errors`, so the job completes with a success exit code while
 * updating ZERO schedules and vesting no shares. Two of the three `._id` reads
 * were in the error logs themselves, so the only diagnostic output said
 * "Error processing schedule undefined".
 *
 * ## WHY THE EXISTING SUITE WAS 11/11 GREEN AGAINST THIS
 *
 * The reason is the reusable part, and it is the same shape that left
 * `transferApprovalService` 32/32 green against #1650 and
 * `eightythreeBService` 26/26 against #1698:
 *
 *   1. every fixture in `vestingCronJob.test.js` hand-writes
 *      `_id: 'schedule1'` — a row shape the real adapter CANNOT produce; and
 *   2. its `findByIdAndUpdate` is a bare `jest.fn()`, which drops the real
 *      `if (!id) throw` precondition, so a call with `undefined` resolves
 *      happily.
 *
 * One of its assertions went further and pinned the defect as the expectation:
 *
 *     expect.objectContaining({ _id: 'schedule1' })
 *
 * So the file was not merely untested — it had a suite that made it look
 * covered while asserting the bug.
 *
 * ## WHAT THIS FILE DOES DIFFERENTLY
 *
 * Fixtures carry `row_id` and NO `_id`, which is the production shape, and
 * `findByIdAndUpdate` is wired to a store that enforces the adapter's real
 * `!id` precondition. Assertions are on the OUTCOME — `results.updated`,
 * `results.errors`, and what the store actually holds — not on the call shape,
 * because a call-shape assertion is what pinned the bug in the first place.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const mockFind = jest.fn();
const mockFindByIdAndUpdate = jest.fn();
const mockCreate = jest.fn();
const mockCalculateVestedShares = jest.fn();
const mockGetNextVestingEvent = jest.fn();

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  find: mockFind,
  findByIdAndUpdate: mockFindByIdAndUpdate,
  create: mockCreate
}));

jest.mock('../../../services/vestingCalculatorService', () => ({
  calculateVestedShares: mockCalculateVestedShares,
  getNextVestingEvent: mockGetNextVestingEvent
}));

const fs = require('fs');
const path = require('path');
const vestingCronJob = require('../../../jobs/vestingCronJob');

const ROW_ID = 'row-vs-0001';
const SCHEDULE_ID = 'VS-0001';

/**
 * A schedule in the shape `databaseAdapter.find` really returns.
 *
 * The absence of `_id` is the whole point and must not be "helpfully" added
 * by a later edit — there is an explicit anti-vacuity assertion below pinning
 * it, so doing so fails loudly rather than silently re-pinning the bug.
 */
const productionShapedSchedule = (overrides = {}) => ({
  row_id: ROW_ID,
  scheduleId: SCHEDULE_ID,
  companyId: 'COMP-1745',
  stakeholderId: 'STK-1745',
  totalShares: 1000,
  vestedShares: 0,
  unvestedShares: 1000,
  status: 'active',
  vestingStartDate: new Date('2024-01-01'),
  ...overrides
});

/**
 * A store that enforces the adapter's REAL precondition.
 *
 * `databaseAdapter.findByIdAndUpdate` throws on a falsy id by design
 * (databaseAdapter.js, #818). A bare `jest.fn()` does not, which is exactly
 * why the existing suite could not see this defect. Reproducing the throw is
 * what makes these assertions mean anything.
 */
function installStore(rows) {
  const store = rows.map((r) => ({ ...r }));

  mockFind.mockImplementation(async (_model, query = {}) =>
    store
      .filter((row) => Object.entries(query).every(([k, v]) => row[k] === v))
      .map((r) => ({ ...r })));

  mockFindByIdAndUpdate.mockImplementation(async (model, id, update) => {
    if (!id) {
      throw new Error(`findByIdAndUpdate called with no id for model ${model}`);
    }
    // The adapter resolves row_id, then _id, then the business id.
    const row = store.find(
      (r) => r.row_id === id || r._id === id || r.scheduleId === id
    );
    if (!row) return null;
    Object.assign(row, update);
    return { ...row };
  });

  mockCreate.mockResolvedValue({ row_id: 'row-notif-1' });

  return store;
}

describe('#1745 — vestingCronJob must address schedules by an id they carry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    console.error.mockRestore?.();
  });

  describe('anti-vacuity: the fixture is the production shape', () => {
    it('the fixture carries row_id and NO _id', () => {
      const s = productionShapedSchedule();
      expect(s.row_id).toBe(ROW_ID);
      expect(s._id).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(s, '_id')).toBe(false);
    });

    it('the pre-fix expression is undefined on it, so the defect is reachable', () => {
      expect(productionShapedSchedule()._id).toBeUndefined();
    });

    it('the store refuses a falsy id, as the real adapter does', async () => {
      installStore([]);
      await expect(mockFindByIdAndUpdate('VestingSchedule', undefined, {}))
        .rejects.toThrow(/no id/);
    });
  });

  describe('a partially vested schedule', () => {
    beforeEach(() => {
      mockCalculateVestedShares.mockReturnValue({
        vestedShares: 250,
        unvestedShares: 750,
        vestingPercentage: 25
      });
      mockGetNextVestingEvent.mockReturnValue({ eventDate: new Date('2025-02-01') });
    });

    it('updates the schedule instead of erroring on every row', async () => {
      const store = installStore([productionShapedSchedule()]);

      const results = await vestingCronJob.processVestingSchedules();

      // The outcome, not the call shape. Before the fix this was
      // { processed: 0, updated: 0, errors: 1 }.
      expect(results.updated).toBe(1);
      expect(results.errors).toBe(0);
      expect(results.processed).toBe(1);

      // And the row was really written.
      expect(store[0].vestedShares).toBe(250);
      expect(store[0].unvestedShares).toBe(750);
    });

    it('vests shares across several schedules, not just the first', async () => {
      const store = installStore([
        productionShapedSchedule(),
        productionShapedSchedule({ row_id: 'row-vs-0002', scheduleId: 'VS-0002' }),
        productionShapedSchedule({ row_id: 'row-vs-0003', scheduleId: 'VS-0003' })
      ]);

      const results = await vestingCronJob.processVestingSchedules();

      expect(results.updated).toBe(3);
      expect(results.errors).toBe(0);
      expect(store.map((r) => r.vestedShares)).toEqual([250, 250, 250]);
    });
  });

  describe('a fully vested schedule', () => {
    it('is marked completed and the status really lands on the row', async () => {
      mockCalculateVestedShares.mockReturnValue({
        vestedShares: 1000,
        unvestedShares: 0,
        vestingPercentage: 100
      });
      mockGetNextVestingEvent.mockReturnValue(null);

      const store = installStore([productionShapedSchedule()]);

      const results = await vestingCronJob.processVestingSchedules();

      expect(results.completed).toBe(1);
      expect(results.errors).toBe(0);
      // Asserting the STORED status, because `results.completed` is
      // incremented before the write and so is true even when the write fails
      // — which is precisely how this job reported progress it had not made.
      expect(store[0].status).toBe('completed');
      expect(store[0].vestedShares).toBe(1000);
    });
  });

  describe('a model-created row that does carry _id still works', () => {
    it('resolves by _id when row_id is absent', async () => {
      mockCalculateVestedShares.mockReturnValue({
        vestedShares: 250, unvestedShares: 750, vestingPercentage: 25
      });
      mockGetNextVestingEvent.mockReturnValue(null);

      const modelShaped = productionShapedSchedule();
      delete modelShaped.row_id;
      modelShaped._id = 'mongo-style-id';

      const store = installStore([modelShaped]);
      const results = await vestingCronJob.processVestingSchedules();

      // The fix must not trade one row shape for the other — `rowKey` tries
      // row_id, then _id, then the business id, so both keep working.
      expect(results.updated).toBe(1);
      expect(results.errors).toBe(0);
      expect(store[0].vestedShares).toBe(250);
    });

    it('resolves by scheduleId when neither row_id nor _id is present', async () => {
      mockCalculateVestedShares.mockReturnValue({
        vestedShares: 250, unvestedShares: 750, vestingPercentage: 25
      });
      mockGetNextVestingEvent.mockReturnValue(null);

      const businessOnly = productionShapedSchedule();
      delete businessOnly.row_id;

      const store = installStore([businessOnly]);
      const results = await vestingCronJob.processVestingSchedules();

      // Safe because `VestingSchedule` IS registered in
      // `databaseAdapter._businessIdField` as `scheduleId`, so `_resolveById`
      // can resolve it. Checked, not assumed — per #1666, a model absent from
      // that map would make this a silent no-op instead of a loud throw.
      expect(results.updated).toBe(1);
      expect(store[0].vestedShares).toBe(250);
    });
  });

  describe('a row with no usable key at all', () => {
    it('is reported as an error rather than updating something arbitrary', async () => {
      mockCalculateVestedShares.mockReturnValue({
        vestedShares: 250, unvestedShares: 750, vestingPercentage: 25
      });
      mockGetNextVestingEvent.mockReturnValue(null);

      const keyless = productionShapedSchedule();
      delete keyless.row_id;
      delete keyless.scheduleId;

      installStore([keyless]);
      const results = await vestingCronJob.processVestingSchedules();

      // `rowKey` returns undefined and the adapter's own guard refuses the
      // write, which is the honest outcome — a fallback invented here would
      // let a null filter match every row in the table (#818).
      expect(results.updated).toBe(0);
      expect(results.errors).toBe(1);
    });
  });

  describe('the error logs identify the schedule', () => {
    it('names the schedule rather than printing "undefined"', async () => {
      mockCalculateVestedShares.mockImplementation(() => {
        throw new Error('calculator exploded');
      });

      installStore([productionShapedSchedule()]);
      await vestingCronJob.processVestingSchedules();

      const logged = console.error.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain(ROW_ID);
      expect(logged).not.toContain('schedule undefined');
    });
  });

  /**
   * Structural ratchet. The three sites were two log reads and one write, and
   * #1661's own guard documents that it matches only the WRITE spelling
   * (`findByIdAnd*(…, x._id)`) — so the two log reads were invisible to it.
   * This is the #1706 read-side blind spot producing a real instance.
   */
  describe('ratchet', () => {
    it('vestingCronJob.js reads no ._id off a schedule', () => {
      const src = fs.readFileSync(
        path.join(__dirname, '../../../jobs/vestingCronJob.js'), 'utf8');

      const offenders = src
        .split('\n')
        .map((line, i) => ({ text: line.trim(), n: i + 1 }))
        .filter(({ text }) => !text.startsWith('*') && !text.startsWith('//'))
        .filter(({ text }) => /\bschedule\._id\b/.test(text));

      expect(offenders).toEqual([]);
    });

    it('resolves the id through the shared helper, not a local expression', () => {
      const src = fs.readFileSync(
        path.join(__dirname, '../../../jobs/vestingCronJob.js'), 'utf8');

      // A local `row_id || _id || id` chain would pass the test above while
      // reintroducing the drift the shared helper exists to prevent
      // (#984/#1148/#1629).
      expect(src).toMatch(/require\('\.\.\/utils\/rowKey'\)/);
      expect(src).toMatch(/rowKey\(schedule, \['scheduleId'\]\)/);
    });
  });
});
