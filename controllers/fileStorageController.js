/**
 * File Storage Controller
 *
 * Handles HTTP requests for file storage operations
 * using ZeroDB file storage service
 *
 * Issue #30: Implement file storage integration
 */

const fileStorageService = require('../services/fileStorageService');
const {
  isCompanyScopeSatisfied,
  isPlatformRole,
  // Issue #1596: needed to strip tenancy from the NESTED metadata blob.
  // stripTenancyFields itself is no help here — it deletes TOP-LEVEL aliases,
  // and a file's companyId lives one level down inside `metadata`, which is
  // exactly why this payload survived the #1170/#1174/#1201/#1207 sweeps.
  COMPANY_ID_ALIASES,
} = require('../middleware/companyScope');

/**
 * Issue #1607: bound a presigned URL's lifetime in THIS application.
 *
 * `expiresIn` came straight from the query string as
 * `parseInt(req.query.expiresIn, 10) || 3600` and was forwarded to ZeroDB's
 * signing endpoint with no clamp at either layer. The authorization here is
 * sound (#1074 — resolveOwnedFile runs before the mint), but this is the other
 * dimension of the same risk the header comment above already identifies: a
 * correctly-authorised signed URL with a 1000-year lifetime is a durable
 * credential that outlives any session, password rotation, role change or
 * offboarding of the user who minted it. Closer to #1218's
 * long-lived-minted-credential concern than to an IDOR.
 *
 * Deliberately enforced here rather than relying on ZeroDB's own defaults.
 * Whether ZeroDB clamps `expires_in` server-side could not be determined (no
 * live credential), and an application should not depend on an external
 * dependency for a security-relevant bound it can enforce for free. If ZeroDB
 * does clamp, this changes nothing operationally and still removes the
 * dependency.
 *
 * 24h rather than the 3600s default: long enough for a download link shared by
 * email to survive a working day, short enough that a leaked URL is not a
 * standing credential.
 *
 * Also fixes two inputs the issue does not name, both measured:
 *   '-1'  -> parseInt gives -1, which is TRUTHY, so a negative expiry was
 *            forwarded verbatim to a signing API.
 *   '1e9' -> parseInt stops at the 'e' and yields 1, so a client meaning "a
 *            billion" got a link that expired in ONE SECOND. Safe, but a
 *            confusing failure rather than a safe one.
 * Validating a range fixes both; capping only the top fixes neither.
 */
const DEFAULT_PRESIGNED_EXPIRY_SECONDS = 3600;
const MIN_PRESIGNED_EXPIRY_SECONDS = 60;
const MAX_PRESIGNED_EXPIRY_SECONDS = 24 * 60 * 60;

/**
 * @param {*} raw - req.query.expiresIn
 * @returns {number} seconds, within [MIN, MAX]
 */
const resolvePresignedExpiry = (raw) => {
  // Number() rather than parseInt: it refuses '1e9'-style and trailing-garbage
  // input outright instead of silently truncating it to a different number.
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_PRESIGNED_EXPIRY_SECONDS;
  }
  const seconds = Math.floor(parsed);
  if (seconds < MIN_PRESIGNED_EXPIRY_SECONDS) return MIN_PRESIGNED_EXPIRY_SECONDS;
  if (seconds > MAX_PRESIGNED_EXPIRY_SECONDS) return MAX_PRESIGNED_EXPIRY_SECONDS;
  return seconds;
};

/**
 * Issue #1596: return a metadata blob whose tenancy is SERVER-controlled.
 *
 * The caller may edit any user metadata they like; they may not choose which
 * company owns the file. Two outcomes this closes, both confirmed against the
 * real controller and service:
 *
 *   RETENANT — `{ metadata: { companyId: 'victim-co' } }` moved a file the
 *   caller legitimately owned into another company. listFiles filters on
 *   metadata.companyId, so it appeared in the victim's listing and their users
 *   could download it. Self-legitimising: after the move every ownership
 *   comparison agrees.
 *
 *   ORPHAN — `merge` defaults to FALSE, so the service REPLACES the blob. A
 *   description-only edit erased companyId, leaving the file invisible to every
 *   listing and denied by resolveOwnedFile to every caller including its owner:
 *   unreadable and undeletable through any API path. That one needs no malice.
 *
 * @param {Object} clientMetadata - the caller's `metadata` payload
 * @param {Object} ownedFile - the record resolveOwnedFile already authorised
 * @returns {Object} metadata with the file's true companyId re-stamped
 */
const withServerTenancy = (clientMetadata, ownedFile) => {
  const safe = { ...(clientMetadata || {}) };
  for (const alias of COMPANY_ID_ALIASES) delete safe[alias];
  // Re-stamp from the RESOLVED record, not from req.user: a platform role
  // acting on another company's file must not silently move it to their own.
  safe.companyId = ownedFile?.metadata?.companyId;
  return safe;
};
// Issue #1352: metadata.fileName is uploader-supplied and is interpolated into
// a Content-Disposition header.
const { safeHeaderFilename } = require('../utils/safeHeaderFilename');

/**
 * Issue #1074: every by-ID handler in this file resolved a file by `:id` alone
 * with no company check — downloadFile (raw bytes via res.send), deleteFile
 * (destructive), getPresignedUrl, getFileMetadata, updateFileMetadata,
 * createVersion, getVersionHistory.
 *
 * getPresignedUrl deserves separate mention: it returns a SIGNED URL, so a
 * successful cross-tenant call produced a credential that kept working after
 * the request ended and outside the scope of any later fix. The others leak or
 * destroy at request time; that one leaks durably.
 *
 * WHERE THE TENANCY LIVES, AND WHY THE OBVIOUS FIX WOULD BREAK EVERYTHING
 *
 * Files do carry a company, but not at the top level. fileStorageService
 * .uploadFile builds `fullMetadata = { ...metadata, companyId, uploadedBy, … }`
 * and persists it as `file_metadata`; getFileMetadata surfaces that blob as
 * `metadata`. So the company is `metadata.companyId` — nested.
 *
 * Calling isCompanyScopeSatisfied(file, user) directly would therefore find no
 * tenancy under any #970 alias and, correctly per #970, DENY every file to
 * everyone. Right default, wrong outcome: that breaks all file access rather
 * than scoping it — the taxDocumentController/SPV.js trap from #1007, where a
 * correct-looking narrowing removed legitimate access.
 *
 * So the company is lifted out of the nested blob and handed to the shared
 * predicate, rather than hand-writing a `!==` comparison here (the #984 drift
 * this codebase has paid for repeatedly). This matches how #856 scoped
 * listFiles, which filters on `f.metadata.companyId` in the service.
 *
 * 404 rather than 403 on a foreign file, so file ids cannot be enumerated.
 *
 * @returns {Object|null} the file metadata, or null once a response was sent
 */
const resolveOwnedFile = async (req, res, id) => {
  let metadata;
  try {
    metadata = await fileStorageService.getFileMetadata(id);
  } catch (error) {
    if (String(error.message || '').includes('not found')) {
      res.status(404).json({ message: 'File not found' });
      return null;
    }
    throw error;
  }

  if (!metadata) {
    res.status(404).json({ message: 'File not found' });
    return null;
  }

  // Lift the nested company so the shared predicate can see it. Passing the
  // raw metadata object would deny every file — see the note above.
  const tenancy = { companyId: metadata?.metadata?.companyId };
  if (!isCompanyScopeSatisfied(tenancy, req.user)) {
    res.status(404).json({ message: 'File not found' });
    return null;
  }

  return metadata;
};

/**
 * Upload a single file
 * POST /api/v1/files
 */
exports.uploadFile = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file provided' });
    }

    const { category, metadata: metadataStr } = req.body;
    let metadata = {};

    if (metadataStr) {
      try {
        metadata = JSON.parse(metadataStr);
      } catch (e) {
        metadata = {};
      }
    }

    const options = {
      companyId: req.user?.companyId,
      uploadedBy: req.user?.userId,
      category,
      metadata
    };

    const result = await fileStorageService.uploadFile(
      req.file.buffer,
      req.file.originalname,
      options
    );

    res.status(201).json(result);
  } catch (error) {
    if (error.message.includes('size exceeds') || error.message.includes('not allowed')) {
      return res.status(400).json({ message: error.message });
    }
    console.error('File upload error:', error);
    res.status(500).json({ message: `File upload failed: ${error.message}` });
  }
};

/**
 * Upload multiple files
 * POST /api/v1/files/batch
 */
exports.uploadMultipleFiles = async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ message: 'No files provided' });
    }

    const files = req.files.map(f => ({
      buffer: f.buffer,
      name: f.originalname
    }));

    const options = {
      companyId: req.user?.companyId,
      uploadedBy: req.user?.userId
    };

    const result = await fileStorageService.uploadMultipleFiles(files, options);

    // Return 207 Multi-Status if there were partial failures
    const statusCode = result.failed > 0 ? 207 : 201;
    res.status(statusCode).json(result);
  } catch (error) {
    console.error('Batch file upload error:', error);
    res.status(500).json({ message: `Batch upload failed: ${error.message}` });
  }
};

/**
 * Download a file
 * GET /api/v1/files/:id/download
 */
exports.downloadFile = async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #1074: authorize before streaming the bytes. This fetched metadata
    // purely for the response headers and never checked ownership.
    const metadata = await resolveOwnedFile(req, res, id);
    if (!metadata) return undefined;

    // Download file content
    const file = await fileStorageService.downloadFile(id);

    // Set response headers
    res.setHeader('Content-Type', metadata.contentType || file.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeHeaderFilename(metadata.fileName)}"`
    );
    res.setHeader('Content-Length', file.size || file.data.length);

    res.status(200).send(file.data);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ message: 'File not found' });
    }
    console.error('File download error:', error);
    res.status(500).json({ message: `Download failed: ${error.message}` });
  }
};

/**
 * Get presigned URL for file
 * GET /api/v1/files/:id/url
 */
exports.getPresignedUrl = async (req, res) => {
  try {
    const { id } = req.params;
    // Issue #1607: clamped server-side — see resolvePresignedExpiry.
    const expiresIn = resolvePresignedExpiry(req.query.expiresIn);

    // Issue #1074: authorize BEFORE minting a signed URL — the credential
    // outlives the request, so a cross-tenant mint cannot be walked back.
    if (!(await resolveOwnedFile(req, res, id))) return undefined;

    const result = await fileStorageService.getPresignedUrl(id, { expiresIn });

    res.status(200).json(result);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ message: 'File not found' });
    }
    console.error('Presigned URL error:', error);
    res.status(500).json({ message: `Failed to generate presigned URL: ${error.message}` });
  }
};

/**
 * Get file metadata
 * GET /api/v1/files/:id/metadata
 */
exports.getFileMetadata = async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #1074: resolve and authorize.
    const metadata = await resolveOwnedFile(req, res, id);
    if (!metadata) return undefined;

    res.status(200).json(metadata);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ message: 'File not found' });
    }
    console.error('Get metadata error:', error);
    res.status(500).json({ message: `Failed to get file metadata: ${error.message}` });
  }
};

/**
 * Update file metadata
 * PATCH /api/v1/files/:id/metadata
 */
exports.updateFileMetadata = async (req, res) => {
  try {
    const { id } = req.params;
    const { metadata, merge = false } = req.body;

    // Issue #1074: authorize before mutating another company's file metadata.
    const ownedFile = await resolveOwnedFile(req, res, id);
    if (!ownedFile) return undefined;

    // Issue #1596: the ownership check above answers "may this caller edit this
    // file?" — never "may this caller change which company owns it?", nor "may
    // a partial update delete the tenancy field?". Both were possible.
    const result = await fileStorageService.updateFileMetadata(
      id,
      withServerTenancy(metadata, ownedFile),
      { merge }
    );

    res.status(200).json(result);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ message: 'File not found' });
    }
    console.error('Update metadata error:', error);
    res.status(500).json({ message: `Failed to update metadata: ${error.message}` });
  }
};

/**
 * List files
 * GET /api/v1/files
 */
exports.listFiles = async (req, res) => {
  try {
    const { page = 1, limit = 20, contentType } = req.query;
    const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);

    // Scope to the caller's company (#856). This handler previously passed no
    // companyId at all, so the listing returned every company's files.
    const companyId = req.user?.companyId;
    if (!companyId) {
      return res.status(200).json({
        files: [],
        pagination: {
          page: parseInt(page, 10),
          limit: parseInt(limit, 10),
          total: 0,
          totalPages: 0
        }
      });
    }

    const result = await fileStorageService.listFiles({
      skip,
      limit: parseInt(limit, 10),
      contentType,
      companyId
    });

    res.status(200).json({
      files: result.files,
      pagination: {
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        total: result.total,
        totalPages: Math.ceil(result.total / parseInt(limit, 10))
      }
    });
  } catch (error) {
    console.error('List files error:', error);
    res.status(500).json({ message: `Failed to list files: ${error.message}` });
  }
};

/**
 * Delete a file
 * DELETE /api/v1/files/:id
 */
exports.deleteFile = async (req, res) => {
  try {
    const { id } = req.params;
    const soft = req.query.soft === 'true';

    // Issue #1074: authorize before destroying the file.
    if (!(await resolveOwnedFile(req, res, id))) return undefined;

    const result = await fileStorageService.deleteFile(id, { soft });

    res.status(200).json(result);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ message: 'File not found' });
    }
    console.error('Delete file error:', error);
    res.status(500).json({ message: `Failed to delete file: ${error.message}` });
  }
};

/**
 * Create a new version of a file
 * POST /api/v1/files/:id/versions
 */
exports.createVersion = async (req, res) => {
  try {
    const { id } = req.params;

    if (!req.file) {
      return res.status(400).json({ message: 'No file provided for new version' });
    }

    // Issue #1074: authorize before adding a version to another company's file.
    const ownedFile = await resolveOwnedFile(req, res, id);
    if (!ownedFile) return undefined;

    // Issue #1596: with preserveMetadata false the service built the new row's
    // metadata as `{ previousVersion: fileId }` — no companyId — orphaning the
    // version exactly as a tenancy-erasing PATCH did. preserveMetadata governs
    // USER metadata; tenancy is not user metadata, so it is passed separately
    // and applied regardless.
    const options = {
      preserveMetadata: req.body.preserveMetadata !== 'false',
      companyId: ownedFile?.metadata?.companyId,
    };

    const result = await fileStorageService.createVersion(id, req.file.buffer, options);

    res.status(201).json(result);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ message: 'Original file not found' });
    }
    console.error('Create version error:', error);
    res.status(500).json({ message: `Failed to create version: ${error.message}` });
  }
};

/**
 * Get version history of a file
 * GET /api/v1/files/:id/versions
 */
exports.getVersionHistory = async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #1074: authorize before disclosing version history.
    if (!(await resolveOwnedFile(req, res, id))) return undefined;

    const history = await fileStorageService.getVersionHistory(id);

    res.status(200).json(history);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ message: 'File not found' });
    }
    console.error('Get version history error:', error);
    res.status(500).json({ message: `Failed to get version history: ${error.message}` });
  }
};

/**
 * Restore a previous version
 * POST /api/v1/files/:id/restore
 */
exports.restoreVersion = async (req, res) => {
  try {
    const { id } = req.params;
    const { version } = req.body;

    if (!version) {
      return res.status(400).json({ message: 'Version number required' });
    }

    // Issue #1074: authorize before restoring a version on another company's
    // file — this mutates the live file content.
    if (!(await resolveOwnedFile(req, res, id))) return undefined;

    const result = await fileStorageService.restoreVersion(id, version);

    res.status(200).json(result);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ message: 'File or version not found' });
    }
    console.error('Restore version error:', error);
    res.status(500).json({ message: `Failed to restore version: ${error.message}` });
  }
};

/**
 * Get storage usage statistics
 * GET /api/v1/files/usage
 */
exports.getStorageUsage = async (req, res) => {
  try {
    const companyId = req.user?.companyId;

    const usage = await fileStorageService.getStorageUsage(companyId);

    res.status(200).json(usage);
  } catch (error) {
    console.error('Get storage usage error:', error);
    res.status(500).json({ message: `Failed to get storage usage: ${error.message}` });
  }
};

/**
 * Search files by metadata
 * POST /api/v1/files/search
 */
exports.searchFiles = async (req, res) => {
  try {
    const { criteria, skip = 0, limit = 100 } = req.body;

    if (!criteria || Object.keys(criteria).length === 0) {
      return res.status(400).json({ message: 'Search criteria required' });
    }

    // Issue #1074: criteria came straight from the body with NO company
    // scoping, so a caller could search every tenant's file metadata in bulk —
    // no id guessing required, which makes it broader than the by-ID gaps this
    // issue was filed for.
    //
    // companyId is pinned server-side and overrides any client-supplied value,
    // so it cannot be widened by passing `companyId: undefined` or another
    // tenant's id. Platform roles may search across companies deliberately.
    const callerCompanyId = req.user?.companyId;
    const scopedCriteria = { ...criteria };

    if (callerCompanyId) {
      // Pin server-side. Assigning AFTER the spread means a client-supplied
      // companyId cannot widen or redirect the search.
      scopedCriteria.companyId = callerCompanyId;
    } else if (isPlatformRole(req.user?.role)) {
      // A platform operator with no company of their own may search across
      // companies deliberately, so leave the criteria unpinned.
      delete scopedCriteria.companyId;
    } else {
      // No resolvable company and not a platform operator: nothing rather than
      // everything (#1033 absent-filter shape).
      return res.status(200).json({ files: [], total: 0 });
    }

    const result = await fileStorageService.searchFilesByMetadata(scopedCriteria, { skip, limit });

    res.status(200).json(result);
  } catch (error) {
    console.error('Search files error:', error);
    res.status(500).json({ message: `Search failed: ${error.message}` });
  }
};

// Issue #1607: exported so tests assert against the named bound rather than a
// duplicated literal — a test with its own copy of 24*60*60 would keep passing
// if the real limit were widened.
exports.MAX_PRESIGNED_EXPIRY_SECONDS = MAX_PRESIGNED_EXPIRY_SECONDS;
exports.MIN_PRESIGNED_EXPIRY_SECONDS = MIN_PRESIGNED_EXPIRY_SECONDS;
