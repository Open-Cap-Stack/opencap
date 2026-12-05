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
 * transitions, one finds the version unchanged and wins; the rest USUALLY get
 * VERSION_CONFLICT — but see "The guarantee's actual limit (#1659)" below
 * before relying on that: a writer whose whole cycle fits inside another's
 * in-flight window is lost silently, and both callers are told they succeeded.
 *
 * This is not a database-level CAS and does not claim to be. It is a detector:
 * it converts MOST silent last-write-wins outcomes into a surfaced conflict,
 * so the caller can retry or report. For a ledger of who owns what, that is
 * the point.
 *
 * ## The guarantee's actual limit (#1659) — READ THIS BEFORE CITING IT
 *
 * This comment used to say "the loser of a race is told it lost instead of
 * silently overwriting the winner's decision", and #1264's issue text put it
 * as "exactly one caller establishes the transition; the other gets a
 * TRANSITION_CONFLICT instead of a false success".
 *
 * **That is stronger than what the code delivers, and the overclaim was
 * repeated into eleven closed issues** (#1261, #1263, #1264, #1289, #1304,
 * #1333, #1361, #1428, #1437, #1500, #1539). It is corrected here rather than
 * left to be rediscovered.
 *
 * The version assertion and the write are NOT atomic. `ZeroDBModel.updateOne`
 * reads the row, compares `__v`, then issues an unconditional whole-row PUT
 * computed from that snapshot. The transport has no preconditions —
 * `services/zerodbService.js` states it outright: *"ZeroDB has no
 * compare-and-swap and no conditional PUT, so this cannot be a true CAS …
 * detection-after-the-fact rather than prevention, which is the best available
 * against a store with no preconditions."*
 *
 * So there is a window the width of one network round trip between the version
 * check and the PUT landing. A writer whose COMPLETE read-merge-write cycle
 * finishes inside another writer's window is erased by that writer's stale
 * PUT, and **both callers are told they succeeded**.
 *
 * The `__wtok` write-identity token cannot close this, and it is important to
 * understand why rather than assuming it is broken. The token detects a
 * concurrent writer who lands AFTER your PUT: you read the row back and your
 * token is gone. A writer who finishes entirely BEFORE your PUT is
 * undetectable — your PUT still carries your own token, so your verifying read
 * finds it and correctly concludes the stored row is the one you wrote. The
 * token does exactly what it was designed for. The pre-PUT half of the window
 * was never covered by anything.
 *
 * MEASURED, on a fully-versioned row (`__v: 7`, not the versionless
 * first-write case #1550 documents), through the real `BoardResolution`
 * model with only the HTTP transport stubbed and reproduced by three
 * independent harnesses:
 *
 *     latency 0-0ms/hop, 120 trials : 0 lost
 *     latency 1-4ms/hop, 120 trials : 6-13 lost, BOTH callers told success
 *     latency 2-10ms/hop, 120 trials: 12-13 lost, BOTH callers told success
 *
 * **A conflict was surfaced in 0 of 360 trials.** The 0ms row is the
 * diagnostic one: the window is exactly the in-flight time, which is why no
 * in-process test has ever seen this. Production ZeroDB is a remote HTTPS API,
 * so real latency is well above the 1-4ms band.
 *
 * ## What this means for a caller
 *
 * Treat a successful return as "the write was applied AND no conflict was
 * detected" — not as "no concurrent write was lost". Specifically:
 *
 *   - A surfaced TRANSITION_CONFLICT is trustworthy: you really did lose.
 *   - The ABSENCE of a conflict is NOT proof you were uncontended.
 *   - Do not build an invariant on "exactly one of N callers succeeds".
 *     Under concurrency, two callers can both succeed and one write can vanish.
 *
 * For anything where a lost write is unacceptable, the data must be
 * reconstructible from an append-only source rather than depending on this
 * guard — the approach #1261's `EquityGrant.recordExercise` and #974's
 * TenderOffer counter already take by DERIVING totals from the underlying
 * rows instead of maintaining a delta.
 *
 * ## Why this is NARROWED, not fixed — and what "narrowed" means precisely
 *
 * Optimistic locking cannot be made correct on top of an unconditional
 * whole-row PUT. The only true fix is a conditional write at the transport (an
 * If-Match / compare-and-swap on `__v`), which needs ZeroDB-side support that
 * does not exist today — `grep -rn 'If-Match|ifMatch|etag|if_version|
 * expected_version|compare_and'` across `services/zerodbService.js` and
 * `docs/zerodb*.md` returns nothing. That capability gap is tracked as #1736.
 *
 * `ZeroDBModel.updateOne` now RE-READS the row immediately before the PUT and
 * aborts with VERSION_CONFLICT if its version moved since the read (#1659).
 * This narrows the window from a full read-to-PUT round trip down to the gap
 * between that re-read and the PUT landing: a concurrent writer that has
 * ALREADY committed is now surfaced instead of silently clobbered, and for a
 * `guardedMerge` the surfaced conflict triggers the retry, so the loser
 * re-merges onto the winner and both contributions survive — which is what the
 * measured ~10% of two-way losses previously destroyed.
 *
 * It is a NARROWING, and the distinction is load-bearing precisely because
 * believing a partial guard total is how the overclaim above happened:
 *
 *   - A writer whose entire cycle commits INSIDE the remaining re-read-to-PUT
 *     gap is still lost silently. The window is smaller, not gone.
 *   - It costs one extra read on every guarded write.
 *   - So the "What this means for a caller" rules above STILL HOLD unchanged:
 *     a surfaced conflict is trustworthy; the absence of one is NOT proof you
 *     were uncontended; do not build an "exactly one of N succeeds" invariant.
 *     For anything where a lost write is unacceptable, the data must still be
 *     reconstructible from an append-only source rather than resting on this
 *     guard. The narrowing improves the odds; it does not change the contract.
 *
 * Per-row application-level serialisation is correct within one process and
 * useless across the multiple instances this runs on, so it is not sufficient
 * alone.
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
 * Issue #1659: refuse a precondition that cannot be evaluated, instead of
 * skipping it.
 *
 * `typeof precondition === 'function'` guarded both helpers, so any truthy
 * NON-function silently disabled the precondition and let the write through
 * unchecked. All 19 real call sites pass plain arrow functions, so this was
 * latent — but a guard that quietly stops guarding when misconfigured is the
 * #1550 shape, and the cost of refusing is this function.
 *
 * `undefined`/`null` remain legitimate: both helpers document the precondition
 * as optional.
 *
 * @param {*} precondition
 * @throws {TypeError} when present but not callable
 */
function assertUsablePrecondition(precondition) {
  if (precondition === undefined || precondition === null) {
    return;
  }
  if (typeof precondition !== 'function') {
    throw new TypeError(
      `precondition must be a function when provided, received ${typeof precondition}. `
      + 'A non-callable precondition was previously IGNORED, performing the write unchecked.'
    );
  }
}

/**
 * Issue #1659: refuse an `async` precondition rather than mis-reporting it.
 *
 * A promise is always truthy, so an `async (row) => ...` precondition refused
 * EVERY transition with the uninformative message "[object Promise]" — the
 * caller's own code looked correct and the error named nothing. Both helpers
 * evaluate the precondition synchronously by design (it runs against an
 * already-read row and needs no I/O), so this names the real mistake.
 *
 * @param {*} refusal - whatever the precondition returned
 * @throws {TypeError} when it returned a thenable
 */
function assertNotThenable(refusal) {
  if (refusal && typeof refusal.then === 'function') {
    throw new TypeError(
      'precondition must be synchronous: it returned a Promise, which is always '
      + 'truthy and would refuse every attempt with "[object Promise]". Return a '
      + 'string to refuse or null to allow.'
    );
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

  // Issue #1659: `typeof precondition === 'function'` alone FAILED OPEN — a
  // truthy non-function (a string, an object, a bound-method typo) skipped the
  // precondition entirely and performed the transition unchecked, which is the
  // one thing a guard must never do silently. Refusing is two lines.
  assertUsablePrecondition(precondition);

  if (typeof precondition === 'function') {
    const refusal = precondition(current);
    // An `async` precondition returns a Promise, which is always truthy, so it
    // used to refuse EVERY transition with the message "[object Promise]"
    // (#1659). Refused explicitly instead, naming the actual mistake.
    assertNotThenable(refusal);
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
      // Issue #1550: `requireVersionGuard` states the INTENT independently of the
      // row's state. `expectedVersion: current.__v` is `undefined` on a row with
      // no version yet, which made updateOne skip the guard entirely and report
      // success while losing a concurrent write — so keying the fix off
      // expectedVersion alone would have left it inert on exactly its own target.
      { expectedVersion: current.__v, requireVersionGuard: true }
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
      // Lost the race, and detectably so. NOT "exactly one caller gets past
      // this point": #1659 measured ~10% of two-way races where NEITHER
      // caller reaches here and one write is lost silently. Reaching this
      // point is reliable evidence you lost; not reaching it is not evidence
      // you were uncontended.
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

/**
 * Issue #1361: a version-asserted read-modify-write WITH RETRY, for updates
 * that merge into existing data rather than flipping a status.
 *
 * ## Why `guardedTransition` above does not cover this
 *
 * That helper is for state machines: it refuses when the precondition no longer
 * holds, and refusing is the correct answer there — of N callers trying to
 * execute one SAFE conversion, exactly one SHOULD win and the rest genuinely
 * lost.
 *
 * Merging is the opposite. When two directors vote on the same board approval,
 * both votes are legitimate and both must survive. Refusing one of them is not
 * a correct outcome, it is just a politer bug. So the loser must re-read and
 * re-apply its change to the fresh state instead of being rejected.
 *
 * ## Why a retry is sound here and is not elsewhere
 *
 * A retry is only safe when re-applying the change to newer data is
 * meaningful. That holds for a keyed merge — "set this member's vote" is
 * idempotent and order-independent with respect to other members' votes — and
 * it does NOT hold for a blind delta like `total = total + n`, which is why
 * `EquityGrant.recordExercise` (#1261) derives its counter from the ledger
 * rather than retrying an increment.
 *
 * The caller therefore supplies `merge`, which receives the FRESHLY READ row
 * each attempt and returns the fields to write. It must recompute everything
 * it writes from that row — never close over a snapshot taken before the call.
 * That is the whole contract, and it is why the fields a caller derives
 * (vote tallies, flags) come out consistent with the array they summarise.
 *
 * ZeroDB has no compare-and-swap, so the version assertion rests on
 * `ZeroDBModel.updateOne`'s `expectedVersion` plus the write-identity token
 * added for #1264 — before that token, two writers that both read version N
 * both expected N+1 and both believed they had won, which made the assertion
 * useless for exactly this purpose.
 *
 * #1659: the token closes the POST-PUT half of that window only. A writer
 * whose entire read-merge-write cycle completes inside another writer's
 * in-flight window is erased by the stale PUT and is NOT detected, so the
 * retry never happens and both callers are told they succeeded. Measured at
 * ~10% of two-way races at ordinary network latency, with a conflict surfaced
 * in 0 of 360 trials. The full analysis is in the `guardedTransition`
 * docblock above under "The guarantee's actual limit (#1659)"; it applies
 * identically here, and for a MERGE the consequence is a legitimate vote or
 * entry disappearing rather than a transition being double-applied.
 *
 * @param {Object} params
 * @param {Object} params.model   - a ZeroDBModel-backed model
 * @param {Object} params.filter  - business-key filter identifying the row
 * @param {function(Object): (string|null)} [params.precondition]
 *        Given the freshly-read row, return null to allow or a message to
 *        refuse. Re-evaluated on every attempt, so a row finalized mid-retry
 *        is refused rather than written.
 * @param {function(Object): Object} params.merge
 *        Receives the fresh row; returns the fields to write.
 * @param {number} [params.maxAttempts]
 * @param {string} [params.notFoundMessage]
 * @returns {Promise<Object>} the row after the merge
 */
async function guardedMerge({
  model,
  filter,
  precondition,
  merge,
  maxAttempts = 5,
  notFoundMessage = 'Record not found'
}) {
  // #1659: same fail-open as guardedTransition — a truthy non-function
  // precondition silently skipped the check on every attempt.
  assertUsablePrecondition(precondition);

  let lastConflict = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    // Fresh read every attempt. On a retry this is the whole point: the
    // caller's `merge` must see the winner's write so it can merge onto it
    // rather than over it.
    const current = await model.findOne(filter);
    if (!current) {
      throw new Error(notFoundMessage);
    }

    if (typeof precondition === 'function') {
      const refusal = precondition(current);
      // #1659: see guardedTransition above — an async precondition would
      // otherwise refuse every attempt with "[object Promise]".
      assertNotThenable(refusal);
      if (refusal) {
        // A genuine precondition failure, not a race — do not retry it.
        throw new Error(refusal);
      }
    }

    try {
      const result = await model.updateOne(
        filter,
        { $set: merge(current) },
        // Issue #1550: `requireVersionGuard` states the INTENT independently of the
        // row's state. `expectedVersion: current.__v` is `undefined` on a row with
        // no version yet, which made updateOne skip the guard entirely and report
        // success while losing a concurrent write — so keying the fix off
        // expectedVersion alone would have left it inert on exactly its own target.
        { expectedVersion: current.__v, requireVersionGuard: true }
      );

      if (!result || result.modifiedCount === 0) {
        lastConflict = new TransitionConflictError(
          'The record changed concurrently'
        );
      } else {
        return model.findOne(filter);
      }
    } catch (err) {
      if (!err || err.code !== 'VERSION_CONFLICT') {
        throw err;
      }
      lastConflict = err;
    }
    // Lost this round: loop, re-read, re-merge onto the newer row.
  }

  // Exhausting the retries is reported, never swallowed. A caller told its
  // write succeeded when it did not is the failure this helper exists to
  // prevent, and that applies to the retry budget too.
  throw new TransitionConflictError(
    `Could not apply the update after ${maxAttempts} attempts because the `
    + 'record kept changing concurrently — retry the request',
    { attempts: maxAttempts, cause: lastConflict && lastConflict.message }
  );
}

module.exports = { guardedTransition, guardedMerge, TransitionConflictError };
