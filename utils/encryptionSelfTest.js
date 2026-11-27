'use strict';

/**
 * Encryption key self-test.
 * Issue #1742, option 3.
 *
 * `config/validateEnv.js` guards `ENCRYPTION_KEY` at STARTUP only — a missing
 * or malformed key is a hard error in production at boot time. That cannot
 * catch a key that becomes wrong AFTER boot (a bad secrets deploy, a rotation
 * that updated one of several places it is read from but not all, etc.).
 * Without a runtime check, that failure mode is invisible until someone
 * notices a plaintext row — exactly the silent-downgrade shape #1742 is
 * about.
 *
 * This is deliberately narrow: it answers one question — "does
 * encrypt/decrypt still round-trip under the CURRENT value of
 * ENCRYPTION_KEY" — and says nothing about which OAuth integration rows are
 * already affected. Finding those needs the `tokenEncrypted` marker from
 * `utils/oauthTokenStorage.encryptTokenForStorageWithStatus` plus a count,
 * which in turn needs #1409's blocked ZeroDB credential. This module is the
 * part that needs no product decision and no blocked credential.
 */

/**
 * Round-trip a probe value through encrypt/decrypt and report the result.
 * Never throws — a caller checking "is the key healthy" should get an
 * answer, not an exception to catch.
 *
 * @returns {{ ok: boolean, error: string|null }}
 */
function checkEncryptionKey() {
  const PROBE = '__encryption_self_test_probe__';
  try {
    const { encrypt, decrypt } = require('./tokenEncryption');
    const roundTripped = decrypt(encrypt(PROBE));
    if (roundTripped !== PROBE) {
      return { ok: false, error: 'Encryption round-trip produced a mismatched value' };
    }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Start a recurring self-test on an interval, logging a loud `console.error`
 * whenever the key is unhealthy — the point is that a bad key becomes an
 * alert an operator can act on, not a silent downgrade on the next token
 * write. Deliberately does not throw, retry, or take any corrective action;
 * deciding what happens to the running process on a persistently bad key
 * (restart? refuse new OAuth connects? just alert?) is #1742's "option 1"
 * territory — a product call, not this function's.
 *
 * @param {Object} [opts]
 * @param {number} [opts.intervalMs=3600000] - how often to re-check (default 1h)
 * @param {boolean} [opts.runImmediately=true] - also check once synchronously on start
 * @returns {{ stop: Function }} a handle to cancel the schedule
 */
function startSelfTestSchedule({ intervalMs = 3600000, runImmediately = true } = {}) {
  const run = () => {
    const result = checkEncryptionKey();
    if (!result.ok) {
      console.error(
        `[#1742] ENCRYPTION_KEY self-test FAILED: ${result.error}. ` +
        'OAuth tokens written from this point will fall back to plaintext storage.'
      );
    }
  };

  if (runImmediately) run();

  const handle = setInterval(run, intervalMs);
  // Node >= 11: unref so this never keeps the process alive on its own
  // (tests, short-lived scripts, graceful shutdown).
  if (typeof handle.unref === 'function') handle.unref();

  return {
    stop: () => clearInterval(handle),
  };
}

module.exports = { checkEncryptionKey, startSelfTestSchedule };
