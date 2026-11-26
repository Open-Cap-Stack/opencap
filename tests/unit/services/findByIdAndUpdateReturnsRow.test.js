/**
 * Issue #1452 — `databaseAdapter.findByIdAndUpdate` returned ZeroDB's
 * modified-count object, never a row, while accepting an `options` argument it
 * ignored entirely. So `{ new: true }` did nothing, and 26 controller handlers
 * sent `{"modified_count":1,"matched_count":1}` to the client as the updated
 * record.
 *
 * Two consequences, the second worse than the first:
 *
 *  1. Wrong response body — a successful update answers 200 with a count
 *     object, so any client reading a field off the response gets undefined.
 *
 *  2. A DEAD 404 — 12 of those handlers guard with `if (!x) return 404`, which
 *     can never fire because a count object is truthy even when
 *     `modified_count: 0`. An update that matched NOTHING reported 200 success.
 *     That is the #818/#913 shape: a silent no-op reported as done.
 *
 * Fixed at the adapter rather than at 26 call sites (the #984 argument): every
 * caller's existing `const row = await findByIdAndUpdate(..., { new: true })`
 * becomes correct as written, and the 12 dead 404s start working.
 *
 * Safety check done before choosing this over per-site re-reads: NO caller
 * reads a count off `findByIdAndUpdate`. Every site that inspects
 * `modified_count`/`modifiedCount` gets it from a DIFFERENT method —
 * `zerodbService.updateRows` (accessGroup, accessPolicy, securityIssuance,
 * subscriptionTier), `updateOne` (dilution, fundraiseModel, companyClaimService)
 * or `databaseAdapter.update` (Notification) — none of which this changes.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn(),
  isInitialized: jest.fn().mockReturnValue(true),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn(), get: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const zerodbService = require('../../../services/zerodbService');
const adapter = require('../../../services/databaseAdapter');

const ROW = {
  _id: 'row-1452',
  scheduleId: 'VS-1452',
  companyId: 'COMP-1452',
  totalShares: 1,
  status: 'active'
};

/**
 * Serve one row and apply updates to it, mirroring ZeroDB: the update returns a
 * count object, and a subsequent read reflects the write.
 */
function installStore(initial = ROW, { matches = true } = {}) {
  let row = { ...initial };

  zerodbService.queryTable.mockImplementation(async (_t, { filter = {} } = {}) => {
    const hit = Object.entries(filter).every(([k, v]) => row[k] === v);
    return hit
      ? { data: [{ row_id: row._id, row_data: { ...row } }], total: 1 }
      : { data: [], total: 0 };
  });

  zerodbService.updateRows.mockImplementation(async (_t, { filter = {}, update = {} } = {}) => {
    const hit = Object.entries(filter).every(([k, v]) => row[k] === v);
    if (!hit || !matches) return { modified_count: 0, matched_count: 0 };
    row = { ...row, ...(update.$set || update) };
    return { modified_count: 1, matched_count: 1 };
  });

  return { current: () => ({ ...row }) };
}

describe('Issue #1452: findByIdAndUpdate must return the row, not a count', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    // The adapter refuses to run uninitialised; mark it ready for these tests.
    adapter.initialized = true;
  });

  it('returns the updated ROW, not a modified-count object', async () => {
    installStore();

    const result = await adapter.findByIdAndUpdate(
      'VestingSchedule', 'row-1452', { totalShares: 2 }, { new: true }
    );

    // The core defect: callers assign this and json() it as the record.
    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty('modified_count');
    expect(result).not.toHaveProperty('matched_count');
    expect(result.scheduleId).toBe('VS-1452');
  });

  it('reflects the update in the returned row', async () => {
    installStore();

    const result = await adapter.findByIdAndUpdate(
      'VestingSchedule', 'row-1452', { totalShares: 2 }, { new: true }
    );

    // `{ new: true }` previously did nothing at all — the option was accepted
    // and ignored. A caller refreshing a form from the response needs the NEW
    // value, which is the whole point of the flag.
    expect(result.totalShares).toBe(2);
  });

  it('returns null when nothing matched, so the 404 guards start working', async () => {
    // The 12 dead `if (!x) return 404` sites. Previously a count object was
    // returned here and is truthy, so an update that matched nothing reported
    // 200 success.
    installStore(ROW, { matches: false });

    const result = await adapter.findByIdAndUpdate(
      'VestingSchedule', 'does-not-exist', { totalShares: 2 }, { new: true }
    );

    expect(result).toBeNull();
  });

  it('still throws on a falsy id (#818 guard must survive)', async () => {
    installStore();

    // An undefined id used to match every row in a table. That guard is the
    // reason this adapter is safe at all; it must not be lost.
    await expect(adapter.findByIdAndUpdate('VestingSchedule', '', { x: 1 }))
      .rejects.toThrow(/no id/i);
    await expect(adapter.findByIdAndUpdate('VestingSchedule', undefined, { x: 1 }))
      .rejects.toThrow(/no id/i);
  });

  it('does not write when the id is falsy', async () => {
    installStore();
    await expect(adapter.findByIdAndUpdate('VestingSchedule', null, { totalShares: 9 }))
      .rejects.toThrow();
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('still performs the write itself', async () => {
    const store = installStore();

    await adapter.findByIdAndUpdate(
      'VestingSchedule', 'row-1452', { totalShares: 7 }, { new: true }
    );

    // Returning a row must not come at the cost of the update landing.
    expect(store.current().totalShares).toBe(7);
  });

  it('returns the row even without an explicit { new: true }', async () => {
    // Most call sites pass it, some do not. Both were broken the same way, so
    // both are fixed: there is no pre-update snapshot available to return
    // instead, and returning a count object for the no-options case would keep
    // the defect alive for the callers that omit it.
    installStore();

    const result = await adapter.findByIdAndUpdate(
      'VestingSchedule', 'row-1452', { totalShares: 3 }
    );

    expect(result).not.toHaveProperty('modified_count');
    expect(result.totalShares).toBe(3);
  });

  it('resolves a business id, not just a row key (#964 behaviour preserved)', async () => {
    // findByIdAndUpdate falls back to the business-id field when the internal
    // keys miss. VestingSchedule -> scheduleId is in _businessIdField.
    installStore();

    const result = await adapter.findByIdAndUpdate(
      'VestingSchedule', 'VS-1452', { status: 'paused' }, { new: true }
    );

    expect(result).not.toBeNull();
    expect(result.status).toBe('paused');
  });
});
