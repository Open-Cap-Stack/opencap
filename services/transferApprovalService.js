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

// Valid ROFR status values
const VALID_ROFR_STATUSES = ['not_applicable', 'pending', 'waived', 'exercised', 'expired'];

class TransferApprovalService {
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
      request._id,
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

    const request = await databaseAdapter.findOne('TransferRequest', { requestId });

    if (!request) {
      throw new Error('Transfer request not found');
    }

    if (request.status !== 'under_review') {
      throw new Error('Only requests under review can be approved');
    }

    // Create approval record
    const approval = await databaseAdapter.create('TransferApproval', {
      approvalId: `AP-${uuidv4().slice(0, 8).toUpperCase()}`,
      requestId,
      approverId,
      approverRole,
      decision: 'approved',
      comments,
      decidedAt: new Date()
    });

    // Update request status
    const updatedRequest = await databaseAdapter.findByIdAndUpdate(
      'TransferRequest',
      request._id,
      {
        status: 'approved',
        reviewedAt: new Date(),
        reviewedBy: approverId
      },
      { new: true }
    );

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

    const request = await databaseAdapter.findOne('TransferRequest', { requestId });

    if (!request) {
      throw new Error('Transfer request not found');
    }

    if (request.status !== 'under_review') {
      throw new Error('Only requests under review can be rejected');
    }

    // Create rejection record
    const approval = await databaseAdapter.create('TransferApproval', {
      approvalId: `AP-${uuidv4().slice(0, 8).toUpperCase()}`,
      requestId,
      approverId,
      approverRole,
      decision: 'rejected',
      comments,
      decidedAt: new Date()
    });

    // Update request status
    const updatedRequest = await databaseAdapter.findByIdAndUpdate(
      'TransferRequest',
      request._id,
      {
        status: 'rejected',
        rejectionReason,
        reviewedAt: new Date(),
        reviewedBy: approverId
      },
      { new: true }
    );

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

    const request = await databaseAdapter.findOne('TransferRequest', { requestId });

    if (!request) {
      throw new Error('Transfer request not found');
    }

    if (request.status !== 'under_review') {
      throw new Error('Only requests under review can have changes requested');
    }

    // Create change request record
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

    // Update request status back to pending for modifications
    const updatedRequest = await databaseAdapter.findByIdAndUpdate(
      'TransferRequest',
      request._id,
      {
        status: 'pending',
        reviewedAt: new Date(),
        reviewedBy: approverId
      },
      { new: true }
    );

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
      request._id,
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
      request._id,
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
      request._id,
      { rofrStatus },
      { new: true }
    );
  }
}

module.exports = TransferApprovalService;
