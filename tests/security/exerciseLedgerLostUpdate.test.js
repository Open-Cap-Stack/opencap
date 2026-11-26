/**
 * Issue #1261: EquityGrant.recordExercise has a lost-update race on the
 * permanent exercise ledger.
 *
 * recordExercise is read-validate-write with no atomicity:
 *
 *   1. findByGrantId reads the grant, including `exercisedShares` and the
 *      `exerciseHistory` array.
 *   2. JS computes `newExercisedTotal = (grant.exercisedShares || 0) + n` and
 *      checks it against numberOfShares.
 *   3. `updateOne({ grantId }, { $set: { exercisedShares, exerciseHistory } })`
 *      writes an ABSOLUTE total and the WHOLE history array, both built from
 *      the stale read.
 *
 * Two concurrent exercises on one grant therefore both read the same base,
 * both pass the overshoot check independently, and the second write clobbers
 * the first — the first exercise event vanishes from exerciseHistory entirely,
 * not merely from the share count. That array is the permanent ledger feeding
 * Form 3921 totals, the 409A export and cost-basis, so a lost update is a
 * cap-table record that disagrees with the shares actually issued and paid for.
 *
 * ZeroDB has no atomic increment and no compare-and-swap (`updateRows` is a
 * read-then-PUT of the whole row), which is why the fix derives the ledger from
 * durable per-exercise rows and append-merges history instead of reaching for
 * an optimistic lock the storage layer cannot enforce. See the #974 fix to
 * tenderOfferService for the same reasoning.
 *
 * These tests drive ACTUAL concurrent writes through the real read-then-PUT
 * code path (zerodbService's in-memory fallback store, which has the same
 * GET-then-PUT-whole-row semantics as the remote API), rather than reasoning
 * about the logic by inspection.
 */
process.env.SKIP_DB_SETUP = 'true';

// Issue #1512 (instance 5): opt out of tests/setup.js's repo-wide
// zerodbService mock.
//
// This suite drives the real local store via `useLocalFallback` and
// `_localStore`, neither of which the global mock implements — reading them
// off the mock silently yields `undefined`, so 4 of its 8 tests failed for
// reasons unrelated to the lost-update behaviour they exist to pin.
//
// Not listed on #1512; found by the derived detector in
// tests/security/globalMockMissingMethodGuard.test.js once it was broadened
// from method CALLS to property ACCESS.
//
// Verify with the project config — bare `npx jest` does not load setup.js:
//
//     NODE_ENV=test npx jest --config config/jest.config.js \
//       tests/security/exerciseLedgerLostUpdate.test.js
jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

const GRANT_ID = 'GRANT-1261';
const COMPANY_ID = 'company-1261';

/**
 * Put zerodbService into its in-memory mode and seed one grant row.
 *
 * The local store is a real read-then-PUT of the whole row, so interleaving two
 * writes against it reproduces the production race faithfully — unlike a jest
 * mock, which would only replay whatever we told it to.
 */
function seedGrant({ numberOfShares = 10000, exercisedShares = 0, exerciseHistory = [] } = {}) {
  zerodbService.useLocalFallback = true;
  zerodbService._localStore = {};
  zerodbService._localStore.equity_grants = [
    {
      row_id: 'row-1261',
      row_data: {
        _id: 'row-1261',
        grantId: GRANT_ID,
        companyId: COMPANY_ID,
        stakeholderId: 'stakeholder-1261',
        numberOfShares,
        strikePrice: 2.5,
        exercisedShares,
        exerciseHistory,
        status: 'active',
        grantType: 'ISO',
        __v: 0
      }
    }
  ];
}

function storedGrant() {
  return zerodbService._localStore.equity_grants[0].row_data;
}

// Required at module load, NOT inside beforeEach with resetModules: the model
// closes over its own `require` of zerodbService, so resetting the registry
// would hand it a different singleton than the one seedGrant() configures and
// every query would try to reach the real API.
const EquityGrant = require('../../models/EquityGrant');

describe('Issue #1261: concurrent exercises must not lose ledger entries', () => {
  beforeEach(() => {
    seedGrant();
  });

  afterEach(() => {
    zerodbService.useLocalFallback = false;
    zerodbService._localStore = {};
  });

  it('records both exercises when two land concurrently on the same grant', async () => {
    // Fire both without awaiting the first, so each reads before either writes
    // — the exact interleaving the bug needs, forced rather than hoped for.
    const results = await Promise.allSettled([
      EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 1000, paymentMethod: 'cash' }),
      EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 2500, paymentMethod: 'cash' })
    ]);

    const grant = storedGrant();
    const rejected = results.filter(r => r.status === 'rejected');

    // Either both succeed and the ledger reflects both, or the loser is told it
    // lost and the ledger reflects only the winner. What must never happen is
    // a reported success whose event is missing from the permanent record.
    const acceptedShares = results
      .map((r, i) => (r.status === 'fulfilled' ? [1000, 2500][i] : 0))
      .reduce((a, b) => a + b, 0);

    const historyShares = (grant.exerciseHistory || [])
      .reduce((sum, e) => sum + (e.sharesExercised || 0), 0);

    expect(historyShares).toBe(acceptedShares);
    expect(grant.exercisedShares).toBe(acceptedShares);
    expect(grant.exerciseHistory).toHaveLength(results.length - rejected.length);
  });

  it('never drops an exercise event that was reported as recorded', async () => {
    // The sharpest form of the bug: a caller is told the exercise succeeded,
    // and the event is simply not in the ledger afterwards.
    const settled = await Promise.allSettled([
      EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 300, notes: 'first' }),
      EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 700, notes: 'second' }),
      EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 1100, notes: 'third' })
    ]);

    const succeededNotes = ['first', 'second', 'third']
      .filter((_, i) => settled[i].status === 'fulfilled');

    const ledgerNotes = (storedGrant().exerciseHistory || []).map(e => e.notes);

    succeededNotes.forEach((note) => {
      expect(ledgerNotes).toContain(note);
    });
  });

  it('keeps exercisedShares consistent with the sum of its own history', async () => {
    await Promise.allSettled([
      EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 400 }),
      EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 600 })
    ]);

    const grant = storedGrant();
    const historySum = (grant.exerciseHistory || [])
      .reduce((sum, e) => sum + (e.sharesExercised || 0), 0);

    // The invariant every downstream consumer (Form 3921, 409A export,
    // cost-basis) implicitly relies on.
    expect(grant.exercisedShares).toBe(historySum);
  });

  it('does not let concurrent exercises together exceed the granted shares', async () => {
    // Each request is individually under the ceiling; together they are over.
    // The stale-read check passes for both, so without a fix the grant ends up
    // over-exercised — more shares issued than were ever granted.
    seedGrant({ numberOfShares: 1000 });

    await Promise.allSettled([
      EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 800 }),
      EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 800 })
    ]);

    const grant = storedGrant();
    expect(grant.exercisedShares).toBeLessThanOrEqual(1000);
    const historySum = (grant.exerciseHistory || [])
      .reduce((sum, e) => sum + (e.sharesExercised || 0), 0);
    expect(historySum).toBeLessThanOrEqual(1000);
  });

  it('still records a single sequential exercise correctly', async () => {
    // Regression guard: the concurrency fix must not break the normal path.
    await EquityGrant.recordExercise(GRANT_ID, {
      sharesExercised: 1500,
      paymentMethod: 'wire',
      notes: 'solo'
    });

    const grant = storedGrant();
    expect(grant.exercisedShares).toBe(1500);
    expect(grant.exerciseHistory).toHaveLength(1);
    expect(grant.exerciseHistory[0].sharesExercised).toBe(1500);
    // #1234: price comes from the grant, never the caller.
    expect(grant.exerciseHistory[0].exercisePrice).toBe(2.5);
    expect(grant.exerciseHistory[0].totalCost).toBe(1500 * 2.5);
  });

  it('accumulates correctly across sequential exercises', async () => {
    await EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 1000, notes: 'a' });
    await EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 2000, notes: 'b' });

    const grant = storedGrant();
    expect(grant.exercisedShares).toBe(3000);
    expect(grant.exerciseHistory).toHaveLength(2);
    expect(grant.exerciseHistory.map(e => e.notes)).toEqual(['a', 'b']);
  });

  it('flips the grant to exercised only when fully consumed', async () => {
    seedGrant({ numberOfShares: 1000 });
    await EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 400 });
    expect(storedGrant().status).toBe('active');

    await EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 600 });
    expect(storedGrant().status).toBe('exercised');
  });

  it('still refuses a single exercise that exceeds the grant', async () => {
    seedGrant({ numberOfShares: 1000 });

    await expect(
      EquityGrant.recordExercise(GRANT_ID, { sharesExercised: 1001 })
    ).rejects.toThrow(/more shares than available/);

    expect(storedGrant().exercisedShares).toBe(0);
    expect(storedGrant().exerciseHistory).toHaveLength(0);
  });
});
