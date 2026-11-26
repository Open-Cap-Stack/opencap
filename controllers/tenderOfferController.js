/**
 * TenderOffer Controller
 * Issue #105: Implement Tender Offer System (Basic)
 *
 * API controller for managing tender offers and submissions
 */
const tenderOfferService = require('../services/tenderOfferService');
const {
  resolveTargetCompanyId,
  isCompanyScopeSatisfied,
  isPlatformRole,
  ADMIN_ROLES,
} = require('../middleware/companyScope');

/**
 * Issue #1161/#1162: strip tenancy fields from a client-supplied update or
 * create payload, for callers who may not reassign ownership.
 *
 * The #934/#898 fixes in this file correctly answered "may this caller touch
 * this record?" and never answered "may this caller change which company owns
 * it?". Those are different questions, and the ownership check immediately
 * above made the handler read as complete — so the payload never got a second
 * look.
 *
 * Reassigning companyId MOVES the record into another tenant, which is worse
 * than a read leak and self-legitimising: after the move every subsequent
 * ownership comparison agrees the attacker owns it, so there is no later
 * refusal to notice.
 *
 * Covers the #970 aliases, not just companyId, since a payload could carry
 * tenancy under any of them. Platform roles keep the ability, because moving a
 * record between tenants is a legitimate operator action.
 */
const TENANCY_FIELDS = [
  'companyId', 'company_id', 'ownerCompany', 'ownerCompanyId',
  'ParentCompanyID', 'parentCompanyId',
];

const stripTenancyFields = (payload, user) => {
  if (!payload || typeof payload !== 'object') return payload;
  if (isPlatformRole(user?.role)) return payload;

  const safe = { ...payload };
  for (const field of TENANCY_FIELDS) delete safe[field];
  return safe;
};


const isAdminRole = (role) => ADMIN_ROLES.has(String(role || '').toLowerCase());

/**
 * Issue #934: this controller had no company-ownership check anywhere, across
 * all 14 handlers, despite being mounted and role-gated for
 * super_admin/admin/founder/manager. So any of those roles at Company A could
 * read, update, delete, publish, close, CANCEL or SETTLE Company B's tender
 * offer by substituting an id.
 *
 * `settle` is the severe one: it executes the payout for a share buyback. That
 * is money movement against another company's cap table, not a read leak, and
 * not something the affected company could easily undo.
 *
 * Ownership is enforced here rather than in the service because the service is
 * shared and takes bare ids; resolving the offer first and comparing its
 * companyId is the same shape used for #847/#876/#897/#898.
 *
 * Answers 404 rather than 403 on a cross-company record, so these endpoints
 * cannot be used to probe which offer ids exist elsewhere. That response shape
 * is the reason this helper exists at all instead of calling
 * assertCompanyOwnership, which answers 403.
 *
 * Issue #984: the DECISION is now delegated to isCompanyScopeSatisfied, and
 * only the 404 is local. Previously the comparison was inlined here as
 * `if (offer.companyId && offer.companyId !== callerCompanyId)`, which allowed
 * any caller through when companyId was falsy. #970 corrected that rule in the
 * shared helper, but this copy never changed — and the corrected #970 paragraph
 * was pasted into this very comment above the stale conditional, so the file
 * claimed a fix it did not have. For a controller whose settle path moves
 * money, that combination is the worst case: a reader checking for the bug
 * finds prose saying it is closed.
 *
 * Returns true when allowed; otherwise the response has already been sent.
 */
async function assertOfferAccess(req, res, offerId) {
  if (isAdminRole(req.user?.role)) return true;

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return false;
  }

  let offer;
  try {
    offer = await tenderOfferService.getTenderOffer(offerId);
  } catch (err) {
    res.status(404).json({ message: 'Tender offer not found' });
    return false;
  }
  if (!offer) {
    res.status(404).json({ message: 'Tender offer not found' });
    return false;
  }

  if (!isCompanyScopeSatisfied(offer, req.user)) {
    res.status(404).json({ message: 'Tender offer not found' });
    return false;
  }

  return true;
}

/**
 * Submissions carry an offerId but no companyId of their own, so authorize
 * through the parent offer.
 */
async function assertSubmissionAccess(req, res, submissionId) {
  if (isAdminRole(req.user?.role)) return true;

  if (!req.user?.companyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return false;
  }

  let submission;
  try {
    submission = await tenderOfferService.getSubmission(submissionId);
  } catch (err) {
    res.status(404).json({ message: 'Submission not found' });
    return false;
  }
  if (!submission) {
    res.status(404).json({ message: 'Submission not found' });
    return false;
  }

  return assertOfferAccess(req, res, submission.offerId);
}

/**
 * Create a new tender offer
 */
exports.createTenderOffer = async (req, res) => {
  try {
    // Issue #934: companyId is the tenant boundary — a non-admin must not be
    // able to create a tender offer inside another company.
    const createCompanyId = resolveTargetCompanyId(req);
    if (!createCompanyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    const offer = await tenderOfferService.createTenderOffer({
      ...req.body,
      companyId: createCompanyId,
    });
    res.status(201).json(offer);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get a tender offer by ID
 */
exports.getTenderOffer = async (req, res) => {
  try {
    // Issue #934: authorize the offer before reading or mutating it.
    if (!await assertOfferAccess(req, res, req.params.id)) return undefined;

    const offer = await tenderOfferService.getTenderOffer(req.params.id);
    res.status(200).json(offer);
  } catch (error) {
    if (error.message === 'Tender offer not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get all tender offers with optional filters
 */
exports.getTenderOffers = async (req, res) => {
  try {
    // Issue #934: the companyId query param was used verbatim and, when
    // omitted, left the filter unconstrained — returning every company's tender
    // offers. Same falsy-fallback shape as #834/#845/#875. Pin non-admins to
    // their own company and refuse when there is no company scope at all.
    const { status } = req.query;
    const companyId = resolveTargetCompanyId(req);
    if (!companyId && !isAdminRole(req.user?.role)) {
      return res.status(200).json([]);
    }

    const filters = {};
    if (companyId) filters.companyId = companyId;
    if (status) filters.status = status;

    const offers = await tenderOfferService.getTenderOffers(filters);

    // ZeroDB substring-matches string fields and the read path does not
    // post-filter, so a companyId that prefixes another tenant's would match
    // their rows too. Enforce exact equality.
    const scoped = companyId
      ? (offers || []).filter((o) => !o.companyId || o.companyId === companyId)
      : (offers || []);

    res.status(200).json(scoped);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update a tender offer
 */
exports.updateTenderOffer = async (req, res) => {
  try {
    // Issue #934: authorize the offer before reading or mutating it.
    if (!await assertOfferAccess(req, res, req.params.id)) return undefined;

    // Issue #1161: the raw body went through, so companyId could be
    // reassigned and the offer moved into another tenant.
    const offer = await tenderOfferService.updateTenderOffer(
      req.params.id,
      stripTenancyFields(req.body, req.user)
    );
    res.status(200).json(offer);
  } catch (error) {
    if (error.message === 'Tender offer not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Delete a tender offer
 */
exports.deleteTenderOffer = async (req, res) => {
  try {
    // Issue #934: authorize the offer before reading or mutating it.
    if (!await assertOfferAccess(req, res, req.params.id)) return undefined;

    await tenderOfferService.deleteTenderOffer(req.params.id);
    res.status(200).json({ message: 'Tender offer deleted' });
  } catch (error) {
    if (error.message === 'Tender offer not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Publish a tender offer (change status from draft to open)
 */
exports.publishTenderOffer = async (req, res) => {
  try {
    // Issue #934: authorize the offer before reading or mutating it.
    if (!await assertOfferAccess(req, res, req.params.id)) return undefined;

    const offer = await tenderOfferService.publishTenderOffer(req.params.id);
    res.status(200).json(offer);
  } catch (error) {
    if (error.message === 'Tender offer not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Submit shares to a tender offer
 */
exports.submitTender = async (req, res) => {
  try {
    // Issue #934: the offerId comes from the BODY here rather than the params,
    // and was unchecked — so a caller could tender shares into another
    // company's buyback, creating a submission against an offer they have no
    // relationship to. Authorize the target offer before writing.
    if (!await assertOfferAccess(req, res, req.body?.offerId)) return undefined;

    // Issue #1161: not in the original report — submitTender also forwarded
    // the raw body, so a submission could carry a forged company.
    const submission = await tenderOfferService.submitTender(
      stripTenancyFields(req.body, req.user)
    );
    res.status(201).json(submission);
  } catch (error) {
    if (error.message === 'Tender offer not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Withdraw a tender submission
 */
exports.withdrawSubmission = async (req, res) => {
  try {
    // Issue #934: authorize via the submission's parent offer.
    if (!await assertSubmissionAccess(req, res, req.params.id)) return undefined;

    const submission = await tenderOfferService.withdrawSubmission(req.params.id);
    res.status(200).json(submission);
  } catch (error) {
    if (error.message === 'Submission not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Close a tender offer
 */
exports.closeTenderOffer = async (req, res) => {
  try {
    // Issue #934: authorize the offer before reading or mutating it.
    if (!await assertOfferAccess(req, res, req.params.id)) return undefined;

    const result = await tenderOfferService.closeTenderOffer(req.params.id);
    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Tender offer not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Settle a tender offer
 */
exports.settleOffer = async (req, res) => {
  try {
    // Issue #934: authorize the offer before reading or mutating it.
    if (!await assertOfferAccess(req, res, req.params.id)) return undefined;

    const result = await tenderOfferService.settleOffer(req.params.id);
    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Tender offer not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Cancel a tender offer
 */
exports.cancelTenderOffer = async (req, res) => {
  try {
    // Issue #934: authorize the offer before reading or mutating it.
    if (!await assertOfferAccess(req, res, req.params.id)) return undefined;

    const offer = await tenderOfferService.cancelTenderOffer(req.params.id);
    res.status(200).json(offer);
  } catch (error) {
    if (error.message === 'Tender offer not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get all submissions for a tender offer
 */
exports.getSubmissionsForOffer = async (req, res) => {
  try {
    // Issue #934: authorize the offer before reading or mutating it.
    if (!await assertOfferAccess(req, res, req.params.id)) return undefined;

    const submissions = await tenderOfferService.getSubmissionsForOffer(req.params.id);
    res.status(200).json(submissions);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get a submission by ID
 */
exports.getSubmission = async (req, res) => {
  try {
    // Issue #934: authorize via the submission's parent offer.
    if (!await assertSubmissionAccess(req, res, req.params.id)) return undefined;

    const submission = await tenderOfferService.getSubmission(req.params.id);
    res.status(200).json(submission);
  } catch (error) {
    if (error.message === 'Submission not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get tender offer summary statistics
 */
exports.getOfferSummary = async (req, res) => {
  try {
    // Issue #934: authorize the offer before reading or mutating it.
    if (!await assertOfferAccess(req, res, req.params.id)) return undefined;

    const summary = await tenderOfferService.getOfferSummary(req.params.id);
    res.status(200).json(summary);
  } catch (error) {
    if (error.message === 'Tender offer not found') {
      return res.status(404).json({ message: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};
