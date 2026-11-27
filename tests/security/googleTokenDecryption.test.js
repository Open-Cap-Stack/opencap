/**
 * Issue #1715 — Google OAuth tokens were stored AES-256-GCM encrypted by
 * `app.js` and read back verbatim by `googleIntegrationService.getStoredToken`,
 * so the CIPHERTEXT was sent to Google as a Bearer credential.
 *
 * WHY THESE TESTS ASSERT THE HEADER VALUE AND NOT A STATUS CODE.
 *
 * The bug is invisible to a status-code assertion, which is presumably why it
 * survived. Google rejects the ciphertext with 401, `searchDriveFiles` catches
 * it and returns `{ connected: true, error, files: [] }` — a 200-shaped
 * response that the UI renders as "connected, your Drive is empty". Every
 * natural assertion (`connected === true`, `Array.isArray(files)`, no throw)
 * passes against the defect. The ONLY observable that distinguishes fixed from
 * broken is the value handed to `Authorization: Bearer …`, so that is what is
 * asserted. Same success-shaped-failure class as #1550/#1603/#1623.
 *
 * The real `utils/tokenEncryption` is used with a real key — NOT mocked. A mock
 * whose `decrypt` is the identity function (as four existing Mercury suites
 * use) cannot tell a decrypted token from an undecrypted one, which would make
 * every assertion here vacuous.
 */

// Must be set before tokenEncryption derives its key.
process.env.ENCRYPTION_KEY = 'a'.repeat(64); // 32 bytes, hex-encoded

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  updateRows: jest.fn().mockResolvedValue({ modified_count: 1 }),
  insertRow: jest.fn(),
}));
jest.mock('axios');

const axios = require('axios');
const zerodbService = require('../../services/zerodbService');
const { encrypt, decrypt } = require('../../utils/tokenEncryption');
const googleIntegrationService = require('../../services/googleIntegrationService');
const { decryptStoredToken, encryptTokenForStorage } = require('../../utils/oauthTokenStorage');

const PLAINTEXT_TOKEN = 'ya29.a0AfH6SMBexample-real-looking-google-access-token';
const PLAINTEXT_REFRESH = '1//04refresh-token-example';

/** Store a row in the shape `queryTable` really returns. */
const storeIntegration = (row) => {
  zerodbService.queryTable.mockResolvedValue({ data: [{ row_data: row }] });
};

/** The Bearer value actually handed to Google on the first outbound call. */
const bearerFromFirstCall = () => {
  const [, config] = axios.get.mock.calls[0];
  return String(config.headers.Authorization).replace(/^Bearer /, '');
};

describe('#1715 Google OAuth tokens are decrypted before use', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    axios.get.mockResolvedValue({ data: { files: [] } });
    axios.post.mockResolvedValue({
      data: { access_token: 'ya29.refreshed-token', expires_in: 3600 },
    });
  });

  // -------------------------------------------------------------------------
  // The premise. If the util or the storage format ever changes so that a
  // "ciphertext" is indistinguishable from plaintext, every test below would
  // pass against the bug — so pin the premise first.
  // -------------------------------------------------------------------------
  describe('the storage format this bug depends on', () => {
    it('encrypt produces a 3-segment value that is not the plaintext', () => {
      const stored = encrypt(PLAINTEXT_TOKEN);
      expect(stored).not.toBe(PLAINTEXT_TOKEN);
      expect(stored.split(':')).toHaveLength(3);
      expect(decrypt(stored)).toBe(PLAINTEXT_TOKEN);
    });

    it('a real Google access token contains no colons, so the shapes cannot overlap', () => {
      expect(PLAINTEXT_TOKEN).not.toContain(':');
      expect(PLAINTEXT_TOKEN.split(':')).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // The shared helper, exercised directly.
  // -------------------------------------------------------------------------
  describe('utils/oauthTokenStorage', () => {
    it('decrypts a stored ciphertext back to the plaintext', () => {
      expect(decryptStoredToken(encrypt(PLAINTEXT_TOKEN))).toBe(PLAINTEXT_TOKEN);
    });

    it('returns a legacy plaintext row unchanged', () => {
      // app.js falls back to storing plaintext when encrypt throws, so the
      // column is genuinely mixed. An unconditional decrypt would break these.
      expect(decryptStoredToken(PLAINTEXT_TOKEN)).toBe(PLAINTEXT_TOKEN);
    });

    it('returns a 3-segment value that is NOT ours unchanged rather than throwing', () => {
      // A key rotation must not take every integration offline at once.
      const notOurs = 'aaa:bbb:ccc';
      expect(() => decryptStoredToken(notOurs)).not.toThrow();
      expect(decryptStoredToken(notOurs)).toBe(notOurs);
    });

    it('passes null/undefined/non-strings straight through', () => {
      expect(decryptStoredToken(null)).toBeNull();
      expect(decryptStoredToken(undefined)).toBeUndefined();
      expect(decryptStoredToken('')).toBe('');
    });

    it('encryptTokenForStorage round-trips through decryptStoredToken', () => {
      expect(decryptStoredToken(encryptTokenForStorage(PLAINTEXT_TOKEN))).toBe(PLAINTEXT_TOKEN);
    });
  });

  // -------------------------------------------------------------------------
  // getStoredToken — the choke point every credential use flows through.
  // -------------------------------------------------------------------------
  describe('getStoredToken', () => {
    it('returns the PLAINTEXT token for an encrypted row', async () => {
      storeIntegration({ accessToken: encrypt(PLAINTEXT_TOKEN), email: 'u@example.com' });
      const token = await googleIntegrationService.getStoredToken('u1', 'google');

      expect(token).toBe(PLAINTEXT_TOKEN);
      // State the pre-fix value explicitly so a regression is self-describing.
      expect(token.split(':')).toHaveLength(1);
    });

    it('still returns a legacy plaintext row unchanged', async () => {
      storeIntegration({ accessToken: PLAINTEXT_TOKEN, email: 'u@example.com' });
      expect(await googleIntegrationService.getStoredToken('u1', 'google')).toBe(PLAINTEXT_TOKEN);
    });
  });

  // -------------------------------------------------------------------------
  // The actual outbound credential. This is the assertion that matters.
  // -------------------------------------------------------------------------
  describe('the value sent to Google as a Bearer credential', () => {
    it('searchDriveFiles sends the plaintext token, not the ciphertext', async () => {
      const stored = encrypt(PLAINTEXT_TOKEN);
      storeIntegration({ accessToken: stored, email: 'u@example.com' });

      await googleIntegrationService.searchDriveFiles('u1', { query: 'cap table' });

      expect(axios.get).toHaveBeenCalled();
      expect(bearerFromFirstCall()).toBe(PLAINTEXT_TOKEN);
      expect(bearerFromFirstCall()).not.toBe(stored);
    });

    it('searchGmailAttachments sends the plaintext token, not the ciphertext', async () => {
      const stored = encrypt(PLAINTEXT_TOKEN);
      storeIntegration({ accessToken: stored, email: 'u@example.com' });
      axios.get.mockResolvedValue({ data: { messages: [] } });

      await googleIntegrationService.searchGmailAttachments('u1', { query: 'invoice' });

      expect(axios.get).toHaveBeenCalled();
      expect(bearerFromFirstCall()).toBe(PLAINTEXT_TOKEN);
      expect(bearerFromFirstCall()).not.toBe(stored);
    });

    it('no outbound request ever carries a 3-segment Bearer value', async () => {
      // A blanket guard: whatever the call shape, a colon-delimited credential
      // is by construction a stored ciphertext that escaped decryption.
      storeIntegration({ accessToken: encrypt(PLAINTEXT_TOKEN), email: 'u@example.com' });
      await googleIntegrationService.searchDriveFiles('u1', { query: 'x' });

      for (const [, config] of axios.get.mock.calls) {
        const bearer = String(config?.headers?.Authorization || '').replace(/^Bearer /, '');
        expect(bearer.split(':')).toHaveLength(1);
      }
    });
  });

  // -------------------------------------------------------------------------
  // The refresh path — two independent defects in one block.
  // -------------------------------------------------------------------------
  describe('the expired-token refresh path', () => {
    const expiredRow = () => ({
      accessToken: encrypt(PLAINTEXT_TOKEN),
      refreshToken: encrypt(PLAINTEXT_REFRESH),
      tokenExpiry: new Date(Date.now() - 60_000).toISOString(),
      email: 'u@example.com',
    });

    it('sends the PLAINTEXT refresh token to the token endpoint', async () => {
      // Pre-fix this sent ciphertext, so the refresh always failed
      // `invalid_grant` and the user was told to reconnect — advice that
      // cannot work, because a reconnect stores another encrypted token.
      storeIntegration(expiredRow());
      await googleIntegrationService.getStoredToken('u1', 'google');

      expect(axios.post).toHaveBeenCalledWith(
        'https://oauth2.googleapis.com/token',
        expect.objectContaining({ refresh_token: PLAINTEXT_REFRESH })
      );
    });

    it('writes the refreshed access token back ENCRYPTED, not in plaintext', async () => {
      // Pre-fix this silently downgraded at-rest protection on every refresh.
      storeIntegration(expiredRow());
      await googleIntegrationService.getStoredToken('u1', 'google');

      expect(zerodbService.updateRows).toHaveBeenCalled();
      const [, payload] = zerodbService.updateRows.mock.calls[0];
      const written = payload.update.accessToken;

      expect(written).not.toBe('ya29.refreshed-token');
      expect(written.split(':')).toHaveLength(3);
      expect(decrypt(written)).toBe('ya29.refreshed-token');
    });

    it('returns PLAINTEXT to the caller even though it stored ciphertext', async () => {
      // The caller is about to use it as a credential; only the stored copy is
      // encrypted. Getting this backwards would fix the storage and re-break
      // the request.
      storeIntegration(expiredRow());
      const token = await googleIntegrationService.getStoredToken('u1', 'google');
      expect(token).toBe('ya29.refreshed-token');
    });

    it('a legacy plaintext refresh token still works', async () => {
      storeIntegration({
        accessToken: PLAINTEXT_TOKEN,
        refreshToken: PLAINTEXT_REFRESH,
        tokenExpiry: new Date(Date.now() - 60_000).toISOString(),
      });
      await googleIntegrationService.getStoredToken('u1', 'google');

      expect(axios.post).toHaveBeenCalledWith(
        'https://oauth2.googleapis.com/token',
        expect.objectContaining({ refresh_token: PLAINTEXT_REFRESH })
      );
    });
  });

  // -------------------------------------------------------------------------
  // Anti-vacuity (#1635).
  // -------------------------------------------------------------------------
  describe('anti-vacuity', () => {
    it('the encryption util is the REAL one, not an identity mock', () => {
      // Four existing Mercury suites mock tokenEncryption with identity
      // functions. Under such a mock every assertion in this file would pass
      // against the unfixed code.
      expect(encrypt(PLAINTEXT_TOKEN)).not.toBe(PLAINTEXT_TOKEN);
    });

    it('the fixture really is stored encrypted, not already plaintext', async () => {
      const stored = encrypt(PLAINTEXT_TOKEN);
      storeIntegration({ accessToken: stored, email: 'u@example.com' });
      const raw = (await zerodbService.queryTable()).data[0].row_data.accessToken;
      expect(raw).toBe(stored);
      expect(raw).not.toBe(PLAINTEXT_TOKEN);
    });

    it('an outbound request is actually made', async () => {
      storeIntegration({ accessToken: encrypt(PLAINTEXT_TOKEN), email: 'u@example.com' });
      await googleIntegrationService.searchDriveFiles('u1', { query: 'x' });
      expect(axios.get.mock.calls.length).toBeGreaterThan(0);
    });
  });

  // -------------------------------------------------------------------------
  // The extraction must not have changed Mercury's behaviour. Mercury is a
  // live payments path and this issue is about a different file.
  // -------------------------------------------------------------------------
  describe('mercuryService keeps the behaviour it already had', () => {
    it('the shared helper is byte-for-byte equivalent on every case Mercury relied on', () => {
      const legacyMercuryImpl = (token) => {
        if (!token) return token;
        if (token.split(':').length === 3) {
          try {
            return decrypt(token);
          } catch (e) {
            return token;
          }
        }
        return token;
      };

      const cases = [
        encrypt(PLAINTEXT_TOKEN),
        PLAINTEXT_TOKEN,
        'aaa:bbb:ccc',
        'has:two:colons:and:more',
        '',
        null,
        undefined,
      ];

      for (const input of cases) {
        expect(decryptStoredToken(input)).toEqual(legacyMercuryImpl(input));
      }
    });
  });
});
