/**
 * Document Version Service
 * Issue #98: Implement Document Version Control
 *
 * Provides document version control functionality including:
 * - Create new versions
 * - Get version history
 * - Compare versions
 * - Restore previous versions
 * - Archive/delete old versions
 */

const crypto = require('crypto');
const databaseAdapter = require('./databaseAdapter');
const fileStorageService = require('./fileStorageService');
const { v4: uuidv4 } = require('uuid');
// Issue #1892: ZeroDB returns numeric fields as STRINGS (#1220) and `+`
// concatenates; `|| 0`/`|| 1` guard absence, not type. #1784 made
// utils/numericField the one definition of the rule.
const { numericField } = require('../utils/numericField');
// Issue #1661: adapter-created rows carry row_id, NOT _id — in production.
// zerodbService's LOCAL FALLBACK invents an _id (zerodbService.js:520-523) but
// the REMOTE branch stores row_data verbatim (:531-535), and the fallback is
// gated out of production (:382-384). So `doc._id` is defined in every test and
// undefined on the real API, and findByIdAndUpdate throws on a falsy id
// (databaseAdapter.js:412-414) — correctly, since #818 was a data-loss incident
// from a null id matching every row. Shared resolver rather than a local copy:
// this bug class has been fixed four times one subsystem at a time (#818,
// #1618, #1629, this), and #1629's own comment names that drift as the reason.
const { rowKey } = require('../utils/rowKey');

/**
 * Issue #2109: order versions HERE, by a coerced number, rather than trusting
 * `{ sort: { versionNumber: -1 } }`.
 *
 * `models/DocumentVersion.js:27` declares `versionNumber` as a number, but a
 * declared type is not enforced at the ZeroDB layer (#1189) and real rows come
 * back as STRINGS (#1220). Both query paths then compared the raw value:
 *
 *   remote — `databaseAdapter.find` forwards `sort` to
 *            `zerodbService.queryTable:750`, which puts it on the wire body for
 *            ZeroDB to order over JSON text.
 *   local  — `zerodbService._localQuery` sorted with bare `<` / `>`.
 *
 * So '11' ranked BELOW '9', and a descending sort over 11 versions gave
 * 9,8,7,6,5,4,3,2,11,10,1.
 *
 * This is the third failure mode #1892 named and left open (see `createVersion`
 * below). #1892 fixed the WRITE side — a bare `+ 1` that corrupted '3' to '31'.
 * That stopped new corruption and did nothing about the ordering of legitimate
 * values, so this reproduces on entirely clean data, from v10 onward.
 *
 * WHY IN-PROCESS AND NOT ONLY IN THE COMPARATOR. The local comparator is fixed
 * too (#2109, zerodbService.js), which makes dev and tests agree with
 * production instead of masking it. But in production the sort executes INSIDE
 * ZeroDB, over JSON text, where neither the stored type nor the comparison can
 * be corrected from this repo. A correctness-critical ordering therefore must
 * not DEPEND on the wire sort. This is the same call #2075/#2062 made for
 * `effectiveDate`, for the same reason.
 *
 * The `sort` option is kept on the queries. It is still the right hint for the
 * storage layer, it makes the intent legible at the call site, and it means a
 * single-row read returns a plausible row rather than an arbitrary one if this
 * helper is ever bypassed. It is simply no longer load-bearing.
 */
const byVersionDesc = (versions) =>
  [...(Array.isArray(versions) ? versions : [])].sort(
    // numericField, not Number(): it rejects the trailing garbage parseFloat
    // would accept and collapses a non-finite value to the fallback instead of
    // letting NaN make the comparator non-transitive. `0` floors an unparseable
    // version below every real one, which is where an unusable row belongs in a
    // "newest first" ordering — the same call #1676 made for a missing key.
    (a, b) => numericField(b && b.versionNumber, 0) - numericField(a && a.versionNumber, 0)
  );

class DocumentVersionService {
  /**
   * Calculate SHA-256 hash of file content for integrity verification
   * @param {Buffer} buffer - File content buffer
   * @returns {string} Hash string prefixed with algorithm
   */
  _calculateFileHash(buffer) {
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    return `sha256:${hash}`;
  }

  /**
   * Generate a unique version ID
   * @returns {string} Version ID
   */
  _generateVersionId() {
    return `DV-${uuidv4().slice(0, 8).toUpperCase()}`;
  }

  /**
   * Create a new version of a document
   * @param {string} documentId - The document ID
   * @param {Buffer} fileBuffer - The file content buffer
   * @param {Object} versionData - Version metadata
   * @returns {Promise<Object>} Created version
   */
  async createVersion(documentId, fileBuffer, versionData) {
    const {
      changeSummary,
      changeDescription,
      author,
      originalFilename,
      mimeType,
      majorVersionBump = false,
      metadata = {}
    } = versionData;

    // Get existing versions to determine version number.
    //
    // Issue #2109: NO `limit: 1`. The wire sort is lexicographic, so the single
    // row it truncates to is the wrong one — and once truncated there is nothing
    // left to re-order. Fetching the set and ordering it here is what makes the
    // allocation below correct. The `sort` hint is kept (see byVersionDesc).
    const existingVersions = await databaseAdapter.find(
      'DocumentVersion',
      { documentId },
      { sort: { versionNumber: -1 } }
    );

    const ordered = byVersionDesc(existingVersions);
    const latestVersion = ordered.length > 0 ? ordered[0] : null;
    // Issue #1892: a BARE `+ 1` — no `|| 0` — so the one site in this file a
    // sweep for the guarded idiom could not match, and the most consequential:
    // v3 became '31', then '311'. The ordering above decides which version is
    // "current", and the corruption breaks it in TWO directions (measured; NOT
    // the "longer always wins" rule I first assumed, since comparison is
    // character-by-character):
    //   '91' > '9'  true   a corrupted v9 outranks its own source -> a STALE
    //                      version becomes current
    //   '31' > '4'  false  a corrupted v3 ranks below a genuine v4 -> the
    //                      NEWEST version becomes invisible
    //   '11' > '9'  false  and a genuine v11 ranks below a genuine v9 —
    //                      #1220's comparison bug
    //
    // Issue #2109 fixes that third mode, which #1892 named and deliberately
    // left open. It is the one that needs NO corrupted row: on entirely clean
    // data, from v10 onward, `latestVersion` was v9 and this allocated a SECOND
    // v10 beside the existing one — so `getVersionByNumber(10)` became
    // ambiguous and the sequence was permanently corrupted. A NEW corruption,
    // introduced after #1892 closed the old one, which is why ordering and
    // allocation had to be fixed together.
    //
    // Issue #1973: the `|| 1` is load-bearing for the same reason the comment
    // on `majorVersion` below says it is — and it was missing here, thirteen
    // lines above that comment, in the same function. `numericField`'s fallback
    // fires only when `Number(x)` is NON-finite, and `Number(null)`,
    // `Number('')` and `Number([])` are all `0`, so a nullish stored
    // `versionNumber` gave `0 + 1` = 1 rather than advancing.
    //
    // That is worse here than for `majorVersion`, which has no consumer beyond
    // display. Two things read `versionNumber`:
    //
    //   - the ordering above, which is what decides WHICH VERSION IS CURRENT.
    //     (#1973 described this as the `limit: 1` query; #2109 removed that
    //     limit and moved the ordering into `byVersionDesc`, for the reason that
    //     helper documents. The consequence is unchanged: a new version numbered
    //     1 instead of 2 does not sort to the top, so the version just uploaded
    //     is not the one served.)
    //   - the storage key below, `.../v${newVersionNumber}/...`, so the new
    //     version is written over the existing v1's path.
    //
    // So it collided with the existing version in both the ordering and the
    // object store, rather than merely being mislabelled.
    const newVersionNumber = latestVersion ? (numericField(latestVersion.versionNumber, 1) || 1) + 1 : 1;

    // Calculate semantic version
    let majorVersion = 1;
    let minorVersion = 0;

    if (latestVersion) {
      if (majorVersionBump) {
        // The `|| 1` is load-bearing: numericField's fallback fires only when
        // Number(x) is NON-finite, and Number(null)/Number('') are both 0 —
        // finite. So numericField(x, 1) alone is 0 for null/'' where (x || 1)
        // was 1, silently renumbering a document's history. Caught by mutation
        // testing on #1889, not by review.
        majorVersion = (numericField(latestVersion.majorVersion, 1) || 1) + 1;
        minorVersion = 0;
      } else {
        majorVersion = numericField(latestVersion.majorVersion, 1) || 1;
        minorVersion = numericField(latestVersion.minorVersion) + 1;
      }
    }

    // Calculate file hash
    const fileHash = this._calculateFileHash(fileBuffer);

    // Generate storage key
    const fileKey = `opencap/documents/${documentId}/v${newVersionNumber}/${originalFilename || 'document'}`;

    // Upload file to storage
    const uploadResult = await fileStorageService.uploadFile(fileBuffer, originalFilename || 'document', {
      metadata: {
        documentId,
        versionNumber: newVersionNumber,
        ...metadata
      }
    });

    // Create version record
    const versionRecord = {
      versionId: this._generateVersionId(),
      documentId,
      versionNumber: newVersionNumber,
      majorVersion,
      minorVersion,
      storageReference: {
        provider: 'zerodb',
        fileKey: uploadResult.fileKey || fileKey,
        bucket: 'documents'
      },
      changeSummary,
      changeDescription,
      author,
      originalFilename: originalFilename || 'document',
      mimeType: mimeType || 'application/octet-stream',
      fileSize: fileBuffer.length,
      fileHash,
      previousVersion: latestVersion ? rowKey(latestVersion) : null,
      nextVersion: null,
      status: 'draft',
      metadata,
      createdBy: author
    };

    // Save the version
    const savedVersion = await databaseAdapter.create('DocumentVersion', versionRecord);

    // Update previous version's nextVersion reference
    if (latestVersion) {
      await databaseAdapter.findByIdAndUpdate(
        'DocumentVersion',
        rowKey(latestVersion),
        { nextVersion: rowKey(savedVersion) },
        { new: true }
      );
    }

    return savedVersion;
  }

  /**
   * Get version history for a document
   * @param {string} documentId - The document ID
   * @param {Object} options - Query options
   * @returns {Promise<Object>} Version history
   */
  async getVersionHistory(documentId, options = {}) {
    const { skip = 0, limit = 100, status } = options;

    const query = { documentId };
    if (status) {
      query.status = status;
    }

    const versions = await databaseAdapter.find('DocumentVersion', query, {
      skip,
      limit,
      sort: { versionNumber: -1 }
    });

    // Issue #2109: order the returned page numerically rather than displaying
    // the storage layer's lexicographic order.
    //
    // HONEST LIMIT, stated rather than glossed: this corrects the ORDER WITHIN
    // the page, not which rows the page contains. When a caller paginates, the
    // remote applies `skip`/`limit` against its own lexicographic ordering, so
    // page 2 of a 15-version document may not hold the versions a numeric
    // ordering would put there. Fixing that means either fetching the whole set
    // before paginating (unbounded) or numeric ordering at the store (not
    // available), so it is a separate decision about pagination semantics and
    // not something to settle inside this fix.
    //
    // It is also not the harm this issue is about: the default `limit` is 100
    // and a document's version count is far below that in practice, so the
    // single-page case — which is every real call today — is now correct. The
    // data-loss paths (`archiveOldVersions`, `getLatestVersion`,
    // `createVersion`) do not paginate at all.
    return {
      versions: byVersionDesc(versions),
      totalVersions: versions.length,
      documentId
    };
  }

  /**
   * Get a version by its ID
   * @param {string} versionId - The version ID
   * @returns {Promise<Object|null>} Version or null
   */
  async getVersionById(versionId) {
    return await databaseAdapter.findById('DocumentVersion', versionId);
  }

  /**
   * Get the latest version of a document
   * @param {string} documentId - The document ID
   * @param {Object} options - Query options
   * @returns {Promise<Object|null>} Latest version or null
   */
  async getLatestVersion(documentId, options = {}) {
    const { status } = options;

    const query = { documentId };
    if (status) {
      query.status = status;
    }

    // Issue #2109: NO `limit: 1`, for the reason byVersionDesc documents — the
    // wire sort is lexicographic, so the one row it truncates to is v9 rather
    // than v11, and truncation leaves nothing to re-order. This is the method
    // that defines "current version" for the whole subsystem: `restoreVersion`,
    // `createVersion`'s allocation and every read-side caller inherit whatever
    // it returns, so the newest content was invisible application-wide.
    const versions = await databaseAdapter.find('DocumentVersion', query, {
      sort: { versionNumber: -1 }
    });

    const ordered = byVersionDesc(versions);
    return ordered.length > 0 ? ordered[0] : null;
  }

  /**
   * Get a specific version by document ID and version number
   * @param {string} documentId - The document ID
   * @param {number} versionNumber - The version number
   * @returns {Promise<Object|null>} Version or null
   */
  async getVersionByNumber(documentId, versionNumber) {
    return await databaseAdapter.findOne('DocumentVersion', {
      documentId,
      versionNumber
    });
  }

  /**
   * Compare two versions and return differences
   * @param {string} versionId1 - First version ID
   * @param {string} versionId2 - Second version ID
   * @returns {Promise<Object>} Comparison result
   */
  async compareVersions(versionId1, versionId2) {
    const version1 = await databaseAdapter.findById('DocumentVersion', versionId1);
    const version2 = await databaseAdapter.findById('DocumentVersion', versionId2);

    if (!version1) {
      throw new Error(`Version ${versionId1} not found`);
    }
    if (!version2) {
      throw new Error(`Version ${versionId2} not found`);
    }

    const differences = {};
    const fieldsToCompare = ['fileSize', 'fileHash', 'mimeType', 'metadata', 'changeSummary'];

    for (const field of fieldsToCompare) {
      const val1 = version1[field];
      const val2 = version2[field];

      if (JSON.stringify(val1) !== JSON.stringify(val2)) {
        differences[field] = {
          from: val1,
          to: val2
        };
      }
    }

    const contentChanged = version1.fileHash !== version2.fileHash;

    // Issue #1650: this is the READ side of the same `._id` defect #1661 fixed
    // on the write paths in this file, and it fails differently — quietly
    // rather than loudly.
    //
    // `_findInZeroDB` unwraps a row as `{ ...row_data, row_id }`
    // (databaseAdapter.js:1094-1099), so a version read back from ZeroDB has no
    // `_id`. On the write paths that produced a throw, because
    // `findByIdAndUpdate` refuses a falsy id (#818). Here it produces
    // `_id: undefined`, which `JSON.stringify` DELETES from the response
    // altogether — so the two identity blocks ship with no id of any kind and
    // the 200 looks perfectly healthy. A client diffing two versions gets back
    // two anonymous blobs it cannot link to a row, cannot label, and cannot
    // feed to restore/publish/delete. Same silent-success class as #1033 and
    // #1007: absence of a key reads as "this object has no id", not as a bug.
    //
    // `versionId` is included as the final fallback because `DocumentVersion`
    // IS registered in `databaseAdapter._businessIdField` (:246), so a caller
    // handed a `DV-` id can resolve it through `_resolveById`'s third step.
    // Ordering matters and is NOT cosmetic: `rowKey` prefers `row_id`, the real
    // ZeroDB column and the key `_resolveById` tries FIRST. Putting the
    // business id first would hand back a `DV-` prefix that ZeroDB
    // substring-matches, and a near-miss can land on a neighbouring row
    // (databaseAdapter.js:341-345) — the trap called out on #1650 for
    // TransferRequest, avoided here by keeping the generic keys ahead of it.
    //
    // Both `_id` and `row_id` are emitted. `_id` keeps the response shape
    // backward-compatible for any existing consumer reading that key, and
    // model-created rows (which do carry `_id`) still report their own.
    const key1 = rowKey(version1, ['versionId']);
    const key2 = rowKey(version2, ['versionId']);

    return {
      version1: {
        _id: key1,
        row_id: version1.row_id,
        versionId: version1.versionId,
        versionNumber: version1.versionNumber,
        fileHash: version1.fileHash,
        fileSize: version1.fileSize
      },
      version2: {
        _id: key2,
        row_id: version2.row_id,
        versionId: version2.versionId,
        versionNumber: version2.versionNumber,
        fileHash: version2.fileHash,
        fileSize: version2.fileSize
      },
      differences,
      contentChanged
    };
  }

  /**
   * Restore a previous version by creating a new version from it
   * @param {string} versionId - Version ID to restore
   * @param {Object} options - Restore options
   * @returns {Promise<Object>} New version created from restored content
   */
  async restoreVersion(versionId, options) {
    const { author, changeSummary } = options;

    // Get the version to restore
    const versionToRestore = await databaseAdapter.findById('DocumentVersion', versionId);
    if (!versionToRestore) {
      throw new Error('Version not found');
    }

    // Get the latest version.
    //
    // Issue #2109: NO `limit: 1`, ordered here. A restore mints a NEW version
    // numbered from this one, so a lexicographic "latest" of v9 would allocate
    // a second v10 — the same collision `createVersion` had, on the path a user
    // reaches precisely when they are trying to recover known-good content.
    const latestVersions = await databaseAdapter.find(
      'DocumentVersion',
      { documentId: versionToRestore.documentId },
      { sort: { versionNumber: -1 } }
    );
    const orderedLatest = byVersionDesc(latestVersions);
    const latestVersion = orderedLatest.length > 0 ? orderedLatest[0] : null;

    // Download the content from the old version
    const downloadResult = await fileStorageService.downloadFile(
      versionToRestore.storageReference.fileKey,
      { includeMetadata: true }
    );

    // Create new version with restored content
    // Issue #1892: the restore path carried the same bare `+ 1`.
    // Issue #1973: and it was still missing the `|| 1` that the `majorVersion`
    // line below carries, so the same nullish-to-1 collapse applied here —
    // including the `v${newVersionNumber}` file key built on the next line.
    const newVersionNumber = latestVersion ? (numericField(latestVersion.versionNumber, 1) || 1) + 1 : 1;
    const fileKey = `opencap/documents/${versionToRestore.documentId}/v${newVersionNumber}/${versionToRestore.originalFilename}`;

    // Upload restored content
    const uploadResult = await fileStorageService.uploadFile(
      downloadResult.data,
      versionToRestore.originalFilename,
      {
        metadata: {
          documentId: versionToRestore.documentId,
          versionNumber: newVersionNumber,
          restoredFrom: versionId
        }
      }
    );

    // Create the new version record
    const versionRecord = {
      versionId: this._generateVersionId(),
      documentId: versionToRestore.documentId,
      versionNumber: newVersionNumber,
      // Issue #1892: majorVersion was passed through RAW here, so a restore
      // wrote the stored STRING straight back into a field declared
      // `type: 'number'` — propagating it one more generation and making the
      // next bump's arithmetic wrong.
      majorVersion: latestVersion ? (numericField(latestVersion.majorVersion, 1) || 1) : 1,
      minorVersion: latestVersion ? numericField(latestVersion.minorVersion) + 1 : 0,
      storageReference: {
        provider: 'zerodb',
        fileKey: uploadResult.fileKey || fileKey,
        bucket: 'documents'
      },
      changeSummary: changeSummary || `Restored from version ${versionToRestore.versionNumber}`,
      changeDescription: `Content restored from version ${versionToRestore.versionNumber}`,
      author,
      originalFilename: versionToRestore.originalFilename,
      mimeType: versionToRestore.mimeType,
      fileSize: versionToRestore.fileSize,
      fileHash: versionToRestore.fileHash,
      previousVersion: latestVersion ? rowKey(latestVersion) : null,
      nextVersion: null,
      status: 'draft',
      metadata: {
        ...versionToRestore.metadata,
        restoredFrom: versionId
      },
      createdBy: author
    };

    // Save the new version
    const savedVersion = await databaseAdapter.create('DocumentVersion', versionRecord);

    // Update previous version's nextVersion reference
    if (latestVersion) {
      await databaseAdapter.findByIdAndUpdate(
        'DocumentVersion',
        rowKey(latestVersion),
        { nextVersion: rowKey(savedVersion) },
        { new: true }
      );
    }

    return savedVersion;
  }

  /**
   * Archive a specific version
   * @param {string} versionId - Version ID to archive
   * @returns {Promise<Object>} Archived version
   */
  async archiveVersion(versionId) {
    const result = await databaseAdapter.findByIdAndUpdate(
      'DocumentVersion',
      versionId,
      { status: 'archived' },
      { new: true }
    );

    if (!result) {
      throw new Error('Version not found');
    }

    return result;
  }

  /**
   * Archive old versions keeping specified number of recent versions
   * @param {string} documentId - Document ID
   * @param {Object} options - Archive options
   * @returns {Promise<Object>} Archive result
   */
  async archiveOldVersions(documentId, options = {}) {
    const { keepLatest = 5 } = options;

    // Get all versions, then order them HERE — issue #2109.
    //
    // THE DATA LOSS THIS FIXES. `.slice(keepLatest)` trusts the ordering to
    // decide what gets archived, and the ordering was lexicographic. Measured
    // over 11 clean versions with keepLatest = 5:
    //
    //   order     9, 8, 7, 6, 5, 4, 3, 2, 11, 10, 1
    //   RETAINED  9, 8, 7, 6, 5
    //   ARCHIVED  4, 3, 2, 11, 10, 1      <- v11 and v10, the two NEWEST
    //
    // So routine use of this endpoint archived the two newest versions of a
    // legal document and kept four older ones. No corrupted row needed; it
    // triggers on any document that reaches v10.
    const allVersions = byVersionDesc(await databaseAdapter.find(
      'DocumentVersion',
      { documentId },
      { sort: { versionNumber: -1 } }
    ));

    if (allVersions.length <= keepLatest) {
      return { archivedCount: 0 };
    }

    // Archive versions beyond keepLatest (excluding already archived)
    const versionsToArchive = allVersions
      .slice(keepLatest)
      .filter(v => v.status !== 'archived' && v.status !== 'deleted');

    let archivedCount = 0;
    for (const version of versionsToArchive) {
      await databaseAdapter.findByIdAndUpdate(
        'DocumentVersion',
        rowKey(version),
        { status: 'archived' },
        { new: true }
      );
      archivedCount++;
    }

    return { archivedCount };
  }

  /**
   * Delete a version (soft or hard delete)
   * @param {string} versionId - Version ID to delete
   * @param {Object} options - Delete options
   * @returns {Promise<Object>} Delete result
   */
  async deleteVersion(versionId, options = {}) {
    const { hard = false } = options;

    if (!hard) {
      // Soft delete - just update status
      const result = await databaseAdapter.findByIdAndUpdate(
        'DocumentVersion',
        versionId,
        { status: 'deleted' },
        { new: true }
      );

      if (!result) {
        throw new Error('Version not found');
      }

      return result;
    }

    // Hard delete
    const version = await databaseAdapter.findById('DocumentVersion', versionId);
    if (!version) {
      throw new Error('Version not found');
    }

    // Update linked list references
    if (version.previousVersion) {
      await databaseAdapter.findByIdAndUpdate(
        'DocumentVersion',
        version.previousVersion,
        { nextVersion: version.nextVersion },
        { new: true }
      );
    }

    if (version.nextVersion) {
      await databaseAdapter.findByIdAndUpdate(
        'DocumentVersion',
        version.nextVersion,
        { previousVersion: version.previousVersion },
        { new: true }
      );
    }

    // Delete file from storage
    if (version.storageReference && version.storageReference.fileKey) {
      try {
        await fileStorageService.deleteFile(version.storageReference.fileKey);
      } catch (error) {
        console.error('Failed to delete file from storage:', error.message);
      }
    }

    // Delete the version record
    await databaseAdapter.findByIdAndDelete('DocumentVersion', versionId);

    return { deleted: true, versionId };
  }

  /**
   * Publish a version (change status to published)
   * @param {string} versionId - Version ID to publish
   * @returns {Promise<Object>} Published version
   */
  async publishVersion(versionId) {
    const result = await databaseAdapter.findByIdAndUpdate(
      'DocumentVersion',
      versionId,
      { status: 'published' },
      { new: true }
    );

    if (!result) {
      throw new Error('Version not found');
    }

    return result;
  }

  /**
   * Update version metadata
   * @param {string} versionId - Version ID
   * @param {Object} metadata - New metadata
   * @param {Object} options - Update options
   * @returns {Promise<Object>} Updated version
   */
  async updateVersionMetadata(versionId, metadata, options = {}) {
    const { merge = false } = options;

    let finalMetadata = metadata;

    if (merge) {
      const existing = await databaseAdapter.findById('DocumentVersion', versionId);
      if (existing) {
        finalMetadata = { ...(existing.metadata || {}), ...metadata };
      }
    }

    const result = await databaseAdapter.findByIdAndUpdate(
      'DocumentVersion',
      versionId,
      { metadata: finalMetadata },
      { new: true }
    );

    if (!result) {
      throw new Error('Version not found');
    }

    return result;
  }

  /**
   * Download version content
   * @param {string} versionId - Version ID
   * @returns {Promise<Object>} Download result with data and metadata
   */
  async downloadVersionContent(versionId) {
    const version = await databaseAdapter.findById('DocumentVersion', versionId);

    if (!version) {
      throw new Error('Version not found');
    }

    if (!version.storageReference || !version.storageReference.fileKey) {
      throw new Error('No storage reference for this version');
    }

    const downloadResult = await fileStorageService.downloadFile(
      version.storageReference.fileKey,
      { includeMetadata: true }
    );

    return {
      data: downloadResult.data,
      contentType: version.mimeType,
      fileName: version.originalFilename,
      fileSize: version.fileSize,
      versionNumber: version.versionNumber
    };
  }
}

module.exports = new DocumentVersionService();
