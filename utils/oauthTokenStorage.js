'use strict';

/**
 * OAuth token storage helpers.
 *
 * Issue #1715: `utils/tokenEncryption` has three production consumers, and one
 * of them never decrypted. Google OAuth tokens were written AES-256-GCM
 * encrypted by `app.js` (:705, :808, :906) and read back verbatim by
 * `services/googleIntegrationService.getStoredToken`, so the CIPHERTEXT was
 * sent to Google as a Bearer credential. Google answered 401, the handler
 * swallowed it, and Drive/Gmail search returned `{ connected: true, files: [] }`
 * — a success-shaped failure that renders as "connected, your Drive is empty".
 *
 * `services/mercuryService` had the correct shape already, as a private
 * function. It lives here now so the next integration has one obvious thing to
 * call rather than a third hand-rolled copy — the #984 argument.
 *
 * WHY SHAPE DETECTION RATHER THAN AN UNCONDITIONAL `decrypt`.
 *
 * The column is genuinely mixed. All three `app.js` write sites wrap `encrypt`
 * in a try/catch that falls back to storing PLAINTEXT with only a
 * `console.warn` when encryption is unavailable:
 *
 *     try   { encAccessToken = encrypt(tokens.access_token); }
 *     catch (e) { console.warn('Token encryption unavailable, storing plaintext'); }
 *
 * `mercuryService` does the same. So any row written while `ENCRYPTION_KEY` was
 * unset holds a bare token, and an unconditional `decrypt` would throw on
 * exactly those rows — swapping a broken-for-everyone bug for a
 * broken-for-the-oldest-rows one. Detecting the format is what makes the fix
 * safe to deploy without a migration.
 *
 * The detection is the stored FORMAT, `iv:authTag:ciphertext` — three
 * base64 segments separated by colons. A real Google access token
 * (`ya29.…`) contains no colons, so the two shapes do not overlap. The
 * decrypt is still wrapped: a value that merely looks like the format but
 * is not ours (or was encrypted under a rotated key) is returned unchanged
 * rather than throwing, which keeps a key rotation from taking every
 * integration offline at once.
 */

/**
 * Decrypt a stored OAuth token if it is in the encrypted storage format.
 *
 * Safe to call on a value in either format, and on null/undefined.
 *
 * @param {string|null|undefined} token - the value as stored
 * @returns {string|null|undefined} the usable token
 */
function decryptStoredToken(token) {
  if (!token || typeof token !== 'string') return token;

  // Encrypted tokens are `iv:authTag:ciphertext` — exactly three segments.
  if (token.split(':').length !== 3) return token;

  try {
    const { decrypt } = require('./tokenEncryption');
    return decrypt(token);
  } catch (e) {
    // Not ours, or encrypted under a key we no longer hold. Returning the
    // value unchanged preserves the pre-encryption behaviour for legacy rows
    // instead of failing the whole request.
    return token;
  }
}

/**
 * Encrypt an OAuth token for storage, falling back to plaintext when
 * encryption is unavailable, and reporting WHICH happened.
 *
 * Issue #1742: before this, the four write sites with this fallback (app.js's
 * three OAuth callbacks, and mercuryService's token-refresh path) announced a
 * plaintext fallback with nothing but a `console.warn` — no metric, no error,
 * no row flag. Nothing downstream could tell an encrypted row from a
 * plaintext one except by inspecting the value's shape, which is exactly what
 * `decryptStoredToken` above already has to do on READ. On WRITE, the gap
 * meant a row written during any window when `ENCRYPTION_KEY` was absent or
 * wrong stayed plaintext forever, with no way to find such rows afterward — a
 * prerequisite any #1409/#1023-style cleanup audit could not even start
 * without.
 *
 * This still mirrors the existing write-side behaviour in `app.js` and
 * `mercuryService` rather than inventing a stricter one: a refresh that
 * cannot encrypt must still store a USABLE token, or the integration breaks on
 * key misconfiguration instead of merely losing at-rest protection. That
 * trade is issue #1742's own "option 1" (fail closed) and it is explicitly a
 * product/availability decision, not something to decide unilaterally here.
 *
 * `console.error`, not `console.warn` — the issue's own complaint was that
 * this downgrade was too quiet to find in logs, and `warn` is exactly that
 * severity elsewhere in this codebase's logging.
 *
 * Callers that must NOT silently downgrade should encrypt explicitly and
 * handle the error — `models/AccountingConnection.js` does exactly that.
 *
 * @param {string|null|undefined} token - the plaintext token
 * @returns {{ value: string|null|undefined, encrypted: boolean }}
 *   `value` is what to store; `encrypted` says whether it is ciphertext.
 *   Callers should persist `encrypted` alongside the token (e.g. as
 *   `tokenEncrypted` on the row) so a plaintext row is findable later.
 */
function encryptTokenForStorageWithStatus(token) {
  if (!token || typeof token !== 'string') return { value: token, encrypted: false };

  try {
    const { encrypt } = require('./tokenEncryption');
    return { value: encrypt(token), encrypted: true };
  } catch (e) {
    console.error('Token encryption unavailable, storing plaintext:', e.message);
    return { value: token, encrypted: false };
  }
}

/**
 * Backward-compatible wrapper: returns just the value, for the one existing
 * caller (`services/googleIntegrationService.js:101`) that does not yet
 * persist the `tokenEncrypted` marker. Implemented IN TERMS OF the status
 * function so the two cannot drift (#984) — there is exactly one place the
 * encrypt/fallback decision is made.
 *
 * @param {string|null|undefined} token - the plaintext token
 * @returns {string|null|undefined} the value to store
 */
function encryptTokenForStorage(token) {
  return encryptTokenForStorageWithStatus(token).value;
}

module.exports = { decryptStoredToken, encryptTokenForStorage, encryptTokenForStorageWithStatus };
