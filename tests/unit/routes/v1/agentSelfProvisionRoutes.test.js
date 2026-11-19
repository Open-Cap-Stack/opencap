/**
 * Agent Self-Provision Route Unit Tests
 * Addresses Open-Cap-Stack/opencap#198 (AR-PROV)
 *
 * TDD Red Phase: tests written before implementation.
 *
 * Covers POST /api/v1/agents/self-provision — a genuinely public,
 * read-only agent self-provisioning endpoint:
 *   - callable with no prior authentication
 *   - capability hard-capped to read:cap-table regardless of request body
 *   - 1 hour token expiry
 *   - api_key carries the ocs_pending_ prefix
 *   - status is pending_review in both the JWT and the persisted record
 *   - rate limited to 20 requests/hour/IP, independently of /onboard
 *   - pending_review agents are rejected downstream for any capability
 *     other than read:cap-table
 */
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-self-provision';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

// The real authenticateToken must never be invoked for this route. Mock it so
// that if it ever *is* wired in front of /self-provision the test fails loudly
// with a 401 rather than silently passing.
jest.mock('../../../../middleware/authMiddleware', () => ({
  authenticateToken: jest.fn((req, res) =>
    res.status(401).json({ message: 'authenticateToken should not guard this route' })
  ),
}));

const { globalStore } = require('../../../../middleware/rateLimiter');
const zerodbService = require('../../../../services/zerodbService');

const EXPECTED_NOTE =
  'This credential is read-only and pending review. For write access or an extended token, an admin must approve via POST /api/v1/agents/onboard.';

/**
 * Build a fresh express app mounting the agent onboarding router.
 * Each call re-requires the router so module-level rate limiter state is fresh.
 */
function buildApp() {
  jest.resetModules();
  const router = require('../../../../routes/v1/agentOnboardingRoutes');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/agents', router);
  return app;
}

describe('POST /api/v1/agents/self-provision (AR-PROV, opencap#198)', () => {
  let app;
  let originalDisableRateLimit;

  beforeAll(() => {
    originalDisableRateLimit = process.env.DISABLE_RATE_LIMIT;
  });

  afterAll(() => {
    if (originalDisableRateLimit === undefined) {
      delete process.env.DISABLE_RATE_LIMIT;
    } else {
      process.env.DISABLE_RATE_LIMIT = originalDisableRateLimit;
    }
    globalStore.destroy();
  });

  beforeEach(() => {
    // Rate limiting is exercised explicitly in its own describe block; keep it
    // out of the way for the functional assertions.
    process.env.DISABLE_RATE_LIMIT = 'true';
    globalStore.clear();
    app = buildApp();
  });

  // -------------------------------------------------------------------------
  // Public access — the whole point of the endpoint
  // -------------------------------------------------------------------------
  describe('public access (no pre-auth)', () => {
    it('succeeds for a completely unauthenticated caller', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'anon-agent-1' });

      expect(res.status).toBe(201);
      expect(res.body.token).toBeDefined();
    });

    it('does not require an Authorization header of any kind', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'anon-agent-2' });

      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    });

    it('still requires agent_id in the body', async () => {
      const res = await request(app).post('/api/v1/agents/self-provision').send({});

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('MISSING_AGENT_ID');
    });

    it('rejects a blank agent_id', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: '   ' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('MISSING_AGENT_ID');
    });
  });

  // -------------------------------------------------------------------------
  // Capability hard cap
  // -------------------------------------------------------------------------
  describe('capability hard cap', () => {
    it('grants exactly ["read:cap-table"] when nothing is requested', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'cap-agent-1' });

      expect(res.body.capabilities).toEqual(['read:cap-table']);
    });

    it('ignores requested write capabilities entirely', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({
          agent_id: 'cap-agent-2',
          capabilities: ['write:equity', 'write:stakeholders', 'write:documents'],
        });

      expect(res.status).toBe(201);
      expect(res.body.capabilities).toEqual(['read:cap-table']);
    });

    it('ignores an attempt to request admin:all', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'cap-agent-3', capabilities: ['admin:all'] });

      expect(res.body.capabilities).toEqual(['read:cap-table']);
    });

    it('ignores other read capabilities beyond cap-table', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({
          agent_id: 'cap-agent-4',
          capabilities: ['read:financials', 'read:analytics', 'read:cap-table'],
        });

      expect(res.body.capabilities).toEqual(['read:cap-table']);
    });

    it('hard-caps the capability inside the signed JWT, not just the response body', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'cap-agent-5', capabilities: ['admin:all', 'write:equity'] });

      const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
      expect(decoded.capabilities).toEqual(['read:cap-table']);
    });

    it('tolerates a non-array capabilities value without granting anything extra', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'cap-agent-6', capabilities: 'admin:all' });

      expect(res.status).toBe(201);
      expect(res.body.capabilities).toEqual(['read:cap-table']);
    });
  });

  // -------------------------------------------------------------------------
  // Short-lived token
  // -------------------------------------------------------------------------
  describe('token lifetime', () => {
    it('issues a token that expires in one hour', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'ttl-agent-1' });

      const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
      expect(decoded.exp - decoded.iat).toBe(3600);
    });

    it('reports expires_at one hour after provisioned_at', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'ttl-agent-2' });

      const provisionedAt = new Date(res.body.provisioned_at).getTime();
      const expiresAt = new Date(res.body.expires_at).getTime();
      // Allow a second of slack for the iat second-truncation.
      expect(expiresAt - provisionedAt).toBeGreaterThanOrEqual(3600 * 1000 - 1000);
      expect(expiresAt - provisionedAt).toBeLessThanOrEqual(3600 * 1000 + 1000);
    });

    it('issues a token that is substantially shorter-lived than /onboard (1 year)', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'ttl-agent-3' });

      const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
      expect(decoded.exp - decoded.iat).toBeLessThan(60 * 60 * 24 * 365);
    });
  });

  // -------------------------------------------------------------------------
  // API key prefix
  // -------------------------------------------------------------------------
  describe('api_key', () => {
    it('uses the ocs_pending_ prefix', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'key-agent-1' });

      expect(res.body.api_key.startsWith('ocs_pending_')).toBe(true);
    });

    it('carries 32 random hex bytes of entropy after the prefix', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'key-agent-2' });

      const suffix = res.body.api_key.replace('ocs_pending_', '');
      expect(suffix).toMatch(/^[0-9a-f]{64}$/);
    });

    it('issues a distinct api_key per call', async () => {
      const a = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'key-agent-3' });
      const b = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'key-agent-3' });

      expect(a.body.api_key).not.toBe(b.body.api_key);
    });
  });

  // -------------------------------------------------------------------------
  // pending_review status
  // -------------------------------------------------------------------------
  describe('pending_review status', () => {
    it('reports status pending_review in the response', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'status-agent-1' });

      expect(res.body.status).toBe('pending_review');
    });

    it('bakes status pending_review into the signed JWT payload', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'status-agent-2' });

      const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
      expect(decoded.status).toBe('pending_review');
      expect(decoded.type).toBe('agent');
    });

    it('persists the agent record with status pending_review', async () => {
      // buildApp() calls jest.resetModules(), so the router holds a different
      // zerodbService module instance than the one required at the top of this
      // file. Resolve the router and its service from the same registry.
      jest.resetModules();
      const router = require('../../../../routes/v1/agentOnboardingRoutes');
      const scopedZerodb = require('../../../../services/zerodbService');
      const scopedApp = express();
      scopedApp.use(express.json());
      scopedApp.use('/api/v1/agents', router);

      await request(scopedApp)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'status-agent-3' });

      // Persistence is fire-and-forget; let the microtask queue drain.
      await new Promise((resolve) => setImmediate(resolve));

      expect(scopedZerodb.insertRow).toHaveBeenCalledWith(
        'agents',
        expect.objectContaining({
          agent_id: 'status-agent-3',
          status: 'pending_review',
          capabilities: ['read:cap-table'],
          company_id: null,
        })
      );
    });
  });

  // -------------------------------------------------------------------------
  // Response shape
  // -------------------------------------------------------------------------
  describe('response shape', () => {
    it('returns every field specified by the issue', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'shape-agent-1', agent_name: 'Shape Agent' });

      expect(res.status).toBe(201);
      expect(Object.keys(res.body).sort()).toEqual(
        [
          'api_key',
          'capabilities',
          'company_id',
          'docs',
          'expires_at',
          'note',
          'provisioned_at',
          'status',
          'token',
        ].sort()
      );
    });

    it('always reports company_id as null, even if a company_context is supplied', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'shape-agent-2', company_context: 'company-abc' });

      expect(res.body.company_id).toBeNull();
    });

    it('does not leak a company_id into the JWT', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'shape-agent-3', company_context: 'company-abc' });

      const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
      expect(decoded.company_id).toBeNull();
    });

    it('returns the exact note text from the issue spec', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'shape-agent-4' });

      expect(res.body.note).toBe(EXPECTED_NOTE);
    });

    it('points docs at AGENTS.md', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'shape-agent-5' });

      expect(res.body.docs).toBe('https://opencapstack.com/AGENTS.md');
    });

    it('subjects the token with an agent: prefix', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'shape-agent-6' });

      const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
      expect(decoded.sub).toBe('agent:shape-agent-6');
    });
  });

  // -------------------------------------------------------------------------
  // Misconfiguration
  // -------------------------------------------------------------------------
  describe('server misconfiguration', () => {
    it('returns 500 CONFIGURATION_ERROR when JWT_SECRET is absent', async () => {
      const saved = process.env.JWT_SECRET;
      delete process.env.JWT_SECRET;
      try {
        const res = await request(app)
          .post('/api/v1/agents/self-provision')
          .send({ agent_id: 'misconfig-agent' });

        expect(res.status).toBe(500);
        expect(res.body.error.code).toBe('CONFIGURATION_ERROR');
      } finally {
        process.env.JWT_SECRET = saved;
      }
    });
  });

  // -------------------------------------------------------------------------
  // Rate limiting — 20/hour/IP, independent of /onboard
  // -------------------------------------------------------------------------
  describe('rate limiting', () => {
    beforeEach(() => {
      process.env.DISABLE_RATE_LIMIT = 'false';
      globalStore.clear();
      app = buildApp();
    });

    it('allows 20 requests then returns 429 on the 21st from the same IP', async () => {
      for (let i = 0; i < 20; i += 1) {
        const ok = await request(app)
          .post('/api/v1/agents/self-provision')
          .send({ agent_id: `rl-agent-${i}` });
        expect(ok.status).toBe(201);
      }

      const limited = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'rl-agent-over' });

      expect(limited.status).toBe(429);
      expect(limited.body.error).toContain('/api/v1/agents/self-provision');
    });

    it('advertises a limit of 20 in the rate limit headers', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'rl-header-agent' });

      expect(res.headers['x-ratelimit-limit']).toBe('20');
      expect(res.headers['x-ratelimit-remaining']).toBe('19');
    });

    it('uses a rate limit bucket distinct from /api/v1/agents/onboard', async () => {
      for (let i = 0; i < 20; i += 1) {
        await request(app)
          .post('/api/v1/agents/self-provision')
          .send({ agent_id: `rl-iso-${i}` });
      }

      // Self-provision is now exhausted...
      const exhausted = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'rl-iso-over' });
      expect(exhausted.status).toBe(429);

      // ...but /onboard's own bucket is untouched. It is admin-gated, so the
      // mocked authenticateToken 401s before reaching the limiter — crucially
      // NOT a 429, which would prove a shared bucket.
      const onboard = await request(app)
        .post('/api/v1/agents/onboard')
        .send({ agent_id: 'rl-iso-onboard' });
      expect(onboard.status).not.toBe(429);
    });

    it('sets a one-hour reset window', async () => {
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'rl-window-agent' });

      const resetSeconds = Number(res.headers['x-ratelimit-reset']);
      const deltaSeconds = resetSeconds - Math.floor(Date.now() / 1000);
      // The header is Math.ceil(resetTime / 1000), so allow a second of
      // rounding slack either side of the nominal 3600s window.
      expect(deltaSeconds).toBeGreaterThan(3500);
      expect(deltaSeconds).toBeLessThanOrEqual(3601);
    });
  });
});
