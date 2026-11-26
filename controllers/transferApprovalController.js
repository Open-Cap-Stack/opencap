/**
 * TransferApproval Controller
 * Issue #104: Build Transfer Approval Workflow
 *
 * API controller for managing transfer approval workflow including:
 * - CRUD operations for transfer requests
 * - Approval, rejection, and change request handling
 * - ROFR eligibility checking
 * - Transfer execution
 */
const TransferApprovalService = require('../services/transferApprovalService');
const databaseAdapter = require('../services/databaseAdapter');
const {
  assertCompanyOwnership,
  resolveTargetCompanyId,
  stripTenancyFields,
} = require('../middleware/companyScope');

/**
 * Issue #949: this file previously contained ZERO references to `req.user`.
 *
 * Nothing in it knew who was calling. Every by-ID handler acted purely on the
 * `requestId` path param, the listing endpoint trusted a `companyId` path
 * param, and — worst — `approveTransfer`, `rejectTransfer` and `requestChanges`
 * read `approverId` and `approverRole` straight out of `req.body`. The approver
 * identity and the role authorising the approval were both self-asserted by
 * whoever made the call. Approving a securities transfer moves real shares
 * between real holders; an approval record naming an approver the caller merely
 * claimed to be is a forged corporate consent, not a data leak.
 *
 * The controller is not mounted on any route today (no reference to it exists
 * in routes/ or app.js), so none of this was reachable. That is precisely why
 * it is fixed here rather than later: the checks need to be in place BEFORE
 * someone wires up the workflow, not discovered after.
 *
 * The three rules this file now follows, all using the shared helpers in
 * middleware/companyScope.js rather than local copies:
 *
 *   1. Every by-ID handler resolves its request through resolveOwnedRequest,
 *      which 404s an absent request and 403s one owned by another company.
 *   2. Approver and canceller identity come from req.user. Never the body.
 *   3. Write paths pin companyId with resolveTargetCompanyId and strip every
 *      tenancy alias, so tenancy is never payload-driven.
 */

/**
 * Resolve a `TR-XXXXXXXX` business id to its actual row, with an exact-match
 * re-check.
 *
 * ZeroDB filters are substring-style rather than exact (#977/#979), and
 * `requestId` is `TR-${uuid.slice(0,8).toUpperCase()}` — short, and from a
 * limited alphabet. So a lookup for `TR-A1B2C3D4` can legitimately return
 * `TR-A1B2C3D4E5`: a different transfer request, very possibly in a different
 * company. Acting on that row would be a cross-tenant write that no ownership
 * check downstream would catch, because the row returned genuinely IS owned by
 * someone — just not by the request the caller named.
 *
 * Mirrors equityGrantController.resolveGrantId rather than inventing a second
 * convention for the same problem.
 *
 * @param {string} requestId - the TR- business id from the path
 * @returns {Promise<Object|null>} the exactly-matching row, or null
 */
async function findExactTransferRequest(requestId) {
  if (!requestId) return null;

  const candidate = await databaseAdapter.findOne('TransferRequest', { requestId });
  if (candidate && candidate.requestId === requestId) {
    return candidate;
  }

  // findOne returned a substring neighbour (or nothing). Widen to find the
  // exact row, which may not be the first result.
  const results = await databaseAdapter.find('TransferRequest', { requestId });
  return (results || []).find((r) => r && r.requestId === requestId) || null;
}

/**
 * ZeroDB rows carry `row_id`, not `_id` (#1178). The original code addressed
 * rows exclusively as `request._id`, which under ZeroDB is undefined — so the
 * updates and deletes were addressing nothing. Prefer whichever the adapter
 * actually returned.
 */
function rowKey(request) {
  return request._id || request.row_id || request.id;
}

/**
 * Fetch the transfer request named in the path and confirm the caller's company
 * owns it.
 *
 * Returns the request when access is allowed. Otherwise the response has
 * already been sent — 404 when absent, 403 when it belongs to another company
 * (or when the caller has no company scope at all, per #970) — and the caller
 * must return immediately without acting.
 *
 * @returns {Promise<Object|null>}
 */
async function resolveOwnedRequest(req, res) {
  const request = await findExactTransferRequest(req.params.requestId);

  if (!request) {
    res.status(404).json({ message: 'Transfer request not found' });
    return null;
  }

  // Shared gate: inherits the alias resolution (#999/#1001), the #970
  // deny-on-indeterminable-tenancy rule, and the #1007 correction that plain
  // `admin` is company-scoped and does NOT cross companies.
  if (!assertCompanyOwnership(req, res, request)) {
    return null;
  }

  return request;
}

/**
 * The approver identity for an approval, rejection or change request.
 *
 * Issue #949: these two fields used to come from `req.body`. They are now
 * derived solely from the authenticated caller, so an approval record cannot
 * name an approver the caller is not, with a role the caller does not hold.
 */
function approverFrom(req) {
  return {
    approverId: req.user?.userId || req.user?._id || null,
    approverRole: req.user?.role || null,
  };
}

/**
 * Create a new transfer request
 */
exports.createTransferRequest = async (req, res) => {
  try {
    // Issue #949: `req.body` went to the service verbatim, and the service
    // reads companyId off it — so the payload named the tenant the transfer
    // request was created in. A planted request then satisfies the ownership
    // checks above, because the row legitimately carries the attacker's chosen
    // company: it legitimises itself and no later refusal fires.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      // A scopeless caller must be refused rather than allowed to supply one.
      // Tokens genuinely lacking companyId exist on this platform (#996/#1033),
      // and `undefined` in a filter matches every tenant.
      return res.status(403).json({
        error: 'Access denied: no company scope for this request',
      });
    }

    const payload = {
      // Strip every tenancy alias resourceCompanyId would later read, so a
      // second company field cannot ride along on the row (#1161/#1174).
      ...stripTenancyFields(req.body),
      companyId,
      // Authorship is the caller's, not the body's.
      createdBy: req.user?.userId || req.user?._id || null,
    };

    const result = await TransferApprovalService.createTransferRequest(payload);
    res.status(201).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get transfer request by ID
 */
exports.getTransferRequest = async (req, res) => {
  try {
    const request = await resolveOwnedRequest(req, res);
    if (!request) return;

    res.status(200).json(request);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get all transfer requests for a company
 */
exports.getTransferRequestsByCompany = async (req, res) => {
  try {
    // Issue #949: `companyId` came from req.params with nothing to compare it
    // against, so any caller could list any company's securities transfers —
    // sellers, buyers, share counts and prices.
    //
    // resolveTargetCompanyId reads an override from the body and query only,
    // deliberately and by #999/#1001's reasoning — widening WHERE a target may
    // be named is safe, widening WHO may name one is not. This endpoint carries
    // its company in the PATH, so the override is surfaced to the helper the
    // way it already understands, rather than teaching the shared helper about
    // req.params and changing the contract for its other ~40 call sites.
    //
    // The role gate is unchanged: the path param lands in `query` where the
    // helper will only consult it inside its isPlatformRole branch, so a
    // non-platform caller is still pinned to their JWT company no matter what
    // the path says.
    const pathCompanyId = req.params?.companyId;
    if (pathCompanyId) {
      req.query = { ...req.query, companyId: pathCompanyId };
    }

    const companyId = resolveTargetCompanyId(req) || null;
    if (!companyId) {
      return res.status(403).json({
        error: 'Access denied: no company scope for this request',
      });
    }

    const filters = {};

    if (req.query.status) {
      filters.status = req.query.status;
    }
    if (req.query.sellerId) {
      filters.sellerId = req.query.sellerId;
    }
    if (req.query.buyerId) {
      filters.buyerId = req.query.buyerId;
    }

    const result = await TransferApprovalService.getTransferRequestsByCompany(companyId, filters);
    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update transfer request
 */
exports.updateTransferRequest = async (req, res) => {
  try {
    const request = await resolveOwnedRequest(req, res);
    if (!request) return;

    if (request.status !== 'pending') {
      return res.status(400).json({ error: 'Only pending requests can be modified' });
    }

    // Issue #949: this spread `...req.body` into the update with no tenancy
    // strip, so an update could reassign the request to another company —
    // moving it out of its owner's view and into the attacker's.
    const updateData = stripTenancyFields(req.body);
    if (updateData.numberOfShares || updateData.pricePerShare) {
      const numberOfShares = updateData.numberOfShares || request.numberOfShares;
      const pricePerShare = updateData.pricePerShare || request.pricePerShare;
      updateData.totalAmount = numberOfShares * pricePerShare;
    }

    const result = await databaseAdapter.findByIdAndUpdate(
      'TransferRequest',
      rowKey(request),
      updateData,
      { new: true }
    );

    res.status(200).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Delete transfer request
 */
exports.deleteTransferRequest = async (req, res) => {
  try {
    const request = await resolveOwnedRequest(req, res);
    if (!request) return;

    if (!['pending', 'canceled'].includes(request.status)) {
      return res.status(400).json({ error: 'Only pending or canceled requests can be deleted' });
    }

    await databaseAdapter.findByIdAndDelete('TransferRequest', rowKey(request));
    res.status(200).json({ message: 'Transfer request deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Submit transfer request for approval
 */
exports.submitForApproval = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const result = await TransferApprovalService.submitForApproval(req.params.requestId);
    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Transfer request not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Approve transfer request
 *
 * Issue #949: `approverId` and `approverRole` were taken from `req.body`. With
 * this controller mounted, that made the approval record a statement the caller
 * wrote about themselves — any caller could approve any company's transfer
 * while recording any approver and any role. Both now come from the token.
 */
exports.approveTransfer = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const result = await TransferApprovalService.approveTransfer({
      requestId: req.params.requestId,
      ...approverFrom(req),
      comments: req.body.comments,
    });

    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Transfer request not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Reject transfer request
 */
exports.rejectTransfer = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const result = await TransferApprovalService.rejectTransfer({
      requestId: req.params.requestId,
      ...approverFrom(req),
      comments: req.body.comments,
      rejectionReason: req.body.rejectionReason,
    });

    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Transfer request not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Request changes to transfer request
 */
exports.requestChanges = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const result = await TransferApprovalService.requestChanges({
      requestId: req.params.requestId,
      ...approverFrom(req),
      comments: req.body.comments,
      conditions: req.body.conditions,
    });

    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Transfer request not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Execute approved transfer
 *
 * The most consequential handler in the file: executing moves the shares. It
 * had no ownership check and took nothing but a requestId.
 */
exports.executeTransfer = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const result = await TransferApprovalService.executeTransfer(req.params.requestId);
    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Transfer request not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Check ROFR eligibility
 */
exports.checkRofrEligibility = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const result = await TransferApprovalService.checkRofrEligibility(req.params.requestId);
    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Transfer request not found') {
      return res.status(404).json({ error: error.message });
    }
    // Issue #1380: ROFR eligibility is not implemented — nothing populates a
    // source of right-of-first-refusal holders, so the service now refuses to
    // answer rather than reporting "no eligible parties", which was
    // indistinguishable from a real negative determination. Surfaced as 501
    // Not Implemented: a 500 reads as a transient fault and invites a retry,
    // when the correct message is "this capability does not exist yet".
    if (error.code === 'ROFR_NOT_IMPLEMENTED') {
      return res.status(501).json({ error: error.message, code: error.code });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get approval history for a transfer request
 *
 * The history names each approver and their decision, so it is a read of the
 * company's governance record, not metadata.
 */
exports.getApprovalHistory = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const result = await TransferApprovalService.getApprovalHistory(req.params.requestId);
    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Cancel transfer request
 */
exports.cancelTransferRequest = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    // Issue #949: the canceller was `req.body.userId`, so the `updatedBy` the
    // service writes recorded whoever the caller named rather than who acted.
    const actingUserId = req.user?.userId || req.user?._id || null;
    const result = await TransferApprovalService.cancelTransferRequest(
      req.params.requestId,
      actingUserId
    );
    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Transfer request not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Update ROFR status
 */
exports.updateRofrStatus = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const { rofrStatus } = req.body;
    const result = await TransferApprovalService.updateRofrStatus(req.params.requestId, rofrStatus);
    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Transfer request not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};
