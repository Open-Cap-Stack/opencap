'use strict';

/**
 * Shared Content-Disposition filename sanitiser — the single place this
 * codebase prepares a filename that will be interpolated into a response
 * header.
 *
 * Issue #1352: five download handlers built the header by interpolating an
 * uploader-supplied filename straight into a double-quoted string:
 *
 *     res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
 *
 * A filename containing `"` closes the quoted-string early and lets the
 * uploader append a second `filename=` directive to the response every later
 * downloader receives. Node rejects CR/LF in header values itself, so this is
 * not full response-splitting — but the quote-breakout is unblocked, and
 * browsers resolve duplicate `filename=` directives by their own precedence
 * rules. So an uploader who names a file
 *
 *     invoice"; filename="invoice.pdf.exe
 *
 * controls the extension a victim's save dialog offers for a download of that
 * record. Verified against Node's own http.setHeader.
 *
 * WHY THIS LIVES IN utils/ RATHER THAN BEING COPIED A SIXTH TIME
 *
 * The fix already existed twice and reached neither of the five sites, because
 * neither copy was exported:
 *
 *   - controllers/SPVDocument.js::safeHeaderFilename — strips the dangerous
 *     characters; the better of the two for header safety.
 *   - controllers/taxDocumentController.js::sanitizeFilename — runs
 *     path.basename() first, so it also defends against a filename like
 *     `../../etc/passwd` being echoed back as the suggested save name, which
 *     SPVDocument's version does not.
 *
 * This is the same shape as #1268 (four hand-rolled CSV builders, only one
 * escaping anything), and it is resolved the same way: one shared helper that
 * takes the strictly stronger behaviour of both predecessors — basename FIRST,
 * then strip header-breaking characters — so no call site has to remember which
 * of the two protections it needed.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 * It does not percent-encode or RFC 5987 `filename*=`-encode. Non-ASCII is
 * transliterated to `_` instead, matching the existing SPVDocument behaviour
 * that is already in production, because changing the encoding scheme would
 * change the filename users actually see on every download — a behaviour change
 * well beyond a security fix. Any filename containing none of the stripped
 * characters is returned byte-identical, so this is a no-op for real uploads.
 */

const path = require('path');

/** Last-resort name when the input is empty or sanitises away to nothing. */
const FALLBACK = 'document';

/**
 * Make a filename safe to interpolate into a Content-Disposition header.
 *
 * @param {string} name - Filename, typically uploader-supplied.
 * @param {string} [fallback='document'] - Used when `name` is empty or
 *   sanitises to nothing. Callers with a meaningful default (e.g. 'export.csv')
 *   should pass it so the download still gets a sensible extension.
 * @returns {string} A filename containing no quote, backslash, CR, LF or
 *   path separator, at most 200 characters, never empty.
 */
function safeHeaderFilename(name, fallback = FALLBACK) {
  // basename() first (the taxDocumentController protection): strips `../` and
  // any directory component, so a traversal-shaped name cannot be offered back
  // as the suggested save path. Backslashes are normalised to `/` beforehand
  // because path.basename on POSIX does not treat `\` as a separator, and a
  // Windows-style `..\..\evil.exe` would otherwise survive intact.
  const flattened = String(name == null ? '' : name).replace(/\\/g, '/');
  const base = path.basename(flattened);

  const cleaned = base
    // The header-safety strip (the SPVDocument protection). `"` is what breaks
    // the quoted-string; `\` would escape the following character; CR/LF are
    // stripped belt-and-braces even though Node rejects them, so this helper is
    // safe for any future caller that builds a header by concatenation rather
    // than through setHeader.
    .replace(/[\r\n"\\]/g, '')
    // Anything outside printable ASCII becomes `_`. Also catches the C0/C1
    // control range, including NUL and the semicolon-adjacent tricks that rely
    // on non-printables surviving.
    .replace(/[^\x20-\x7E]/g, '_')
    .slice(0, 200)
    .trim();

  // A name that was entirely separators, control characters or quotes — or
  // that reduced to a bare `.`/`..` — must not be returned.
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    const safeFallback = String(fallback || FALLBACK)
      .replace(/[\r\n"\\]/g, '')
      .replace(/[^\x20-\x7E]/g, '_')
      .slice(0, 200)
      .trim();
    return safeFallback || FALLBACK;
  }

  return cleaned;
}

module.exports = { safeHeaderFilename, FALLBACK };
