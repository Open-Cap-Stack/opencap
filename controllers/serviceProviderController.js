'use strict';

/**
 * Service Provider Controller
 *
 * Phase 4: Service provider invite flow and engagement-scoped access
 *
 * Endpoints (mounted at /api/v1/service-providers):
 *   POST   /invite           — admin/founder invites a service provider
 *   POST   /accept-invite    — service provider accepts invite and sets password
 *   GET    /                 — list all service providers for the company
 *   GET    /:userId          — get a single service provider
 *   PATCH  /:userId/scopes   — update access scopes
 *   DELETE /:userId          — revoke access
 */

const crypto = require('crypto');
const { signUserToken } = require('../utils/jwtSigner');
const User = require('../models/User');
const { sendServiceProviderInvite } = require('../services/inviteEmailService');
const { isCompanyScopeSatisfied, isPlatformRole } = require('../middleware/companyScope');
// Issue #1546: shared version-asserted single-use redemption (see the helper's
// header for why `guardedTransition` cannot be called with { inviteToken }).
const { redeemInviteToken, InviteRedemptionError } = require('../services/inviteRedemptionService');

const INVITE_TOKEN_TTL_HOURS = 72;

/**
 * Roles this endpoint may redeem an invite for (#1546).
 *
 * `inviteServiceProvider` creates the row with `role: 'service_provider'`.
 * Pinning it keeps an employee invite from being redeemed here, which would
 * mint a JWT whose role did not match the flow that issued the token.
 */
const SERVICE_PROVIDER_INVITE_ROLES = ['service_provider'];

const VALID_ENGAGEMENT_TYPES = ['legal', 'accounting', 'compliance', 'tax', 'other'];

/**
 * Issue #1139: resolve a service provider by userId, but only within the
 * caller's own company.
 *
 * All three by-ID handlers did a bare `User.findOne({ userId })` with no
 * company comparison anywhere, and the route gate
 * (`MANAGE_ROLES = ['super_admin','admin','founder']`) carries no company
 * dimension either. Since `admin` and `founder` are per-company roles
 * (#1007/#1008), any founder at Company A could enumerate another company's
 * service-provider userIds and:
 *
 *   - read that provider's profile;
 *   - overwrite their `accessScopes`, changing what documents an ACTIVE
 *     third-party legal/accounting/compliance/tax provider can reach at the
 *     VICTIM company;
 *   - set their status to 'inactive', a denial of service against another
 *     tenant's live engagement.
 *
 * The scope decision is delegated to `isCompanyScopeSatisfied` rather than
 * compared locally, per #984 — a hand-rolled `provider.companyId !==
 * req.user.companyId` would miss the tenancy aliases #970 found in production
 * and would not inherit later corrections.
 *
 * Returns null when the provider does not exist OR belongs to another company,
 * so the caller answers 404 for both. 404 rather than 403 is deliberate and
 * matches the rest of this codebase's by-id lookups: a 403 would confirm that
 * the guessed userId is real, which is exactly the enumeration oracle the
 * attack above depends on.
 */
async function findOwnServiceProvider(req, userId) {
  if (!userId) return null;

  const provider = await User.findOne({ userId });
  if (!provider) return null;

  // #979: ZeroDB SUBSTRING-matches string fields, so `findOne({ userId })` for
  // 'sp-1' can resolve 'sp-12' — a different provider, possibly at a different
  // company. Assert the id rather than trusting the filter that fetched it.
  if (String(provider.userId || '') !== String(userId)) return null;

  // Platform roles legitimately act across companies (#1007) — and only
  // platform roles, which no longer includes plain `admin`.
  if (isPlatformRole(req.user?.role)) return provider;

  // A caller with no company scope has no company to match against, so there
  // is nothing it may legitimately reach here. Deny rather than fall through.
  if (!req.user?.companyId) return null;

  if (!isCompanyScopeSatisfied(provider, req.user)) return null;

  return provider;
}

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------
function generateInviteToken() {
  return crypto.randomBytes(32).toString('hex');
}

function sanitizeUser(user) {
  const safe = { ...user };
  delete safe.password;
  delete safe.passwordResetToken;
  delete safe.passwordResetExpires;
  delete safe.inviteToken;
  delete safe.inviteTokenExpires;
  return safe;
}

// ---------------------------------------------------------------------------
// POST /api/v1/service-providers/invite
// ---------------------------------------------------------------------------
exports.inviteServiceProvider = async (req, res) => {
  try {
    const { email, firstName, lastName, firm, engagementType, accessScopes } = req.body;

    // Validate required fields
    if (!email) {
      return res.status(400).json({ error: 'email is required' });
    }
    if (!firstName) {
      return res.status(400).json({ error: 'firstName is required' });
    }
    if (!lastName) {
      return res.status(400).json({ error: 'lastName is required' });
    }
    if (!engagementType) {
      return res.status(400).json({ error: 'engagementType is required' });
    }
    if (!VALID_ENGAGEMENT_TYPES.includes(engagementType)) {
      return res.status(400).json({
        error: `engagementType must be one of: ${VALID_ENGAGEMENT_TYPES.join(', ')}`,
      });
    }
    if (!Array.isArray(accessScopes) || accessScopes.length === 0) {
      return res.status(400).json({ error: 'accessScopes must be a non-empty array' });
    }

    // Check for duplicate email
    const existing = await User.findByEmail(email.trim().toLowerCase());
    if (existing) {
      return res.status(409).json({ error: 'A user with that email already exists' });
    }

    const inviteToken = generateInviteToken();
    const inviteTokenExpires = new Date(
      Date.now() + INVITE_TOKEN_TTL_HOURS * 60 * 60 * 1000
    ).toISOString();

    const newUser = await User.create({
      email: email.trim().toLowerCase(),
      firstName,
      lastName,
      // Placeholder password — replaced when the service provider accepts the invite
      password: crypto.randomBytes(32).toString('hex'),
      role: 'service_provider',
      status: 'pending',
      companyId: req.user?.companyId || null,
      inviteToken,
      inviteTokenExpires,
      invitedBy: req.user?.userId || null,
      profile: {
        firm: firm || null,
        engagementType,
        accessScopes,
      },
    });

    // Send invite email via Resend
    await sendServiceProviderInvite({
      to: email,
      firstName,
      companyName: req.user?.companyName || null,
      engagementType,
      inviteToken,
    }).catch(err => {
      // Email failure is non-fatal — the invite record is already created
      console.error('[ServiceProviderInvite] Email send failed:', err.message);
    });

    return res.status(201).json({
      success: true,
      userId: newUser.userId,
      inviteToken,
    });
  } catch (error) {
    console.error('[serviceProviderController.inviteServiceProvider]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// POST /api/v1/service-providers/accept-invite
// ---------------------------------------------------------------------------
exports.acceptServiceProviderInvite = async (req, res) => {
  try {
    const { inviteToken, password } = req.body;

    /**
     * Issue #1546: same single-use helper as the employee endpoint.
     *
     * This handler's write was `findOneAndUpdate({ inviteToken }, ...)` — it
     * re-filtered by the token, which LOOKS like it conditions the write on the
     * token still being present, but ZeroDB's updateOne is a read-then-PUT of
     * the whole row with no server-side compare-and-set, so two concurrent
     * callers still both matched and both wrote.
     */
    const updatedUser = await redeemInviteToken({
      inviteToken,
      password,
      allowedRoles: SERVICE_PROVIDER_INVITE_ROLES,
    });

    // Issue a JWT for immediate login
    const tokenPayload = {
      userId: updatedUser.userId,
      email: updatedUser.email,
      role: updatedUser.role,
      companyId: updatedUser.companyId,
    };

    // Issue #1180: signed through the shared helper, which throws when
    // JWT_SECRET is unset rather than falling back to a public literal.
    const token = signUserToken(tokenPayload);

    return res.status(200).json({
      token,
      user: sanitizeUser(updatedUser),
    });
  } catch (error) {
    if (error instanceof InviteRedemptionError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('[serviceProviderController.acceptServiceProviderInvite]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// GET /api/v1/service-providers
// ---------------------------------------------------------------------------
exports.listServiceProviders = async (req, res) => {
  try {
    // Issue #1139 (part 2): this was `if (companyId) query.companyId = companyId`,
    // so a caller with no company scope got an UNCONSTRAINED query — every
    // tenant's service providers. `companyId: null` is a realistic token shape
    // post-#1007/#1008, not a hypothetical. A caller with no company has no
    // providers to list, so refuse rather than widen the query.
    const companyId = req.user?.companyId;
    if (!companyId && !isPlatformRole(req.user?.role)) {
      return res.status(403).json({
        error: 'Cannot list service providers without a company scope',
        details: 'This token is not associated with a company.',
      });
    }

    const query = { role: 'service_provider' };
    if (companyId) query.companyId = companyId;

    const providers = await User.find(query);

    return res.status(200).json(
      providers.map(u => (typeof User.toJSON === 'function' ? User.toJSON(u) : sanitizeUser(u)))
    );
  } catch (error) {
    console.error('[serviceProviderController.listServiceProviders]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// GET /api/v1/service-providers/:userId
// ---------------------------------------------------------------------------
exports.getServiceProvider = async (req, res) => {
  try {
    const { userId } = req.params;

    // Issue #1139: was `User.findOne({ userId })` with no company comparison.
    const provider = await findOwnServiceProvider(req, userId);
    if (!provider) {
      return res.status(404).json({ error: 'Service provider not found' });
    }

    return res.status(200).json(sanitizeUser(provider));
  } catch (error) {
    console.error('[serviceProviderController.getServiceProvider]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// PATCH /api/v1/service-providers/:userId/scopes
// ---------------------------------------------------------------------------
exports.updateServiceProviderScopes = async (req, res) => {
  try {
    const { userId } = req.params;
    const { accessScopes } = req.body;

    if (!accessScopes) {
      return res.status(400).json({ error: 'accessScopes is required' });
    }
    if (!Array.isArray(accessScopes)) {
      return res.status(400).json({ error: 'accessScopes must be an array' });
    }

    // Issue #1139: confirm the provider is this company's BEFORE writing.
    const provider = await findOwnServiceProvider(req, userId);
    if (!provider) {
      return res.status(404).json({ error: 'Service provider not found' });
    }

    const updatedProfile = { ...(provider.profile || {}), accessScopes };

    // The company stays in the write filter as a second constraint, not just in
    // the pre-fetch. #1202 is the cautionary case: a guarded read followed by an
    // unguarded write agrees with itself while targeting a row the check never
    // saw, so the 403 that should fire never does.
    const updatedProvider = await User.findOneAndUpdate(
      { userId, companyId: provider.companyId },
      { $set: { profile: updatedProfile } },
      { new: true }
    );

    return res.status(200).json(sanitizeUser(updatedProvider));
  } catch (error) {
    console.error('[serviceProviderController.updateServiceProviderScopes]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// DELETE /api/v1/service-providers/:userId
// ---------------------------------------------------------------------------
exports.revokeServiceProvider = async (req, res) => {
  try {
    const { userId } = req.params;

    // Issue #1139: revoking another tenant's provider was a denial of service
    // against their live engagement. Confirm ownership before the write.
    const provider = await findOwnServiceProvider(req, userId);
    if (!provider) {
      return res.status(404).json({ error: 'Service provider not found' });
    }

    // Company in the write filter too, per the #1202 read/write-agreement trap.
    await User.findOneAndUpdate(
      { userId, companyId: provider.companyId },
      { $set: { status: 'inactive' } },
      { new: true }
    );

    console.log(`[ServiceProvider] Access revoked for userId: ${userId}`);

    return res.status(200).json({ success: true, message: 'Service provider access revoked' });
  } catch (error) {
    console.error('[serviceProviderController.revokeServiceProvider]', error.message);
    return res.status(500).json({ error: error.message });
  }
};
