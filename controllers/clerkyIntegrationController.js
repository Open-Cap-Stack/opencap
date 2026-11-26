'use strict';

/**
 * Clerky Integration Controller
 * Issue #662: Clerky (clerky.com) OAuth integration
 *
 * Connects a founder's Clerky account, stores encrypted API tokens,
 * and syncs signed legal documents into OCS data rooms.
 *
 * API keys are encrypted at rest using AES-256-GCM (ENCRYPTION_KEY env var).
 * The plaintext key is never logged or returned after storage.
 */

const crypto = require('crypto');
const zerodbService = require('../services/zerodbService');
// Issue #1451: shared unwrap, so #1082's queryFailed marker is not discarded.
const { unwrapRows, markRowsFailed } = require('../services/zerodbRowUnwrap');

const CLERKY_TABLE = 'clerky_connections';
const DOCUMENTS_TABLE = 'documents';

// ── Encryption helpers (same pattern as Clerk integration) ───────────────────

function getEncryptionKey() {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error(
      'ENCRYPTION_KEY must be a 64-char hex string (32 bytes). Generate with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"'
    );
  }
  return Buffer.from(hex, 'hex');
}

function encrypt(plaintext) {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    encrypted: encrypted.toString('hex'),
    iv: iv.toString('hex'),
    authTag: authTag.toString('hex'),
  };
}

// ── ZeroDB helpers ───────────────────────────────────────────────────────────

/**
 * Issue #1451 (finishing #1326's sweep): this hand-rolled `.map(...)` built a
 * NEW array, and #1082's `queryFailed` marker is NON-ENUMERABLE, so it did not
 * survive — a missing `integrations` table read as "no integrations connected"
 * rather than as a failed query.
 *
 * Deliberately NOT `unwrapRows(result, 'integrations', { idFields: ['_rowId'] })`.
 * That would apply the helper's id-FALLBACK chain
 * (`row_id || row_data._rowId || row_data.id`), so a row with no `row_id` would
 * get `_rowId` filled from the application-level `id` — inventing a row id the
 * original left undefined. This file's convention is the plain rename, with no
 * fallback, so the rename is done explicitly.
 *
 * The post-map then has to RE-ATTACH the marker, for exactly the reason above:
 * it builds another new array. #979's `_applyReadExactMatch` carries the same
 * obligation. Equivalence with the previous implementation — including the
 * no-row_id, flat-row, empty-row_data and both-envelope cases — is asserted in
 * tests/security/zerodbUnwrapRemainderEquivalence.test.js by diffing the two
 * implementations, which is how #1326 caught a silent response-shape change.
 */
function unwrap(result) {
  const rows = unwrapRows(result, 'integrations');
  const renamed = rows.map((row) => {
    if (!row || typeof row !== 'object' || !('row_id' in row)) return row;
    const { row_id: rowId, ...rest } = row;
    return { ...rest, _rowId: rowId };
  });
  return rows.queryFailed
    ? markRowsFailed(renamed, rows.error, rows.tableName)
    : renamed;
}

async function getConnection(companyId) {
  const result = await zerodbService.queryTable(CLERKY_TABLE, {
    filter: { companyId, status: 'active' },
  });
  const rows = unwrap(result);
  return rows[0] || null;
}

// ── Mock Clerky document types ───────────────────────────────────────────────

const CLERKY_DOCUMENT_TYPES = [
  { name: 'Certificate of Incorporation', category: 'Certificate of Incorporation', mimeType: 'application/pdf' },
  { name: 'Bylaws', category: 'Bylaws', mimeType: 'application/pdf' },
  { name: 'SAFE Agreement', category: 'SAFE', mimeType: 'application/pdf' },
  { name: 'Option Grant Agreement', category: 'Option Grant', mimeType: 'application/pdf' },
  { name: 'Board Consent', category: 'Board Consent', mimeType: 'application/pdf' },
  { name: 'IP Assignment Agreement', category: 'IP Assignment', mimeType: 'application/pdf' },
  { name: '83(b) Election', category: '83b Election', mimeType: 'application/pdf' },
];

// ── Endpoints ────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/integrations/clerky/connect
 * Connect a Clerky account by providing an API key and org ID.
 * The API key is encrypted and stored; plaintext is never returned.
 */
exports.connect = async (req, res) => {
  try {
    const { apiKey, orgId } = req.body;
    const user = req.user;

    if (!user?.companyId) {
      return res.status(400).json({ message: 'A company must be set up before connecting Clerky.' });
    }

    if (!apiKey || typeof apiKey !== 'string') {
      return res.status(400).json({ message: 'apiKey is required and must be a string.' });
    }

    if (!orgId || typeof orgId !== 'string') {
      return res.status(400).json({ message: 'orgId is required and must be a string.' });
    }

    // Encrypt the API key
    const { encrypted, iv, authTag } = encrypt(apiKey);
    const now = new Date().toISOString();
    const connectionId = `clerky_${crypto.randomUUID()}`;

    // Check for existing connection and update or create
    const existing = await getConnection(user.companyId);

    const record = {
      companyId: user.companyId,
      userId: user.userId || user.id,
      clerkyOrgId: orgId,
      accessToken: encrypted,
      accessTokenIv: iv,
      accessTokenTag: authTag,
      refreshToken: null,
      refreshTokenIv: null,
      refreshTokenTag: null,
      status: 'active',
      lastSyncedAt: null,
      updatedAt: now,
    };

    if (existing) {
      await zerodbService.updateRows(CLERKY_TABLE, {
        filter: { companyId: user.companyId, status: 'active' },
        update: record,
      });
      return res.status(200).json({
        connected: true,
        connectionId: existing.connectionId,
      });
    }

    await zerodbService.insertRow(CLERKY_TABLE, {
      connectionId,
      connectedAt: now,
      ...record,
    });

    return res.status(200).json({
      connected: true,
      connectionId,
    });
  } catch (err) {
    console.error('clerky connect error:', err.message);
    return res.status(500).json({ message: 'Failed to connect Clerky account.' });
  }
};

/**
 * GET /api/v1/integrations/clerky/status
 * Returns connection status for the authenticated user's company.
 */
exports.getStatus = async (req, res) => {
  try {
    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(200).json({ connected: false });
    }

    const connection = await getConnection(companyId);

    if (!connection) {
      return res.status(200).json({ connected: false });
    }

    return res.status(200).json({
      connected: true,
      connectedAt: connection.connectedAt,
      lastSyncedAt: connection.lastSyncedAt || null,
      clerkyOrgId: connection.clerkyOrgId,
    });
  } catch (err) {
    console.error('clerky status error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/v1/integrations/clerky/sync
 * Fetches documents from Clerky and syncs them into the company data room.
 * Currently uses mock document types since Clerky API is not yet public.
 */
exports.sync = async (req, res) => {
  try {
    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ message: 'Company context required.' });
    }

    const connection = await getConnection(companyId);

    if (!connection) {
      return res.status(404).json({ message: 'No Clerky connection found. Connect your Clerky account first.' });
    }

    const now = new Date().toISOString();
    const userId = req.user?.userId || req.user?.id;
    const documents = [];

    // Mock fetch from Clerky API — create Document records for each type
    //
    // Issue #1555: this loop used to call insertRow UNCONDITIONALLY, so every
    // call created another 7 documents — 14 after two calls, 7N after N. A
    // double-clicked "Sync" button, a frontend retry after a slow response, or
    // a user re-triggering sync to check for new documents each multiplied the
    // company's data room with duplicate rows carrying `size: 0` and no file
    // content.
    //
    // The sibling integration was already correct: clerkIntegrationController's
    // bulk sync calls `upsertClerkUser`, a genuine match-then-update, so
    // re-running it is safe. This endpoint was the outlier.
    //
    // DEDUP KEY IS (ownerCompany, name). `documentId` is a fresh randomUUID per
    // call so it cannot be the key, and all seven CLERKY_DOCUMENT_TYPES names
    // are distinct. Verified that nothing legitimately needs two
    // Clerky-sourced documents of the same type for one company — the list is
    // a fixed hardcoded set — because enforcing uniqueness on a key that CAN
    // repeat would turn a duplicate bug into a data-loss bug.
    //
    // COMPANY-SCOPED, so one company's documents can never suppress another's
    // first sync. Without `ownerCompany` in the filter, company B's rows would
    // make company A's data room silently never populate, which reads as "the
    // integration does not work" rather than as a bug.
    //
    // NO HAND-ROLLED EXACT-MATCH POST-FILTER NEEDED, and that is worth saying
    // because #979 found ZeroDB compares JSON fields by SUBSTRING — which would
    // make `'Bylaws'` match `'Bylaws Amendment'` and silently skip a document
    // that was never synced. `queryTable` applies `_applyReadExactMatch`, so
    // reads are already exact (verified against the real service:
    // `_rowMatchesFilterExactly({name:'Bylaws Amendment'}, {name:'Bylaws'})`
    // returns false). The Mercury webhook fix (#947) did need its own
    // post-filter; the difference is that #979's read-path extension has since
    // landed.
    const skipped = [];

    for (const docType of CLERKY_DOCUMENT_TYPES) {
      // Partial syncs must be completable: a per-type check rather than a
      // blunt "any documents exist? skip everything", which would leave a sync
      // interrupted halfway permanently incomplete.
      const existingDoc = unwrapRows(
        await zerodbService.queryTable(DOCUMENTS_TABLE, {
          filter: { ownerCompany: companyId, name: docType.name },
          limit: 1,
        })
      );

      if (existingDoc.length > 0) {
        skipped.push(docType.name);
        documents.push({
          documentId: existingDoc[0].documentId,
          name: docType.name,
          category: docType.category,
          mimeType: docType.mimeType,
          status: existingDoc[0].status || 'active',
        });
        continue;
      }

      const documentId = crypto.randomUUID();
      const docRecord = {
        documentId,
        name: docType.name,
        originalFilename: `${docType.name.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase()}.pdf`,
        mimeType: docType.mimeType,
        size: 0,
        storageLocation: 'clerky',
        storagePath: `clerky/${connection.clerkyOrgId}/${documentId}`,
        category: docType.category,
        tags: ['clerky', 'legal', 'synced'],
        uploadedBy: userId,
        ownerCompany: companyId,
        status: 'active',
        version: 1,
        versionHistory: [],
        accessControl: { viewAccess: [], editAccess: [], deleteAccess: [], adminAccess: [] },
        relationships: [],
        metadata: {
          source: 'clerky',
          clerkyOrgId: connection.clerkyOrgId,
          syncedAt: now,
        },
        createdAt: now,
        updatedAt: now,
      };

      await zerodbService.insertRow(DOCUMENTS_TABLE, docRecord);

      documents.push({
        documentId,
        name: docType.name,
        category: docType.category,
        mimeType: docType.mimeType,
        status: 'active',
      });
    }

    // Update lastSyncedAt on the connection
    await zerodbService.updateRows(CLERKY_TABLE, {
      filter: { companyId, status: 'active' },
      update: { lastSyncedAt: now, updatedAt: now },
    });

    // Issue #1555: `synced` used to be `documents.length`, which after the
    // idempotency fix would report 7 on a repeat sync that created nothing —
    // technically "documents in your data room" but read by any caller as
    // "documents I just synced". A UI showing "Synced 7 documents" when it
    // created none is the kind of confidently-wrong number this codebase keeps
    // finding (#1080's `totalRaised: 0` over real investments, inverted).
    //
    // `created` and `skipped` are reported separately so the response says
    // what actually happened. `synced` is kept for backward compatibility with
    // any existing caller, but now means created — which is what it was before
    // this endpoint became idempotent, so no client changes meaning.
    const created = documents.length - skipped.length;

    return res.status(200).json({
      synced: created,
      created,
      skipped: skipped.length,
      skippedNames: skipped,
      documents,
    });
  } catch (err) {
    console.error('clerky sync error:', err.message);
    return res.status(500).json({ message: 'Failed to sync Clerky documents.' });
  }
};

/**
 * DELETE /api/v1/integrations/clerky/disconnect
 * Removes the Clerky connection for the authenticated user's company.
 */
exports.disconnect = async (req, res) => {
  try {
    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ message: 'Company context required.' });
    }

    const connection = await getConnection(companyId);

    if (!connection) {
      return res.status(404).json({ message: 'No Clerky connection found.' });
    }

    await zerodbService.deleteRows(CLERKY_TABLE, {
      filter: { companyId, status: 'active' },
    });

    return res.status(200).json({ disconnected: true });
  } catch (err) {
    console.error('clerky disconnect error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
};
