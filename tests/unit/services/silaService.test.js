/**
 * Sila Money Service Unit Tests
 * Issue #2281: Sila Money service foundation — sandbox auth + ECDSA signing + config
 *
 * SANDBOX ONLY. These tests MOCK the HTTP layer — no live Sila calls are made
 * in CI. The ECDSA signing is tested against a known key/vector (private key
 * 0x01, whose Ethereum address 0x7e5f...95bdf is a canonical secp256k1 test
 * vector), so the signature assertion is self-verifying and deterministic.
 */
process.env.SKIP_DB_SETUP = 'true';

// Mock axios with a factory that preserves real post/get signatures. The real
// HTTP layer is never exercised in unit tests (AC: no live calls in CI).
const mockAxiosGet = jest.fn();
const mockAxiosPost = jest.fn();
jest.mock('axios', () => ({
  get: mockAxiosGet,
  post: mockAxiosPost,
  create: jest.fn(() => ({ get: mockAxiosGet, post: mockAxiosPost })),
}));

// Mock ZeroDB so getConnectionStatus can be tested without a DB.
jest.mock('../../../services/zerodbService', () => ({
  queryRows: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
}));

const zerodbService = require('../../../services/zerodbService');

// ---------------------------------------------------------------------------
// Known test vector (deterministic). secp256k1 private key = 0x0...01.
// keccak256 + RFC6979 canonical ECDSA over this exact body yields exactly this
// signature. Confirmed by round-tripping public-key recovery to the key's
// canonical Ethereum address 0x7e5f4552091a69125d5dfcb7b8c2659029395bdf.
// ---------------------------------------------------------------------------
const KNOWN_PRIV = '0000000000000000000000000000000000000000000000000000000000000001';
const KNOWN_BODY = '{"header":{"created":1234567890,"app_handle":"ainative"}}';
// v byte is the Ethereum convention recovery + 27 (0x1b here), which is what
// Sila's eth_account-based verifier expects (#2283 live 401 fix).
const KNOWN_SIG =
  '02456aca07822af3f6facd23632b1101c5219e68c44b49127866b0e197e42f7e' +
  '1f192dd3d3eac8956725136a7f1beb707dd2e7735957f16575f572adf5b202071b';

const SANDBOX_URL = 'https://sandbox.silamoney.com/0.2';

// Set a valid sandbox env for the modules under test, then require fresh so the
// module-level constants read the env we set.
function loadSilaFreshWith(env = {}) {
  const defaults = {
    SILA_ENV: 'sandbox',
    SILA_BASE_URL: SANDBOX_URL,
    SILA_APP_HANDLE: 'ainative',
    SILA_PRIVATE_KEY: KNOWN_PRIV,
    // Issue #2283: a real 32-byte key so AES-256-GCM encryption of stored wallet
    // keys is exercised (not the plaintext fallback), making the encrypt/decrypt
    // round-trip in persistEntity/getEntity deterministic and assertable.
    ENCRYPTION_KEY: '0'.repeat(64),
  };
  const merged = { ...defaults, ...env };
  // Clear any Sila env first so deletes take effect.
  ['SILA_ENV', 'SILA_BASE_URL', 'SILA_APP_HANDLE', 'SILA_PRIVATE_KEY', 'SILA_APP_ID', 'SILA_API_KEY', 'SILA_OWNER_USER_ID']
    .forEach((k) => { delete process.env[k]; });
  Object.entries(merged).forEach(([k, v]) => {
    if (v === undefined || v === null) return;
    process.env[k] = v;
  });
  jest.resetModules();
  // Re-apply the axios + zerodb mocks against the freshly reset registry.
  jest.doMock('axios', () => ({
    get: mockAxiosGet,
    post: mockAxiosPost,
    create: jest.fn(() => ({ get: mockAxiosGet, post: mockAxiosPost })),
  }));
  jest.doMock('../../../services/zerodbService', () => zerodbService);
  // eslint-disable-next-line global-require
  return require('../../../services/silaService');
}

describe('silaService', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    mockAxiosGet.mockResolvedValue({ data: {} });
    mockAxiosPost.mockResolvedValue({ data: { status: 'SUCCESS' } });
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  // -------------------------------------------------------------------------
  // SAFETY GUARD — the non-negotiable production lockout.
  // -------------------------------------------------------------------------
  describe('sandbox safety guard', () => {
    it('does NOT throw when SILA_ENV=sandbox and the base URL is the sandbox host', () => {
      expect(() => loadSilaFreshWith()).not.toThrow();
    });

    it('throws when SILA_ENV is "production"', () => {
      expect(() => loadSilaFreshWith({ SILA_ENV: 'production' })).toThrow(/sandbox/i);
    });

    it('throws when SILA_ENV is anything other than sandbox', () => {
      expect(() => loadSilaFreshWith({ SILA_ENV: 'staging' })).toThrow(/sandbox/i);
    });

    it('throws when the base URL is a production Sila host even if SILA_ENV=sandbox', () => {
      expect(() =>
        loadSilaFreshWith({ SILA_BASE_URL: 'https://api.silamoney.com/0.2' })
      ).toThrow(/sandbox\.silamoney\.com/i);
    });

    it('throws when the base URL does not contain sandbox.silamoney.com', () => {
      expect(() =>
        loadSilaFreshWith({ SILA_BASE_URL: 'https://evil.example.com/0.2' })
      ).toThrow(/sandbox\.silamoney\.com/i);
    });

    it('defaults to the sandbox base URL when SILA_BASE_URL is unset', () => {
      const sila = loadSilaFreshWith({ SILA_BASE_URL: undefined });
      expect(sila._getBaseUrl()).toBe(SANDBOX_URL);
    });

    it('throws at call time too, not only at load time (defence in depth)', async () => {
      const sila = loadSilaFreshWith();
      // Mutate env to prod after load; a per-call assertion must still refuse.
      process.env.SILA_ENV = 'production';
      await expect(sila.checkHandle('someuser')).rejects.toThrow(/sandbox/i);
    });
  });

  // -------------------------------------------------------------------------
  // ECDSA request signing over Keccak-256 — the known-vector test.
  // -------------------------------------------------------------------------
  describe('_sign (ECDSA secp256k1 over Keccak-256)', () => {
    it('produces the exact known signature for the known key/body vector', () => {
      const sila = loadSilaFreshWith();
      expect(sila._sign(KNOWN_BODY, KNOWN_PRIV)).toBe(KNOWN_SIG);
    });

    it('produces a 130-hex-char (65-byte) signature', () => {
      const sila = loadSilaFreshWith();
      const sig = sila._sign('{"any":"payload"}', KNOWN_PRIV);
      expect(sig).toMatch(/^[0-9a-f]{130}$/);
    });

    it('accepts a 0x-prefixed private key', () => {
      const sila = loadSilaFreshWith();
      expect(sila._sign(KNOWN_BODY, '0x' + KNOWN_PRIV)).toBe(KNOWN_SIG);
    });

    it('signs the EXACT body string it is given (whitespace-sensitive)', () => {
      const sila = loadSilaFreshWith();
      const a = sila._sign('{"a":1}', KNOWN_PRIV);
      const b = sila._sign('{"a":1} ', KNOWN_PRIV); // trailing space => different hash
      expect(a).not.toBe(b);
    });
  });

  // -------------------------------------------------------------------------
  // Header construction.
  // -------------------------------------------------------------------------
  describe('_buildHeader', () => {
    it('builds a Sila header with created, app_handle, version, crypto', () => {
      const sila = loadSilaFreshWith();
      const header = sila._buildHeader({ userHandle: 'u1', reference: 'ref-1' });
      expect(header.app_handle).toBe('ainative');
      expect(header.user_handle).toBe('u1');
      expect(header.reference).toBe('ref-1');
      expect(header.version).toBe('0.2');
      expect(header.crypto).toBe('ETH');
      expect(typeof header.created).toBe('number');
      expect(header.created).toBeGreaterThan(1600000000); // after 2020
    });

    it('generates a reference when none is supplied', () => {
      const sila = loadSilaFreshWith();
      const header = sila._buildHeader({});
      expect(typeof header.reference).toBe('string');
      expect(header.reference.length).toBeGreaterThan(0);
    });
  });

  // -------------------------------------------------------------------------
  // _signAndPost — serialize deterministically, sign, set authsignature, POST.
  // -------------------------------------------------------------------------
  describe('_signAndPost', () => {
    it('POSTs to SILA_BASE_URL + path with the authsignature header set', async () => {
      const sila = loadSilaFreshWith();
      await sila._signAndPost('/check_handle', { user_handle: 'u1' });

      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
      const [url, body, config] = mockAxiosPost.mock.calls[0];
      expect(url).toBe(`${SANDBOX_URL}/check_handle`);
      // authsignature must be a 130-hex-char signature of the serialized body
      expect(config.headers.authsignature).toMatch(/^[0-9a-f]{130}$/);
      // signature must be over the EXACT serialized body string that was sent
      const sent = typeof body === 'string' ? body : JSON.stringify(body);
      expect(config.headers.authsignature).toBe(sila._sign(sent, KNOWN_PRIV));
    });

    it('sets usersignature when a user key is supplied, else omits it', async () => {
      const sila = loadSilaFreshWith();
      await sila._signAndPost('/x', { a: 1 }, { userKey: KNOWN_PRIV });
      const withUser = mockAxiosPost.mock.calls[0][2].headers;
      expect(withUser.usersignature).toMatch(/^[0-9a-f]{130}$/);

      mockAxiosPost.mockClear();
      await sila._signAndPost('/y', { a: 1 });
      const withoutUser = mockAxiosPost.mock.calls[0][2].headers;
      expect(withoutUser.usersignature).toBeUndefined();
    });

    it('injects the header object into the POSTed body', async () => {
      const sila = loadSilaFreshWith();
      await sila._signAndPost('/check_handle', { user_handle: 'u1' });
      const body = mockAxiosPost.mock.calls[0][1];
      const parsed = typeof body === 'string' ? JSON.parse(body) : body;
      expect(parsed.header).toBeDefined();
      expect(parsed.header.app_handle).toBe('ainative');
      expect(parsed.header.version).toBe('0.2');
    });

    it('sets Content-Type application/json', async () => {
      const sila = loadSilaFreshWith();
      await sila._signAndPost('/x', { a: 1 });
      expect(mockAxiosPost.mock.calls[0][2].headers['Content-Type']).toBe('application/json');
    });

    it('maps a 401 to an authentication error', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockRejectedValueOnce({ response: { status: 401 } });
      await expect(sila._signAndPost('/x', {})).rejects.toThrow(/authentication/i);
    });

    // Issue #2291: a bare "bad signature or app handle" conflates distinct Sila
    // 401 causes. Append Sila's own 401 `message` so a diagnostic can tell a
    // genuine bad signature apart from an unregistered handle/address, while the
    // leading phrase stays so /authentication/i matchers keep working.
    it('appends Sila\'s 401 message when present (keeps the authentication phrase)', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockRejectedValueOnce({
        response: { status: 401, data: { status: 'FAILURE', message: 'Signature is invalid' } },
      });
      await expect(sila._signAndPost('/x', {})).rejects.toThrow(/authentication failed.*Signature is invalid/i);
    });

    it('still maps a 401 with no body to the bare authentication error', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockRejectedValueOnce({ response: { status: 401, data: {} } });
      await expect(sila._signAndPost('/x', {})).rejects.toThrow(
        /^Sila API authentication failed \(bad signature or app handle\)$/
      );
    });

    it('maps a 429 to a rate-limit error', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockRejectedValueOnce({ response: { status: 429 } });
      await expect(sila._signAndPost('/x', {})).rejects.toThrow(/rate limit/i);
    });

    it('rethrows other errors unchanged', async () => {
      const sila = loadSilaFreshWith();
      const boom = new Error('network down');
      mockAxiosPost.mockRejectedValueOnce(boom);
      await expect(sila._signAndPost('/x', {})).rejects.toThrow('network down');
    });

    it('throws a clear error when SILA_PRIVATE_KEY is missing', async () => {
      const sila = loadSilaFreshWith({ SILA_PRIVATE_KEY: undefined });
      await expect(sila._signAndPost('/x', {})).rejects.toThrow(/SILA_PRIVATE_KEY/);
    });

    it('throws a clear error when SILA_APP_HANDLE is missing', async () => {
      const sila = loadSilaFreshWith({ SILA_APP_HANDLE: undefined });
      await expect(sila._signAndPost('/x', {})).rejects.toThrow(/SILA_APP_HANDLE/);
    });
  });

  // -------------------------------------------------------------------------
  // checkHandle / ping — one real signed sandbox call (mocked here).
  // -------------------------------------------------------------------------
  describe('checkHandle / ping', () => {
    it('checkHandle POSTs to /check_handle and returns the Sila response', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockResolvedValueOnce({
        data: { status: 'SUCCESS', message: 'handle is available' },
      });
      const res = await sila.checkHandle('somehandle');
      expect(mockAxiosPost.mock.calls[0][0]).toBe(`${SANDBOX_URL}/check_handle`);
      const body = mockAxiosPost.mock.calls[0][1];
      const parsed = typeof body === 'string' ? JSON.parse(body) : body;
      expect(parsed.user_handle).toBe('somehandle');
      // #2283 (live 400 fix): header-message endpoint — message + handle in header.
      expect(parsed.message).toBe('header_msg');
      expect(parsed.header.user_handle).toBe('somehandle');
      expect(res.status).toBe('SUCCESS');
    });

    it('surfaces Sila\'s message on a 400 (not a bare axios error)', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockRejectedValueOnce({
        response: { status: 400, data: { status: 'FAILURE', message: 'invalid request body' } },
      });
      await expect(sila.checkHandle('h')).rejects.toThrow(/Sila API error \(400\).*invalid request body/);
    });

    it('ping makes one signed sandbox call and reports ok on success', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockResolvedValueOnce({ data: { status: 'SUCCESS' } });
      const res = await sila.ping();
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
      expect(res.ok).toBe(true);
      expect(res.env).toBe('sandbox');
      expect(res.baseUrl).toBe(SANDBOX_URL);
    });

    it('ping reports ok:false (not throw) when the sandbox call fails', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockRejectedValueOnce({ response: { status: 401 } });
      const res = await sila.ping();
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/authentication/i);
    });

    // Issue #2291 diagnostics: ping reports the PUBLIC app handle + the Ethereum
    // address derived from the app key, so a failing /sila/status can show
    // whether the deployed key's address is the one registered on the Sila app.
    it('ping reports the app handle and the derived (public) app address', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockResolvedValueOnce({ data: { status: 'SUCCESS' } });
      const res = await sila.ping();
      expect(res.appHandle).toBe('ainative');
      // Private key 0x0...01 derives to this canonical secp256k1/Ethereum address.
      expect(res.appAddress).toBe('0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
    });

    it('ping still reports appAddress on a failed (ok:false) call', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockRejectedValueOnce({
        response: { status: 401, data: { message: 'Signature is invalid' } },
      });
      const res = await sila.ping();
      expect(res.ok).toBe(false);
      expect(res.appAddress).toBe('0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
      expect(res.error).toMatch(/Signature is invalid/);
    });
  });

  // -------------------------------------------------------------------------
  // getConnectionStatus — mirrors mercuryService.
  // -------------------------------------------------------------------------
  describe('getConnectionStatus', () => {
    it('returns {connected:false} when no integration row exists', async () => {
      const sila = loadSilaFreshWith();
      zerodbService.queryRows.mockResolvedValueOnce({ data: [] });
      const status = await sila.getConnectionStatus('user_1');
      expect(status).toEqual({ connected: false });
      expect(zerodbService.queryRows).toHaveBeenCalledWith(
        'integrations',
        { userId: 'user_1', provider: 'sila' },
        { limit: 1 }
      );
    });

    it('returns connected:true with provider sila when a row exists', async () => {
      const sila = loadSilaFreshWith();
      zerodbService.queryRows.mockResolvedValueOnce({
        data: [{ row_data: { connectedAt: '2026-12-10T00:00:00.000Z' } }],
      });
      const status = await sila.getConnectionStatus('user_1');
      expect(status.connected).toBe(true);
      expect(status.provider).toBe('sila');
      expect(status.connectedAt).toBe('2026-12-10T00:00:00.000Z');
    });

    it('returns connectedAt:null when the row has no connectedAt', async () => {
      const sila = loadSilaFreshWith();
      zerodbService.queryRows.mockResolvedValueOnce({ data: [{ row_data: {} }] });
      const status = await sila.getConnectionStatus('user_1');
      expect(status.connected).toBe(true);
      expect(status.connectedAt).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Private-key validation & rate limiter helpers.
  // -------------------------------------------------------------------------
  describe('_sign key validation', () => {
    it('throws when the private key is missing or not a string', () => {
      const sila = loadSilaFreshWith();
      expect(() => sila._sign('{}', undefined)).toThrow(/private key is required/i);
      expect(() => sila._sign('{}', 12345)).toThrow(/private key is required/i);
    });

    it('throws when the private key is not valid hex', () => {
      const sila = loadSilaFreshWith();
      expect(() => sila._sign('{}', 'zzzz')).toThrow(/hex-encoded secp256k1/i);
      expect(() => sila._sign('{}', 'abc')).toThrow(/hex-encoded secp256k1/i); // odd length
    });

    // Issue #2283: a Railway/.env secret commonly carries trailing framing. The
    // strict check used to reject it, which broke the live /sila/status signed
    // call. Normalization must strip surrounding whitespace, newlines, and quotes.
    it('tolerates a trailing newline / surrounding whitespace on the key', () => {
      const sila = loadSilaFreshWith();
      expect(sila._sign(KNOWN_BODY, `  ${KNOWN_PRIV}\n`)).toBe(KNOWN_SIG);
    });

    it('tolerates wrapping quotes and a 0x prefix together', () => {
      const sila = loadSilaFreshWith();
      expect(sila._sign(KNOWN_BODY, `"0x${KNOWN_PRIV}"`)).toBe(KNOWN_SIG);
    });

    it('reports the shape (never the bytes) on a non-hex, non-base64 key', () => {
      const sila = loadSilaFreshWith();
      // '!!!!' is neither hex nor base64: the error names the problem, not the value.
      expect(() => sila._sign('{}', '!!!!')).toThrow(/base64 alphabet/i);
      expect(() => sila._sign('{}', '!!!!')).not.toThrow(/!!!!/);
    });

    it('decodes URL-safe base64 (- and _) of the hex key and signs identically', () => {
      const sila = loadSilaFreshWith();
      const urlSafe = Buffer.from(KNOWN_PRIV, 'utf8').toString('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      expect(sila._sign(KNOWN_BODY, urlSafe)).toBe(KNOWN_SIG);
    });

    // Issue #2283 (live): the deployed Railway SILA_PRIVATE_KEY is base64 of the
    // 64-char hex key STRING (the /sila/status failure reported "len 86"). The
    // normalizer must decode base64 to the real key and sign identically.
    it('decodes a base64-of-hex-string key (the live Railway shape) and signs identically', () => {
      const sila = loadSilaFreshWith();
      const b64 = Buffer.from(KNOWN_PRIV, 'utf8').toString('base64'); // 88 chars (padded)
      expect(sila._sign(KNOWN_BODY, b64)).toBe(KNOWN_SIG);
      // Also the 86-char no-padding form the live error reported.
      const b64NoPad = b64.replace(/=+$/, '');
      expect(b64NoPad.length).toBe(86);
      expect(sila._sign(KNOWN_BODY, b64NoPad)).toBe(KNOWN_SIG);
    });

    it('decodes a base64-of-32-raw-bytes key and signs identically', () => {
      const sila = loadSilaFreshWith();
      const b64raw = Buffer.from(KNOWN_PRIV, 'hex').toString('base64'); // 44 chars
      expect(sila._sign(KNOWN_BODY, b64raw)).toBe(KNOWN_SIG);
    });

    // Issue #2283 (live): the deployed key base64-decodes to 64 bytes — a
    // concatenated secp256k1 keypair. The no-padding priv||pubX form is exactly
    // 86 chars, matching the live /sila/status report. Must pick the private
    // half (verified by deriving its pubkey) and sign to the canonical vector.
    it('decodes a base64 64-byte priv||pubX keypair (86 chars) and signs identically', () => {
      const sila = loadSilaFreshWith();
      const { secp256k1 } = require('@noble/curves/secp256k1');
      const priv = Buffer.from(KNOWN_PRIV, 'hex');
      const pubX = Buffer.from(secp256k1.getPublicKey(priv, false).subarray(1, 33));
      const b64 = Buffer.concat([priv, pubX]).toString('base64').replace(/=+$/, '');
      expect(b64.length).toBe(86);
      expect(sila._sign(KNOWN_BODY, b64)).toBe(KNOWN_SIG);
    });

    it('decodes a base64 64-byte pubX||priv keypair (other layout) and signs identically', () => {
      const sila = loadSilaFreshWith();
      const { secp256k1 } = require('@noble/curves/secp256k1');
      const priv = Buffer.from(KNOWN_PRIV, 'hex');
      const pubX = Buffer.from(secp256k1.getPublicKey(priv, false).subarray(1, 33));
      const b64 = Buffer.concat([pubX, priv]).toString('base64');
      expect(sila._sign(KNOWN_BODY, b64)).toBe(KNOWN_SIG);
    });
  });

  describe('rate limiter helpers', () => {
    it('decrements remaining on each signed POST and resets cleanly', async () => {
      const sila = loadSilaFreshWith();
      sila._resetRateLimiter();
      const before = sila._getRateLimitStatus();
      expect(before.remaining).toBe(before.limit);
      await sila._signAndPost('/x', { a: 1 });
      expect(sila._getRateLimitRemaining()).toBe(before.limit - 1);
      sila._resetRateLimiter();
      expect(sila._getRateLimitRemaining()).toBe(before.limit);
    });
  });

  // =========================================================================
  // Issue #2283: wallet derivation, register + KYC/KYB, persistence.
  // =========================================================================

  // Helper: parse the body of the Nth axios.post call into an object.
  function postedBody(callIndex = 0) {
    const body = mockAxiosPost.mock.calls[callIndex][1];
    return typeof body === 'string' ? JSON.parse(body) : body;
  }

  describe('_deriveWalletAddress / _generateWalletKey (ETH wallet)', () => {
    it('derives the canonical Ethereum address for the known key', () => {
      const sila = loadSilaFreshWith();
      // priv=0x01 -> canonical secp256k1 test address.
      expect(sila._deriveWalletAddress(KNOWN_PRIV)).toBe(
        '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf'
      );
    });

    it('accepts a 0x-prefixed key and returns a 0x+40-hex address', () => {
      const sila = loadSilaFreshWith();
      const addr = sila._deriveWalletAddress('0x' + KNOWN_PRIV);
      expect(addr).toMatch(/^0x[0-9a-f]{40}$/);
    });

    it('generates a fresh keypair whose address matches its private key', () => {
      const sila = loadSilaFreshWith();
      const { privateKey, address } = sila._generateWalletKey();
      expect(privateKey).toMatch(/^[0-9a-f]{64}$/);
      expect(address).toBe(sila._deriveWalletAddress(privateKey));
    });

    it('_walletSignature returns a 0x-prefixed signature', () => {
      const sila = loadSilaFreshWith();
      const sig = sila._walletSignature('0xabc', KNOWN_PRIV);
      expect(sig).toMatch(/^0x[0-9a-f]{130}$/);
    });
  });

  describe('getBusinessTypes / getNaicsCategories (app-signed)', () => {
    it('getBusinessTypes POSTs /get_business_types with message header_msg, app-signed only', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockResolvedValueOnce({ data: { business_types: [] } });
      await sila.getBusinessTypes();
      expect(mockAxiosPost.mock.calls[0][0]).toBe(`${SANDBOX_URL}/get_business_types`);
      expect(postedBody().message).toBe('header_msg');
      expect(mockAxiosPost.mock.calls[0][2].headers.authsignature).toMatch(/^[0-9a-f]{130}$/);
      expect(mockAxiosPost.mock.calls[0][2].headers.usersignature).toBeUndefined();
    });

    it('getNaicsCategories POSTs /get_naics_categories', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockResolvedValueOnce({ data: { naics_categories: {} } });
      await sila.getNaicsCategories();
      expect(mockAxiosPost.mock.calls[0][0]).toBe(`${SANDBOX_URL}/get_naics_categories`);
      expect(postedBody().message).toBe('header_msg');
    });
  });

  describe('registerUser (individual)', () => {
    const validInput = {
      userHandle: 'lp_jane_doe',
      firstName: 'IND',
      lastName: 'CVI 10',
      email: 'jane@example.com',
      phone: '1234567890',
      birthdate: '1990-01-01',
      ssn: '123451111',
      address: {
        street_address_1: '123 Main St',
        city: 'Austin',
        state: 'TX',
        postal_code: '78701',
        country: 'US',
      },
    };

    it('POSTs /register with entity_msg, the handle in the header, and a crypto_entry', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockResolvedValueOnce({ data: { status: 'SUCCESS', user_handle: 'lp_jane_doe' } });
      const out = await sila.registerUser(validInput);

      expect(mockAxiosPost.mock.calls[0][0]).toBe(`${SANDBOX_URL}/register`);
      const body = postedBody();
      expect(body.message).toBe('entity_msg');
      expect(body.header.user_handle).toBe('lp_jane_doe');
      expect(body.entity.first_name).toBe('IND');
      expect(body.entity.type).toBe('individual');
      expect(body.identity).toEqual({ identity_alias: 'SSN', identity_value: '123451111' });
      expect(body.crypto_entry.crypto_code).toBe('ETH');
      expect(body.crypto_entry.crypto_address).toMatch(/^0x[0-9a-f]{40}$/);

      // Returns the generated wallet so the caller can persist it.
      expect(out.userHandle).toBe('lp_jane_doe');
      expect(out.wallet.privateKey).toMatch(/^[0-9a-f]{64}$/);
      expect(out.wallet.address).toBe(sila._deriveWalletAddress(out.wallet.privateKey));
      expect(out.wallet.address).toBe(body.crypto_entry.crypto_address);
    });

    it('register is app-signed only (no usersignature for /register)', async () => {
      const sila = loadSilaFreshWith();
      await sila.registerUser(validInput);
      expect(mockAxiosPost.mock.calls[0][2].headers.usersignature).toBeUndefined();
    });

    it('reuses a supplied walletKey instead of generating one', async () => {
      const sila = loadSilaFreshWith();
      const out = await sila.registerUser({ ...validInput, walletKey: KNOWN_PRIV });
      expect(out.wallet.privateKey).toBe(KNOWN_PRIV);
      expect(postedBody().crypto_entry.crypto_address).toBe(
        '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf'
      );
    });

    it('throws when userHandle is missing', async () => {
      const sila = loadSilaFreshWith();
      await expect(sila.registerUser({ firstName: 'A', lastName: 'B' }))
        .rejects.toThrow(/userHandle is required/);
    });

    it('throws when first/last name are missing', async () => {
      const sila = loadSilaFreshWith();
      await expect(sila.registerUser({ userHandle: 'h' }))
        .rejects.toThrow(/firstName and lastName/);
    });
  });

  describe('registerBusiness (SPV / KYB)', () => {
    const validBiz = {
      userHandle: 'spv_fund_i',
      entityName: 'BUS BVI 10',
      ein: '123456789',
      businessType: 'corporation',
      naicsCode: 523910,
      doingBusinessAs: 'Fund I',
      registrationState: 'DE',
      email: 'ops@fund.example',
      phone: '1234567890',
      address: {
        street_address_1: '1 Market St',
        city: 'Wilmington',
        state: 'DE',
        postal_code: '19801',
        country: 'US',
      },
    };

    it('POSTs /register with a business entity + EIN identity + crypto_entry', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockResolvedValueOnce({ data: { status: 'SUCCESS', user_handle: 'spv_fund_i' } });
      const out = await sila.registerBusiness(validBiz);

      const body = postedBody();
      expect(body.message).toBe('entity_msg');
      expect(body.header.user_handle).toBe('spv_fund_i');
      expect(body.entity.type).toBe('business');
      expect(body.entity.entity_name).toBe('BUS BVI 10');
      expect(body.entity.business_type).toBe('corporation');
      expect(body.entity.naics_code).toBe(523910);
      expect(body.entity.registration_state).toBe('DE');
      expect(body.identity).toEqual({ identity_alias: 'EIN', identity_value: '123456789' });
      expect(body.crypto_entry.crypto_code).toBe('ETH');
      expect(out.wallet.privateKey).toMatch(/^[0-9a-f]{64}$/);
    });

    it('omits naics_code/business_type when not supplied, and defaults DBA to entity name', async () => {
      const sila = loadSilaFreshWith();
      await sila.registerBusiness({
        userHandle: 'spv_x',
        entityName: 'Acme SPV',
        ein: '111111111',
        address: validBiz.address,
      });
      const body = postedBody();
      expect(body.entity.naics_code).toBeUndefined();
      expect(body.entity.business_type).toBeUndefined();
      expect(body.entity.doing_business_as).toBe('Acme SPV');
    });

    it('throws when entityName is missing', async () => {
      const sila = loadSilaFreshWith();
      await expect(sila.registerBusiness({ userHandle: 'h' }))
        .rejects.toThrow(/entityName is required/);
    });
  });

  describe('registerWallet / requestKyc / checkKyc (user-scoped)', () => {
    it('registerWallet POSTs /register_wallet user-signed with the wallet key', async () => {
      const sila = loadSilaFreshWith();
      const out = await sila.registerWallet('lp_jane_doe', KNOWN_PRIV);
      expect(mockAxiosPost.mock.calls[0][0]).toBe(`${SANDBOX_URL}/register_wallet`);
      const body = postedBody();
      expect(body.wallet.blockchain_address).toBe('0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
      expect(body.wallet_verification_signature).toMatch(/^0x[0-9a-f]{130}$/);
      // user-scoped => usersignature present, signed by the wallet key.
      const headers = mockAxiosPost.mock.calls[0][2].headers;
      expect(headers.usersignature).toBe(sila._sign(JSON.stringify(body), KNOWN_PRIV));
      expect(out.wallet.address).toBe('0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
    });

    it('requestKyc POSTs /request_kyc header_msg, user-signed, with the handle', async () => {
      const sila = loadSilaFreshWith();
      await sila.requestKyc('lp_jane_doe', KNOWN_PRIV);
      expect(mockAxiosPost.mock.calls[0][0]).toBe(`${SANDBOX_URL}/request_kyc`);
      const body = postedBody();
      expect(body.message).toBe('header_msg');
      expect(body.header.user_handle).toBe('lp_jane_doe');
      expect(mockAxiosPost.mock.calls[0][2].headers.usersignature).toMatch(/^[0-9a-f]{130}$/);
    });

    it('requestKyc includes kyc_level when supplied', async () => {
      const sila = loadSilaFreshWith();
      await sila.requestKyc('lp_jane_doe', KNOWN_PRIV, 'KYC-STANDARD');
      expect(postedBody().kyc_level).toBe('KYC-STANDARD');
    });

    it('checkKyc POSTs /check_kyc header_msg user-signed', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockResolvedValueOnce({ data: { status: 'SUCCESS', verification_status: 'passed' } });
      const res = await sila.checkKyc('lp_jane_doe', KNOWN_PRIV);
      expect(mockAxiosPost.mock.calls[0][0]).toBe(`${SANDBOX_URL}/check_kyc`);
      expect(postedBody().message).toBe('header_msg');
      expect(res.verification_status).toBe('passed');
    });

    it('requestKyc/checkKyc throw without a wallet key (cannot sign user calls)', async () => {
      const sila = loadSilaFreshWith();
      await expect(sila.requestKyc('h')).rejects.toThrow(/walletKey is required/);
      await expect(sila.checkKyc('h')).rejects.toThrow(/walletKey is required/);
    });
  });

  describe('persistEntity / getEntity (encrypted wallet key at rest)', () => {
    it('persistEntity stores an integrations row and never returns key material', async () => {
      const sila = loadSilaFreshWith();
      zerodbService.insertRow.mockResolvedValueOnce({ data: [{ id: 'row1' }] });
      const safe = await sila.persistEntity({
        userId: 'u1',
        companyId: 'c1',
        userHandle: 'lp_jane_doe',
        walletAddress: '0xabc',
        walletPrivateKey: KNOWN_PRIV,
        entityType: 'individual',
        opencapEntityId: 'stk_1',
      });

      expect(zerodbService.insertRow).toHaveBeenCalledTimes(1);
      const [table, row] = zerodbService.insertRow.mock.calls[0];
      expect(table).toBe('integrations');
      expect(row.provider).toBe('sila');
      expect(row.userHandle).toBe('lp_jane_doe');
      // Stored key must NOT equal the plaintext (encrypted at rest).
      expect(row.walletPrivateKey).not.toBe(KNOWN_PRIV);
      expect(row.connectedAt).toBeTruthy();

      // Caller-facing object carries NO key material at all.
      expect(safe.walletPrivateKey).toBeUndefined();
      expect(safe.walletKeyEncrypted).toBeUndefined();
      expect(safe.userHandle).toBe('lp_jane_doe');
    });

    it('getEntity decrypts the wallet key for internal signing use', async () => {
      const sila = loadSilaFreshWith();
      // Round-trip: capture what persistEntity stored, feed it back to getEntity.
      let stored;
      zerodbService.insertRow.mockImplementationOnce((t, row) => { stored = row; return { data: [{ id: 'r' }] }; });
      await sila.persistEntity({
        userId: 'u1', userHandle: 'lp', walletAddress: '0xabc',
        walletPrivateKey: KNOWN_PRIV, entityType: 'individual',
      });
      zerodbService.queryRows.mockResolvedValueOnce({ data: [{ row_data: stored }] });

      const ent = await sila.getEntity('lp', { userId: 'u1' });
      expect(zerodbService.queryRows).toHaveBeenCalledWith(
        'integrations',
        { provider: 'sila', userHandle: 'lp', userId: 'u1' },
        { limit: 1 }
      );
      expect(ent.walletPrivateKey).toBe(KNOWN_PRIV); // decrypted back to plaintext
      expect(ent.walletAddress).toBe('0xabc');
      expect(ent.entityType).toBe('individual');
    });

    it('getEntity returns null when no row exists', async () => {
      const sila = loadSilaFreshWith();
      zerodbService.queryRows.mockResolvedValueOnce({ data: [] });
      expect(await sila.getEntity('missing')).toBeNull();
    });
  });
});
