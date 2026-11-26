/**
 * Issue #1264 — one shared, version-asserted status transition for the models
 * that decide how much of a company an investor owns.
 *
 * ## The bug this exists to stop being re-derived
 *
 * Every state transition in the SAFE/SAFEConversion chain was written as
 * read-check-write with the write filtered only by the row's id, never by the
 * status value that had just been checked:
 *
 *     const safe = await this.findOne({ safeId });          // READ
 *     if (safe.status !== 'funded') throw ...;              // CHECK
 *     await this.updateOne({ safeId }, { $set: ... });      // WRITE, by id only
 *
 * Two concurrent callers both read the pre-transition status, both passed the
 * guard, and both wrote. The precondition was verified against a snapshot that
 * was already stale by the time it mattered. That shape appeared four times
 * across one chain reachable by a single user action (executing a SAFE
 * conversion): SAFEConversion.execute, SAFEConversion.approve,
 * SAFEConversion.cancel, SAFE.recordConversion and SAFE.transitionTo — so
 * fixing any one of them in isolation left the chain racy.
 *
 * ## Why this and not $inc, a retry loop, or a derived value
 *
 * ZeroDB has no atomic increment and no server-side compare-and-swap:
 * `zerodbService.updateRows` and the row_id PUT path are both a read-then-PUT
 * of the whole row. So `$inc` is unavailable, and a retry loop would still be
 * read-modify-write at the storage layer.
 *
 * The fix that landed for the TenderOffer sibling of this bug class (#974,
 * commit 0074d89) abandoned delta-maintenance and DERIVED the counter from the
 * live rows, because deriving is idempotent. That is the right answer for a
 * running total. It is not available here: these are status transitions, not
 * counters. There is nothing to sum — "has this SAFE converted" is a fact
 * stored in exactly one place, and the thing that must be prevented is two
 * callers each deciding they are the one to establish it.
 *
 * What IS available is `ZeroDBModel.updateOne`'s optimistic locking, already
 * the house pattern for exactly this problem in `services/companyClaimService.js`
 * (single-use claim token), `models/Stakeholder.js` and `models/Valuation409A.js`.
 * Every row carries a version (`__v`); passing `expectedVersion` makes the write
 * conditional on the row still being at the version the caller read, and
 * `updateOne` then re-reads to confirm its own increment landed, which catches a
 * concurrent writer that slipped in during the write itself. Of N concurrent
 * transitions, one finds the version unchanged and wins; the rest get
 * VERSION_CONFLICT.
 *
 * This is not a database-level CAS and does not claim to be. It is a detector:
 * the loser of a race is told it lost instead of silently overwriting the
 * winner's decision. For a ledger of who owns what, converting a silent
 * last-write-wins into a surfaced conflict is the whole point — the caller can
 * retry or report, which it cannot do when the write it issued appeared to
 * succeed.
 *
 * ## Why callers must fold their payload into the transition
 *
 * `SAFE.recordConversion` used to write the conversion fields in one
 * `updateOne` and then call `transitionTo` for a SECOND write. A crash or an
 * unrelated concurrent mutation between the two left the SAFE carrying
 * `conversionShares`/`convertedToRound` while its status still read `funded` —
 * two records permanently disagreeing about whether an investor's SAFE had
 * converted, which a cap table export and a valuation would answer differently
 * because they read them independently.
 *
 * `guardedTransition` therefore takes the caller's domain fields and writes
 * them in the SAME row write as the status and its history entry. One write per
 * transition, so there is no interleavable window and no half-applied state.
 */

/**
 * Error thrown when the precondition no longer holds, either because the
 * caller's read was already stale or because a concurrent writer won.
 *
 * Carries `code: 'TRANSITION_CONFLICT'` so a controller can map it to 409
 * rather than 500, and the statuses involved so the message is actionable.
 */
class TransitionConflictError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'TransitionConflictError';
    this.code = 'TRANSITION_CONFLICT';
    Object.assign(this, details);
  }
}

/**
 * Perform a status transition whose write is conditional on the row still
 * being in the state the precondition was checked against.
 *
 * @param {Object} params
 * @param {Object} params.model        - a ZeroDBModel-backed model (needs findOne/updateOne)
 * @param {Object} params.filter       - business-key filter identifying the row, e.g. { safeId }
 * @param {string} params.statusField  - name of the status field (default 'status')
 * @param {function(Object): (string|null)} params.precondition
 *        Given the freshly-read row, return null to allow the transition or a
 *        message explaining why it is refused. Runs against the row whose
 *        version is the one being asserted, so it is never checked against a
 *        snapshot older than the write.
 * @param {string} params.nextStatus   - status to move to
 * @param {Object} [params.fields]     - domain fields written in the SAME write
 * @param {function(Object): Object} [params.buildFields]
 *        Alternative to `fields` when the payload depends on the fresh row
 *        (e.g. appending to statusHistory). Receives the fresh row.
 * @param {string} [params.notFoundMessage]
 * @returns {Promise<Object>} the row after the transition
 */
async function guardedTransition({
  model,
  filter,
  statusField = 'status',
  precondition,
  nextStatus,
  fields = {},
  buildFields = null,
  notFoundMessage = 'Record not found'
}) {
  // Read the row we are about to transition, and capture the version that read
  // corresponds to. Everything below is validated against THIS row — never
  // against a snapshot taken earlier by a caller.
  const current = await model.findOne(filter);
  if (!current) {
    throw new Error(notFoundMessage);
  }

  if (typeof precondition === 'function') {
    const refusal = precondition(current);
    if (refusal) {
      // A genuine precondition failure (wrong state), not a race. Thrown as a
      // plain Error so existing callers and tests that match on the domain
      // message keep working.
      throw new Error(refusal);
    }
  }

  const payload = {
    ...(buildFields ? buildFields(current) : fields),
    [statusField]: nextStatus
  };

  try {
    const result = await model.updateOne(
      filter,
      { $set: payload },
      // The compare-and-set. If a concurrent transition has already
      // incremented __v, this refuses to write rather than clobbering it.
      { expectedVersion: current.__v }
    );

    if (!result || result.modifiedCount === 0) {
      // The row moved or vanished between the read and the write.
      throw new TransitionConflictError(
        `Cannot transition to ${nextStatus}: the record changed concurrently`,
        { attemptedStatus: nextStatus, observedStatus: current[statusField] }
      );
    }
  } catch (err) {
    if (err && (err.code === 'VERSION_CONFLICT' || err.code === 'TRANSITION_CONFLICT')) {
      // Lost the race. Exactly one concurrent caller gets past this point.
      throw new TransitionConflictError(
        `Cannot transition to ${nextStatus}: the record was already modified by `
        + `another request (expected to be in ${current[statusField]})`,
        { attemptedStatus: nextStatus, observedStatus: current[statusField] }
      );
    }
    throw err;
  }

  // Return the post-write row so the caller reports the state it established,
  // not the pre-write snapshot it read.
  return model.findOne(filter);
}

module.exports = { guardedTransition, TransitionConflictError };
