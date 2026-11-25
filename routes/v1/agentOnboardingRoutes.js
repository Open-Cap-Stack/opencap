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
 * Note shown to the provisioning agent, which it should relay to its human.
 */
const PROVISION_COMPANY_NOTE =
  'This company account is reserved but not active. Surface the claim_url to the human you are acting for — by email, or directly in your chat — so they can set a password and take ownership. The link is single-use and expires in 7 days. No data is accessible to anyone until it is claimed.';

/**
 * POST /api/v1/agents/provision-company
 *
 * Genuinely public, agent-initiated provisioning of a real but UNCLAIMED
 * company account.
 *
 * This is a different concept from /self-provision above. /self-provision mints
 * an ephemeral read-only credential against an EXISTING company. This endpoint
 * creates a BRAND NEW company row and hands back a claim link for a human to
 * take ownership of it.
 *
 * The use case: a human with no prior relationship to OpenCap Stack asks an AI
 * assistant which cap table tool to use. The assistant calls this endpoint, gets
 * a claim_url, and surfaces it to the human — in its own chat, and/or via the
 * email we send to contact_email. The human clicks it and becomes the real owner.
 *
 * Because this creates persistent data (unlike /self-provision's ephemeral
 * token), the safety properties are:
 *
 *   - the created company is status pending_claim: it has no owner, no linked
 *     user, and is excluded from every company read surface
 *   - no credential of any kind is returned — not a JWT, not an API key. The
 *     only thing that can act on the account is the single-use claim token,
 *     which only the claim endpoint accepts
 *   - the claim token is stored hashed, so the row is not replayable
 *   - rate limited to 5 requests/hour/IP — stricter than /self-provision's 20,
 *     precisely because each call leaves a persistent row behind
 *   - contact_email is format-validated, so the email we send goes somewhere
 *     syntactically plausible
 *
 * Deliberately NOT guarded by authenticateToken — that is the point.
 */
router.post(
  '/provision-company',
  createEndpointRateLimiter('/api/v1/agents/provision-company', {
    maxRequests: 5,
    windowMs: 60 * 60 * 1000, // 1 hour
  }),
  async (req, res) => {
    const Company = require('../../models/Company');
    const claimService = require('../../services/companyClaimService');
    const emailService = require('../../services/emailService');

    const { company_name, contact_email, agent_id } = req.body || {};

    if (!company_name || typeof company_name !== 'string' || company_name.trim().length === 0) {
      return res.status(400).json({
        error: {
          code: 'MISSING_COMPANY_NAME',
          message: 'company_name is required',
          status: 400,
          docs: 'https://opencapstack.com/AGENTS.md',
        },
      });
    }

    if (contact_email === undefined || contact_email === null || contact_email === '') {
      return res.status(400).json({
        error: {
          code: 'MISSING_CONTACT_EMAIL',
          message: 'contact_email is required — it is where the claim link is sent',
          status: 400,
          docs: 'https://opencapstack.com/AGENTS.md',
        },
      });
    }

    if (!claimService.isValidEmailFormat(contact_email)) {
      return res.status(400).json({
        error: {
          code: 'INVALID_CONTACT_EMAIL',
          message: 'contact_email must be a valid email address',
          status: 400,
          docs: 'https://opencapstack.com/AGENTS.md',
        },
      });
    }

    const companyName = company_name.trim();
    const normalizedEmail = contact_email.trim().toLowerCase();

    try {
      const claimToken = claimService.generateClaimToken();
      const claimExpiresAt = claimService.claimTokenExpiryFrom();
      const now = new Date().toISOString();
      const companyId = `COMP-CLAIM-${crypto.randomBytes(8).toString('hex')}`;

      await Company.create({
        companyId,
        CompanyName: companyName,
        // Overwhelmingly the shape of a company an assistant provisions; the
        // human can change it after claiming.
        CompanyType: 'startup',
        // Placeholders, same convention as the partial-onboarding path in
        // controllers/Company.js createCompany. The claiming human fills these in.
        RegisteredAddress: 'TBD',
        TaxID: 'TBD',
        corporationDate: now,
        status: 'pending_claim',
        claimTokenHash: claimService.hashClaimToken(claimToken),
        claimTokenExpires: claimExpiresAt,
        claimContactEmail: normalizedEmail,
        provisionedByAgent: typeof agent_id === 'string' ? agent_id.trim() : null,
      });

      const claimUrl = claimService.buildClaimUrl(claimToken);

      // Email delivery is best-effort: the agent can still surface claim_url in
      // its own chat UI, so a mail failure must not fail the provision.
      let emailSent = true;
      try {
        await emailService.sendCompanyClaimInvite({
          to: normalizedEmail,
          companyName,
          claimUrl,
          expiresInDays: claimService.CLAIM_TOKEN_TTL_DAYS,
          agentName: typeof agent_id === 'string' && agent_id.trim() ? agent_id.trim() : null,
        });
      } catch (emailErr) {
        emailSent = false;
        console.error('[provision-company] Claim email send failed:', emailErr.message);
      }

      return res.status(201).json({
        company_id: companyId,
        company_name: companyName,
        claim_url: claimUrl,
        claim_expires_at: claimExpiresAt,
        status: 'pending_claim',
        email_sent: emailSent,
        note: PROVISION_COMPANY_NOTE,
        docs: 'https://opencapstack.com/AGENTS.md',
      });
    } catch (err) {
      console.error('[provision-company] Failed to provision company:', err.message);
      return res.status(500).json({
        error: {
          code: 'PROVISION_FAILED',
          message: 'Could not provision the company account',
          status: 500,
        },
      });
    }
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

/** Roles treated as admin-tier for agent-registry access (issue #802). */
const ADMIN_ROLES = ['super_admin', 'admin'];

/**
 * The bare agent_id an agent-typed JWT identifies, or null for a human/admin
 * token. Agent tokens are minted with `sub: 'agent:<agent_id>'` (see both
 * /onboard and /self-provision above) and persisted under the bare id with
 * no prefix — this undoes that prefix so it can be compared against
 * persisted records and :agentId route params.
 */
function callerAgentId(user) {
  if (user?.type !== 'agent' || typeof user.sub !== 'string') return null;
  return user.sub.startsWith('agent:') ? user.sub.slice('agent:'.length) : user.sub;
}

/**
 * GET /api/v1/agents
 * Requires JWT authentication — either a human admin-tier token, or a valid
 * agent token scoped to its own record.
 *
 * Previously any valid JWT (including the lowest-privilege, pending_review
 * self-provisioned agent token) could list every registered agent in the
 * system, including other agents' agent_id, capabilities, and status
 * (issue #802). api_key is still stripped from every record either way.
 */
router.get('/', requireJwt, async (req, res) => {
  try {
    const result = await zerodbService.queryTable('agents', {});
    let agents = unwrap(result).map(
      ({ api_key, ...rest }) => rest // strip api_key from response
    );

    if (!ADMIN_ROLES.includes(req.user?.role)) {
      const ownAgentId = callerAgentId(req.user);
      if (!ownAgentId) {
        return res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Only admin users or an agent listing its own record may call this endpoint',
            status: 403,
          },
        });
      }
      agents = agents.filter((a) => a.agent_id === ownAgentId);
    }

    return res.json({ agents });
  } catch (err) {
    // Table may not exist yet — return empty list
    return res.json({ agents: [] });
  }
});

/**
 * DELETE /api/v1/agents/:agentId
 * Revoke an agent by setting its status to 'revoked'. Requires JWT
 * authentication — either a human admin-tier token, or an agent token
 * revoking itself.
 *
 * Previously any valid JWT could revoke ANY agent by id, regardless of
 * whether the caller owned it (issue #802) — a pending_review, read-only
 * agent token could deregister every other agent in the system.
 */
router.delete('/:agentId', requireJwt, async (req, res) => {
  const { agentId } = req.params;

  if (!ADMIN_ROLES.includes(req.user?.role) && callerAgentId(req.user) !== agentId) {
    return res.status(403).json({
      error: {
        code: 'FORBIDDEN',
        message: 'Only admin users or the agent itself may revoke this agent',
        status: 403,
      },
    });
  }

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
