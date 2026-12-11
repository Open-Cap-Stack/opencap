/**
 * Company-logo upload filter + size cap (issue #2298).
 *
 * The company logo fills the letterhead slot reserved by the document design
 * system (#2297). It is an IMAGE, and a small one — so this is a deliberately
 * narrow filter, separate from the general `documentUploadFilter` (which allows
 * office docs, archives, CSV, etc. and does NOT permit SVG).
 *
 * WHY A DEDICATED FILTER RATHER THAN REUSING documentFileFilter
 *
 *   - documentFileFilter's allowlist is document-shaped: .pdf/.docx/.zip/… plus
 *     raster images. It intentionally excludes SVG. The logo endpoint must
 *     ACCEPT svg (the issue asks for PNG/JPG/SVG), so its allowlist differs.
 *   - A logo has a far smaller sane size cap (2MB) than a 100MB document, so the
 *     cap lives alongside the filter here and the route wires both.
 *
 * WHY BOTH EXTENSION AND MIME ARE CHECKED (same rationale as #1195)
 *
 * `file.mimetype` and `file.originalname` are both client-supplied claims, not
 * measurements, and they fail in opposite directions. Requiring the extension
 * to be on the allowlist AND the declared MIME to be one of the types that
 * extension legitimately carries closes the `evil.svg` declared `image/png`
 * (and the reverse) mismatch that either check alone permits. This mirrors the
 * pattern middleware/documentUploadFilter.js and middleware/profilePhotoUpload.js
 * already use.
 *
 * NOTE ON SVG AT RENDER TIME
 *
 * SVG is accepted for STORAGE (companies legitimately have SVG logos), but
 * PDFKit's `doc.image()` cannot rasterise SVG — so the document generator falls
 * back to the neutral monogram when the stored logo is an SVG. That fallback is
 * handled in the generator (#2297's try/catch) and in the controller's logo
 * resolution, not here; this filter's job is only to admit the right files.
 */

'use strict';

const path = require('path');

// Maximum logo size: 2MB. A letterhead mark does not need more, and a tight cap
// limits the base64 payload pushed into ZeroDB and later re-read per document.
const MAX_LOGO_SIZE_BYTES = 2 * 1024 * 1024;

// extension -> MIME types legitimately seen for it. Images only, plus SVG.
const ALLOWED_LOGO_TYPES_BY_EXTENSION = Object.freeze({
  '.png': ['image/png'],
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  // Browsers send either of these for .svg; some send application/octet-stream
  // for a drag-dropped file, but we do NOT accept octet-stream for SVG — it is
  // the one renderable-as-markup type here, so its declared type must be an
  // actual SVG MIME.
  '.svg': ['image/svg+xml', 'text/xml', 'application/xml'],
});

const ALLOWED_LOGO_EXTENSIONS = Object.freeze(Object.keys(ALLOWED_LOGO_TYPES_BY_EXTENSION));

// Extensions passed to fileStorageService.uploadFile's `allowedTypes` (no dot),
// so its own validateFile() agrees with this filter.
const LOGO_ALLOWED_SERVICE_TYPES = Object.freeze(
  ALLOWED_LOGO_EXTENSIONS.map((e) => e.slice(1))
);

/**
 * multer fileFilter for company-logo uploads. Rejections carry
 * code = 'INVALID_FILE_TYPE' and status = 400 so the existing multer error
 * normalisers answer 400 rather than letting it become a 500.
 */
function logoFileFilter(req, file, cb) {
  const reject = (message) => {
    const err = new Error(message);
    err.code = 'INVALID_FILE_TYPE';
    err.status = 400;
    return cb(err, false);
  };

  const originalName = file && file.originalname ? String(file.originalname) : '';
  const ext = path.extname(originalName).toLowerCase().replace(/\.$/, '');

  if (!ext) {
    return reject(
      `Unsupported logo type: filename has no extension. Allowed: ${ALLOWED_LOGO_EXTENSIONS.join(', ')}`
    );
  }

  if (!ALLOWED_LOGO_EXTENSIONS.includes(ext)) {
    return reject(
      `Unsupported logo type "${ext}". Allowed: ${ALLOWED_LOGO_EXTENSIONS.join(', ')}`
    );
  }

  const declared = (file && file.mimetype ? String(file.mimetype) : '')
    .split(';')[0]
    .trim()
    .toLowerCase();

  if (!declared) {
    return reject('Unsupported logo type: no content type declared');
  }

  const permittedForExt = ALLOWED_LOGO_TYPES_BY_EXTENSION[ext] || [];
  if (!permittedForExt.includes(declared)) {
    return reject(
      `Content type "${declared}" does not match extension "${ext}". ` +
        `Expected one of: ${permittedForExt.join(', ')}`
    );
  }

  return cb(null, true);
}

module.exports = {
  logoFileFilter,
  MAX_LOGO_SIZE_BYTES,
  ALLOWED_LOGO_TYPES_BY_EXTENSION,
  ALLOWED_LOGO_EXTENSIONS,
  LOGO_ALLOWED_SERVICE_TYPES,
};
