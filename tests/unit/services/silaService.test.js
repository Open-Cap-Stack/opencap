/**
 * Sila Money Service Unit Tests
 * Issue #2281: Sila Money service foundation — sandbox auth + config
 * Issue #2295: OAuth2 JWT (`/auth_token`) auth flow — Bearer token, no ECDSA
 *              `authsignature`/`usersignature` on requests.
 *
 * SANDBOX ONLY. These tests MOCK the HTTP layer — no live Sila calls are made
 * in CI. The ECDSA wallet-address derivation is tested against a known key/
 * vector (private key 0x01, whose Ethereum address 0x7e5f...95bdf is a canonical
 * secp256k1 test vector), so address assertions are self-verifying.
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
    // Issue #2295: OAuth2 JWT auth creds (Basic auth on /auth_token).
    SILA_CLIENT_ID: 'test-client-id',
    SILA_CLIENT_SECRET: 'test-client-secret',
    SILA_PRIVATE_KEY: KNOWN_PRIV,
    // Issue #2283: a real 32-byte key so AES-256-GCM encryption of stored wallet
    // keys is exercised (not the plaintext fallback), making the encrypt/decrypt
    // round-trip in persistEntity/getEntity deterministic and assertable.
    ENCRYPTION_KEY: '0'.repeat(64),
  };
  const merged = { ...defaults, ...env };
  // Clear any Sila env first so deletes take effect.
  ['SILA_ENV', 'SILA_BASE_URL', 'SILA_APP_HANDLE', 'SILA_CLIENT_ID', 'SILA_CLIENT_SECRET', 'SILA_PRIVATE_KEY', 'SILA_APP_ID', 'SILA_API_KEY', 'SILA_OWNER_USER_ID']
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

// Issue #2295: a realistic /auth_token success response. The JWT and expiry
// mirror Sila's live shape; `expiration` is far in the future so the default
// mint is cached, not refreshed.
function authTokenResponse(expiration = Math.floor(Date.now() / 1000) + 8 * 3600) {
  return {
    data: {
      success: true,
      access_token: { token: 'jwt.' + 'x'.repeat(220), expiration, expiration_dt: new Date(expiration * 1000).toISOString() },
      status: 'SUCCESS',
    },
  };
}

// A URL-aware default: /auth_token mints a JWT; every other POST returns a bare
// SUCCESS. This lets tests still use mockResolvedValueOnce for the ENDPOINT
// response — the one-shot applies to the next call, which is the endpoint
// because the token is minted-then-cached on the first call of a fresh module.
function installDefaultPostMock() {
  mockAxiosPost.mockImplementation((url) => {
    if (typeof url === 'string' && url.endsWith('/auth_token')) {
      return Promise.resolve(authTokenResponse());
    }
    return Promise.resolve({ data: { status: 'SUCCESS' } });
  });
}

describe('silaService', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    mockAxiosGet.mockResolvedValue({ data: {} });
    installDefaultPostMock();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  // Find the axios.post call made to a given Sila path (the last match), so a
  // test can assert on the endpoint call regardless of the preceding /auth_token
  // mint. Returns [url, body, config].
  function postCallTo(path) {
    const calls = mockAxiosPost.mock.calls.filter(
      (c) => typeof c[0] === 'string' && c[0] === `${SANDBOX_URL}${path}`
    );
    return calls[calls.length - 1];
  }

  // Parse the JSON body of the (last) POST to a given path.
  function bodyPostedTo(path) {
    const call = postCallTo(path);
    if (!call) return undefined;
    const body = call[1];
    return typeof body === 'string' ? JSON.parse(body) : body;
  }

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
  // Issue #2295: _getAuthToken — mint JWT via /auth_token, cache + refresh.
  // -------------------------------------------------------------------------
  describe('_getAuthToken (OAuth2 JWT mint + cache)', () => {
    it('POSTs /auth_token with Basic auth and {header:{created,app_handle}}, returns access_token.token', async () => {
      const sila = loadSilaFreshWith();
      const token = await sila._getAuthToken();

      const call = postCallTo('/auth_token');
      expect(call).toBeDefined();
      const [, body, config] = call;
      // Basic auth = base64(client_id:client_secret).
      const expectedBasic = 'Basic ' + Buffer.from('test-client-id:test-client-secret').toString('base64');
      expect(config.headers.Authorization).toBe(expectedBasic);
      // NO signature headers on the mint.
      expect(config.headers.authsignature).toBeUndefined();
      expect(config.headers.usersignature).toBeUndefined();
      // Body is a minimal header-only object.
      const parsed = typeof body === 'string' ? JSON.parse(body) : body;
      expect(parsed.header.app_handle).toBe('ainative');
      expect(typeof parsed.header.created).toBe('number');
      // The returned token is the JWT from access_token.token.
      expect(token).toMatch(/^jwt\./);
    });

    it('caches the token and reuses it within the window (no second /auth_token)', async () => {
      const sila = loadSilaFreshWith();
      const t1 = await sila._getAuthToken();
      const t2 = await sila._getAuthToken();
      expect(t2).toBe(t1);
      // Only ONE mint — the second call read the cache.
      const mints = mockAxiosPost.mock.calls.filter((c) => c[0] === `${SANDBOX_URL}/auth_token`);
      expect(mints.length).toBe(1);
    });

    it('re-mints when the cached token has <30 min of life remaining', async () => {
      const sila = loadSilaFreshWith();
      const nowSec = Math.floor(Date.now() / 1000);
      // First mint: expires in 20 min (inside the 30-min refresh window).
      mockAxiosPost.mockImplementationOnce(() => Promise.resolve(authTokenResponse(nowSec + 20 * 60)));
      const t1 = await sila._getAuthToken();
      expect(t1).toMatch(/^jwt\./);
      // Next mint returns a distinguishable token.
      mockAxiosPost.mockImplementationOnce(() =>
        Promise.resolve({ data: { success: true, access_token: { token: 'jwt.FRESH', expiration: nowSec + 8 * 3600 }, status: 'SUCCESS' } }));
      const t2 = await sila._getAuthToken();
      expect(t2).toBe('jwt.FRESH');
      const mints = mockAxiosPost.mock.calls.filter((c) => c[0] === `${SANDBOX_URL}/auth_token`);
      expect(mints.length).toBe(2);
    });

    it('does NOT re-mint when the cached token has >30 min of life remaining', async () => {
      const sila = loadSilaFreshWith();
      const nowSec = Math.floor(Date.now() / 1000);
      mockAxiosPost.mockImplementationOnce(() => Promise.resolve(authTokenResponse(nowSec + 31 * 60)));
      await sila._getAuthToken();
      await sila._getAuthToken();
      const mints = mockAxiosPost.mock.calls.filter((c) => c[0] === `${SANDBOX_URL}/auth_token`);
      expect(mints.length).toBe(1);
    });

    it('forceRefresh bypasses the cache', async () => {
      const sila = loadSilaFreshWith();
      await sila._getAuthToken();
      await sila._getAuthToken({ forceRefresh: true });
      const mints = mockAxiosPost.mock.calls.filter((c) => c[0] === `${SANDBOX_URL}/auth_token`);
      expect(mints.length).toBe(2);
    });

    it('maps a 401 on the mint to an authentication error', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockRejectedValueOnce({ response: { status: 401, data: { message: 'Invalid client' } } });
      await expect(sila._getAuthToken()).rejects.toThrow(/authentication failed.*Invalid client/i);
    });

    it('throws a clear error when SILA_CLIENT_ID / SILA_CLIENT_SECRET are missing', async () => {
      const sila = loadSilaFreshWith({ SILA_CLIENT_ID: undefined });
      await expect(sila._getAuthToken()).rejects.toThrow(/SILA_CLIENT_ID and SILA_CLIENT_SECRET/);
    });

    it('throws when /auth_token returns no access_token.token', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockImplementationOnce(() => Promise.resolve({ data: { success: false, message: 'nope' } }));
      await expect(sila._getAuthToken()).rejects.toThrow(/did not return an access_token\.token/);
    });
  });

  // -------------------------------------------------------------------------
  // Issue #2295: _authedPost — Bearer JWT, NO authsignature/usersignature.
  // -------------------------------------------------------------------------
  describe('_authedPost (Bearer JWT, no signature headers)', () => {
    it('POSTs to SILA_BASE_URL + path with Authorization: Bearer <jwt>', async () => {
      const sila = loadSilaFreshWith();
      await sila._authedPost('/check_handle', { user_handle: 'u1' });

      const call = postCallTo('/check_handle');
      expect(call).toBeDefined();
      const [url, , config] = call;
      expect(url).toBe(`${SANDBOX_URL}/check_handle`);
      expect(config.headers.Authorization).toMatch(/^Bearer jwt\./);
    });

    it('sends NO authsignature and NO usersignature header (even with a legacy userKey)', async () => {
      const sila = loadSilaFreshWith();
      await sila._authedPost('/x', { a: 1 }, { userKey: KNOWN_PRIV });
      const config = postCallTo('/x')[2];
      expect(config.headers.authsignature).toBeUndefined();
      expect(config.headers.usersignature).toBeUndefined();
    });

    it('injects the header object into the POSTed body', async () => {
      const sila = loadSilaFreshWith();
      await sila._authedPost('/check_handle', { user_handle: 'u1' });
      const parsed = bodyPostedTo('/check_handle');
      expect(parsed.header).toBeDefined();
      expect(parsed.header.app_handle).toBe('ainative');
      expect(parsed.header.version).toBe('0.2');
    });

    it('sets Content-Type application/json', async () => {
      const sila = loadSilaFreshWith();
      await sila._authedPost('/x', { a: 1 });
      expect(postCallTo('/x')[2].headers['Content-Type']).toBe('application/json');
    });

    it('maps a 401 (on the endpoint, token already cached) to an authentication error', async () => {
      const sila = loadSilaFreshWith();
      await sila._getAuthToken(); // prime the cache so the next POST is the endpoint
      mockAxiosPost.mockRejectedValueOnce({ response: { status: 401 } });
      await expect(sila._authedPost('/x', {})).rejects.toThrow(/authentication/i);
    });

    // Issue #2291 (preserved under #2295): append Sila's own 401 message while
    // keeping the "authentication failed" phrase so /authentication/i matchers work.
    it('appends Sila\'s 401 message when present (keeps the authentication phrase)', async () => {
      const sila = loadSilaFreshWith();
      await sila._getAuthToken();
      mockAxiosPost.mockRejectedValueOnce({
        response: { status: 401, data: { status: 'FAILURE', message: 'Token is invalid' } },
      });
      await expect(sila._authedPost('/x', {})).rejects.toThrow(/authentication failed.*Token is invalid/i);
    });

    it('still maps a 401 with no body to the bare authentication error', async () => {
      const sila = loadSilaFreshWith();
      await sila._getAuthToken();
      mockAxiosPost.mockRejectedValueOnce({ response: { status: 401, data: {} } });
      await expect(sila._authedPost('/x', {})).rejects.toThrow(
        /^Sila API authentication failed \(bad signature or app handle\)$/
      );
    });

    it('maps a 429 to a rate-limit error', async () => {
      const sila = loadSilaFreshWith();
      await sila._getAuthToken();
      mockAxiosPost.mockRejectedValueOnce({ response: { status: 429 } });
      await expect(sila._authedPost('/x', {})).rejects.toThrow(/rate limit/i);
    });

    it('rethrows other errors unchanged', async () => {
      const sila = loadSilaFreshWith();
      await sila._getAuthToken();
      const boom = new Error('network down');
      mockAxiosPost.mockRejectedValueOnce(boom);
      await expect(sila._authedPost('/x', {})).rejects.toThrow('network down');
    });

    it('surfaces a non-auth Sila error message with status + path', async () => {
      const sila = loadSilaFreshWith();
      await sila._getAuthToken();
      mockAxiosPost.mockRejectedValueOnce({
        response: { status: 400, data: { status: 'FAILURE', message: 'invalid request body' } },
      });
      await expect(sila._authedPost('/check_handle', {})).rejects.toThrow(
        /Sila API error \(400\) on \/check_handle: invalid request body/
      );
    });

    it('throws a clear error when SILA_APP_HANDLE is missing', async () => {
      const sila = loadSilaFreshWith({ SILA_APP_HANDLE: undefined });
      await expect(sila._authedPost('/x', {})).rejects.toThrow(/SILA_APP_HANDLE/);
    });
  });

  // -------------------------------------------------------------------------
  // checkHandle / ping — one real Bearer-authed sandbox call (mocked here).
  // -------------------------------------------------------------------------
  describe('checkHandle / ping', () => {
    it('checkHandle POSTs to /check_handle and returns the Sila response', async () => {
      const sila = loadSilaFreshWith();
      const res = await sila.checkHandle('somehandle');
      const parsed = bodyPostedTo('/check_handle');
      expect(parsed.user_handle).toBe('somehandle');
      // #2283 (live 400 fix): header-message endpoint — message + handle in header.
      expect(parsed.message).toBe('header_msg');
      expect(parsed.header.user_handle).toBe('somehandle');
      // #2295: Bearer-authed, never signed.
      expect(postCallTo('/check_handle')[2].headers.Authorization).toMatch(/^Bearer jwt\./);
      expect(postCallTo('/check_handle')[2].headers.authsignature).toBeUndefined();
      expect(res.status).toBe('SUCCESS');
    });

    it('surfaces Sila\'s message on a 400 (not a bare axios error)', async () => {
      const sila = loadSilaFreshWith();
      await sila._getAuthToken(); // prime cache so the next rejection hits the endpoint
      mockAxiosPost.mockRejectedValueOnce({
        response: { status: 400, data: { status: 'FAILURE', message: 'invalid request body' } },
      });
      await expect(sila.checkHandle('h')).rejects.toThrow(/Sila API error \(400\).*invalid request body/);
    });

    it('ping makes a Bearer-authed sandbox call and reports ok on success', async () => {
      const sila = loadSilaFreshWith();
      const res = await sila.ping();
      // One mint + one /check_handle probe.
      expect(postCallTo('/check_handle')).toBeDefined();
      expect(res.ok).toBe(true);
      expect(res.env).toBe('sandbox');
      expect(res.baseUrl).toBe(SANDBOX_URL);
    });

    it('ping reports ok:false (not throw) when the sandbox call fails', async () => {
      const sila = loadSilaFreshWith();
      // Fail the auth_token mint itself → a 401 that ping catches.
      mockAxiosPost.mockRejectedValueOnce({ response: { status: 401 } });
      const res = await sila.ping();
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/authentication/i);
    });

    // Issue #2295 diagnostics: ping reports the PUBLIC app handle and authMode
    // 'jwt' (the ECDSA #2291 appAddress no longer applies). A failing
    // /sila/status still surfaces Sila's own error message.
    it('ping reports the app handle and authMode jwt', async () => {
      const sila = loadSilaFreshWith();
      const res = await sila.ping();
      expect(res.appHandle).toBe('ainative');
      expect(res.authMode).toBe('jwt');
    });

    it('ping surfaces the Sila error message on a failed (ok:false) call', async () => {
      const sila = loadSilaFreshWith();
      mockAxiosPost.mockRejectedValueOnce({
        response: { status: 401, data: { message: 'Token is invalid' } },
      });
      const res = await sila.ping();
      expect(res.ok).toBe(false);
      expect(res.authMode).toBe('jwt');
      expect(res.error).toMatch(/Token is invalid/);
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
    it('decrements remaining on each POST and resets cleanly', async () => {
      const sila = loadSilaFreshWith();
      await sila._getAuthToken(); // warm the cache so the endpoint POST is the only one counted below
      sila._resetRateLimiter();
      const before = sila._getRateLimitStatus();
      expect(before.remaining).toBe(before.limit);
      await sila._authedPost('/x', { a: 1 });
      expect(sila._getRateLimitRemaining()).toBe(before.limit - 1);
      sila._resetRateLimiter();
      expect(sila._getRateLimitRemaining()).toBe(before.limit);
    });

    it('counts the /auth_token mint against the limiter too', async () => {
      const sila = loadSilaFreshWith();
      sila._resetAuthToken();
      sila._resetRateLimiter();
      const before = sila._getRateLimitStatus();
      // Cold cache: one mint + one endpoint POST = two bumps.
      await sila._authedPost('/x', { a: 1 });
      expect(sila._getRateLimitRemaining()).toBe(before.limit - 2);
    });
  });

  // =========================================================================
  // Issue #2283: wallet derivation, register + KYC/KYB, persistence.
  // =========================================================================

  // Helper: parse the body of the POST to a given Sila path (path-aware so the
  // preceding /auth_token mint never shifts the index). Defaults to the last
  // endpoint call made in the test.
  function postedBody(path) {
    if (path) return bodyPostedTo(path);
    const endpointCalls = mockAxiosPost.mock.calls.filter(
      (c) => typeof c[0] === 'string' && !c[0].endsWith('/auth_token')
    );
    const last = endpointCalls[endpointCalls.length - 1];
    const body = last[1];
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

  describe('getBusinessTypes / getNaicsCategories (Bearer-authed)', () => {
    it('getBusinessTypes POSTs /get_business_types with message header_msg, Bearer-authed, no signature headers', async () => {
      const sila = loadSilaFreshWith();
      await sila.getBusinessTypes();
      expect(postCallTo('/get_business_types')).toBeDefined();
      expect(postedBody('/get_business_types').message).toBe('header_msg');
      const headers = postCallTo('/get_business_types')[2].headers;
      expect(headers.Authorization).toMatch(/^Bearer jwt\./);
      expect(headers.authsignature).toBeUndefined();
      expect(headers.usersignature).toBeUndefined();
    });

    it('getNaicsCategories POSTs /get_naics_categories', async () => {
      const sila = loadSilaFreshWith();
      await sila.getNaicsCategories();
      expect(postCallTo('/get_naics_categories')).toBeDefined();
      expect(postedBody('/get_naics_categories').message).toBe('header_msg');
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
      const out = await sila.registerUser(validInput);

      expect(postCallTo('/register')).toBeDefined();
      const body = postedBody('/register');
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

    it('register is Bearer-authed with NO signature headers (#2295)', async () => {
      const sila = loadSilaFreshWith();
      await sila.registerUser(validInput);
      const headers = postCallTo('/register')[2].headers;
      expect(headers.Authorization).toMatch(/^Bearer jwt\./);
      expect(headers.authsignature).toBeUndefined();
      expect(headers.usersignature).toBeUndefined();
    });

    it('reuses a supplied walletKey instead of generating one', async () => {
      const sila = loadSilaFreshWith();
      const out = await sila.registerUser({ ...validInput, walletKey: KNOWN_PRIV });
      expect(out.wallet.privateKey).toBe(KNOWN_PRIV);
      expect(postedBody('/register').crypto_entry.crypto_address).toBe(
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
      businessWebsite: 'https://fund.example',
      registrationDate: '2020-01-15',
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
      const out = await sila.registerBusiness(validBiz);

      const body = postedBody('/register');
      expect(body.message).toBe('entity_msg');
      expect(body.header.user_handle).toBe('spv_fund_i');
      expect(body.entity.type).toBe('business');
      expect(body.entity.entity_name).toBe('BUS BVI 10');
      expect(body.entity.business_type).toBe('corporation');
      expect(body.entity.naics_code).toBe(523910);
      expect(body.entity.registration_state).toBe('DE');
      // Issue #2328: required by Sila, field names taken verbatim from
      // Sila's own documented example (docs.silamoney.com/docs/register).
      expect(body.entity.business_website).toBe('https://fund.example');
      expect(body.entity.registration_date).toBe('2020-01-15');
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
        businessWebsite: 'https://acme-spv.example',
        registrationDate: '2021-06-01',
        address: validBiz.address,
      });
      const body = postedBody('/register');
      expect(body.entity.naics_code).toBeUndefined();
      expect(body.entity.business_type).toBeUndefined();
      expect(body.entity.doing_business_as).toBe('Acme SPV');
    });

    it('throws when entityName is missing', async () => {
      const sila = loadSilaFreshWith();
      await expect(sila.registerBusiness({ userHandle: 'h' }))
        .rejects.toThrow(/entityName is required/);
    });

    describe('#2328 businessWebsite and registrationDate are required', () => {
      it('throws when businessWebsite is missing, before any Sila API call', async () => {
        const sila = loadSilaFreshWith();
        await expect(
          sila.registerBusiness({ ...validBiz, businessWebsite: undefined })
        ).rejects.toThrow(/businessWebsite is required/);
        expect(postCallTo('/register')).toBeUndefined();
      });

      it('throws when registrationDate is missing, before any Sila API call', async () => {
        const sila = loadSilaFreshWith();
        await expect(
          sila.registerBusiness({ ...validBiz, registrationDate: undefined })
        ).rejects.toThrow(/registrationDate.*is required/);
        expect(postCallTo('/register')).toBeUndefined();
      });
    });
  });

  describe('registerWallet / requestKyc / checkKyc (Bearer-authed)', () => {
    it('registerWallet POSTs /register_wallet Bearer-authed, wallet address kept, NO verification signature (#2295)', async () => {
      const sila = loadSilaFreshWith();
      const out = await sila.registerWallet('lp_jane_doe', KNOWN_PRIV);
      expect(postCallTo('/register_wallet')).toBeDefined();
      const body = postedBody('/register_wallet');
      // Wallet address fields are kept.
      expect(body.wallet.blockchain_address).toBe('0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
      // The legacy ECDSA signature field is dropped under JWT.
      expect(body.wallet_verification_signature).toBeUndefined();
      // Bearer-authed, no signature headers.
      const headers = postCallTo('/register_wallet')[2].headers;
      expect(headers.Authorization).toMatch(/^Bearer jwt\./);
      expect(headers.usersignature).toBeUndefined();
      expect(headers.authsignature).toBeUndefined();
      expect(out.wallet.address).toBe('0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
    });

    it('requestKyc POSTs /request_kyc header_msg, Bearer-authed, with the handle', async () => {
      const sila = loadSilaFreshWith();
      await sila.requestKyc('lp_jane_doe', KNOWN_PRIV);
      expect(postCallTo('/request_kyc')).toBeDefined();
      const body = postedBody('/request_kyc');
      expect(body.message).toBe('header_msg');
      expect(body.header.user_handle).toBe('lp_jane_doe');
      const headers = postCallTo('/request_kyc')[2].headers;
      expect(headers.Authorization).toMatch(/^Bearer jwt\./);
      expect(headers.usersignature).toBeUndefined();
    });

    it('requestKyc includes kyc_level when supplied', async () => {
      const sila = loadSilaFreshWith();
      await sila.requestKyc('lp_jane_doe', KNOWN_PRIV, 'KYC-STANDARD');
      expect(postedBody('/request_kyc').kyc_level).toBe('KYC-STANDARD');
    });

    it('checkKyc POSTs /check_kyc header_msg Bearer-authed', async () => {
      const sila = loadSilaFreshWith();
      await sila._getAuthToken(); // prime the cache so the endpoint one-shot below lands on /check_kyc
      mockAxiosPost.mockResolvedValueOnce({ data: { status: 'SUCCESS', verification_status: 'passed' } });
      const res = await sila.checkKyc('lp_jane_doe', KNOWN_PRIV);
      expect(postCallTo('/check_kyc')).toBeDefined();
      expect(postedBody('/check_kyc').message).toBe('header_msg');
      expect(res.verification_status).toBe('passed');
    });

    it('requestKyc/checkKyc throw without a wallet key (call-site parity retained)', async () => {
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
