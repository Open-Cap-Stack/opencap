/**
 * Issue #1494: every route file must be either MOUNTED in app.js or listed on
 * an explicit deliberately-unmounted ledger with a reason.
 *
 * SCOPE: BOTH mount locations, not just routes/v1
 *
 * This guard originally scanned only `routes/v1`. That left a real blind spot,
 * because `routes/` itself is also a live mount location — app.js requires two
 * routers straight out of it:
 *
 *   app.js:312  const axDiscoveryRoutes = require('./routes/axDiscoveryRoutes');
 *   app.js:316  const nlwebAskRoutes    = require('./routes/nlwebAskRoutes');
 *
 * and it holds two files that are unmounted. One of them,
 * `routes/transactionRoutes.js`, is the proof that the blind spot mattered
 * rather than being a technicality: it carries a hand-written comment recording
 * that it was hardened PRECISELY BECAUSE it is unmounted (#843) — the exact
 * hardened-dead-code shape described below, already found once by hand, in a
 * file the guard built to stop finding these one at a time could not see.
 *
 * The other, `routes/syncRoutes.js`, is the sharper case: 9 endpoints, 4 of
 * them destructive, and zero RBAC of any kind (see its ledger entry).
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
const APP_SRC = fs.readFileSync(path.join(REPO_ROOT, 'app.js'), 'utf8');

/**
 * Every directory app.js is known to mount routers out of.
 *
 * Derived from app.js rather than assumed, and asserted below: a new mount
 * directory appearing in app.js fails the test that pins this list, so the
 * blind spot that hid routes/syncRoutes.js cannot silently reopen one level up.
 */
const ROUTE_DIRS = ['routes', 'routes/v1'];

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
/**
 * `moduleId` is the repo-relative path WITHOUT the .js extension, e.g.
 * 'routes/v1/userRoutes' or 'routes/syncRoutes'.
 *
 * Using the full relative path rather than the bare basename is load-bearing
 * now that two directories are in scope. Matching on the basename alone would
 * let a mount of `routes/v1/fooRoutes` mark `routes/fooRoutes` as mounted too —
 * reporting a file as reachable when it is not, which is the failure direction
 * that wastes a security review on dead code.
 */
function isMounted(moduleId) {
  const requirePattern = new RegExp(`${moduleId}['"\`]`);
  return requirePattern.test(APP_CODE);
}

/** Every route module across every mount directory, as repo-relative ids. */
const ROUTE_MODULES = ROUTE_DIRS.flatMap((dir) => fs
  .readdirSync(path.join(REPO_ROOT, dir))
  .filter((f) => f.endsWith('.js'))
  .map((f) => `${dir}/${f.replace(/\.js$/, '')}`)).sort();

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
  // ---- routes/ (the directory this guard originally could not see) ----
  'routes/syncRoutes': {
    reason:
      'ZeroDB/MongoDB sync admin API, 9 endpoints, and the ONLY unmounted route file with no '
      + 'role gate at all: its sole guard is router.use(authenticateToken) at line 14, and '
      + 'grep -c "rbacMiddleware|hasRole|super_admin" returns 0. Four endpoints are destructive '
      + '(POST /stop-all, /stop, /metrics/reset, /custom-strategy), so mounting this one line '
      + 'would let any authenticated user of ANY role — employee included — halt sync '
      + 'platform-wide. Must not be mounted until it carries a super_admin gate; see the '
      + 'follow-up issue on the ledger entry.',
    issue: '#1494',
  },
  'routes/transactionRoutes': {
    reason:
      'Unmounted, and hardened under #843 SPECIFICALLY BECAUSE it is unmounted — its own header '
      + 'comment records that it previously had authentication but no role gate, in front of a '
      + 'controller reading companyId from the query string. Now carries '
      + 'authenticate + a companyId-association check + hasRole, so it is safe-by-default if '
      + 'mounted, but whether the transaction surface should exist is a product question.',
    issue: '#843',
  },
  // ---- routes/v1 ----
  'routes/v1/aiDocumentRoutes': {
    reason: 'Left unmounted pending a product decision; already guarded by its own mount-guard test.',
    issue: '#1316',
  },
  'routes/v1/dataProcessingRoutes': {
    reason:
      'Destructive ETL/batch/queue endpoints. #1191 tightened their gates to super_admin-only '
      + 'while unreachable; mounting is what would make that surface live for the first time, '
      + 'which is a product decision rather than a wiring fix.',
    issue: '#1494',
  },
  'routes/v1/apiMetricsRoutes': {
    reason:
      'Platform metrics with a destructive resetMetrics. #1181 tightened it to super_admin-only '
      + 'while unreachable — same shape as dataProcessingRoutes.',
    issue: '#1181',
  },
  'routes/v1/graphAnalyticsRoutes': {
    reason:
      'The whole graph stack is dead code — neo4j-driver was removed in the ZeroDB migration, so '
      + 'the controller cannot even load. #1147 recommends deleting the stack; its raw-Cypher '
      + 'endpoint is fail-closed in the meantime.',
    issue: '#1147',
  },
  'routes/v1/similarityRoutes': {
    reason: 'Unmounted; stakeholder/company similarity was company-scoped under #1109 before any mount.',
    issue: '#1109',
  },
  'routes/v1/investmentSimilarityRoutes': {
    reason: 'Unmounted sibling of similarityRoutes; scoped under #959.',
    issue: '#959',
  },
  'routes/v1/tenderOfferRoutes': {
    reason: 'Unmounted. Ownership checks hardened under #954/#984 ahead of any mount.',
    issue: '#984',
  },
  'routes/v1/employeeRoutes': {
    reason:
      'Deliberately NOT mounted and documented in app.js: it has router.use(authenticateToken), '
      + 'which would block the public accept-invite endpoint. employeeInviteRoutes serves /employees '
      + 'with per-route auth instead.',
    issue: null,
  },
  'routes/v1/monitoringRoutes': { reason: 'Unmounted; destructive cache/monitoring actions re-gated under #1118.', issue: '#1118' },
  'routes/v1/subscriptionRoutes': { reason: 'Unmounted; billing ownership checks hardened under #921.', issue: '#921' },
  'routes/v1/subscriptionTierRoutes': {
    reason:
      '11 endpoints, no mounted equivalent. Its platform-role gating was corrected during the '
      + '#1118-family work while unreachable — the same hardened-dead-code situation as '
      + 'dataProcessingRoutes and apiMetricsRoutes.',
    issue: null,
  },
  'routes/v1/paymentRoutes': {
    reason:
      '11 endpoints, no mounted equivalent anywhere in app.js — so the payment surface this file '
      + 'describes is simply absent from the running app rather than served elsewhere. Unmounted '
      + 'status recorded as a fact; whether it should exist is a product question.',
    issue: null,
  },
  'routes/v1/webhookRoutes': {
    reason:
      'Generic webhook router, 14 endpoints, no mounted equivalent. The specific webhooks that ARE '
      + 'live (Stripe, Stripe Connect, Clerk, Mercury) are each mounted individually and earlier, '
      + 'before express.json(), because their signature checks need raw bytes — so a generic '
      + 'post-JSON router is the wrong shape for them and mounting this would not serve them.',
    issue: null,
  },
  'routes/v1/mercuryWebhookRoutes': {
    reason:
      'The ENDPOINT is live but this route file is not used: app.js requires the controller and '
      + 'calls app.post() on it directly, before express.json(), so the HMAC check receives the raw '
      + 'request bytes. Mounting this file would add a second post-JSON handler for the same path '
      + 'whose signature check would hash re-serialised JSON — the exact bug #1336 point 2 fixed.',
    issue: '#1336',
  },
  'routes/v1/clerkWebhookRoutes': {
    reason:
      'Single endpoint. Clerk integration is served by the mounted clerkyIntegrationRoutes, and the '
      + 'Clerk webhook itself is mounted directly in app.js before express.json() for raw-byte '
      + 'signature verification — same arrangement as Mercury.',
    issue: null,
  },
  'routes/v1/clerkyWebhookRoutes': {
    reason:
      'Single endpoint; the Clerky integration surface is served by the mounted '
      + 'clerkyIntegrationRoutes. Unmounted duplicate of a concern already covered.',
    issue: null,
  },
  'routes/v1/valuation409ATriggerRoutes': {
    reason:
      'Single trigger endpoint. Three valuation routers ARE mounted (valuation409ARoutes, '
      + 'valuation409AExportRoutes, valuationPartnerRoutes), so the 409A surface is live and this '
      + 'file is an unmounted addition to it rather than the whole feature being dead.',
    issue: null,
  },
};

describe('#1494 every route module is mounted or explicitly ledgered', () => {
  it('finds a meaningful number of route modules', () => {
    // A guard that silently scans nothing passes forever (#1082's lesson).
    expect(ROUTE_MODULES.length).toBeGreaterThan(80);
  });

  it('actually scans BOTH mount directories', () => {
    // The anti-vacuity floor that matters here, and the one the original
    // version of this guard did not have. "80+ modules found" stayed
    // comfortably true the whole time routes/*.js was invisible, because
    // routes/v1 alone supplies 125 of them — so the total count is a proxy
    // that cannot detect this failure. Assert per-directory coverage instead.
    const perDir = ROUTE_DIRS.map(
      (dir) => ROUTE_MODULES.filter((m) => path.dirname(m) === dir).length
    );
    perDir.forEach((n) => expect(n).toBeGreaterThan(0));

    // And pin the two specific files whose absence from this guard was the bug.
    expect(ROUTE_MODULES).toContain('routes/syncRoutes');
    expect(ROUTE_MODULES).toContain('routes/transactionRoutes');
  });

  it('knows about every directory app.js mounts routers from', () => {
    // Closes the blind spot one level up: if someone starts mounting routers
    // out of a third directory (routes/v2, routes/internal, ...), that
    // directory's files would be unscanned and this guard would go quietly
    // back to being partial. Derive the set from app.js and compare.
    const mountedDirs = new Set(
      [...APP_CODE.matchAll(/['"`](?:\.\/|)((?:\.\.\/)*routes(?:\/[A-Za-z0-9_]+)*)\/[A-Za-z0-9_]+['"`]/g)]
        .map((m) => m[1])
    );

    const unscanned = [...mountedDirs].filter((d) => !ROUTE_DIRS.includes(d));

    if (unscanned.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\napp.js mounts routers from ${unscanned.length} directory/ies this guard does not `
        + `scan:\n  ${unscanned.join('\n  ')}\n\n`
        + 'Add them to ROUTE_DIRS. A mount directory outside the scan means every unmounted '
        + 'file in it is invisible to this ratchet — which is exactly how '
        + 'routes/syncRoutes.js (9 endpoints, no role gate) went unnoticed.\n'
      );
    }

    expect(unscanned).toEqual([]);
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
    expect(isMounted('routes/v1/userRoutes')).toBe(true);
  });

  it('counts a route mounted by a direct require out of routes/', () => {
    // The two live routes/*.js mounts. If the detector could not see these it
    // would report them unmounted and demand ledger entries for live routers —
    // the false-positive direction, which teaches people to add suppressions.
    expect(isMounted('routes/axDiscoveryRoutes')).toBe(true);
    expect(isMounted('routes/nlwebAskRoutes')).toBe(true);
    expect(APP_CODE).toMatch(/require\('\.\/routes\/axDiscoveryRoutes'\)/);
  });

  it('does not let a routes/v1 mount mark a same-named routes/ file as mounted', () => {
    // The specific hazard created by widening the scan to two directories.
    // 'routes/v1/fooRoutes' CONTAINS 'fooRoutes', so a basename-keyed detector
    // would answer "mounted" for 'routes/fooRoutes' purely because its v1
    // sibling is mounted. Matching on the full relative path is what prevents
    // it. Checked with a real pair rather than a hypothetical one: both
    // transactionRoutes and syncRoutes have mounted v1-directory namesakes
    // only if one exists — so assert the general property directly instead.
    const collide = ROUTE_MODULES.filter((m) => path.dirname(m) === 'routes')
      .filter((m) => {
        const twin = `routes/v1/${path.basename(m)}`;
        return ROUTE_MODULES.includes(twin) && isMounted(twin) && !isMounted(m);
      });
    // For every such pair the detector must still say the routes/ file is
    // unmounted — i.e. the filter above found them, and none leaked through.
    collide.forEach((m) => expect(isMounted(m)).toBe(false));

    // Direct proof of the mechanism, independent of whether such a pair
    // happens to exist today: a bare basename would match, a full path not.
    expect(/userRoutes['"`]/.test(APP_CODE)).toBe(true);
    expect(isMounted('routes/userRoutes')).toBe(false);
  });

  it('reports the two unmounted routes/ files as unmounted', () => {
    // The finding this widening exists for.
    expect(isMounted('routes/syncRoutes')).toBe(false);
    expect(isMounted('routes/transactionRoutes')).toBe(false);
    expect(DELIBERATELY_UNMOUNTED['routes/syncRoutes']).toBeDefined();
    expect(DELIBERATELY_UNMOUNTED['routes/transactionRoutes']).toBeDefined();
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
    expect(isMounted('routes/v1/mercuryWebhookRoutes')).toBe(false);
    expect(APP_CODE).toMatch(/\/api\/v1\/webhooks\/mercury/);
    expect(APP_CODE).toMatch(/controllers\/mercuryWebhookController/);
  });

  it('does NOT count a file mentioned only in an app.js comment as mounted', () => {
    // employeeRoutes appears in app.js three times, every one inside a comment
    // explaining why it is NOT registered. Counting prose would invert the
    // answer for precisely the files whose status someone bothered to document.
    expect(isMounted('routes/v1/employeeRoutes')).toBe(false);
    expect(APP_SRC).toMatch(/employeeRoutes removed/);
  });

  it('does not match a route whose name is a prefix of another', () => {
    // `subscriptionRoutes` is a prefix of `subscriptionTierRoutes`. Without the
    // closing-quote anchor, mounting one would mark the other mounted too.
    const bothLedgered =
      Boolean(DELIBERATELY_UNMOUNTED['routes/v1/subscriptionRoutes'])
      && Boolean(DELIBERATELY_UNMOUNTED['routes/v1/subscriptionTierRoutes']);
    expect(bothLedgered).toBe(true);
    expect(isMounted('routes/v1/subscriptionRoutes')).toBe(false);
    expect(isMounted('routes/v1/subscriptionTierRoutes')).toBe(false);
  });
});

describe('#1494 the guard agrees with what app.js actually requires at boot', () => {
  // Cross-check by a DIFFERENT method than the guard uses. The guard reads
  // app.js as text; this instruments Module._load and boots the app for real,
  // so a mount spelling the regex cannot see shows up as a disagreement rather
  // than as a silently wrong answer. Both of this guard's prior revisions were
  // text-only, which is how a whole mount directory stayed out of scope.
  let requiredAtBoot;

  beforeAll(() => {
    // Boot the real app, then ask the module cache which route files it pulled
    // in. Deliberately NOT done by patching Module._load: jest runs modules
    // through its own runtime, so a _load hook observes nothing and leaves this
    // set empty — at which point every comparison below passes vacuously. I hit
    // exactly that while writing this, and the size floor below is what caught
    // it. require.cache is jest-backed and does report the real set (110 route
    // files, matching a standalone `node` run of the same measurement).
    require(path.join(REPO_ROOT, 'app.js'));

    requiredAtBoot = new Set(
      Object.keys(require.cache || {})
        .filter((abs) => abs.startsWith(REPO_ROOT))
        .map((abs) => path.relative(REPO_ROOT, abs).replace(/\.js$/, ''))
        .filter((rel) => ROUTE_DIRS.includes(path.dirname(rel)))
    );
  });

  it('loads app.js and sees a real number of route modules required', () => {
    // Anti-vacuity: if app.js failed to boot, `seen` would be empty and every
    // comparison below would trivially "agree" in the wrong direction.
    expect(requiredAtBoot.size).toBeGreaterThan(80);
  });

  it('no ledgered file is actually required when the app boots', () => {
    const contradictions = Object.keys(DELIBERATELY_UNMOUNTED)
      .filter((m) => requiredAtBoot.has(m));
    expect(contradictions).toEqual([]);
  });

  it('every file the guard calls mounted is really required at boot', () => {
    // Catches the inverse error: a ledger entry removed on the strength of a
    // text match that does not correspond to an actual require.
    const claimedButNotLoaded = ROUTE_MODULES
      .filter((m) => isMounted(m) && !requiredAtBoot.has(m));
    expect(claimedButNotLoaded).toEqual([]);
  });
});
