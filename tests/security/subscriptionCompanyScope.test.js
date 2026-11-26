/**
 * Regression tests for #921 — subscription billing IDOR.
 *
 * Every single-record subscription handler reached SubscriptionService by `:id`
 * alone, with no comparison against the caller's company, behind a role gate
 * (`['super_admin','admin']`) that only proves the caller is an admin at SOME
 * company. Since #1007/#1008 `admin` is a per-company role, so an admin at
 * Company A could read, modify, cancel, pause, resume, reactivate or renew
 * Company B's billing subscription by guessing an id (`SUB-` + 8 hex).
 *
 * #921 IS A LANDMINE, NOT A LIVE IDOR — and that correction is asserted below
 * rather than left in a comment. `routes/v1/subscriptionRoutes.js` is required
 * by nothing: zero references outside its own file, and `subscriptionController`
 * is referenced only by its own tests. Production answers 401 on
 * `/api/v1/subscriptions/*`, but 401 is ALSO what a garbage path returns — the
 * global auth middleware answers before routing, so a 401 probe proves nothing
 * about whether a route exists. Worth writing down, because treating 401 as
 * evidence of a live route is an easy way to overstate a finding.
 *
 * #921's SCOPE WAS INCOMPLETE. Reading the file rather than the issue's handler
 * list (#1187's lesson) turned up four more gaps:
 *
 *   createSubscription   passed raw req.body, and the service reads companyId
 *                        out of it — so an admin could provision a subscription
 *                        FOR another company, or bill a competitor onto a plan.
 *   checkFeatureAccess   companyId straight from the query, no check.
 *   checkUsageLimit      ditto — and usage is derived from real row counts, so
 *                        it leaked the SIZE of another tenant's cap table.
 *   getSubscriptionStatus ditto — another tenant's plan, period and trial state.
 *   processRenewal       unscoped, and renewal CHARGES the company.
 *
 * AND ONE GAP THAT IS NOT A SCOPING BUG AT ALL. Plan management
 * (POST/PUT/DELETE /plans) was gated at `admin`, but `subscription_plans` has
 * no companyId field — plans are platform-wide pricing objects every tenant
 * subscribes to by planId. So no ownership check is possible, and the fix is
 * the ROLE TIER (#1118/#1181/#1191's class). This is exactly the case where a
 * reviewer looking for the usual companyId comparison finds nothing to add and
 * moves on, so it is asserted explicitly.
 *
 * The guard lives in the SERVICE as well as the controller (#973/#1060), which
 * matters more than usual here: with the router unmounted, the controller is not
 * the only plausible future caller — a billing job or webhook is at least as
 * likely, and would walk past a controller-only check.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn().mockResolvedValue({ rows: [] }),
  insertRow: jest.fn().mockResolvedValue({ rows: [{}] }),
  createTable: jest.fn().mockResolvedValue({})
}));

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  findByIdAndUpdate: jest.fn((m, id, u) => Promise.resolve({ subscriptionId: id, ...u })),
  findByIdAndDelete: jest.fn().mockResolvedValue({ deletedCount: 1 }),
  create: jest.fn((m, d) => Promise.resolve(d)),
  count: jest.fn().mockResolvedValue(0)
}));

const fs = require('fs');
const path = require('path');

const controller = require('../../controllers/subscriptionController');
const SubscriptionService = require('../../services/subscriptionService');
const databaseAdapter = require('../../services/databaseAdapter');

const OWN = 'COMP-OWN-921';
const VICTIM = 'COMP-VICTIM-921';
const SUB_ID = 'SUB-DEADBEEF';

const makeRes = () => {
  const res = {};
  res.json = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  return res;
};

const req = (role, { params = {}, body = {}, query = {}, companyId = OWN } = {}) => ({
  params,
  body,
  query,
  user: companyId
    ? { _id: 'u', userId: 'u', id: 'u', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', role }
});

/** A subscription belonging to the VICTIM company. */
const victimSub = (overrides = {}) => ({
  subscriptionId: SUB_ID,
  row_id: SUB_ID,
  companyId: VICTIM,
  planId: 'PLAN-ENTERPRISE',
  status: 'active',
  quantity: 50,
  ...overrides
});

/** A subscription belonging to the caller's OWN company. */
const ownSub = (overrides = {}) => victimSub({ companyId: OWN, ...overrides });

// Every mutating handler, so a new one cannot be added unguarded without a
// deliberate edit here. Each entry says how to drive it and which service
// write it must NOT reach.
const MUTATIONS = [
  {
    name: 'updateSubscription',
    run: (r, res) => controller.updateSubscription(r, res),
    params: { id: SUB_ID },
    body: { quantity: 1 }
  },
  {
    name: 'cancelSubscription',
    run: (r, res) => controller.cancelSubscription(r, res),
    params: { id: SUB_ID },
    body: { immediate: true, reason: 'hostile' }
  },
  {
    name: 'pauseSubscription',
    run: (r, res) => controller.pauseSubscription(r, res),
    params: { id: SUB_ID },
    body: {}
  },
  {
    name: 'resumeSubscription',
    run: (r, res) => controller.resumeSubscription(r, res),
    params: { id: SUB_ID },
    body: {},
    existing: { status: 'paused' }
  },
  {
    name: 'reactivateSubscription',
    run: (r, res) => controller.reactivateSubscription(r, res),
    params: { id: SUB_ID },
    body: {},
    existing: { status: 'canceled' }
  },
  {
    name: 'processRenewal',
    run: (r, res) => controller.processRenewal(r, res),
    params: { id: SUB_ID },
    body: {}
  }
];

describe('#921 no handler mutates another company\'s subscription', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(MUTATIONS)('$name refuses a cross-company subscription', async ({ run, params, body, existing }) => {
    databaseAdapter.findById.mockResolvedValue(victimSub(existing));
    databaseAdapter.findOne.mockResolvedValue({ planId: 'PLAN-ENTERPRISE', isActive: true });

    const res = makeRes();
    await run(req('admin', { params, body }), res);

    // The write must never happen. Asserting on the WRITE rather than only on
    // the status code is what makes this non-vacuous: a handler that 200s
    // after silently no-op'ing is a different bug, but a handler that 4xx's
    // after already writing is the one that matters.
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it.each(MUTATIONS)('$name still works on the caller\'s OWN subscription', async ({ run, params, body, existing }) => {
    databaseAdapter.findById.mockResolvedValue(ownSub(existing));
    databaseAdapter.findOne.mockResolvedValue({ planId: 'PLAN-ENTERPRISE', isActive: true, interval: 'month' });

    const res = makeRes();
    await run(req('admin', { params, body }), res);

    // The fix must not break the legitimate path — the trap where narrowing
    // removes the access a role actually relied on.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
  });

  it.each(MUTATIONS)('$name refuses a scopeless caller outright', async ({ run, params, body, existing }) => {
    databaseAdapter.findById.mockResolvedValue(victimSub(existing));

    const res = makeRes();
    await run(req('admin', { params, body, companyId: null }), res);

    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it.each(MUTATIONS)('$name lets a super_admin act across companies', async ({ run, params, body, existing }) => {
    databaseAdapter.findById.mockResolvedValue(victimSub(existing));
    databaseAdapter.findOne.mockResolvedValue({ planId: 'PLAN-ENTERPRISE', isActive: true, interval: 'month' });

    const res = makeRes();
    await run(req('super_admin', { params, body }), res);

    // Operating on any tenant's billing is a legitimate platform action.
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe('#921 getSubscription conceals existence rather than refusing', () => {
  beforeEach(() => jest.clearAllMocks());

  it('404s on a cross-company id, not 403', async () => {
    databaseAdapter.findById.mockResolvedValue(victimSub());

    const res = makeRes();
    await controller.getSubscription(req('admin', { params: { id: SUB_ID } }), res);

    // 403 would confirm the id names a real subscription at another company.
    // `SUB-` + 8 hex is guessable, so existence itself is the disclosure.
    expect(res.status).toHaveBeenCalledWith(404);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain(VICTIM);
  });

  it('is indistinguishable from a genuinely missing subscription', async () => {
    databaseAdapter.findById.mockResolvedValue(null);

    const res = makeRes();
    await controller.getSubscription(req('admin', { params: { id: 'SUB-NOPE' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('returns the caller\'s own subscription', async () => {
    databaseAdapter.findById.mockResolvedValue(ownSub());

    const res = makeRes();
    await controller.getSubscription(req('admin', { params: { id: SUB_ID } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].companyId).toBe(OWN);
  });

  it('lets a super_admin read across companies', async () => {
    databaseAdapter.findById.mockResolvedValue(victimSub());

    const res = makeRes();
    await controller.getSubscription(req('super_admin', { params: { id: SUB_ID } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('accepts a non-lowercase stored super_admin role', async () => {
    // Roles come from a DB user record, not a validated enum (#1007/#1252).
    databaseAdapter.findById.mockResolvedValue(victimSub());

    const res = makeRes();
    await controller.getSubscription(req('Super_Admin', { params: { id: SUB_ID } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe('#921 createSubscription cannot name another company (not in the issue)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findOne.mockResolvedValue({
      planId: 'PLAN-ENTERPRISE', isActive: true, interval: 'month', trialPeriodDays: 0
    });
  });

  it('ignores a body companyId for a company-scoped admin', async () => {
    const res = makeRes();
    await controller.createSubscription(
      req('admin', { body: { companyId: VICTIM, planId: 'PLAN-ENTERPRISE' } }),
      res
    );

    // Otherwise an admin bills a competitor onto a plan they never chose.
    expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN);
  });

  it('ignores every tenancy alias, not just companyId', async () => {
    const res = makeRes();
    await controller.createSubscription(
      req('admin', {
        body: {
          planId: 'PLAN-ENTERPRISE',
          company_id: VICTIM,
          ownerCompany: VICTIM,
          ParentCompanyID: VICTIM
        }
      }),
      res
    );

    const written = databaseAdapter.create.mock.calls[0][1];
    expect(written.companyId).toBe(OWN);
  });

  it('refuses a scopeless caller rather than creating a company-less subscription', async () => {
    const res = makeRes();
    await controller.createSubscription(
      req('admin', { body: { companyId: VICTIM, planId: 'PLAN-ENTERPRISE' }, companyId: null }),
      res
    );

    expect(databaseAdapter.create).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('lets a super_admin provision for another company', async () => {
    const res = makeRes();
    await controller.createSubscription(
      req('super_admin', { body: { companyId: VICTIM, planId: 'PLAN-ENTERPRISE' } }),
      res
    );

    expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(VICTIM);
  });
});

describe('#921 updateSubscription cannot retenant the record', () => {
  beforeEach(() => jest.clearAllMocks());

  it('strips companyId from the update body', async () => {
    databaseAdapter.findById.mockResolvedValue(ownSub());
    databaseAdapter.findOne.mockResolvedValue({ planId: 'PLAN-ENTERPRISE', isActive: true });

    await controller.updateSubscription(
      req('admin', { params: { id: SUB_ID }, body: { companyId: VICTIM, quantity: 2 } }),
      makeRes()
    );

    // An ownership check immediately above a write makes a handler read as
    // complete, so the payload never gets a second look — #1161/#1162/#1168/
    // #1170/#1174. Reassignment is worse than a read leak: after the move,
    // every later ownership comparison agrees the attacker owns it.
    const updates = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
    expect(updates.companyId).toBeUndefined();
    expect(updates.quantity).toBe(2);
  });
});

describe('#921 the three query-param handlers (not in the issue)', () => {
  const QUERY_HANDLERS = [
    { name: 'checkFeatureAccess', run: (r, res) => controller.checkFeatureAccess(r, res), query: { feature: 'sso' } },
    { name: 'checkUsageLimit', run: (r, res) => controller.checkUsageLimit(r, res), query: { limitType: 'stakeholders' } },
    { name: 'getSubscriptionStatus', run: (r, res) => controller.getSubscriptionStatus(r, res), query: {} }
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findOne.mockResolvedValue({
      companyId: OWN, planId: 'PLAN-ENTERPRISE', status: 'active',
      features: [], limits: {}, currentPeriodEnd: new Date()
    });
  });

  it.each(QUERY_HANDLERS)('$name ignores a client-supplied companyId', async ({ run, query }) => {
    const res = makeRes();
    await run(req('admin', { query: { ...query, companyId: VICTIM } }), res);

    // The #950 override shape. Every query that reached the store must have
    // been built with the caller's own company.
    const queried = [
      ...databaseAdapter.findOne.mock.calls,
      ...databaseAdapter.find.mock.calls,
      ...databaseAdapter.count.mock.calls
    ].map((c) => c[1]);

    expect(queried.length).toBeGreaterThan(0);
    for (const q of queried) {
      if (q && 'companyId' in q) expect(q.companyId).toBe(OWN);
    }
  });

  it.each(QUERY_HANDLERS)('$name refuses a scopeless caller', async ({ run, query }) => {
    const res = makeRes();
    await run(req('admin', { query: { ...query, companyId: VICTIM }, companyId: null }), res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it.each(QUERY_HANDLERS)('$name lets a super_admin name another company', async ({ run, query }) => {
    const res = makeRes();
    await run(req('super_admin', { query: { ...query, companyId: VICTIM } }), res);

    expect(res.status).not.toHaveBeenCalledWith(403);
  });
});

describe('#921 plan writes are platform-only — a ROLE fix, not a scoping fix', () => {
  // subscription_plans has no companyId, so there is nothing to compare and a
  // reviewer hunting for the usual fix finds nothing to add (#1094's shape).
  // The bug is the tier: writes were at `admin`, which #1007/#1008 confined to
  // a single company, so one tenant's admin could rewrite or DELETE the plan
  // every other tenant is billed on.
  const routesSrc = fs.readFileSync(
    path.join(__dirname, '../../routes/v1/subscriptionRoutes.js'),
    'utf8'
  );
  const modelSrc = fs.readFileSync(
    path.join(__dirname, '../../models/SubscriptionPlan.js'),
    'utf8'
  );

  const gateFor = (method, routePath) => {
    const re = new RegExp(
      `router\\.${method}\\('${routePath.replace(/[/:]/g, (m) => '\\' + m)}',\\s*hasRole\\(\\[([^\\]]*)\\]\\)`
    );
    const m = routesSrc.match(re);
    expect(m).not.toBeNull();
    return m[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean);
  };

  it('plans really are platform-wide (no tenancy field to check)', () => {
    expect(modelSrc).toContain("tableName: 'subscription_plans'");
    expect(modelSrc).not.toMatch(/companyId\s*:/);
  });

  it.each([['post', '/plans'], ['put', '/plans/:id'], ['delete', '/plans/:id']])(
    '%s %s is super_admin only',
    (method, routePath) => {
      expect(gateFor(method, routePath)).toEqual(['super_admin']);
    }
  );

  it.each([['get', '/plans'], ['get', '/plans/:id']])(
    '%s %s stays readable by a tenant admin',
    (method, routePath) => {
      // A tenant admin needs the catalogue to choose or display a plan, and the
      // catalogue is already public at GET /api/v1/billing/plans, so narrowing
      // reads would protect nothing while breaking a real need.
      expect(gateFor(method, routePath)).toContain('admin');
    }
  );
});

describe('#921 the guard is in the service, not only the controller (#973/#1060)', () => {
  beforeEach(() => jest.clearAllMocks());

  // With the router unmounted, the controller is not the only plausible future
  // caller. A billing job calling the service directly must not get an
  // unscoped mutation.
  const SERVICE_CALLS = [
    ['getSubscriptionById', (o) => SubscriptionService.getSubscriptionById(SUB_ID, o)],
    ['updateSubscription', (o) => SubscriptionService.updateSubscription(SUB_ID, { quantity: 2 }, o)],
    ['cancelSubscription', (o) => SubscriptionService.cancelSubscription(SUB_ID, o)],
    ['pauseSubscription', (o) => SubscriptionService.pauseSubscription(SUB_ID, o)],
    ['resumeSubscription', (o) => SubscriptionService.resumeSubscription(SUB_ID, o)],
    ['reactivateSubscription', (o) => SubscriptionService.reactivateSubscription(SUB_ID, o)],
    ['processRenewal', (o) => SubscriptionService.processRenewal(SUB_ID, o)]
  ];

  it.each(SERVICE_CALLS)('%s refuses a cross-company companyId', async (name, call) => {
    databaseAdapter.findById.mockResolvedValue(victimSub({ status: 'paused' }));

    if (name === 'getSubscriptionById') {
      await expect(call({ companyId: OWN })).resolves.toBeNull();
    } else {
      await expect(call({ companyId: OWN })).rejects.toThrow(/not found/i);
    }
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('an explicit platform call (no companyId) still reaches the row', async () => {
    databaseAdapter.findById.mockResolvedValue(victimSub());

    await expect(SubscriptionService.getSubscriptionById(SUB_ID, {}))
      .resolves.toMatchObject({ companyId: VICTIM });
  });
});

describe('#921 is a LANDMINE, not a live route — asserted, not assumed', () => {
  // The issue reports a live IDOR. It is not live: routes/v1/
  // subscriptionRoutes.js is required by nothing. Recording the correction in
  // an executable form, so if anything ever mounts it this fails rather than
  // the characterisation going quietly stale.
  //
  // Note on method: production returns 401 for /api/v1/subscriptions/* — but it
  // ALSO returns 401 for a nonsense path, because the global auth middleware
  // answers before routing. A 401 probe is therefore not evidence that a route
  // exists, which is an easy way to overstate a finding.
  const root = path.join(__dirname, '../..');

  const requirersOf = (moduleBasename) => {
    const hits = [];
    const self = path.join(root, 'routes/v1', `${moduleBasename}.js`);
    const scan = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (['node_modules', '.git', 'tests', 'e2e', 'coverage'].includes(entry.name)) continue;
          scan(full);
        } else if (entry.name.endsWith('.js') && full !== self) {
          // Match a real require/path.join reference, not any mention of the
          // name in prose — the loose-substring false positive that would
          // otherwise report an unmounted module as live.
          const src = fs.readFileSync(full, 'utf8');
          if (new RegExp(`(require\\(|path\\.join\\()[^)]*${moduleBasename}`).test(src)) {
            hits.push(path.relative(root, full));
          }
        }
      }
    };
    scan(root);
    return hits;
  };

  it('subscriptionRoutes is not mounted anywhere', () => {
    expect(requirersOf('subscriptionRoutes')).toEqual([]);
  });

  it('the detector would notice a real mount (sanity check on the check)', () => {
    // A verifier that reports "clean" is worth nothing until it has been shown
    // to fail on a known-bad case. documentAuditRoutes IS mounted in app.js.
    expect(requirersOf('documentAuditRoutes')).toContain('app.js');
  });
});
