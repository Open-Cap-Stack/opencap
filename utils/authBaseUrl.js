'use strict';

/**
 * Issue #1325: the single resolver for the AINative AUTH API base URL.
 *
 * THE DEFECT THIS REPLACES
 *
 * middleware/authMiddleware.js and controllers/authController.js each carried
 * the identical expression, copy-pasted independently:
 *
 *     process.env.AINATIVE_API_URL
 *       || process.env.ZERODB_BASE_URL
 *       || 'https://api.ainative.studio'
 *
 * feeding ten call sites that then append their own prefix. Two problems:
 *
 * 1. ZERODB_BASE_URL is a DATABASE base URL being used as an AUTH base URL.
 *    Its documented value ends in `/api/v1` (.env.example, docker-compose, the
 *    project context doc), so taking that fallback and then appending
 *    `/api/v1/auth/me` produced `/api/v1/api/v1/auth/me`, which 404s without
 *    reaching the resource. #1082 fixed exactly this doubling inside
 *    zerodbService; these two files were never reached by it, because they read
 *    the env var themselves.
 *
 *    Worse than the doubling: the two variables can point at entirely
 *    different services. A ZeroDB URL would silently have become the endpoint
 *    that validates tokens and performs login.
 *
 * 2. Being copy-pasted twice is why #1082's fix did not reach either file — the
 *    #984 drift pattern applied to configuration rather than to a conditional.
 *    One definition means the next correction lands once.
 *
 * WHAT WAS VERIFIED BEFORE CHANGING THE AUTH PATHS
 *
 * #1325 warns that these are the login, OAuth and token-validation paths, that
 * the repo has already had one prod login outage from a ZeroDB config
 * mismatch, and that the three distinct prefix styles in use mean the right
 * base URL is not the same string for every call. So each style was checked
 * against the real API, using the 401-vs-404 discriminator the issue proposes
 * to separate "reached the handler" from "wrong path":
 *
 *     GET  /api/v1/auth/me          401  Not authenticated     reached
 *     GET  /api/v1/api/v1/auth/me   404  Not found             the doubling
 *     GET  /v1/oauth/token          405  Method Not Allowed    reached
 *     POST /api/v1/auth/login       422  password required     reached
 *     GET  /oauth/userinfo          404  (also under /v1 and /api/v1)
 *
 * All three prefix styles are therefore CORRECT as written, and no call site
 * needed its path changed. The login 404 on GET was a POST-only route. The
 * userinfo 404 is handled by design: that call is a try-first with two
 * fallbacks (`/oauth/userinfo` → `/api/v1/auth/me` → decode the JWT), each in
 * its own try/catch.
 *
 * So the only defect is the fallback, which is what this removes.
 *
 * WHY NORMALISE AS WELL AS DROP THE FALLBACK
 *
 * Production's AINATIVE_API_URL does NOT end in `/api/v1` — checked against
 * the live service, shape only. That contradicts the documentation #1325
 * reasons from, which means a fix assuming the documented shape would have
 * been wrong about the deployed reality. Normalising is idempotent and correct
 * for BOTH shapes, so the resolver is right whichever way the variable is set
 * and cannot be broken by someone later "correcting" the env value to match
 * the docs.
 *
 * The normalisation logic is duplicated from zerodbService.normalizeBaseURL
 * rather than imported — see the note on normalizeAuthBaseUrl below for why
 * that coupling is the wrong trade here.
 */

/** The public AINative API host, used when nothing is configured. */
const DEFAULT_AUTH_HOST = 'https://api.ainative.studio';

/**
 * Deliberately NOT importing zerodbService.normalizeBaseURL, despite that being
 * the same logic.
 *
 * zerodbService constructs an axios client and attaches interceptors at MODULE
 * LOAD. Requiring it from here pulls that side effect into
 * controllers/authController's dependency graph, which broke
 * tests/unit/controllers/authController.test.js outright — the suite mocks
 * axios, so `this.client.interceptors` was undefined and the whole file failed
 * to run rather than failing a case.
 *
 * A config helper must not drag a network client into every consumer's module
 * graph. The strip is eight characters of regex, so the duplication is cheaper
 * than the coupling — but it is kept character-identical to
 * zerodbService.normalizeBaseURL (anchored, segment-exact, so a proxy path like
 * `/api/v1-gateway` survives), and a test pins the two implementations agreeing
 * so they cannot drift.
 */

/**
 * Resolve the base URL for AINative auth/OAuth calls.
 *
 * Returns a base with no trailing `/api/v1`, so call sites keep appending
 * their own full path (`/api/v1/auth/me`, `/v1/oauth/token`) exactly as they
 * do today and as verified above.
 *
 * Deliberately does NOT consult ZERODB_BASE_URL — see note 1 in the header.
 *
 * @returns {string} base URL with no trailing /api/v1 and no trailing slash
 */
function normalizeAuthBaseUrl(raw) {
  const baseHost = raw || DEFAULT_AUTH_HOST;
  const withScheme = baseHost.startsWith('http') ? baseHost : `https://${baseHost}`;
  // Strip ONE trailing /api/v1, with or without a trailing slash. Anchored at
  // the end and requiring a segment boundary, so /api/v1-gateway is untouched.
  return withScheme.replace(/\/api\/v1\/?$/, '');
}

function resolveAuthBaseUrl() {
  return normalizeAuthBaseUrl(process.env.AINATIVE_API_URL || DEFAULT_AUTH_HOST);
}

module.exports = { resolveAuthBaseUrl, normalizeAuthBaseUrl, DEFAULT_AUTH_HOST };
