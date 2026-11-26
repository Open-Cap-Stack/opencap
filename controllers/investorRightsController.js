/**
 * InvestorRights Controller
 *
 * Issue #92: Implement Investor Rights Tracking
 *
 * Handles CRUD operations and business logic for investor rights
 * using DatabaseAdapter for ZeroDB migration support
 */

const databaseAdapter = require('../services/databaseAdapter');
const investorRightsService = require('../services/investorRightsService');

const { resolveTargetCompanyId, assertCompanyOwnership,
  PLATFORM_ROLES,
  // Issue #1060: the service-layer sentinel, taken from companyScope rather
  // than off the service, so mocking the service cannot silently turn it into
  // `undefined` — which the new guard refuses.
  PLATFORM_SCOPE,
} = require('../middleware/companyScope');

// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const ADMIN_ROLES = PLATFORM_ROLES;
const isAdminCaller = (req) => ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Confirm the caller may act for a companyId taken from the request (#941).
 * Every route in routes/v1/investorRightsRoutes.js is gated by
 * hasRole(['super_admin','admin','founder','manager']), which only proves the
 * caller holds one of those roles at SOME company.
 *
 * @returns {boolean} true if allowed; false once a 403 was sent
 */
const assertCompanyParam = (req, res, companyId) => {
  if (isAdminCaller(req)) return true;

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return false;
  }
  if (companyId !== callerCompanyId) {
    res.status(403).json({ error: 'Access denied: resource belongs to another company' });
    return false;
  }
  return true;
};

/**
 * Resolve the investor right named by :id and confirm the caller's company
 * owns it, before any read or mutation (issue #941).
 *
 * These records are ROFR, co-sale and pro-rata rights — the contractual terms
 * governing who may buy or block a share transfer. A cross-tenant write here
 * can exercise, waive or delete another company's investor protections.
 *
 * Returns the record, or null once a 404/403 has been sent — callers must bail
 * out immediately on null. Delegates the comparison to the SHARED
 * assertCompanyOwnership() rather than reimplementing it, so this file cannot
 * drift out of sync with that helper the way the six local copies in #984 did.
 */
const resolveOwnedRight = async (req, res) => {
  const right = await databaseAdapter.findById('InvestorRights', req.params.id);
  if (!right) {
    res.status(404).json({ error: 'Investor right not found' });
    return null;
  }
  if (!assertCompanyOwnership(req, res, right)) return null;
  return right;
};

/**
 * Issue #1060: the scope to hand the SERVICE layer, now that updateRight /
 * exerciseRight / waiveRight enforce ownership themselves rather than trusting
 * this controller to have pre-scoped them.
 *
 * Mirrors resolveOwnedRight's rule deliberately rather than inventing a second
 * one — PLATFORM_ROLES is the same set assertCompanyOwnership consults, so the
 * controller and service gates agree by construction. Two gates over the same
 * records disagreeing about scope is its own bug class.
 *
 * Returns the explicit PLATFORM_SCOPE sentinel for a platform caller rather
 * than null/undefined, because the service refuses an omitted scope — which is
 * the whole point of #1060 — while still allowing deliberate platform access.
 */
const serviceScopeFor = (req) =>
  PLATFORM_ROLES.has(String(req.user?.role || '').toLowerCase())
    ? PLATFORM_SCOPE
    : req.user?.companyId;
/**
 * Create a new investor right
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.createInvestorRight = async (req, res) => {
  // Issue #941: the JWT already won here, but a caller with no company scope
  // could still inject one and create a right under another tenant.
  // resolveTargetCompanyId honours a body override only for admin/super_admin.
  req.body.companyId = resolveTargetCompanyId(req);
  const {
    rightId,
    investorId,
    companyId,
    shareClassId,
    rightType,
    status,
    terms,
    expirationDate,
    effectiveDate,
    sourceDocument,
    sourceDocumentType,
    notes
  } = req.body;

  // Validate required fields
  if (!rightId || !investorId || !companyId || !rightType) {
    return res.status(400).json({
      error: 'Required fields missing: rightId, investorId, companyId, and rightType are required'
    });
  }

  try {
    const userId = req.user?.userId || 'system';

    const rightData = {
      rightId,
      investorId,
      companyId,
      shareClassId,
      rightType,
      status,
      terms,
      expirationDate,
      effectiveDate,
      sourceDocument,
      sourceDocumentType,
      notes
    };

    const investorRight = await investorRightsService.createRight(rightData, userId);
    res.status(201).json({ investorRight });
  } catch (error) {
    if (error.message.includes('conflict')) {
      return res.status(409).json({ error: error.message });
    }
    if (error.message.includes('Validation')) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Error creating investor right:', error);
    res.status(500).json({ error: 'Error creating investor right' });
  }
};

/**
 * Get investor right by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getInvestorRightById = async (req, res) => {
  try {
    const investorRight = await resolveOwnedRight(req, res);
    if (!investorRight) return;

    res.status(200).json({ investorRight });
  } catch (error) {
    console.error('Error fetching investor right:', error);
    res.status(500).json({ error: 'Error fetching investor right' });
  }
};

/**
 * Get all investor rights with optional filtering
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getAllInvestorRights = async (req, res) => {
  try {
    const { investorId, shareClassId, rightType, status } = req.query;
    const companyId = resolveTargetCompanyId(req);

    // Issue #950 / #832: a falsy companyId must mean "return nothing", never
    // "return every company's rows". `if (companyId) query.companyId = ...`
    // silently produced an unconstrained read whenever the company could not be
    // resolved — the same falsy-fallback shape as #834/#845/#848/#875. Admins
    // are exempt: resolveTargetCompanyId returns null for an admin with no
    // company, and platform-wide access is legitimate for them.
    const isAdmin950 = isAdminCaller(req);
    if (!companyId && !isAdmin950) {
      return res.status(200).json([]);
    }

    // Build query from filters
    const query = {};
    if (investorId) query.investorId = investorId;
    if (companyId) query.companyId = companyId;
    if (shareClassId) query.shareClassId = shareClassId;
    if (rightType) query.rightType = rightType;
    if (status) query.status = status;

    const investorRights = await databaseAdapter.find('InvestorRights', query, {
      sort: { createdAt: -1 }
    });

    res.status(200).json({ investorRights });
  } catch (error) {
    console.error('Error fetching investor rights:', error);
    res.status(500).json({ error: 'Error fetching investor rights' });
  }
};

/**
 * Update investor right by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.updateInvestorRight = async (req, res) => {
  try {
    const userId = req.user?.userId || 'system';

    // Issue #941: authorize before the write.
    if (!(await resolveOwnedRight(req, res))) return;

    // companyId is not client-assignable: allowing it through would let a
    // caller move a right into or out of their own company.
    delete req.body.companyId;

    const investorRight = await investorRightsService.updateRight(
      req.params.id,
      req.body,
      userId,
      // Issue #1060: the service enforces ownership itself now.
      serviceScopeFor(req)
    );

    if (!investorRight) {
      return res.status(404).json({ error: 'Investor right not found' });
    }

    res.status(200).json({ investorRight });
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    console.error('Error updating investor right:', error);
    res.status(500).json({ error: 'Error updating investor right' });
  }
};

/**
 * Delete investor right by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.deleteInvestorRight = async (req, res) => {
  try {
    // Issue #941: authorize before destroying the record. The old
    // `if (!investorRight)` guard could never fire anyway — findByIdAndDelete
    // returns an always-truthy deleted-count object — so a missing record
    // reported success exactly as a cross-tenant delete did.
    if (!(await resolveOwnedRight(req, res))) return;

    await databaseAdapter.findByIdAndDelete('InvestorRights', req.params.id);

    res.status(200).json({ message: 'Investor right deleted successfully' });
  } catch (error) {
    console.error('Error deleting investor right:', error);
    res.status(500).json({ error: 'Error deleting investor right' });
  }
};

/**
 * Exercise a right
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.exerciseRight = async (req, res) => {
  try {
    const userId = req.user?.userId || 'system';

    // Issue #941: resolve AND confirm the caller's company owns it. The
    // existence check was already here; the ownership check was not.
    const existingRight = await resolveOwnedRight(req, res);
    if (!existingRight) return;

    // Check if already exercised
    if (existingRight.status === 'EXERCISED') {
      return res.status(400).json({ error: 'Right has already been exercised' });
    }

    // Check if expired
    if (existingRight.expirationDate && new Date() > new Date(existingRight.expirationDate)) {
      return res.status(400).json({ error: 'Right has expired and cannot be exercised' });
    }

    const investorRight = await investorRightsService.exerciseRight(
      req.params.id,
      req.body,
      userId,
      // Issue #1060: the service enforces ownership itself now.
      serviceScopeFor(req)
    );

    res.status(200).json({
      message: 'Right exercised successfully',
      investorRight
    });
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    if (error.message.includes('expired') || error.message.includes('cannot be exercised')) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Error exercising right:', error);
    res.status(500).json({ error: 'Error exercising right' });
  }
};

/**
 * Get rights expiring within specified days
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getExpiringRights = async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 30;

    // Issue #941: this resolved to `req.query.companyId || null`, and the
    // service treats null as "every company" — so omitting the param returned
    // platform-wide expiring rights, and supplying another company's returned
    // theirs. Pin to the caller unless they are an admin tier.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId && !isAdminCaller(req)) {
      return res.status(200).json({ expiringRights: [], count: 0, daysAhead: days });
    }

    const expiringRights = await investorRightsService.findExpiringRights(days, companyId);

    res.status(200).json({
      expiringRights,
      count: expiringRights.length,
      daysAhead: days
    });
  } catch (error) {
    console.error('Error fetching expiring rights:', error);
    res.status(500).json({ error: 'Error fetching expiring rights' });
  }
};

/**
 * Check for conflicts with a proposed new right
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.checkConflicts = async (req, res) => {
  try {
    const { companyId, investorId, rightType, terms } = req.body;

    if (!companyId || !rightType) {
      return res.status(400).json({
        error: 'companyId and rightType are required'
      });
    }

    // Issue #941: companyId arrived from the body unchecked, and the conflict
    // result discloses which rights another company has already granted.
    if (!assertCompanyParam(req, res, companyId)) return;

    const conflicts = await investorRightsService.checkConflicts({
      companyId,
      investorId,
      rightType,
      terms
    });

    res.status(200).json({
      conflicts,
      hasConflicts: conflicts.length > 0
    });
  } catch (error) {
    console.error('Error checking conflicts:', error);
    res.status(500).json({ error: 'Error checking conflicts' });
  }
};

/**
 * Get rights by share class
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getRightsByShareClass = async (req, res) => {
  try {
    const { shareClassId } = req.params;

    // Issue #941: queried by shareClassId alone across every tenant.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId && !isAdminCaller(req)) {
      return res.status(200).json({ investorRights: [] });
    }

    const query = { shareClassId };
    if (companyId) query.companyId = companyId;

    const investorRights = await databaseAdapter.find('InvestorRights', query, {
      sort: { createdAt: -1 }
    });

    res.status(200).json({ investorRights });
  } catch (error) {
    console.error('Error fetching rights by share class:', error);
    res.status(500).json({ error: 'Error fetching rights by share class' });
  }
};

/**
 * Get audit history for a right
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getAuditHistory = async (req, res) => {
  try {
    const investorRight = await resolveOwnedRight(req, res);
    if (!investorRight) return;

    res.status(200).json({
      rightId: investorRight.rightId,
      auditLog: investorRight.auditLog || []
    });
  } catch (error) {
    console.error('Error fetching audit history:', error);
    res.status(500).json({ error: 'Error fetching audit history' });
  }
};

/**
 * Generate rights report for a company
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.generateReport = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Issue #941: the :companyId path param was trusted outright, so a manager
    // could pull another company's full investor-rights report.
    if (!assertCompanyParam(req, res, companyId)) return;

    const report = await investorRightsService.generateRightsReport(companyId);

    res.status(200).json({ report });
  } catch (error) {
    console.error('Error generating rights report:', error);
    res.status(500).json({ error: 'Error generating rights report' });
  }
};

/**
 * Waive a right
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.waiveRight = async (req, res) => {
  try {
    const userId = req.user?.userId || 'system';
    const { reason, documentReference } = req.body;

    // Issue #941: waiving another company's investor protection.
    const existingRight = await resolveOwnedRight(req, res);
    if (!existingRight) return;

    // Issue #973: waiveRight had no status guard at all, while its sibling
    // exerciseRight has had both of these checks since it was written. So an
    // already-EXERCISED right could be waived afterwards — rewriting the
    // record of a transfer that has already legally occurred — and an expired
    // right could be waived even though there was nothing left to waive.
    if (existingRight.status === 'EXERCISED') {
      return res.status(400).json({
        error: 'Right has already been exercised and cannot be waived'
      });
    }
    if (existingRight.status === 'WAIVED') {
      return res.status(400).json({ error: 'Right has already been waived' });
    }
    if (existingRight.expirationDate && new Date() > new Date(existingRight.expirationDate)) {
      return res.status(400).json({ error: 'Right has expired and cannot be waived' });
    }

    const investorRight = await investorRightsService.waiveRight(
      req.params.id,
      { reason, documentReference },
      userId,
      // Issue #1060: the service enforces ownership itself now.
      serviceScopeFor(req)
    );

    res.status(200).json({
      message: 'Right waived successfully',
      investorRight
    });
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    console.error('Error waiving right:', error);
    res.status(500).json({ error: 'Error waiving right' });
  }
};
