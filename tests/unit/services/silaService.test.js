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
const KNOWN_SIG =
  '02456aca07822af3f6facd23632b1101c5219e68c44b49127866b0e197e42f7e' +
  '1f192dd3d3eac8956725136a7f1beb707dd2e7735957f16575f572adf5b2020700';

const SANDBOX_URL = 'https://sandbox.silamoney.com/0.2';

// Set a valid sandbox env for the modules under test, then require fresh so the
// module-level constants read the env we set.
function loadSilaFreshWith(env = {}) {
  const defaults = {
    SILA_ENV: 'sandbox',
    SILA_BASE_URL: SANDBOX_URL,
    SILA_APP_HANDLE: 'ainative',
    SILA_PRIVATE_KEY: KNOWN_PRIV,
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
      expect(res.status).toBe('SUCCESS');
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
});
