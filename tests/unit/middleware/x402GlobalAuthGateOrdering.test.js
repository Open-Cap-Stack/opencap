/**
 * x402 global auth-gate ordering tests
 *
 * Issue #201 (Open-Cap-Stack/opencap) follow-up. The x402 challenge shipped
 * working in isolation but returned 401 in production, because app.js mounts
 * three GLOBAL middleware gates at app.use('/api/v1', ...) —
 * authenticateToken, verifyCompanyAccess and enforceCompanyScope — each with
 * its own skipPaths array. A path prefix missing from those arrays is
 * authenticated GLOBALLY, before its own router is ever reached. So
 * /api/v1/exports/cap-table was 401'd by the global authenticateToken and
 * exportRoutes.js's route-level requirePaymentOrAuth() never ran.
 *
 * tests/unit/middleware/x402PaymentRequired.test.js cannot catch that class
 * of bug: it mounts the export router directly
 * (app.use('/api/v1/exports', exportRoutes)) with no global gate in front,
 * which is precisely why 40 tests passed green against a broken endpoint.
 * This file exists to close that blind spot.
 *
 * HOW THIS FILE AVOIDS THE SAME TRAP
 *
 * A test that hardcoded its own copy of the skip lists would pass happily
 * while app.js drifted — the identical mistake one layer up. So these tests
 * read the REAL lists and assert against those. If someone removes '/exports',
 * these tests fail.
 *
 * Issue #1563: those lists used to be three inline literals in app.js, which
 * this file parsed out of the source because "requiring app.js is not an
 * option: it boots ZeroDB, sockets and 30+ routers as an import side effect."
 * That constraint is gone — the three copies (which had already drifted, and
 * caused a live 401 outage on /service-providers/accept-invite) are now a
 * single standalone module, config/publicApiPaths, with no boot side effects.
 * So the lists are imported directly, which is strictly stronger than parsing:
 * no regex can silently stop matching.
 *
 * The GATE COUNT is still read from app.js's source, because that is what
 * catches a fourth global gate being added without the same /exports review.
 */

/**
 * Issue #1652: this suite exercises the x402 CHALLENGE, which presupposes a
 * receivable wallet.
 *
 * `requirePaymentOrAuth` now answers 503 instead of a 402 when no platform
 * wallet is configured, because production was serving a live challenge naming
 * the PLACEHOLDER address — an agent that correctly honoured it sent 1 USDC to
 * a null address with no refund path. A 402 with nowhere to pay is the bug, so
 * a test asserting one must configure a wallet rather than assert the old
 * behaviour.
 *
 * Set before `app.js` is required: the middleware reads
 * `isPlatformWalletConfigured()` per request, but the app is built at import.
 */
process.env.X402_PLATFORM_WALLET_ADDRESS =
  process.env.X402_PLATFORM_WALLET_ADDRESS
  || '0x00000000000000000000000000000000000000A1';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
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

const APP_JS = path.join(__dirname, '..', '..', '..', 'app.js');

// ---------------------------------------------------------------------------
// Read the real global skipPaths arrays out of app.js
// ---------------------------------------------------------------------------

/**
 * Extract every `const skipPaths = [...]` literal from app.js, in source
 * order, as arrays of strings.
 *
 * Deliberately source-parsed rather than copied: this is what makes the
 * assertions below a guard on app.js instead of a guard on a duplicate.
 *
 * @returns {string[][]} one array of path prefixes per skipPaths declaration
 */
function readSkipPathArraysFromAppJs() {
  // #1563: the real lists, imported rather than parsed. The order mirrors the
  // three gates in app.js: authenticateToken, then the two company-scope
  // gates, which legitimately use the wider list (/companies must pass auth
  // but skip scope — a user creating their first company has no companyId).
  const {
    UNAUTHENTICATED_PATHS,
    COMPANY_SCOPE_EXEMPT_PATHS,
  } = require(path.join(__dirname, '../../../config/publicApiPaths'));

  return [
    [...UNAUTHENTICATED_PATHS],
    [...COMPANY_SCOPE_EXEMPT_PATHS],
    [...COMPANY_SCOPE_EXEMPT_PATHS],
  ];
}

/** How many global gates app.js actually declares. */
function countGlobalGatesInAppJs() {
  const source = fs.readFileSync(APP_JS, 'utf8');
  return (source.match(/matchesPublicPath\(/g) || []).length;
}

describe('test harness: app.js skipPaths extraction', () => {
  it('finds all three global gate skipPaths arrays in app.js', () => {
    const arrays = readSkipPathArraysFromAppJs();

    // Three gates: authenticateToken, verifyCompanyAccess, enforceCompanyScope.
    // If app.js grows a fourth global gate, this fails loudly so the new gate
    // gets the same /exports review rather than silently re-breaking x402.
    expect(arrays).toHaveLength(3);
    // #1563: and app.js really does consult a shared list at three gates.
    expect(countGlobalGatesInAppJs()).toBe(3);
  });

  it('extracts recognizable path prefixes, not parser noise', () => {
    const arrays = readSkipPathArraysFromAppJs();

    arrays.forEach((entries) => {
      expect(entries.length).toBeGreaterThan(0);
      entries.forEach((entry) => {
        expect(entry).toMatch(/^\//);
      });
      // '/auth' is in every gate's list; its absence means the parse broke.
      expect(entries).toContain('/auth');
    });
  });
});

// ---------------------------------------------------------------------------
// The contract: /exports must be skipped by every global gate
// ---------------------------------------------------------------------------

describe('app.js global /api/v1 gates skip /exports', () => {
  it('every global gate skipPaths array contains /exports', () => {
    const arrays = readSkipPathArraysFromAppJs();

    arrays.forEach((entries, index) => {
      expect(entries).toEqual(expect.arrayContaining(['/exports']));
      // Index reported so a failure names which gate regressed.
      expect({ gate: index, hasExports: entries.includes('/exports') }).toEqual({
        gate: index,
        hasExports: true
      });
    });
  });

  it('keeps /agents skipped — the precedent /exports follows', () => {
    // /agents is skipped globally yet agentOnboardingRoutes.js still enforces
    // requireJwt on GET / and DELETE /:agentId. /exports is safe in exactly
    // the same way: exportRoutes.js keeps its own authenticateToken + hasRole.
    readSkipPathArraysFromAppJs().forEach((entries) => {
      expect(entries).toContain('/agents');
    });
  });

  it('does not blanket-skip the whole API surface', () => {
    // Guard against a "fix" that skips everything. A gate whose list contains
    // a bare '/' would disable auth for the entire API.
    readSkipPathArraysFromAppJs().forEach((entries) => {
      expect(entries).not.toContain('/');
      expect(entries).not.toContain('');
    });
  });
});

// ---------------------------------------------------------------------------
// Behavioural proof: replicate app.js's mount order end to end
// ---------------------------------------------------------------------------

/**
 * Build an app mounted the way app.js mounts things: the three global gates
 * at '/api/v1' using the REAL skipPaths arrays from app.js, then the real
 * export router — so route-level middleware only runs if a global gate let
 * the request through, exactly as in production.
 *
 * @returns {import('express').Express}
 */
function buildAppWithGlobalGates() {
  const { authenticateToken } = require('../../../middleware/authMiddleware');
  const { verifyCompanyAccess } = require('../../../middleware/companyAuth');
  const { enforceCompanyScope } = require('../../../middleware/companyScope');

  const skipArrays = readSkipPathArraysFromAppJs();
  const gates = [
    (req, res, next) => authenticateToken(req, res, next),
    (req, res, next) => verifyCompanyAccess()(req, res, next),
    (req, res, next) => enforceCompanyScope(req, res, next)
  ];

  const app = express();
  app.use(express.json());

  gates.forEach((gate, index) => {
    const skipPaths = skipArrays[index];
    app.use('/api/v1', (req, res, next) => {
      if (skipPaths.some((p) => req.path.startsWith(p))) {
        return next();
      }
      return gate(req, res, next);
    });
  });

  app.use('/api/v1/exports', require('../../../routes/v1/exportRoutes'));
  return app;
}

describe('GET /api/v1/exports/cap-table behind the real global gates', () => {
  let app;

  beforeAll(() => {
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = 'test-secret-key-for-testing';
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildAppWithGlobalGates();
  });

  it('answers 402, not 401, for an unauthenticated agent', async () => {
    const response = await request(app).get('/api/v1/exports/cap-table');

    // The original bug: the global authenticateToken returned 401 here and
    // requirePaymentOrAuth() never ran.
    expect(response.status).not.toBe(401);
    expect(response.status).toBe(402);
  });

  it('emits a WWW-Authenticate: Payment challenge through the global gates', async () => {
    const response = await request(app).get('/api/v1/exports/cap-table');

    expect(response.headers['www-authenticate']).toBeDefined();
    expect(response.headers['www-authenticate']).toMatch(/^Payment /);
  });

  it('returns the x402 challenge body an agent can act on', async () => {
    const response = await request(app).get('/api/v1/exports/cap-table');

    expect(response.body.x402_version).toBe(1);
    expect(Array.isArray(response.body.accepts)).toBe(true);
    expect(response.body.error.code).toBe('PAYMENT_REQUIRED');
  });
});

describe('removing the global gate does not expose the unmetered exports', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildAppWithGlobalGates();
  });

  // These two routes have NO x402 middleware. Skipping the global gate for
  // the /exports prefix must leave them exactly as protected as before,
  // via their own route-level authenticateToken.
  it('GET /exports/stakeholders still returns 401 unauthenticated', async () => {
    const response = await request(app).get('/api/v1/exports/stakeholders');

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBeUndefined();
  });

  it('GET /exports/documents still returns 401 unauthenticated', async () => {
    const response = await request(app).get('/api/v1/exports/documents');

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBeUndefined();
  });

  it('leaks no export data in either unauthenticated response', async () => {
    const [stakeholders, documents] = await Promise.all([
      request(app).get('/api/v1/exports/stakeholders'),
      request(app).get('/api/v1/exports/documents')
    ]);

    [stakeholders, documents].forEach((response) => {
      expect(response.headers['content-type']).not.toMatch(/text\/csv/);
      expect(response.text || '').not.toMatch(/Jane Founder/);
    });
  });
});

describe('authenticated export flows through the real global gates', () => {
  let app;

  // authMiddleware caches resolved users for 60s keyed by userId, so each
  // case uses a distinct userId to avoid reading a prior case's cached role.
  const makeToken = (role, userId = `user_gate_201_${role}`) =>
    jwt.sign(
      {
        userId,
        email: 'founder@example.com',
        role,
        companyId: 'company_201'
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
    app = buildAppWithGlobalGates();

    User.findOne.mockImplementation(({ userId }) =>
      Promise.resolve({
        userId,
        _id: userId,
        email: 'founder@example.com',
        role: String(userId).replace('user_gate_201_', ''),
        companyId: 'company_201',
        status: 'active'
      })
    );

    databaseAdapter.find.mockImplementation((collection) => {
      if (collection === 'ShareClass') {
        return Promise.resolve([
          { _id: 'sc_1', name: 'Common', authorizedShares: 10000000 }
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
            sharesHeld: 4000000
          }
        ]);
      }
      return Promise.resolve([]);
    });
  });

  ['super_admin', 'admin', 'founder', 'accountant'].forEach((role) => {
    it(`a valid ${role} JWT still gets 200 + CSV on /cap-table`, async () => {
      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('Authorization', `Bearer ${makeToken(role)}`);

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/text\/csv/);
      expect(response.headers['www-authenticate']).toBeUndefined();
    });

    it(`a valid ${role} JWT still gets 200 on /stakeholders`, async () => {
      const response = await request(app)
        .get('/api/v1/exports/stakeholders')
        .set('Authorization', `Bearer ${makeToken(role)}`);

      expect(response.status).toBe(200);
    });

    it(`a valid ${role} JWT still gets 200 on /documents`, async () => {
      const response = await request(app)
        .get('/api/v1/exports/documents')
        .set('Authorization', `Bearer ${makeToken(role)}`);

      expect(response.status).toBe(200);
    });
  });

  it('an invalid token on /cap-table gets 401 from the route-level auth, not 402', async () => {
    // hasAnyCredential() checks credential PRESENCE, not validity, so a bad
    // token must fall through to authenticateToken and be rejected there.
    // A 402 here would read to an agent as "just pay and you're in".
    const response = await request(app)
      .get('/api/v1/exports/cap-table')
      .set('Authorization', 'Bearer not-a-real-jwt');

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBeUndefined();
  });

  it('an expired token on /cap-table gets 401, not 402', async () => {
    const expired = jwt.sign(
      { userId: 'user_gate_201_expired', email: 'founder@example.com', role: 'founder' },
      process.env.JWT_SECRET,
      { expiresIn: '-1h' }
    );

    const response = await request(app)
      .get('/api/v1/exports/cap-table')
      .set('Authorization', `Bearer ${expired}`);

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBeUndefined();
  });

  it('a role outside the allow-list still gets 403 on /cap-table, not 402', async () => {
    const response = await request(app)
      .get('/api/v1/exports/cap-table')
      .set('Authorization', `Bearer ${makeToken('employee')}`);

    expect(response.status).toBe(403);
    expect(response.headers['www-authenticate']).toBeUndefined();
  });
});
