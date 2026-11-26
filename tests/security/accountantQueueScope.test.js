/**
 * Issue #1217: the Fundraise sidebar's "Accountant Review" link dead-ends.
 *
 * #1217 diagnoses this as frontend routing (a silent fallback to /dashboard
 * instead of the app's real 404), and says the backend endpoints "exist and are
 * presumably what this page should list". The routing part is frontend and not
 * fixable here. But the backend half of that assumption does not hold: the
 * queue endpoint could never have served the session in the repro, and it
 * carries a cross-tenant read on the way.
 *
 * DEFECT 1 — super_admin and founder are route-allowed but 403'd by the handler
 *
 * routes/v1/accountantRoutes.js:14 gates GET /queue on
 *   ['super_admin', 'admin', 'founder', 'accountant']
 * while accountantController.getQueue branches on only two of those:
 *
 *     if (role === 'accountant') { ... }
 *     else if (role === 'admin') { ... }
 *     else { return res.status(403) ... 'Accountant or admin role required' }
 *
 * So `super_admin` — the exact role in #1217's repro — and `founder` clear the
 * route gate and are then refused by the handler. Whatever the frontend did
 * with the response, there was no queue to render. Two role lists for one
 * endpoint, disagreeing, is the #1007/#1008 shape.
 *
 * DEFECT 2 — no company scoping at all
 *
 * Both surviving branches build `filter = {}` or `{ status }`, with no company
 * term anywhere, and `AccountantQueue` rows carry `companyId`. So an `admin`
 * saw EVERY company's 409A review queue — and since #1007/#1008 `admin` is
 * company-scoped, not platform-wide, that is a cross-tenant read of other
 * companies' valuations, enriched with their `fairMarketValue` and
 * `businessContext`. A 409A fair market value is among the most
 * commercially-sensitive numbers a startup has.
 *
 * The accountant branch is the deliberate exception: an external accountant is
 * engaged ACROSS companies, so their scope is assignment, not company — which
 * the handler already applies via `assignedAccountantId`.
 */

jest.mock('../../models/AccountantQueue', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
}));

jest.mock('../../models/Valuation409A', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

const AccountantQueue = require('../../models/AccountantQueue');
const Valuation409A = require('../../models/Valuation409A');
const controller = require('../../controllers/accountantController');

const OWN = 'ainative-studio';
const RIVAL = 'spacetime-industries';

const QUEUE = [
  { queueId: 'q1', companyId: OWN, valuationId: 'v1', status: 'unassigned', assignedAccountantId: null, queuedAt: '2026-11-26T10:00:00Z' },
  { queueId: 'q2', companyId: OWN, valuationId: 'v2', status: 'in_review', assignedAccountantId: 'acct_1', queuedAt: '2026-11-26T11:00:00Z' },
  { queueId: 'q3', companyId: RIVAL, valuationId: 'v3', status: 'unassigned', assignedAccountantId: null, queuedAt: '2026-11-26T12:00:00Z' },
  // The sibling-prefix tenant: ZeroDB substring-matches on reads (#979).
  { queueId: 'q4', companyId: `${OWN}-team`, valuationId: 'v4', status: 'unassigned', assignedAccountantId: null, queuedAt: '2026-11-26T13:00:00Z' },
];

const VALUATIONS = {
  v1: { valuationId: 'v1', companyId: OWN, status: 'pending', fairMarketValue: 1.23 },
  v2: { valuationId: 'v2', companyId: OWN, status: 'pending', fairMarketValue: 2.34 },
  v3: { valuationId: 'v3', companyId: RIVAL, status: 'pending', fairMarketValue: 9.99, businessContext: 'rival secret' },
  v4: { valuationId: 'v4', companyId: `${OWN}-team`, status: 'pending', fairMarketValue: 4.56 },
};

function mockReqRes(user, query = {}) {
  return {
    req: { params: {}, body: {}, query, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const bodyOf = (res) => res.json.mock.calls[0][0];
const queueIdsOf = (res) => {
  const b = bodyOf(res);
  const list = b.queue || b.data || b.items || [];
  return (Array.isArray(list) ? list : []).map((q) => q.queueId).sort();
};
const statusesOf = (res) => res.status.mock.calls.map((c) => c[0]);

beforeEach(() => {
  jest.clearAllMocks();
  // Honours one equality key, as ZeroDB does — a mock that ignored the filter
  // would make the scoping assertions unfalsifiable.
  AccountantQueue.find.mockImplementation(async (filter) => QUEUE.filter((q) => {
    if (filter?.companyId !== undefined && q.companyId !== filter.companyId) return false;
    if (filter?.status !== undefined && q.status !== filter.status) return false;
    return true;
  }));
  Valuation409A.findOne.mockImplementation(async (f) => VALUATIONS[f?.valuationId] || null);
});

describe('#1217 defect 1 — every role the route admits must be served', () => {
  // The route gate and the handler disagreed, so two of the four allowed roles
  // got a 403 from inside the handler.
  it('serves super_admin — the role in the repro', async () => {
    const { req, res } = mockReqRes({ userId: 'u_sa', role: 'super_admin', companyId: OWN });
    await controller.getQueue(req, res);

    // The success path is a bare `res.json(...)` with no explicit status, so
    // "served" is asserted as "did not refuse and returned a data array" —
    // asserting `res.status(200)` would fail on a handler that is working.
    expect(statusesOf(res)).not.toContain(403);
    expect(Array.isArray(bodyOf(res).data)).toBe(true);
  });

  it('serves founder', async () => {
    const { req, res } = mockReqRes({ userId: 'u_f', role: 'founder', companyId: OWN });
    await controller.getQueue(req, res);

    expect(statusesOf(res)).not.toContain(403);
    expect(Array.isArray(bodyOf(res).data)).toBe(true);
  });

  it('still serves admin and accountant', async () => {
    for (const role of ['admin', 'accountant']) {
      const { req, res } = mockReqRes({ userId: 'acct_1', role, companyId: OWN });
      await controller.getQueue(req, res);
      expect(statusesOf(res)).not.toContain(403);
    }
  });

  it('still refuses a role the route would never admit', async () => {
    // Belt and braces: hasRole is the primary gate, but the handler must not
    // become permissive just because its role list grew.
    const { req, res } = mockReqRes({ userId: 'u_e', role: 'employee', companyId: OWN });
    await controller.getQueue(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('#1217 defect 2 — the queue must be scoped to the caller\'s company', () => {
  it('does not show an admin another company\'s queue items', async () => {
    // `admin` is company-scoped since #1007/#1008. Pre-fix this returned every
    // company's 409A review queue.
    const { req, res } = mockReqRes({ userId: 'u_a', role: 'admin', companyId: OWN });
    await controller.getQueue(req, res);

    expect(queueIdsOf(res)).toEqual(['q1', 'q2']);
  });

  it('does not leak a rival\'s fair market value or business context', async () => {
    // A 409A FMV is among the most commercially-sensitive numbers a startup
    // has, and the handler enriches each row with it.
    const { req, res } = mockReqRes({ userId: 'u_a', role: 'admin', companyId: OWN });
    await controller.getQueue(req, res);

    const serialised = JSON.stringify(bodyOf(res));
    expect(serialised).not.toContain('rival secret');
    expect(serialised).not.toContain('9.99');
    expect(serialised).not.toContain(RIVAL);
  });

  it('drops a sibling-prefix tenant (#979 substring matching)', async () => {
    const { req, res } = mockReqRes({ userId: 'u_a', role: 'admin', companyId: OWN });
    await controller.getQueue(req, res);

    expect(queueIdsOf(res)).not.toContain('q4');
  });

  it('scopes founder the same way as admin', async () => {
    const { req, res } = mockReqRes({ userId: 'u_f', role: 'founder', companyId: OWN });
    await controller.getQueue(req, res);

    expect(queueIdsOf(res)).toEqual(['q1', 'q2']);
  });

  it('lets super_admin see across companies — the platform tier', async () => {
    // Only super_admin is platform-wide (#1007/#1008). Narrowing it would
    // remove a legitimate capability, which is the mistake #1007 warns about.
    const { req, res } = mockReqRes({ userId: 'u_sa', role: 'super_admin', companyId: OWN });
    await controller.getQueue(req, res);

    expect(queueIdsOf(res)).toEqual(['q1', 'q2', 'q3', 'q4']);
  });

  it('refuses a company-scoped caller with no company rather than showing everything', async () => {
    // #970: scope that cannot be established is denied, not treated as a
    // wildcard. An unscoped admin returning the whole platform is the bug.
    const { req, res } = mockReqRes({ userId: 'u_a', role: 'admin' });
    await controller.getQueue(req, res);

    expect(queueIdsOf(res)).toEqual([]);
    // Same response shape as a successful empty result, so a client cannot
    // distinguish "no scope" from "no items" by the keys it receives.
    expect(bodyOf(res)).toEqual({ success: true, data: [], total: 0 });
  });

  it('still honours a status filter within the company scope', async () => {
    const { req, res } = mockReqRes({ userId: 'u_a', role: 'admin', companyId: OWN }, { status: 'unassigned' });
    await controller.getQueue(req, res);

    expect(queueIdsOf(res)).toEqual(['q1']);
  });
});

describe('#1217 the accountant exception is deliberate and preserved', () => {
  // An external accountant is engaged ACROSS companies, so their scope is
  // ASSIGNMENT, not company — which the handler already applied. Scoping them
  // by company would break the very workflow this endpoint exists for.
  it('shows an accountant their own assigned items plus unassigned', async () => {
    const { req, res } = mockReqRes({ userId: 'acct_1', role: 'accountant', companyId: null });
    await controller.getQueue(req, res);

    // q2 is assigned to acct_1; q1/q3/q4 are unassigned.
    expect(queueIdsOf(res)).toEqual(['q1', 'q2', 'q3', 'q4']);
  });

  it('does not show an accountant another accountant\'s assigned item', async () => {
    const { req, res } = mockReqRes({ userId: 'acct_2', role: 'accountant', companyId: null });
    await controller.getQueue(req, res);

    expect(queueIdsOf(res)).not.toContain('q2');
  });
});

describe('#1217 route and handler role lists must not drift apart again', () => {
  const routesSource = require('fs').readFileSync(
    require('path').join(__dirname, '../../routes/v1/accountantRoutes.js'),
    'utf8'
  );

  it('every role on the GET /queue route is handled, not 403d, by getQueue', () => {
    // The defect in one assertion: two role lists for one endpoint that
    // disagree. If someone widens the route again, this fails rather than
    // shipping another silently-unreachable page.
    const m = routesSource.match(/router\.get\('\/queue'[\s\S]{0,200}?hasRole\(\[([^\]]+)\]\)/);
    expect(m).toBeTruthy();

    const routeRoles = m[1].split(',').map((r) => r.trim().replace(/'/g, ''));
    const handlerSource = controller.getQueue.toString();

    for (const role of routeRoles) {
      // Either the handler names the role explicitly, or it falls into a
      // company-scoped default that serves rather than refuses.
      expect(handlerSource).toContain(role);
    }
  });
});
