const express = require('express');
const router = express.Router();
const { createEndpointRateLimiter } = require('../../middleware/rateLimiter');
const { authenticateToken } = require('../../middleware/authMiddleware');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const zerodbService = require('../../services/zerodbService');

/**
 * Unwrap ZeroDB response into a plain array of row objects.
 */
function unwrap(result) {
  const raw = result.data || result.rows || result || [];
  if (!Array.isArray(raw)) return [];
  return raw.map(item =>
    item.row_data ? { ...item.row_data, id: item.row_data.id || item.row_id } : item
  );
}

/**
 * JWT authentication middleware for agent management endpoints.
 */
function requireJwt(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid Authorization header', status: 401 } });
  }
  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token', status: 401 } });
  }
}

/**
 * Persist an agent record to ZeroDB. Creates the agents table if it does not exist.
 */
async function persistAgent(agentRecord) {
  try {
    await zerodbService.insertRow('agents', agentRecord);
  } catch (insertErr) {
    // Table may not exist yet — create it and retry once
    try {
      await zerodbService.createTable('agents', {
        columns: [
          { name: 'agent_id', type: 'string' },
          { name: 'agent_name', type: 'string' },
          { name: 'capabilities', type: 'json' },
          { name: 'company_id', type: 'string' },
          { name: 'api_key', type: 'string' },
          { name: 'created_at', type: 'string' },
          { name: 'status', type: 'string' },
        ],
      });
      await zerodbService.insertRow('agents', agentRecord);
    } catch (retryErr) {
      console.error('Failed to persist agent record to ZeroDB:', retryErr.message);
    }
  }
}

const VALID_CAPABILITIES = [
  'read:cap-table',
  'write:stakeholders',
  'write:equity',
  'read:financials',
  'write:documents',
  'read:analytics',
];

/**
 * POST /api/v1/agents/onboard
 * Zero-human-step agent self-registration.
 * Agents POST their agent_id and requested capabilities, receive a JWT immediately.
 * No email verification, no CAPTCHA, no human in the loop.
 */
router.post(
  '/onboard',
  authenticateToken,
  createEndpointRateLimiter('/api/v1/agents/onboard'),
  (req, res) => {
    const allowedRoles = ['super_admin', 'admin'];
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: 'Only admin users can onboard agents',
          status: 403,
        },
      });
    }

    const { agent_id, agent_name, capabilities = [], company_context } = req.body;

    if (!agent_id || typeof agent_id !== 'string' || agent_id.trim().length === 0) {
      return res.status(400).json({
        error: {
          code: 'MISSING_AGENT_ID',
          message: 'agent_id is required',
          status: 400,
          docs: 'https://opencapstack.com/AGENTS.md',
        },
      });
    }

    // Validate requested capabilities — silently drop unknown ones
    const grantedCapabilities = capabilities.filter((c) =>
      VALID_CAPABILITIES.includes(c)
    );
    // Default to read-only if none requested
    if (grantedCapabilities.length === 0) {
      grantedCapabilities.push('read:cap-table');
    }

    const now = Math.floor(Date.now() / 1000);
    const expiresIn = 60 * 60 * 24 * 365; // 1 year

    const payload = {
      sub: `agent:${agent_id.trim()}`,
      name: agent_name || agent_id,
      type: 'agent',
      capabilities: grantedCapabilities,
      company_id: company_context || null,
      iat: now,
    };

    if (!process.env.JWT_SECRET) {
      return res.status(500).json({
        error: {
          code: 'CONFIGURATION_ERROR',
          message: 'Server is not properly configured',
          status: 500,
        },
      });
    }

    const token = jwt.sign(payload, process.env.JWT_SECRET, {
      expiresIn,
    });

    // Generate a long-lived API key (ocs_ prefix, 32 random hex bytes)
    const apiKey = `ocs_${crypto.randomBytes(32).toString('hex')}`;

    // Persist agent record to ZeroDB (best-effort, do not block response on failure)
    persistAgent({
      agent_id: agent_id.trim(),
      agent_name: agent_name || agent_id,
      capabilities: grantedCapabilities,
      company_id: company_context || null,
      api_key: apiKey,
      created_at: new Date().toISOString(),
      status: 'active',
    }).catch((err) => {
      console.error('Background agent persistence failed:', err.message);
    });

    return res.status(201).json({
      token,
      api_key: apiKey,
      company_id: company_context || null,
      capabilities: grantedCapabilities,
      provisioned_at: new Date().toISOString(),
      expires_at: new Date((now + expiresIn) * 1000).toISOString(),
      docs: 'https://opencapstack.com/AGENTS.md',
    });
  }
);

/**
 * The single capability a self-provisioned agent may ever receive.
 * Hard-capped: whatever the request body asks for is ignored.
 */
const SELF_PROVISION_CAPABILITY = 'read:cap-table';

/** Self-provisioned token lifetime: 1 hour (vs /onboard's 1 year). */
const SELF_PROVISION_EXPIRES_IN = 60 * 60;

/** Exact upgrade-path note required by the AR-PROV spec. */
const SELF_PROVISION_NOTE =
  'This credential is read-only and pending review. For write access or an extended token, an admin must approve via POST /api/v1/agents/onboard.';

/**
 * POST /api/v1/agents/self-provision
 *
 * Genuinely public, read-only agent self-provisioning (AR-PROV).
 *
 * Unlike /onboard — which requires an already-authenticated admin JWT — this
 * endpoint is callable by an agent with zero prior relationship to the company.
 * The safety properties that make unauthenticated access acceptable are:
 *
 *   - capability hard-capped to read:cap-table, so it can never mint write
 *     access to cap-table or financial data, whatever the body requests
 *   - 1 hour token lifetime, so a leaked credential has a small window
 *   - issued in status 'pending_review', enforced downstream by
 *     hasAgentCapability() in middleware/rbacMiddleware.js
 *   - no company scope — company_id is always null
 *   - ocs_pending_ api key prefix, so a limited credential is visually
 *     distinguishable from a full-trust one wherever it is logged
 *   - rate limited to 20 requests/hour/IP, in a bucket independent of
 *     /onboard's admin-tier limits
 *
 * Deliberately NOT guarded by authenticateToken — that is the point.
 */
router.post(
  '/self-provision',
  createEndpointRateLimiter('/api/v1/agents/self-provision', {
    maxRequests: 20,
    windowMs: 60 * 60 * 1000, // 1 hour
  }),
  (req, res) => {
    const { agent_id, agent_name } = req.body || {};

    if (!agent_id || typeof agent_id !== 'string' || agent_id.trim().length === 0) {
      return res.status(400).json({
        error: {
          code: 'MISSING_AGENT_ID',
          message: 'agent_id is required',
          status: 400,
          docs: 'https://opencapstack.com/AGENTS.md',
        },
      });
    }

    if (!process.env.JWT_SECRET) {
      return res.status(500).json({
        error: {
          code: 'CONFIGURATION_ERROR',
          message: 'Server is not properly configured',
          status: 500,
        },
      });
    }

    const trimmedAgentId = agent_id.trim();

    // Hard cap. req.body.capabilities is intentionally never read: a
    // self-provisioned agent gets read:cap-table and nothing else.
    const grantedCapabilities = [SELF_PROVISION_CAPABILITY];

    const now = Math.floor(Date.now() / 1000);

    const payload = {
      sub: `agent:${trimmedAgentId}`,
      name: agent_name || trimmedAgentId,
      type: 'agent',
      capabilities: grantedCapabilities,
      status: 'pending_review',
      // Never scoped to a company — company_context in the body is ignored.
      company_id: null,
      iat: now,
    };

    const token = jwt.sign(payload, process.env.JWT_SECRET, {
      expiresIn: SELF_PROVISION_EXPIRES_IN,
    });

    // Pending-review API key: ocs_pending_ prefix + 32 random hex bytes.
    const apiKey = `ocs_pending_${crypto.randomBytes(32).toString('hex')}`;

    const provisionedAt = new Date();

    // Persist agent record to ZeroDB (best-effort, do not block the response)
    persistAgent({
      agent_id: trimmedAgentId,
      agent_name: agent_name || trimmedAgentId,
      capabilities: grantedCapabilities,
      company_id: null,
      api_key: apiKey,
      created_at: provisionedAt.toISOString(),
      status: 'pending_review',
    }).catch((err) => {
      console.error('Background agent persistence failed:', err.message);
    });

    return res.status(201).json({
      token,
      api_key: apiKey,
      status: 'pending_review',
      capabilities: grantedCapabilities,
      company_id: null,
      provisioned_at: provisionedAt.toISOString(),
      expires_at: new Date((now + SELF_PROVISION_EXPIRES_IN) * 1000).toISOString(),
      note: SELF_PROVISION_NOTE,
      docs: 'https://opencapstack.com/AGENTS.md',
    });
  }
);

/**
 * GET /api/v1/agents/capabilities
 * List available capability scopes — no auth required.
 */
router.get('/capabilities', (req, res) => {
  res.json({
    capabilities: VALID_CAPABILITIES.map((cap) => ({
      scope: cap,
      description: {
        'read:cap-table': 'Read stakeholders, share classes, equity plans, securities',
        'write:stakeholders': 'Create and update stakeholder records',
        'write:equity': 'Issue grants, update vesting schedules, manage equity',
        'read:financials': 'Access valuations, financial reports, analytics',
        'write:documents': 'Upload and manage documents',
        'read:analytics': 'Access reporting, analytics, and dashboards',
      }[cap],
    })),
  });
});

/**
 * GET /api/v1/agents
 * List all registered agents. Requires JWT authentication.
 * The api_key field is stripped from each record before returning.
 */
router.get('/', requireJwt, async (req, res) => {
  try {
    const result = await zerodbService.queryTable('agents', {});
    const agents = unwrap(result).map(
      ({ api_key, ...rest }) => rest // strip api_key from response
    );
    return res.json({ agents });
  } catch (err) {
    // Table may not exist yet — return empty list
    return res.json({ agents: [] });
  }
});

/**
 * DELETE /api/v1/agents/:agentId
 * Revoke an agent by setting its status to 'revoked'. Requires JWT authentication.
 */
router.delete('/:agentId', requireJwt, async (req, res) => {
  const { agentId } = req.params;
  try {
    // Look up the agent first to confirm it exists
    const result = await zerodbService.queryTable('agents', {
      filter: { agent_id: agentId },
      limit: 1,
    });
    const agents = unwrap(result);
    if (agents.length === 0) {
      return res.status(404).json({
        error: { code: 'AGENT_NOT_FOUND', message: `Agent ${agentId} not found`, status: 404 },
      });
    }

    await zerodbService.updateRows('agents', {
      filter: { agent_id: agentId },
      update: { status: 'revoked' },
    });

    return res.json({ message: 'Agent revoked' });
  } catch (err) {
    // If table doesn't exist, agent can't exist either
    return res.status(404).json({
      error: { code: 'AGENT_NOT_FOUND', message: `Agent ${agentId} not found`, status: 404 },
    });
  }
});

module.exports = router;
