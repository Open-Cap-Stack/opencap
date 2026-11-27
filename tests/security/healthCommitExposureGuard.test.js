/**
 * Issue #1767: `/health` must expose the deployed commit, so that verifying a
 * deploy does not require Railway CLI/MCP access. Six agents lost that ability
 * mid-session and wrote "could not verify the deploy" on at least seven issues.
 *
 * WHY THIS ASSERTS SOURCE WIRING RATHER THAN BOOTING THE APP.
 * `app.js` connects to ZeroDB, starts schedules and mounts ~100 route modules
 * at require time. `tests/unit/routes/healthRoutes.test.js` therefore exercises
 * the health ROUTER, not the `/health` handler defined inline in `app.js`, and
 * no suite loads `app.js` itself. Booting it here to assert one JSON field
 * would make an unrelated test slow and network-dependent — the call #1593's
 * typecheck guard and #1697's dist guard both made, for the same reason.
 *
 * So the response SHAPE is proven in tests/unit/buildInfo.test.js (26 cases
 * against the real resolver), and this file proves the handler actually serves
 * it and keeps serving it. The two together are what the endpoint returns.
 *
 * What this cannot prove: that Railway really injects RAILWAY_GIT_COMMIT_SHA
 * into the container. That is unobservable from here — it is injected per
 * deployment, so it appears in neither `railway variables` nor a local
 * `railway run`. It is verified by curling production after the deploy, and the
 * design fails safe either way: absent variable means `commit: null`, which is
 * a readable "unknown", not a wrong hash.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const appSource = fs.readFileSync(path.join(repoRoot, 'app.js'), 'utf8');

const { getBuildInfo } = require('../../utils/buildInfo');

/** The inline `/health` handler in app.js, isolated from the rest of the file. */
function healthHandlerSource() {
  const start = appSource.indexOf("app.get('/health',");
  expect(start).toBeGreaterThan(-1);
  const end = appSource.indexOf("app.get('/health/", start);
  return appSource.slice(start, end === -1 ? start + 1200 : end);
}

describe('#1767 /health exposes the deployed commit', () => {
  it('the handler builds its response from the buildInfo resolver', () => {
    // The assertion that would have caught the endpoint silently reverting to
    // echoing only the stale BUILD_SHA label.
    expect(healthHandlerSource()).toMatch(/getBuildInfo\(\)/);
  });

  it('app.js imports the resolver, so the handler cannot be a no-op', () => {
    expect(appSource).toMatch(/require\(['"]\.\/utils\/buildInfo['"]\)/);
  });

  it('the resolver module exists where app.js points', () => {
    expect(fs.existsSync(path.join(repoRoot, 'utils', 'buildInfo.js'))).toBe(true);
  });

  /**
   * Railway's configured healthcheckPath is `/health` (railway.toml), so this
   * response is also the deploy gate. A change that broke its contract would
   * fail deploys, which makes backward compatibility a real constraint rather
   * than politeness.
   */
  describe('backward compatibility, because this is also the deploy healthcheck', () => {
    it('railway.toml still points its healthcheck at /health', () => {
      const toml = fs.readFileSync(path.join(repoRoot, 'railway.toml'), 'utf8');
      expect(toml).toMatch(/healthcheckPath\s*=\s*"\/health"/);
    });

    it('status and message are unchanged', () => {
      const src = healthHandlerSource();
      expect(src).toMatch(/status:\s*'ok'/);
      expect(src).toMatch(/message:\s*'Server is running'/);
    });

    it('the pre-existing build field is still served', () => {
      // Dropping it would be a silent breaking change for anything already
      // parsing this response.
      expect(healthHandlerSource()).toMatch(/build:\s*process\.env\.BUILD_SHA/);
    });

    it('still responds 200', () => {
      expect(healthHandlerSource()).toMatch(/res\.status\(200\)/);
    });
  });

  /**
   * The whole point of the change, restated as a property of the served object:
   * a consumer can distinguish "running commit X" from "does not know", and can
   * never be handed a label dressed as a commit.
   */
  describe('what a verifier can conclude from the response', () => {
    const PROD_LABELS = {
      BUILD_SHA: 'v3-requirejwt',
      BUILD_REVISION: 'v2-mcp-fix',
      BUILD_TIME: '20260511034729',
    };

    it('with a real deploy, commit is comparable to a git SHA', () => {
      const body = getBuildInfo({
        ...PROD_LABELS,
        RAILWAY_GIT_COMMIT_SHA: 'c6ff80ae09cf80a530317cd8ac5a4d97b107ca42',
      });
      expect(body.commit).toMatch(/^[0-9a-f]{7,40}$/);
    });

    it('with production as it stands today, commit is null — not v3-requirejwt', () => {
      // This is the state before Railway's git variable reaches the container.
      // It must read as "unknown", never as a commit, because the labels are
      // frozen (BUILD_TIME is 11 May 2026) and a frozen hash gets trusted.
      const body = getBuildInfo(PROD_LABELS);
      expect(body.commit).toBeNull();
      expect(body.labels.buildSha).toBe('v3-requirejwt');
      expect(Object.values(body)).not.toContain('v3-requirejwt');
    });
  });
});
