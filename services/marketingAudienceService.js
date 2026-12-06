/**
 * Marketing Audience Service — OpenCapStack Resend audience sync (#2241)
 *
 * OpenCapStack users are a SEPARATE marketing audience from AINative core's
 * marketing universe (owner decision, 2026-12-05 on
 * AINative-Studio/core#11494). They get their own Resend audience,
 * "OpenCapStack", so OCS users only ever receive OCS-branded mail and can be
 * counted on their own for Resend's contacts-tier sizing.
 *
 * Transactional mail already goes out over Resend SMTP (services/emailPreflight
 * .js). Audiences/contacts are a different surface: the Resend HTTP API, keyed
 * by RESEND_API_KEY (the same key core uses, per core#11179's 2026-11-28
 * comment).
 *
 * HARD CONTRACT (the reason this module exists as its own seam):
 *   - This is marketing sync. It must NEVER break a signup. `upsertContact`
 *     therefore never throws to its caller: every failure path is caught,
 *     logged with the email MASKED, and returned as `{ ok: false }`.
 *   - When config is absent it no-ops (returns `{ ok: false, skipped: true }`)
 *     rather than erroring, so a deployment without the audience id configured
 *     is a silent no-op, not a signup outage. A single startup warning (emitted
 *     from config/validateEnv.js) is the only signal in that case.
 *   - "Already a contact" is success, not an error — the call is idempotent so
 *     that signup, SSO provisioning and the backfill can all run it freely.
 */

'use strict';

const RESEND_CONTACTS_BASE = 'https://api.resend.com/audiences';
const REQUEST_TIMEOUT_MS = 5000;

/**
 * Mask an email for logging: keep the first character of the local part and
 * the domain, redact the rest. `alice@example.com` -> `a***@example.com`.
 * Never log a raw address — this runs on every signup and lands in deploy logs.
 *
 * @param {*} email
 * @returns {string}
 */
function maskEmail(email) {
  if (typeof email !== 'string' || !email.includes('@')) {
    return '<redacted>';
  }
  const [local, ...domainParts] = email.split('@');
  const domain = domainParts.join('@');
  const head = local.slice(0, 1) || '';
  return `${head}***@${domain}`;
}

/**
 * Read config at call time (not module load), so tests and the live process can
 * set/unset env without re-requiring, and so the no-op decision always reflects
 * the current environment.
 *
 * @returns {{ apiKey: string|undefined, audienceId: string|undefined, configured: boolean }}
 */
function getConfig() {
  const apiKey = process.env.RESEND_API_KEY;
  const audienceId = process.env.OPENCAPSTACK_RESEND_AUDIENCE_ID;
  return {
    apiKey,
    audienceId,
    configured: Boolean(apiKey && audienceId)
  };
}

/**
 * Does this Resend response / payload indicate the contact already exists?
 * Treated as success: the audience is the desired end state, and that state is
 * already met. Resend returns 409 / a message containing "already" for a
 * duplicate contact; we match defensively on both the status and the message.
 *
 * @param {number} status
 * @param {object|null} body
 * @returns {boolean}
 */
function isAlreadyExists(status, body) {
  if (status === 409) return true;
  const message = body && (body.message || (body.error && body.error.message));
  return typeof message === 'string' && /already/i.test(message);
}

/**
 * Upsert one contact into the OpenCapStack Resend audience.
 *
 * Fire-and-forget safe: never throws, never rejects with a value the caller
 * must handle. Returns a small result object purely so tests and the backfill
 * can count outcomes.
 *
 * @param {object} params
 * @param {string} params.email      - required; lowercased + trimmed here
 * @param {string} [params.firstName]
 * @param {string} [params.lastName]
 * @param {boolean} [params.unsubscribed=false] - honor a caller's unsubscribe
 *        state. Note (#2241): the OCS User model carries NO marketing-consent
 *        or unsubscribe field today, so callers pass the default. If such a
 *        field is later added to models/User.js, the call sites should forward
 *        it here.
 * @returns {Promise<{ ok: boolean, skipped?: boolean, alreadyExists?: boolean, reason?: string }>}
 */
async function upsertContact({ email, firstName, lastName, unsubscribed = false } = {}) {
  const { apiKey, audienceId, configured } = getConfig();

  // No config -> no-op. Do NOT warn here: this runs per-signup and would spam
  // logs. The single startup warning in config/validateEnv.js is the signal.
  if (!configured) {
    return { ok: false, skipped: true, reason: 'not_configured' };
  }

  // Validate + normalize the email. An invalid email is a skip, not a throw.
  if (typeof email !== 'string' || email.trim() === '') {
    return { ok: false, skipped: true, reason: 'invalid_email' };
  }
  const normalizedEmail = email.trim().toLowerCase();

  const url = `${RESEND_CONTACTS_BASE}/${encodeURIComponent(audienceId)}/contacts`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        email: normalizedEmail,
        first_name: firstName || undefined,
        last_name: lastName || undefined,
        unsubscribed: Boolean(unsubscribed)
      }),
      // Node 18+/22 global fetch. A hung Resend call must not hold anything
      // open — 5s hard ceiling, then AbortError is caught below.
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (response.ok) {
      return { ok: true };
    }

    // Parse the body defensively — it may not be JSON on an error.
    let body = null;
    try {
      body = await response.json();
    } catch (_parseErr) {
      body = null;
    }

    if (isAlreadyExists(response.status, body)) {
      return { ok: true, alreadyExists: true };
    }

    const detail = (body && (body.message || (body.error && body.error.message))) || `HTTP ${response.status}`;
    console.warn(
      `[marketingAudienceService] Resend contact upsert failed for ${maskEmail(normalizedEmail)}: ${detail}`
    );
    return { ok: false, reason: 'http_error' };
  } catch (err) {
    // Network error, timeout (AbortError), DNS, etc. Caught so a signup is
    // never affected. Email masked.
    console.warn(
      `[marketingAudienceService] Resend contact upsert errored for ${maskEmail(normalizedEmail)}: ${err.message}`
    );
    return { ok: false, reason: 'exception' };
  }
}

module.exports = {
  upsertContact,
  // Exported for unit testing and reuse; not part of the primary contract.
  maskEmail,
  isAlreadyExists,
  getConfig,
  REQUEST_TIMEOUT_MS
};
