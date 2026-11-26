/**
 * Issue #1289 / #1334 — one shared, re-read-and-append ledger write for the
 * records that track how many shares someone has actually exercised.
 *
 * ## The bug this exists to stop being re-derived
 *
 * Five places in this codebase have independently written the same
 * read-validate-write against an "absolute running total plus an array of
 * events" pair, with the write filtered only by the row's id:
 *
 *     const row = await find(id);                         // READ
 *     const newTotal = (row.total || 0) + n;              // compute from the read
 *     if (newTotal > ceiling) throw ...;                   // CHECK against the read
 *     const history = [...(row.history || []), event];     // rebuild from the read
 *     await update(id, { total: newTotal, history });      // WRITE, id only
 *
 * Two concurrent calls both read the same base, both pass the ceiling check
 * independently, and the second write clobbers the first. The damage is not a
 * drifted counter — `$set` of the whole array DELETES the first event from the
 * permanent ledger, while its caller was told the write succeeded. Confirmed by
 * actual concurrent writes, not inspection: see the #1261 suite, where two
 * exercises of 1000 and 2500 shares both reported success and the ledger held
 * 2500, and 800 + 800 against a 1000-share grant recorded 1600 exercised.
 *
 * Known sites of this exact shape:
 *   EquityGrant.recordExercise            #1261  (fixed, this approach)
 *   TenderOffer totalSharesTendered       #974   (fixed, by derivation)
 *   ConvertibleNote.convert               #1263  (fixed, guardedTransition)
 *   terminationService.recordExercise     #1289
 *   Termination.recordExercise            #1289  (a second copy, same model)
 *   Warrant.exerciseShares                #1334
 *
 * ## Why not an optimistic lock, $inc, or a CAS
 *
 * ZeroDB has no atomic increment and no server-side compare-and-swap.
 * `zerodbService.updateRows` and the row_id PUT path are both a read-then-PUT
 * of the whole row, so a filter like `{ id, total: n }` is not a conditional
 * write — it is a query, a post-filter, then an unconditional PUT: the same
 * read-modify-write with a wider window. #1363 added `$inc`/`$push` operators,
 * but those are applied CLIENT-SIDE in `_applyUpdateToRowData` between the GET
 * and the PUT (as that code's own comment states), so they are not atomic
 * either and do not close this bug class.
 *
 * `guardedTransition` (#1264) is the right tool for a one-shot STATUS change,
 * where the thing to prevent is two callers each establishing the same fact.
 * It is the wrong tool here: these are cumulative ledgers, where both events
 * are legitimate and both must survive.
 *
 * ## What makes this safe without a CAS
 *
 *  - The total is DERIVED by summing the history array as re-read at write
 *    time, never carried from a snapshot. The counter cannot drift from the
 *    ledger it summarises, and a row already corrupted by the old bug
 *    self-heals on its next append.
 *  - History is APPEND-MERGED onto the freshly re-read array, so a concurrent
 *    event that landed in between is preserved rather than erased.
 *  - The ceiling check runs against that same re-read state, so two
 *    individually-legal appends cannot combine to exceed it.
 *  - Each entry carries a stable `ledgerEventId`, so a retry recognises its own
 *    work instead of double-counting it.
 *  - A read-back looks for POSITIVE evidence that a concurrent write displaced
 *    this entry, and retries if it finds it. It is deliberately not treated as
 *    proof of loss when the entry is merely absent: ZeroDB makes no
 *    read-after-write guarantee, and reporting a conflict for a write that
 *    actually landed would invite the caller to exercise a SECOND time — on a
 *    share ledger, worse than the bug being fixed.
 */

const { v4: uuidv4 } = require('uuid');

/** Attempts a contended append gets before giving up and telling the caller. */
const LEDGER_APPEND_ATTEMPTS = 3;

/**
 * Error raised when an append could not be committed because the row kept
 * changing underneath it. Carries `code: 'LEDGER_CONFLICT'` so a controller can
 * answer 409 rather than 500.
 */
class LedgerConflictError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'LedgerConflictError';
    this.code = 'LEDGER_CONFLICT';
    Object.assign(this, details);
  }
}

const numeric = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Append one event to a cumulative share ledger, safely under concurrency.
 *
 * @param {Object} params
 * @param {function(): Promise<Object|null>} params.read
 *        Re-reads the row. Called on EVERY attempt — this is the read the write
 *        is built on, so it must be as late as possible, never a snapshot the
 *        caller took earlier.
 * @param {function(Object): Promise<Object>} params.write
 *        Persists `{ [totalField], [historyField], ...extraFields }` for the row.
 *        Receives the payload to write and returns the driver's result.
 * @param {string} params.historyField - name of the event-array field
 * @param {string} params.totalField   - name of the running-total field
 * @param {string} params.amountField  - key on each entry holding the quantity
 * @param {Object} params.entry        - the event to append (without its id)
 * @param {function(Object): Object} [params.entryFromRow]
 *        Extra entry fields that must be read off the ROW rather than taken
 *        from the caller — an instrument's own authoritative price being the
 *        motivating case (#1234/#1291: a caller-supplied price must never reach
 *        a permanent ledger). Merged over `entry`, and evaluated against the
 *        freshly re-read row so it cannot come from a stale snapshot.
 * @param {number} params.amount       - the quantity this event adds
 * @param {function(Object, number): (string|null)} [params.precondition]
 *        Given the freshly-read row and the derived new total, return null to
 *        allow or a message to refuse. Runs against the re-read state, so it is
 *        never evaluated against a stale snapshot. Throws a plain Error on
 *        refusal, so existing callers matching on domain messages keep working.
 * @param {function(Object, number): Object} [params.extraFields]
 *        Additional fields to write in the SAME row write (e.g. a status flip,
 *        or a derived remaining-shares figure). Receives the fresh row and the
 *        new total, so it cannot be computed from stale data.
 * @param {string} [params.notFoundMessage]
 * @returns {Promise<Object>} the driver result from the committed write
 */
async function appendToLedger({
  read,
  write,
  historyField,
  totalField,
  amountField = 'shares',
  entry,
  entryFromRow,
  amount,
  precondition,
  extraFields,
  notFoundMessage = 'Record not found'
}) {
  // One identity for this event, generated once and reused across retries so a
  // retry cannot double-count its own partially-landed work.
  const ledgerEventId = uuidv4();
  let lastReason = null;

  for (let attempt = 1; attempt <= LEDGER_APPEND_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const row = await read();
    if (!row) {
      throw new Error(notFoundMessage);
    }

    const priorHistory = Array.isArray(row[historyField]) ? row[historyField] : [];

    // Idempotency: a previous attempt's write did land after all.
    if (priorHistory.some((e) => e && e.ledgerEventId === ledgerEventId)) {
      return { acknowledged: true, alreadyRecorded: true };
    }

    // Derive the base from the ledger rather than trusting the stored counter.
    //
    // Where the two disagree, take the LARGER. Both directions of drift exist
    // and both must fail safe:
    //
    //   counter < history sum — what the pre-fix clobber produced, since the
    //     losing write's event was erased from the array while some other
    //     write's total stood. The array is the record of what happened, so it
    //     wins and the counter is repaired on this write.
    //
    //   counter > history sum — a ledger entry lost or never written while the
    //     counter advanced. Trusting the smaller array sum here would UNDO
    //     real exercised shares and re-open headroom under the ceiling that
    //     should not exist, so the counter wins.
    //
    // Taking the max means a ceiling check can never under-count what has
    // already been exercised, which is the direction that matters: the failure
    // to avoid is manufacturing exercisable shares that were never granted.
    const derived = priorHistory.reduce((sum, e) => sum + numeric(e?.[amountField]), 0);
    const base = Math.max(derived, numeric(row[totalField]));
    const newTotal = base + numeric(amount);

    if (typeof precondition === 'function') {
      const refusal = precondition(row, newTotal);
      if (refusal) {
        // A genuine domain refusal (over the ceiling, window closed, wrong
        // status), not a race. Thrown so callers and tests that match on the
        // message keep working.
        throw new Error(refusal);
      }
    }

    const newEntry = {
      ...entry,
      // Row-derived fields win over anything the caller passed.
      ...(typeof entryFromRow === 'function' ? entryFromRow(row) : {}),
      ledgerEventId
    };
    // Append onto a COPY of the array as re-read. Never mutate the snapshot in
    // place, and never rebuild the array from an earlier read — that rebuild is
    // what erased concurrent events.
    const history = [...priorHistory, newEntry];

    const payload = {
      [historyField]: history,
      // `newTotal` — the same figure the precondition was checked against —
      // rather than a fresh sum of `history`.
      //
      // For an undrifted row the two are identical. They differ only when the
      // stored counter was ABOVE its own history sum, and there the array sum
      // would silently write the total DOWN, undoing exercised shares the
      // ceiling check had just counted. Writing the checked figure keeps the
      // validated value and the persisted value the same number, which is the
      // property that makes the ceiling meaningful.
      [totalField]: newTotal,
      ...(typeof extraFields === 'function' ? extraFields(row, newTotal) : {})
    };

    // eslint-disable-next-line no-await-in-loop
    const result = await write(payload);

    // Look for positive evidence that a concurrent write displaced this entry.
    let displaced = false;
    try {
      // eslint-disable-next-line no-await-in-loop
      const after = await read();
      const persisted = Array.isArray(after?.[historyField]) ? after[historyField] : null;
      if (persisted) {
        const mine = persisted.some((e) => e && e.ledgerEventId === ledgerEventId);
        const priorKeys = new Set(priorHistory.map((e) => e && e.ledgerEventId).filter(Boolean));
        const strangerArrived = persisted.some((e) => {
          const key = e && e.ledgerEventId;
          return key && key !== ledgerEventId && !priorKeys.has(key);
        });
        displaced = !mine && strangerArrived;
      }
    } catch (readBackError) {
      // A failed verification read says nothing about whether the write landed.
      // Do not escalate it into a conflict; the write already reported success.
      console.warn(`[appendToLedger] post-write verification read failed: ${readBackError.message}`);
    }

    if (!displaced) {
      return result;
    }
    lastReason = 'entry was overwritten by a concurrent append';
  }

  throw new LedgerConflictError(
    `Could not record the entry: the record was modified concurrently after `
    + `${LEDGER_APPEND_ATTEMPTS} attempts. Please retry.`,
    { reason: lastReason }
  );
}

module.exports = { appendToLedger, LedgerConflictError, LEDGER_APPEND_ATTEMPTS };
