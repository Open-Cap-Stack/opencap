/**
 * Transfer Approval Service
 * Issue #104: Build Transfer Approval Workflow
 *
 * Business logic for transfer approval workflow including:
 * - Creating and managing transfer requests
 * - Approval, rejection, and change request handling
 * - ROFR (Right of First Refusal) eligibility checking
 * - Transfer execution
 */
const databaseAdapter = require('./databaseAdapter');
const { v4: uuidv4 } = require('uuid');
// Issue #1746: the three decision methods were check-then-act through the
// generic adapter, which has ZERO `__v` handling — so the version field these
// rows carry was never consulted and any optimistic guard routed through it
// was inert. They now go through the model's own version-asserted
// `transitionTo`. Read its doc comment for what that does and does NOT
// guarantee: it is a conflict detector, not a compare-and-swap.
const TransferRequest = require('../models/TransferRequest');

// Valid ROFR status values
const VALID_ROFR_STATUSES = ['not_applicable', 'pending', 'waived', 'exercised', 'expired'];

class TransferApprovalService {
  /**
   * Issue #1650: the id a TransferRequest row is addressed by.
   *
   * Seven sites in this file read `request._id` on rows that came from
   * `databaseAdapter.findOne`, and ZeroDB rows never carry `_id` — the
   * adapter's unwrap attaches only `row_id` (databaseAdapter.js:174 for
   * `create`, :1065 for `find`):
   *
   *     return { ...item.row_data, row_id: item.row_id };
   *
   * `create` stores `{ __v: 0, ...data }` and `createTransferRequest` passes
   * no `_id`, so `transfer_requests` rows have no `_id` at all — ever. Every
   * one of those seven ids was therefore `undefined`, and
   * `databaseAdapter.findByIdAndUpdate` throws on a falsy id by design
   * (databaseAdapter.js:412, the #818 guard — it exists because an undefined
   * filter value previously meant "match everything" and let one bad caller
   * update an entire table).
   *
   * Net effect: every status transition in the transfer-approval workflow
   * threw — submit, approve, reject, request-changes, execute, cancel and
   * ROFR-status. The issue named two sites from reading; all seven share the
   * shape, confirmed by running them.
   *
   * ORDERING DELIBERATELY DIFFERS FROM THE SIBLING FIXES — the part worth
   * reviewing. #1618/#1629/#1642 resolve the BUSINESS id first
   * (`webhookId ?? row_id ?? _id`), which is right for those models because
   * each is registered in `databaseAdapter._businessIdField`, so
   * `_resolveById` can look the prefixed id up. `TransferRequest` is NOT in
   * that map (databaseAdapter.js:251-288 — checked, and it is absent).
   *
   * So putting `requestId` first here would hand `findByIdAndUpdate` a
   * `TR-XXXXXXXX` string that it tries as `_id`, then as `row_id`, then gives
   * up at `_resolveById` for want of a map entry — returning `null` since
   * #1452. That trades a loud throw for a SILENT no-op, which is strictly
   * worse and is the #1007 trap: fail-closed is not automatically safe. The
   * prefixed shape is also exactly the one ZeroDB substring-matches
   * (databaseAdapter.js:310-312, "TERM-2026-1 would match TERM-2026-12"), so
   * a near-miss could land on a neighbouring row.
   *
   * `row_id` therefore comes first — it is the ZeroDB wrapper column and the
   * only identifier these rows actually carry. `_id` and `id` follow for a
   * legacy Mongo-era row, which databaseAdapter.js:853 confirms some tables
   * still hold ("Those rows carry a real `_id` whose value differs from their
   * `row_id`"). `requestId` is the last resort rather than omitted: it is
   * useless for this model today, but it becomes correct the moment
   * `TransferRequest: 'requestId'` is added to `_businessIdField`, and a
   * resolver that silently returned null for a row carrying only a business id
   * would be a fresh instance of this same family.
   *
   * Written as one resolver rather than seven inline `row_id ?? _id`
   * expressions, following the `investorKey`/`webhookKey` precedent (#1302,
   * #1618, #1642): one definition, so the next correction cannot reach six of
   * seven sites.
   *
   * @param {Object} request - a TransferRequest row
   * @returns {string|null} the addressable id, or null when none is present
   */
  static requestKey(request) {
    return request?.row_id
      ?? request?._id
      ?? request?.id
      ?? request?.requestId
      ?? null;
  }

  /**
   * Create a new transfer request
   * @param {Object} requestData - Transfer request data
   * @returns {Object} Created transfer request
   */
  static async createTransferRequest(requestData) {
    const {
      companyId,
      sellerId,
      buyerId,
      shareClassId,
      numberOfShares,
      pricePerShare,
      documents,
      notes,
      createdBy
    } = requestData;

    // Calculate total amount
    const totalAmount = numberOfShares * pricePerShare;

    const transferRequest = {
      requestId: requestData.requestId || `TR-${uuidv4().slice(0, 8).toUpperCase()}`,
      companyId,
      sellerId,
      buyerId,
      shareClassId,
      numberOfShares,
      pricePerShare,
      totalAmount,
      status: 'pending',
      requestedAt: new Date(),
      documents: documents || [],
      notes,
      createdBy,
      rofrStatus: 'not_applicable'
    };

    return await databaseAdapter.create('TransferRequest', transferRequest);
  }

  /**
   * Submit a transfer request for approval
   * @param {string} requestId - Transfer request ID
   * @returns {Object} Updated transfer request
   */
  static async submitForApproval(requestId) {
    const request = await databaseAdapter.findOne('TransferRequest', { requestId });

    if (!request) {
      throw new Error('Transfer request not found');
    }

    if (request.status !== 'pending') {
      throw new Error('Only pending requests can be submitted for approval');
    }

    return await databaseAdapter.findByIdAndUpdate(
      'TransferRequest',
      TransferApprovalService.requestKey(request),
      { status: 'under_review' },
      { new: true }
    );
  }

  /**
   * Approve a transfer request
   * @param {Object} approvalData - Approval data including approverId, approverRole, comments
   * @returns {Object} Result containing updated request and approval record
   */
  static async approveTransfer(approvalData) {
    const { requestId, approverId, approverRole, comments } = approvalData;

    // The pre-read and its two checks are GONE rather than kept alongside:
    // `transitionTo` re-reads the row itself and evaluates the precondition
    // against THAT read, which is the entire point. Keeping a caller-side
    // snapshot check as well would re-introduce the stale snapshot the guard
    // exists to eliminate, and would be #1682's double-fix shape. The
    // not-found and wrong-status messages are preserved below so callers and
    // existing tests matching on them keep working.
    //
    // Issue #1746: WIN THE TRANSITION FIRST, THEN RECORD THE DECISION.
    //
    // This ordering is the half of the fix the version guard alone cannot
    // deliver, and it is worth stating because the original order looks
    // harmless. The `TransferApproval` audit row used to be created BEFORE the
    // status update, so a caller that went on to lose had ALREADY written its
    // contradictory record — one row saying approved and another saying
    // rejected for one requestId, with nothing marking which is
    // authoritative. Even a perfect compare-and-set on the status would leave
    // that behind, and the audit trail is the compliance artifact this path
    // exists to produce. A loser now writes nothing at all.
    const updatedRequest = await TransferRequest.transitionTo(
      requestId,
      'approved',
      (r) => (r.status === 'under_review' ? null : 'Only requests under review can be approved'),
      { reviewedAt: new Date(), reviewedBy: approverId }
    );

    const approval = await databaseAdapter.create('TransferApproval', {
      approvalId: `AP-${uuidv4().slice(0, 8).toUpperCase()}`,
      requestId,
      approverId,
      approverRole,
      decision: 'approved',
      comments,
      decidedAt: new Date()
    });

    return {
      request: updatedRequest,
      approval
    };
  }

  /**
   * Reject a transfer request
   * @param {Object} rejectionData - Rejection data including approverId, approverRole, rejectionReason
   * @returns {Object} Result containing updated request and approval record
   */
  static async rejectTransfer(rejectionData) {
    const { requestId, approverId, approverRole, comments, rejectionReason } = rejectionData;

    if (!rejectionReason) {
      throw new Error('Rejection reason is required');
    }

    // Issue #1746: transition first, record second — see approveTransfer for
    // why the original order left a contradictory audit row behind even when
    // the caller lost.
    const updatedRequest = await TransferRequest.transitionTo(
      requestId,
      'rejected',
      (r) => (r.status === 'under_review' ? null : 'Only requests under review can be rejected'),
      { rejectionReason, reviewedAt: new Date(), reviewedBy: approverId }
    );

    const approval = await databaseAdapter.create('TransferApproval', {
      approvalId: `AP-${uuidv4().slice(0, 8).toUpperCase()}`,
      requestId,
      approverId,
      approverRole,
      decision: 'rejected',
      comments,
      decidedAt: new Date()
    });

    return {
      request: updatedRequest,
      approval
    };
  }

  /**
   * Request changes to a transfer request
   * @param {Object} changeRequestData - Change request data including conditions
   * @returns {Object} Result containing updated request and approval record
   */
  static async requestChanges(changeRequestData) {
    const { requestId, approverId, approverRole, comments, conditions } = changeRequestData;

    if (!conditions && !comments) {
      throw new Error('Conditions or comments are required');
    }

    // Issue #1746: transition first, record second — see approveTransfer.
    //
    // This one moves BACKWARD to 'pending' rather than to a terminal state,
    // which is why it has to be guarded too and not dismissed as benign: a
    // requestChanges racing an approve could previously send the request back
    // to 'pending' while an 'approved' audit row stood, so the transfer looked
    // approved in its history and editable in its state.
    const updatedRequest = await TransferRequest.transitionTo(
      requestId,
      'pending',
      (r) => (r.status === 'under_review'
        ? null
        : 'Only requests under review can have changes requested'),
      { reviewedAt: new Date(), reviewedBy: approverId }
    );

    const approval = await databaseAdapter.create('TransferApproval', {
      approvalId: `AP-${uuidv4().slice(0, 8).toUpperCase()}`,
      requestId,
      approverId,
      approverRole,
      decision: 'requested_changes',
      comments,
      conditions: conditions || [],
      decidedAt: new Date()
    });

    return {
      request: updatedRequest,
      approval
    };
  }

  /**
   * Execute an approved transfer
   * @param {string} requestId - Transfer request ID
   * @returns {Object} Updated transfer request
   */
  static async executeTransfer(requestId) {
    const request = await databaseAdapter.findOne('TransferRequest', { requestId });

    if (!request) {
      throw new Error('Transfer request not found');
    }

    if (request.status !== 'approved') {
      throw new Error('Only approved requests can be executed');
    }

    // In a real implementation, this would:
    // 1. Update seller's share count
    // 2. Update buyer's share count
    // 3. Create transaction records
    // 4. Update cap table

    return await databaseAdapter.findByIdAndUpdate(
      'TransferRequest',
      TransferApprovalService.requestKey(request),
      {
        status: 'completed',
        completedAt: new Date()
      },
      { new: true }
    );
  }

  /**
   * Check ROFR (Right of First Refusal) eligibility for a transfer.
   *
   * Issue #1380: this used to query
   *
   *     find('Stakeholder', { companyId, hasRofrRights: true })
   *
   * and `models/Stakeholder.js` declares 41 fields, none of them
   * `hasRofrRights` (nor anything rofr/right/refusal-shaped — checked). So
   * `eligibleParties` was ALWAYS empty, `isEligible` always false, and the
   * right-of-first-refusal step was reported as "not applicable" for every
   * transfer, in a response shaped exactly like a real determination.
   *
   * The issue asked for the right question first — is this a wrong field name,
   * or a step that was never implemented? — and it is the second:
   *
   *   - Nothing anywhere stores ROFR rights per stakeholder.
   *   - ROFR is modelled as a SHARE-CLASS right, not a stakeholder attribute:
   *     `models/PreferredTerms.js:108` declares `hasROFR` keyed by
   *     `shareClassId`. That model has no controller or service consumer at
   *     all — nothing reads or writes it — so there is no populated source to
   *     repoint this query at.
   *   - The original comment said so: "This is a simplified implementation".
   *
   * So the filter is NOT renamed. A filter on a real-but-never-populated field
   * (`PreferredTerms.hasROFR`) would return empty just as reliably while
   * looking correct — the precise trap the issue flagged, and the reason the
   * previous version survived review.
   *
   * Instead this now REFUSES to answer rather than answering "no ROFR
   * holders". A transfer-approval flow that silently omits a substantive
   * shareholder right, and records that omission as a negative finding, is
   * worse than one that admits it cannot evaluate the right: the first is
   * indistinguishable from a real "no holders" result to every caller and to
   * any audit of the resulting record.
   *
   * Reachability, for severity: `controllers/transferApprovalController.js`
   * exposes this at `exports.checkRofrEligibility`, but there is NO route file
   * for it (`ls routes/v1 | grep -i transfer` is empty and nothing in app.js
   * mounts it), so this is currently unreachable — a latent landmine, not a
   * live compliance failure. The issue rated it "the most consequential of the
   * four"; it is the most consequential if it is ever wired up, which is why
   * it fails loudly now rather than waiting to be mounted.
   *
   * Implementing it properly means deciding where ROFR holders live
   * (PreferredTerms per share class, InvestorRights, or a new stakeholder
   * field) and populating that store — tracked separately.
   *
   * @param {string} requestId - Transfer request ID
   * @returns {Object} ROFR eligibility information
   * @throws {Error} ROFR_NOT_IMPLEMENTED — always, until a source of ROFR
   *   rights exists. Carries `code` so a caller can distinguish "cannot
   *   evaluate" from "evaluated: nobody holds the right".
   */
  static async checkRofrEligibility(requestId) {
    const request = await databaseAdapter.findOne('TransferRequest', { requestId });

    if (!request) {
      throw new Error('Transfer request not found');
    }

    const error = new Error(
      'ROFR eligibility cannot be determined: no source of right-of-first-refusal '
      + 'holders is populated. ROFR is modelled per share class on PreferredTerms '
      + '(hasROFR), which no code currently writes. Determine ROFR holders out of '
      + 'band before relying on this transfer approval.'
    );
    error.code = 'ROFR_NOT_IMPLEMENTED';
    error.status = 501;
    throw error;
  }

  /**
   * Get approval history for a transfer request
   * @param {string} requestId - Transfer request ID
   * @returns {Array} List of approval records
   */
  static async getApprovalHistory(requestId) {
    return await databaseAdapter.find(
      'TransferApproval',
      { requestId },
      { sort: { decidedAt: -1 } }
    );
  }

  /**
   * Get a transfer request by requestId
   * @param {string} requestId - Transfer request ID
   * @returns {Object} Transfer request
   */
  static async getTransferRequest(requestId) {
    return await databaseAdapter.findOne('TransferRequest', { requestId });
  }

  /**
   * Get all transfer requests for a company
   * @param {string} companyId - Company ID
   * @param {Object} filters - Optional filters (status, etc.)
   * @returns {Array} List of transfer requests
   */
  static async getTransferRequestsByCompany(companyId, filters = {}) {
    const query = { companyId, ...filters };
    return await databaseAdapter.find(
      'TransferRequest',
      query,
      { sort: { requestedAt: -1 } }
    );
  }

  /**
   * Cancel a transfer request
   * @param {string} requestId - Transfer request ID
   * @param {string} userId - User requesting cancellation
   * @returns {Object} Updated transfer request
   */
  static async cancelTransferRequest(requestId, userId) {
    const request = await databaseAdapter.findOne('TransferRequest', { requestId });

    if (!request) {
      throw new Error('Transfer request not found');
    }

    if (['completed', 'rejected'].includes(request.status)) {
      throw new Error('Completed or rejected requests cannot be canceled');
    }

    return await databaseAdapter.findByIdAndUpdate(
      'TransferRequest',
      TransferApprovalService.requestKey(request),
      {
        status: 'canceled',
        updatedBy: userId
      },
      { new: true }
    );
  }

  /**
   * Update ROFR status for a transfer request
   * @param {string} requestId - Transfer request ID
   * @param {string} rofrStatus - New ROFR status
   * @returns {Object} Updated transfer request
   */
  static async updateRofrStatus(requestId, rofrStatus) {
    if (!VALID_ROFR_STATUSES.includes(rofrStatus)) {
      throw new Error(`Invalid ROFR status. Must be one of: ${VALID_ROFR_STATUSES.join(', ')}`);
    }

    const request = await databaseAdapter.findOne('TransferRequest', { requestId });

    if (!request) {
      throw new Error('Transfer request not found');
    }

    return await databaseAdapter.findByIdAndUpdate(
      'TransferRequest',
      TransferApprovalService.requestKey(request),
      { rofrStatus },
      { new: true }
    );
  }
}

module.exports = TransferApprovalService;
