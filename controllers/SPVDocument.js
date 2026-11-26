/**
 * SPV Document Controller
 * Issue #269: SPV Document & Timeline Backend Endpoints
 *
 * Endpoints for listing, uploading, deleting documents and
 * sending signature reminders on a per-SPV basis.
 */

const fs = require('fs');
const SPVDocument = require('../models/SPVDocument');
// Issue #1489: the shared version-asserted keyed merge (#1361's primitive).
const { guardedMerge } = require('../models/base/guardedTransition');
const SPVTimeline = require('../models/SPVTimeline');
const SPV = require('../models/SPV');

/**
 * Document categories an LP may read the BYTES of — Issue #902.
 *
 * listDocuments returns every category to an LP today, and seeing that a
 * compliance filing exists is a smaller step than reading it. The GP's own
 * compliance filings are not LP material, so the read endpoint draws the line
 * the list does not. 'Deal documents', 'Data room' and 'LP documents' are all
 * things an LP is given in a real raise.
 */
const LP_READABLE_CATEGORIES = ['Deal documents', 'Data room', 'LP documents'];

/**
 * Sanitise a filename for a Content-Disposition header.
 *
 * The filename comes from whatever the uploader named their file, and it is
 * being assembled into a response header. CR/LF would split the header (and
 * let an uploader inject headers of their own); a double quote would
 * prematurely close the quoted-string and let them forge a disposition. Both
 * are stripped rather than escaped, since neither is meaningful in a filename.
 *
 * Issue #1352: this helper was CORRECT but private, and so was
 * taxDocumentController's near-equivalent `sanitizeFilename` — which is exactly
 * why neither reached the five other download handlers that had the same bug.
 * Now re-exported from the shared util, which additionally runs path.basename()
 * first (the protection taxDocumentController had and this one did not), so
 * this call site is strictly better protected than before and there is one
 * implementation left to keep correct instead of three.
 */
const { safeHeaderFilename } = require('../utils/safeHeaderFilename');

/**
 * Authenticate a download request that could not set an Authorization header.
 *
 * An inline document viewer is an <iframe src> or <img src>, and a browser
 * sends neither custom headers nor, cross-origin, the session. The regular
 * document download endpoint solved this the same way
 * (documentController.authenticateDownloadToken) and the frontend already
 * knows the ?token= convention, so SPV documents follow it rather than
 * inventing a second scheme.
 *
 * Returns true when req.user is populated; false after sending a 401.
 */
async function authenticateDownloadToken(req, res) {
  if (req.user) return true;

  const token = req.query?.token;
  if (!token) {
    res.status(401).json({
      message: 'Authentication required. Provide an Authorization header or ?token query param.',
    });
    return false;
  }

  try {
    const jwt = require('jsonwebtoken');
    if (!process.env.JWT_SECRET) {
      throw new Error('JWT_SECRET environment variable is required');
    }
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const tokenUserId = decoded.userId || decoded.sub;
    req.user = {
      userId: tokenUserId,
      id: tokenUserId,
      _id: tokenUserId,
      email: decoded.email,
      // No role default of 'admin' — an unspecified role must be the LEAST
      // privileged reading, or a token minted without one would escalate.
      role: decoded.role || 'employee',
      companyId: decoded.companyId || null,
    };
    return true;
  } catch (err) {
    res.status(401).json({ message: 'Invalid or expired token' });
    return false;
  }
}

// Issue #915: verifySPVOwnership is imported from middleware/spvAccessMiddleware
// rather than defined here. This file carried its own copy whose company
// comparison was skipped entirely for `role === 'admin'` — and `admin` is
// company-scoped since #1007/#1008, so any company's own admin reached every
// other company's SPVs. Three controllers each had a copy (two byte-identical),
// which is the #984 shape: one definition now, so the next correction reaches
// all three.
const { verifySPVOwnership, resolveSPVForLPOrStaff } = require('../middleware/spvAccessMiddleware');

/**
 * GET /api/v1/spv/:id/documents
 * List all documents for a given SPV, scoped by companyId.
 */
exports.listDocuments = async (req, res) => {
  try {
    const { id: spvId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    // Issue #892: an LP proved by requireLPMembership is authorised by that
    // membership, not by a company match against the SPONSOR's company — which
    // no LP has. The helper also returns the row filter, because the previous
    // `companyId ? { companyId } : {}` narrowed super_admin to its own company
    // and would have left a fixed-403 LP with a permanently empty list, which
    // reads as "this SPV has no documents" rather than as a bug.
    const { filter, error } = await resolveSPVForLPOrStaff(req, res, spvId);
    if (error) return;

    const documents = await SPVDocument.findBySPV(spvId, filter);

    // Issue #902: hand the client a real link per row, and never ship the file
    // bytes in a list response — a data room listing would otherwise return
    // every document's full contents on one request.
    const projected = (documents || []).map((doc) => {
      const { fileContentBase64, ...rest } = doc || {};
      const docId = doc.row_id || doc._id || doc.id;
      return {
        ...rest,
        // null, not a URL, for a metadata-only row: a link that is certain to
        // 404 is the dead-href problem in a different costume.
        downloadUrl: fileContentBase64 && docId
          ? `/api/v1/spv/${spvId}/documents/${docId}/download`
          : null,
        hasFile: !!fileContentBase64,
      };
    });

    res.status(200).json({ documents: projected });
  } catch (error) {
    res.status(500).json({ message: 'Failed to list documents', error: error.message });
  }
};

/**
 * POST /api/v1/spv/:id/documents
 * Upload a document for an SPV. Accepts multipart FormData with fields:
 *   - name: document name
 *   - category: document category
 *   - file: the uploaded file (handled by multer middleware)
 */
exports.uploadDocument = async (req, res) => {
  try {
    const { id: spvId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    const { error } = await verifySPVOwnership(req, res, spvId);
    if (error) return;

    const name = req.body.name;
    if (!name) {
      return res.status(400).json({ message: 'Document name is required' });
    }

    const category = req.body.category || 'Deal documents';
    if (!SPVDocument.validators.isValidCategory(category)) {
      return res.status(400).json({
        message: `Invalid category. Must be one of: ${SPVDocument.VALID_CATEGORIES.join(', ')}`
      });
    }

    const companyId = req.user?.companyId;
    const userId = req.user?.id || req.user?.userId;
    const userName = req.user?.name || req.user?.email || 'Unknown';

    // Build file metadata from the multer upload if present.
    //
    // Issue #902: this previously stored ONLY req.file.path — a path under
    // /tmp/uploads/spv-docs on Railway. Railway's filesystem is ephemeral, so
    // those bytes are gone on the next deploy or restart, and the stored
    // "url" then points at nothing. That is the real reason there was no
    // working view/download: there was nothing durable to serve, so a link
    // would have 404'd even once one existed.
    //
    // Issue #235 already solved exactly this for regular documents by reading
    // the upload into the row as base64. Doing the same here, rather than
    // inventing a different storage path, means SPV documents behave the same
    // way under the same operational constraints.
    let fileName = '';
    let fileUrl = '';
    let fileContentBase64;
    let contentType;
    let fileSize;

    if (req.file) {
      fileName = req.file.originalname || req.file.filename || '';
      fileUrl = req.file.path || req.file.location || '';
      contentType = req.file.mimetype || 'application/octet-stream';
      fileSize = req.file.size;

      if (req.file.buffer) {
        // Memory storage, if the upload middleware is ever switched over.
        fileContentBase64 = req.file.buffer.toString('base64');
      } else if (req.file.path) {
        try {
          fileContentBase64 = fs.readFileSync(req.file.path).toString('base64');
        } catch (readErr) {
          // Fall through with no embedded content rather than failing the
          // upload — the metadata row is still worth creating, and
          // downloadDocument answers an explicit "re-upload" message for a
          // row with no bytes rather than a bare 404.
        }
      }

      // The temp file has served its purpose once the bytes are in the row.
      // Leaving it behind fills the container's disk over time, and on Railway
      // it will not be there to read next time anyway.
      if (fileContentBase64 && req.file.path) {
        try { fs.unlinkSync(req.file.path); } catch (unlinkErr) { /* best effort */ }
      }
    }

    const docData = {
      spvId,
      companyId,
      name,
      fileName,
      category,
      status: 'draft',
      url: fileUrl,
      fileUrl,
      uploadDate: new Date().toISOString(),
      uploaderName: userName,
      uploaderId: userId,
      signatories: []
    };
    if (fileContentBase64) docData.fileContentBase64 = fileContentBase64;
    if (contentType) docData.contentType = contentType;
    if (fileSize !== undefined) docData.fileSize = fileSize;

    const document = await SPVDocument.create(docData);

    // Issue #902: hand the frontend the link in the create response too, so a
    // freshly uploaded row is immediately clickable without a refetch.
    const createdDocId = document?.row_id || document?._id || document?.id;
    if (fileContentBase64 && createdDocId) {
      document.downloadUrl = `/api/v1/spv/${spvId}/documents/${createdDocId}/download`;
    }

    // Log a timeline event for the upload
    try {
      await SPVTimeline.create({
        spvId,
        companyId,
        type: 'document',
        description: `Document "${name}" uploaded`,
        message: `${userName} uploaded "${name}" (${category})`,
        userName,
        userId
      });
    } catch (timelineErr) {
      // Non-critical: do not fail the upload if timeline logging fails
    }

    res.status(201).json(document);
  } catch (error) {
    res.status(500).json({ message: 'Failed to upload document', error: error.message });
  }
};

/**
 * GET /api/v1/spv/:id/documents/:docId/download
 * Issue #902
 *
 * View or download an SPV document's actual file.
 *
 * #902 reports the frontend link as a dead href="#". The backend had no read
 * endpoint at all for SPV documents — Upload and Delete were the only working
 * operations — so there was nothing for the link to point at. Deliberately
 * mirrors documentController.downloadDocument's contract (the same
 * ?disposition=inline|attachment, the same ?token= fallback, the same
 * SAMEORIGIN framing for inline) so the frontend's existing document viewer
 * works against SPV documents unchanged.
 *
 * Query params:
 *   ?disposition=inline|attachment  (default: attachment)
 *   ?token=<jwt>                    for iframe/img src URLs that cannot set
 *                                   an Authorization header
 */
exports.downloadDocument = async (req, res) => {
  try {
    const { id: spvId, docId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }
    if (!docId || docId.trim() === '') {
      return res.status(400).json({ message: 'Document ID is required' });
    }

    // Runs FIRST, before any lookup: an unauthenticated caller must not be
    // able to distinguish an existing document from a missing one.
    const authenticated = await authenticateDownloadToken(req, res);
    if (!authenticated) return;

    const isInvestor = req.user?.role === 'investor';

    // For staff, the SPV's company must match the caller's. For an investor,
    // LP membership was proved by requireLPMembership on the route — an SPV's
    // company is the sponsor's, so comparing it to an LP's own company would
    // deny every legitimate LP.
    if (!isInvestor) {
      const { error } = await verifySPVOwnership(req, res, spvId);
      if (error) return;
    } else {
      const spv = await SPV.findOne({ SPVID: spvId })
        || await SPV.findById(spvId).catch(() => null);
      if (!spv) {
        return res.status(404).json({ message: 'SPV not found' });
      }
    }

    // Pinned to BOTH ids, so a docId belonging to a different SPV cannot be
    // served through this SPV's route.
    const document = await SPVDocument.findOne({ _id: docId, spvId });
    if (!document) {
      return res.status(404).json({ message: 'Document not found' });
    }

    // Belt and braces: the SPV check can pass while the document row itself
    // was written under a different company. Two different rows carry tenancy
    // here, so both are checked.
    if (!isInvestor) {
      const { isPlatformRole } = require('../middleware/companyScope');
      if (!isPlatformRole(req.user?.role)) {
        if (!document.companyId || document.companyId !== req.user?.companyId) {
          return res.status(403).json({ message: 'Access denied' });
        }
      }
    } else if (!LP_READABLE_CATEGORIES.includes(document.category)) {
      // An LP has no claim on the GP's own compliance filings. Reading the
      // bytes is a larger step than seeing the row in a list, so the line is
      // drawn here.
      return res.status(403).json({
        message: 'This document category is not available to investors',
      });
    }

    const disposition = req.query?.disposition === 'inline' ? 'inline' : 'attachment';
    if (disposition === 'inline') {
      // Overrides helmet's frame-deny for the in-app viewer, same-origin only.
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
    }

    const contentType = document.contentType || document.mimeType || 'application/octet-stream';
    const fileName = safeHeaderFilename(
      document.fileName || document.name || 'document'
    );

    // --- Bytes embedded in the row (how every document uploaded from now on
    //     is stored, per #235's fix for the ephemeral-filesystem problem) ---
    if (document.fileContentBase64) {
      const buffer = Buffer.from(document.fileContentBase64, 'base64');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `${disposition}; filename="${fileName}"`);
      res.setHeader('Content-Length', buffer.length);
      return res.status(200).send(buffer);
    }

    // --- Legacy rows: a path on local disk, which MAY still be there if the
    //     container has not been recycled since the upload ---
    const localPath = document.url || document.fileUrl || document.storagePath;
    if (localPath && !/^https?:\/\//i.test(localPath)) {
      try {
        if (fs.existsSync(localPath)) {
          const buffer = fs.readFileSync(localPath);
          res.setHeader('Content-Type', contentType);
          res.setHeader('Content-Disposition', `${disposition}; filename="${fileName}"`);
          res.setHeader('Content-Length', buffer.length);
          return res.status(200).send(buffer);
        }
      } catch (readErr) {
        // Fall through to the explicit message below.
      }
    }

    // --- Nothing to serve ---
    // Every SPV document uploaded before this fix stored only a path under
    // /tmp, and on Railway those bytes are already gone. Those rows still
    // exist, and a bare "Document not found" would read as "no such
    // document" — the user would look for a bug in the listing rather than
    // understand that the file itself needs re-uploading. The message says
    // which it is.
    return res.status(404).json({
      message: 'The file for this document is no longer available and will need to be re-uploaded. '
        + 'Documents uploaded before file storage was fixed were kept on temporary disk and did not survive a redeploy.',
      documentId: docId,
      documentName: document.name,
    });
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to download document',
      error: error.message,
    });
  }
};

/**
 * DELETE /api/v1/spv/:id/documents/:docId
 * Remove a document from an SPV.
 */
exports.deleteDocument = async (req, res) => {
  try {
    const { id: spvId, docId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }
    if (!docId || docId.trim() === '') {
      return res.status(400).json({ message: 'Document ID is required' });
    }

    const { error } = await verifySPVOwnership(req, res, spvId);
    if (error) return;

    const document = await SPVDocument.findOne({ _id: docId, spvId });
    if (!document) {
      return res.status(404).json({ message: 'Document not found' });
    }

    await SPVDocument.deleteOne({ _id: docId, spvId });

    // Log a timeline event for the deletion
    try {
      const userName = req.user?.name || req.user?.email || 'Unknown';
      const userId = req.user?.id || req.user?.userId;
      await SPVTimeline.create({
        spvId,
        companyId: req.user?.companyId,
        type: 'document',
        description: `Document "${document.name}" deleted`,
        message: `${userName} deleted "${document.name}"`,
        userName,
        userId
      });
    } catch (timelineErr) {
      // Non-critical
    }

    res.status(200).json({ message: 'Document deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: 'Failed to delete document', error: error.message });
  }
};

/**
 * POST /api/v1/spv/:id/documents/:docId/remind
 * Send a signature reminder for a document.
 * Body: { signatoryId }
 */
exports.sendReminder = async (req, res) => {
  try {
    const { id: spvId, docId } = req.params;
    const { signatoryId } = req.body;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }
    if (!docId || docId.trim() === '') {
      return res.status(400).json({ message: 'Document ID is required' });
    }
    if (!signatoryId) {
      return res.status(400).json({ message: 'signatoryId is required' });
    }

    const { error } = await verifySPVOwnership(req, res, spvId);
    if (error) return;

    const document = await SPVDocument.findOne({ _id: docId, spvId });
    if (!document) {
      return res.status(404).json({ message: 'Document not found' });
    }

    // Find the signatory in the document's signatories list
    const signatory = (document.signatories || []).find(s => s.id === signatoryId);
    if (!signatory) {
      return res.status(404).json({ message: 'Signatory not found on this document' });
    }

    // Log the reminder event in the timeline
    const userName = req.user?.name || req.user?.email || 'Unknown';
    const userId = req.user?.id || req.user?.userId;
    await SPVTimeline.create({
      spvId,
      companyId: req.user?.companyId,
      type: 'document',
      description: `Signature reminder sent for "${document.name}" to ${signatory.name || signatoryId}`,
      message: `${userName} sent a signature reminder for "${document.name}"`,
      userName,
      userId
    });

    res.status(200).json({
      message: 'Reminder sent successfully',
      documentId: docId,
      signatoryId,
      signatoryName: signatory.name || null
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to send reminder', error: error.message });
  }
};

/**
 * POST /api/v1/spv/:id/documents/:docId/sign
 * Issue #886: let a proved LP record their OWN signature on an SPV document.
 *
 * THE GAP. There was no path anywhere for an `investor`-role user to sign
 * anything. Verified against main rather than assumed:
 *   - safeRoutes' /sign/investor and /sign/company are both gated
 *     hasRole(['super_admin','admin','founder','manager']), so "investor
 *     signing" there is an ADMIN recording that an investor signed elsewhere.
 *     #886 is right that it is not a model to extend.
 *   - digitalSignatureRoutes gates EVERY route, /sign included, to the same
 *     staff list — `investor` appears nowhere in the file.
 *   - this controller already tracked per-document `signatories` and had an
 *     admin `sendSignatureReminder`, but nothing let the signatory act on it.
 *
 * ON THE COMPLIANCE BAR #886 ASKS PRODUCT/LEGAL TO SET.
 *
 * That caution is right, and the question is also already answered for this
 * codebase: services/digitalSignatureService.recordSignature stores
 * `{ ...signatureData, ipAddress, userAgent, timestamp }` plus an auditTrail
 * entry carrying the same. This matches that contract exactly rather than
 * inventing a second one, so there is one definition of "a recorded
 * signature" here.
 *
 * It deliberately does NOT make the vendor decision. No DocuSign/HelloSign
 * integration is added, and the stored shape is the one an external provider
 * would later populate — so adopting a vendor becomes a change of WHO captures
 * the signature, not of what is stored or of this endpoint's contract.
 *
 * THE SELF-SCOPING PROPERTY IS THE WHOLE POINT. The caller never names the
 * signatory. It is resolved from their own token identity, mirroring
 * `PATCH /spv/:id/investors/me` as #886 suggests. A client-supplied
 * `signatoryId` is IGNORED, not merely validated: honouring it would let one
 * LP forge another LP's execution of a subscription agreement, which is a
 * forged corporate consent on an instrument that moves real money, not a data
 * leak. tests/security/spvInvestorSelfSign.test.js pins that.
 */
exports.signDocument = async (req, res) => {
  try {
    const { id: spvId, docId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }
    if (!docId || docId.trim() === '') {
      return res.status(400).json({ message: 'Document ID is required' });
    }

    const { signatureData } = req.body || {};
    // An empty signature is not a signature. Checked before anything is read,
    // so a malformed request cannot probe for document existence.
    if (!signatureData || typeof signatureData !== 'object' || Object.keys(signatureData).length === 0) {
      return res.status(400).json({ message: 'signatureData is required' });
    }

    const isInvestor = req.user?.role === 'investor';

    // An investor reaches this only by clearing requireLPMembership, which sets
    // req.lpRecord. The role alone is NOT proof of membership — if the
    // middleware were ever removed or misordered, this must refuse rather than
    // fall through to the self-scoped write.
    if (isInvestor && !req.lpRecord) {
      return res.status(403).json({ message: 'Access denied: LP membership was not established' });
    }

    // Staff still get the full company check; a proved LP is authorised by
    // membership, since an SPV's company is the SPONSOR's (#892/#1340).
    const { spv, error } = await resolveSPVForLPOrStaff(req, res, spvId);
    if (error) return;

    // Pinned to BOTH ids, so a docId belonging to another SPV cannot be signed
    // through this SPV's route — the same pinning downloadDocument uses.
    const document = await SPVDocument.findOne({ _id: docId, spvId });
    if (!document) {
      return res.status(404).json({ message: 'Document not found' });
    }

    // Resolve the caller's OWN entry. Email compared exactly (lowercased), not
    // by substring: ZeroDB substring-matches string fields (#979), and
    // 'lp@fundco.example' must never be satisfied by 'xlp@fundco.example' — a
    // different person, possibly at a different company.
    const myUserId = req.user?.userId || req.user?.id || req.user?._id;
    const myEmail = String(req.user?.email || '').toLowerCase();
    const findMyIndex = (list) => list.findIndex((s) => {
      const byUserId = myUserId && s?.userId && String(s.userId) === String(myUserId);
      const byEmail = myEmail && s?.email && String(s.email).toLowerCase() === myEmail;
      return byUserId || byEmail;
    });

    const now = new Date();
    const ipAddress = req.ip || req.headers?.['x-forwarded-for'] || null;
    const userAgent = (typeof req.get === 'function' ? req.get('user-agent') : null)
      || req.headers?.['user-agent']
      || null;

    // Issue #1489: this was read-derive-write — the whole `signatories` array
    // was rebuilt from the snapshot read above and `$set` back, filtered only
    // by id/spvId with no version assertion. Two signatories inside the same
    // window each built their own copy showing the OTHER as unsigned, and
    // whichever wrote second silently reverted the first signature to pending
    // — while that caller had already been sent
    // `200 { message: 'Signature recorded' }`. `allSigned` was computed from
    // the same stale snapshot, so the document's own status could be promoted
    // or withheld on the losing view too.
    //
    // This is a MERGE, not a transition: when two LPs sign, both signatures
    // are legitimate and both must survive, so refusing one would be (in
    // guardedMerge's own words) "not a correct outcome, just a politer bug".
    // Hence guardedMerge rather than guardedTransition — the same primitive
    // that fixed #1361's identical per-member-array shape.
    //
    // Everything the write depends on — the caller's index, the merged array,
    // allSigned — is recomputed from the FRESHLY READ row inside the callbacks
    // on every attempt. Nothing closes over the snapshot above; that is
    // guardedMerge's entire contract, and closing over it is the bug.
    let allSigned = false;
    let updated;
    try {
      updated = await guardedMerge({
        model: SPVDocument,
        filter: { _id: docId, spvId },
        notFoundMessage: 'Document not found',
        precondition: (row) => {
          const list = Array.isArray(row.signatories) ? row.signatories : [];
          const i = findMyIndex(list);
          // Same answer whether the document has no signatories or the caller
          // is not among them, so the signatory list cannot be probed.
          if (i === -1) return 'You are not a signatory on this document';
          if (list[i].status === 'signed') return 'You have already signed this document';
          return null;
        },
        merge: (row) => {
          const list = Array.isArray(row.signatories) ? row.signatories : [];
          const i = findMyIndex(list);
          // Only the caller's own index is replaced. Every other entry is
          // carried through byte-for-byte — including a signature another
          // signatory added between this request's first read and this attempt.
          const next = list.map((s, idx) => (idx === i
            ? {
              ...s,
              status: 'signed',
              signedAt: now.toISOString(),
              signatureData: { ...signatureData, ipAddress, userAgent, timestamp: now.toISOString() }
            }
            : s));
          allSigned = next.every((s) => s.status === 'signed');
          return {
            signatories: next,
            // Only promote the document's own status once every signatory is in.
            ...(allSigned ? { status: 'signed', signedAt: now.toISOString() } : {}),
            updatedAt: now.toISOString()
          };
        }
      });
    } catch (err) {
      // The two domain refusals keep their original status codes and messages,
      // matched on the strings the precondition returns.
      if (/not a signatory/i.test(err.message)) {
        return res.status(404).json({ message: 'You are not a signatory on this document' });
      }
      if (/already signed/i.test(err.message)) {
        return res.status(409).json({ message: 'You have already signed this document' });
      }
      if (err.code === 'TRANSITION_CONFLICT') {
        // Never report a signature as recorded when it is not in the record.
        return res.status(409).json({
          message: 'This document was being signed concurrently. Please retry.'
        });
      }
      throw err;
    }

    const signerName = req.user?.name || req.user?.email || 'A signatory';
    await SPVTimeline.create({
      spvId,
      // The SPV's company, not the signer's — an LP has none, and #1033 showed
      // an undefined companyId serialises away and matches every tenant.
      companyId: require('../middleware/companyScope').resourceCompanyId(spv)
        || document.companyId
        || null,
      type: 'document',
      description: `"${document.name}" signed by ${signerName}`,
      message: `${signerName} signed "${document.name}"`,
      userName: signerName,
      userId: myUserId
    });

    return res.status(200).json({
      message: 'Signature recorded',
      documentId: docId,
      signedAt: now.toISOString(),
      allSignatoriesSigned: allSigned,
      // Issue #1489: guardedMerge returns the row AFTER the merge, so this is
      // the authoritative post-write state. The old fallback echoed the
      // handler's own pre-write snapshot, which on a lost race showed the
      // caller a signatory list that did not match the record.
      signatories: (updated?.signatories || []).map((s) => ({
        // Projected: never echo another signatory's captured signature data,
        // IP or user agent back to this caller. Status is what a signing UI
        // needs; the evidence is not.
        id: s.id,
        name: s.name,
        status: s.status,
        signedAt: s.signedAt || null
      }))
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to record signature', error: error.message });
  }
};
