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

  it('allows an admin-tier human token to see every agent', async () => {
    const token = signAdminToken();

    const res = await request(app)
      .get('/api/v1/agents')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.agents.map((a) => a.agent_id).sort()).toEqual(
      ['agent-mine', 'agent-other'].sort()
    );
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

  it('allows an admin-tier human token to revoke any agent', async () => {
    const token = signAdminToken();

    const res = await request(app)
      .delete('/api/v1/agents/agent-other')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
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
