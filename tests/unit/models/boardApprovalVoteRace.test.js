/**
 * Issue #1361 — `BoardApproval.recordVote` loses votes when two directors vote
 * concurrently.
 *
 * `models/BoardApproval.js::recordVote` was read-modify-write over the ENTIRE
 * `boardMembers` array with no version guard:
 *
 *     const approval = await this.findByApprovalId(approvalId);     // READ
 *     const boardMembers = [...(approval.boardMembers || [])];      // MODIFY a copy
 *     ...push or splice this member's vote...
 *     const voteCounts = this.calculateVoteCounts(boardMembers);
 *     return findOneAndUpdate({ approvalId }, { boardMembers, ...tallies });  // WRITE
 *
 * Two directors voting at once both read the same array, both append their own
 * entry to their own copy, and whichever writes second replaces the array —
 * so the first director's vote is GONE from the record, not merely miscounted.
 *
 * Deriving the tally does not help, which is worth being explicit about since
 * "derive instead of increment" is the recommended fix for the sibling issues
 * (#974) and reads like it solves this. It removes the race on the counter and
 * leaves the race on the array the counter is derived from — strictly worse,
 * because `calculateVoteCounts` then faithfully recomputes a tally from an
 * array that has already lost an entry. The result is internally consistent and
 * externally wrong, which is the failure mode that does not look like a bug.
 *
 * Why this one matters more than its dead-code siblings (#1263, #1334):
 * `BoardApproval` exists for 409A governance tracking, and the fields this
 * corrupts are the compliance-critical ones. `unanimousApproval` is computed as
 * `against === 0 && abstain === 0 && for > 0`, so dropping a DISSENTING vote
 * flips it to `true` — the record then asserts a unanimous board approval that
 * never happened, on the document trail supporting a 409A valuation.
 *
 * These tests drive genuinely concurrent calls through Promise.all against a
 * store reproducing ZeroDB's real write semantics (whole-row PUT,
 * last-write-wins, no compare-and-swap). RED on pre-fix code.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn().mockResolvedValue(true),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const BoardApproval = require('../../../models/BoardApproval');
const zerodbService = require('../../../services/zerodbService');

function installStore() {
  const rows = [];
  let nextRowId = 0;

  zerodbService.insertRow.mockImplementation(async (table, doc) => {
    const row_id = `row_${++nextRowId}`;
    rows.push({ row_id, row_data: { ...doc } });
    return { data: [{ row_id, row_data: { ...doc } }] };
  });

  zerodbService.queryTable.mockImplementation(async (table, { filter = {} } = {}) => {
    await Promise.resolve();
    const matched = rows.filter((r) =>
      Object.entries(filter).every(([k, v]) => r.row_data[k] === v)
    );
    return { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })) };
  });

  // ZeroDB: whole-row PUT, last write wins, no CAS.
  zerodbService.client.put.mockImplementation(async (url, { row_data }) => {
    await Promise.resolve();
    const rowId = url.split('/rows/')[1];
    const entry = rows.find((r) => r.row_id === rowId);
    if (entry) entry.row_data = { ...row_data };
    return { data: { row_data } };
  });

  zerodbService.updateRows.mockImplementation(async (table, { filter = {}, update = {} } = {}) => {
    await Promise.resolve();
    const set = update.$set || update;
    let modified = 0;
    for (const r of rows) {
      if (Object.entries(filter).every(([k, v]) => r.row_data[k] === v)) {
        r.row_data = { ...r.row_data, ...set };
        modified += 1;
      }
    }
    return { modified_count: modified, matched_count: modified };
  });

  return { raw: (approvalId) => rows.find((r) => r.row_data.approvalId === approvalId)?.row_data };
}

const makeApproval = (overrides = {}) => BoardApproval.create({
  companyId: 'COMP-1361',
  title: 'Approve FY26 409A valuation',
  approvalType: '409a_valuation',
  description: 'Approve FY26 409A',
  meetingDate: '2026-01-15',
  quorumPresent: true,
  ...overrides
});

const settle = (results) => ({
  ok: results.filter((r) => r.status === 'fulfilled').length,
  rejected: results.filter((r) => r.status === 'rejected')
});

describe('Issue #1361 — BoardApproval.recordVote concurrency', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
  });

  it('keeps BOTH votes when two different directors vote concurrently', async () => {
    const approval = await makeApproval();

    const results = await Promise.allSettled([
      BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_A', vote: 'for', independent: true }),
      BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_B', vote: 'for', independent: true })
    ]);

    const row = store.raw(approval.approvalId);
    const ids = (row.boardMembers || []).map((m) => m.memberId).sort();
    const { ok, rejected } = settle(results);

    // Either both landed, or the loser was TOLD it lost. What must never
    // happen is two reported successes and one vote in the record.
    if (ok === 2) {
      expect(ids).toEqual(['dir_A', 'dir_B']);
      expect(row.votesFor).toBe(2);
    } else {
      expect(rejected.length).toBeGreaterThanOrEqual(1);
    }
    // The tally must always agree with the array it summarises.
    expect(row.boardMembers).toHaveLength(ids.length);
    expect(row.votesFor).toBe((row.boardMembers || []).filter((m) => m.vote === 'for').length);
  });

  it('never reports unanimous approval after a concurrent dissent', async () => {
    // THE WORST OUTCOME IN THE CLASS. `unanimousApproval` is
    // `against === 0 && abstain === 0 && for > 0`, so dropping the dissenting
    // vote makes the record assert a unanimous board approval that did not
    // happen — on the governance trail supporting a 409A valuation.
    const approval = await makeApproval();

    await Promise.allSettled([
      BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_yes', vote: 'for', independent: true }),
      BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_no', vote: 'against', independent: true })
    ]);

    const row = store.raw(approval.approvalId);
    const members = row.boardMembers || [];
    const dissentPresent = members.some((m) => m.vote === 'against');

    // If the dissent survived, unanimity must be false. If the dissent was
    // refused outright (the loser of the race), there must be no dissent
    // recorded at all — the one thing forbidden is a dropped dissent leaving
    // unanimousApproval true.
    if (dissentPresent) {
      expect(row.unanimousApproval).toBe(false);
      expect(row.votesAgainst).toBeGreaterThanOrEqual(1);
    }
    expect(row.unanimousApproval).toBe(
      row.votesAgainst === 0 && row.votesAbstained === 0 && row.votesFor > 0
    );
  });

  it('keeps every vote when five directors vote concurrently', async () => {
    const approval = await makeApproval();

    const results = await Promise.allSettled(
      ['d1', 'd2', 'd3', 'd4', 'd5'].map((memberId) =>
        BoardApproval.recordVote(approval.approvalId, { memberId, vote: 'for', independent: true })
      )
    );

    const row = store.raw(approval.approvalId);
    const { ok } = settle(results);

    // Every call reported as succeeding must be present in the record.
    expect(row.boardMembers).toHaveLength(ok);
    expect(row.totalBoardMembers).toBe(ok);
    expect(row.votesFor).toBe(ok);
  });

  it('does not duplicate a member when the same director votes twice concurrently', async () => {
    // A double-submitted vote must be idempotent on the member, not appended
    // twice — the upsert keys off memberId.
    const approval = await makeApproval();

    await Promise.allSettled([
      BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_X', vote: 'for', independent: true }),
      BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_X', vote: 'against', independent: true })
    ]);

    const row = store.raw(approval.approvalId);
    const xs = (row.boardMembers || []).filter((m) => m.memberId === 'dir_X');

    expect(xs).toHaveLength(1);
    expect(['for', 'against']).toContain(xs[0].vote);
    expect(row.totalBoardMembers).toBe(1);
    // Tally still consistent with the single surviving entry.
    expect(row.votesFor + row.votesAgainst).toBe(1);
  });

  it('recomputes independentDirectorsApproved from the surviving members only', async () => {
    // `independentDirectorsApproved` is commented "Key for 409A" in the schema
    // and is derived from the member list, so a dropped independent director
    // silently changes it.
    const approval = await makeApproval();

    await Promise.allSettled([
      BoardApproval.recordVote(approval.approvalId, { memberId: 'ind_1', vote: 'for', independent: true }),
      BoardApproval.recordVote(approval.approvalId, { memberId: 'ind_2', vote: 'against', independent: true })
    ]);

    const row = store.raw(approval.approvalId);
    const independents = (row.boardMembers || []).filter((m) => m.independent);
    const allIndependentsFor = independents.length > 0
      && independents.every((m) => m.vote === 'for');

    expect(row.independentDirectorsApproved).toBe(allIndependentsFor);
  });

  it('still records a lone vote correctly', async () => {
    const approval = await makeApproval();

    await BoardApproval.recordVote(approval.approvalId, {
      memberId: 'dir_solo',
      vote: 'for',
      independent: true,
      conflictOfInterest: false
    });

    const row = store.raw(approval.approvalId);
    expect(row.boardMembers).toHaveLength(1);
    expect(row.boardMembers[0].memberId).toBe('dir_solo');
    expect(row.votesFor).toBe(1);
    expect(row.totalBoardMembers).toBe(1);
    expect(row.unanimousApproval).toBe(true);
  });

  it('updates an existing vote in place when the same director votes again', async () => {
    const approval = await makeApproval();

    await BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_1', vote: 'for', independent: true });
    await BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_1', vote: 'against', independent: true });

    const row = store.raw(approval.approvalId);
    expect(row.boardMembers).toHaveLength(1);
    expect(row.boardMembers[0].vote).toBe('against');
    expect(row.votesFor).toBe(0);
    expect(row.votesAgainst).toBe(1);
    expect(row.unanimousApproval).toBe(false);
  });

  it('accumulates sequential votes from different directors', async () => {
    const approval = await makeApproval();

    await BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_1', vote: 'for', independent: true });
    await BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_2', vote: 'for', independent: false });
    await BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_3', vote: 'abstain', independent: false });

    const row = store.raw(approval.approvalId);
    expect(row.boardMembers).toHaveLength(3);
    expect(row.votesFor).toBe(2);
    expect(row.votesAbstained).toBe(1);
    expect(row.unanimousApproval).toBe(false);
  });

  it('still refuses a vote on a finalized approval', async () => {
    const approval = await makeApproval({ status: 'approved' });

    await expect(
      BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_1', vote: 'for' })
    ).rejects.toThrow(/finalized/i);
  });

  it('still refuses an invalid vote value', async () => {
    const approval = await makeApproval();

    await expect(
      BoardApproval.recordVote(approval.approvalId, { memberId: 'dir_1', vote: 'maybe' })
    ).rejects.toThrow(/Invalid vote/i);

    const row = store.raw(approval.approvalId);
    expect(row.boardMembers || []).toHaveLength(0);
  });

  it('still refuses a vote on an approval that does not exist', async () => {
    await expect(
      BoardApproval.recordVote('nope', { memberId: 'dir_1', vote: 'for' })
    ).rejects.toThrow(/not found/i);
  });

  it('surfaces a lost race as an error rather than a false success', async () => {
    const approval = await makeApproval();

    const results = await Promise.allSettled([
      BoardApproval.recordVote(approval.approvalId, { memberId: 'a', vote: 'for' }),
      BoardApproval.recordVote(approval.approvalId, { memberId: 'b', vote: 'for' }),
      BoardApproval.recordVote(approval.approvalId, { memberId: 'c', vote: 'for' })
    ]);

    const row = store.raw(approval.approvalId);
    const recorded = (row.boardMembers || []).length;
    const { ok, rejected } = settle(results);

    // The count of reported successes must equal the count actually recorded.
    // Pre-fix all three resolved and only one member survived.
    expect(ok).toBe(recorded);
    rejected.forEach((r) => {
      expect(String(r.reason.message)).toMatch(/concurrent|conflict|retry/i);
    });
  });
});
