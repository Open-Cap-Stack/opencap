'use strict';

/**
 * Issue #1736: the one place that enforces "at most one row matching these
 * fields" on a store that cannot enforce it for us.
 *
 * ===========================================================================
 * THIS IS A MITIGATION, NOT A CONSTRAINT. READ BEFORE USING.
 * ===========================================================================
 *
 * ZeroDB has NO unique constraint and NO conditional/compare-and-swap insert
 * (services/zerodbService.js documents "no compare-and-swap"; #1659/#1687).
 * So every "at most one such row" invariant in this codebase is check-then-act:
 * `findOne` then `create`, with a race window equal to a full round trip. Two
 * concurrent callers both read "nothing there" and both create.
 *
 * `ZeroDBModel.createWithUniquenessCheck` does NOT close this — its body is
 * itself findOne-then-create, so using it only relocates the race one layer
 * down. Its name reads like a guarantee; #1736 calls that "a trap in itself".
 *
 * There is no application-level change that makes a create ATOMIC on this
 * transport. What this helper does instead is make the stored data
 * SELF-CORRECTING: it writes, re-reads the full set the invariant spans, and if
 * a duplicate raced in it DETECTS it and withdraws the loser deterministically,
 * rather than silently leaving both rows live. The invariant converges on the
 * data even though two callers both passed the check.
 *
 * THE RESIDUAL, WHICH MUST NOT BE HIDDEN: a losing caller can return
 * `{ created: false }` a few milliseconds before the winner's verify withdraws
 * its row, so a reader in that window can briefly see both. Measured at ~3% in
 * #1717's runs. That is strictly better than both rows surviving permanently,
 * and it is the best available WITHOUT a server-side primitive. Callers that
 * need a hard guarantee do not have one here; say so at the call site.
 *
 * IF ZERODB EVER GAINS A UNIQUE INDEX OR A CONDITIONAL INSERT, this function is
 * the single place to swap for it — reimplement the body on the real primitive
 * and every call site is fixed at once. That is the whole reason it is one
 * shared helper and not N hand-rolled copies (the #984/#1148/#1629 drift this
 * codebase keeps paying for; the same reasoning that produced utils/rowKey.js).
 *
 * ===========================================================================
 * THE PATTERN: WRITE, VERIFY, BOTH SIDES WITHDRAW
 * ===========================================================================
 *
 *   1. Insert your row.
 *   2. Re-read ALL rows the invariant spans.
 *   3. Pick the winner DETERMINISTICALLY and TOTALLY from data every caller can
 *      see (lowest id), so no coordination is needed and every racer agrees.
 *   4. If you won: withdraw the losers. If you lost: withdraw YOURSELF.
 *
 * STEP 4 NEEDS BOTH HALVES. Measured under variable per-hop latency
 * (tests/security/uniquenessInvariantHousePattern.test.js), winner-only and
 * loser-only each leave survivors, because either caller may be the one whose
 * verify runs before its rival's insert lands and so sees no conflict. Only
 * doing both converges (0 across 2, 3, 5 racers). Delete-by-id is idempotent,
 * so a double withdraw is safe.
 *
 * A TOTAL tie-break matters: with a non-total order nobody is the winner, both
 * losers withdraw, and "at most one" is satisfied by having NO row — data loss
 * dressed as correctness. Lowest id (string sort) is total. Deliberately not a
 * timestamp: two rows in the same millisecond compare equal and re-open the tie.
 *
 * WHEN NOT TO REACH FOR THIS (from the house-pattern file's decision guide):
 *   - duplicate is harmless -> do nothing, just comment why.
 *   - row can carry a DETERMINISTIC id from the unique fields -> use that; two
 *     writes then collide on one id and the second is an overwrite. Cheaper.
 *   - invariant has a RESOLUTION path that converges (like #1705's resolve) ->
 *     make the readers/resolver converge instead.
 * Use this when none of those apply and the right answer is "keep one create,
 * drop the duplicate".
 *
 * ---------------------------------------------------------------------------
 *
 * Transport-agnostic by construction: the caller supplies the three store
 * operations, so this wraps databaseAdapter, a ZeroDBModel, or a test harness
 * identically. It performs NO tenancy scoping of its own — `find` MUST already
 * be scoped to exactly the rows the invariant spans (e.g. company + type), or
 * this will "converge" across tenants. That is the caller's responsibility and
 * is asserted at each call site.
 *
 * IDENTITY IS DERIVED FROM THE INSERTED ROW, not supplied up front. ZeroDB
 * assigns `row_id` server-side (#1661), so the only id a caller can know as its
 * own is the one read back from the row the insert returns. `keyOf` is applied
 * to THAT row to learn this caller's id, and to every re-read row to rank them,
 * so winner computation and removal use one consistent id space. Pass a
 * rowKey-based `keyOf` so the id used to order rows is the same id `remove`
 * addresses them by.
 *
 * @param {Object}   opts
 * @param {Object}   opts.row       - the row to insert (passed to opts.insert).
 * @param {Function} opts.find      - async () => Array, scoped to the invariant.
 * @param {Function} opts.insert    - async (row) => inserted row (must carry a
 *                                     keyOf-resolvable id once stored).
 * @param {Function} opts.remove    - async (rowId) => void, idempotent delete,
 *                                     addressing a row by its keyOf id.
 * @param {Function} [opts.keyOf]   - (row) => id. How to read a row's stable id,
 *                                     for BOTH ranking and removal. Defaults to
 *                                     `r.row_id ?? r._id ?? r.id` (rowKey order).
 * @returns {Promise<{created: boolean, winner: boolean, duplicate: boolean,
 *                     winnerId: string, row: Object|null}>}
 *   created:   did THIS caller's row survive?
 *   winner:    was THIS caller the deterministic winner?
 *   duplicate: did a conflicting row exist at verify time?
 *   winnerId:  the id of the surviving row (so a loser can return it).
 *   row:       the inserted row when created, else null.
 */
const { rowKey } = require('./rowKey');

async function ensureAtMostOne({ row, find, insert, remove, keyOf }) {
  if (typeof find !== 'function' || typeof insert !== 'function' || typeof remove !== 'function') {
    throw new Error('ensureAtMostOne requires find, insert and remove functions');
  }

  const readId = typeof keyOf === 'function' ? keyOf : (r) => rowKey(r);

  // 1. Write. We cannot ask the store "insert only if none match", so we insert
  //    and then establish the truth.
  const inserted = await insert(row);

  // The id of OUR row, read from what the store actually stored — the only id
  // this caller can recognise as its own, since the store may have assigned it.
  const id = readId(inserted);
  if (id === undefined || id === null || id === '') {
    // Without a stable id for our own row there is no way to tell the winner
    // from the losers, and a self-withdraw could delete the wrong row. Refuse
    // rather than guess — the stance utils/rowKey.js takes. The row IS written
    // at this point; the caller must treat this throw as "written, unverified".
    throw new Error('ensureAtMostOne: the inserted row has no keyOf-resolvable id');
  }

  // 2. Re-read everything the invariant spans — AFTER our own write, so our row
  //    is included and any row that raced in is visible if it has landed.
  const all = await find();

  // Uncontended (the common case): our write is the only row. Done.
  if (!Array.isArray(all) || all.length <= 1) {
    return { created: true, winner: true, duplicate: false, winnerId: id, row: inserted };
  }

  // 3. Deterministic, total tie-break from data every participant can see.
  //    Lowest id wins. No coordination, every racer computes the same answer.
  const ids = all
    .map(readId)
    .filter((v) => v !== undefined && v !== null && v !== '')
    .map(String)
    .sort();
  const winnerId = ids[0];

  // 4a. We won: withdraw every loser. The winner's sweep is what removes rows
  //     created by callers whose own verify ran too early to see the conflict.
  if (winnerId === String(id)) {
    for (const r of all) {
      const rid = readId(r);
      // eslint-disable-next-line no-await-in-loop
      if (rid && String(rid) !== winnerId) await remove(rid);
    }
    return { created: true, winner: true, duplicate: true, winnerId, row: inserted };
  }

  // 4b. We lost: withdraw ourselves. Required IN ADDITION to the winner's sweep
  //     because we may be the caller whose rival's verify ran early — then the
  //     winner saw no conflict and swept nothing, and only our self-withdraw
  //     removes the duplicate. Idempotent, so it is safe even if the winner
  //     also removes us.
  await remove(id);
  return { created: false, winner: false, duplicate: true, winnerId, row: null };
}

module.exports = { ensureAtMostOne };
