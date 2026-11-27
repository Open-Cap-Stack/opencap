'use strict';

/**
 * Issue #1767: what commit is production actually running?
 *
 * Nothing answered that from the running service, so deploy verification
 * depended entirely on Railway CLI/MCP access. When that access broke
 * mid-session, six agents independently concluded "could not verify the
 * deploy" and wrote that on at least seven issues (#1698, #1666, #1752, #1763,
 * #1748, #1773, #1811) before finding the thread explaining it. The fix the
 * issue asked for is to make the answer readable from the service itself, so it
 * does not depend on any credential.
 *
 * WHY NOT JUST SURFACE `BUILD_SHA`, WHICH IS WHAT #1767 PROPOSED.
 * Because it is not a commit SHA, and `/health` was ALREADY surfacing it. The
 * values on the production service, read off the live service config:
 *
 *     BUILD_SHA      = v3-requirejwt
 *     BUILD_REVISION = v2-mcp-fix
 *     BUILD_TIME     = 20260511034729      (11 May 2026 — over six months old)
 *
 * They are hand-set release labels that nothing updates. `/health` returning
 * `"build": "v3-requirejwt"` is exactly that variable, already echoed, and it
 * is why the endpoint looked useless. Promoting it to `commit` would hand every
 * agent a confidently wrong, permanently frozen answer — strictly worse than
 * the current absence, because a wrong hash gets *trusted* and compared.
 *
 * WHERE THE REAL SHA COMES FROM.
 * `RAILWAY_GIT_COMMIT_SHA`, injected automatically on GitHub-triggered deploys
 * (Railway's own docs recommend exposing it from an endpoint for precisely this
 * purpose). This service deploys `main` from GitHub, so it applies. It is NOT
 * in the service's stored variable list, because Railway injects it per
 * deployment rather than storing it — which is why `railway variables` does not
 * show it and a `railway run` locally cannot either.
 *
 * THE RULE THIS MODULE EXISTS TO ENFORCE: never present a placeholder as a
 * commit. `commit` is either a real SHA or `null`, and `commitSource` says
 * where it came from. A caller comparing `commit` to a git SHA therefore cannot
 * be silently fooled by a label, which is the whole failure mode above. The
 * stale `BUILD_*` labels are still reported, under their own names, clearly
 * marked as labels rather than as the deployed commit.
 */

/** A full (40) or abbreviated (>=7) hex git object name. */
const SHA_PATTERN = /^[0-9a-f]{7,40}$/;

/**
 * Candidate sources for the deployed commit, in order of trustworthiness.
 *
 * `GIT_COMMIT_SHA` / `SOURCE_COMMIT` are included so this keeps working if the
 * service ever moves off Railway or a CI job stamps the value itself; they cost
 * nothing and save the next person rediscovering this module.
 *
 * `BUILD_SHA` is deliberately NOT a candidate — see the header.
 */
const COMMIT_SOURCES = [
  'RAILWAY_GIT_COMMIT_SHA',
  'GIT_COMMIT_SHA',
  'SOURCE_COMMIT',
];

function normalize(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Resolve the deployed commit, or report honestly that it is unknown.
 *
 * @param {object} [env] - environment to read (injectable for tests)
 * @returns {{commit: string|null, commitSource: string|null}}
 */
function resolveCommit(env = process.env) {
  for (const key of COMMIT_SOURCES) {
    const raw = normalize(env[key]);
    if (!raw) continue;
    // A set-but-unusable value is reported as unknown rather than echoed. An
    // unvalidated passthrough would let `$RAILWAY_GIT_COMMIT_SHA` (an
    // unexpanded shell literal, a real way this goes wrong) read as a commit.
    if (!SHA_PATTERN.test(raw.toLowerCase())) continue;
    return { commit: raw.toLowerCase(), commitSource: key };
  }
  return { commit: null, commitSource: null };
}

/**
 * Deployment identity for `/health`.
 *
 * `commit: null` is a deliberate, readable answer ("this deployment does not
 * know its commit"), not an error — a verifier can then say so explicitly
 * instead of guessing, which is the behaviour #1767 is about.
 */
function getBuildInfo(env = process.env) {
  const { commit, commitSource } = resolveCommit(env);

  const info = {
    commit,
    commitSource,
    branch: normalize(env.RAILWAY_GIT_BRANCH) || null,
    environment: normalize(env.RAILWAY_ENVIRONMENT_NAME) || normalize(env.NODE_ENV) || null,
    deployedAt: normalize(env.RAILWAY_DEPLOYMENT_CREATED_AT) || null,
  };

  // The legacy hand-set labels, reported under their own names so nobody
  // mistakes them for the deployed commit again. Omitted entirely when unset,
  // rather than rendered as "unknown", so absence is not confusable with a value.
  const label = normalize(env.BUILD_SHA);
  const revision = normalize(env.BUILD_REVISION);
  if (label || revision) {
    info.labels = {
      ...(label ? { buildSha: label } : {}),
      ...(revision ? { buildRevision: revision } : {}),
      note: 'Hand-set release labels, not the deployed commit. Use `commit`.',
    };
  }

  return info;
}

module.exports = { getBuildInfo, resolveCommit, COMMIT_SOURCES, SHA_PATTERN };
