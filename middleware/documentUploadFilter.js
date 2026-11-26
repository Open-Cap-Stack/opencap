/**
 * Shared document-upload file filter.
 *
 * Issue #1195: three multer configs accepted ANY file type with no
 * `fileFilter` at all —
 *
 *   routes/v1/documentRoutes.js        (live, mounted at /api/v1/documents)
 *   routes/v1/fileStorageRoutes.js     (live, mounted at /api/v1/files)
 *   routes/v1/documentVersionRoutes.js (not mounted; latent)
 *
 * while five sibling upload configs in the same codebase each restrict type
 * with their own slightly different hand-rolled list. This module is the one
 * canonical list the issue asked for, so the next upload config has something
 * to import rather than a sixth variant to invent.
 *
 * WHY BOTH MIME TYPE AND EXTENSION ARE CHECKED
 *
 * `file.mimetype` is supplied by the CLIENT in the multipart part headers — it
 * is a claim, not a measurement, and curl will send whatever you tell it. The
 * extension comes from `file.originalname`, also client-supplied. Neither is
 * trustworthy alone, and they fail in opposite directions:
 *
 *   - MIME only: `evil.html` sent as `application/pdf` passes, and
 *     documentRoutes' diskStorage then writes it to disk as `<ts>.html`
 *     (`filename:` uses `path.extname(file.originalname)` verbatim).
 *   - Extension only: `evil.pdf` sent as `text/html` passes, and
 *     documentController stores that mimetype as the record's `contentType`
 *     (controllers/documentController.js:120-121), which
 *     `downloadDocument` later echoes straight back as the response
 *     `Content-Type` header.
 *
 * Requiring BOTH to be on the allowlist, and requiring them to AGREE about
 * which format this is, closes the mismatch that either check alone permits.
 * This is the pattern middleware/profilePhotoUpload.js already uses (the only
 * one of the five existing filters that checks both); dataRoomUpload checks
 * extension only, documentEmbeddingController and financialDataRoutes check
 * one or the other.
 *
 * WHY THIS IS MORE THAN AN ABUSE VECTOR
 *
 * #1195 assessed the impact as storing/redistributing arbitrary file types,
 * reasoning that downloads are served `Content-Disposition: attachment`, which
 * browsers save rather than execute. That is true of fileStorageController,
 * but NOT of the document download path, which supports `?disposition=inline`
 * and, for inline requests, deliberately relaxes framing:
 *
 *     res.setHeader('X-Frame-Options', 'SAMEORIGIN');
 *     res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
 *     res.setHeader('Content-Type', contentType);   // stored file.mimetype
 *     res.setHeader('Content-Disposition', `inline; filename="..."`);
 *
 * So the pre-fix chain was: upload `evil.html` as `text/html` (accepted, no
 * filter) → stored verbatim as the record's contentType → request it with
 * `?disposition=inline` → served as `text/html` and rendered, same-origin
 * framing explicitly permitted. That is stored XSS executing in the
 * application's own origin with access to the viewer's session, not a
 * reputational concern. Blocking `text/html` at upload is what breaks it.
 */

const path = require('path');

/**
 * The canonical allowlist: extension → the MIME types legitimately seen for it.
 *
 * Union of what the existing five filters between them already allow for
 * document-ish uploads, so this only ever TIGHTENS the three unfiltered
 * configs and does not loosen anything that was previously restricted.
 *
 * `application/octet-stream` is accepted for the binary office/archive formats
 * because real browsers genuinely send it for .docx/.xlsx/.zip — the same
 * concession middleware/dataRoomUpload.js already makes, with the same comment.
 * It is deliberately NOT accepted for .txt/.csv/.html-adjacent text formats,
 * where it would be an escape hatch for an attacker-chosen renderable type.
 */
const ALLOWED_TYPES_BY_EXTENSION = Object.freeze({
  '.pdf': ['application/pdf'],
  '.doc': ['application/msword', 'application/octet-stream'],
  '.docx': [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/octet-stream',
  ],
  '.xls': ['application/vnd.ms-excel', 'application/octet-stream'],
  '.xlsx': [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/octet-stream',
  ],
  '.ppt': ['application/vnd.ms-powerpoint', 'application/octet-stream'],
  '.pptx': [
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/octet-stream',
  ],
  '.csv': ['text/csv', 'application/csv', 'text/plain'],
  '.txt': ['text/plain'],
  '.json': ['application/json', 'text/plain'],
  '.zip': ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.png': ['image/png'],
  '.gif': ['image/gif'],
  '.webp': ['image/webp'],
  '.tif': ['image/tiff'],
  '.tiff': ['image/tiff'],
});

const ALLOWED_EXTENSIONS = Object.freeze(Object.keys(ALLOWED_TYPES_BY_EXTENSION));

const ALLOWED_MIME_TYPES = Object.freeze([
  ...new Set(Object.values(ALLOWED_TYPES_BY_EXTENSION).flat()),
]);

/**
 * Build a multer `fileFilter`.
 *
 * Rejections are surfaced as an Error carrying `code = 'INVALID_FILE_TYPE'`
 * and `status = 400`, matching dataRoomUpload/profilePhotoUpload so the
 * existing multer error normalisers answer 400 rather than letting an
 * unrecognised error become a 500.
 */
function createDocumentFileFilter(options = {}) {
  const { allowedExtensions = ALLOWED_EXTENSIONS } = options;

  return function documentFileFilter(req, file, cb) {
    const reject = (message, code) => {
      const err = new Error(message);
      err.code = code;
      err.status = 400;
      return cb(err, false);
    };

    const originalName = file && file.originalname ? String(file.originalname) : '';
    // Normalise away a trailing dot and case. `path.extname` already ignores a
    // leading dot (".env" → ""), so a dotfile with no real extension lands in
    // the empty-extension branch below rather than being read as its own name.
    const ext = path.extname(originalName).toLowerCase().replace(/\.$/, '');

    if (!ext) {
      return reject(
        `Unsupported file type: filename has no extension. Allowed: ${allowedExtensions.join(', ')}`,
        'INVALID_FILE_TYPE'
      );
    }

    if (!allowedExtensions.includes(ext)) {
      return reject(
        `Unsupported file type "${ext}". Allowed: ${allowedExtensions.join(', ')}`,
        'INVALID_FILE_TYPE'
      );
    }

    // The client's declared type must itself be allowed AND must be one of the
    // types this extension legitimately carries. The second half is the part
    // that matters: it is what stops `evil.pdf` declared `text/html` — where
    // each half is individually fine but the pair is a lie — from being stored
    // with a renderable contentType.
    const declared = (file && file.mimetype ? String(file.mimetype) : '')
      .split(';')[0]
      .trim()
      .toLowerCase();

    if (!declared) {
      return reject('Unsupported file type: no content type declared', 'INVALID_FILE_TYPE');
    }

    const permittedForExt = ALLOWED_TYPES_BY_EXTENSION[ext] || [];
    if (!permittedForExt.includes(declared)) {
      return reject(
        `Content type "${declared}" does not match extension "${ext}". ` +
          `Expected one of: ${permittedForExt.join(', ')}`,
        'INVALID_FILE_TYPE'
      );
    }

    return cb(null, true);
  };
}

/** Default filter instance for the three configs #1195 is about. */
const documentFileFilter = createDocumentFileFilter();

module.exports = {
  documentFileFilter,
  createDocumentFileFilter,
  ALLOWED_TYPES_BY_EXTENSION,
  ALLOWED_EXTENSIONS,
  ALLOWED_MIME_TYPES,
};
