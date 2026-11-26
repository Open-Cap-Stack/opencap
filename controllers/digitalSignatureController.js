/**
 * Digital Signature Controller
 * Issue #100: Build Digital Signature Workflow
 *
 * API controller for managing digital signature workflows including:
 * - CRUD operations for signature requests
 * - Signing operations (view, sign, decline)
 * - Status and audit trail retrieval
 * - Webhook handling for external providers
 */
const databaseAdapter = require('../services/databaseAdapter');
const DigitalSignatureService = require('../services/digitalSignatureService');

const { resolveTargetCompanyId, assertCompanyOwnership,
  PLATFORM_ROLES,
} = require('../middleware/companyScope');

// Roles with legitimate platform-wide access. Matches the set
// assertCompanyOwnership() and resolveTargetCompanyId() use, so the list
// endpoints and the by-ID endpoints agree on who may cross tenants.
// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const ADMIN_ROLES = PLATFORM_ROLES;

/**
 * Resolve the signature request named by :id and confirm it belongs to the
 * caller's company before any read or mutation (issue #954).
 *
 * Every by-ID route in routes/v1/digitalSignatureRoutes.js is gated by
 * hasRole(['super_admin','admin','founder','manager','service_provider']),
 * which only proves the caller holds one of those roles at SOME company. None
 * of these handlers compared the resolved record's companyId to the caller's,
 * so a manager at Company A could read, update, delete, send, sign, decline,
 * cancel, void, remind on, or DOWNLOAD the executed PDF of Company B's legal
 * signature requests by id alone.
 *
 * Returns the record when access is allowed, or null once a 403/404 has been
 * sent — callers must bail out immediately on null and must not fall through.
 *
 * assertCompanyOwnership() preserves platform-wide access for admin and
 * super_admin, matching how it behaves everywhere else in this codebase.
 *
 * @param {Object} req - Express request (reads req.params.id)
 * @param {Object} res - Express response
 * @returns {Promise<Object|null>} The authorized record, or null if refused
 */
const resolveOwnedRequest = async (req, res) => {
  const request = await databaseAdapter.findById('DigitalSignature', req.params.id);
  if (!request) {
    res.status(404).json({ message: 'Signature request not found' });
    return null;
  }
  if (!assertCompanyOwnership(req, res, request)) {
    return null;
  }
  return request;
};
/**
 * Create a new signature request
 */
exports.createSignatureRequest = async (req, res) => {
  try {
    // The JWT already won over req.body.companyId, but a caller with no company
    // scope of their own could still inject one and create a signature request
    // under another tenant. resolveTargetCompanyId honours a body override only
    // for admin/super_admin (issue #954, same shape as #795/#943).
    req.body.companyId = resolveTargetCompanyId(req);
    const requestData = {
      ...req.body,
      createdBy: req.user?._id || req.body.createdBy
    };

    const signatureRequest = await DigitalSignatureService.createSignatureRequest(requestData);
    res.status(201).json(signatureRequest);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get all signature requests with optional filters
 */
exports.getSignatureRequests = async (req, res) => {
  try {
    const { status, documentId, documentType, provider } = req.query;
    const companyId = resolveTargetCompanyId(req);

    // Issue #950 / #832: a falsy companyId must mean "return nothing", never
    // "return every company's rows". `if (companyId) query.companyId = ...`
    // silently produced an unconstrained read whenever the company could not be
    // resolved — the same falsy-fallback shape as #834/#845/#848/#875. Admins
    // are exempt: resolveTargetCompanyId returns null for an admin with no
    // company, and platform-wide access is legitimate for them.
    const isAdmin950 = ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());
    if (!companyId && !isAdmin950) {
      return res.status(200).json({ success: true, data: [] });
    }
    const query = {};

    if (companyId) query.companyId = companyId;
    if (status) query.status = status;
    if (documentId) query.documentId = documentId;
    if (documentType) query.documentType = documentType;
    if (provider) query.provider = provider;

    const requests = await databaseAdapter.find('DigitalSignature', query);
    res.status(200).json(requests);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get signature request by ID
 */
exports.getSignatureRequestById = async (req, res) => {
  try {
    const request = await resolveOwnedRequest(req, res);
    if (!request) return;

    res.status(200).json(request);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update signature request
 */
exports.updateSignatureRequest = async (req, res) => {
  try {
    // Issue #954: check ownership BEFORE the update, not after — the previous
    // code mutated the row first and only then inspected the result, so a
    // cross-tenant write had already landed by the time anything was checked.
    const existing = await resolveOwnedRequest(req, res);
    if (!existing) return;

    // companyId is not client-assignable: letting it through would allow a
    // caller to move a request into or out of their own tenant.
    const update = { ...req.body };
    delete update.companyId;

    await databaseAdapter.findByIdAndUpdate(
      'DigitalSignature',
      req.params.id,
      update,
      { new: true }
    );

    // findByIdAndUpdate returns ZeroDB's modified-count object rather than the
    // row, so re-read to answer with the updated record (same shape as #961).
    const request = await databaseAdapter.findById('DigitalSignature', req.params.id);
    res.status(200).json(request);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Delete signature request
 */
exports.deleteSignatureRequest = async (req, res) => {
  try {
    // Issue #954: ownership check before the delete. The old `if (!request)`
    // guard after findByIdAndDelete could never fire anyway — that call returns
    // a deleted-count object, which is always truthy — so a missing record
    // reported success just as a cross-tenant delete did.
    const existing = await resolveOwnedRequest(req, res);
    if (!existing) return;

    await databaseAdapter.findByIdAndDelete('DigitalSignature', req.params.id);
    res.status(200).json({ message: 'Signature request deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Send signature request to signers
 */
exports.sendSignatureRequest = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const userId = req.user?._id || req.body.userId;
    const result = await DigitalSignatureService.sendSignatureRequest(req.params.id, userId);
    res.status(200).json(result);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Record a view event for a signer
 */
exports.recordView = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const { signerEmail } = req.body;
    const ipAddress = req.ip || req.connection?.remoteAddress;
    const userAgent = req.headers?.['user-agent'] || '';

    const result = await DigitalSignatureService.recordView(
      req.params.id,
      signerEmail,
      ipAddress,
      userAgent
    );

    res.status(200).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Record a signature
 */
exports.recordSignature = async (req, res) => {
  try {
    // Recording a signature on another tenant's legal document is the most
    // consequential write in this file (issue #954).
    if (!(await resolveOwnedRequest(req, res))) return;

    const { signerEmail, signatureData } = req.body;
    const ipAddress = req.ip || req.connection?.remoteAddress;
    const userAgent = req.headers?.['user-agent'] || '';

    const result = await DigitalSignatureService.recordSignature(
      req.params.id,
      signerEmail,
      signatureData,
      ipAddress,
      userAgent
    );

    res.status(200).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Record a decline
 */
exports.recordDecline = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const { signerEmail, reason } = req.body;
    const ipAddress = req.ip || req.connection?.remoteAddress;
    const userAgent = req.headers?.['user-agent'] || '';

    const result = await DigitalSignatureService.recordDecline(
      req.params.id,
      signerEmail,
      reason,
      ipAddress,
      userAgent
    );

    res.status(200).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Cancel a signature request
 */
exports.cancelSignatureRequest = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const userId = req.user?._id || req.body.userId;
    const { reason } = req.body;

    const result = await DigitalSignatureService.cancelSignatureRequest(
      req.params.id,
      userId,
      reason
    );

    res.status(200).json(result);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Send a reminder to a signer
 */
exports.sendReminder = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const { signerEmail } = req.body;
    const userId = req.user?._id || req.body.userId;

    const result = await DigitalSignatureService.sendReminder(
      req.params.id,
      signerEmail,
      userId
    );

    res.status(200).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get a signing link for a signer
 */
exports.getSigningLink = async (req, res) => {
  try {
    // A signing link is a bearer credential for the document, so handing one
    // out for another tenant's request is a credential leak (issue #954).
    if (!(await resolveOwnedRequest(req, res))) return;

    const { signerEmail } = req.query;

    const result = await DigitalSignatureService.generateSigningLink(
      req.params.id,
      signerEmail
    );

    res.status(200).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get signature status with progress
 */
exports.getSignatureStatus = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const result = await DigitalSignatureService.getSignatureStatus(req.params.id);
    res.status(200).json(result);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get audit trail for a signature request
 */
exports.getAuditTrail = async (req, res) => {
  try {
    if (!(await resolveOwnedRequest(req, res))) return;

    const auditTrail = await DigitalSignatureService.getAuditTrail(req.params.id);
    res.status(200).json({
      signatureId: req.params.id,
      auditTrail
    });
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Handle webhook callback from external provider
 */
exports.handleProviderCallback = async (req, res) => {
  try {
    const result = await DigitalSignatureService.handleProviderCallback(req.body);
    res.status(200).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get signature requests by signer email
 */
exports.getRequestsBySignerEmail = async (req, res) => {
  try {
    const { email, status } = req.query;

    // Issue #954: this queried by signer email alone across every tenant, so
    // any privileged caller could enumerate a signer's requests at other
    // companies. Scope it the same way getSignatureRequests above does.
    const companyId = resolveTargetCompanyId(req);
    const isAdmin = ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());
    if (!companyId && !isAdmin) {
      return res.status(200).json([]);
    }

    const query = { 'signers.email': email };
    if (companyId) query.companyId = companyId;
    if (status) {
      query['signers.status'] = status;
    }

    const requests = await databaseAdapter.find('DigitalSignature', query);
    res.status(200).json(requests);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Void a signature request
 */
exports.voidSignatureRequest = async (req, res) => {
  try {
    const userId = req.user?._id || req.body.userId;
    const { reason } = req.body;

    // Issue #954: this already resolved the record but never checked whose it
    // was before voiding it.
    const request = await resolveOwnedRequest(req, res);
    if (!request) return;

    const auditTrail = [
      ...(request.auditTrail || []),
      {
        event: 'voided',
        timestamp: new Date(),
        userId,
        reason
      }
    ];

    const result = await databaseAdapter.findByIdAndUpdate(
      'DigitalSignature',
      req.params.id,
      {
        status: 'voided',
        voidedAt: new Date(),
        auditTrail,
        updatedBy: userId
      },
      { new: true }
    );

    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get pending signature requests due for expiration
 */
exports.getExpiringRequests = async (req, res) => {
  try {
    const { days = 7 } = req.query;
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() + parseInt(days));

    // Issue #954: unscoped, so this listed every tenant's expiring requests.
    const companyId = resolveTargetCompanyId(req);
    const isAdmin = ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());
    if (!companyId && !isAdmin) {
      return res.status(200).json([]);
    }

    const query = {
      status: { $in: ['sent', 'in_progress'] },
      expiresAt: { $lte: cutoffDate, $gt: new Date() }
    };
    if (companyId) query.companyId = companyId;

    const requests = await databaseAdapter.find('DigitalSignature', query);

    res.status(200).json(requests);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Process expired signature requests
 */
exports.processExpiredRequests = async (req, res) => {
  try {
    const result = await DigitalSignatureService.expireSignatureRequests();
    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Download signed document
 */
exports.downloadSignedDocument = async (req, res) => {
  try {
    // Issue #954: the only gate here was `status === 'completed'`, so any
    // privileged caller could pull the download URL for another tenant's
    // fully-executed legal document. Ownership is checked first now.
    const request = await resolveOwnedRequest(req, res);
    if (!request) return;

    if (request.status !== 'completed') {
      return res.status(400).json({ message: 'Document not yet fully signed' });
    }

    if (!request.signedDocument?.url) {
      return res.status(404).json({ message: 'Signed document not available' });
    }

    // Add audit event for download
    const auditTrail = [
      ...(request.auditTrail || []),
      {
        event: 'document_downloaded',
        timestamp: new Date(),
        userId: req.user?._id,
        ipAddress: req.ip
      }
    ];

    await databaseAdapter.findByIdAndUpdate('DigitalSignature', req.params.id, { auditTrail });

    res.status(200).json({
      downloadUrl: request.signedDocument.url,
      filename: request.signedDocument.filename
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
