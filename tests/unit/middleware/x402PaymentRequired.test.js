/**
 * x402 Payment Required Challenge Tests
 *
 * Issue #201 (Open-Cap-Stack/opencap): an unauthenticated
 * GET /api/v1/exports/cap-table must answer with a real
 * 402 Payment Required and a WWW-Authenticate: Payment ... challenge
 * that AINative's SDK parsers accept.
 *
 * Two non-negotiable properties are asserted here:
 *
 *  1. The challenge header is genuinely parseable by the shape
 *     core/sdks/python/zerodb_mcp/x402.py::parse_x402_payment_header
 *     expects — the `_PARAM_PATTERN` regex is reimplemented below so
 *     "header present" is never mistaken for "header parseable".
 *
 *  2. The EXISTING authenticated flow is completely unchanged. A valid
 *     admin/founder/accountant JWT must still receive the CSV with 200,
 *     never a 402. The regression block at the bottom of this file is
 *     the guard on that — if it fails, the 402 middleware has leaked
 *     into the human path and must not ship.
 */

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

// Mock axios so authMiddleware's AINative token-validation fallback never
// makes a real HTTP call during these tests.
const mockInterceptors = { request: { use: jest.fn() }, response: { use: jest.fn() } };
jest.mock('axios', () => ({
  get: jest.fn().mockRejectedValue(new Error('Mock: AINative validation rejected')),
  post: jest.fn().mockRejectedValue(new Error('Mock: AINative validation rejected')),
  create: jest.fn(() => ({
    get: jest.fn().mockRejectedValue(new Error('Mock')),
    post: jest.fn().mockRejectedValue(new Error('Mock')),
    interceptors: mockInterceptors,
    defaults: { headers: { common: {} } }
  })),
  defaults: { headers: { common: {} } },
  interceptors: mockInterceptors
}));

jest.mock('../../../models/User');
jest.mock('../../../services/databaseAdapter');

const User = require('../../../models/User');
const databaseAdapter = require('../../../services/databaseAdapter');

const CANONICAL = {
  priceAtomic: '1000000',
  currency: 'USDC',
  network: 'base',
  scheme: 'exact',
};

// ---------------------------------------------------------------------------
// Reimplementation of the Python SDK's parser (zerodb_mcp/x402.py)
// ---------------------------------------------------------------------------

const PAYMENT_SCHEME_PREFIX = 'payment';
const PARAM_PATTERN = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"/g;
const KNOWN_FIELDS = new Set(['scheme', 'network', 'asset', 'amount', 'pay_to']);

/**
 * Port of parse_x402_payment_header from core/sdks/python/zerodb_mcp/x402.py.
 * Returns null for anything that is not a recognizable Payment challenge.
 */
function parseX402PaymentHeader(header) {
  if (!header || typeof header !== 'string') return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith(PAYMENT_SCHEME_PREFIX)) return null;
  const paramsPart = trimmed.slice(PAYMENT_SCHEME_PREFIX.length);

  const result = {};
  PARAM_PATTERN.lastIndex = 0;
  let match = PARAM_PATTERN.exec(paramsPart);
  while (match !== null) {
    const key = match[1].toLowerCase();
    if (KNOWN_FIELDS.has(key)) {
      result[key] = match[2].replace(/\\(.)/g, '$1');
    }
    match = PARAM_PATTERN.exec(paramsPart);
  }
  return Object.keys(result).length === 0 ? null : result;
}

// Self-check: the port must agree with the docstring example in the Python
// source, otherwise the assertions below prove nothing.
describe('test harness: Python SDK header parser port', () => {
  it('parses the exact example from the Python SDK docstring', () => {
    expect(
      parseX402PaymentHeader(
        'Payment scheme="exact", network="base", asset="USDC", amount="2000", pay_to="0xdead"'
      )
    ).toEqual({
      scheme: 'exact',
      network: 'base',
      asset: 'USDC',
      amount: '2000',
      pay_to: '0xdead',
    });
  });

  it('returns null for a non-Payment challenge', () => {
    expect(parseX402PaymentHeader('Bearer realm="api"')).toBeNull();
  });

  it('returns null for a Payment scheme with no parseable params', () => {
    expect(parseX402PaymentHeader('Payment')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// App under test: the real export router, mounted the way app.js mounts it
// ---------------------------------------------------------------------------

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/exports', require('../../../routes/v1/exportRoutes'));
  return app;
}

describe('x402 challenge on GET /api/v1/exports/cap-table', () => {
  let app;

  beforeAll(() => {
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = 'test-secret-key-for-testing';
    }
    process.env.X402_PLATFORM_WALLET_ADDRESS =
      '0x2222222222222222222222222222222222222222';
  });

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
  });

  describe('unauthenticated request (no Authorization header at all)', () => {
    let response;

    beforeEach(async () => {
      response = await request(app).get('/api/v1/exports/cap-table');
    });

    it('returns 402 Payment Required, not 401', () => {
      expect(response.status).toBe(402);
    });

    it('sets a WWW-Authenticate header', () => {
      expect(response.headers['www-authenticate']).toEqual(expect.any(String));
    });

    it('sets a WWW-Authenticate header the Python SDK parser accepts', () => {
      const parsed = parseX402PaymentHeader(response.headers['www-authenticate']);
      expect(parsed).not.toBeNull();
    });

    it('challenge carries every field the SDK recognizes', () => {
      const parsed = parseX402PaymentHeader(response.headers['www-authenticate']);
      expect(parsed).toEqual({
        scheme: CANONICAL.scheme,
        network: CANONICAL.network,
        asset: CANONICAL.currency,
        amount: CANONICAL.priceAtomic,
        pay_to: '0x2222222222222222222222222222222222222222',
      });
    });

    it('uses the literal "Payment" auth-scheme word with comma-separated pairs', () => {
      // The exact shape core's own endpoints emit — not RFC 7235 syntax.
      expect(response.headers['www-authenticate']).toBe(
        'Payment scheme="exact", network="base", asset="USDC", ' +
          'amount="1000000", pay_to="0x2222222222222222222222222222222222222222"'
      );
    });

    it('returns a JSON body describing the payment requirement', () => {
      expect(response.body.x402_version).toBe(1);
      expect(Array.isArray(response.body.accepts)).toBe(true);
      expect(response.body.accepts.length).toBeGreaterThan(0);
    });

    it('body accepts entry matches the challenge header', () => {
      const parsed = parseX402PaymentHeader(response.headers['www-authenticate']);
      const [entry] = response.body.accepts;
      expect(entry.scheme).toBe(parsed.scheme);
      expect(entry.network).toBe(parsed.network);
      expect(entry.asset).toBe(parsed.asset);
      expect(entry.max_amount_required).toBe(parsed.amount);
      expect(entry.pay_to).toBe(parsed.pay_to);
    });

    it('points agents at the discovery document', () => {
      expect(response.body.discovery).toBe(
        'https://api.opencapstack.com/.well-known/x402'
      );
    });

    it('does not leak any cap-table data in the challenge body', () => {
      expect(response.text).not.toMatch(/stakeholder/i);
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('never reaches the export controller', () => {
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect(response.headers['content-disposition']).toBeUndefined();
    });
  });

  describe('request carrying an X-Payment header', () => {
    let response;

    beforeEach(async () => {
      response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'eyJzY2hlbWUiOiJleGFjdCJ9');
    });

    it('verifies the payment instead of returning the old 501 stub', () => {
      // Settlement is now implemented (services/x402SettlementService.js),
      // so PAYMENT_VERIFICATION_NOT_IMPLEMENTED must never be served again.
      expect(response.status).not.toBe(501);
      expect(response.body.error.code).not.toBe('PAYMENT_VERIFICATION_NOT_IMPLEMENTED');
    });

    it('rejects this unsigned payload with 402 and a specific reason', () => {
      // The payload is well-formed base64 JSON but carries no EIP-3009
      // authorization, so real verification rejects it on its merits.
      expect(response.status).toBe(402);
      expect(response.body.error.code).toEqual(expect.any(String));
      expect(response.body.accepts[0].pay_to).toBe(
        '0x2222222222222222222222222222222222222222'
      );
    });

    it('does not serve the CSV', () => {
      expect(response.headers['content-disposition']).toBeUndefined();
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });
  });

  describe('credential detection (what counts as "not anonymous")', () => {
    const { hasAnyCredential } = require('../../../middleware/x402PaymentMiddleware');

    it('treats a bearer Authorization header as a credential', () => {
      expect(hasAnyCredential({ headers: { authorization: 'Bearer abc' } })).toBe(true);
    });

    it('treats a ?token= query param as a credential attempt', () => {
      // authMiddleware accepts ?token= on download-ish paths, so a malformed
      // one must still yield 401 rather than a 402 that reads as "just pay".
      expect(hasAnyCredential({ headers: {}, query: { token: 'abc' } })).toBe(true);
    });

    it('treats a session cookie as a credential (via cookie-parser)', () => {
      expect(hasAnyCredential({ headers: {}, cookies: { token: 'abc' } })).toBe(true);
      expect(hasAnyCredential({ headers: {}, cookies: { accessToken: 'abc' } })).toBe(true);
    });

    it('treats a session cookie as a credential even without cookie-parser', () => {
      // Must not depend on middleware ordering: a browser session is never
      // answered with a 402 just because cookie-parser ran later.
      expect(hasAnyCredential({ headers: { cookie: 'token=abc' } })).toBe(true);
      expect(hasAnyCredential({ headers: { cookie: 'a=1; accessToken=abc' } })).toBe(true);
    });

    it('does not mistake an unrelated cookie for a credential', () => {
      expect(hasAnyCredential({ headers: { cookie: 'theme=dark; csrftoken=xyz' } })).toBe(false);
    });

    it('treats a whitespace-only Authorization header as anonymous', () => {
      expect(hasAnyCredential({ headers: { authorization: '   ' } })).toBe(false);
    });

    it('treats a request with no headers, query or cookies as anonymous', () => {
      expect(hasAnyCredential({ headers: {} })).toBe(false);
    });

    it('a cookie-authenticated browser request is not answered with a 402', async () => {
      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('Cookie', 'token=some-session-value');

      expect(response.status).not.toBe(402);
      expect(response.headers['www-authenticate']).toBeUndefined();
    });
  });

  describe('platform wallet configuration signal', () => {
    const x402Config = require('../../../config/x402');

    it('reports NOT configured when the env var is unset', () => {
      const previous = process.env.X402_PLATFORM_WALLET_ADDRESS;
      delete process.env.X402_PLATFORM_WALLET_ADDRESS;
      try {
        expect(x402Config.isPlatformWalletConfigured()).toBe(false);
        expect(x402Config.getPlatformWallet()).toBe(x402Config.PLACEHOLDER_WALLET);
      } finally {
        if (previous !== undefined) process.env.X402_PLATFORM_WALLET_ADDRESS = previous;
      }
    });

    it('reports configured once a real address is set', () => {
      const previous = process.env.X402_PLATFORM_WALLET_ADDRESS;
      process.env.X402_PLATFORM_WALLET_ADDRESS =
        '0x3333333333333333333333333333333333333333';
      try {
        expect(x402Config.isPlatformWalletConfigured()).toBe(true);
      } finally {
        if (previous === undefined) delete process.env.X402_PLATFORM_WALLET_ADDRESS;
        else process.env.X402_PLATFORM_WALLET_ADDRESS = previous;
      }
    });

    it('the placeholder is a syntactically valid but obviously-fake address', () => {
      expect(x402Config.PLACEHOLDER_WALLET).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(x402Config.PLACEHOLDER_WALLET).toMatch(/^0x0{36}/);
    });

    it('escapes quotes and backslashes when building the challenge header', () => {
      // Guards the header against a malformed env value breaking the
      // key="value" grammar the SDK parsers depend on.
      const previous = process.env.X402_PLATFORM_WALLET_ADDRESS;
      process.env.X402_PLATFORM_WALLET_ADDRESS = 'bad"value\\here';
      try {
        const header = x402Config.buildChallengeHeader();
        expect(header).toContain('pay_to="bad\\"value\\\\here"');
        expect(parseX402PaymentHeader(header).pay_to).toBe('bad"value\\here');
      } finally {
        if (previous === undefined) delete process.env.X402_PLATFORM_WALLET_ADDRESS;
        else process.env.X402_PLATFORM_WALLET_ADDRESS = previous;
      }
    });
  });

  describe('non-metered export routes are untouched', () => {
    it('GET /stakeholders still returns 401 for an unauthenticated caller', async () => {
      const response = await request(app).get('/api/v1/exports/stakeholders');
      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toBeUndefined();
    });

    it('GET /documents still returns 401 for an unauthenticated caller', async () => {
      const response = await request(app).get('/api/v1/exports/documents');
      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// REGRESSION GUARD — the existing authenticated flow must be unchanged
// ---------------------------------------------------------------------------

describe('REGRESSION: existing authenticated cap-table export flow is unchanged', () => {
  let app;

  // authMiddleware caches resolved users for 60s keyed by userId, so every
  // case here must use a distinct userId or it will read a previous case's
  // cached role instead of the one this test set up.
  const makeToken = (role, userId = `user_test_201_${role}`) =>
    jwt.sign(
      {
        userId,
        email: 'founder@example.com',
        role,
        companyId: 'company_201',
      },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );

  beforeAll(() => {
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = 'test-secret-key-for-testing';
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();

    // Resolve the role out of the userId the token carried, so each case
    // gets the role it asked for even through authMiddleware's user cache.
    User.findOne.mockImplementation(({ userId }) =>
      Promise.resolve({
        userId,
        _id: userId,
        email: 'founder@example.com',
        role: String(userId).replace('user_test_201_', ''),
        companyId: 'company_201',
        status: 'active',
      })
    );

    // Minimal cap-table fixture so the controller produces real CSV.
    databaseAdapter.find.mockImplementation((collection) => {
      if (collection === 'ShareClass') {
        return Promise.resolve([
          { _id: 'sc_1', name: 'Common', authorizedShares: 10000000 },
        ]);
      }
      if (collection === 'Stakeholder') {
        return Promise.resolve([
          {
            _id: 'sh_1',
            name: 'Jane Founder',
            email: 'jane@example.com',
            type: 'individual',
            shareClassId: 'sc_1',
            sharesHeld: 4000000,
          },
        ]);
      }
      return Promise.resolve([]);
    });
  });

  ['super_admin', 'admin', 'founder', 'accountant'].forEach((role) => {
    it(`a valid ${role} JWT still receives 200, never a 402`, async () => {
      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('Authorization', `Bearer ${makeToken(role)}`);

      expect(response.status).not.toBe(402);
      expect(response.status).toBe(200);
    });
  });

  it('still serves the CSV with the original content type and disposition', async () => {
    const response = await request(app)
      .get('/api/v1/exports/cap-table')
      .set('Authorization', `Bearer ${makeToken('founder')}`);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/csv/);
    expect(response.headers['content-disposition']).toMatch(/attachment/);
  });

  it('emits no WWW-Authenticate header on the authenticated path', async () => {
    const response = await request(app)
      .get('/api/v1/exports/cap-table')
      .set('Authorization', `Bearer ${makeToken('founder')}`);

    expect(response.headers['www-authenticate']).toBeUndefined();
  });

  it('still returns the real cap-table rows', async () => {
    const response = await request(app)
      .get('/api/v1/exports/cap-table')
      .set('Authorization', `Bearer ${makeToken('founder')}`);

    expect(response.text).toMatch(/Jane Founder/);
  });

  it('a role outside the allow-list still gets 403, not 402', async () => {
    const response = await request(app)
      .get('/api/v1/exports/cap-table')
      .set('Authorization', `Bearer ${makeToken('employee')}`);

    expect(response.status).toBe(403);
    expect(response.headers['www-authenticate']).toBeUndefined();
  });

  it('an invalid bearer token still gets 401, not 402 — payment never bypasses auth', async () => {
    const response = await request(app)
      .get('/api/v1/exports/cap-table')
      .set('Authorization', 'Bearer not-a-real-jwt');

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBeUndefined();
  });

  it('an expired token still gets 401, not 402', async () => {
    const expired = jwt.sign(
      { userId: 'user_test_201', email: 'founder@example.com', role: 'founder' },
      process.env.JWT_SECRET,
      { expiresIn: '-1h' }
    );

    const response = await request(app)
      .get('/api/v1/exports/cap-table')
      .set('Authorization', `Bearer ${expired}`);

    expect(response.status).toBe(401);
  });
});
