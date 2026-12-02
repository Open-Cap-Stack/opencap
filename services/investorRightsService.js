/**
 * InvestorRights Service
 *
 * Issue #92: Implement Investor Rights Tracking
 *
 * Business logic for managing investor rights including:
 * - Rights creation and validation
 * - Rights exercise workflow
 * - Conflict detection
 * - Expiration tracking
 * - Audit history management
 */

const databaseAdapter = require('./databaseAdapter');
// Issue #1060: service-layer ownership, shared rather than reimplemented. See
// the note in middleware/companyScope.js for why platform access is an
// explicit Symbol and an omitted scope throws.
const { isServiceScopeSatisfied, PLATFORM_SCOPE } = require('../middleware/companyScope');
const { v4: uuidv4 } = require('uuid');

// Valid right types
const VALID_RIGHT_TYPES = [
  'PRO_RATA',
  'INFORMATION_RIGHTS',
  'BOARD_SEAT',
  'OBSERVER_SEAT',
  'ANTI_DILUTION',
  'VETO_RIGHTS',
  'DRAG_ALONG',
  'TAG_ALONG',
  'PREEMPTIVE',
  'FIRST_REFUSAL',
  'CO_SALE',
  'REDEMPTION',
  'REGISTRATION'
];

// Valid statuses
const VALID_STATUSES = ['ACTIVE', 'EXPIRED', 'EXERCISED', 'WAIVED', 'PENDING', 'SUSPENDED'];

// Rights that can only be exercised once
const ONE_TIME_RIGHTS = ['BOARD_SEAT', 'OBSERVER_SEAT', 'REDEMPTION'];

// Non-exercisable statuses
const NON_EXERCISABLE_STATUSES = ['EXPIRED', 'EXERCISED', 'WAIVED', 'SUSPENDED'];

// Issue #973: statuses from which a right cannot be waived. Deliberately the
// same set as NON_EXERCISABLE_STATUSES and defined alongside it, because the
// two rules are the same rule: a right that has already been consumed,
// relinquished, expired or suspended has nothing left to act on. Waiving an
// already-EXERCISED right is the worst case — it rewrites the record of a
// transfer that has already legally occurred.
const NON_WAIVABLE_STATUSES = ['EXPIRED', 'EXERCISED', 'WAIVED', 'SUSPENDED'];

class InvestorRightsService {
  /**
   * Create a new investor right
   * @param {Object} rightData - The right data
   * @param {string} userId - ID of the user creating the right
   * @returns {Promise<Object>} The created right
   */
  async createRight(rightData, userId) {
    // Validate the data
    const validation = this.validateRightData(rightData);
    if (!validation.valid) {
      throw new Error(`Validation failed: ${validation.errors.map(e => e.message).join(', ')}`);
    }

    // Generate rightId if not provided
    if (!rightData.rightId) {
      rightData.rightId = `RIGHT-${uuidv4().substring(0, 8).toUpperCase()}`;
    }

    // Prepare the right data
    const newRight = {
      ...rightData,
      status: rightData.status || 'ACTIVE',
      effectiveDate: rightData.effectiveDate || new Date(),
      auditLog: [{
        action: 'CREATED',
        userId,
        timestamp: new Date(),
        changes: rightData
      }]
    };

    /**
     * Issue #1717: re-check immediately before the write, not once up front.
     *
     * THE BUG THIS NARROWS. `createRight` was check-then-act with the whole
     * of the data-preparation block sitting between the read and the write:
     *
     *     const conflicts = await this.checkConflicts(rightData);   // READ
     *     if (conflicts.length) throw ...;
     *     const newRight = { ...rightData, status, effectiveDate, auditLog };
     *     await databaseAdapter.create('InvestorRights', newRight);  // WRITE
     *
     * Two concurrent calls for the same company both read the same
     * pre-write state, both compute a total that fits, and BOTH land. The
     * invariant `checkConflicts` exists to enforce is precisely what breaks,
     * and neither caller is told anything is wrong.
     *
     * Measured against the three invariants it protects, at 1-4ms per hop:
     *
     *     PRO_RATA      38 of 40 trials stored 120% with both callers told OK
     *     BOARD_SEAT    3 seats assigned on a 2-seat board
     *     VETO_RIGHTS   two ALL_DECISIONS vetoes coexisting
     *
     * That is not the narrow window the report cautiously assumed; under real
     * latency it is the common case once two requests overlap at all.
     *
     * WHAT THIS DOES AND DOES NOT FIX — read this before trusting it.
     *
     * This is a NARROWING, not a fix, and it must not be described as one.
     * The window shrinks from "the read, plus all preparation, plus the
     * write" to "the gap between this final read and the create that follows
     * it". Two callers whose re-checks both land inside that remaining gap
     * will still both proceed.
     *
     * A real fix is NOT available in this repo:
     *
     *   - ZeroDB has no compare-and-swap and no conditional PUT, documented
     *     in three places already (services/zerodbService.js:817,
     *     models/base/ZeroDBModel.js:619 and :682). #1659 confirmed it by
     *     measurement: three independent harnesses lost writes through
     *     `guardedMerge` at ~10% under real latency, with 0 conflicts
     *     surfaced in 360 trials.
     *   - `guardedMerge` is the WRONG primitive here regardless. It protects
     *     ONE row against its own concurrent update. This invariant is an
     *     aggregate over N rows ("the sum must be <= 100"), which per-row
     *     optimistic locking does not address at all. Reaching for it would
     *     be #1568's mistake: right-looking primitive, inert plumbing.
     *   - An in-process lock is not a boundary. This runs on multiple
     *     Railway instances, so a per-companyId mutex would protect nothing
     *     while reading as though it did. #1659's thread recorded the same
     *     conclusion and it is not re-derived here.
     *
     * The only thing that closes this is a server-side constraint or a
     * conditional write on ZeroDB. Until that exists, this narrows the
     * window and says so.
     *
     * The re-check reads `newRight` rather than `rightData` so the row being
     * validated is the row being written — `status` defaults to ACTIVE here,
     * and ACTIVE is exactly what `checkConflicts` counts.
     *
     * WHY THE PRE-WRITE RE-CHECK IS NOT ENOUGH, MEASURED.
     *
     * The issue suggested re-checking immediately before the write as a cheap
     * partial mitigation. I implemented exactly that and measured it, and it
     * is worth recording that it does essentially NOTHING:
     *
     *     before the re-check   38 of 40 trials violated
     *     after  the re-check   39 of 40 trials violated
     *
     * The reason is structural, not a tuning problem. Both callers' reads
     * still complete before either write lands, because there is no work
     * between the final read and the create for the other caller's write to
     * land *during*. Moving a check closer to a write cannot help when
     * nothing separates them. Shipping it alone would have been a guard that
     * reads as protective and measures as inert — the #1550 failure mode.
     *
     * So the re-check stays (it is free, and it does catch a conflict
     * committed before this call started preparing) but it is NOT the
     * mechanism. The mechanism is below.
     */
    const conflicts = await this.checkConflicts(newRight);
    if (conflicts.length > 0) {
      throw new Error(`Right conflict detected: ${conflicts.map(c => c.message).join(', ')}`);
    }
    // Issue #1387: the rows this pre-write read saw are, by definition, the
    // state that existed BEFORE this call wrote. Anything conflicting that
    // appears after it is a racer. See `_resolveConflictWinner`.
    const preExistingIds = conflicts.existingRightIds;

    const result = await databaseAdapter.create('InvestorRights', newRight);

    /**
     * Issue #1717: write, then VERIFY, and withdraw if we lost.
     *
     * This is the only shape that works without compare-and-swap, and it is
     * the same read-after-write pattern `ZeroDBModel.updateOne` already uses
     * for its `__wtok` write-identity check (#1264): you cannot ask the store
     * "write only if X", but you CAN write, read back what is actually there,
     * and act on the truth.
     *
     * After our row is committed it is visible to everyone, so a re-read now
     * sees every competing write that has landed — including ones that were
     * in flight during our check and could not possibly have been seen then.
     * If the invariant is violated at this point, at least two rows are
     * responsible and they must agree, without talking to each other, on
     * which of them withdraws.
     *
     * THE TIE-BREAK MUST BE DETERMINISTIC AND TOTAL, and that is the subtle
     * part. "Whoever notices, backs out" makes BOTH withdraw — the
     * availability bug, strictly worse than the original, since two valid
     * grants become zero. Instead every participant computes the same answer
     * from data all of them can see: the surviving row is the one with the
     * lowest `rightId`, which is a UUID-derived string assigned before the
     * write and unique per call. Each caller withdraws only if its own id is
     * not the winner, so exactly one survives regardless of who observes
     * what, and no coordination is needed.
     *
     * Ordering on `rightId` rather than a timestamp is deliberate: two rows
     * created in the same millisecond compare equal on a timestamp, which
     * re-opens the tie, and `effectiveDate` is caller-supplied so it is not
     * trustworthy for this at all.
     *
     * HONEST LIMITS, stated rather than implied away:
     *
     *   - The withdrawal is itself a write and can fail. A failed withdrawal
     *     is logged and the error is still raised to the caller, so the
     *     caller is never told a right exists that we tried to remove. It
     *     can leave a violating row behind for an admin to reconcile — worse
     *     than a clean refusal, better than silently telling both callers
     *     they succeeded, which is the current behaviour.
     *   - This does NOT make the operation atomic. It makes it
     *     self-correcting, which is the best available without a server-side
     *     constraint or conditional write on ZeroDB.
     *
     * WHY THE WINNER WITHDRAWS THE LOSERS, RATHER THAN EACH LOSER ITSELF.
     *
     * My first implementation had each caller withdraw its OWN row when it
     * saw it had lost. That is the obvious design and it is WRONG, which the
     * measurement caught: 7 violations in 200 trials survived it. The trace
     * shows exactly why:
     *
     *     A  create  RIGHT-966F61FF
     *     A  verify  -> [RIGHT-966F61FF]           <- B's write has not landed
     *     B  create  RIGHT-1FAEF3B3
     *     B  verify  -> [RIGHT-966F61FF, RIGHT-1FAEF3B3]
     *
     * A's verify ran in the gap before B's row existed, so A saw no conflict
     * and returned. B saw the conflict, computed the winner as the lowest
     * rightId — `RIGHT-1FAEF3B3`, itself — and correctly kept its own row.
     * Nobody withdrew anything, and both survived.
     *
     * The loser cannot be relied on to act, because the loser is precisely
     * the caller that may have finished before the conflict became visible.
     * The WINNER is the one participant guaranteed to observe the full
     * conflict, because it is still running when the later write lands. So
     * the winner withdraws the losing rows, and a caller that loses also
     * withdraws its own (belt and braces: whichever observes it, it gets
     * done, and `delete` by `rightId` is idempotent so a double withdrawal
     * is harmless).
     *
     * This is the general lesson for this shape: in a write-then-verify
     * scheme the acting party must be the one that can SEE the conflict, not
     * the one that caused it.
     */
    const postWriteConflicts = await this.checkConflicts(newRight);
    if (postWriteConflicts.length > 0) {
      const { winner, losers } = await this._resolveConflictWinner(newRight, preExistingIds);

      if (winner !== newRight.rightId) {
        // We lost: withdraw our own row and tell the caller it did not take.
        await this._withdrawRight(newRight, postWriteConflicts);
        throw new Error(
          `Right conflict detected: ${postWriteConflicts.map(c => c.message).join(', ')}`
        );
      }

      // We won. The losers may already have returned successfully without
      // ever seeing the conflict, so we cannot leave the withdrawal to them.
      for (const loser of losers) {
        await this._withdrawRight(loser, postWriteConflicts);
      }
    }

    return result;
  }

  /**
   * Issue #1717: decide, without coordination, which of several conflicting
   * rows survives.
   *
   * Every racing caller runs this against the same committed state and must
   * reach the same answer, so the rule is a total order over data all of them
   * can see: the lowest `rightId` among the ACTIVE rows of this type for this
   * company wins.
   *
   * Falls back to our own id when the re-read returns nothing usable, so a
   * transient empty read cannot cause a spurious self-withdrawal — losing a
   * valid grant is worse than briefly keeping a conflicting one.
   *
   * Returns the losers as well as the winner, because the winner has to
   * withdraw them: a loser that finished before the conflict became visible
   * will never act on its own. See the reasoning in `createRight`.
   *
   * Rows that predate this race are NOT losers. Only rows written during it
   * are candidates for withdrawal, identified by `effectiveDate` at or after
   * our own — deleting a long-standing right because a new one conflicts
   * with it would be far worse than the bug being fixed. When ours is the
   * lowest id and every other row is older, there is nothing to withdraw and
   * the conflict is a genuine pre-existing one, which the pre-write check
   * already refused.
   *
   * Issue #1387: "predates this race" is decided by WHAT WE SAW, not by the
   * clock. The rule used to be "`effectiveDate` at or after our own", which
   * made the outcome depend on whether two callers' `new Date()` happened to
   * land in the same millisecond. Measured with the two racers' dates forced
   * 1ms apart (the earlier one losing, having finished before the later one
   * wrote): 12 of 300 trials stored 120% pro-rata, because the winner judged
   * the earlier loser "pre-existing" and left it in place. Two requests on two
   * Railway instances are essentially never in the same millisecond, and
   * `effectiveDate` is caller-supplied (a backdated grant is always "older"),
   * so this was the production behaviour, not a test artefact — the suite
   * only saw it when CPU load pushed the two `new Date()` calls across a
   * millisecond boundary, which is why it read as a flake.
   *
   * So the caller passes the ids its pre-write `checkConflicts` read. That
   * read happened before our write, and a row in it already coexisted with
   * our grant without conflict (or the pre-write check would have refused),
   * so it is pre-existing state and is never withdrawn. Every other row is a
   * racer. Without that set (e.g. `checkConflicts` stubbed out) the old
   * timestamp rule is kept as the fallback.
   *
   * @param {Object} newRight - the row this call just wrote
   * @param {Set<string>} [preExistingIds] - rightIds the pre-write read saw
   * @returns {Promise<{winner: string, losers: Object[]}>}
   */
  async _resolveConflictWinner(newRight, preExistingIds) {
    const current = await databaseAdapter.find('InvestorRights', {
      companyId: newRight.companyId,
      rightType: newRight.rightType,
      status: 'ACTIVE'
    }, {}) || [];

    const usable = current.filter(
      r => typeof r.rightId === 'string' && r.rightId !== ''
    );

    if (usable.length === 0) return { winner: newRight.rightId, losers: [] };

    if (preExistingIds instanceof Set) {
      // Issue #2155: the winner is chosen among the RACERS only. A
      // pre-existing row already coexisted validly with this grant, so it is
      // not a party to the conflict; letting it "win" on a lower rightId made
      // every racer withdraw — two overlapping concurrent grants became zero
      // whenever an unrelated older row of the type sorted first.
      const racers = usable.filter(r => !preExistingIds.has(r.rightId));
      if (!racers.some(r => r.rightId === newRight.rightId)) {
        // Our own row not visible yet: never self-withdraw on a partial read.
        return { winner: newRight.rightId, losers: [] };
      }
      const racerWinner = racers.map(r => r.rightId).sort()[0];
      return {
        winner: racerWinner,
        losers: racers.filter(r => r.rightId !== racerWinner)
      };
    }

    const winner = usable.map(r => r.rightId).sort()[0];

    const ourTime = new Date(newRight.effectiveDate).getTime();
    const losers = usable.filter((r) => {
      if (r.rightId === winner) return false;
      const theirTime = new Date(r.effectiveDate).getTime();
      // Concurrent with us, or newer. An older row is pre-existing state,
      // not a racer, and must never be withdrawn.
      return Number.isFinite(theirTime) && Number.isFinite(ourTime)
        ? theirTime >= ourTime
        : false;
    });

    return { winner, losers };
  }

  /**
   * Issue #1717: remove a row this call wrote and then found it should not
   * have, leaving no trace that would count toward the invariant.
   *
   * A failure here is reported, never swallowed: the caller still receives
   * the conflict error, so it is never told the right was created. The row
   * may survive for an admin to reconcile, which is why this logs loudly
   * rather than returning quietly.
   *
   * @param {Object} newRight - the row to withdraw
   * @param {Array} conflicts - what made it invalid, for the log
   */
  async _withdrawRight(newRight, conflicts) {
    try {
      await databaseAdapter.delete('InvestorRights', { rightId: newRight.rightId });
    } catch (error) {
      console.error(
        `[#1717] Failed to withdraw conflicting investor right ${newRight.rightId} ` +
        `for company ${newRight.companyId} (${newRight.rightType}): ${error.message}. ` +
        `Conflicts: ${conflicts.map(c => c.type).join(', ')}. ` +
        'The row may still be present and violating the invariant; ' +
        'it needs manual reconciliation.'
      );
    }
  }

  /**
   * Update an existing investor right
   * @param {string} id - The right ID
   * @param {Object} updateData - The update data
   * @param {string} userId - ID of the user performing the update
   * @returns {Promise<Object>} The updated right
   */
  async updateRight(id, updateData, userId, companyScope) {
    // Find the existing right
    const existingRight = await databaseAdapter.findById('InvestorRights', id);
    if (!existingRight) {
      throw new Error('Investor right not found');
    }

    // Issue #1060: this took (id, updateData, userId) with no company anywhere
    // in the signature and mutated whatever findById returned. The wired
    // controller pre-scopes via resolveOwnedRight (#941), so the one route was
    // safe — but the service is the enforcement point, and any other caller (a
    // script, another service, an MCP tool, a future route) bypassed it
    // entirely. That is #973's own stated lesson, applied here to the siblings
    // in the file #973 already touched.
    if (!isServiceScopeSatisfied(existingRight, companyScope, { what: 'investor right' })) {
      // Same message as genuinely-missing, so rightIds cannot be enumerated.
      throw new Error('Investor right not found');
    }

    // Prepare audit entry
    const auditEntry = {
      action: 'UPDATED',
      userId,
      timestamp: new Date(),
      previousValues: {
        status: existingRight.status,
        terms: existingRight.terms
      },
      newValues: updateData
    };

    // Prepare update with audit log
    const update = {
      ...updateData,
      $push: { auditLog: auditEntry }
    };

    // For non-MongoDB adapter, we need to handle differently
    const finalUpdate = {
      ...updateData,
      auditLog: [...(existingRight.auditLog || []), auditEntry]
    };

    const result = await databaseAdapter.findByIdAndUpdate(
      'InvestorRights',
      id,
      finalUpdate,
      { new: true }
    );

    return result;
  }

  /**
   * Exercise a right
   * @param {string} id - The right ID
   * @param {Object} exerciseData - Exercise details
   * @param {string} userId - ID of the user exercising the right
   * @returns {Promise<Object>} The updated right
   */
  async exerciseRight(id, exerciseData, userId, companyScope) {
    // Find the right
    const right = await databaseAdapter.findById('InvestorRights', id);
    if (!right) {
      throw new Error('Investor right not found');
    }

    // Issue #1060: ownership enforced here, not only in the controller — see
    // updateRight above. Checked BEFORE the status/expiry guards below, so a
    // foreign caller cannot learn a right's status from the error it gets.
    if (!isServiceScopeSatisfied(right, companyScope, { what: 'investor right' })) {
      throw new Error('Investor right not found');
    }

    // Check if can be exercised
    if (NON_EXERCISABLE_STATUSES.includes(right.status)) {
      throw new Error(`Right cannot be exercised - current status: ${right.status}`);
    }

    // Check expiration
    if (right.expirationDate && new Date() > new Date(right.expirationDate)) {
      throw new Error('Right has expired and cannot be exercised');
    }

    // Prepare exercise history entry
    const exerciseEntry = {
      ...exerciseData,
      exerciseDate: exerciseData.exerciseDate || new Date(),
      exercisedBy: userId,
      timestamp: new Date()
    };

    // Determine new status
    const isOneTimeRight = ONE_TIME_RIGHTS.includes(right.rightType);
    const newStatus = isOneTimeRight ? 'EXERCISED' : right.status;

    // Prepare audit entry
    const auditEntry = {
      action: 'EXERCISED',
      userId,
      timestamp: new Date(),
      changes: exerciseData
    };

    // Update the right
    const update = {
      status: newStatus,
      exerciseHistory: [...(right.exerciseHistory || []), exerciseEntry],
      auditLog: [...(right.auditLog || []), auditEntry]
    };

    const result = await databaseAdapter.findByIdAndUpdate(
      'InvestorRights',
      id,
      update,
      { new: true }
    );

    return result;
  }

  /**
   * Waive a right
   * @param {string} id - The right ID
   * @param {Object} waiveData - Waive details (reason, documentReference)
   * @param {string} userId - ID of the user waiving the right
   * @returns {Promise<Object>} The updated right
   */
  async waiveRight(id, waiveData, userId, companyScope) {
    // Find the right
    const right = await databaseAdapter.findById('InvestorRights', id);
    if (!right) {
      throw new Error('Investor right not found');
    }

    // Issue #1060: #973 added the STATUS guard below to this function with the
    // reasoning that the service is the enforcement point — and left the
    // OWNERSHIP check to the controller alone. Same function, same argument,
    // now applied to tenancy too. Ordered before the status guard so a foreign
    // caller cannot learn a right's status from the error it gets.
    if (!isServiceScopeSatisfied(right, companyScope, { what: 'investor right' })) {
      throw new Error('Investor right not found');
    }

    // Issue #973: this had NO status guard, while its sibling exerciseRight
    // has had both of these checks since it was written. So an already-
    // EXERCISED right could be waived afterwards, and an expired right could
    // be waived when there was nothing left to waive.
    //
    // The checks live HERE rather than only in the controller because the
    // service is the enforcement point: #941 added controller-level guards,
    // but any other caller of waiveRight() — another service, a script, a
    // future route — bypassed them entirely. That is exactly why #973 was
    // re-opened after being closed alongside #941.
    if (NON_WAIVABLE_STATUSES.includes(right.status)) {
      throw new Error(`Right cannot be waived - current status: ${right.status}`);
    }

    // Check expiration
    if (right.expirationDate && new Date() > new Date(right.expirationDate)) {
      throw new Error('Right has expired and cannot be waived');
    }

    // Prepare audit entry
    const auditEntry = {
      action: 'WAIVED',
      userId,
      timestamp: new Date(),
      previousValues: { status: right.status },
      newValues: { status: 'WAIVED' },
      reason: waiveData.reason
    };

    // Update the right
    const update = {
      status: 'WAIVED',
      waiveDetails: {
        ...waiveData,
        waivedBy: userId,
        waivedAt: new Date()
      },
      auditLog: [...(right.auditLog || []), auditEntry]
    };

    const result = await databaseAdapter.findByIdAndUpdate(
      'InvestorRights',
      id,
      update,
      { new: true }
    );

    return result;
  }

  /**
   * Find rights expiring within a specified number of days
   * @param {number} days - Number of days to look ahead (default 30)
   * @param {string} companyId - Optional company ID filter
   * @returns {Promise<Array>} Array of expiring rights
   */
  async findExpiringRights(days = 30, companyId = null) {
    const now = new Date();
    const futureDate = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

    const query = {
      status: 'ACTIVE',
      expirationDate: {
        $gte: now,
        $lte: futureDate
      }
    };

    if (companyId) {
      query.companyId = companyId;
    }

    const result = await databaseAdapter.find('InvestorRights', query, {
      sort: { expirationDate: 1 }
    });

    return result;
  }

  /**
   * Check for conflicts with existing rights
   * @param {Object} newRight - The new right to check
   * @returns {Promise<Array>} Array of conflicts found
   */
  async checkConflicts(newRight) {
    const conflicts = [];
    const { companyId, rightType, terms, investorId } = newRight;

    // Find existing active rights of the same type for this company
    const readRights = await databaseAdapter.find('InvestorRights', {
      companyId,
      rightType,
      status: 'ACTIVE'
    }, {}) || [];

    // Issue #2155: the question is whether `newRight` conflicts with OTHER
    // rows. After `createRight` has written it, this read returns the new row
    // too, and comparing a grant with itself always "conflicts" for a scoped
    // veto (same vetoScope) and for a board seat that fills the last seat
    // (its own seats counted twice). That phantom conflict sent a lone,
    // valid grant into race resolution, where it withdrew itself whenever an
    // unrelated older row had a lower rightId. Exclude it by rightId; a
    // dry-run check (no rightId yet) is unaffected.
    const existingRights = Array.isArray(readRights) && newRight.rightId
      ? readRights.filter(r => !(r && r.rightId === newRight.rightId))
      : readRights;
    if (readRights.queryFailed && existingRights !== readRights) {
      Object.defineProperty(existingRights, 'queryFailed', { value: true, enumerable: false });
    }

    // Issue #1387: expose what this read saw, so `createRight` can tell
    // pre-existing rows from racers without consulting the clock. Hidden, so
    // the result still serialises (and compares) as a plain conflict list.
    // Not exposed for a read databaseAdapter marked as FAILED: its empty list
    // is not evidence that nothing existed, and treating it as such would let
    // a winner withdraw long-standing rows as "racers".
    if (Array.isArray(existingRights) && !existingRights.queryFailed) {
      Object.defineProperty(conflicts, 'existingRightIds', {
        value: new Set(existingRights.map(r => r && r.rightId).filter(Boolean)),
        enumerable: false
      });
    }

    // Exclude the same investor's rights when updating
    const otherInvestorRights = (existingRights || []).filter(r => r.investorId !== investorId);

    // Check for board seat conflicts
    if (rightType === 'BOARD_SEAT' && existingRights.length > 0) {
      let totalSeats = 0;
      let assignedSeats = 0;

      existingRights.forEach(r => {
        if (r.terms?.totalSeats) totalSeats = Math.max(totalSeats, r.terms.totalSeats);
        if (r.terms?.assignedSeats) assignedSeats += r.terms.assignedSeats;
      });

      // Issue #2155: the seats this grant asks for count too. Checking only
      // "already full" let 2 + 2 seats onto a 3-seat board; that was refused
      // only by accident, when the post-write re-check counted the new row
      // against itself AND an older row happened to sort lower by rightId.
      const requestedSeats = Number(terms?.assignedSeats) || 0;

      // If trying to add a new board seat and all are assigned
      if (assignedSeats >= totalSeats && totalSeats > 0) {
        conflicts.push({
          type: 'BOARD_SEAT_LIMIT',
          message: 'All board seats are already assigned',
          existingRights: existingRights.map(r => r.rightId)
        });
      } else if (totalSeats > 0 && requestedSeats > 0 && assignedSeats + requestedSeats > totalSeats) {
        conflicts.push({
          type: 'BOARD_SEAT_LIMIT',
          message: `Board seat grant would exceed total seats (${assignedSeats + requestedSeats} of ${totalSeats})`,
          existingRights: existingRights.map(r => r.rightId)
        });
      }
    }

    // Check for veto rights conflicts
    if (rightType === 'VETO_RIGHTS' && terms?.vetoScope && existingRights.length > 0) {
      const overlappingVeto = existingRights.find(r =>
        r.terms?.vetoScope === terms.vetoScope ||
        r.terms?.vetoScope === 'ALL_DECISIONS' ||
        terms.vetoScope === 'ALL_DECISIONS'
      );

      if (overlappingVeto) {
        conflicts.push({
          type: 'VETO_OVERLAP',
          message: 'Veto rights overlap with existing rights',
          existingRight: overlappingVeto.rightId
        });
      }
    }

    // Check for pro-rata percentage exceeding 100%
    if (rightType === 'PRO_RATA' && terms?.percentage) {
      const totalPercentage = otherInvestorRights.reduce((sum, r) => {
        return sum + (r.terms?.percentage || 0);
      }, terms.percentage);

      if (totalPercentage > 100) {
        conflicts.push({
          type: 'PRO_RATA_EXCEEDS_100',
          message: `Total pro-rata percentage would exceed 100% (${totalPercentage}%)`,
          totalPercentage
        });
      }
    }

    return conflicts;
  }

  /**
   * Get rights by investor
   * @param {string} investorId - The investor ID
   * @param {Object} options - Filter options (status, companyId)
   * @returns {Promise<Array>} Array of rights
   */
  async getRightsByInvestor(investorId, options = {}) {
    const query = { investorId };

    if (options.status) query.status = options.status;
    if (options.companyId) query.companyId = options.companyId;

    const result = await databaseAdapter.find('InvestorRights', query, {
      sort: { createdAt: -1 }
    });

    return result;
  }

  /**
   * Get rights by share class
   * @param {string} shareClassId - The share class ID
   * @param {Object} options - Filter options
   * @returns {Promise<Array>} Array of rights
   */
  async getRightsByShareClass(shareClassId, options = {}) {
    const query = { shareClassId };

    if (options.status) query.status = options.status;

    const result = await databaseAdapter.find('InvestorRights', query, {
      sort: { createdAt: -1 }
    });

    return result;
  }

  /**
   * Get audit history for a right
   * @param {string} id - The right ID
   * @returns {Promise<Array>} Audit history
   */
  async getAuditHistory(id) {
    const right = await databaseAdapter.findById('InvestorRights', id);
    if (!right) {
      throw new Error('Investor right not found');
    }

    return right.auditLog || [];
  }

  /**
   * Generate a rights summary report for a company
   * @param {string} companyId - The company ID
   * @returns {Promise<Object>} Summary report
   */
  async generateRightsReport(companyId) {
    const rights = await databaseAdapter.find('InvestorRights', { companyId }, {});

    // Group by type
    const byType = {};
    VALID_RIGHT_TYPES.forEach(type => {
      byType[type] = rights.filter(r => r.rightType === type).length;
    });

    // Group by status
    const byStatus = {};
    VALID_STATUSES.forEach(status => {
      byStatus[status] = rights.filter(r => r.status === status).length;
    });

    // Group by investor
    const byInvestor = {};
    rights.forEach(r => {
      if (!byInvestor[r.investorId]) {
        byInvestor[r.investorId] = [];
      }
      byInvestor[r.investorId].push(r.rightType);
    });

    // Find expiring rights (next 30 days)
    const now = new Date();
    const thirtyDaysFromNow = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const expiringSoon = rights.filter(r =>
      r.status === 'ACTIVE' &&
      r.expirationDate &&
      new Date(r.expirationDate) <= thirtyDaysFromNow &&
      new Date(r.expirationDate) > now
    );

    return {
      companyId,
      totalRights: rights.length,
      byType,
      byStatus,
      byInvestor,
      expiringSoon: expiringSoon.length,
      generatedAt: new Date()
    };
  }

  /**
   * Validate right data
   * @param {Object} data - The data to validate
   * @returns {Object} Validation result { valid: boolean, errors: Array }
   */
  validateRightData(data) {
    const errors = [];

    // Required fields
    if (!data.investorId) {
      errors.push({ field: 'investorId', message: 'Investor ID is required' });
    }
    if (!data.companyId) {
      errors.push({ field: 'companyId', message: 'Company ID is required' });
    }
    if (!data.rightType) {
      errors.push({ field: 'rightType', message: 'Right type is required' });
    }

    // Validate rightType enum
    if (data.rightType && !VALID_RIGHT_TYPES.includes(data.rightType)) {
      errors.push({
        field: 'rightType',
        message: `Invalid right type. Must be one of: ${VALID_RIGHT_TYPES.join(', ')}`
      });
    }

    // Validate status if provided
    if (data.status && !VALID_STATUSES.includes(data.status)) {
      errors.push({
        field: 'status',
        message: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}`
      });
    }

    // Validate expiration date if provided
    if (data.expirationDate) {
      const expDate = new Date(data.expirationDate);
      if (isNaN(expDate.getTime())) {
        errors.push({ field: 'expirationDate', message: 'Invalid expiration date format' });
      }
    }

    // Validate terms based on right type
    if (data.rightType === 'PRO_RATA' && data.terms?.percentage) {
      if (data.terms.percentage < 0 || data.terms.percentage > 100) {
        errors.push({ field: 'terms.percentage', message: 'Pro-rata percentage must be between 0 and 100' });
      }
    }

    return {
      valid: errors.length === 0,
      errors
    };
  }
}

const instance = new InvestorRightsService();

// Issue #1060: convenience re-export. Controllers should import PLATFORM_SCOPE
// from middleware/companyScope — see the note in riskAssessmentService.
instance.PLATFORM_SCOPE = PLATFORM_SCOPE;

module.exports = instance;
