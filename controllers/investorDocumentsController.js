'use strict';

/**
 * Investor Documents Self-Service Controller
 * Issue #1393 (follow-up to #896 / PR #1367)
 *
 * GET /api/v1/investors/me/documents
 *
 * THE GAP THIS FILLS. There are two distinct "documents for an investor" use
 * cases, and only one had an endpoint:
 *
 *   1. SPV LP documents — subscription agreements, K-1s, SPV reports. Served by
 *      `GET /spv/:id/documents`, authorised by `requireLPMembership` and
 *      narrowed to LP_READABLE_CATEGORIES (controllers/SPVDocument.js). Made
 *      actually reachable for real LPs by #1340 and #1344.
 *
 *   2. General investor-STAKEHOLDER documents — term sheets, cap-table
 *      snapshots, disclosures for someone holding a direct stake rather than an
 *      SPV LP position. No endpoint existed at all.
 *
 * Both existing candidates were ruled out, and I re-confirmed each:
 *   - `GET /documents` is company-scoped via resolveTargetCompanyId, and an
 *     investor may have no companyId at all (#851), so it returns nothing.
 *   - `GET /me/documents`'s SELF_SERVICE_ROLES allowlist omits `investor`, so
 *     it 403s.
 *
 * THE LINKAGE #1393 SUGGESTS DOES NOT EXIST, AND IS NOT WHAT THIS USES.
 *
 * #1393 proposes resolving documents "via an Investor/Stakeholder record keyed
 * by the caller's email/userId". The obvious implementation — join Document
 * rows on a `stakeholderId` — would have shipped an endpoint guaranteed to
 * return empty. `stakeholderId` is not in models/Document.js's schema, and no
 * write path anywhere in controllers/ or services/ sets it on a document row.
 * (employeeSelfServiceController's getMyDocuments already joins on it, which is
 * presumably why it looks real.) Building on it would have reproduced exactly
 * the class of bug #896 was about: a filter that cannot match, returning a
 * confident empty answer that reads as "you have no documents".
 *
 * What exists instead, and is used here:
 *   - `Stakeholder` rows carry companyId (required), email (required) and an
 *     optional userId — so an investor stakeholder IS resolvably tied to a
 *     company without being a member of it. Same shape requireLPMembership uses
 *     via SPVInvestor for the SPV case.
 *   - Documents are then read WITHIN those companies and narrowed by category.
 *
 * WHY THIS DOES NOT WEAKEN #1087.
 *
 * #1087 made company equality a hard precondition in checkDocumentAccess —
 * tenancy first, per-document rules only inside it. That is correct and is not
 * relaxed here. This endpoint never lets the caller name a company: it derives
 * the set of companies from the caller's OWN stakeholder rows, then reads only
 * inside them. The investor cannot reach a document outside a company they hold
 * a stake in, and `/investors/me/...` cannot be pointed at another subject by
 * construction — there is no id path param to check.
 */

const databaseAdapter = require('../services/databaseAdapter');
const { resourceCompanyId } = require('../middleware/companyScope');
const { safeHeaderFilename } = require('../utils/safeHeaderFilename');

/**
 * Authenticate a download that could not set an Authorization header.
 *
 * An inline viewer is an `<iframe src>` or `<img src>`, and a browser sends
 * neither custom headers nor, cross-origin, the session. documentController
 * and SPVDocument both solved this with a `?token=` fallback and the frontend
 * already knows the convention, so #1725 follows it rather than inventing a
 * third scheme.
 *
 * Returns true when req.user is populated; false after sending a 401.
 */
async function authenticateDownloadToken(req, res) {
  if (req.user) return true;

  const token = req.query?.token;
  if (!token) {
    res.status(401).json({
      message: 'Authentication required. Provide an Authorization header or ?token query param.'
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
      // No 'admin' default — an unspecified role must read as the LEAST
      // privileged, or a token minted without one would escalate.
      role: decoded.role || 'employee',
      companyId: decoded.companyId || null
    };
    return true;
  } catch (err) {
    res.status(401).json({ message: 'Invalid or expired token' });
    return false;
  }
}

/**
 * Categories an investor stakeholder may read.
 *
 * Mirrors SPVDocument.js's LP_READABLE_CATEGORIES deliberately rather than
 * inventing a second vocabulary — #896's live capture is what happens when
 * this list is absent: founder vesting agreements, board consents, bylaws and
 * a full cap-table summary rendered under "documents shared with you".
 *
 * ALLOWLIST, NOT DENYLIST. A document row keeps gaining fields and categories;
 * a denylist would expose each new one by default. Anything not named here is
 * withheld.
 */
const INVESTOR_READABLE_CATEGORIES = [
  'Deal documents',
  'Data room',
  'LP documents',
  'Investor update',
  'Disclosures'
];

const isReadableCategory = (category) =>
  INVESTOR_READABLE_CATEGORIES.some(
    (c) => c.toLowerCase() === String(category ?? '').toLowerCase()
  );

/**
 * Resolve the companies in which the caller holds an investor stake.
 *
 * Email and userId are both tried, mirroring requireLPMembership. Each match is
 * re-verified exactly: ZeroDB substring-matches string fields on reads (#979),
 * so a lookup for 'lp@fundco.example' can return 'xlp@fundco.example' — a
 * different person, at a different company. A row whose tenancy cannot be
 * resolved under any alias is dropped rather than treated as ownerless (#970).
 */
async function resolveOwnInvestorCompanies(user) {
  const email = user?.email;
  const userId = user?.userId || user?.id || user?._id;
  if (!email && !userId) return [];

  const rows = [];
  if (email) {
    const byEmail = await databaseAdapter.find('Stakeholder', { email });
    rows.push(...(Array.isArray(byEmail) ? byEmail : []));
  }
  if (userId) {
    const byUserId = await databaseAdapter.find('Stakeholder', { userId });
    rows.push(...(Array.isArray(byUserId) ? byUserId : []));
  }

  const companies = new Set();
  for (const row of rows) {
    const matchesEmail =
      email && String(row?.email ?? '').toLowerCase() === String(email).toLowerCase();
    const matchesUserId = userId && String(row?.userId ?? '') === String(userId);
    if (!matchesEmail && !matchesUserId) continue;

    const company = resourceCompanyId(row);
    if (!company) continue; // #970: indeterminable tenancy is denied.
    companies.add(String(company));
  }

  return [...companies];
}

/**
 * Project a document for an investor.
 *
 * #902's lesson: never ship file bytes in a list response, or a data-room
 * listing returns every document's full contents on one request. A download
 * link is handed over instead, and only when there is actually a file behind
 * it — a link certain to 404 is the dead-href problem in a different costume.
 */
function projectInvestorDocument(doc) {
  const { fileContentBase64, content, ...rest } = doc || {};
  const docId = doc?.row_id || doc?._id || doc?.id || null;
  return {
    ...rest,
    id: docId,
    // Issue #1725: this pointed at `/api/v1/documents/${docId}/download`,
    // whose hasRole gate (routes/v1/documentRoutes.js:118) excludes
    // `investor`. Every link this endpoint handed its own audience answered
    // 403 — the dead-href problem the docstring above warns about, in the one
    // costume it did not check for. That guard asks "are there bytes?" and
    // never "can this caller reach the route?". Both are needed; one was
    // there.
    //
    // It now points at the sibling route below, which re-derives the same
    // stakeholder entitlement the listing used. NOT `/documents/:id/download`
    // widened to investors: that handler scopes through the general company
    // path, so it would not honour this entitlement, and widening it would
    // open a company-scoped surface to a role that may have no company at all
    // (#851) — the same mistake #896's original suggestion made, one route
    // over.
    downloadUrl: fileContentBase64 && docId
      ? `/api/v1/investors/me/documents/${docId}/download`
      : null,
    hasFile: !!fileContentBase64
  };
}

/**
 * GET /api/v1/investors/me/documents
 *
 * Returns the LP-appropriate documents of every company in which the caller
 * holds an investor stake. The caller never names a company.
 */
exports.getMyInvestorDocuments = async (req, res) => {
  try {
    const email = req.user?.email;
    const userId = req.user?.userId || req.user?.id || req.user?._id;
    if (!email && !userId) {
      // Nothing to resolve an entitlement from. Refused rather than answered
      // with an empty list, because "we could not identify you" and "you have
      // no documents" are different facts and the client should not conflate
      // them.
      return res.status(403).json({ message: 'Access denied: unable to identify the caller' });
    }

    const companies = await resolveOwnInvestorCompanies(req.user);
    if (companies.length === 0) {
      // No stakeholder relationship: an empty list, and NO document read at
      // all. The read is only reached once an entitlement exists.
      return res.status(200).json({ documents: [], companies: [] });
    }

    const seen = new Set();
    const documents = [];

    for (const companyId of companies) {
      // Issue #1393: documents carry tenancy under BOTH spellings — this
      // controller's own createDocument writes `companyId`, while the upload
      // path writes `ownerCompany`, and models/Document.js declares only
      // `ownerCompany` as required. `getDocuments` filters on `companyId`
      // alone, so querying one key would silently omit every document written
      // through the other path — a confident partial answer, which on a
      // "documents shared with you" screen reads as "that document does not
      // exist".
      //
      // Caught by tests/security/undeclaredFilterKeyGuard (#1242), which
      // flagged `companyId` as absent from the Document schema. That guard was
      // right about more than the schema: it was pointing at a real split.
      // Written as two LITERAL filter objects rather than a loop over a key
      // list. A computed key (`{ [key]: companyId }`) is invisible to
      // tests/security/undeclaredFilterKeyGuard's static scan, so the loop
      // form would evade the very guard that found this split — which is worse
      // than failing it. Explicit keys keep both halves auditable.
      const byCompanyId = await databaseAdapter.find('Document', { companyId });
      const byOwnerCompany = await databaseAdapter.find('Document', { ownerCompany: companyId });
      const rows = [
        ...(Array.isArray(byCompanyId) ? byCompanyId : []),
        ...(Array.isArray(byOwnerCompany) ? byOwnerCompany : [])
      ];

      for (const doc of rows) {
        // The companyId filter is not the boundary — ZeroDB substring-matches
        // on reads (#979), so 'ainative-studio' also returns
        // 'ainative-studio-team' rows, and both are live tenants here. Exact
        // comparison is what enforces it.
        if (String(resourceCompanyId(doc) ?? '') !== String(companyId)) continue;
        if (doc?.status === 'deleted') continue;
        if (!isReadableCategory(doc?.category)) continue;

        const docId = doc.row_id || doc._id || doc.id;
        const key = String(docId ?? `${companyId}:${doc?.name}`);
        if (seen.has(key)) continue;
        seen.add(key);

        documents.push(projectInvestorDocument(doc));
      }
    }

    return res.status(200).json({ documents, companies });
  } catch (error) {
    console.error('[investorDocumentsController] failed:', error.message);
    return res.status(500).json({
      message: 'Failed to retrieve your documents',
      error: error.message
    });
  }
};

/**
 * GET /api/v1/investors/me/documents/:docId/download
 *
 * ISSUE #1725. The listing above handed out a `downloadUrl` and there was no
 * route that would serve it to an investor — `/documents/:id/download` excludes
 * the role. This is that missing sibling, and it mirrors the SPV side, which
 * already had the pair: `GET /spv/:id/documents/:docId/download` sits beside
 * its list behind `requireLPMembership` (routes/v1/spvRoutes.js:322).
 *
 * THE ENTITLEMENT IS RE-DERIVED, NOT CARRIED OVER. The listing and the download
 * are two separate requests, and an id learned from the first is not authority
 * for the second — an investor who obtains any valid document id must not be
 * able to fetch it. So this recomputes `resolveOwnInvestorCompanies` from the
 * caller's own JWT identity, re-checks the document's company EXACTLY (#979:
 * ZeroDB substring-matches on reads, so 'ainative-studio' also returns
 * 'ainative-studio-team' rows, and both are live tenants), and re-applies the
 * category narrowing.
 *
 * THE CATEGORY CHECK IS NOT REDUNDANT WITH THE LISTING'S. Reading the bytes is
 * a larger step than seeing a row, and this route is directly addressable by
 * id, so it cannot assume its input came from a narrowed list. SPVDocument's
 * download draws the same line for the same reason.
 *
 * A /me ROUTE, SO THERE IS NO SUBJECT TO CONFUSE. `:docId` names an object, not
 * a person — the caller's identity comes only from the JWT, so this cannot be
 * pointed at another investor's documents the way `/investors/:id/...` could.
 */
exports.downloadMyInvestorDocument = async (req, res) => {
  try {
    const { docId } = req.params;
    if (!docId || String(docId).trim() === '') {
      return res.status(400).json({ message: 'Document ID is required' });
    }

    // Runs before any lookup, so an unidentifiable caller cannot distinguish
    // an existing document from a missing one.
    const authenticated = await authenticateDownloadToken(req, res);
    if (!authenticated) return;

    const email = req.user?.email;
    const userId = req.user?.userId || req.user?.id || req.user?._id;
    if (!email && !userId) {
      // Same line the listing draws: "we could not identify you" and "you have
      // no documents" are different facts.
      return res.status(403).json({ message: 'Access denied: unable to identify the caller' });
    }

    const companies = await resolveOwnInvestorCompanies(req.user);
    if (companies.length === 0) {
      // No stakeholder relationship anywhere: refused WITHOUT reading the
      // document, so a caller with no entitlement learns nothing about whether
      // the id exists.
      return res.status(403).json({ message: 'Access denied: no investor stake' });
    }

    const document = await databaseAdapter.findOne('Document', { row_id: docId });
    if (!document || document.status === 'deleted') {
      return res.status(404).json({ message: 'Document not found' });
    }

    // Exact comparison, not inclusion of a substring-matched read (#979).
    const docCompany = String(resourceCompanyId(document) ?? '');
    if (!docCompany || !companies.some((c) => String(c) === docCompany)) {
      return res.status(403).json({ message: 'Access denied' });
    }

    if (!isReadableCategory(document.category)) {
      return res.status(403).json({
        message: 'This document category is not available to investors'
      });
    }

    const disposition = req.query?.disposition === 'inline' ? 'inline' : 'attachment';
    if (disposition === 'inline') {
      // Overrides helmet's frame-deny for the in-app viewer, same-origin only.
      // Matches documentController and SPVDocument so the frontend's existing
      // viewer works here unchanged.
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
    }

    const contentType =
      document.contentType || document.mimeType || 'application/octet-stream';
    const fileName = safeHeaderFilename(document.fileName || document.name || 'document');

    if (document.fileContentBase64) {
      const buffer = Buffer.from(document.fileContentBase64, 'base64');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `${disposition}; filename="${fileName}"`);
      res.setHeader('Content-Length', buffer.length);
      return res.status(200).send(buffer);
    }

    // Nothing to serve. #235: rows written before bytes moved into the row
    // carry only a path under /tmp, and on Railway those bytes are already
    // gone. A bare "Document not found" would read as "no such document" and
    // send the user hunting for a bug in the listing instead of re-uploading.
    // The message says which it is — the same wording SPVDocument uses.
    return res.status(404).json({
      message:
        'The file for this document is no longer available and needs to be re-uploaded.'
    });
  } catch (error) {
    console.error('[investorDocumentsController] download failed:', error.message);
    return res.status(500).json({
      message: 'Failed to download the document',
      error: error.message
    });
  }
};

module.exports.INVESTOR_READABLE_CATEGORIES = INVESTOR_READABLE_CATEGORIES;
