const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const integrationModuleController = require('../../controllers/integrationController');
const logger = require('../../utils/logger');

// Apply authentication middleware to all routes
router.use(authenticateToken);

/**
 * Issue #2040 part 1: the path was DOUBLED.
 *
 * `app.js:1189` mounts this router at `/api/v1/integration-modules` and the
 * route below declared `/integration-modules`, so the only live path was
 *
 *     POST /api/v1/integration-modules/integration-modules
 *
 * Each half was individually sensible and they were wrong composed — which is
 * why this has to be verified against a real express app rather than by
 * reading either file on its own.
 *
 * WHY AN UNAUTHENTICATED PROBE CANNOT CHECK THIS
 *
 * `router.use(authenticateToken)` above runs BEFORE route matching, so every
 * path under the mount answers 401 whether or not it exists. Measured against
 * production before the fix:
 *
 *     POST /api/v1/integration-modules/integration-modules  -> 401
 *     POST /api/v1/integration-modules                      -> 401
 *     POST /api/v1/integration-modules/totally-bogus-xyz    -> 401
 *
 * So a curl-based check gives a false confirmation in BOTH directions, and
 * #2040's filer was right to walk the router in-process instead. Anyone
 * verifying a future change here needs the same approach.
 *
 * THE ALIAS IS PRECAUTIONARY, AND THE MEASUREMENT SAYS SO
 *
 * Nothing in this repo calls either path — no frontend, script, MCP tool or
 * test references `integration-modules` outside these two files. So the
 * doubled path is very likely unused and a bare rename would probably be
 * safe. "Probably" is the operative word: there is no read endpoint and no
 * request log to consult, so an EXTERNAL caller cannot be ruled out, and the
 * cost of being wrong is a silent 404 on a write path. One extra route line
 * is cheaper than that, so the old path stays as a deprecated alias.
 *
 * Both paths carry the IDENTICAL role gate, declared once in a shared
 * constant rather than written twice. An alias that quietly dropped
 * `hasRole` would turn a path cleanup into a privilege hole — the #1494-family
 * shape where wiring something up is the act that enlarges the surface.
 */
const requireAdmin = hasRole(['super_admin', 'admin']);

const CANONICAL_PATH = '/api/v1/integration-modules';

/**
 * Issue #2040: make the deprecation OBSERVABLE, not just commented.
 *
 * #2053 kept the doubled path as an alias and recorded the deprecation in a
 * source comment alone. The comment is invisible to the callers who need to
 * migrate, and — more importantly — to us.
 *
 * The alias exists because an external caller "cannot be ruled out": there is
 * no read endpoint and no request log to consult. That same absence is why the
 * removal condition #2053 wrote down — "once a release has passed and nothing
 * is observed calling it" — was not evaluable, which would have made the alias
 * permanent by default. A logged warning is what turns "nothing is observed
 * calling it" from an assumption into an observation.
 *
 * Two signals for two audiences: RFC 8594 `Deprecation`/`Sunset` headers tell
 * the CALLER (with `Link` naming the replacement, since a bare `Deprecation:
 * true` says "you are wrong" without saying what to do), and the log line
 * tells us. Applied ONLY to the alias — a signal on the canonical path would
 * tell correct callers they are wrong, so the test asserts its absence there.
 */
function announceDeprecatedAlias(req, res, next) {
  res.set('Deprecation', 'true');
  res.set('Sunset', `${CANONICAL_PATH} supersedes this path`);
  res.set('Link', `<${CANONICAL_PATH}>; rel="successor-version"`);
  logger.warn(
    `[#2040] deprecated integration-modules alias called; use POST ${CANONICAL_PATH}`,
    { path: req.originalUrl, method: req.method }
  );
  next();
}

// Canonical path: POST /api/v1/integration-modules
router.post('/', requireAdmin, integrationModuleController.createIntegrationModule);

// DEPRECATED alias for the pre-#2040 doubled path. Remove once a release has
// passed and the warning above is not observed in logs.
router.post(
  '/integration-modules',
  requireAdmin,
  announceDeprecatedAlias,
  integrationModuleController.createIntegrationModule
);

// Add more routes for integration module-related functionality here

module.exports = router;
