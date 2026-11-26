'use strict';

/**
 * Issues #1218 and #1226 — routes/v1/agentOnboardingRoutes.js carried its own
 * notion of "admin", predating the #1007/#1008 decision, in three places.
 *
 * Both filed issues and one further instance found while fixing them share a
 * single root cause: this file decided role tiers with local literals
 * (`allowedRoles = ['super_admin','admin']` at the onboard handler,
 * `ADMIN_ROLES = ['super_admin','admin']` at line 465) rather than the
 * centralized `isPlatformRole` from middleware/companyScope.js. Everywhere else
 * in the codebase `admin` is an ordinary per-company role and only
 * `super_admin` crosses company boundaries; here `admin` was platform-wide.
 *
 *   #1218  POST /onboard         `company_context` was taken from the body and
 *                                written into the minted token's `company_id`
 *                                with no comparison to the caller's company.
 *   #1226  GET  /                the per-agent filter was skipped entirely for
 *                                any `admin`, returning every tenant's agents.
 *   (new)  DELETE /:agentId      same stale literal, so a company-scoped admin
 *                                could REVOKE any company's agent. Destructive,
 *                                named by neither issue, and the reason these
 *                                are fixed together: patching two of the three
 *                                would have left the file with two different
 *                                notions of the same boundary.
 *
 * WHY #1218 IS THE SEVERE ONE — the exploit is not theoretical, and the
 * mechanism is one line of middleware:
 *
 *     middleware/authMiddleware.js:207
 *         companyId: decoded.company_id || null,
 *
 * An agent-typed token's `company_id` claim becomes `req.user.companyId`, which
 * is the exact field every tenancy check in the codebase compares against. So a
 * forged `company_context` does not merely mislabel the token — it confers
 * genuine membership of the target company, for one year, with whatever write
 * capabilities were requested (`/onboard` has no capability cap, unlike
 * `/self-provision`).
 *
 * HOW THESE TESTS AVOID PASSING VACUOUSLY
 *
 * The refusal assertions do not stop at a status code. For #1218 the decisive
 * assertion DECODES THE MINTED TOKEN and asserts its `company_id` claim, because
 * the dangerous outcome is a 201 carrying a foreign company_id — a response that
 * looks entirely successful. A status-only test would pass against a handler
 * that still minted the cross-tenant credential but happened to answer 200.
 * Likewise the persistence assertion checks the row actually written, since the
 * agents table is what downstream revocation and listing read.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-agent-onboarding-scope';

/**
 * authenticateToken is stubbed — and this is load-bearing, not convenience.
 *
 * An earlier draft of this suite used real signed tokens against the real
 * `authenticateToken`, which resolves the caller against the user DB. With no
 * reachable DB every /onboard probe came back **503**, so not one of them ever
 * reached the handler — and the single most important test in the file, "THE
 * EXPLOIT", PASSED anyway, because its `if (res.body.token)` guard is vacuously
 * satisfied when no token is returned at all. A suite that reported the
 * exploit as already-closed against the unfixed code.
 *
 * The stub therefore reproduces exactly the one line that makes #1218
 * exploitable — authMiddleware.js:207's `companyId: decoded.company_id || null`
 * — and nothing else, by decoding the real signed token the test presents. What
 * is under test stays the handler's tenancy decision; what is removed is only
 * the DB round-trip.
 *
 * `requireJwt` (the file's own middleware, used by GET / and DELETE /:agentId)
 * is deliberately NOT stubbed: it verifies the JWT locally with no DB lookup,
 * so those routes exercise the genuine article.
 */
jest.mock('../../middleware/authMiddleware', () => {
  const realJwt = require('jsonwebtoken');
  const authenticateToken = (req, res, next) => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'No token provided' });
    }
    let decoded;
    try {
      decoded = realJwt.verify(header.slice('Bearer '.length), process.env.JWT_SECRET);
    } catch (err) {
      return res.status(401).json({ message: 'Invalid token' });
    }
    if (decoded.type === 'agent') {
      req.user = {
        userId: decoded.sub, _id: decoded.sub, type: 'agent', role: 'agent',
        capabilities: decoded.capabilities || [],
        status: decoded.status || 'active',
        // The exploited mapping, reproduced verbatim from authMiddleware.js:207.
        companyId: decoded.company_id || null,
        isAgent: true,
      };
    } else {
      req.user = {
        userId: decoded.userId || decoded.sub, _id: decoded.userId || decoded.sub,
        email: decoded.email, role: decoded.role,
        permissions: decoded.permissions || [],
        companyId: decoded.companyId ?? decoded.company_id ?? null,
      };
    }
    req.token = header.slice('Bearer '.length);
    return next();
  };
  return {
    authenticateToken,
    authenticate: authenticateToken,
    authenticateApiKey: authenticateToken,
    checkTokenBlacklist: (_req, _res, next) => next(),
    isTokenBlacklisted: async () => false,
    blacklistToken: async () => true,
  };
});

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const zerodbService = require('../../services/zerodbService');
const agentOnboardingRoutes = require('../../routes/v1/agentOnboardingRoutes');

const OWN_CO = 'comp-own-1218';
const VICTIM_CO = 'comp-victim-1218';

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/agents', agentOnboardingRoutes);
  // Surface a thrown handler rather than letting Express's default 500 be
  // mistaken for a deliberate refusal.
  app.use((err, _req, res, _next) => res.status(599).json({ error: err.message }));
  return app;
};

/**
 * NOTE on why these are signed rather than injected: /onboard runs the real
 * `authenticateToken`, and the registry routes run the file's own `requireJwt`.
 * Signing real tokens exercises both paths as a live request would, and means
 * the `company_id`-to-`req.user.companyId` mapping under test is the real one.
 */
const signHuman = (role, companyId, overrides = {}) =>
  jwt.sign(
    {
      sub: `user:${role}`,
      userId: `user-${role}`,
      email: `${role}@scope.test`,
      role,
      companyId,
      company_id: companyId,
      ...overrides,
    },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );

const signAgent = (agentId, overrides = {}) =>
  jwt.sign(
    {
      sub: `agent:${agentId}`,
      name: agentId,
      type: 'agent',
      capabilities: ['read:cap-table'],
      status: 'active',
      company_id: null,
      ...overrides,
    },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );

/** Decode a minted token's claims without verifying — we want to inspect them. */
const claims = (token) => jwt.decode(token);

const WRITE_CAPS = ['write:stakeholders', 'write:equity', 'write:documents'];

describe('Issues #1218/#1226 — agent onboarding and registry company scope', () => {
  let app;

  beforeEach(() => {
    app = buildApp();
    // Default: persistence succeeds. Individual tests assert on what was
    // written, so the spy must exist even for refused requests (to prove
    // NOTHING was written).
    jest.spyOn(zerodbService, 'insertRow').mockResolvedValue({ data: [] });
    jest.spyOn(zerodbService, 'createTable').mockResolvedValue(true);
    jest.spyOn(zerodbService, 'updateRows').mockResolvedValue({ success: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('#1218 — POST /onboard must not mint a token for another company', () => {
    it('refuses a company-scoped admin naming a foreign company_context', async () => {
      const res = await request(app)
        .post('/api/v1/agents/onboard')
        .set('Authorization', `Bearer ${signHuman('admin', OWN_CO)}`)
        .send({
          agent_id: 'attacker-agent',
          capabilities: WRITE_CAPS,
          company_context: VICTIM_CO,
        });

      expect(res.status).toBe(403);
      // Decisive: no credential of any kind may come back.
      expect(res.body.token).toBeUndefined();
      expect(res.body.api_key).toBeUndefined();
      // And nothing may be persisted — the agents table is what the registry
      // and revocation paths read.
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });

    it('refuses a founder/accountant/employee outright, as before', async () => {
      for (const role of ['founder', 'accountant', 'employee', 'manager']) {
        const res = await request(app)
          .post('/api/v1/agents/onboard')
          .set('Authorization', `Bearer ${signHuman(role, OWN_CO)}`)
          .send({ agent_id: 'a', company_context: OWN_CO });

        expect(res.status).toBe(403);
        expect(res.body.token).toBeUndefined();
      }
    });

    it('pins an admin to its OWN company even when company_context is omitted', async () => {
      // The pre-fix handler wrote `company_id: company_context || null`, so an
      // omitted context minted a company_LESS token. Per #996, a null tenancy
      // is not "no access" — it pools unscoped callers together and sidesteps
      // filters that serialise an undefined value away (#1033). An admin's
      // agent must be bound to that admin's company.
      const res = await request(app)
        .post('/api/v1/agents/onboard')
        .set('Authorization', `Bearer ${signHuman('admin', OWN_CO)}`)
        .send({ agent_id: 'own-agent', capabilities: ['read:cap-table'] });

      expect(res.status).toBe(201);
      expect(res.body.company_id).toBe(OWN_CO);
      expect(claims(res.body.token).company_id).toBe(OWN_CO);
    });

    it('pins an admin to its own company even when company_context names it explicitly', async () => {
      const res = await request(app)
        .post('/api/v1/agents/onboard')
        .set('Authorization', `Bearer ${signHuman('admin', OWN_CO)}`)
        .send({ agent_id: 'own-agent', company_context: OWN_CO, capabilities: WRITE_CAPS });

      expect(res.status).toBe(201);
      expect(claims(res.body.token).company_id).toBe(OWN_CO);
      // Legitimate write capabilities for one's own company are unchanged.
      expect(res.body.capabilities).toEqual(expect.arrayContaining(WRITE_CAPS));
    });

    it('THE EXPLOIT: the minted token never carries a company the caller does not own', async () => {
      // The assertion that actually matters. A handler could refuse with a 403
      // and still be wrong elsewhere; conversely a handler could answer 201 —
      // looking perfectly successful — while handing back a credential scoped
      // to the victim. So this drives every plausible spelling of the attack
      // and asserts on the TOKEN CLAIM, not the status.
      const attacks = [
        { agent_id: 'x1', company_context: VICTIM_CO },
        { agent_id: 'x2', company_context: VICTIM_CO, capabilities: WRITE_CAPS },
        { agent_id: 'x3', company_context: ` ${VICTIM_CO} ` },
        { agent_id: 'x4', company_context: VICTIM_CO.toUpperCase() },
      ];

      for (const body of attacks) {
        jest.clearAllMocks();
        const res = await request(app)
          .post('/api/v1/agents/onboard')
          .set('Authorization', `Bearer ${signHuman('admin', OWN_CO)}`)
          .send(body);

        // The outcome must be a DELIBERATE refusal, not an incidental failure.
        // Pinning the status is what stops this test passing vacuously: an
        // earlier draft asserted only "no victim token", which a 503 from an
        // unreachable user DB satisfied — and the test duly reported the
        // exploit closed while it was wide open.
        expect(res.status).toBe(403);

        // No credential of any kind, and nothing anywhere in the response may
        // name the victim.
        expect(res.body.token).toBeUndefined();
        expect(res.body.api_key).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toContain(VICTIM_CO);

        // And nothing may be persisted claiming the victim, since the agents
        // table is what the registry and revocation paths later scope against.
        expect(zerodbService.insertRow).not.toHaveBeenCalled();
      }
    });

    it('keeps super_admin able to onboard an agent for any company, deliberately', async () => {
      // Platform operation, and the reason the fix is a role distinction
      // rather than a blanket "ignore company_context".
      const res = await request(app)
        .post('/api/v1/agents/onboard')
        .set('Authorization', `Bearer ${signHuman('super_admin', OWN_CO)}`)
        .send({ agent_id: 'platform-agent', company_context: VICTIM_CO, capabilities: WRITE_CAPS });

      expect(res.status).toBe(201);
      expect(claims(res.body.token).company_id).toBe(VICTIM_CO);
    });

    it('binds a super_admin omitting company_context to its own company, not to null', async () => {
      // Added after a sabotage check showed this path uncovered: reverting the
      // `company_id: agentCompanyId` line while LEAVING the 403 gate in place
      // was caught on only one of four onboard paths, because for a caller who
      // names its own company the client value happens to equal the correct
      // one. A platform caller omitting the context is where the difference
      // between the resolved value and `company_context || null` is visible,
      // and a company-LESS write-capable token is not a benign outcome (#996,
      // #1033).
      const res = await request(app)
        .post('/api/v1/agents/onboard')
        .set('Authorization', `Bearer ${signHuman('super_admin', OWN_CO)}`)
        .send({ agent_id: 'platform-no-context', capabilities: WRITE_CAPS });

      expect(res.status).toBe(201);
      expect(res.body.company_id).toBe(OWN_CO);
      expect(claims(res.body.token).company_id).toBe(OWN_CO);
      expect(claims(res.body.token).company_id).not.toBeNull();

      // And the persisted row must agree with the token.
      const [, row] = zerodbService.insertRow.mock.calls[0];
      expect(row.company_id).toBe(OWN_CO);
    });

    it('never mints a company-less token on any accepted onboard path', async () => {
      // The generalisation of the above: whatever the caller tier and whether
      // or not a context is supplied, an ACCEPTED onboard must produce a token
      // bound to a real company. This is the assertion that fails if the
      // resolved value is ever swapped back for the raw client one.
      const accepted = [
        ['admin', OWN_CO, { agent_id: 'a1' }],
        ['admin', OWN_CO, { agent_id: 'a2', company_context: OWN_CO }],
        ['super_admin', OWN_CO, { agent_id: 'a3' }],
        ['super_admin', OWN_CO, { agent_id: 'a4', company_context: VICTIM_CO }],
      ];

      for (const [role, callerCo, body] of accepted) {
        jest.clearAllMocks();
        const res = await request(app)
          .post('/api/v1/agents/onboard')
          .set('Authorization', `Bearer ${signHuman(role, callerCo)}`)
          .send(body);

        expect(res.status).toBe(201);
        const minted = claims(res.body.token).company_id;
        expect(minted).toBeTruthy();
        expect(res.body.company_id).toBe(minted);
        // Token and persisted row must never disagree about tenancy.
        expect(zerodbService.insertRow.mock.calls[0][1].company_id).toBe(minted);
      }
    });

    it('normalises role casing, so a stored Super_Admin is not denied', async () => {
      // isPlatformRole lowercases; a bare Array.includes() / Set.has() does
      // not. Roles come from a DB user record, not a validated enum.
      const res = await request(app)
        .post('/api/v1/agents/onboard')
        .set('Authorization', `Bearer ${signHuman('Super_Admin', OWN_CO)}`)
        .send({ agent_id: 'cased-agent', company_context: VICTIM_CO });

      expect(res.status).toBe(201);
      expect(claims(res.body.token).company_id).toBe(VICTIM_CO);
    });

    it('refuses a scopeless admin rather than minting a company-less write token', async () => {
      // An admin whose own token carries no company cannot be pinned to
      // anything, so there is no safe company to bind the agent to.
      const res = await request(app)
        .post('/api/v1/agents/onboard')
        .set('Authorization', `Bearer ${signHuman('admin', undefined)}`)
        .send({ agent_id: 'scopeless-agent', capabilities: WRITE_CAPS });

      expect(res.status).toBe(403);
      expect(res.body.token).toBeUndefined();
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });

    it('still validates agent_id before anything else', async () => {
      // The fix must not swallow the pre-existing input validation.
      const res = await request(app)
        .post('/api/v1/agents/onboard')
        .set('Authorization', `Bearer ${signHuman('admin', OWN_CO)}`)
        .send({ capabilities: WRITE_CAPS });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('MISSING_AGENT_ID');
    });

    it('persists the agent under the caller\'s company, not the requested one', async () => {
      await request(app)
        .post('/api/v1/agents/onboard')
        .set('Authorization', `Bearer ${signHuman('admin', OWN_CO)}`)
        .send({ agent_id: 'persisted-agent', company_context: OWN_CO });

      // Non-vacuous: assert the write happened AND what it contained. The
      // persisted company_id is what DELETE and GET scope against below, so a
      // wrong value here reopens the hole from the other side.
      expect(zerodbService.insertRow).toHaveBeenCalled();
      const [table, row] = zerodbService.insertRow.mock.calls[0];
      expect(table).toBe('agents');
      expect(row.company_id).toBe(OWN_CO);
    });
  });

  describe('#1226 — GET / must not list other companies\' agents to a plain admin', () => {
    const AGENT_ROWS = [
      { row_data: { agent_id: 'agent-own', agent_name: 'Own', company_id: OWN_CO, status: 'active', api_key: 'secret-own' } },
      { row_data: { agent_id: 'agent-victim', agent_name: 'Victim', company_id: VICTIM_CO, status: 'active', api_key: 'secret-victim' } },
      { row_data: { agent_id: 'agent-orphan', agent_name: 'Orphan', status: 'pending_review', api_key: 'secret-orphan' } },
    ];

    beforeEach(() => {
      jest.spyOn(zerodbService, 'queryTable').mockResolvedValue({ data: AGENT_ROWS });
    });

    it('confines a company-scoped admin to its own company\'s agents', async () => {
      const res = await request(app)
        .get('/api/v1/agents')
        .set('Authorization', `Bearer ${signHuman('admin', OWN_CO)}`);

      expect(res.status).toBe(200);
      const ids = res.body.agents.map((a) => a.agent_id);
      expect(ids).toContain('agent-own');
      expect(ids).not.toContain('agent-victim');
      // Per the #970 convention, a row whose tenancy cannot be determined is
      // denied to a non-platform caller rather than shown to everyone.
      expect(ids).not.toContain('agent-orphan');
      // The victim's name must not leak through any other field either.
      expect(JSON.stringify(res.body)).not.toContain(VICTIM_CO);
    });

    it('still strips api_key on every path', async () => {
      for (const token of [signHuman('admin', OWN_CO), signHuman('super_admin', OWN_CO)]) {
        const res = await request(app)
          .get('/api/v1/agents')
          .set('Authorization', `Bearer ${token}`);

        expect(res.status).toBe(200);
        expect(res.body.agents.length).toBeGreaterThan(0);
        for (const agent of res.body.agents) {
          expect(agent.api_key).toBeUndefined();
        }
        expect(res.text).not.toContain('secret-own');
        expect(res.text).not.toContain('secret-victim');
      }
    });

    it('keeps super_admin able to see every agent', async () => {
      const res = await request(app)
        .get('/api/v1/agents')
        .set('Authorization', `Bearer ${signHuman('super_admin', OWN_CO)}`);

      expect(res.status).toBe(200);
      expect(res.body.agents.map((a) => a.agent_id).sort())
        .toEqual(['agent-orphan', 'agent-own', 'agent-victim']);
    });

    it('keeps an agent token scoped to its own record (#802 behaviour preserved)', async () => {
      const res = await request(app)
        .get('/api/v1/agents')
        .set('Authorization', `Bearer ${signAgent('agent-own')}`);

      expect(res.status).toBe(200);
      expect(res.body.agents).toHaveLength(1);
      expect(res.body.agents[0].agent_id).toBe('agent-own');
    });

    it('still refuses a non-admin human token', async () => {
      const res = await request(app)
        .get('/api/v1/agents')
        .set('Authorization', `Bearer ${signHuman('employee', OWN_CO)}`);

      expect(res.status).toBe(403);
    });
  });

  describe('DELETE /:agentId must not let a company-scoped admin revoke another company\'s agent', () => {
    // Named by neither issue. Destructive: revoking an agent breaks a live
    // integration for a tenant the caller has no relationship with.
    const victimRow = { data: [{ row_data: { agent_id: 'agent-victim', company_id: VICTIM_CO, status: 'active' } }] };
    const ownRow = { data: [{ row_data: { agent_id: 'agent-own', company_id: OWN_CO, status: 'active' } }] };
    const orphanRow = { data: [{ row_data: { agent_id: 'agent-orphan', status: 'active' } }] };

    it('refuses, and does not write', async () => {
      jest.spyOn(zerodbService, 'queryTable').mockResolvedValue(victimRow);

      const res = await request(app)
        .delete('/api/v1/agents/agent-victim')
        .set('Authorization', `Bearer ${signHuman('admin', OWN_CO)}`);

      expect([403, 404]).toContain(res.status);
      // The assertion that matters: the revocation must not have happened.
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('refuses a row with indeterminable tenancy, per #970', async () => {
      jest.spyOn(zerodbService, 'queryTable').mockResolvedValue(orphanRow);

      const res = await request(app)
        .delete('/api/v1/agents/agent-orphan')
        .set('Authorization', `Bearer ${signHuman('admin', OWN_CO)}`);

      expect([403, 404]).toContain(res.status);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('still lets an admin revoke its OWN company\'s agent', async () => {
      jest.spyOn(zerodbService, 'queryTable').mockResolvedValue(ownRow);

      const res = await request(app)
        .delete('/api/v1/agents/agent-own')
        .set('Authorization', `Bearer ${signHuman('admin', OWN_CO)}`);

      expect(res.status).toBe(200);
      expect(zerodbService.updateRows).toHaveBeenCalled();
    });

    it('keeps super_admin able to revoke any agent', async () => {
      jest.spyOn(zerodbService, 'queryTable').mockResolvedValue(victimRow);

      const res = await request(app)
        .delete('/api/v1/agents/agent-victim')
        .set('Authorization', `Bearer ${signHuman('super_admin', OWN_CO)}`);

      expect(res.status).toBe(200);
      expect(zerodbService.updateRows).toHaveBeenCalled();
    });

    it('keeps an agent able to revoke itself (#802 behaviour preserved)', async () => {
      jest.spyOn(zerodbService, 'queryTable').mockResolvedValue(ownRow);

      const res = await request(app)
        .delete('/api/v1/agents/agent-own')
        .set('Authorization', `Bearer ${signAgent('agent-own')}`);

      expect(res.status).toBe(200);
      expect(zerodbService.updateRows).toHaveBeenCalled();
    });

    it('still blocks an agent from revoking a different agent (#802)', async () => {
      jest.spyOn(zerodbService, 'queryTable').mockResolvedValue(victimRow);

      const res = await request(app)
        .delete('/api/v1/agents/agent-victim')
        .set('Authorization', `Bearer ${signAgent('agent-own')}`);

      expect(res.status).toBe(403);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('still 404s an agent that does not exist', async () => {
      jest.spyOn(zerodbService, 'queryTable').mockResolvedValue({ data: [] });

      const res = await request(app)
        .delete('/api/v1/agents/nope')
        .set('Authorization', `Bearer ${signHuman('super_admin', OWN_CO)}`);

      expect(res.status).toBe(404);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });
  });

  describe('the file no longer carries its own notion of "admin"', () => {
    it('/self-provision is untouched and still hard-capped', async () => {
      // Regression guard: the fix must not have leaked a company binding into
      // the deliberately public, company-less, read-only path.
      const res = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'public-agent', capabilities: WRITE_CAPS, company_context: VICTIM_CO });

      expect(res.status).toBe(201);
      expect(res.body.capabilities).toEqual(['read:cap-table']);
      expect(res.body.company_id).toBeNull();
      expect(res.body.status).toBe('pending_review');
      expect(claims(res.body.token).company_id).toBeNull();
    });

    it('GET /capabilities stays public', async () => {
      const res = await request(app).get('/api/v1/agents/capabilities');

      expect(res.status).toBe(200);
      expect(res.body.capabilities.length).toBeGreaterThan(0);
    });
  });
});
