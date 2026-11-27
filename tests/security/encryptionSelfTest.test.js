'use strict';

/**
 * Issue #1742, option 3: a cheap runtime self-test for the encryption key,
 * so a bad or rotated ENCRYPTION_KEY is an ALERT rather than a per-request
 * silent downgrade discovered only by noticing plaintext rows later.
 *
 * `config/validateEnv.js` already guards this at STARTUP (a missing or
 * malformed key is a hard error in production). This guards it at RUNTIME —
 * the gap startup validation cannot close: a key that is well-formed at boot
 * but later becomes wrong (rotated elsewhere, truncated by a bad deploy of
 * secrets, etc.) is invisible to a once-at-boot check.
 */

describe('utils/encryptionSelfTest (#1742)', () => {
  const crypto = require('crypto');
  const TEST_KEY = crypto.randomBytes(32).toString('hex');

  beforeEach(() => {
    jest.resetModules();
  });

  it('passes when ENCRYPTION_KEY round-trips a probe value correctly', () => {
    process.env.ENCRYPTION_KEY = TEST_KEY;
    const { checkEncryptionKey } = require('../../utils/encryptionSelfTest');

    const result = checkEncryptionKey();

    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
  });

  it('fails when ENCRYPTION_KEY is missing', () => {
    delete process.env.ENCRYPTION_KEY;
    const { checkEncryptionKey } = require('../../utils/encryptionSelfTest');

    const result = checkEncryptionKey();

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ENCRYPTION_KEY/);
  });

  it('fails when ENCRYPTION_KEY is malformed (wrong length)', () => {
    process.env.ENCRYPTION_KEY = 'tooshort';
    const { checkEncryptionKey } = require('../../utils/encryptionSelfTest');

    const result = checkEncryptionKey();

    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('does not throw even when the key is bad — callers get a result, not an exception', () => {
    delete process.env.ENCRYPTION_KEY;
    const { checkEncryptionKey } = require('../../utils/encryptionSelfTest');

    expect(() => checkEncryptionKey()).not.toThrow();
  });

  it('startSelfTestSchedule returns a stoppable handle and does not throw on an immediate check', () => {
    process.env.ENCRYPTION_KEY = TEST_KEY;
    const { startSelfTestSchedule } = require('../../utils/encryptionSelfTest');

    const handle = startSelfTestSchedule({ intervalMs: 3600000, runImmediately: true });
    expect(handle).toBeTruthy();
    expect(typeof handle.stop).toBe('function');
    handle.stop();
  });

  it('startSelfTestSchedule logs console.error on an immediate failing check, so a bad key is an alert', () => {
    delete process.env.ENCRYPTION_KEY;
    const { startSelfTestSchedule } = require('../../utils/encryptionSelfTest');

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const handle = startSelfTestSchedule({ intervalMs: 3600000, runImmediately: true });
    handle.stop();

    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('startSelfTestSchedule logs nothing on an immediate passing check', () => {
    process.env.ENCRYPTION_KEY = TEST_KEY;
    const { startSelfTestSchedule } = require('../../utils/encryptionSelfTest');

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const handle = startSelfTestSchedule({ intervalMs: 3600000, runImmediately: true });
    handle.stop();

    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('a stopped schedule does not re-check on a later tick', () => {
    jest.useFakeTimers();
    process.env.ENCRYPTION_KEY = TEST_KEY;
    const { startSelfTestSchedule } = require('../../utils/encryptionSelfTest');

    const handle = startSelfTestSchedule({ intervalMs: 1000, runImmediately: false });
    handle.stop();

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    delete process.env.ENCRYPTION_KEY; // would now fail, if it still ran
    jest.advanceTimersByTime(5000);

    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
    jest.useRealTimers();
  });
});
