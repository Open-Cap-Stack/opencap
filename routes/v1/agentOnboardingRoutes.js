const express = require('express');
const router = express.Router();
const { createEndpointRateLimiter } = require('../../middleware/rateLimiter');
const { authenticateToken } = require('../../middleware/authMiddleware');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const zerodbService = require('../../services/zerodbService');
const { isPlatformRole, resourceCompanyId } = require('../../middleware/companyScope');

const { unwrapRows } = require('../../services/zerodbRowUnwrap');
/**
 * Issues #1218/#1226: this file used to decide role tiers with its own literals
 * — `allowedRoles = ['super_admin','admin']` in the onboard handler and a
 * separate `ADMIN_ROLES = ['super_admin','admin']` further down — both written
 * before #1007/#1008 established that `admin` is an ordinary PER-COMPANY role
 * and only `super_admin` crosses company boundaries.
 *
 * Three handlers treated `admin` as platform-wide as a result:
 *
 *   POST /onboard      (#1218) wrote the body's `company_context` into the
 *                      minted token's `company_id` with no ownership check
 *   GET  /             (#1226) skipped its per-agent filter for any `admin`
 *   DELETE /:agentId   (found while fixing the above) let any `admin` revoke
 *                      any company's agent — destructive, not just a read leak
 *
 * All three now go through `isPlatformRole`, which is the single corrected
 * definition and which normalises casing — a bare `Array.includes('Super_Admin')`
 * silently denied a legitimately-privileged caller, since roles come from a DB
 * user record rather than a validated enum.
 *
 * WHY #1218 WAS THE SEVERE ONE. middleware/authMiddleware.js:207 maps an
 * agent token's `company_id` claim straight onto `req.user.companyId`:
 *
 *     companyId: decoded.company_id || null,
 *
 * and `req.user.companyId` is the field every tenancy check in the codebase
 * compares against. A forged `company_context` therefore did not merely
 * mislabel the credential — it conferred genuine membership of the target
 * company for a year, with whatever write capabilities were requested
 * (`/onboard` has no capability cap, unlike `/self-provision`).
 */

/**
 * The company an agent minted by this caller may be bound to.
 *
 * A platform role may name any company — that is a deliberate platform
 * operation and the reason this is a role distinction rather than a blanket
 * "ignore company_context". Everyone else is pinned to their own company,
 * whatever the body asked for.
 *
 * Returns null when the caller has no company of their own to pin to, which
 * must be refused rather than defaulted: per #996 a null tenancy is not "no
 * access", it pools unscoped callers together, and per #1033 an undefined
 * filter value serialises away and matches every tenant. A company-less
 * write-capable agent token is the worst available outcome, not the safe one.
 *
 * @returns {{ companyId: string }|{ error: string }}
 */
function resolveAgentCompany(req, requestedCompanyContext) {
  if (isPlatformRole(req.user?.role)) {
    // A platform caller may omit the context, in which case fall back to their
    // own company rather than minting a company-less token.
    const resolved = requestedCompanyContext || req.user?.companyId || null;
    return resolved ? { companyId: resolved } : { error: 'NO_COMPANY_CONTEXT' };
  }

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    return { error: 'NO_COMPANY_SCOPE' };
  }

  // A context naming someone else is refused outright rather than silently
  // rewritten. Silently rewriting would hand back a 201 with a company_id the
  // caller did not ask for, which reads as success and hides the attempt from
  // any log that only records status codes.
  if (requestedCompanyContext && String(requestedCompanyContext) !== String(callerCompanyId)) {
    return { error: 'FOREIGN_COMPANY_CONTEXT' };
  }

  return { companyId: callerCompanyId };
}

/**
 * Whether `user` may act on `agentRecord`, for the registry read and the
 * revocation write.
 *
 * Uses `resourceCompanyId` so the row's tenancy is read through the shared
 * #970 alias list rather than a hand-written `.company_id` lookup, and denies
 * a row whose tenancy cannot be determined under ANY known field — the #970
 * rule. Agent rows written before `/onboard` pinned a company carry no
 * tenancy, and those must not be universally readable and revocable; a
 * platform role remains the escape hatch for recovering them.
 */
function mayActOnAgent(user, agentRecord) {
  if (isPlatformRole(user?.role)) return true;

  const owner = resourceCompanyId(agentRecord);
  if (!owner) return false;

  return String(owner) === String(user?.companyId || '');
}

/**
 * Unwrap ZeroDB response into a plain array of row objects.
 */
/**
 * Issue #1451: delegates to the shared helper so #1082's non-enumerable
 * `queryFailed` marker survives the transformation. The hand-rolled `.map(...)`
 * this replaces built a NEW array, which dropped the marker — so a missing or
 * misnamed table read as "no rows" instead of as a failed query.
 *
 * `preferRowDataId: true` because the original was `row_data.id || row_id` —
 * it PREFERS the application-level id, the opposite of most sites. Pinned by an
 * equivalence test; the default preference would silently change `id` here.
 */
function unwrap(result) {
  return unwrapRows(result, 'agent_onboarding', { idFields: ['id'], preferRowDataId: true });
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
    // Issues #1218/#1226: normalise casing rather than comparing raw strings —
    // roles arrive from a DB user record, so a stored 'Admin' would previously
    // have been refused here.
    const callerRole = String(req.user?.role || '').toLowerCase();
    const allowedRoles = ['super_admin', 'superadmin', 'admin'];
    if (!req.user || !allowedRoles.includes(callerRole)) {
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

    // Issue #1218: resolve the company BEFORE minting anything. The token is
    // the payload here — there is no "refuse after the fact", because a signed
    // JWT handed to the caller cannot be recalled for its full year of life.
    const resolved = resolveAgentCompany(req, company_context);
    if (resolved.error) {
      return res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message:
            resolved.error === 'FOREIGN_COMPANY_CONTEXT'
              ? 'company_context must be your own company'
              : 'A company scope is required to onboard an agent',
          status: 403,
        },
      });
    }
    const agentCompanyId = resolved.companyId;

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
      // Issue #1218: was `company_context || null` — the client's value,
      // unchecked. Now the server-resolved company, which for a non-platform
      // caller is always their own.
      company_id: agentCompanyId,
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
      // Issue #1218: the persisted row is what GET / and DELETE /:agentId
      // scope against below, so it must carry the resolved company too — a
      // company-less row there would reopen the hole from the other side.
      company_id: agentCompanyId,
      api_key: apiKey,
      created_at: new Date().toISOString(),
      status: 'active',
    }).catch((err) => {
      console.error('Background agent persistence failed:', err.message);
    });

    return res.status(201).json({
      token,
      api_key: apiKey,
      company_id: agentCompanyId,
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

/**
 * Issue #1226: the local `ADMIN_ROLES = ['super_admin','admin']` literal that
 * used to live here is gone. It was written for #802 — before #1007/#1008 —
 * and treating `admin` as platform-wide was exactly the #984 local-reimplementation
 * drift: a private copy of a definition that did not inherit the correction
 * made to the shared one. Role tier now comes from `isPlatformRole` and row
 * tenancy from `mayActOnAgent`, both defined once at the top of this file.
 */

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

    if (!isPlatformRole(req.user?.role)) {
      const ownAgentId = callerAgentId(req.user);

      if (ownAgentId) {
        // An agent token sees only its own record. Unchanged from #802.
        agents = agents.filter((a) => a.agent_id === ownAgentId);
      } else if (String(req.user?.role || '').toLowerCase() === 'admin') {
        // Issue #1226: a company-tier admin previously skipped this filter
        // entirely and received every tenant's agents. It now sees its own
        // company's agents — the useful, non-leaking version of the capability
        // #802 intended to grant.
        //
        // Deliberately `admin` ONLY, not "any caller with a companyId". `admin`
        // is the single role the pre-fix code already admitted here, so
        // narrowing its reach from platform-wide to own-company is purely a
        // restriction. Extending agent enumeration to founder/accountant/
        // manager — who fall through to the 403 below exactly as before —
        // would be a new grant and a separate product decision, not part of
        // closing this leak.
        agents = agents.filter((a) => mayActOnAgent(req.user, a));
      } else {
        return res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Only admin users or an agent listing its own record may call this endpoint',
            status: 403,
          },
        });
      }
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

  // Issue #1226 (and the instance neither filed issue named): the role gate
  // runs first and is unchanged in who it admits — a platform role, an `admin`,
  // or the agent revoking itself. What changed is that an `admin` is no longer
  // finished here: the COMPANY check below runs against the fetched row.
  const isSelfRevocation = callerAgentId(req.user) === agentId;
  const isCompanyAdmin = String(req.user?.role || '').toLowerCase() === 'admin';

  if (!isPlatformRole(req.user?.role) && !isCompanyAdmin && !isSelfRevocation) {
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

    // The tenancy check has to come AFTER the fetch, because the row is where
    // the agent's company lives — there is no company in the URL to check
    // against beforehand. A self-revoking agent is exempt: #802 established
    // that an agent may always revoke itself, and its own record may legitimately
    // carry no company (every /self-provision row does).
    if (!isSelfRevocation && !mayActOnAgent(req.user, agents[0])) {
      // 404, not 403, so a company-scoped admin cannot use this endpoint to
      // probe which agent ids exist on other tenants.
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
