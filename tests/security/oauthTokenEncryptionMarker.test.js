'use strict';

/**
 * Issue #1742: OAuth token at-rest encryption is best-effort and its failure
 * is unrecordable.
 *
 * All three Google OAuth write sites in app.js (lines ~722, ~822, ~919) and
 * services/mercuryService.js's refresh path wrap `encrypt` in a try/catch
 * that falls back to storing the token in PLAINTEXT, announced with nothing
 * but a `console.warn` — no metric, no error, no row flag. Nothing downstream
 * can tell an encrypted row from a plaintext one except by inspecting the
 * value's shape (which utils/oauthTokenStorage.decryptStoredToken already has
 * to do on read, for exactly this reason).
 *
 * This is issue #1742's option 2: make the fallback LOUD (console.error, not
 * warn) and ATTRIBUTABLE (a persisted `tokenEncrypted: false` marker on the
 * row), so plaintext rows become findable — a prerequisite for any future
 * cleanup migration, which today is impossible because nothing records which
 * rows are affected.
 *
 * Deliberately NOT changing `encryptTokenForStorage`'s existing contract
 * (string in, string out) — services/googleIntegrationService.js:101 already
 * calls it expecting a string back. A new function,
 * `encryptTokenForStorageWithStatus`, returns `{ value, encrypted }`;
 * `encryptTokenForStorage` becomes a thin wrapper over it so the one existing
 * caller is unaffected.
 */

const crypto = require('crypto');

const TEST_KEY = crypto.randomBytes(32).toString('hex');

describe('oauthTokenStorage: encryptTokenForStorageWithStatus (#1742)', () => {
  let originalKey;

  beforeEach(() => {
    originalKey = process.env.ENCRYPTION_KEY;
    jest.resetModules();
  });

  afterEach(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
  });

  it('reports encrypted: true and an encrypted value when ENCRYPTION_KEY is valid', () => {
    process.env.ENCRYPTION_KEY = TEST_KEY;
    const { encryptTokenForStorageWithStatus } = require('../../utils/oauthTokenStorage');

    const result = encryptTokenForStorageWithStatus('ya29.a0AfH6SMBexample-token');

    expect(result.encrypted).toBe(true);
    // The stored value must actually be ciphertext, not the plaintext token —
    // asserting the VALUE, not just the flag, so a vacuous "always true" flag
    // cannot pass this test.
    expect(result.value).not.toBe('ya29.a0AfH6SMBexample-token');
    expect(result.value.split(':')).toHaveLength(3);
  });

  it('reports encrypted: false and the PLAINTEXT value when ENCRYPTION_KEY is missing', () => {
    delete process.env.ENCRYPTION_KEY;
    const { encryptTokenForStorageWithStatus } = require('../../utils/oauthTokenStorage');

    const result = encryptTokenForStorageWithStatus('ya29.a0AfH6SMBexample-token');

    expect(result.encrypted).toBe(false);
    // The integration must still work on a bad key (#1742's stated
    // constraint: fail-closed here is a product decision, not this fix's
    // job) — so the plaintext token is still usable as the stored value.
    expect(result.value).toBe('ya29.a0AfH6SMBexample-token');
  });

  it('logs the failure with console.error, not console.warn — the issue\'s own complaint', () => {
    delete process.env.ENCRYPTION_KEY;
    const { encryptTokenForStorageWithStatus } = require('../../utils/oauthTokenStorage');

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    encryptTokenForStorageWithStatus('some-token');

    expect(errorSpy).toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('passes null/undefined through unchanged, with encrypted: false (nothing to protect)', () => {
    process.env.ENCRYPTION_KEY = TEST_KEY;
    const { encryptTokenForStorageWithStatus } = require('../../utils/oauthTokenStorage');

    expect(encryptTokenForStorageWithStatus(null)).toEqual({ value: null, encrypted: false });
    expect(encryptTokenForStorageWithStatus(undefined)).toEqual({ value: undefined, encrypted: false });
  });

  it('encryptTokenForStorage (the existing function) keeps returning a bare string, unchanged contract', () => {
    process.env.ENCRYPTION_KEY = TEST_KEY;
    const { encryptTokenForStorage } = require('../../utils/oauthTokenStorage');

    const result = encryptTokenForStorage('a-token');
    expect(typeof result).toBe('string');
    expect(result.split(':')).toHaveLength(3);
  });

  it('encryptTokenForStorage is now implemented IN TERMS OF the status function, not a second copy', () => {
    // Anti-drift: if a future edit changes the failure/marker logic in
    // encryptTokenForStorageWithStatus but not encryptTokenForStorage, this
    // catches the divergence by asserting they agree on the VALUE for the
    // same input under a forced failure.
    delete process.env.ENCRYPTION_KEY;
    const oauthTokenStorage = require('../../utils/oauthTokenStorage');

    const viaOld = oauthTokenStorage.encryptTokenForStorage('x');
    const viaNew = oauthTokenStorage.encryptTokenForStorageWithStatus('x');

    expect(viaOld).toBe(viaNew.value);
  });
});

describe('oauthTokenStorage: round-trip with the marker (#1742)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = TEST_KEY;
    jest.resetModules();
  });

  it('a row written with encrypted:true decrypts back to the original token', () => {
    const { encryptTokenForStorageWithStatus, decryptStoredToken } = require('../../utils/oauthTokenStorage');
    const original = 'ya29.real-looking-token-value';

    const written = encryptTokenForStorageWithStatus(original);
    expect(written.encrypted).toBe(true);

    const read = decryptStoredToken(written.value);
    expect(read).toBe(original);
  });
});
