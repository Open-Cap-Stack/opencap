/**
 * Digital Signature Service
 * Issue #100: Build Digital Signature Workflow
 *
 * Service layer for managing digital signature workflows including:
 * - Signature request creation and management
 * - Provider abstraction (DocuSign, HelloSign, internal)
 * - Status tracking and callbacks
 * - Signing link generation
 */
const databaseAdapter = require('./databaseAdapter');
const { v4: uuidv4 } = require('uuid');

/**
 * Issue #981: request statuses from which no further signer activity is allowed.
 *
 * Once a request is completed, declined by any party, cancelled or voided by an
 * admin, or swept to expired, the signing window is closed for everyone — not
 * just for the signer who caused the transition. Without this guard the signing
 * path only looked at the individual signer's own status, so remaining signers
 * could append a 'signed' event after a terminal event and even flip a dead
 * request to 'completed'.
 *
 * Deliberately a deny-list of terminal states rather than an allow-list of
 * signable ones: rows written before `status` was consistently populated (and
 * callers that drive the service with partial fixtures) must keep working, and
 * any status the enum gains later is open-by-default rather than silently
 * blocking a live signature.
 */
const TERMINAL_REQUEST_STATUSES = ['completed', 'declined', 'cancelled', 'voided', 'expired'];

/**
 * Issue #976: fallback lifetime for a public signing token when the request
 * itself carries no expiry.
 *
 * A signing token normally expires WITH its request, so a signer's window
 * never outlives the document's. But `expiresAt` is nullable on the schema,
 * and a token with no expiry is a credential that works forever — emailed to
 * an external address, outside any account, revocable only by editing the row.
 * So an absent request expiry yields a bounded token rather than an immortal
 * one. 7 days matches the TTL #755 chose for SPV invite links, which are the
 * same kind of artefact: a forwardable link standing in for authentication.
 */
const SIGNING_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Issue #976: the ONE message that means "this link was real but has lapsed".
 *
 * Exported and compared by exact equality, because the controller has to tell
 * this case apart from the generic refusal in order to answer 410 rather than
 * 404 — and every other refusal must stay indistinguishable. A duplicated
 * literal in the controller worked but is the drift shape #984/#1352 keep
 * punishing: reword it in one file and the 410 path silently goes dead,
 * downgrading a "request a new link" into a "this link is not real".
 */
const LAPSED_LINK_MESSAGE = 'This signing link has expired. Please request a new one.';

/**
 * Throw if the request is in a status that forbids further signer activity.
 * @param {Object} request - The signature request row
 * @param {string} action - Human-readable action for the error message
 */
function assertRequestActionable(request, action) {
  if (TERMINAL_REQUEST_STATUSES.includes(request.status)) {
    throw new Error(`Cannot ${action} a signature request in ${request.status} status`);
  }
}

class DigitalSignatureService {
  /**
   * Create a new signature request
   * @param {Object} requestData - Signature request data
   * @returns {Object} Created signature request
   */
  static async createSignatureRequest(requestData) {
    const {
      documentId,
      documentType,
      documentModel,
      companyId,
      title,
      message,
      signers,
      signingOrder,
      provider,
      settings,
      originalDocument,
      createdBy,
      metadata
    } = requestData;

    // Validate required fields
    if (!documentId || !documentType || !companyId || !title || !signers || !createdBy) {
      throw new Error('Validation error: Missing required fields');
    }

    if (!signers.length) {
      throw new Error('Validation error: At least one signer is required');
    }

    // Generate unique signature ID
    const signatureId = `SIG-${uuidv4().slice(0, 8).toUpperCase()}`;

    // Prepare signer data with defaults
    const preparedSigners = signers.map((signer, index) => ({
      signerId: signer.signerId,
      name: signer.name,
      email: signer.email,
      role: signer.role,
      order: signer.order || index + 1,
      status: 'pending',
      remindersSent: 0
    }));

    // Create signature request data
    const signatureData = {
      signatureId,
      documentId,
      documentType,
      documentModel: documentModel || 'Document',
      companyId,
      title,
      message,
      signers: preparedSigners,
      signingOrder: signingOrder || 'parallel',
      status: 'draft',
      provider: provider || 'internal',
      settings: settings || {
        reminderEnabled: true,
        reminderDays: 3,
        maxReminders: 3,
        expirationDays: 30,
        requireInitials: false,
        allowDecline: true
      },
      originalDocument,
      auditTrail: [{
        event: 'created',
        timestamp: new Date(),
        userId: createdBy,
        metadata: { action: 'create' }
      }],
      createdBy,
      metadata,
      requestedAt: new Date()
    };

    // Handle external provider creation
    if (provider && provider !== 'internal') {
      const externalData = await this._createExternalSignatureRequest(provider, signatureData);
      signatureData.externalSignatureId = externalData.externalSignatureId;
      signatureData.externalData = externalData.data;
    }

    return await databaseAdapter.create('DigitalSignature', signatureData);
  }

  /**
   * Send a signature request to signers
   * @param {string} id - Signature request ID
   * @param {string} userId - User ID sending the request
   * @returns {Object} Updated signature request
   */
  static async sendSignatureRequest(id, userId) {
    const request = await databaseAdapter.findById('DigitalSignature', id);

    if (!request) {
      throw new Error('Signature request not found');
    }

    if (request.status !== 'draft') {
      throw new Error('Can only send requests in draft status');
    }

    // Calculate expiration date
    const expirationDays = request.settings?.expirationDays || 30;
    const expiresAt = new Date(Date.now() + (expirationDays * 24 * 60 * 60 * 1000));

    // Update signer statuses
    const updatedSigners = request.signers.map(signer => ({
      ...signer,
      status: signer.status === 'pending' ? 'sent' : signer.status,
      sentAt: signer.status === 'pending' ? new Date() : signer.sentAt
    }));

    // Add audit event
    const auditTrail = [
      ...(request.auditTrail || []),
      {
        event: 'sent',
        timestamp: new Date(),
        userId,
        metadata: { signersCount: updatedSigners.length }
      }
    ];

    // Update request
    return await databaseAdapter.findByIdAndUpdate('DigitalSignature', id, {
      status: 'sent',
      sentAt: new Date(),
      expiresAt,
      signers: updatedSigners,
      auditTrail,
      updatedBy: userId
    }, { new: true });
  }

  /**
   * Record a view event for a signer
   * @param {string} id - Signature request ID
   * @param {string} signerEmail - Signer's email
   * @param {string} ipAddress - IP address
   * @param {string} userAgent - User agent string
   * @returns {Object} Updated signature request
   */
  static async recordView(id, signerEmail, ipAddress, userAgent) {
    const request = await databaseAdapter.findById('DigitalSignature', id);

    if (!request) {
      throw new Error('Signature request not found');
    }

    const signerIndex = request.signers.findIndex(s => s.email === signerEmail);
    if (signerIndex === -1) {
      throw new Error('Signer not found');
    }

    const signer = request.signers[signerIndex];

    // Only update if not already viewed
    if (!signer.viewedAt) {
      const updatedSigners = [...request.signers];
      updatedSigners[signerIndex] = {
        ...signer,
        status: 'viewed',
        viewedAt: new Date()
      };

      const auditTrail = [
        ...(request.auditTrail || []),
        {
          event: 'viewed',
          timestamp: new Date(),
          signerEmail,
          ipAddress,
          userAgent
        }
      ];

      return await databaseAdapter.findByIdAndUpdate('DigitalSignature', id, {
        signers: updatedSigners,
        auditTrail
      }, { new: true });
    }

    return request;
  }

  /**
   * Record a signature
   * @param {string} id - Signature request ID
   * @param {string} signerEmail - Signer's email
   * @param {Object} signatureData - Signature data (signature image, initials)
   * @param {string} ipAddress - IP address
   * @param {string} userAgent - User agent string
   * @returns {Object} Updated signature request
   */
  static async recordSignature(id, signerEmail, signatureData, ipAddress, userAgent) {
    const request = await databaseAdapter.findById('DigitalSignature', id);

    if (!request) {
      throw new Error('Signature request not found');
    }

    // Issue #981: the whole request must still be open, not just this signer.
    assertRequestActionable(request, 'sign');

    const signerIndex = request.signers.findIndex(s => s.email === signerEmail);
    if (signerIndex === -1) {
      throw new Error('Signer not found');
    }

    const signer = request.signers[signerIndex];

    if (signer.status === 'signed') {
      throw new Error('Document already signed by this signer');
    }

    // Update signer with signature
    const updatedSigners = [...request.signers];
    updatedSigners[signerIndex] = {
      ...signer,
      status: 'signed',
      signedAt: new Date(),
      signatureData: {
        ...signatureData,
        ipAddress,
        userAgent,
        timestamp: new Date()
      }
    };

    // Check if all signers have signed
    const allSigned = updatedSigners.every(s => s.status === 'signed');

    const auditTrail = [
      ...(request.auditTrail || []),
      {
        event: 'signed',
        timestamp: new Date(),
        signerEmail,
        ipAddress,
        userAgent
      }
    ];

    // Add completed event if all signed
    if (allSigned) {
      auditTrail.push({
        event: 'completed',
        timestamp: new Date(),
        metadata: { totalSigners: updatedSigners.length }
      });
    }

    const updateData = {
      signers: updatedSigners,
      status: allSigned ? 'completed' : 'in_progress',
      auditTrail
    };

    if (allSigned) {
      updateData.completedAt = new Date();
    }

    return await databaseAdapter.findByIdAndUpdate('DigitalSignature', id, updateData, { new: true });
  }

  /**
   * Record a decline
   * @param {string} id - Signature request ID
   * @param {string} signerEmail - Signer's email
   * @param {string} reason - Decline reason
   * @param {string} ipAddress - IP address
   * @param {string} userAgent - User agent string
   * @returns {Object} Updated signature request
   */
  static async recordDecline(id, signerEmail, reason, ipAddress, userAgent) {
    const request = await databaseAdapter.findById('DigitalSignature', id);

    if (!request) {
      throw new Error('Signature request not found');
    }

    // Issue #981: a late decline must not rewrite a request that already
    // completed, or that an admin cancelled/voided, back to 'declined'.
    assertRequestActionable(request, 'decline');

    const signerIndex = request.signers.findIndex(s => s.email === signerEmail);
    if (signerIndex === -1) {
      throw new Error('Signer not found');
    }

    const updatedSigners = [...request.signers];
    updatedSigners[signerIndex] = {
      ...request.signers[signerIndex],
      status: 'declined',
      declinedAt: new Date(),
      declineReason: reason
    };

    const auditTrail = [
      ...(request.auditTrail || []),
      {
        event: 'declined',
        timestamp: new Date(),
        signerEmail,
        reason,
        ipAddress,
        userAgent
      }
    ];

    return await databaseAdapter.findByIdAndUpdate('DigitalSignature', id, {
      signers: updatedSigners,
      status: 'declined',
      auditTrail
    }, { new: true });
  }

  /**
   * Cancel a signature request
   * @param {string} id - Signature request ID
   * @param {string} userId - User ID cancelling the request
   * @param {string} reason - Cancellation reason
   * @returns {Object} Updated signature request
   */
  static async cancelSignatureRequest(id, userId, reason) {
    const request = await databaseAdapter.findById('DigitalSignature', id);

    if (!request) {
      throw new Error('Signature request not found');
    }

    if (['completed', 'cancelled', 'voided'].includes(request.status)) {
      throw new Error(`Cannot cancel request in ${request.status} status`);
    }

    const auditTrail = [
      ...(request.auditTrail || []),
      {
        event: 'cancelled',
        timestamp: new Date(),
        userId,
        reason
      }
    ];

    return await databaseAdapter.findByIdAndUpdate('DigitalSignature', id, {
      status: 'cancelled',
      cancelledAt: new Date(),
      auditTrail,
      updatedBy: userId
    }, { new: true });
  }

  /**
   * Expire signature requests that have passed their expiration date
   * @returns {Object} Result with count of expired requests
   */
  /**
   * Issue #1322: expire overdue signature requests, confined to one company.
   *
   * The filter carried NO companyId term, so this swept every tenant's
   * overdue `sent`/`in_progress` requests — flipping each to `expired`,
   * marking every pending/sent/viewed signer `expired`, and appending an
   * audit event. The route admits four per-company roles (#1007/#1008), so
   * any company's manager could terminate every other tenant's in-progress
   * legal signature workflows — offer letters, SAFEs, board resolutions — in
   * a single call.
   *
   * Worse than a plain cross-tenant write, it is self-concealing: the forged
   * expiry appends a legitimate-looking `expired` audit entry, so the victim's
   * trail reads as the workflow lapsing on schedule rather than being
   * terminated by an outsider.
   *
   * Scoped at the QUERY rather than by filtering the result, so the victim's
   * rows are never read — on a sweep, read-then-skip is one refactor away from
   * read-then-write. The per-row re-check below is not redundant either:
   * ZeroDB filters are substring-style rather than exact (#979), so a filtered
   * read can still surface a neighbouring tenant's rows.
   *
   * @param {string|null} [companyId] - confine the sweep to this company;
   *   null/undefined keeps the platform-wide sweep, for platform callers.
   * @returns {Object} { expiredCount }
   */
  static async expireSignatureRequests(companyId = null) {
    const now = new Date();

    // Find expired requests
    const filter = {
      status: { $in: ['sent', 'in_progress'] },
      expiresAt: { $lt: now }
    };
    if (companyId) filter.companyId = companyId;

    const found = await databaseAdapter.find('DigitalSignature', filter);

    // Exact-match post-filter (#979). A row with NO companyId is also withheld
    // from a scoped caller: DigitalSignature declares companyId as required, so
    // an untenanted row is corrupt data rather than a deliberate global
    // (#970). A platform caller still reaches it — that is the recovery path.
    const expiredRequests = companyId
      ? (found || []).filter((r) => r.companyId && String(r.companyId) === String(companyId))
      : (found || []);

    let expiredCount = 0;

    for (const request of expiredRequests) {
      // Update each signer status
      const updatedSigners = request.signers.map(signer => ({
        ...signer,
        status: ['pending', 'sent', 'viewed'].includes(signer.status) ? 'expired' : signer.status
      }));

      const auditTrail = [
        ...(request.auditTrail || []),
        {
          event: 'expired',
          timestamp: now,
          metadata: { expiresAt: request.expiresAt }
        }
      ];

      await databaseAdapter.findByIdAndUpdate('DigitalSignature', request._id, {
        status: 'expired',
        signers: updatedSigners,
        auditTrail
      });

      expiredCount++;
    }

    return { expiredCount };
  }

  /**
   * Send a reminder to a signer
   * @param {string} id - Signature request ID
   * @param {string} signerEmail - Signer's email
   * @param {string} userId - User ID sending the reminder
   * @returns {Object} Updated signature request
   */
  static async sendReminder(id, signerEmail, userId) {
    const request = await databaseAdapter.findById('DigitalSignature', id);

    if (!request) {
      throw new Error('Signature request not found');
    }

    const signerIndex = request.signers.findIndex(s => s.email === signerEmail);
    if (signerIndex === -1) {
      throw new Error('Signer not found');
    }

    const signer = request.signers[signerIndex];

    if (signer.status === 'signed') {
      throw new Error('Signer has already signed');
    }

    // Issue #981: never nag a signer to sign a request that is already dead.
    assertRequestActionable(request, 'send a reminder for');

    const maxReminders = request.settings?.maxReminders || 3;
    if ((signer.remindersSent || 0) >= maxReminders) {
      throw new Error('Maximum reminders already sent');
    }

    const updatedSigners = [...request.signers];
    updatedSigners[signerIndex] = {
      ...signer,
      remindersSent: (signer.remindersSent || 0) + 1,
      lastReminderAt: new Date()
    };

    const auditTrail = [
      ...(request.auditTrail || []),
      {
        event: 'reminder_sent',
        timestamp: new Date(),
        signerEmail,
        userId,
        metadata: { reminderCount: updatedSigners[signerIndex].remindersSent }
      }
    ];

    return await databaseAdapter.findByIdAndUpdate('DigitalSignature', id, {
      signers: updatedSigners,
      auditTrail
    }, { new: true });
  }

  /**
   * Generate a signing link for a signer
   * @param {string} id - Signature request ID
   * @param {string} signerEmail - Signer's email
   * @returns {Object} Signing link details
   */
  static async generateSigningLink(id, signerEmail) {
    const request = await databaseAdapter.findById('DigitalSignature', id);

    if (!request) {
      throw new Error('Signature request not found');
    }

    const signer = request.signers.find(s => s.email === signerEmail);
    if (!signer) {
      throw new Error('Signer not found');
    }

    // For external providers, return the external signing URL
    if (request.provider !== 'internal' && request.externalData?.signingUrls?.[signerEmail]) {
      return {
        signingUrl: request.externalData.signingUrls[signerEmail],
        provider: request.provider,
        expiresAt: request.expiresAt
      };
    }

    // Issue #976: the token is now PERSISTED against the signer.
    //
    // THE BUG THIS FIXES. This previously did `const signingToken = uuidv4()`
    // and returned it without storing it anywhere — the DigitalSignature
    // schema had no token field at all. So #648's "magic link" was unverifiable
    // by construction, not merely unrouted: every call minted a fresh,
    // unrecorded uuid, and a public route would have had nothing to compare
    // against. #976 reports the missing route; the missing persistence is why
    // adding a route alone would not have worked.
    //
    // PER-SIGNER, NOT PER-REQUEST. A request carries a `signers` array and each
    // signer receives their own link. One request-level token would let whoever
    // received a link sign as any other signer — for an unauthenticated caller
    // the token IS the identity, so it has to identify WHO is signing.
    //
    // REUSED IF ALREADY ISSUED AND STILL VALID. Re-minting on every call would
    // silently invalidate the link already sitting in someone's inbox, and
    // "resend the signing link" is precisely when this gets called again.
    const now = Date.now();
    const existingToken = signer.signingToken;
    const existingExpiry = signer.signingTokenExpiry
      ? new Date(signer.signingTokenExpiry).getTime()
      : 0;
    const reusable = existingToken && existingExpiry > now;

    const signingToken = reusable ? existingToken : uuidv4();

    // The link expires with the request, so a signer's window never outlives
    // the document's. Falls back to a bounded TTL when the request carries no
    // expiry rather than minting a token that never dies.
    const requestExpiry = request.expiresAt ? new Date(request.expiresAt).getTime() : 0;
    const signingTokenExpiry = new Date(
      requestExpiry > now ? requestExpiry : now + SIGNING_TOKEN_TTL_MS
    );

    if (!reusable) {
      const updatedSigners = request.signers.map((s) => (
        s.email === signerEmail
          ? { ...s, signingToken, signingTokenExpiry }
          : s
      ));
      await databaseAdapter.findByIdAndUpdate(
        'DigitalSignature',
        id,
        { signers: updatedSigners },
        { new: true }
      );
    }

    const baseUrl = process.env.APP_BASE_URL || 'http://localhost:5000';
    const signingUrl = `${baseUrl}/sign/${request.signatureId}/${signingToken}`;

    return {
      signingUrl,
      provider: 'internal',
      expiresAt: request.expiresAt,
      token: signingToken
    };
  }

  /**
   * Issue #976: resolve a public signing token to the request and the signer
   * who holds it. This is the AUTHENTICATION step for the unauthenticated
   * signing routes — the token stands in for `req.user`.
   *
   * Pinned to BOTH the signatureId and the token, so a token that is valid on
   * one request cannot be replayed against another (the same reasoning as
   * SPVDocument's download route pinning docId together with spvId).
   *
   * A MISSING OR EMPTY TOKEN IS REFUSED BEFORE ANY COMPARISON. Signers who
   * were never issued a link carry no `signingToken`, so a loose match would
   * make `undefined === undefined` authenticate a caller who supplied nothing
   * — as whichever signer happens to sit first in the array.
   *
   * #981's `assertRequestActionable` is reused rather than reimplemented: a
   * completed, cancelled, voided, declined or expired request must not be
   * actionable, and a public token must not become the way around that.
   *
   * Errors are deliberately uniform ('Invalid or expired signing link') for
   * every not-your-token case, so the endpoint cannot be used to discover
   * which signatureIds or tokens exist. The expiry case is distinguishable
   * because a signer whose link has lapsed needs to be told to request a new
   * one rather than left thinking the link was never real.
   *
   * @param {string} signatureId - the signatureId from the public URL
   * @param {string} token - the signing token from the public URL
   * @returns {Promise<{request: Object, signer: Object}>}
   */
  static async resolveSigningToken(signatureId, token) {
    if (!token || typeof token !== 'string' || token.trim() === '') {
      throw new Error('Invalid or expired signing link');
    }
    if (!signatureId || typeof signatureId !== 'string' || signatureId.trim() === '') {
      throw new Error('Invalid or expired signing link');
    }

    const request = await databaseAdapter.findById('DigitalSignature', signatureId);
    if (!request) {
      throw new Error('Invalid or expired signing link');
    }

    const signer = (request.signers || []).find(
      (s) => s && s.signingToken && String(s.signingToken) === String(token)
    );
    if (!signer) {
      throw new Error('Invalid or expired signing link');
    }

    const expiry = signer.signingTokenExpiry
      ? new Date(signer.signingTokenExpiry).getTime()
      : 0;
    if (!expiry || expiry <= Date.now()) {
      throw new Error(LAPSED_LINK_MESSAGE);
    }

    // Reuses #981's rule rather than restating it.
    assertRequestActionable(request, 'sign');

    return { request, signer };
  }

  /**
   * Get the status of a signature request
   * @param {string} id - Signature request ID
   * @returns {Object} Status details
   */
  static async getSignatureStatus(id) {
    const request = await databaseAdapter.findById('DigitalSignature', id);

    if (!request) {
      throw new Error('Signature request not found');
    }

    const signedCount = request.signers.filter(s => s.status === 'signed').length;
    const totalSigners = request.signers.length;
    const progress = totalSigners > 0 ? Math.round((signedCount / totalSigners) * 100) : 0;

    return {
      signatureId: request.signatureId,
      status: request.status,
      signedCount,
      totalSigners,
      progress,
      signers: request.signers.map(s => ({
        email: s.email,
        name: s.name,
        status: s.status,
        viewedAt: s.viewedAt,
        signedAt: s.signedAt
      })),
      sentAt: request.sentAt,
      expiresAt: request.expiresAt,
      completedAt: request.completedAt
    };
  }

  /**
   * Get the audit trail for a signature request
   * @param {string} id - Signature request ID
   * @returns {Array} Audit trail events
   */
  static async getAuditTrail(id) {
    const request = await databaseAdapter.findById('DigitalSignature', id);

    if (!request) {
      throw new Error('Signature request not found');
    }

    return request.auditTrail || [];
  }

  /**
   * Handle a callback from an external signature provider
   * @param {Object} webhookPayload - Webhook payload from provider
   * @returns {Object} Processing result
   */
  static async handleProviderCallback(webhookPayload) {
    const { type, externalSignatureId, signerEmail, timestamp } = webhookPayload;

    if (!externalSignatureId) {
      throw new Error('Invalid webhook payload: missing externalSignatureId');
    }

    // Find the signature request by external ID
    const request = await databaseAdapter.findOne('DigitalSignature', {
      externalSignatureId
    });

    if (!request) {
      throw new Error('Signature request not found for external ID');
    }

    // Process based on webhook type
    switch (type) {
      case 'signature_completed':
      case 'signer_complete':
        if (signerEmail) {
          await this.recordSignature(
            request._id,
            signerEmail,
            { externalSignature: true, timestamp },
            'external',
            'external_provider'
          );
        }
        break;

      case 'signature_declined':
      case 'signer_declined':
        if (signerEmail) {
          await this.recordDecline(
            request._id,
            signerEmail,
            webhookPayload.reason || 'Declined via external provider',
            'external',
            'external_provider'
          );
        }
        break;

      case 'envelope_completed':
      case 'all_signed':
        // All signers have completed - mark as completed
        await databaseAdapter.findByIdAndUpdate('DigitalSignature', request._id, {
          status: 'completed',
          completedAt: new Date()
        });
        break;

      case 'envelope_voided':
      case 'request_cancelled':
        await databaseAdapter.findByIdAndUpdate('DigitalSignature', request._id, {
          status: 'voided',
          voidedAt: new Date()
        });
        break;

      default:
        // Log unknown event type
        console.log(`Unknown webhook event type: ${type}`);
    }

    return {
      success: true,
      signatureId: request.signatureId,
      processedEvent: type
    };
  }

  /**
   * Create an external signature request with a provider
   * @private
   * @param {string} provider - Provider name
   * @param {Object} signatureData - Signature request data
   * @returns {Object} External provider response
   */
  static async _createExternalSignatureRequest(provider, signatureData) {
    // Provider-specific implementation would go here
    // For now, return mock external ID
    const externalId = `${provider}_${uuidv4().slice(0, 12)}`;

    switch (provider) {
      case 'docusign':
        // DocuSign API integration would go here
        return {
          externalSignatureId: externalId,
          data: {
            envelopeId: externalId,
            provider: 'docusign',
            signingUrls: {}
          }
        };

      case 'hellosign':
        // HelloSign API integration would go here
        return {
          externalSignatureId: externalId,
          data: {
            signatureRequestId: externalId,
            provider: 'hellosign',
            signingUrls: {}
          }
        };

      case 'pandadoc':
        // PandaDoc API integration would go here
        return {
          externalSignatureId: externalId,
          data: {
            documentId: externalId,
            provider: 'pandadoc',
            signingUrls: {}
          }
        };

      default:
        throw new Error(`Unknown signature provider: ${provider}`);
    }
  }
}

module.exports = DigitalSignatureService;
module.exports.LAPSED_LINK_MESSAGE = LAPSED_LINK_MESSAGE;
