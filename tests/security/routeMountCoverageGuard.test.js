/**
 * Issue #1494: every routes/v1/*.js must be either MOUNTED in app.js or listed
 * on an explicit deliberately-unmounted ledger with a reason.
 *
 * WHY A GUARD RATHER THAN A FIFTH ONE-LINE MOUNT
 *
 * #1494 is the fourth instance of an identical shape found one file at a time:
 *
 *   #976   digitalSignatureRoutes   — mounted
 *   #1316  aiDocumentRoutes         — deliberately left unmounted, guarded
 *   #1474  documentVersionRoutes    — mounted
 *   #1494  dataProcessingRoutes     — this one
 *
 * A route file that is carefully written and carefully role-gated but never
 * reached is a particular kind of trap. #1494's own retroactive note is the
 * sharpest statement of it: #1191 tightened dataProcessingRoutes' destructive
 * ETL/batch/queue gates from ['super_admin','admin'] to ['super_admin'] only,
 * and #1181 did the same for apiMetricsRoutes — both correct fixes, both
 * hardening code nothing can reach. A correctly-scoped gate on an unreachable
 * route protects nothing today, and the "fixed" label on those issues is
 * load-bearing for a surface nobody has exercised.
 *
 * The danger runs in both directions, which is why the ledger has to carry a
 * REASON rather than just a name:
 *
 *   - unmounted-by-accident: the feature silently does not work, and its
 *     security review was spent on dead code (#976, #1474, this one);
 *   - mounted-by-accident: a destructive surface goes live in a one-line diff
 *     with no review step, which is what #1147 and #1095 were about.
 *
 * WHAT THIS DOES NOT DO
 *
 * It does not mount anything, and deliberately does not decide whether
 * dataProcessingRoutes SHOULD be mounted. #1494 suggests adding the mount, but
 * mounting is the act that makes a destructive ETL surface live for the first
 * time — a product decision, and #1316's precedent is to leave such a file
 * unmounted pending that decision with a guard recording it. Everything
 * currently unmounted is therefore recorded as-is; the guard's job is to stop
 * the set changing silently in either direction.
 */
process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const ROUTES_DIR = path.join(REPO_ROOT, 'routes/v1');
const APP_SRC = fs.readFileSync(path.join(REPO_ROOT, 'app.js'), 'utf8');

/**
 * app.js source with comment lines removed.
 *
 * Load-bearing: two files are MENTIONED in app.js only inside comments
 * explaining why they are NOT registered there (employeeRoutes,
 * mercuryWebhookRoutes). A naive `grep name app.js` counts those as mounted,
 * which is exactly backwards — the comment exists because they are not. So
 * "mounted" is decided from code only.
 */
const APP_CODE = APP_SRC
  .split('\n')
  .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
  .join('\n');

/**
 * Is this route module actually wired into the Express app?
 *
 * Decided by whether app.js requires the route FILE. I initially assumed
 * mercuryWebhookRoutes was a second mechanism — a direct app.use() before
 * express.json() for its raw-bytes HMAC check (#1336) — and wrote a case
 * asserting the detector counted it as mounted. Reading app.js disproved that:
 * line ~164 requires `controllers/mercuryWebhookController` and calls
 * `app.post('/api/v1/webhooks/mercury', ...)` on the CONTROLLER directly. The
 * route file is bypassed entirely.
 *
 * So the endpoint is live while `routes/v1/mercuryWebhookRoutes.js` is genuinely
 * unmounted dead code — a third variant of this bug class, and a more confusing
 * one than the other four, because grepping for the live path finds a mount and
 * grepping for the route file finds nothing. Ledgered as unmounted, with that
 * distinction recorded, since that is what is true.
 */
function isMounted(moduleName) {
  const requirePattern = new RegExp(`routes/v1/${moduleName}['"\`]`);
  return requirePattern.test(APP_CODE);
}

/** Every route module under routes/v1. */
const ROUTE_MODULES = fs
  .readdirSync(ROUTES_DIR)
  .filter((f) => f.endsWith('.js'))
  .map((f) => f.replace(/\.js$/, ''))
  .sort();

/**
 * Route files that are NOT mounted, each with why.
 *
 * Populated from what is actually unmounted today, verified file by file —
 * not assumed. Adding an entry is a deliberate act that should come with a
 * reason someone can disagree with; REMOVING one means the file got mounted,
 * which is the review step these four issues kept discovering was missing.
 *
 * `issue` is the tracking issue where the decision lives, where one exists.
 */
const DELIBERATELY_UNMOUNTED = {
  aiDocumentRoutes: {
    reason: 'Left unmounted pending a product decision; already guarded by its own mount-guard test.',
    issue: '#1316',
  },
  dataProcessingRoutes: {
    reason:
      'Destructive ETL/batch/queue endpoints. #1191 tightened their gates to super_admin-only '
      + 'while unreachable; mounting is what would make that surface live for the first time, '
      + 'which is a product decision rather than a wiring fix.',
    issue: '#1494',
  },
  apiMetricsRoutes: {
    reason:
      'Platform metrics with a destructive resetMetrics. #1181 tightened it to super_admin-only '
      + 'while unreachable — same shape as dataProcessingRoutes.',
    issue: '#1181',
  },
  graphAnalyticsRoutes: {
    reason:
      'The whole graph stack is dead code — neo4j-driver was removed in the ZeroDB migration, so '
      + 'the controller cannot even load. #1147 recommends deleting the stack; its raw-Cypher '
      + 'endpoint is fail-closed in the meantime.',
    issue: '#1147',
  },
  similarityRoutes: {
    reason: 'Unmounted; stakeholder/company similarity was company-scoped under #1109 before any mount.',
    issue: '#1109',
  },
  investmentSimilarityRoutes: {
    reason: 'Unmounted sibling of similarityRoutes; scoped under #959.',
    issue: '#959',
  },
  tenderOfferRoutes: {
    reason: 'Unmounted. Ownership checks hardened under #954/#984 ahead of any mount.',
    issue: '#984',
  },
  documentVersionRoutes: {
    reason: 'Tracked for mounting; see the issue for the decision.',
    issue: '#1474',
  },
  employeeRoutes: {
    reason:
      'Deliberately NOT mounted and documented in app.js: it has router.use(authenticateToken), '
      + 'which would block the public accept-invite endpoint. employeeInviteRoutes serves /employees '
      + 'with per-route auth instead.',
    issue: null,
  },
  monitoringRoutes: { reason: 'Unmounted; destructive cache/monitoring actions re-gated under #1118.', issue: '#1118' },
  subscriptionRoutes: { reason: 'Unmounted; billing ownership checks hardened under #921.', issue: '#921' },
  subscriptionTierRoutes: {
    reason:
      '11 endpoints, no mounted equivalent. Its platform-role gating was corrected during the '
      + '#1118-family work while unreachable — the same hardened-dead-code situation as '
      + 'dataProcessingRoutes and apiMetricsRoutes.',
    issue: null,
  },
  paymentRoutes: {
    reason:
      '11 endpoints, no mounted equivalent anywhere in app.js — so the payment surface this file '
      + 'describes is simply absent from the running app rather than served elsewhere. Unmounted '
      + 'status recorded as a fact; whether it should exist is a product question.',
    issue: null,
  },
  webhookRoutes: {
    reason:
      'Generic webhook router, 14 endpoints, no mounted equivalent. The specific webhooks that ARE '
      + 'live (Stripe, Stripe Connect, Clerk, Mercury) are each mounted individually and earlier, '
      + 'before express.json(), because their signature checks need raw bytes — so a generic '
      + 'post-JSON router is the wrong shape for them and mounting this would not serve them.',
    issue: null,
  },
  mercuryWebhookRoutes: {
    reason:
      'The ENDPOINT is live but this route file is not used: app.js requires the controller and '
      + 'calls app.post() on it directly, before express.json(), so the HMAC check receives the raw '
      + 'request bytes. Mounting this file would add a second post-JSON handler for the same path '
      + 'whose signature check would hash re-serialised JSON — the exact bug #1336 point 2 fixed.',
    issue: '#1336',
  },
  clerkWebhookRoutes: {
    reason:
      'Single endpoint. Clerk integration is served by the mounted clerkyIntegrationRoutes, and the '
      + 'Clerk webhook itself is mounted directly in app.js before express.json() for raw-byte '
      + 'signature verification — same arrangement as Mercury.',
    issue: null,
  },
  clerkyWebhookRoutes: {
    reason:
      'Single endpoint; the Clerky integration surface is served by the mounted '
      + 'clerkyIntegrationRoutes. Unmounted duplicate of a concern already covered.',
    issue: null,
  },
  valuation409ATriggerRoutes: {
    reason:
      'Single trigger endpoint. Three valuation routers ARE mounted (valuation409ARoutes, '
      + 'valuation409AExportRoutes, valuationPartnerRoutes), so the 409A surface is live and this '
      + 'file is an unmounted addition to it rather than the whole feature being dead.',
    issue: null,
  },
};

describe('#1494 every routes/v1 module is mounted or explicitly ledgered', () => {
  it('finds a meaningful number of route modules', () => {
    // A guard that silently scans nothing passes forever (#1082's lesson).
    expect(ROUTE_MODULES.length).toBeGreaterThan(80);
  });

  it('no route module is unmounted without a ledger entry', () => {
    const unexplained = ROUTE_MODULES.filter(
      (m) => !isMounted(m) && !DELIBERATELY_UNMOUNTED[m]
    );

    if (unexplained.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\n${unexplained.length} route file(s) are never mounted in app.js and are not on the `
        + `deliberately-unmounted ledger:\n  ${unexplained.join('\n  ')}\n\n`
        + 'This is the shape found four separate times (#976, #1316, #1474, #1494): a route '
        + 'file written and role-gated but never reached, so its security review was spent on '
        + 'dead code and the feature silently does not work.\n\n'
        + 'Either add the mount to app.js, or add an entry to DELIBERATELY_UNMOUNTED in this '
        + 'file with a reason — stating WHY, because "unmounted" is a decision and the next '
        + 'reader needs to be able to disagree with it.\n'
      );
    }

    expect(unexplained).toEqual([]);
  });

  it('every ledger entry is still genuinely unmounted', () => {
    // The other direction, and the one that matters more: if a ledgered file
    // gets mounted, the entry is now a lie and a destructive surface may have
    // gone live in a one-line diff. #1147 and #1095 are both about exactly
    // that risk.
    const nowMounted = Object.keys(DELIBERATELY_UNMOUNTED).filter((m) => isMounted(m));

    if (nowMounted.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\n${nowMounted.length} route file(s) are on the deliberately-unmounted ledger but ARE `
        + `now mounted:\n  ${nowMounted.join('\n  ')}\n\n`
        + 'If the mount is intended, remove the ledger entry in the same change — and check the '
        + 'reason it carried first. Several of these were hardened WHILE unreachable '
        + '(#1191 dataProcessing, #1181 apiMetrics), so mounting them makes a destructive '
        + 'surface live for the first time and deserves its own review.\n'
      );
    }

    expect(nowMounted).toEqual([]);
  });

  it('every ledger entry carries a non-trivial reason', () => {
    // A ledger of bare names decays into a suppression list. The reason is the
    // artifact that makes the entry reviewable.
    const weak = Object.entries(DELIBERATELY_UNMOUNTED)
      .filter(([, v]) => !v || typeof v.reason !== 'string' || v.reason.trim().length < 15)
      .map(([k]) => k);

    expect(weak).toEqual([]);
  });

  it('the ledger does not list a file that no longer exists', () => {
    // Otherwise a deleted route leaves a stale entry that silently suppresses a
    // future file of the same name.
    const stale = Object.keys(DELIBERATELY_UNMOUNTED).filter(
      (m) => !ROUTE_MODULES.includes(m)
    );
    expect(stale).toEqual([]);
  });
});

describe('#1494 the mount detector is correct in both directions', () => {
  // The detector decides whether a destructive surface is live, so a false
  // answer either way is worse than no guard. Both known-hard cases are pinned.

  it('counts a route mounted via the registration object', () => {
    expect(isMounted('userRoutes')).toBe(true);
  });

  it('reports mercuryWebhookRoutes as unmounted while its ENDPOINT is live', () => {
    // The sharpest case in this file, and one I got wrong first time. app.js
    // mounts the Mercury webhook by requiring the CONTROLLER and calling
    // app.post() on it directly, before express.json(), so its HMAC check gets
    // the raw bytes (#1336). The route FILE is never required.
    //
    // Both halves are therefore true at once: the endpoint is live, and
    // routes/v1/mercuryWebhookRoutes.js is dead code. Asserting both together
    // is what stops the next reader resolving the contradiction the wrong way —
    // by "fixing" the ledger entry and mounting the route file, which would
    // register a SECOND post-JSON handler for the same path whose signature
    // check would then hash re-serialised JSON instead of the raw bytes.
    expect(isMounted('mercuryWebhookRoutes')).toBe(false);
    expect(APP_CODE).toMatch(/\/api\/v1\/webhooks\/mercury/);
    expect(APP_CODE).toMatch(/controllers\/mercuryWebhookController/);
  });

  it('does NOT count a file mentioned only in an app.js comment as mounted', () => {
    // employeeRoutes appears in app.js three times, every one inside a comment
    // explaining why it is NOT registered. Counting prose would invert the
    // answer for precisely the files whose status someone bothered to document.
    expect(isMounted('employeeRoutes')).toBe(false);
    expect(APP_SRC).toMatch(/employeeRoutes removed/);
  });

  it('does not match a route whose name is a prefix of another', () => {
    // `subscriptionRoutes` is a prefix of `subscriptionTierRoutes`. Without the
    // closing-quote anchor, mounting one would mark the other mounted too.
    const bothLedgered =
      Boolean(DELIBERATELY_UNMOUNTED.subscriptionRoutes)
      && Boolean(DELIBERATELY_UNMOUNTED.subscriptionTierRoutes);
    expect(bothLedgered).toBe(true);
    expect(isMounted('subscriptionRoutes')).toBe(false);
    expect(isMounted('subscriptionTierRoutes')).toBe(false);
  });
});
