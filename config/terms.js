'use strict';

/**
 * Terms-of-service / privacy-policy acceptance contract — Issue #2242.
 *
 * Single source of truth for the CURRENT version of each legal document OCS
 * users must accept, and for whether acceptance is enforced at signup.
 *
 * ## Versioning
 *
 * OpenCapStack's Terms of Service and Privacy Policy do not carry an explicit
 * semantic version, so per the issue the "version" is each document's
 * last-updated date (ISO `YYYY-MM-DD`). Bumping a version here is the ONLY
 * action required to re-flag every user: the login / SSO / `/me` paths flag a
 * user who has no acceptance row AT THE CURRENT VERSION, so a new date value
 * means every existing row is stale and every user is re-prompted. That
 * re-flagging is a pure consequence of the current-version comparison — there
 * is no per-user state to migrate.
 *
 * ## The signup flag
 *
 * `TERMS_REQUIRED_AT_SIGNUP` defaults to **false** (recorded-but-optional):
 *   - false → a signup that omits `accept_terms` is still accepted; if the
 *     client DOES send `accept_terms: true` + a matching `terms_version`, the
 *     acceptance is recorded anyway.
 *   - true  → `registerUser` returns 422 unless `accept_terms === true` and
 *     `terms_version` matches the current version.
 *
 * It is flipped to true via env ONLY once the frontend (opencap-frontend #475)
 * ships the required checkbox. Do NOT hardcode true here.
 */

// Current document versions. Update the date to publish a new version and
// re-flag all users. Overridable by env for staging/testing.
const TERMS_VERSION = process.env.OCS_TERMS_VERSION || '2026-12-05';
const PRIVACY_VERSION = process.env.OCS_PRIVACY_VERSION || '2026-12-05';

// Public URLs of the documents (for the frontend to link). Non-authoritative
// here; informational in the /terms/current payload.
const TERMS_URL = process.env.OCS_TERMS_URL || 'https://opencapstack.com/legal/terms';
const PRIVACY_URL = process.env.OCS_PRIVACY_URL || 'https://opencapstack.com/legal/privacy';

/**
 * Is a required, rejecting terms gate active at signup?
 *
 * Read as a function (not a cached constant) so tests can flip
 * `process.env.TERMS_REQUIRED_AT_SIGNUP` between cases without re-requiring the
 * module. Any value other than the exact string 'true' is false — a typo must
 * fail SAFE (optional), never silently reject every signup.
 */
function isTermsRequiredAtSignup() {
  return process.env.TERMS_REQUIRED_AT_SIGNUP === 'true';
}

/**
 * The documents a user must have accepted, each with its current version.
 * `document` is the stable key written to each acceptance row.
 */
function getCurrentDocuments() {
  return [
    { document: 'terms', version: TERMS_VERSION, url: TERMS_URL },
    { document: 'privacy', version: PRIVACY_VERSION, url: PRIVACY_URL },
  ];
}

/**
 * The single `terms_version` string the client echoes back at signup / accept.
 *
 * The frontend (#475) sends back ONE `terms_version`; we derive it from the
 * per-document versions so there is still exactly one value to compare, while
 * each document keeps its own version on its own row. When both documents
 * share a date (the common case) this is just that date; if they ever diverge
 * it is a composite so a stale acceptance of EITHER document re-flags.
 */
function getCurrentTermsVersion() {
  const docs = getCurrentDocuments();
  const versions = docs.map((d) => d.version);
  const unique = [...new Set(versions)];
  return unique.length === 1 ? unique[0] : docs.map((d) => `${d.document}:${d.version}`).join('|');
}

/**
 * The /api/v1/terms/current response body. One `terms_version` the client
 * echoes, plus per-document detail.
 */
function getCurrentTermsPayload() {
  const docs = getCurrentDocuments();
  return {
    terms_version: getCurrentTermsVersion(),
    documents: docs,
    // Per-document detail in the shape the issue names: { terms:{version}, privacy:{version} }.
    terms: { version: TERMS_VERSION, url: TERMS_URL },
    privacy: { version: PRIVACY_VERSION, url: PRIVACY_URL },
  };
}

module.exports = {
  TERMS_VERSION,
  PRIVACY_VERSION,
  TERMS_URL,
  PRIVACY_URL,
  isTermsRequiredAtSignup,
  getCurrentDocuments,
  getCurrentTermsVersion,
  getCurrentTermsPayload,
};
