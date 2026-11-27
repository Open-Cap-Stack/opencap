/**
 * Issue #1539 — a vote cast on a board resolution is silently lost when two
 * directors vote at once.
 *
 * ## The live path
 *
 * `PUT /api/v1/board-resolutions/:id` → `makeBoardUpdateHandler` is correctly
 * SECURED (ownership resolved first, tenancy stripped). The defect is purely
 * concurrency: the client reads the current tallies, computes new ones, and
 * PUTs them as absolute whole-record fields with no version guard.
 *
 * opencap-frontend PR #421 (merged 2026-11-26T22:59Z) ships exactly that shape
 * — a "Record vote" modal PRE-FILLED with the resolution's current counts whose
 * Save calls `put('/board-resolutions/:id', { status, votesFor, votesAgainst })`.
 * So this is not a latent hazard; the read-then-write is in production now.
 *
 *     both read votesFor: 3
 *     A PUTs votesFor: 4
 *     B PUTs votesFor: 4     <- A's vote is gone
 *     result: 4, should be 5
 *
 * A vote disappears from a permanent governance record, and both callers are
 * told they succeeded.
 *
 * ## Why the fix is a per-voter record and not a guarded increment
 *
 * This is the point the sibling issues keep re-deriving. Version-guarding an
 * absolute-tally PUT only converts "silently lost" into "told you lost" — but a
 * director's vote is not a state transition where exactly one caller SHOULD
 * win. Both votes are legitimate and both must survive, so the loser has to
 * re-read and re-apply rather than be refused (`guardedMerge`, not
 * `guardedTransition` — the #1361 distinction).
 *
 * And a retry is only sound when replaying the change against newer data is
 * meaningful. `votesFor = votesFor + 1` is a blind delta, so retrying it is
 * NOT sound; `set this director's vote` is keyed and idempotent, so it is.
 * That is why `recordResolutionVote` stores a `votes[]` array keyed on voter
 * and DERIVES the three tallies from it, exactly as `BoardApproval.recordVote`
 * does. Deriving a counter from an array that itself races would be strictly
 * worse — internally consistent and externally wrong.
 *
 * ## Two traps this test pins deliberately
 *
 * 1. `BoardResolution` has NO model file, so `databaseAdapter`'s pluralisation
 *    fallback (#1023) resolves it to the SINGULAR `board_resolution`. Every
 *    existing row in production was written through that path. A new
 *    `createModel('board_resolutions', ...)` would silently point at a
 *    different, empty table and every real resolution would vanish from the new
 *    endpoint. The table name is therefore ASSERTED here rather than trusted.
 *
 * 2. The frontend reads/writes `votesAbstain`; the backend's POST handler
 *    writes `votesAbstained`. Abstentions never round-trip. The new endpoint
 *    accepts both spellings and writes both, so neither side silently drops
 *    them.
 *
 * These tests drive genuinely concurrent calls through `Promise.allSettled`
 * against a store reproducing ZeroDB's real write semantics (whole-row PUT,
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

const BoardResolution = require('../../../models/BoardResolution');
const zerodbService = require('../../../services/zerodbService');
const databaseAdapter = require('../../../services/databaseAdapter');

/**
 * Reproduces ZeroDB's real semantics: a whole-row PUT with last-write-wins and
 * no compare-and-swap. `await Promise.resolve()` inside each operation yields
 * the microtask queue so concurrent callers genuinely interleave rather than
 * running to completion one after another — without it every test here passes
 * against the broken code.
 */
function installStore() {
  const rows = [];
  let nextRowId = 0;
  const tablesWritten = new Set();

  zerodbService.insertRow.mockImplementation(async (table, doc) => {
    tablesWritten.add(table);
    const row_id = `row_${++nextRowId}`;
    rows.push({ table, row_id, row_data: { ...doc } });
    return { data: [{ row_id, row_data: { ...doc } }] };
  });

  zerodbService.queryTable.mockImplementation(async (table, { filter = {} } = {}) => {
    await Promise.resolve();
    const matched = rows.filter(
      (r) => r.table === table
        && Object.entries(filter).every(([k, v]) => r.row_data[k] === v)
    );
    return { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })) };
  });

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
      if (r.table === table
          && Object.entries(filter).every(([k, v]) => r.row_data[k] === v)) {
        r.row_data = { ...r.row_data, ...set };
        modified += 1;
      }
    }
    return { modified_count: modified, matched_count: modified };
  });

  return {
    raw: (resolutionId) => rows.find((r) => r.row_data.resolutionId === resolutionId)?.row_data,
    tablesWritten,
    rowCount: () => rows.length
  };
}

const makeResolution = (overrides = {}) => BoardResolution.create({
  companyId: 'COMP-1539',
  title: 'Approval of option pool increase',
  status: 'pending',
  ...overrides
});

const settle = (results) => ({
  ok: results.filter((r) => r.status === 'fulfilled').length,
  rejected: results.filter((r) => r.status === 'rejected')
});

const tallyOf = (row) => ({
  f: (row.votes || []).filter((v) => v.vote === 'for').length,
  a: (row.votes || []).filter((v) => v.vote === 'against').length,
  x: (row.votes || []).filter((v) => v.vote === 'abstain').length
});

describe('Issue #1539 — BoardResolution vote concurrency', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
  });

  describe('the table the model points at (#1023 trap)', () => {
    it('writes the SINGULAR board_resolution table the adapter already uses', async () => {
      // THE TRAP THIS PINS: `BoardResolution` has no model file, so
      // `databaseAdapter._modelToTableName` falls through to a pluraliser that
      // does not pluralise and yields `board_resolution`. Every existing row in
      // production was written there. A model declared as `board_resolutions`
      // would be a different, empty table — the new endpoint would appear to
      // work on fresh rows and show nothing for any real resolution.
      expect(databaseAdapter._modelToTableName('BoardResolution')).toBe('board_resolution');

      await makeResolution();
      expect([...store.tablesWritten]).toEqual(['board_resolution']);
    });
  });

  describe('concurrent votes', () => {
    it('keeps BOTH votes when two different directors vote at once', async () => {
      const res = await makeResolution();

      const results = await Promise.allSettled([
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'dir_A', vote: 'for' }),
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'dir_B', vote: 'for' })
      ]);

      const row = store.raw(res.resolutionId);
      const { ok, rejected } = settle(results);

      // Either both landed, or the loser was TOLD it lost. The one outcome
      // forbidden is two reported successes and one vote in the record — which
      // is exactly what the PUT path does today.
      if (ok === 2) {
        expect((row.votes || []).map((v) => v.voterId).sort()).toEqual(['dir_A', 'dir_B']);
        expect(row.votesFor).toBe(2);
      } else {
        expect(rejected.length).toBeGreaterThanOrEqual(1);
      }

      // The tally must always agree with the array it summarises.
      expect(row.votesFor).toBe(tallyOf(row).f);
    });

    it('keeps every vote when five directors vote at once', async () => {
      const res = await makeResolution();

      const results = await Promise.allSettled(
        ['d1', 'd2', 'd3', 'd4', 'd5'].map((voterId) =>
          BoardResolution.recordResolutionVote(res.resolutionId, { voterId, vote: 'for' })
        )
      );

      const row = store.raw(res.resolutionId);
      const { ok } = settle(results);

      // Every call reported as succeeding must be present in the record.
      expect(row.votes).toHaveLength(ok);
      expect(row.votesFor).toBe(ok);
      expect(ok).toBe(5);
    });

    it('never loses a dissent to a concurrent approval', async () => {
      // The governance-grade failure: a resolution recorded as carrying only
      // approvals when a director voted against it. Unlike #1361's
      // `unanimousApproval` there is no derived boolean here, but the tallies
      // ARE the record of the decision.
      const res = await makeResolution();

      await Promise.allSettled([
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'dir_yes', vote: 'for' }),
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'dir_no', vote: 'against' })
      ]);

      const row = store.raw(res.resolutionId);
      const t = tallyOf(row);

      expect(row.votes).toHaveLength(2);
      expect(t.a).toBe(1);
      expect(row.votesAgainst).toBe(1);
      expect(row.votesFor).toBe(1);
    });

    it('is idempotent on the voter when one director votes twice at once', async () => {
      // A double-submitted vote must overwrite that director's entry, not
      // append a second one — which is what makes the retry sound.
      const res = await makeResolution();

      await Promise.allSettled([
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'dir_X', vote: 'for' }),
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'dir_X', vote: 'against' })
      ]);

      const row = store.raw(res.resolutionId);
      const xs = (row.votes || []).filter((v) => v.voterId === 'dir_X');

      expect(xs).toHaveLength(1);
      expect(['for', 'against']).toContain(xs[0].vote);
      expect(row.votesFor + row.votesAgainst).toBe(1);
    });

    it('keeps the three tallies consistent with the votes array under mixed concurrency', async () => {
      const res = await makeResolution();

      await Promise.allSettled([
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'a', vote: 'for' }),
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'b', vote: 'against' }),
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'c', vote: 'abstain' }),
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'd', vote: 'for' })
      ]);

      const row = store.raw(res.resolutionId);
      const t = tallyOf(row);

      expect(row.votes).toHaveLength(4);
      expect(row.votesFor).toBe(t.f);
      expect(row.votesAgainst).toBe(t.a);
      expect(row.votesAbstained).toBe(t.x);
      expect(t.f + t.a + t.x).toBe(4);
    });
  });

  describe('the votesAbstain / votesAbstained spelling split', () => {
    it('writes BOTH spellings so neither frontend nor backend silently drops abstentions', async () => {
      // opencap-frontend reads `votesAbstain`; the backend POST handler writes
      // `votesAbstained`. Today an abstention never round-trips. The new
      // endpoint writes both so the existing UI sees the count without
      // requiring a coordinated frontend release.
      const res = await makeResolution();

      await BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'd1', vote: 'abstain' });

      const row = store.raw(res.resolutionId);
      expect(row.votesAbstained).toBe(1);
      expect(row.votesAbstain).toBe(1);
    });
  });

  describe('validation', () => {
    it('rejects a vote value outside for/against/abstain', async () => {
      const res = await makeResolution();
      await expect(
        BoardResolution.recordResolutionVote(res.resolutionId, { voterId: 'd1', vote: 'maybe' })
      ).rejects.toThrow(/vote/i);
    });

    it('rejects a vote with no voter identity', async () => {
      // Without a voter key the merge is not idempotent and the retry is not
      // sound, so this has to be refused rather than defaulted.
      const res = await makeResolution();
      await expect(
        BoardResolution.recordResolutionVote(res.resolutionId, { vote: 'for' })
      ).rejects.toThrow(/voter/i);
    });

    it('refuses to record a vote on a resolution that does not exist', async () => {
      await expect(
        BoardResolution.recordResolutionVote('RES-nope', { voterId: 'd1', vote: 'for' })
      ).rejects.toThrow(/not found/i);
    });
  });
});
