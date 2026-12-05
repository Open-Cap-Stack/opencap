'use strict';

/**
 * Issue #1659 — the pre-PUT re-read NARROWING of the TOCTOU lost update.
 *
 * ## What this proves, and the honest limit it does NOT cross
 *
 * The headline defect: `guardedMerge`/`guardedTransition` rest on
 * `ZeroDBModel.updateOne`, whose version assertion and whole-row PUT are not
 * atomic. On a store with no compare-and-swap, a writer B whose entire
 * read-merge-write cycle completes inside writer A's in-flight window is erased
 * by A's stale PUT, and BOTH are told they succeeded (#1659, three harnesses,
 * ~10% of two-way races, 0 conflicts surfaced in 360 trials).
 *
 * A true fix needs a conditional write at the transport (an If-Match / CAS on
 * `__v`) that ZeroDB does not offer — `services/zerodbService.js` says so
 * directly, and #1736 tracks that capability gap. #1687 delivered the honest
 * CONTRACT (option 4) and four separable fixes, and deliberately declined the
 * pre-PUT re-read (option 2) as a drive-by, on the exact-right grounds that
 * "shipping a partial guard believed total is how the overclaim happened".
 *
 * This change takes option 2 as the deliberate, isolated, tested work it
 * warrants — NOT as a fix. The re-read immediately before the PUT NARROWS the
 * window from a full round trip to the gap between that re-read and the PUT: a
 * concurrent writer that has ALREADY landed is now detected and surfaced as a
 * VERSION_CONFLICT instead of silently clobbered. It does not close the window
 * (a writer landing INSIDE the narrowed gap is still lost), and the contract
 * and docblocks must keep saying so.
 *
 * ## Why these tests drive the real transport, as #1659 requires
 *
 * #1659's standing requirement, repeated in guardedLockContractLimits.test.js:
 * "Any future test of the race must drive `updateOne` through a transport with
 * latency, not mirror it." A mirror where the check and the write land on the
 * same tick has no in-flight window and is structurally incapable of showing
 * this. So this harness stands up a shared in-memory ZeroDB row behind
 * `zerodbService.client`, and interleaves two real `updateOne` cycles at the
 * PUT boundary — the exact window the defect lives in — DETERMINISTICALLY, so
 * the test is a reliable assertion rather than a probabilistic one.
 */
process.env.SKIP_DB_SETUP = 'true';

// updateOne drives the real write path (useLocalFallback=false, _withRetry,
// client.put), none of which are on the global mock — reading an absent member
// would be a silent `undefined` (#1512). Unmock with the relative specifier the
// #1512 guard can see.
jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');
const { ZeroDBModel } = require('../../models/base/ZeroDBModel');
const { guardedMerge } = require('../../models/base/guardedTransition');

/**
 * A single shared row behind a stubbed transport, with a hook that lets a test
 * run arbitrary code (e.g. land the OTHER writer's PUT) at a chosen moment of
 * one writer's cycle. This is how the in-flight window is made deterministic
 * instead of relying on wall-clock latency.
 */
function sharedRowHarness(initial) {
  const store = { row: { ...initial, row_id: 'r1' } };
  // The concurrent writer B's committed row, landed once in the window. A test
  // registers it with `landInWindow`.
  let landConcurrentWriter = async () => {};
  let reads = 0;

  zerodbService.useLocalFallback = false;
  zerodbService.projectId = 'p';
  zerodbService._withRetry = async (fn) => fn();
  zerodbService.client = {
    get: async () => ({ data: { row_id: store.row.row_id, row_data: { ...store.row } } }),
    put: async (_url, body) => {
      store.row = { ...body.row_data, row_id: 'r1' };
      return { data: {} };
    },
  };

  const model = new ZeroDBModel('test_rows', {});
  model._ensureInitialized = async () => {};
  // Every read reflects the current committed row, exactly like a real store,
  // so whatever a concurrent writer committed before a read is visible to it.
  //
  // THE LANDING POINT, and why it is non-vacuous. `updateOne` reads the row it
  // is about to write (the `doc` snapshot) as its SECOND findOne here (the
  // first is guardedMerge's own `current` read). We land the concurrent writer
  // B right AFTER that snapshot is taken — i.e. in the gap between `doc` and
  // the committing PUT. In the UNFIXED code there is no read in that gap, so A
  // PUTs over B and the post-PUT `__wtok` verify sees A's OWN token and reports
  // a FALSE SUCCESS (the #1659 bug). With the pre-PUT re-read, there IS a read
  // in that gap: it observes B's committed version and raises a conflict. So
  // the same harness distinguishes the two — green only with the narrowing.
  model.findOne = async () => {
    reads += 1;
    const snapshot = { ...store.row, row_id: 'r1' };
    if (reads === 2) {
      await landConcurrentWriter();
    }
    return snapshot;
  };

  return {
    store,
    model,
    landInWindow: (fn) => { landConcurrentWriter = fn; },
  };
}

describe('#1659 — the pre-PUT re-read narrows the lost-update window', () => {
  it('detects a concurrent writer that landed before our PUT, instead of clobbering it', async () => {
    // THE CORE ASSERTION.
    //
    // Set up the exact #1659 trace deterministically:
    //   - A reads votes=[], __v=7
    //   - B's COMPLETE cycle lands (votes=[B], __v=8) inside A's window
    //   - A is about to PUT votes=[A], __v=8, which would erase B
    //
    // Before the narrowing, A's PUT lands and A's verify sees its OWN token, so
    // A reports success and B's vote is gone with both callers told success.
    // With the narrowing, A re-reads immediately before its PUT, sees __v moved
    // 7 -> 8, and raises VERSION_CONFLICT — B's write survives.
    const h = sharedRowHarness({ _id: 'res', votes: [], __v: 7 });

    // A takes its snapshot at __v=7 (read 1). Then B's whole cycle completes
    // inside A's window — modelled by landing B's committed row just before A's
    // pre-PUT re-read (read 2), which is exactly where #1659's narrowing looks.
    h.landInWindow(async () => {
      // B's winning write: a different vote, version advanced to 8.
      h.store.row = { _id: 'res', votes: [{ voterId: 'dir-b' }], __v: 8, row_id: 'r1' };
    });

    // A's guarded merge, reading at __v=7 and attempting to write dir-a.
    // guardedMerge retries on conflict; cap at 1 attempt so we observe the
    // conflict itself rather than a re-merge onto B's row.
    await expect(
      guardedMerge({
        model: h.model,
        filter: { _id: 'res' },
        merge: () => ({ votes: [{ voterId: 'dir-a' }] }),
        maxAttempts: 1,
      })
    ).rejects.toMatchObject({ code: 'TRANSITION_CONFLICT' });

    // B's vote is intact — it was NOT clobbered by A's stale PUT.
    expect(h.store.row.votes).toEqual([{ voterId: 'dir-b' }]);
  });

  it('an uncontended guarded write still succeeds (the narrowing adds no false conflict)', async () => {
    // The narrowing must not turn a lone writer into a spurious conflict: with
    // nothing landing in the window, the pre-PUT re-read sees the same version
    // it read, and the write proceeds.
    const h = sharedRowHarness({ _id: 'res', votes: [], __v: 3 });

    const result = await guardedMerge({
      model: h.model,
      filter: { _id: 'res' },
      merge: (row) => ({ votes: [...(row.votes || []), { voterId: 'dir-a' }] }),
    });

    expect(result.votes).toEqual([{ voterId: 'dir-a' }]);
    expect(h.store.row.__v).toBe(4);
  });

  it('guardedMerge RE-MERGES onto the winner when it retries after a narrowed conflict', async () => {
    // The whole point of guardedMerge (vs guardedTransition): a surfaced
    // conflict is retried, re-reading the winner's row and merging onto it so
    // BOTH contributions survive. With the narrowing turning the silent loss
    // into a conflict, the retry now actually fires and both votes end up
    // stored — which is the behaviour a merge was always supposed to deliver.
    const h = sharedRowHarness({ _id: 'res', votes: [], __v: 5 });

    // B lands in attempt 1's write window. Attempt 1 then conflicts (the
    // narrowing surfaces it); attempt 2 re-reads B's committed row
    // (votes=[dir-b], __v=6) and merges dir-a onto it. B lands only once (on
    // the second read overall), so attempt 2 is uncontended and commits both.
    h.landInWindow(async () => {
      h.store.row = { _id: 'res', votes: [{ voterId: 'dir-b' }], __v: 6, row_id: 'r1' };
    });

    const result = await guardedMerge({
      model: h.model,
      filter: { _id: 'res' },
      // Recompute from the FRESH row every attempt — the guardedMerge contract.
      merge: (row) => ({ votes: [...(row.votes || []), { voterId: 'dir-a' }] }),
      maxAttempts: 3,
    });

    // Both directors' votes survive: B's landed first, A re-merged onto it.
    const voters = result.votes.map((v) => v.voterId).sort();
    expect(voters).toEqual(['dir-a', 'dir-b']);
  });
});
