/**
 * pending_review Agent Enforcement Test Suite
 * Addresses Open-Cap-Stack/opencap#198 (AR-PROV)
 *
 * TDD Red Phase: tests written before implementation.
 *
 * The self-provision endpoint mints agent tokens in status 'pending_review'.
 * The issue requires that status be *enforced*, not merely issued. This suite
 * covers the two pieces of plumbing that make that true:
 *
 *   1. middleware/authMiddleware.js must carry `status` (and `type: 'agent'`)
 *      from the agent JWT onto req.user, otherwise nothing downstream can see
 *      that the credential is pending.
 *   2. middleware/rbacMiddleware.js's hasAgentCapability() must refuse any
 *      capability other than read:cap-table for a pending_review agent, even
 *      if the capabilities array itself has been tampered with.
 *
 * It also pins the canonical capability spelling: 'read:cap-table' (hyphen),
 * matching VALID_CAPABILITIES in routes/v1/agentOnboardingRoutes.js and the
 * examples in the issue. The agentCapabilities map previously keyed this as
 * 'read:cap_table' (underscore), so the two never matched.
 */
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-pending-review';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

// Repo convention (see tests/unit/middleware/authMiddleware.test.js): stub the
// User model so requiring authMiddleware does not pull in native deps.
// Registered with jest.mock AND re-registered after any resetModules() below,
// since resetModules clears the mock registry.
jest.mock('../../../models/User');

/** Re-register module stubs that a jest.resetModules() call would clear. */
function stubNativeDeps() {
  jest.doMock('../../../models/User', () => ({
    findOne: jest.fn().mockResolvedValue(null),
    findById: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue(null),
  }));
}

const {
  hasAgentCapability,
  agentCapabilities,
  rejectPendingReviewAgent,
} = require('../../../middleware/rbacMiddleware');

describe('pending_review agent enforcement (opencap#198)', () => {
  let req;
  let res;
  let next;

  beforeEach(() => {
    req = { user: null };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    next = jest.fn();
  });

  // -------------------------------------------------------------------------
  // Canonical capability key spelling
  // -------------------------------------------------------------------------
  describe('canonical capability key', () => {
    it('keys the cap-table scope with a hyphen: read:cap-table', () => {
      expect(agentCapabilities['read:cap-table']).toEqual(
        expect.arrayContaining(['read:equity', 'read:companies', 'read:users'])
      );
    });

    it('no longer carries the mismatched underscore spelling', () => {
      expect(agentCapabilities['read:cap_table']).toBeUndefined();
    });

    it('matches the capability string the onboarding routes actually issue', () => {
      // 'read:cap-table' is what /onboard defaults to and what /self-provision
      // hard-caps at, so it must be a key hasAgentCapability can match.
      expect(Object.keys(agentCapabilities)).toContain('read:cap-table');
    });
  });

  // -------------------------------------------------------------------------
  // hasAgentCapability + pending_review
  // -------------------------------------------------------------------------
  describe('hasAgentCapability with a pending_review agent', () => {
    it('allows read:cap-table', () => {
      req.user = {
        type: 'agent',
        role: 'agent',
        status: 'pending_review',
        capabilities: ['read:cap-table'],
      };
      hasAgentCapability('read:cap-table')(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('rejects write:equity with 403 even if the capabilities array claims it', () => {
      req.user = {
        type: 'agent',
        role: 'agent',
        status: 'pending_review',
        capabilities: ['read:cap-table', 'write:equity'],
      };
      hasAgentCapability('write:equity')(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects admin:all with 403 even if the capabilities array claims it', () => {
      req.user = {
        type: 'agent',
        role: 'agent',
        status: 'pending_review',
        capabilities: ['admin:all'],
      };
      hasAgentCapability('admin:all')(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects write:documents with 403 even if the capabilities array claims it', () => {
      req.user = {
        type: 'agent',
        role: 'agent',
        status: 'pending_review',
        capabilities: ['read:cap-table', 'write:documents'],
      };
      hasAgentCapability('write:documents')(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects other read capabilities (read:reports) with 403', () => {
      req.user = {
        type: 'agent',
        role: 'agent',
        status: 'pending_review',
        capabilities: ['read:cap-table', 'read:reports'],
      };
      hasAgentCapability('read:reports')(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });

    it('explains the pending_review restriction in the 403 body', () => {
      req.user = {
        type: 'agent',
        role: 'agent',
        status: 'pending_review',
        capabilities: ['admin:all'],
      };
      hasAgentCapability('admin:all')(req, res, next);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('pending_review'),
        })
      );
    });
  });

  // -------------------------------------------------------------------------
  // Active agents keep their existing behaviour
  // -------------------------------------------------------------------------
  describe('hasAgentCapability with an active agent (regression guard)', () => {
    it('allows write:equity for an active agent that carries it', () => {
      req.user = {
        type: 'agent',
        role: 'agent',
        status: 'active',
        capabilities: ['write:equity'],
      };
      hasAgentCapability('write:equity')(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('allows admin:all for an explicitly provisioned active agent', () => {
      req.user = {
        type: 'agent',
        role: 'agent',
        status: 'active',
        capabilities: ['admin:all'],
      };
      hasAgentCapability('admin:all')(req, res, next);

      expect(next).toHaveBeenCalled();
    });

    it('treats an agent with no status as active (backwards compatible)', () => {
      req.user = {
        type: 'agent',
        role: 'agent',
        capabilities: ['write:documents'],
      };
      hasAgentCapability('write:documents')(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('still 403s an active agent missing the capability', () => {
      req.user = {
        type: 'agent',
        role: 'agent',
        status: 'active',
        capabilities: ['read:cap-table'],
      };
      hasAgentCapability('write:equity')(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });

    it('does not restrict non-agent users with a pending_review status', () => {
      req.user = {
        role: 'admin',
        status: 'pending_review',
        permissions: [],
      };
      hasAgentCapability('write:equity')(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // rejectPendingReviewAgent standalone guard
  // -------------------------------------------------------------------------
  describe('rejectPendingReviewAgent', () => {
    it('is exported as a middleware', () => {
      expect(typeof rejectPendingReviewAgent).toBe('function');
    });

    it('403s a pending_review agent', () => {
      req.user = { type: 'agent', status: 'pending_review', capabilities: ['read:cap-table'] };
      rejectPendingReviewAgent(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });

    it('passes an active agent through', () => {
      req.user = { type: 'agent', status: 'active', capabilities: ['read:cap-table'] };
      rejectPendingReviewAgent(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('passes a human user through', () => {
      req.user = { role: 'founder', permissions: [] };
      rejectPendingReviewAgent(req, res, next);

      expect(next).toHaveBeenCalled();
    });

    it('passes through when req.user is absent (downstream auth decides)', () => {
      req.user = null;
      rejectPendingReviewAgent(req, res, next);

      expect(next).toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// authMiddleware must carry status + type onto req.user
// ---------------------------------------------------------------------------
describe('authenticateToken carries agent status onto req.user (opencap#198)', () => {
  let app;
  let captured;

  beforeEach(() => {
    jest.resetModules();
    stubNativeDeps();
    captured = null;
    const { authenticateToken } = require('../../../middleware/authMiddleware');
    app = express();
    app.use(express.json());
    app.get('/probe', authenticateToken, (req, res) => {
      captured = req.user;
      res.json({ ok: true });
    });
  });

  function signAgent(payload) {
    return jwt.sign(
      { sub: 'agent:probe', type: 'agent', ...payload },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );
  }

  it('copies status onto req.user for a pending_review agent token', async () => {
    const token = signAgent({ status: 'pending_review', capabilities: ['read:cap-table'] });
    const res = await request(app).get('/probe').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(captured.status).toBe('pending_review');
  });

  it('defaults status to active when the agent token omits it', async () => {
    const token = signAgent({ capabilities: ['read:cap-table'] });
    const res = await request(app).get('/probe').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(captured.status).toBe('active');
  });

  it("sets type to 'agent' so hasAgentCapability actually engages", async () => {
    const token = signAgent({ status: 'pending_review', capabilities: ['read:cap-table'] });
    await request(app).get('/probe').set('Authorization', `Bearer ${token}`);

    expect(captured.type).toBe('agent');
  });

  it('still carries capabilities and isAgent through unchanged', async () => {
    const token = signAgent({ status: 'pending_review', capabilities: ['read:cap-table'] });
    await request(app).get('/probe').set('Authorization', `Bearer ${token}`);

    expect(captured.capabilities).toEqual(['read:cap-table']);
    expect(captured.isAgent).toBe(true);
    expect(captured.role).toBe('agent');
  });
});

// ---------------------------------------------------------------------------
// End-to-end: a token minted by /self-provision is rejected downstream
// ---------------------------------------------------------------------------
describe('a self-provisioned token is rejected on a protected route (opencap#198)', () => {
  let app;
  let selfProvisionedToken;

  beforeAll(async () => {
    process.env.DISABLE_RATE_LIMIT = 'true';

    jest.resetModules();
    stubNativeDeps();
    const router = require('../../../routes/v1/agentOnboardingRoutes');
    const provisionApp = express();
    provisionApp.use(express.json());
    provisionApp.use('/api/v1/agents', router);

    const provisioned = await request(provisionApp)
      .post('/api/v1/agents/self-provision')
      .send({ agent_id: 'e2e-pending-agent' });
    selfProvisionedToken = provisioned.body.token;

    const { authenticateToken } = require('../../../middleware/authMiddleware');
    const rbac = require('../../../middleware/rbacMiddleware');

    app = express();
    app.use(express.json());
    app.get(
      '/protected/cap-table',
      authenticateToken,
      rbac.hasAgentCapability('read:cap-table'),
      (req, res) => res.json({ ok: true })
    );
    app.post(
      '/protected/equity',
      authenticateToken,
      rbac.hasAgentCapability('write:equity'),
      (req, res) => res.json({ ok: true })
    );
    app.post(
      '/protected/admin',
      authenticateToken,
      rbac.hasAgentCapability('admin:all'),
      (req, res) => res.json({ ok: true })
    );
  });

  it('mints a usable token', () => {
    expect(selfProvisionedToken).toBeDefined();
  });

  it('is allowed on a read:cap-table route', async () => {
    const res = await request(app)
      .get('/protected/cap-table')
      .set('Authorization', `Bearer ${selfProvisionedToken}`);

    expect(res.status).toBe(200);
  });

  it('is 403d on a write:equity route', async () => {
    const res = await request(app)
      .post('/protected/equity')
      .set('Authorization', `Bearer ${selfProvisionedToken}`);

    expect(res.status).toBe(403);
  });

  it('is 403d on an admin:all route', async () => {
    const res = await request(app)
      .post('/protected/admin')
      .set('Authorization', `Bearer ${selfProvisionedToken}`);

    expect(res.status).toBe(403);
  });
});
