/**
 * TenderOffer Service
 * Issue #105: Implement Tender Offer System (Basic)
 *
 * Business logic for tender offer management including:
 * - Offer lifecycle (create, publish, close, settle, cancel)
 * - Submission handling
 * - Prorata allocation for oversubscribed offers
 */

const databaseAdapter = require('./databaseAdapter');
const { v4: uuidv4 } = require('uuid');
const { numericField } = require('../utils/numericField');

/**
 * Issue #969: resolve the key a TenderSubmission row can actually be written by.
 *
 * This service talks to `databaseAdapter`, not to a ZeroDBModel, so it gets
 * none of the `_id` machinery the models have — and it was written as though it
 * did. `databaseAdapter.find` flattens a row as `{ ...row_data, row_id }` and
 * never synthesises an `_id`, and these rows are created through
 * `databaseAdapter.create` rather than `ZeroDBModel.create` (the only thing in
 * the codebase that generates an `_id`). So `submission._id` was `undefined`
 * for every real submission that has ever existed.
 *
 * That did not fail softly. `databaseAdapter.findByIdAndUpdate` carries an
 * explicit falsy-id guard added for #818 —
 *
 *     if (!id) throw new Error(`findByIdAndUpdate called with no id ...`)
 *
 * — because an undefined id used to match (and overwrite) every row in a table.
 * The guard is correct; it meant `closeTenderOffer`, `settleOffer` and
 * `cancelTenderOffer` threw synchronously on their FIRST submission, inside a
 * `for` loop with no per-iteration try/catch. A tender offer with any
 * submission at all could not be closed, settled or cancelled.
 *
 * Preference order mirrors `databaseAdapter._resolveById`: `row_id` is the real
 * storage key and resolves in one hop; `submissionId` is the business key,
 * already mapped in `_businessIdField` (`TenderSubmission -> submissionId`), so
 * a row reachable only by that still resolves. `_id` is tried last rather than
 * dropped, so a row that genuinely carries one is not regressed.
 *
 * @param {Object} submission - a submission row as returned by databaseAdapter
 * @returns {string|null} a key the adapter can resolve, or null
 */
const submissionWriteKey = (submission) =>
  submission?.row_id || submission?.submissionId || submission?._id || null;

/**
 * Issue #974: recompute `totalSharesTendered` from the live submission rows.
 *
 * `submitTender` and `withdrawSubmission` each wrote an ABSOLUTE value derived
 * from an offer snapshot read at the top of the function:
 *
 *     totalSharesTendered: (offer.totalSharesTendered || 0) + sharesOffered
 *
 * Two concurrent submissions both read the same base, both computed
 * `base + their own shares`, and whichever write landed second overwrote the
 * first — the other submission's shares silently vanished from the running
 * total even though both TenderSubmission rows were created successfully. A
 * withdrawal racing a submission drifts the same way in the other direction.
 *
 * ZeroDB offers no atomic increment and no compare-and-swap: `updateRows` is a
 * read-then-PUT of the whole row (services/zerodbService.js), so `$inc` is not
 * available to us and an optimistic-lock retry would still be
 * read-modify-write at the storage layer. The durable fix is therefore to stop
 * maintaining a denormalised counter by delta at all and DERIVE it, which is
 * what the authoritative paths already do: `closeTenderOffer` recomputes
 * `totalOffered` from a fresh `find('TenderSubmission', ...)` rather than
 * trusting this field, which is why the financial outcome of an offer was never
 * affected by the race — only the interim figure admins read to judge
 * oversubscription before closing.
 *
 * Deriving is idempotent, so a late or duplicated write cannot corrupt it, and
 * it self-heals data already drifted by the bug. `Math.max(0, ...)` guards the
 * case where the stored counter and the rows already disagree.
 *
 * Counts the same statuses `submitTender`'s duplicate check treats as live, so
 * a withdrawn or rejected submission stops contributing.
 *
 * @param {string} offerId
 * @returns {Promise<number>} shares tendered across all live submissions
 */
const recountSharesTendered = async (offerId) => {
  const live = await databaseAdapter.find('TenderSubmission', { offerId });
  const DEAD_STATUSES = new Set(['withdrawn', 'rejected']);
  const total = (live || [])
    .filter((s) => s && s.offerId === offerId && !DEAD_STATUSES.has(s.status))
    .reduce((sum, s) => sum + (Number(s.sharesOffered) || 0), 0);
  return Math.max(0, total);
};

class TenderOfferService {
  /**
   * Create a new tender offer
   * @param {Object} offerData - Tender offer data
   * @returns {Object} Created tender offer
   */
  async createTenderOffer(offerData) {
    // Validate required fields
    if (!offerData.companyId) {
      throw new Error('companyId is required');
    }
    if (!offerData.name) {
      throw new Error('name is required');
    }
    if (offerData.pricePerShare === undefined || offerData.pricePerShare === null) {
      throw new Error('pricePerShare is required');
    }
    if (offerData.totalBudget === undefined || offerData.totalBudget === null) {
      throw new Error('totalBudget is required');
    }

    const offer = {
      ...offerData,
      offerId: offerData.offerId || `TO-${uuidv4().slice(0, 8).toUpperCase()}`,
      status: 'draft',
      totalSharesTendered: 0,
      totalSharesAccepted: 0,
      totalPayoutAmount: 0,
      isOversubscribed: false
    };

    return await databaseAdapter.create('TenderOffer', offer);
  }

  /**
   * Get a tender offer by ID
   * @param {string} id - Tender offer ID
   * @returns {Object} Tender offer
   */
  async getTenderOffer(id) {
    const offer = await databaseAdapter.findById('TenderOffer', id);
    if (!offer) {
      throw new Error('Tender offer not found');
    }
    return offer;
  }

  /**
   * Get tender offers with optional filters
   * @param {Object} filters - Query filters
   * @returns {Array} Array of tender offers
   */
  async getTenderOffers(filters = {}) {
    return await databaseAdapter.find('TenderOffer', filters);
  }

  /**
   * Publish a tender offer (change status from draft to open)
   * @param {string} id - Tender offer ID
   * @returns {Object} Published tender offer
   */
  async publishTenderOffer(id) {
    const offer = await databaseAdapter.findById('TenderOffer', id);
    if (!offer) {
      throw new Error('Tender offer not found');
    }

    if (offer.status !== 'draft') {
      throw new Error('Can only publish offers in draft status');
    }

    // Issue #969: `databaseAdapter.findByIdAndUpdate` ignores `options` and
    // returns `{ modified_count, matched_count }`, so returning it directly
    // handed the caller a count object instead of the published offer — the
    // same defect as the close/settle/cancel paths, just without the crash.
    const publishedFields = {
      status: 'open',
      publishedAt: new Date()
    };
    await databaseAdapter.findByIdAndUpdate('TenderOffer', id, publishedFields);
    return { ...offer, ...publishedFields };
  }

  /**
   * Submit shares to a tender offer
   * @param {Object} submissionData - Submission data
   * @returns {Object} Created submission
   */
  async submitTender(submissionData) {
    const { offerId, stakeholderId, sharesOffered, shareClass } = submissionData;

    // Get the offer
    const offer = await databaseAdapter.findById('TenderOffer', offerId);
    if (!offer) {
      throw new Error('Tender offer not found');
    }

    // Check offer is open
    if (offer.status !== 'open') {
      throw new Error('Tender offer is not open for submissions');
    }

    // Check if within date range
    const now = new Date();
    if (offer.startDate && now < new Date(offer.startDate)) {
      throw new Error('Tender offer has not started yet');
    }
    if (offer.endDate && now > new Date(offer.endDate)) {
      throw new Error('Tender offer has ended');
    }

    // Check for existing submission
    const existingSubmission = await databaseAdapter.findOne('TenderSubmission', {
      offerId,
      stakeholderId,
      status: { $nin: ['withdrawn', 'rejected'] }
    });
    if (existingSubmission) {
      throw new Error('Stakeholder already submitted to this offer');
    }

    // Validate share limits
    if (offer.minShares && sharesOffered < offer.minShares) {
      throw new Error('Shares offered below minimum');
    }
    if (offer.maxShares && sharesOffered > offer.maxShares) {
      throw new Error('Shares offered above maximum');
    }

    // Create the submission
    const submission = {
      submissionId: `TS-${uuidv4().slice(0, 8).toUpperCase()}`,
      offerId,
      stakeholderId,
      sharesOffered,
      pricePerShare: offer.pricePerShare,
      shareClass: shareClass || (offer.shareClasses && offer.shareClasses[0]),
      status: 'pending',
      sharesAccepted: 0,
      payoutAmount: 0,
      submittedAt: new Date(),
      eligibilityVerified: false
    };

    const createdSubmission = await databaseAdapter.create('TenderSubmission', submission);

    // Update total shares tendered on the offer.
    //
    // Issue #974: was `(offer.totalSharesTendered || 0) + sharesOffered`, where
    // `offer` is the snapshot read at the TOP of this function — before the
    // duplicate check, the limit validation and the create above. Two
    // concurrent submissions both read the same base and both wrote
    // `base + their own shares`, so the second write erased the first
    // submission's contribution while both submission rows persisted.
    // Derived from the live rows instead; see recountSharesTendered.
    await databaseAdapter.findByIdAndUpdate(
      'TenderOffer',
      offerId,
      {
        totalSharesTendered: await recountSharesTendered(offerId)
      }
    );

    return createdSubmission;
  }

  /**
   * Withdraw a tender submission
   * @param {string} submissionId - Submission ID
   * @returns {Object} Withdrawn submission
   */
  async withdrawSubmission(submissionId) {
    const submission = await databaseAdapter.findById('TenderSubmission', submissionId);
    if (!submission) {
      throw new Error('Submission not found');
    }

    if (submission.status !== 'pending') {
      throw new Error('Can only withdraw pending submissions');
    }

    // Get the offer to check if it's still open
    const offer = await databaseAdapter.findById('TenderOffer', submission.offerId);
    if (!offer) {
      throw new Error('Tender offer not found');
    }

    if (offer.status === 'closed' || offer.status === 'settled') {
      throw new Error('Cannot withdraw from closed offer');
    }

    // Update submission status.
    // Issue #969: key off the resolved row rather than the caller's raw
    // parameter, so a caller who passed a business id still writes the right
    // row — consistent with the close/settle/cancel paths.
    const withdrawnFields = {
      status: 'withdrawn',
      withdrawnAt: new Date()
    };
    await databaseAdapter.findByIdAndUpdate(
      'TenderSubmission',
      submissionWriteKey(submission) || submissionId,
      withdrawnFields
    );

    // Update total shares tendered on the offer.
    //
    // Issue #974: was `Math.max(0, (offer.totalSharesTendered || 0) -
    // submission.sharesOffered)` against a stale snapshot — the same lost
    // update as submitTender, in the subtracting direction, and able to race a
    // concurrent submission as well as another withdrawal. Recomputed from the
    // live rows, which the write above has already marked withdrawn, so this
    // submission is excluded. Idempotent: a double-withdraw cannot
    // double-decrement.
    await databaseAdapter.findByIdAndUpdate(
      'TenderOffer',
      submission.offerId,
      {
        totalSharesTendered: await recountSharesTendered(submission.offerId)
      }
    );

    // Issue #969: `findByIdAndUpdate` returns a count object, never the
    // document, so the withdrawn submission the caller received had no fields
    // on it at all. Compose from the row we resolved plus what we wrote.
    return { ...submission, ...withdrawnFields };
  }

  /**
   * Close a tender offer and process submissions
   * @param {string} id - Tender offer ID
   * @returns {Object} Closed offer with processing details
   */
  async closeTenderOffer(id) {
    const offer = await databaseAdapter.findById('TenderOffer', id);
    if (!offer) {
      throw new Error('Tender offer not found');
    }

    if (offer.status !== 'open') {
      throw new Error('Can only close open offers');
    }

    // Get all pending submissions
    const submissions = await databaseAdapter.find('TenderSubmission', {
      offerId: id,
      status: 'pending'
    });

    // Calculate available shares based on budget
    const availableShares = offer.pricePerShare > 0
      ? Math.floor(offer.totalBudget / offer.pricePerShare)
      : 0;

    // Calculate prorata allocation
    const allocations = this.calculateProrataAllocation(submissions, availableShares);

    // Check if oversubscribed
    const totalOffered = submissions.reduce((sum, s) => sum + numericField(s.sharesOffered), 0);
    const isOversubscribed = totalOffered > availableShares;
    const prorataPercentage = isOversubscribed
      ? (availableShares / totalOffered) * 100
      : 100;

    // Update each submission with acceptance
    let totalSharesAccepted = 0;
    for (const allocation of allocations) {
      const status = allocation.sharesAccepted > 0 ? 'accepted' : 'rejected';
      // Issue #969: was `allocation._id`, always undefined.
      // `calculateProrataAllocation` spreads `...s` over each row from
      // `find()`, so an allocation carries exactly the keys the row carried —
      // `row_id`, never `_id`.
      const writeKey = submissionWriteKey(allocation);
      if (!writeKey) {
        // A row with no resolvable key cannot be written. Skipping it is
        // strictly better than the old behaviour of throwing and abandoning
        // the whole close part-way through, which left the offer open with
        // some submissions already mutated.
        console.error(
          `[TenderOffer] skipping submission with no resolvable id while closing offer ${id}`
        );
        continue;
      }
      await databaseAdapter.findByIdAndUpdate(
        'TenderSubmission',
        writeKey,
        {
          sharesAccepted: allocation.sharesAccepted,
          prorataPercentage: allocation.prorataPercentage,
          status,
          processedAt: new Date(),
          rejectionReason: allocation.sharesAccepted === 0 ? 'No shares accepted' : null
        }
      );
      totalSharesAccepted += allocation.sharesAccepted;
    }

    // Update the offer
    const closedFields = {
      status: 'closed',
      closedAt: new Date(),
      totalSharesAccepted,
      isOversubscribed,
      prorataPercentage
    };
    await databaseAdapter.findByIdAndUpdate('TenderOffer', id, closedFields);

    // Issue #969: this used to spread the RETURN of findByIdAndUpdate.
    // `databaseAdapter.findByIdAndUpdate` accepts `options` and ignores them
    // entirely — including `{ new: true }` — and returns
    // `{ modified_count, matched_count }` from `zerodbService.updateRows`. So
    // `{ ...closedOffer, prorata }` handed the client a count object dressed up
    // as a tender offer: no offerId, no status, no totals. Compose the response
    // from the snapshot we already hold plus the fields we just wrote, which is
    // also one fewer round trip than a re-read.
    return {
      ...offer,
      ...closedFields,
      prorata: isOversubscribed ? {
        percentage: prorataPercentage,
        totalOffered,
        availableShares
      } : null
    };
  }

  /**
   * Settle a closed tender offer (execute payouts)
   * @param {string} id - Tender offer ID
   * @returns {Object} Settled offer with settlement details
   */
  async settleOffer(id) {
    const offer = await databaseAdapter.findById('TenderOffer', id);
    if (!offer) {
      throw new Error('Tender offer not found');
    }

    if (offer.status !== 'closed') {
      throw new Error('Can only settle closed offers');
    }

    // Get all accepted submissions
    const acceptedSubmissions = await databaseAdapter.find('TenderSubmission', {
      offerId: id,
      status: 'accepted'
    });

    const settlements = [];
    let totalPayoutAmount = 0;

    // Process each accepted submission
    for (const submission of acceptedSubmissions) {
      // Issue #969: was `submission._id`, always undefined — and this is the
      // money-movement path, so the crash meant a closed offer could never be
      // settled and no stakeholder could be paid out at all.
      const writeKey = submissionWriteKey(submission);
      if (!writeKey) {
        console.error(
          `[TenderOffer] skipping submission with no resolvable id while settling offer ${id}`
        );
        continue;
      }

      const payoutAmount = submission.sharesAccepted * submission.pricePerShare;
      totalPayoutAmount += payoutAmount;

      await databaseAdapter.findByIdAndUpdate(
        'TenderSubmission',
        writeKey,
        {
          payoutAmount,
          status: 'settled',
          settledAt: new Date()
        }
      );

      // Issue #969: these four fields used to be read off the RETURN of
      // findByIdAndUpdate, which is a `{ modified_count, matched_count }`
      // object — so every settlement in the report carried `undefined` for
      // submissionId, stakeholderId and sharesAccepted. The submission row we
      // already hold is the correct source.
      settlements.push({
        submissionId: submission.submissionId,
        stakeholderId: submission.stakeholderId,
        sharesAccepted: submission.sharesAccepted,
        payoutAmount
      });
    }

    // Update the offer
    const settledFields = {
      status: 'settled',
      settledAt: new Date(),
      totalPayoutAmount
    };
    await databaseAdapter.findByIdAndUpdate('TenderOffer', id, settledFields);

    // Issue #969: composed from the snapshot plus what we wrote, rather than
    // spreading the adapter's count object — see closeTenderOffer.
    return {
      ...offer,
      ...settledFields,
      settlements
    };
  }

  /**
   * Cancel a tender offer
   * @param {string} id - Tender offer ID
   * @returns {Object} Canceled offer
   */
  async cancelTenderOffer(id) {
    const offer = await databaseAdapter.findById('TenderOffer', id);
    if (!offer) {
      throw new Error('Tender offer not found');
    }

    if (offer.status === 'settled') {
      throw new Error('Cannot cancel settled offer');
    }

    // Reject all pending submissions
    const pendingSubmissions = await databaseAdapter.find('TenderSubmission', {
      offerId: id,
      status: 'pending'
    });

    for (const submission of pendingSubmissions) {
      // Issue #969: was `submission._id`, always undefined.
      const writeKey = submissionWriteKey(submission);
      if (!writeKey) {
        console.error(
          `[TenderOffer] skipping submission with no resolvable id while canceling offer ${id}`
        );
        continue;
      }
      await databaseAdapter.findByIdAndUpdate(
        'TenderSubmission',
        writeKey,
        {
          status: 'rejected',
          rejectionReason: 'Offer canceled',
          processedAt: new Date()
        }
      );
    }

    // Update the offer
    const canceledFields = {
      status: 'canceled',
      canceledAt: new Date()
    };
    await databaseAdapter.findByIdAndUpdate('TenderOffer', id, canceledFields);

    // Issue #969: was `return await findByIdAndUpdate(...)`, i.e. the caller
    // received `{ modified_count, matched_count }` instead of the canceled
    // offer. Compose from the snapshot plus the written fields.
    return { ...offer, ...canceledFields };
  }

  /**
   * Calculate prorata allocation for submissions
   * @param {Array} submissions - Array of submissions
   * @param {number} availableShares - Total available shares
   * @returns {Array} Submissions with allocation details
   */
  calculateProrataAllocation(submissions, availableShares) {
    if (!submissions || submissions.length === 0) {
      return [];
    }

    const totalOffered = submissions.reduce((sum, s) => sum + numericField(s.sharesOffered), 0);

    if (totalOffered === 0) {
      return submissions.map(s => ({
        ...s,
        sharesAccepted: 0,
        prorataPercentage: 0
      }));
    }

    // If not oversubscribed, accept all
    if (totalOffered <= availableShares) {
      return submissions.map(s => ({
        ...s,
        sharesAccepted: numericField(s.sharesOffered),
        prorataPercentage: 100
      }));
    }

    // Calculate prorata percentage
    const prorataPercentage = (availableShares / totalOffered) * 100;

    // Allocate shares proportionally
    return submissions.map(s => ({
      ...s,
      sharesAccepted: Math.floor(numericField(s.sharesOffered) * (availableShares / totalOffered)),
      prorataPercentage
    }));
  }

  /**
   * Get all submissions for a tender offer
   * @param {string} offerId - Tender offer ID
   * @returns {Array} Array of submissions
   */
  async getSubmissionsForOffer(offerId) {
    return await databaseAdapter.find('TenderSubmission', { offerId });
  }

  /**
   * Get a submission by ID
   * @param {string} id - Submission ID
   * @returns {Object} Submission
   */
  async getSubmission(id) {
    const submission = await databaseAdapter.findById('TenderSubmission', id);
    if (!submission) {
      throw new Error('Submission not found');
    }
    return submission;
  }

  /**
   * Update a tender offer
   * @param {string} id - Tender offer ID
   * @param {Object} updateData - Update data
   * @returns {Object} Updated offer
   */
  async updateTenderOffer(id, updateData) {
    const offer = await databaseAdapter.findById('TenderOffer', id);
    if (!offer) {
      throw new Error('Tender offer not found');
    }

    if (offer.status !== 'draft') {
      throw new Error('Can only update offers in draft status');
    }

    // Issue #969: same as publishTenderOffer — the adapter returns a count
    // object, not the updated document.
    await databaseAdapter.findByIdAndUpdate('TenderOffer', id, updateData);
    return { ...offer, ...updateData };
  }

  /**
   * Delete a tender offer
   * @param {string} id - Tender offer ID
   * @returns {Object} Deleted offer
   */
  async deleteTenderOffer(id) {
    const offer = await databaseAdapter.findById('TenderOffer', id);
    if (!offer) {
      throw new Error('Tender offer not found');
    }

    if (offer.status !== 'draft') {
      throw new Error('Can only delete offers in draft status');
    }

    return await databaseAdapter.findByIdAndDelete('TenderOffer', id);
  }

  /**
   * Get tender offer summary statistics
   * @param {string} id - Tender offer ID
   * @returns {Object} Offer summary
   */
  async getOfferSummary(id) {
    const offer = await this.getTenderOffer(id);
    const submissions = await this.getSubmissionsForOffer(id);

    const pendingCount = submissions.filter(s => s.status === 'pending').length;
    const acceptedCount = submissions.filter(s => s.status === 'accepted').length;
    const rejectedCount = submissions.filter(s => s.status === 'rejected').length;
    const withdrawnCount = submissions.filter(s => s.status === 'withdrawn').length;
    const settledCount = submissions.filter(s => s.status === 'settled').length;

    const availableShares = offer.pricePerShare > 0
      ? Math.floor(offer.totalBudget / offer.pricePerShare)
      : 0;

    return {
      offer: {
        offerId: offer.offerId,
        name: offer.name,
        status: offer.status,
        pricePerShare: offer.pricePerShare,
        totalBudget: offer.totalBudget
      },
      submissions: {
        total: submissions.length,
        pending: pendingCount,
        accepted: acceptedCount,
        rejected: rejectedCount,
        withdrawn: withdrawnCount,
        settled: settledCount
      },
      shares: {
        available: availableShares,
        tendered: offer.totalSharesTendered,
        accepted: offer.totalSharesAccepted,
        subscriptionRatio: availableShares > 0
          ? (offer.totalSharesTendered / availableShares * 100).toFixed(2)
          : 0
      },
      financials: {
        totalBudget: offer.totalBudget,
        committedAmount: offer.totalSharesAccepted * offer.pricePerShare,
        paidAmount: offer.totalPayoutAmount,
        remainingBudget: offer.totalBudget - offer.totalPayoutAmount
      }
    };
  }
}

module.exports = new TenderOfferService();
