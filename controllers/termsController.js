'use strict';

/**
 * Terms-acceptance controller — Issue #2242.
 *
 * Exposes:
 *   - GET  /api/v1/terms/current           (PUBLIC) current versions
 *   - POST /api/v1/auth/me/terms/accept    (AUTH)   record acceptance, idempotent
 *
 * Plus shared helpers used by the auth flows (register / login / SSO / /me) to
 * record acceptances and to compute whether a user is still required to accept.
 */

const TermsAcceptance = require('../models/TermsAcceptance');
const termsConfig = require('../config/terms');

/** Best-effort client IP. */
function clientIp(req) {
  if (!req) return null;
  return (
    (req.headers && (req.headers['x-forwarded-for'] || '').split(',')[0].trim()) ||
    req.ip ||
    (req.connection && req.connection.remoteAddress) ||
    null
  );
}

/** Best-effort user-agent. */
function userAgent(req) {
  return (req && req.headers && req.headers['user-agent']) || null;
}

/**
 * Which current documents has the user NOT yet accepted (at the current
 * version)?
 *
 * @param {string} userId
 * @returns {Promise<Array>} the current documents still missing an acceptance row
 */
async function getMissingDocuments(userId) {
  if (!userId) return termsConfig.getCurrentDocuments();
  const current = termsConfig.getCurrentDocuments();
  let rows = [];
  try {
    rows = await TermsAcceptance.findByUser(userId);
  } catch (err) {
    // A store read failure must NEVER fail a login. Treat as "cannot confirm
    // acceptance" → flag, so the user is re-prompted rather than silently let
    // through. This is the safe direction (re-prompting is harmless).
    console.warn(`[#2242] Could not read terms acceptances for ${userId}: ${err.message}`);
    return current;
  }
  const accepted = new Set(
    (Array.isArray(rows) ? rows : []).map((r) => `${r.document}@${r.version}`)
  );
  return current.filter((doc) => !accepted.has(`${doc.document}@${doc.version}`));
}

/**
 * Compute the terms-status block to merge into a login / SSO / /me response.
 *
 * NEVER throws — a failure degrades to "acceptance required" rather than
 * breaking the caller.
 *
 * @param {string} userId
 * @returns {Promise<{terms_acceptance_required: boolean, terms_required_versions: Array}>}
 */
async function getTermsStatus(userId) {
  try {
    const missing = await getMissingDocuments(userId);
    return {
      terms_acceptance_required: missing.length > 0,
      terms_required_versions: missing.map((d) => ({
        document: d.document,
        version: d.version,
        url: d.url,
      })),
    };
  } catch (err) {
    console.warn(`[#2242] getTermsStatus failed for ${userId}: ${err.message}`);
    return {
      terms_acceptance_required: true,
      terms_required_versions: termsConfig.getCurrentDocuments().map((d) => ({
        document: d.document,
        version: d.version,
        url: d.url,
      })),
    };
  }
}

/**
 * Record acceptance of the CURRENT version of every document for a user,
 * writing one append-only row per document, idempotently (a document already
 * accepted at the current version is skipped, not duplicated).
 *
 * @param {string} userId
 * @param {Object} opts - { ip, user_agent, source }
 * @returns {Promise<{recorded: Array, alreadyAccepted: Array}>}
 */
async function recordCurrentAcceptance(userId, opts = {}) {
  const recorded = [];
  const alreadyAccepted = [];
  if (!userId) return { recorded, alreadyAccepted };

  const current = termsConfig.getCurrentDocuments();
  for (const doc of current) {
    let exists = false;
    try {
      exists = await TermsAcceptance.hasAccepted(userId, doc.document, doc.version);
    } catch (err) {
      console.warn(
        `[#2242] hasAccepted check failed for ${userId}/${doc.document}: ${err.message}`
      );
      exists = false;
    }
    if (exists) {
      alreadyAccepted.push({ document: doc.document, version: doc.version });
      continue;
    }
    try {
      await TermsAcceptance.create({
        user_id: userId,
        document: doc.document,
        version: doc.version,
        accepted_at: new Date().toISOString(),
        ip: opts.ip || null,
        user_agent: opts.user_agent || null,
        source: opts.source || null,
      });
      recorded.push({ document: doc.document, version: doc.version });
    } catch (err) {
      console.error(
        `[#2242] Failed to record terms acceptance for ${userId}/${doc.document}: ${err.message}`
      );
      throw err;
    }
  }
  return { recorded, alreadyAccepted };
}

/**
 * GET /api/v1/terms/current — PUBLIC.
 * Returns the current terms_version plus per-document detail.
 */
async function getCurrentTerms(req, res) {
  try {
    return res.status(200).json(termsConfig.getCurrentTermsPayload());
  } catch (err) {
    console.error('[#2242] getCurrentTerms failed:', err.message);
    return res.status(500).json({ message: 'Failed to load current terms' });
  }
}

/**
 * POST /api/v1/auth/me/terms/accept — AUTHENTICATED, idempotent.
 *
 * Records acceptance of the current version of every document for the
 * authenticated user. Repeat calls are no-ops (return 200 with the already
 * accepted set). An optional `terms_version` in the body, if present, must
 * match the current version — a mismatch means the client accepted a stale
 * version and is told to refetch.
 */
async function acceptTerms(req, res) {
  try {
    const userId = req.user && (req.user.userId || req.user._id);
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const current = termsConfig.getCurrentTermsVersion();
    if (
      req.body &&
      req.body.terms_version !== undefined &&
      req.body.terms_version !== null &&
      req.body.terms_version !== current
    ) {
      return res.status(409).json({
        message: 'Terms version is out of date. Refetch the current version and retry.',
        terms_version: current,
      });
    }

    const result = await recordCurrentAcceptance(userId, {
      ip: clientIp(req),
      user_agent: userAgent(req),
      source: 'accept_endpoint',
    });

    const status = await getTermsStatus(userId);

    return res.status(200).json({
      message: 'Terms acceptance recorded',
      terms_version: current,
      recorded: result.recorded,
      already_accepted: result.alreadyAccepted,
      ...status,
    });
  } catch (err) {
    console.error('[#2242] acceptTerms failed:', err.message);
    return res.status(500).json({ message: 'Failed to record terms acceptance' });
  }
}

module.exports = {
  getCurrentTerms,
  acceptTerms,
  // Shared helpers for auth flows:
  getTermsStatus,
  getMissingDocuments,
  recordCurrentAcceptance,
  clientIp,
  userAgent,
};
