'use strict';

/**
 * Issue #1736: ZeroDB has NO unique constraint and NO conditional insert, so
 * every "at most one row matching these fields" invariant in this codebase is
 * check-then-act — a race with a window equal to a full round trip.
 *
 * This suite exercises the SHIPPED helper `utils/ensureAtMostOne.js`, which is
 * the house pattern (tests/security/uniquenessInvariantHousePattern.test.js,
 * #1736/#1758) extracted from a test-local demonstration into reusable code so
 * the named at-most-one sites stop hand-rolling it.
 *
 * This is a MITIGATION, not a constraint. The helper makes the stored data
 * SELF-CORRECTING under a race — it detects a duplicate that landed
 * concurrently and withdraws the losers — but it is not atomic, because the
 * store it runs on offers nothing atomic to build on. A losing caller can still
 * briefly observe both rows before the winner's verify withdraws one (the
 * residual the house pattern measured at ~3%). Full closure needs a DB-level
 * unique index or compare-and-swap, which ZeroDB lacks; if that ever lands,
 * this helper is the single place to swap for it.
 *
 * RED-FIRST: every race assertion here is written against the helper before the
 * helper exists, and the naive check-then-act baseline is proven to violate the
 * invariant on the same harness, so a green run is evidence of the mitigation
 * and not of a window too small to observe.
 */

process.env.SKIP_DB_SETUP = 'true';

const { ensureAtMostOne } = require('../../../utils/ensureAtMostOne');

/**
 * A store with ZeroDB's relevant semantics: no unique constraint, no
 * conditional insert, and a real `await` between every read and write so two
 * callers genuinely interleave.
 *
 * The yield is the whole point. A mirror where check and write land on the same
 * tick has no in-flight window and is structurally incapable of exposing this
 * bug class — #1659's recorded lesson. Variable per-hop latency (not a constant
 * 1ms) is what opens the window the winner-only / loser-only halves fall into,
 * per the house-pattern file's measurements.
 */
function makeRacyStore({ jitter = 8 } = {}) {
  const rows = new Map();
  const hop = () =>
    new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * jitter)));

  return {
    rows,
    async find(predicate) {
      await hop();
      return [...rows.values()].filter(predicate);
    },
    async insert(row) {
      await hop();
      // No uniqueness enforcement of any kind. This is the capability gap.
      rows.set(row.id, row);
      return row;
    },
    async remove(id) {
      await hop();
      rows.delete(id); // idempotent, like delete-by-business-id
    },
  };
}

/**
 * Bind the real helper to a store. The helper is transport-agnostic: it is
 * handed the three primitives it needs (find scoped to the invariant, insert,
 * remove-by-id) so it can wrap databaseAdapter, a ZeroDBModel, or this harness
 * identically.
 */
function boundEnsure(store) {
  return (companyId, id) =>
    ensureAtMostOne({
      row: { id, companyId },
      // The harness rows carry a plain `id`; rowKey's default order resolves it,
      // so an explicit keyOf is not strictly needed, but it is passed to make
      // the ranked/removed id space unambiguous in the test.
      keyOf: (r) => r.id,
      find: () => store.find((r) => r.companyId === companyId),
      insert: (r) => store.insert(r),
      remove: (rowId) => store.remove(rowId),
    });
}

/** The naive implementation every one of these sites started as. */
function boundCheckThenAct(store) {
  return async (companyId, id) => {
    const existing = await store.find((r) => r.companyId === companyId);
    if (existing.length > 0) return { created: false };
    await store.insert({ id, companyId });
    return { created: true };
  };
}

const TRIALS = 40;

async function violationRate(bind, { racers = 2, jitter = 8, trials = TRIALS } = {}) {
  let violations = 0;
  for (let i = 0; i < trials; i += 1) {
    const store = makeRacyStore({ jitter });
    const run = bind(store);
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(
      Array.from({ length: racers }, (_, k) => run('co_1', `id_${k}_${i}`))
    );
    // eslint-disable-next-line no-await-in-loop
    const stored = await store.find((r) => r.companyId === 'co_1');
    if (stored.length > 1) violations += 1;
  }
  return violations;
}

describe('#1736 ensureAtMostOne: uncontended behaviour (controls)', () => {
  jest.setTimeout(60000);

  it('creates the row when nothing conflicts', async () => {
    const store = makeRacyStore();
    const res = await boundEnsure(store)('co_solo', 'id_solo');

    expect(res.created).toBe(true);
    expect(res.winner).toBe(true);
    expect(await store.find((r) => r.companyId === 'co_solo')).toHaveLength(1);
  });

  it('refuses a sequential conflicting create and leaves exactly one row', async () => {
    // The mitigation must not become "duplicates are fine now".
    const store = makeRacyStore();
    const run = boundEnsure(store);

    const first = await run('co_seq', 'id_1');
    const second = await run('co_seq', 'id_2');

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(await store.find((r) => r.companyId === 'co_seq')).toHaveLength(1);
  });

  it('reports the surviving winner id to a losing caller', async () => {
    // A loser needs to know WHICH row won so it can return the existing one to
    // its API caller rather than a 404 for the row it just withdrew. The winner
    // is the LOWEST id (total tie-break). Here the first-inserted row ('id_a')
    // is also the lower id, so the second caller ('id_b') is the loser.
    const store = makeRacyStore();
    const run = boundEnsure(store);

    await run('co_w', 'id_a');
    const loser = await run('co_w', 'id_b');

    expect(loser.created).toBe(false);
    expect(loser.winnerId).toBe('id_a');
  });
});

describe('#1736 ensureAtMostOne: the race it exists to mitigate', () => {
  jest.setTimeout(120000);

  it('BASELINE: naive check-then-act violates the invariant under real latency', async () => {
    // The premise. If this were rare the mitigation would not be worth the
    // machinery — and #1717 found the cautious "needs a narrow window"
    // assumption was wrong: under variable latency it is the common case once
    // two requests overlap at all.
    const rate = await violationRate(boundCheckThenAct);
    expect(rate).toBeGreaterThan(TRIALS * 0.5);
  });

  it('converges to zero stored duplicates for two racers', async () => {
    const rate = await violationRate(boundEnsure);
    expect(rate).toBe(0);
  });

  it('converges across 2, 3 and 5 concurrent racers', async () => {
    for (const racers of [2, 3, 5]) {
      // eslint-disable-next-line no-await-in-loop
      const rate = await violationRate(boundEnsure, { racers, trials: 30 });
      expect([`racers=${racers}`, rate]).toEqual([`racers=${racers}`, 0]);
    }
  });

  it('never resolves the invariant by deleting EVERY row (total tie-break)', async () => {
    // The failure mode of a non-total tie-break: nobody is the winner, both
    // losers withdraw, and "at most one" is satisfied by having NONE — data
    // loss dressed as correctness. After a contended create at least one row
    // must survive.
    for (let i = 0; i < 40; i += 1) {
      const store = makeRacyStore();
      const run = boundEnsure(store);
      // eslint-disable-next-line no-await-in-loop
      await Promise.all([run('co_tie', 'id_x'), run('co_tie', 'id_y')]);
      // eslint-disable-next-line no-await-in-loop
      const stored = await store.find((r) => r.companyId === 'co_tie');
      expect(stored).toHaveLength(1);
    }
  });

  it('is deterministic about WHICH row survives, so all racers agree', async () => {
    // Every racer computes the same winner from data all of them can see (lowest
    // id), so there is no coordination and no disagreement about who survived.
    const store = makeRacyStore();
    const run = boundEnsure(store);

    await Promise.all([run('co_det', 'id_b'), run('co_det', 'id_a'), run('co_det', 'id_c')]);

    const stored = await store.find((r) => r.companyId === 'co_det');
    expect(stored.map((r) => r.id)).toEqual(['id_a']);
  });
});

describe('#1736 ensureAtMostOne: honest-mitigation contract', () => {
  it('surfaces the duplicate to the caller rather than silently swallowing it', async () => {
    // "Detect and surface", per the issue: a losing caller must be TOLD it lost
    // (so it can log/reconcile), not handed a success that hides the collision.
    const store = makeRacyStore();
    const run = boundEnsure(store);

    // 'id_1' is both first-inserted and the lower id, so the 'id_2' caller is
    // the loser and must be told so rather than handed a silent success.
    await run('co_s', 'id_1');
    const res = await run('co_s', 'id_2');

    expect(res).toMatchObject({ created: false, duplicate: true, winner: false });
    expect(typeof res.winnerId).toBe('string');
    expect(res.winnerId).toBe('id_1');
  });

  it('withdraws the loser row it created when it loses the verify', async () => {
    // Delete-the-loser is the chosen reconciliation for these invariants (a
    // duplicate right/alert is not a row anyone wants to keep). The losing
    // caller's own row must be gone, not merely flagged.
    const store = makeRacyStore();
    const run = boundEnsure(store);

    // 'id_1' is first-inserted and the lower id, so it is the winner; the
    // second caller's row ('id_2') must be gone, not merely flagged.
    await run('co_x', 'id_1');
    await run('co_x', 'id_2');

    expect(store.rows.has('id_2')).toBe(false);
    expect(store.rows.has('id_1')).toBe(true);
  });
});
