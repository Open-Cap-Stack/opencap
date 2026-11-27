/**
 * Regression tests for #1746 — transferApprovalService's three decision
 * methods are check-then-act, so concurrent decisions on one request both land
 * and the audit trail records contradictory outcomes.
 *
 * WHAT IS AND IS NOT FIXED. READ THIS BEFORE CITING THESE TESTS.
 *
 * The race is NARROWED and now usually SURFACED. It is not closed, and
 * nothing here claims it is. `guardedTransition`'s own header states the limit
 * (#1659/#1687): the version check and the whole-row PUT are not atomic,
 * ZeroDB has no compare-and-swap and no conditional PUT, so a writer whose
 * complete cycle fits inside another's in-flight window is still lost with
 * both callers told they succeeded. #1687 had to go back and correct eleven
 * issues that had repeated a stronger promise than the code delivers.
 *
 * WHY IT IS STILL WORTH DOING HERE, measured rather than asserted.
 *
 * The pre-fix failure rate is not a narrow timing window. Driving the real
 * service with approve and reject concurrently, 60 trials per latency:
 *
 *     CONTROL sequential      second decision refused: true
 *     latency 0ms/hop   both-succeeded 60/60, contradictory audit pairs 60
 *     latency 3ms/hop   both-succeeded 60/60, contradictory audit pairs 60
 *     latency 8ms/hop   both-succeeded 60/60, contradictory audit pairs 60
 *
 * 100% at EVERY latency including 0ms, where #1659's analogous measurement was
 * ~10%. The difference is structural, not probabilistic: the `findOne` is
 * awaited, so in any concurrent pair BOTH reads complete before either write
 * begins. There is no window to lose — the guard simply never sees the other
 * caller. The sequential control passing is what proves the harness sound and
 * the existing precondition functional when uncontended.
 *
 * THE SECOND DEFECT, which no status guard could fix.
 *
 * The `TransferApproval` audit row was created BEFORE the status update. So
 * even a perfect compare-and-set on the status would leave the contradictory
 * audit row already written — the compliance artifact this issue is actually
 * about. Reordering so the decision is only recorded AFTER the transition is
 * won is independent of the race and is what makes the audit trail
 * trustworthy even in the residual window.
 */

process.env.SKIP_DB_SETUP = 'true';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  updateOne: jest.fn()
}));

// The model is NOT mocked wholesale. `transitionTo` delegates to the real
// shared `guardedTransition`, and stubbing it with a bare `jest.fn()` would
// make the race structurally unobservable — the exact harness failure #1650
// records for this family, and the reason the existing
// tests/unit/services/transferApprovalService.test.js could never see this
// bug. Only the model's own storage seams (findOne/updateOne) are stubbed, so
// the guard's real version comparison runs.
jest.mock('../../models/base/ZeroDBModel', () => {
  const actual = jest.requireActual('../../models/base/ZeroDBModel');
  return {
    ...actual,
    createModel: (tableName, schema) => {
      const m = actual.createModel(tableName, schema);
      if (tableName === 'transfer_requests') {
        m.findOne = (...a) => global.__tr_findOne(...a);
        m.updateOne = (...a) => global.__tr_updateOne(...a);
      }
      return m;
    }
  };
});

const databaseAdapter = require('../../services/databaseAdapter');
const TransferApprovalService = require('../../services/transferApprovalService');

const REQUEST_ID = 'TR-1';

let rows;
let approvals;

/**
 * A store that behaves like the real one: a version field, a read that returns
 * a snapshot, and an `updateOne` that honours `expectedVersion` the way
 * ZeroDBModel does. `latency` puts a real await between read and write so an
 * interleaving is possible at all — the thing the existing suite's synchronous
 * jest.fn() mocks make structurally unobservable.
 */
const wire = (latency = 0) => {
  rows = [
    {
      row_id: 'row-1',
      requestId: REQUEST_ID,
      companyId: 'c1',
      status: 'under_review',
      __v: 0
    }
  ];
  approvals = [];

  const findRow = () => rows.find((r) => r.requestId === REQUEST_ID);

  databaseAdapter.findOne.mockImplementation(async () => {
    await sleep(latency);
    const r = findRow();
    return r ? { ...r } : null;
  });
  databaseAdapter.find.mockImplementation(async () => []);
  databaseAdapter.create.mockImplementation(async (model, data) => {
    await sleep(latency);
    if (model === 'TransferApproval') approvals.push(data.decision);
    return data;
  });
  databaseAdapter.findByIdAndUpdate.mockImplementation(async (model, id, upd) => {
    await sleep(latency);
    const r = findRow();
    if (!r) return null;
    Object.assign(r, upd.$set || upd);
    return { ...r };
  });

  global.__tr_findOne = async () => {
    await sleep(latency);
    const r = findRow();
    return r ? { ...r } : null;
  };

  // The compare-and-set, as ZeroDBModel.updateOne implements it: refuse the
  // write when __v has moved since the caller's read.
  global.__tr_updateOne = async (filter, update, options = {}) => {
    await sleep(latency);
    const r = findRow();
    if (!r) return { matchedCount: 0, modifiedCount: 0 };
    if (options.expectedVersion !== undefined && r.__v !== options.expectedVersion) {
      return { matchedCount: 1, modifiedCount: 0 };
    }
    Object.assign(r, update.$set || update);
    r.__v = (r.__v || 0) + 1;
    return { matchedCount: 1, modifiedCount: 1 };
  };
};

const approve = () =>
  TransferApprovalService.approveTransfer({
    requestId: REQUEST_ID,
    approverId: 'a1',
    approverRole: 'admin',
    comments: 'looks fine'
  });

const reject = () =>
  TransferApprovalService.rejectTransfer({
    requestId: REQUEST_ID,
    approverId: 'a2',
    approverRole: 'admin',
    rejectionReason: 'ROFR exercised'
  });

const requestChanges = () =>
  TransferApprovalService.requestChanges({
    requestId: REQUEST_ID,
    approverId: 'a3',
    approverRole: 'admin',
    comments: 'need the share certificate'
  });

beforeEach(() => {
  jest.clearAllMocks();
  wire(0);
});

describe('#1746 one request cannot be both approved and rejected', () => {
  it('records only ONE decision when approve and reject run concurrently', async () => {
    // The compliance artifact. Pre-fix: ["approved","rejected"] for one
    // requestId, with nothing recording which is authoritative.
    const results = await Promise.allSettled([approve(), reject()]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    expect(approvals).toHaveLength(1);
    expect(new Set(approvals).size).toBe(1);
  });

  it('leaves the request status agreeing with the single recorded decision', async () => {
    // Pre-fix the status was whichever write landed last, independent of which
    // audit row existed — so the two could disagree outright.
    await Promise.allSettled([approve(), reject()]);

    const expected = approvals[0] === 'approved' ? 'approved' : 'rejected';
    expect(rows[0].status).toBe(expected);
  });

  it('tells the losing caller it lost, rather than reporting success', async () => {
    const results = await Promise.allSettled([approve(), reject()]);

    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(Error);
  });

  it('holds under latency between read and write', async () => {
    // The pre-fix measurement was 100% contradictory at 0ms, 3ms and 8ms.
    // Re-asserted with a real gap, since a fix that only works at 0ms would
    // be worthless against a network.
    wire(4);

    const results = await Promise.allSettled([approve(), reject()]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(approvals).toHaveLength(1);
  });

  it('survives a THREE-way interleaving', async () => {
    // The issue notes requestChanges racing either of the others compounds
    // this, so all three are raced rather than only the reported pair.
    const results = await Promise.allSettled([approve(), reject(), requestChanges()]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(approvals).toHaveLength(1);
  });

  it('does not write an audit record for a decision that did not win', async () => {
    // THE SECOND DEFECT, which no status guard alone could fix: the audit row
    // was created BEFORE the status update, so a losing caller had already
    // written its contradictory record by the time it lost.
    await Promise.allSettled([approve(), reject()]);

    expect(databaseAdapter.create).toHaveBeenCalledTimes(1);
  });
});

describe('#1746 the uncontended paths are unchanged', () => {
  // These matter more than the race fix: a transition guard that refuses a
  // legitimate lone decision would take the whole approval workflow down,
  // which is far worse than the bug.

  it('a lone approve still succeeds and records its decision', async () => {
    const out = await approve();

    expect(rows[0].status).toBe('approved');
    expect(approvals).toEqual(['approved']);
    expect(out.approval.decision).toBe('approved');
    expect(out.request).toBeTruthy();
  });

  it('a lone reject still succeeds and keeps its reason', async () => {
    const out = await reject();

    expect(rows[0].status).toBe('rejected');
    expect(approvals).toEqual(['rejected']);
    // `rejectionReason` is stored on the REQUEST, not on the approval record
    // — checked against the source rather than assumed. My first version of
    // this test asserted it on `out.approval` and failed for that reason, not
    // because of the bug.
    expect(rows[0].rejectionReason).toBe('ROFR exercised');
  });

  it('a lone requestChanges still succeeds', async () => {
    const out = await requestChanges();

    // The service's own string is `requested_changes`, and requestChanges
    // moves the request back to 'pending' rather than to a terminal state.
    expect(approvals).toEqual(['requested_changes']);
    expect(rows[0].status).toBe('pending');
    expect(out.request).toBeTruthy();
  });

  it('still refuses a SEQUENTIAL second decision with the domain message', async () => {
    // The existing precondition, which works when uncontended and must keep
    // its message so callers and existing tests matching on it still pass.
    await approve();

    await expect(reject()).rejects.toThrow(/under review/i);
    expect(approvals).toEqual(['approved']);
  });

  it('still refuses a decision on an unknown request', async () => {
    rows = [];

    await expect(approve()).rejects.toThrow(/not found/i);
    expect(approvals).toHaveLength(0);
  });

  it('still requires a rejection reason before touching anything', async () => {
    await expect(
      TransferApprovalService.rejectTransfer({
        requestId: REQUEST_ID,
        approverId: 'a2',
        approverRole: 'admin'
      })
    ).rejects.toThrow(/reason/i);

    expect(databaseAdapter.create).not.toHaveBeenCalled();
    expect(rows[0].status).toBe('under_review');
  });

  it('refuses a decision on a request that is pending, not under review', async () => {
    rows[0].status = 'pending';

    await expect(approve()).rejects.toThrow(/under review/i);
    expect(approvals).toHaveLength(0);
  });
});
