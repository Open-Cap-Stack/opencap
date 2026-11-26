/**
 * GET /api/v1/agents and DELETE /api/v1/agents/:agentId — ownership scoping
 * (issue #802).
 *
 * Previously requireJwt only checked that a JWT was validly signed —
 * nothing about who it belonged to. A freshly self-provisioned,
 * lowest-privilege, read-only agent token could list every registered
 * agent in the system and revoke any of them by id. This exercises the
 * real agentOnboardingRoutes router end to end.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-agent-registry-ownership';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const zerodbService = require('../../../../services/zerodbService');
const agentOnboardingRoutes = require('../../../../routes/v1/agentOnboardingRoutes');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/agents', agentOnboardingRoutes);
  return app;
}

function signAgentToken(agentId, overrides = {}) {
  return jwt.sign(
    {
      sub: `agent:${agentId}`,
      name: agentId,
      type: 'agent',
      capabilities: ['read:cap-table'],
      status: 'pending_review',
      company_id: null,
      ...overrides,
    },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );
}

function signAdminToken(overrides = {}) {
  return jwt.sign(
    { sub: 'user:admin-1', role: 'admin', ...overrides },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );
}

/**
 * Issue #1226: a PLATFORM token. The two assertions below that used to expect
 * `role: 'admin'` to reach every tenant's agents were encoding the #1226 bug —
 * written for #802, before #1007/#1008 confined `admin` to its own company.
 * The cross-tenant reach they were asserting is real and intended, but it
 * belongs to `super_admin`, so those cases now use this token and the `admin`
 * cases assert confinement instead.
 */
function signSuperAdminToken(overrides = {}) {
  return jwt.sign(
    { sub: 'user:super-1', role: 'super_admin', ...overrides },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );
}

const ALL_AGENTS = [
  { row_data: { agent_id: 'agent-mine', agent_name: 'Mine', capabilities: ['read:cap-table'], status: 'pending_review', api_key: 'secret-mine' } },
  { row_data: { agent_id: 'agent-other', agent_name: 'Other', capabilities: ['read:cap-table'], status: 'active', api_key: 'secret-other' } },
];

describe('GET /api/v1/agents — ownership scoping', () => {
  let app;

  beforeEach(() => {
    app = buildApp();
    jest.spyOn(zerodbService, 'queryTable').mockResolvedValue({ data: ALL_AGENTS });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('scopes an agent token to only its own record', async () => {
    const token = signAgentToken('agent-mine');

    const res = await request(app)
      .get('/api/v1/agents')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.agents).toHaveLength(1);
    expect(res.body.agents[0].agent_id).toBe('agent-mine');
    // api_key must never be present regardless of path
    expect(res.body.agents[0].api_key).toBeUndefined();
  });

  it('does not let an agent token see a record it does not own', async () => {
    const token = signAgentToken('agent-mine');

    const res = await request(app)
      .get('/api/v1/agents')
      .set('Authorization', `Bearer ${token}`);

    const ids = res.body.agents.map((a) => a.agent_id);
    expect(ids).not.toContain('agent-other');
  });

  it('allows a PLATFORM token to see every agent', async () => {
    // Issue #1226: was `signAdminToken()`. Cross-tenant reach is intended here,
    // but it is super_admin's, not a company-scoped admin's.
    const token = signSuperAdminToken();

    const res = await request(app)
      .get('/api/v1/agents')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.agents.map((a) => a.agent_id).sort()).toEqual(
      ['agent-mine', 'agent-other'].sort()
    );
  });

  it('confines a company-scoped admin, rather than showing it every agent (#1226)', async () => {
    // These fixture rows carry no company_id at all, so per the #970 rule a
    // non-platform caller is shown none of them: tenancy that cannot be
    // determined under any known field is denied, not granted to everyone.
    // That is the correct outcome for pre-#1218 rows, which were persisted
    // before /onboard pinned a company.
    const token = signAdminToken({ companyId: 'some-company' });

    const res = await request(app)
      .get('/api/v1/agents')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.agents).toEqual([]);
  });

  it('shows a company-scoped admin its OWN company\'s agents', async () => {
    // The companion to the above: confinement must not mean "sees nothing".
    jest.spyOn(zerodbService, 'queryTable').mockResolvedValue({
      data: [
        { row_data: { agent_id: 'agent-ours', company_id: 'co-a', status: 'active', api_key: 'k1' } },
        { row_data: { agent_id: 'agent-theirs', company_id: 'co-b', status: 'active', api_key: 'k2' } },
      ],
    });
    const token = signAdminToken({ companyId: 'co-a' });

    const res = await request(app)
      .get('/api/v1/agents')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.agents.map((a) => a.agent_id)).toEqual(['agent-ours']);
  });

  it('rejects a human token with no admin-tier role', async () => {
    const token = jwt.sign({ sub: 'user:1', role: 'employee' }, process.env.JWT_SECRET, { expiresIn: '1h' });

    const res = await request(app)
      .get('/api/v1/agents')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
  });
});

describe('DELETE /api/v1/agents/:agentId — ownership scoping', () => {
  let app;

  beforeEach(() => {
    app = buildApp();
    jest.spyOn(zerodbService, 'queryTable').mockResolvedValue({
      data: [{ row_data: { agent_id: 'agent-other', agent_name: 'Other', capabilities: ['read:cap-table'], status: 'active' } }],
    });
    jest.spyOn(zerodbService, 'updateRows').mockResolvedValue({ success: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lets an agent token revoke itself', async () => {
    const token = signAgentToken('agent-other');

    const res = await request(app)
      .delete('/api/v1/agents/agent-other')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(zerodbService.updateRows).toHaveBeenCalled();
  });

  it('blocks an agent token from revoking a DIFFERENT agent (the real #802 exploit)', async () => {
    const token = signAgentToken('agent-mine');

    const res = await request(app)
      .delete('/api/v1/agents/agent-other')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('allows a PLATFORM token to revoke any agent', async () => {
    // Issue #1226: was `signAdminToken()`. Revoking another company's agent is
    // a destructive cross-tenant action, so it is super_admin's alone.
    const token = signSuperAdminToken();

    const res = await request(app)
      .delete('/api/v1/agents/agent-other')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(zerodbService.updateRows).toHaveBeenCalled();
  });

  it('blocks a company-scoped admin from revoking an agent it does not own (#1226)', async () => {
    // The beforeEach fixture row has no company_id, so a company-scoped admin
    // is denied under the #970 rule. 404 rather than 403 so this endpoint
    // cannot be used to probe which agent ids exist on other tenants.
    const token = signAdminToken({ companyId: 'some-company' });

    const res = await request(app)
      .delete('/api/v1/agents/agent-other')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
    // The assertion that matters: the revocation did not happen.
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('still lets a company-scoped admin revoke its OWN company\'s agent', async () => {
    jest.spyOn(zerodbService, 'queryTable').mockResolvedValue({
      data: [{ row_data: { agent_id: 'agent-ours', company_id: 'co-a', status: 'active' } }],
    });
    const token = signAdminToken({ companyId: 'co-a' });

    const res = await request(app)
      .delete('/api/v1/agents/agent-ours')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(zerodbService.updateRows).toHaveBeenCalled();
  });

  it('blocks a human token with no admin-tier role', async () => {
    const token = jwt.sign({ sub: 'user:1', role: 'employee' }, process.env.JWT_SECRET, { expiresIn: '1h' });

    const res = await request(app)
      .delete('/api/v1/agents/agent-other')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });
});
