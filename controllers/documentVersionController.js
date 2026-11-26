/**
 * DocumentVersion Controller
 * Issue #98: Implement Document Version Control
 *
 * API controller for managing document versions including:
 * - CRUD operations for versions
 * - Version history and comparison
 * - Restore and archive functionality
 */

const documentVersionService = require('../services/documentVersionService');
const Document = require('../models/Document');
const { isCompanyScopeSatisfied, ADMIN_ROLES } = require('../middleware/companyScope');
// Issue #1352: the version's fileName is uploader-supplied and is interpolated
// into a Content-Disposition header.
const { safeHeaderFilename } = require('../utils/safeHeaderFilename');

const isAdminRole = (role) => ADMIN_ROLES.has(String(role || '').toLowerCase());

/**
 * Issue #899: this module had no companyId reference anywhere — not in the
 * controller and not in the service — across all 13 handlers, including
 * downloadVersion, which streams the raw stored file. The route gates only
 * establish a role, so any caller who knew or guessed a documentId or versionId
 * could read, restore, publish, archive or delete another company's document
 * versions, and download the file bytes.
 *
 * DocumentVersion rows carry a documentId but no companyId of their own, so
 * ownership resolves through the parent document — documents rows do carry
 * companyId (verified against production: 50/50 sampled rows have it).
 *
 * Answers 404 rather than 403 on a cross-company document, so these endpoints
 * cannot be used to probe which documentIds or versionIds exist elsewhere.
 * That response shape is why this does not simply call assertCompanyOwnership,
 * which answers 403.
 *
 * Issue #984: the decision is delegated to isCompanyScopeSatisfied, so the 404
 * is the only thing that stays local. The previous inline
 * `if (doc.companyId && ...)` allowed any caller on a falsy companyId and did
 * not inherit #970's correction, even though this comment was rewritten to
 * describe it.
 */
async function resolveDocument(documentId) {
  if (!documentId) return null;
  let doc = await Document.findOne({ documentId });
  if (!doc) doc = await Document.findOne({ _id: documentId });
  if (!doc) doc = await Document.findOne({ row_id: documentId });
  return doc;
}

async function assertDocumentAccess(req, res, documentId) {
  if (isAdminRole(req.user?.role)) return true;

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return false;
  }

  const doc = await resolveDocument(documentId);
  if (!doc) {
    res.status(404).json({ error: 'Document not found' });
    return false;
  }

  if (!isCompanyScopeSatisfied(doc, req.user)) {
    res.status(404).json({ error: 'Document not found' });
    return false;
  }

  return true;
}

/**
 * Same check for the handlers keyed by versionId: resolve the version, then
 * authorize through its parent document.
 */
async function assertVersionAccess(req, res, versionId) {
  if (isAdminRole(req.user?.role)) return true;

  if (!req.user?.companyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return false;
  }

  const version = await documentVersionService.getVersionById(versionId);
  if (!version) {
    res.status(404).json({ message: 'Version not found' });
    return false;
  }

  return assertDocumentAccess(req, res, version.documentId);
}

/**
 * Create a new version of a document
 */
exports.createVersion = async (req, res) => {
  try {
    // Validate file upload
    if (!req.file) {
      return res.status(400).json({ error: 'File is required' });
    }

    // Validate required fields
    const { documentId, changeSummary, author } = req.body;
    if (!documentId) {
      return res.status(400).json({ error: 'documentId is required' });
    }

    // Issue #899: this is a WRITE that attaches a new version — and an uploaded
    // file — to the named document. Unchecked, a caller could inject a version
    // into another company's document. documentId comes from the body here
    // rather than the params, so it needs the same check.
    if (!await assertDocumentAccess(req, res, documentId)) return undefined;

    const versionData = {
      changeSummary: changeSummary || 'New version',
      changeDescription: req.body.changeDescription,
      author: author || req.body.userId || 'system',
      originalFilename: req.file.originalname,
      mimeType: req.file.mimetype,
      majorVersionBump: req.body.majorVersionBump === 'true' || req.body.majorVersionBump === true,
      metadata: req.body.metadata ? JSON.parse(req.body.metadata) : {}
    };

    const version = await documentVersionService.createVersion(
      documentId,
      req.file.buffer,
      versionData
    );

    res.status(201).json(version);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get version history for a document
 */
exports.getVersionHistory = async (req, res) => {
  try {
    const { documentId } = req.params;

    // Issue #899: authorize via the parent document before proceeding.
    if (!await assertDocumentAccess(req, res, documentId)) return undefined;
    const options = {
      skip: req.query.skip ? parseInt(req.query.skip, 10) : 0,
      limit: req.query.limit ? parseInt(req.query.limit, 10) : 100,
      status: req.query.status
    };

    const history = await documentVersionService.getVersionHistory(documentId, options);

    res.status(200).json(history);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get a specific version by ID
 */
exports.getVersionById = async (req, res) => {
  try {
    const { versionId } = req.params;

    // Issue #899: authorize via the version's parent document before proceeding.
    if (!await assertVersionAccess(req, res, versionId)) return undefined;
    const version = await documentVersionService.getVersionById(versionId);

    if (!version) {
      return res.status(404).json({ message: 'Version not found' });
    }

    res.status(200).json(version);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get the latest version of a document
 */
exports.getLatestVersion = async (req, res) => {
  try {
    const { documentId } = req.params;

    // Issue #899: authorize via the parent document before proceeding.
    if (!await assertDocumentAccess(req, res, documentId)) return undefined;
    const options = {
      status: req.query.status
    };

    const version = await documentVersionService.getLatestVersion(documentId, options);

    if (!version) {
      return res.status(404).json({ message: 'No versions found' });
    }

    res.status(200).json(version);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get a specific version by document ID and version number
 */
exports.getVersionByNumber = async (req, res) => {
  try {
    const { documentId, versionNumber } = req.params;

    // Issue #899: authorize via the parent document before proceeding.
    if (!await assertDocumentAccess(req, res, documentId)) return undefined;
    const version = await documentVersionService.getVersionByNumber(
      documentId,
      parseInt(versionNumber, 10)
    );

    if (!version) {
      return res.status(404).json({ message: 'Version not found' });
    }

    res.status(200).json(version);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Compare two versions
 */
exports.compareVersions = async (req, res) => {
  try {
    const { versionId1, versionId2 } = req.params;

    // Issue #899: BOTH sides must be authorized. Checking only one would let a
    // caller diff their own version against another company's and read the
    // foreign content out of the comparison result.
    if (!await assertVersionAccess(req, res, versionId1)) return undefined;
    if (!await assertVersionAccess(req, res, versionId2)) return undefined;

    const comparison = await documentVersionService.compareVersions(versionId1, versionId2);

    res.status(200).json(comparison);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Restore a previous version
 */
exports.restoreVersion = async (req, res) => {
  try {
    const { versionId } = req.params;

    // Issue #899: authorize via the version's parent document before proceeding.
    if (!await assertVersionAccess(req, res, versionId)) return undefined;
    const { author, changeSummary } = req.body;

    if (!author) {
      return res.status(400).json({ error: 'author is required' });
    }

    const restoredVersion = await documentVersionService.restoreVersion(versionId, {
      author,
      changeSummary
    });

    res.status(201).json(restoredVersion);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Archive a specific version
 */
exports.archiveVersion = async (req, res) => {
  try {
    const { versionId } = req.params;

    // Issue #899: authorize via the version's parent document before proceeding.
    if (!await assertVersionAccess(req, res, versionId)) return undefined;
    const archivedVersion = await documentVersionService.archiveVersion(versionId);

    res.status(200).json(archivedVersion);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Archive old versions for a document
 */
exports.archiveOldVersions = async (req, res) => {
  try {
    const { documentId } = req.params;

    // Issue #899: authorize via the parent document before proceeding.
    if (!await assertDocumentAccess(req, res, documentId)) return undefined;
    const keepLatest = req.body.keepLatest ? parseInt(req.body.keepLatest, 10) : 5;

    const result = await documentVersionService.archiveOldVersions(documentId, {
      keepLatest
    });

    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Delete a version
 */
exports.deleteVersion = async (req, res) => {
  try {
    const { versionId } = req.params;

    // Issue #899: authorize via the version's parent document before proceeding.
    if (!await assertVersionAccess(req, res, versionId)) return undefined;
    const hard = req.query.hard === 'true';

    const result = await documentVersionService.deleteVersion(versionId, { hard });

    res.status(200).json({
      message: hard ? 'Version permanently deleted' : 'Version marked as deleted',
      ...result
    });
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Publish a version
 */
exports.publishVersion = async (req, res) => {
  try {
    const { versionId } = req.params;

    // Issue #899: authorize via the version's parent document before proceeding.
    if (!await assertVersionAccess(req, res, versionId)) return undefined;
    const publishedVersion = await documentVersionService.publishVersion(versionId);

    res.status(200).json(publishedVersion);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update version metadata
 */
exports.updateVersionMetadata = async (req, res) => {
  try {
    const { versionId } = req.params;

    // Issue #899: authorize via the version's parent document before proceeding.
    if (!await assertVersionAccess(req, res, versionId)) return undefined;
    const { metadata, merge } = req.body;

    if (!metadata) {
      return res.status(400).json({ error: 'metadata is required' });
    }

    const updatedVersion = await documentVersionService.updateVersionMetadata(
      versionId,
      metadata,
      { merge: merge === true }
    );

    res.status(200).json(updatedVersion);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Download version content
 */
exports.downloadVersion = async (req, res) => {
  try {
    const { versionId } = req.params;

    // Issue #899: authorize via the version's parent document before proceeding.
    if (!await assertVersionAccess(req, res, versionId)) return undefined;
    const downloadResult = await documentVersionService.downloadVersionContent(versionId);

    res.setHeader('Content-Type', downloadResult.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeHeaderFilename(downloadResult.fileName)}"`
    );
    res.setHeader('Content-Length', downloadResult.fileSize);

    res.status(200).send(downloadResult.data);
  } catch (error) {
    if (error.message.includes('not found') || error.message.includes('No storage')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};
