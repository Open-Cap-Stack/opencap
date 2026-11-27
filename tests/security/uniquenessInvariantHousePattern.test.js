/**
 * Issue #1736: ZeroDB has NO unique constraint and NO conditional insert, so
 * every "at most one row matching these fields" invariant in this codebase is
 * check-then-act. This file is the house pattern, written down.
 *
 * WHY A TEST FILE AND NOT A DOC
 *
 * Three independent discoveries of one missing primitive (#1705, #1648, #1717)
 * is the cost of this being undocumented. Prose cannot fail, so prose drifts
 * and gets re-derived. The precedent is `guardedLockContractLimits.test.js`
 * (#1687), which records what the transport cannot do and ratchets the
 * admission so it cannot later be quietly restated as a guarantee.
 *
 * WHAT THIS FILE IS NOT
 *
 * It is NOT a fix for #1736. The capability gap is real and stays open: a
 * unique index, a conditional insert, or an idempotency-key contract all
 * require a change to ZeroDB, not to this repo. Nothing here closes that, and
 * the ratchets below exist specifically so a future reader cannot mistake the
 * workaround for the capability.
 *
 * ---------------------------------------------------------------------------
 * THE HOUSE PATTERN: WRITE, VERIFY, BOTH SIDES WITHDRAW
 * ---------------------------------------------------------------------------
 *
 * You cannot ask the store "write only if X". You CAN write, read back the
 * truth, and act on it — the same read-after-write shape `ZeroDBModel.updateOne`
 * already uses for its `__wtok` write-identity check (#1264).
 *
 *   1. Write your row.
 *   2. Read back ALL rows that the invariant spans.
 *   3. Compute the winner DETERMINISTICALLY and TOTALLY, from data every
 *      participant can see, so no coordination is needed.
 *   4. The winner withdraws the losers — AND a losing caller withdraws itself.
 *      Safe, because delete-by-business-id is idempotent.
 *
 * STEP 4 NEEDS BOTH HALVES. This corrects #1717's stated reasoning, which
 * holds that the winner's withdraw carries convergence and loser
 * self-withdrawal only "shortens the window". Measured under VARIABLE per-hop
 * latency, each half alone leaves survivors (winner-only 4-19 per 200,
 * loser-only 6-33 per 200); both together gave 0 across 2, 3 and 5 racers.
 * The shipped #1717 code does both and is correct — but anyone implementing a
 * new site from that commit message alone would drop the half it calls
 * optional. The numbers and the failing trace are in the test below.
 *
 * This does not make the operation atomic. It makes it SELF-CORRECTING: the
 * stored data converges on the invariant even though two callers both passed
 * the check.
 *
 * THE RESIDUAL, WHICH MUST NOT BE HIDDEN. A losing caller can return success
 * before the winner's verify withdraws its row (~3% in #1717's measurements).
 * That is strictly better than both rows surviving, and it is the best
 * available without a server-side constraint. Say so at each site; #1659 is
 * the issue about what happens when a primitive promises more than the
 * transport supports, and it was cited by eleven closed issues before anyone
 * noticed.
 *
 * ---------------------------------------------------------------------------
 * TWO DEAD ENDS — MEASURED, NOT THEORISED
 * ---------------------------------------------------------------------------
 *
 * Both look obviously correct. Both are what the next author will try first,
 * which is exactly why they are recorded here rather than left to be
 * rediscovered.
 *
 * DEAD END 1 — a pre-write re-check. INERT.
 *
 *     #1717 implemented the suggestion exactly and measured it:
 *         38/40 violations  ->  39/40 violations
 *
 *   Structural, not a tuning problem: both callers' reads still complete
 *   before either write lands, because nothing separates the final read from
 *   the create for the other write to land during. Moving a check closer to a
 *   write cannot help when nothing is between them. Shipping it alone is a
 *   guard that reads as protective and measures as inert — the #1550 failure
 *   mode.
 *
 * DEAD END 2 — only ONE side withdraws. SURVIVORS either way.
 *
 *   #1717 recorded this for the loser-only variant (7-in-200). Measured here,
 *   the WINNER-only variant fails the same way and at a similar rate, because
 *   the trace below is symmetric — it is about whoever verifies early, not
 *   about who wins:
 *
 *     A  create  RIGHT-966F61FF
 *     A  verify  -> [RIGHT-966F61FF]                     <- B has not landed
 *     B  create  RIGHT-1FAEF3B3
 *     B  verify  -> [RIGHT-966F61FF, RIGHT-1FAEF3B3]
 *
 *   A's verify ran before B's row existed, so A saw no conflict and withdrew
 *   nothing. B saw the conflict. Whether B acts depends on which half you
 *   implemented — and if you implemented only the other half, nobody acts.
 *
 *   NEITHER side can be relied on alone, because either may be the caller that
 *   verifies before its rival's write lands. That is why step 4 above needs
 *   both.
 *
 * ---------------------------------------------------------------------------
 * THREE PRIMITIVES THAT DO NOT SOLVE THIS, AND WHY
 * ---------------------------------------------------------------------------
 *
 * `createWithUniquenessCheck` (ZeroDBModel) IS the bug, not the fix. Its body
 *   is findOne-then-create; using it relocates the race one layer down. Its
 *   docstring is honest ("application-level uniqueness check") but its NAME
 *   and its `DUPLICATE_ENTRY` error read as a real constraint. Pinned below.
 *
 * `guardedMerge` / `guardedTransition` protect ONE row against its own
 *   concurrent update. This is create-vs-create: there is no row yet to hold a
 *   version. Worse, several of these invariants are AGGREGATES over N rows
 *   ("the sum must be <= 100"), which per-row optimistic locking does not
 *   address at all. Reaching for it is #1568's mistake: right-looking
 *   primitive, inert plumbing.
 *
 * An IN-PROCESS LOCK (a promise chain keyed on the unique fields, as
 *   `AccountingTransaction.createIfNew` uses for #1304) closes the race WITHIN
 *   one Node process. It is a real improvement and the right call where the
 *   reported race is a double-click or an overlapping manual run. It is NOT a
 *   boundary: this runs on multiple Railway instances. Never describe one as
 *   if it were.
 *
 * ---------------------------------------------------------------------------
 * CHOOSING, AT A NEW SITE
 * ---------------------------------------------------------------------------
 *
 *   Is a duplicate HARMLESS (cosmetic, or the reader de-dupes anyway)?
 *       -> do nothing beyond a comment saying why. Do not add machinery.
 *   Can the row carry a DETERMINISTIC id derived from the unique fields?
 *       -> use it. Two concurrent writes then collide on one id and the
 *          second is an overwrite, not a duplicate. Cheapest real fix.
 *   Is the invariant enforced by a RESOLUTION path that can converge?
 *       -> make the readers and the resolver converge, so a duplicate is
 *          self-healing rather than a stuck state. This is what #1705 did.
 *   Otherwise
 *       -> write / verify / BOTH sides withdraw, and state the residual.
 */

process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

// ---------------------------------------------------------------------------
// 1. The pattern actually works — demonstrated, not asserted in prose
// ---------------------------------------------------------------------------

/**
 * A store with ZeroDB's relevant semantics: no unique constraint, no
 * conditional insert, and a real await between every read and write so two
 * callers genuinely interleave.
 *
 * The yield is the whole point. A mirror where check and write happen on the
 * same tick has no in-flight window, so it is structurally incapable of
 * exposing this class of bug — and it will sit green alongside it. That is
 * #1659's recorded lesson about `zerodbOptimisticLockFailOpen.test.js`, and
 * the reason this harness is not a hand-written mirror.
 */
function makeRacyStore() {
  const rows = new Map();
  const yieldHop = () => new Promise((r) => setTimeout(r, 1));

  return {
    rows,
    async find(predicate) {
      await yieldHop();
      return [...rows.values()].filter(predicate);
    },
    async insert(row) {
      await yieldHop();
      // No uniqueness enforcement of any kind. This is the capability gap.
      rows.set(row.id, row);
      return row;
    },
    async remove(id) {
      await yieldHop();
      rows.delete(id);   // idempotent, like delete-by-business-id
    },
  };
}

/** The naive implementation every one of these sites started as. */
const checkThenAct = (store) => async (companyId, id) => {
  const existing = await store.find((r) => r.companyId === companyId);
  if (existing.length > 0) return { created: false };
  await store.insert({ id, companyId });
  return { created: true };
};

/** DEAD END 1: the same thing with the check moved next to the write. */
const checkThenActWithRecheck = (store) => async (companyId, id) => {
  const existing = await store.find((r) => r.companyId === companyId);
  if (existing.length > 0) return { created: false };
  // "Re-check immediately before writing." Nothing is between the two, so
  // there is nothing for the other write to land during.
  const again = await store.find((r) => r.companyId === companyId);
  if (again.length > 0) return { created: false };
  await store.insert({ id, companyId });
  return { created: true };
};

/** THE HOUSE PATTERN: write, verify, winner withdraws the losers. */
const writeVerifyWithdraw = (store) => async (companyId, id) => {
  await store.insert({ id, companyId });

  // Read back everything the invariant spans — the truth, after our write.
  const all = await store.find((r) => r.companyId === companyId);
  if (all.length <= 1) return { created: true };

  // Deterministic AND total, from data every participant can see, so no
  // coordination is needed. Lowest id wins. Deliberately not a timestamp: two
  // rows created in the same millisecond compare equal, which re-opens the
  // tie.
  const winner = all.map((r) => r.id).sort()[0];

  if (winner === id) {
    // We won: withdraw the losers.
    for (const row of all) {
      // eslint-disable-next-line no-await-in-loop
      if (row.id !== winner) await store.remove(row.id);
    }
    return { created: true };
  }

  // A self-aware loser also withdraws itself. Safe because remove is
  // idempotent, and it shortens the window in which both rows exist.
  await store.remove(id);
  return { created: false };
};

const TRIALS = 40;

/**
 * Aggregate over trials rather than asserting on one interleaving.
 *
 * A single-trial assertion on a timing-dependent property makes the TEST
 * flaky rather than the code — and a green run then means nothing. #1717 hit
 * exactly this: its BOARD_SEAT case passed once under full-suite load and
 * failed 3 of 3 in isolation against identical code.
 */
async function violationRate(impl) {
  let violations = 0;
  for (let i = 0; i < TRIALS; i += 1) {
    const store = makeRacyStore();
    const run = impl(store);
    // eslint-disable-next-line no-await-in-loop
    await Promise.all([run('co_1', `id_a_${i}`), run('co_1', `id_b_${i}`)]);
    // eslint-disable-next-line no-await-in-loop
    const stored = await store.find((r) => r.companyId === 'co_1');
    if (stored.length > 1) violations += 1;
  }
  return violations;
}

describe('#1736 the pattern, demonstrated against a store with ZeroDB semantics', () => {
  jest.setTimeout(60000);

  test('CONTROL: an uncontended create still works under the house pattern', async () => {
    // Asserted first-class and deliberately. #1659's agent A lost a cycle to a
    // harness whose row shape sent every write down an unimplemented branch —
    // so the happy path is pinned before any race claim is believed.
    const store = makeRacyStore();
    const res = await writeVerifyWithdraw(store)('co_solo', 'id_solo');

    expect(res.created).toBe(true);
    expect(await store.find((r) => r.companyId === 'co_solo')).toHaveLength(1);
  });

  test('CONTROL: sequential conflicting creates are still refused', async () => {
    // The fix must not become "duplicates are fine now".
    const store = makeRacyStore();
    const run = writeVerifyWithdraw(store);

    await run('co_seq', 'id_1');
    const second = await run('co_seq', 'id_2');

    expect(second.created).toBe(false);
    expect(await store.find((r) => r.companyId === 'co_seq')).toHaveLength(1);
  });

  test('check-then-act really does violate the invariant under real latency', async () => {
    // The premise. If this were rare, none of the rest would be worth doing —
    // and #1717 found that the cautious "requires a narrow window" assumption
    // was wrong: under real latency it is the common case once two requests
    // overlap at all.
    const rate = await violationRate(checkThenAct);
    expect(rate).toBeGreaterThan(TRIALS * 0.5);
  });

  test('DEAD END 1: a pre-write re-check is inert, not a fix', async () => {
    // #1717 measured 38/40 -> 39/40. The point is that it does NOT help, so a
    // future author does not ship it believing it does.
    const rate = await violationRate(checkThenActWithRecheck);
    expect(rate).toBeGreaterThan(TRIALS * 0.5);
  });

  test('the house pattern converges: zero stored violations', async () => {
    const rate = await violationRate(writeVerifyWithdraw);
    expect(rate).toBe(0);
  });

  test('BOTH halves are required — neither withdraw alone converges', async () => {
    /**
     * This case corrects something I had wrong, and it is the most useful
     * thing in this file.
     *
     * #1717's commit message reasons that the WINNER's withdraw is what
     * carries convergence and that loser self-withdrawal merely "shortens the
     * window". Measured under VARIABLE per-hop latency, that is false — each
     * half alone leaves survivors:
     *
     *     jitter  racers   loserOnly   winnerOnly   bothHalves
     *       4       2       6/200       4/200        0/300
     *       4       3       6/200      11/200        0/300
     *       8       2      21/200      19/200        0/300
     *       8       3      33/200      19/200        0/300
     *      16     2,3,5        -           -         0/300
     *
     * The winner fails by exactly Dead End 2's trace, just hitting the other
     * caller — captured from a failing run:
     *
     *     insert a
     *     find -> [a]            <- the WINNER verifies before b lands
     *     insert b
     *     find -> [a,b]          <- b sees it, but b is the loser
     *     find -> [a,b]
     *
     * `a` won and withdrew nothing because it saw no conflict; `b` saw the
     * conflict but under winner-only does nothing. Symmetrically, loser-only
     * fails when the loser is the one who verifies early.
     *
     * The shipped #1717 code does BOTH, so it is correct — but the stated
     * reasoning would mislead anyone implementing a new site from the commit
     * message alone. Hence this test.
     *
     * WHY MY FIRST HARNESS MISSED IT: a uniform 1ms hop makes every verify
     * land after every insert, so every loser always sees the conflict and
     * loser-only looks sufficient (0/200 at 2, 3 and 5 racers). Constant
     * latency is the wrong model for this bug class — the window only exists
     * when hops vary.
     */
    const jitteryStore = () => {
      const rows = new Map();
      // Variable, as a real network is. This is the whole point.
      const hop = () => new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * 8)));
      return {
        async find(p) { await hop(); return [...rows.values()].filter(p); },
        async insert(row) { await hop(); rows.set(row.id, row); return row; },
        async remove(id) { await hop(); rows.delete(id); },
      };
    };

    const impl = ({ winnerWithdraws, loserWithdraws }) => (store) => async (companyId, id) => {
      await store.insert({ id, companyId });
      const all = await store.find((r) => r.companyId === companyId);
      if (all.length <= 1) return;
      const winner = all.map((r) => r.id).sort()[0];
      if (winner === id) {
        if (winnerWithdraws) {
          for (const row of all) {
            // eslint-disable-next-line no-await-in-loop
            if (row.id !== winner) await store.remove(row.id);
          }
        }
        return;
      }
      if (loserWithdraws) await store.remove(id);
    };

    const measure = async (opts, racers, trials) => {
      let violations = 0;
      for (let i = 0; i < trials; i += 1) {
        const store = jitteryStore();
        const run = impl(opts)(store);
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(
          Array.from({ length: racers }, (_, k) => run('co_1', `${k}_${i}`))
        );
        // eslint-disable-next-line no-await-in-loop
        const stored = await store.find((r) => r.companyId === 'co_1');
        if (stored.length > 1) violations += 1;
      }
      return violations;
    };

    // Each half alone leaves survivors. Asserted as "> 0" rather than a tight
    // rate: the rate is timing-dependent, and a precise bound would make the
    // TEST flaky rather than the code — #1717's own recorded lesson.
    // 60 trials at 3 racers: calibrated over 6 independent samples per
    // variant, the LOWEST violation count observed was 5 (range 5-12 for
    // each). A "> 0" assertion therefore has real margin, which is what keeps
    // this from becoming a flaky test of a timing-dependent property.
    const loserOnly = await measure({ winnerWithdraws: false, loserWithdraws: true }, 3, 60);
    const winnerOnly = await measure({ winnerWithdraws: true, loserWithdraws: false }, 3, 60);
    expect([`loserOnly=${loserOnly}`, loserOnly > 0]).toEqual([`loserOnly=${loserOnly}`, true]);
    expect([`winnerOnly=${winnerOnly}`, winnerOnly > 0]).toEqual([`winnerOnly=${winnerOnly}`, true]);

    // Both together converge, across racer counts.
    for (const racers of [2, 3, 5]) {
      // eslint-disable-next-line no-await-in-loop
      const both = await measure({ winnerWithdraws: true, loserWithdraws: true }, racers, 60);
      expect([`racers=${racers}`, both]).toEqual([`racers=${racers}`, 0]);
    }
  });

  test('the tie-break is total, so two losers cannot both withdraw everything', async () => {
    // The failure mode of a non-total tie-break: nobody is the winner, both
    // withdraw, and the invariant is satisfied by having NO row — which is
    // data loss dressed up as correctness.
    const store = makeRacyStore();
    const run = writeVerifyWithdraw(store);

    await Promise.all([run('co_tie', 'id_x'), run('co_tie', 'id_y')]);

    const stored = await store.find((r) => r.companyId === 'co_tie');
    expect(stored).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2. Ratchets — the admissions must not become guarantees
// ---------------------------------------------------------------------------

describe('#1736 the capability gap stays stated, not quietly upgraded', () => {
  test('createWithUniquenessCheck still admits it is application-level only', () => {
    /**
     * This helper's NAME and its `DUPLICATE_ENTRY` error read as a real
     * constraint; its body is findOne-then-create. The docstring is the only
     * thing disarming the trap, so deleting it is a regression even though no
     * behaviour changes. #1736 calls the name "a trap in itself".
     */
    const src = read('models/base/ZeroDBModel.js');
    const idx = src.indexOf('createWithUniquenessCheck');
    expect(idx).toBeGreaterThan(-1);

    // The admission lives in the docstring directly above the method.
    const preamble = src.slice(Math.max(0, idx - 700), idx);
    expect(preamble).toMatch(/application-level/i);
  });

  test('createWithUniquenessCheck is still check-then-act, so the warning is still warranted', () => {
    /**
     * The inverse ratchet. If ZeroDB ever gains a real constraint and this
     * method is reimplemented on top of it, the docstring warning becomes
     * WRONG and this test should fail so someone updates the guidance — and
     * #1736 — rather than leaving a stale caution that teaches the wrong
     * thing. A guard that only fires in one direction rots.
     */
    const src = read('models/base/ZeroDBModel.js');
    const body = src.slice(src.indexOf('async createWithUniquenessCheck'));
    const method = body.slice(0, body.indexOf('\n    /**'));

    expect(method).toMatch(/findOne\(/);
    expect(method).toMatch(/DUPLICATE_ENTRY/);
  });

  test('the transport still documents having no compare-and-swap', () => {
    // The root fact everything above rests on. If this line goes away because
    // ZeroDB gained the capability, every workaround in this file is
    // obsolete and #1736 can be closed — so losing it silently is the bad case.
    const svc = read('services/zerodbService.js');
    expect(svc).toMatch(/no compare-and-swap/i);
  });

  test('the known affected sites still name the limitation', () => {
    /**
     * #1736 exists because the gap kept being closed-by-association whenever
     * someone fixed a symptom. These three sites each carry an explicit
     * admission; if one is rewritten into a claim of atomicity, that is the
     * regression this issue is about.
     */
    const sites = [
      'services/riskAssessmentService.js',
      'models/InvestorRights.js',
      'models/AccountingTransaction.js',
    ];

    for (const rel of sites) {
      const src = read(rel);
      // Each one says, in its own words, that it is not atomic / not a
      // cross-instance guarantee / has no unique constraint available.
      expect([rel, /no unique|not atomic|cannot|check-then-act|does NOT|self-correct|compare-and-swap|within one Node process|single process|in-process/i.test(src)])
        .toEqual([rel, true]);
    }
  });

  test('an in-process lock is never described as a cross-instance boundary', () => {
    /**
     * `AccountingTransaction.createIfNew`'s promise chain is a real fix for
     * the reported race (a double-clicked sync) and explicitly NOT a
     * distributed one. That distinction is the #1002/#1333 trap — a protection
     * asserted but not implemented — so the disclaimer is load-bearing.
     */
    const src = read('models/AccountingTransaction.js');
    expect(src).toMatch(/does NOT coordinate across processes|not.{0,40}cross-instance|WITHIN one Node process/i);
  });
});
