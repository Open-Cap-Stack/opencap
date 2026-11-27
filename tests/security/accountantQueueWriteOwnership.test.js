/**
 * Issue #1997: three handlers in accountantController read an
 * `accountant_queues` row by `queueId` and act on it with no company-ownership
 * check, so any company's `admin` can seize, advance or count another tenant's
 * 409A review items.
 *
 * WHY THIS NEEDED A NEW FILE RATHER THAN MORE CASES IN THE EXISTING ONE.
 * `tests/security/accountantQueueScope.test.js` is 249 lines of thorough
 * tenancy coverage on this exact table — and every one of its `it(...)` blocks
 * calls `controller.getQueue`. The LIST handler is covered; no by-id or write
 * handler on the table is tested at all. A green, comprehensive scope suite for
 * a different handler is precisely what made these three invisible across five
 * separate sweeps of this file (#1089, #1441, #1223, #1912, #1826).
 *
 * That is #1089's own documented shape, recurring on the table it was filed
 * about — the "list-fixed, by-ID-missed asymmetry". #1089 fixed `getQueueItem`;
 * these three are the remainder.
 *
 * THE DEFECTS
 *
 * 1. `claimQueueItem` — the only condition before the write is
 *
 *        if (item.assignedAccountantId && item.assignedAccountantId !== userId)
 *          return 409 'already claimed by another accountant'
 *
 *    which is a RACE guard, not an authz guard: it passes for any UNASSIGNED
 *    item, another tenant's included. It then performs two writes, and the
 *    second is the one that matters — it stamps the `Valuation409A` row itself
 *    with `assignedAccountantId`, redirecting which accountant is attached to
 *    another company's valuation. The 409A review fee pays out against that
 *    assignment (#1912's surface), so the crossing moves money, not just
 *    visibility.
 *
 * 2. `startReview` — gated on
 *
 *        if (item.assignedAccountantId !== userId && req.user.role !== 'admin')
 *
 *    Two defects in one condition. The bare-string `!== 'admin'` is the
 *    inverted comparison #1441's own comment names as the defect it fixed in
 *    this same file (it refuses a genuine `super_admin`, whose role is not the
 *    string `admin`), and there is no company term at all — so the `admin`
 *    branch is an unconditional cross-tenant bypass.
 *
 * 3. `getStats` — `role === 'accountant' ? { assignedAccountantId } : {}`. The
 *    `{}` branch has no company term, so an `admin` or `founder` receives
 *    platform-wide counts. Its sibling `getQueue` was given both a company
 *    scope AND a fail-closed branch for a company-scoped caller carrying no
 *    company (#1217); `getStats` received neither.
 *
 * `admin` IS COMPANY-SCOPED, which is what makes all three genuine crossings:
 * `middleware/companyScope.js:52` is `PLATFORM_ROLES = new Set(['superadmin',
 * 'super_admin'])`, and that file's comment explains the rename away from
 * `ADMIN_ROLES` specifically so nobody reads `admin` as transcending company
 * boundaries.
 *
 * WHAT EACH TEST ASSERTS, AND WHY IT IS SHAPED THAT WAY. Every cross-tenant
 * case asserts the WRITE DID NOT HAPPEN, not merely that the status code was
 * 403/404. A guard that answers 403 after mutating is the #1202 shape, and a
 * status-only assertion cannot tell the two apart. For `claimQueueItem` the
 * queue write and the valuation write are asserted SEPARATELY, because
 * guarding only the queue row would leave the worse mutation reachable while a
 * single combined assertion still went green.
 *
 * The same-tenant and platform-role cases are here for the same reason: a
 * guard that refuses everything would satisfy every cross-tenant assertion
 * above and break the feature.
 */

jest.mock('../../models/AccountantQueue', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  updateOne: jest.fn(),
  create: jest.fn(),
  countDocuments: jest.fn(),
}));

jest.mock('../../models/Valuation409A', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  updateOne: jest.fn(),
}));

const AccountantQueue = require('../../models/AccountantQueue');
const Valuation409A = require('../../models/Valuation409A');
const controller = require('../../controllers/accountantController');

// Real tenant ids, used READ-ONLY as fixture values — these are the two
// companies the existing sibling suite uses, kept so the two files describe the
// same world.
const OWN = 'ainative-studio';
const RIVAL = 'spacetime-industries';

/**
 * DB-shaped rows: exactly the fields `models/AccountantQueue.js:15-31` writes
 * at create time, so the fixture cannot assert a field the table does not
 * carry. `companyId` is set at `:18` on every row, which is what makes an
 * ownership check possible at all.
 */
const QUEUE_ROWS = {
  q_own_unassigned: {
    queueId: 'q_own_unassigned',
    valuationId: 'v_own',
    companyId: OWN,
    assignedAccountantId: null,
    status: 'unassigned',
    priority: 'normal',
    queuedAt: '2026-11-26T10:00:00Z',
    assignedAt: null,
    reviewStartedAt: null,
    completedAt: null,
    dueDate: null,
    notes: '',
    createdBy: 'user_own_founder',
    createdAt: '2026-11-26T10:00:00Z',
    updatedAt: '2026-11-26T10:00:00Z',
  },
  // The rival's item, UNASSIGNED — the exploitable state, because the only
  // pre-write condition in claimQueueItem passes when nobody holds it.
  q_rival_unassigned: {
    queueId: 'q_rival_unassigned',
    valuationId: 'v_rival',
    companyId: RIVAL,
    assignedAccountantId: null,
    status: 'unassigned',
    priority: 'high',
    queuedAt: '2026-11-26T12:00:00Z',
    assignedAt: null,
    reviewStartedAt: null,
    completedAt: null,
    dueDate: null,
    notes: '',
    createdBy: 'user_rival_founder',
    createdAt: '2026-11-26T12:00:00Z',
    updatedAt: '2026-11-26T12:00:00Z',
  },
  // Assigned to the rival's own accountant: startReview's `!== userId` branch.
  q_rival_assigned: {
    queueId: 'q_rival_assigned',
    valuationId: 'v_rival2',
    companyId: RIVAL,
    assignedAccountantId: 'acct_rival',
    status: 'assigned',
    priority: 'normal',
    queuedAt: '2026-11-26T13:00:00Z',
    assignedAt: '2026-11-26T13:30:00Z',
    reviewStartedAt: null,
    completedAt: null,
    dueDate: null,
    notes: '',
    createdBy: 'user_rival_founder',
    createdAt: '2026-11-26T13:00:00Z',
    updatedAt: '2026-11-26T13:30:00Z',
  },
  // Sibling-prefix tenant (#979: ZeroDB substring-matches on reads), so an
  // ownership check built on anything looser than equality is caught.
  q_sibling_unassigned: {
    queueId: 'q_sibling_unassigned',
    valuationId: 'v_sibling',
    companyId: `${OWN}-team`,
    assignedAccountantId: null,
    status: 'unassigned',
    priority: 'normal',
    queuedAt: '2026-11-26T14:00:00Z',
    assignedAt: null,
    reviewStartedAt: null,
    completedAt: null,
    dueDate: null,
    notes: '',
    createdBy: 'user_sibling_founder',
    createdAt: '2026-11-26T14:00:00Z',
    updatedAt: '2026-11-26T14:00:00Z',
  },
  // Tenancy indeterminable — #970's rule is that this is DENIED, not allowed.
  q_no_company: {
    queueId: 'q_no_company',
    valuationId: 'v_orphan',
    companyId: null,
    assignedAccountantId: null,
    status: 'unassigned',
    priority: 'normal',
    queuedAt: '2026-11-26T15:00:00Z',
    assignedAt: null,
    reviewStartedAt: null,
    completedAt: null,
    dueDate: null,
    notes: '',
    createdBy: null,
    createdAt: '2026-11-26T15:00:00Z',
    updatedAt: '2026-11-26T15:00:00Z',
  },
};

const VALUATIONS = {
  v_own: { valuationId: 'v_own', companyId: OWN, status: 'pending', fairMarketValue: 1.23 },
  v_rival: {
    valuationId: 'v_rival',
    companyId: RIVAL,
    status: 'pending',
    fairMarketValue: 9.99,
    businessContext: 'rival secret',
  },
  v_rival2: { valuationId: 'v_rival2', companyId: RIVAL, status: 'pending', fairMarketValue: 8.88 },
  v_sibling: { valuationId: 'v_sibling', companyId: `${OWN}-team`, status: 'pending', fairMarketValue: 4.56 },
  v_orphan: { valuationId: 'v_orphan', companyId: null, status: 'pending', fairMarketValue: 7.77 },
};

const ALL_ROWS = Object.values(QUEUE_ROWS);

function mockReqRes(user, { params = {}, body = {}, query = {} } = {}) {
  return {
    req: { params, body, query, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const statusesOf = (res) => res.status.mock.calls.map((c) => c[0]);
const bodyOf = (res) => (res.json.mock.calls.length ? res.json.mock.calls[0][0] : undefined);

/** Did any write touch this queueId? Reads the real call args, not a flag. */
const queueWritesFor = (queueId) =>
  AccountantQueue.updateOne.mock.calls.filter(([filter]) => filter && filter.queueId === queueId);

/** Did any write touch a Valuation409A row? */
const valuationWrites = () => Valuation409A.updateOne.mock.calls;

const ADMIN_OWN = { userId: 'user_own_admin', role: 'admin', companyId: OWN };
const FOUNDER_OWN = { userId: 'user_own_founder', role: 'founder', companyId: OWN };
const SUPER_ADMIN = { userId: 'user_platform', role: 'super_admin', companyId: null };
const ACCOUNTANT = { userId: 'acct_external', role: 'accountant', companyId: null };

beforeEach(() => {
  jest.clearAllMocks();

  // Honours one equality key, as ZeroDB does. A mock that ignored the filter
  // would make every scoping assertion below unfalsifiable — the trap #1930
  // and #1922 both recorded.
  AccountantQueue.findOne.mockImplementation(async (filter) => {
    if (filter && filter.queueId !== undefined) {
      const row = QUEUE_ROWS[filter.queueId];
      if (!row) return null;
      // A handler that scopes its FETCH (rather than checking after) must also
      // be honoured, so this mock respects a companyId term when one is given.
      if (filter.companyId !== undefined && row.companyId !== filter.companyId) return null;
      return row;
    }
    return null;
  });

  AccountantQueue.find.mockImplementation(async (filter) =>
    ALL_ROWS.filter((row) => {
      if (filter?.companyId !== undefined && row.companyId !== filter.companyId) return false;
      if (filter?.status !== undefined && row.status !== filter.status) return false;
      if (filter?.assignedAccountantId !== undefined
        && row.assignedAccountantId !== filter.assignedAccountantId) return false;
      return true;
    }));

  AccountantQueue.updateOne.mockResolvedValue({ acknowledged: true, modifiedCount: 1 });

  Valuation409A.findOne.mockImplementation(async (f) => {
    if (f && f.valuationId !== undefined) return VALUATIONS[f.valuationId] || null;
    return null;
  });
  Valuation409A.updateOne.mockResolvedValue({ acknowledged: true, modifiedCount: 1 });
});

describe('#1997 defect 1 — claimQueueItem must not seize another tenant\'s queue item', () => {
  it('refuses a company admin claiming the rival\'s UNASSIGNED item', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { queueId: 'q_rival_unassigned' } });
    await controller.claimQueueItem(req, res);

    // The write is the assertion. A 403 that arrives after the mutation is the
    // #1202 shape and a status-only check cannot see it.
    expect(queueWritesFor('q_rival_unassigned')).toHaveLength(0);
    expect(statusesOf(res)).not.toContain(200);
    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(true);
  });

  it('does NOT stamp the rival\'s Valuation409A row — the worse of the two writes', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { queueId: 'q_rival_unassigned' } });
    await controller.claimQueueItem(req, res);

    // Asserted separately from the queue write on purpose: a fix that guards
    // only the queue row leaves this reachable, and a combined assertion would
    // still pass. This write redirects which accountant is attached to another
    // company's 409A — and the review fee follows the assignment (#1912).
    expect(valuationWrites()).toHaveLength(0);
  });

  it('refuses a founder the same way — the gap is not specific to admin', async () => {
    const { req, res } = mockReqRes(FOUNDER_OWN, { params: { queueId: 'q_rival_unassigned' } });
    await controller.claimQueueItem(req, res);

    expect(queueWritesFor('q_rival_unassigned')).toHaveLength(0);
    expect(valuationWrites()).toHaveLength(0);
  });

  it('refuses a sibling-PREFIX tenant (#979 substring matching)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { queueId: 'q_sibling_unassigned' } });
    await controller.claimQueueItem(req, res);

    // `ainative-studio-team` is a DIFFERENT company whose id contains the
    // caller's. Anything looser than equality admits it.
    expect(queueWritesFor('q_sibling_unassigned')).toHaveLength(0);
    expect(valuationWrites()).toHaveLength(0);
  });

  it('refuses a row whose tenancy cannot be determined (#970 fails closed)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { queueId: 'q_no_company' } });
    await controller.claimQueueItem(req, res);

    expect(queueWritesFor('q_no_company')).toHaveLength(0);
    expect(valuationWrites()).toHaveLength(0);
  });

  it('STILL lets an admin claim their OWN company\'s item, and still stamps the valuation', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { queueId: 'q_own_unassigned' } });
    await controller.claimQueueItem(req, res);

    // A guard that refuses everything satisfies every assertion above and
    // breaks the feature. Both writes must still happen for the legitimate case.
    expect(queueWritesFor('q_own_unassigned')).toHaveLength(1);
    expect(valuationWrites()).toHaveLength(1);
    expect(bodyOf(res)).toEqual(expect.objectContaining({ success: true }));
  });

  it('STILL lets a platform super_admin claim across companies', async () => {
    const { req, res } = mockReqRes(SUPER_ADMIN, { params: { queueId: 'q_rival_unassigned' } });
    await controller.claimQueueItem(req, res);

    // The platform tier legitimately crosses tenants (#1007). This is the
    // assertion that stops the fix being a blanket `companyId` equality check.
    expect(queueWritesFor('q_rival_unassigned')).toHaveLength(1);
    expect(bodyOf(res)).toEqual(expect.objectContaining({ success: true }));
  });

  it('STILL lets an external accountant claim an unassigned item across companies', async () => {
    const { req, res } = mockReqRes(ACCOUNTANT, { params: { queueId: 'q_rival_unassigned' } });
    await controller.claimQueueItem(req, res);

    // The deliberate exception the sibling suite documents: an external
    // accountant is engaged ACROSS companies, so their scope is assignment,
    // not company. Breaking this would break the feature the endpoint exists
    // for, and `accountant` carries no companyId to compare against.
    expect(queueWritesFor('q_rival_unassigned')).toHaveLength(1);
    expect(bodyOf(res)).toEqual(expect.objectContaining({ success: true }));
  });

  it('STILL answers 409 when another accountant already holds the item', async () => {
    const { req, res } = mockReqRes(ACCOUNTANT, { params: { queueId: 'q_rival_assigned' } });
    await controller.claimQueueItem(req, res);

    // The pre-existing race guard must survive the ownership fix.
    expect(statusesOf(res)).toContain(409);
    expect(queueWritesFor('q_rival_assigned')).toHaveLength(0);
  });
});

describe('#1997 defect 2 — startReview must not advance another tenant\'s item', () => {
  it('refuses a company admin starting review on the rival\'s item', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { queueId: 'q_rival_assigned' } });
    await controller.startReview(req, res);

    // Pre-fix the `req.user.role !== 'admin'` branch makes this an
    // unconditional bypass: the caller is not the assignee, but IS an admin.
    expect(queueWritesFor('q_rival_assigned')).toHaveLength(0);
    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(true);
  });

  it('refuses a company admin on the rival\'s UNASSIGNED item too', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { queueId: 'q_rival_unassigned' } });
    await controller.startReview(req, res);

    expect(queueWritesFor('q_rival_unassigned')).toHaveLength(0);
  });

  it('refuses a sibling-PREFIX tenant (#979)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { queueId: 'q_sibling_unassigned' } });
    await controller.startReview(req, res);

    expect(queueWritesFor('q_sibling_unassigned')).toHaveLength(0);
  });

  it('refuses a row whose tenancy cannot be determined (#970)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { queueId: 'q_no_company' } });
    await controller.startReview(req, res);

    expect(queueWritesFor('q_no_company')).toHaveLength(0);
  });

  it('serves a genuine super_admin — the bare `!== \'admin\'` string refused one', async () => {
    const { req, res } = mockReqRes(SUPER_ADMIN, { params: { queueId: 'q_rival_assigned' } });
    await controller.startReview(req, res);

    // This is the OTHER half of the condition's defect, and it fails in the
    // opposite direction: `'super_admin' !== 'admin'` is true, so a platform
    // role that is not the assignee was refused. #1441 names this exact
    // inverted comparison as what it fixed elsewhere in this same file.
    expect(queueWritesFor('q_rival_assigned')).toHaveLength(1);
    expect(bodyOf(res)).toEqual(expect.objectContaining({ success: true }));
  });

  it('STILL lets the assigned accountant start their own review', async () => {
    const { req, res } = mockReqRes(
      { userId: 'acct_rival', role: 'accountant', companyId: null },
      { params: { queueId: 'q_rival_assigned' } }
    );
    await controller.startReview(req, res);

    expect(queueWritesFor('q_rival_assigned')).toHaveLength(1);
    expect(bodyOf(res)).toEqual(expect.objectContaining({ success: true }));
  });

  it('STILL lets an admin start review on their OWN company\'s item', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { queueId: 'q_own_unassigned' } });
    await controller.startReview(req, res);

    expect(queueWritesFor('q_own_unassigned')).toHaveLength(1);
  });

  it('refuses an accountant who is not the assignee', async () => {
    const { req, res } = mockReqRes(
      { userId: 'acct_someone_else', role: 'accountant', companyId: null },
      { params: { queueId: 'q_rival_assigned' } }
    );
    await controller.startReview(req, res);

    // The pre-existing assignment rule must survive the ownership fix.
    expect(queueWritesFor('q_rival_assigned')).toHaveLength(0);
    expect(statusesOf(res)).toContain(403);
  });
});

describe('#1997 defect 3 — getStats must not count other tenants\' queue items', () => {
  it('does not report platform-wide totals to a company admin', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN);
    await controller.getStats(req, res);

    // OWN has exactly one row in the fixture. Pre-fix this returns all five,
    // disclosing how many 409As are in flight for every tenant.
    const body = bodyOf(res);
    expect(body.data.totalInQueue).toBe(1);
  });

  it('counts by status within the caller\'s company only', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN);
    await controller.getStats(req, res);

    const body = bodyOf(res);
    // The rival's `high`-priority unassigned item and the sibling tenant's must
    // not be in the unassigned count.
    expect(body.data.unassigned).toBe(1);
    expect(body.data.assigned).toBe(0);
    expect(body.data.inReview).toBe(0);
  });

  it('scopes founder the same way as admin', async () => {
    const { req, res } = mockReqRes(FOUNDER_OWN);
    await controller.getStats(req, res);

    expect(bodyOf(res).data.totalInQueue).toBe(1);
  });

  it('does not count a sibling-PREFIX tenant even when the DB filter returns it (#979)', async () => {
    // This case exists because a mutation survived without it. `getStats` has
    // TWO defences — the `companyId` term in the filter and the exact
    // in-memory re-comparison after the read — and the assertions above are
    // satisfied by EITHER one alone, because the mock honours the filter and
    // so the sibling-prefix row never reaches the second check. Dropping the
    // in-memory re-check left the suite fully green.
    //
    // ZeroDB substring-matches JSON string fields on reads (#979), so the real
    // transport DOES return `ainative-studio-team` rows for an
    // `ainative-studio` filter — both are live tenants. Reproducing that here
    // means deliberately making the mock behave like the real thing for this
    // one case: honour the filter loosely, the way ZeroDB does.
    AccountantQueue.find.mockImplementation(async (filter) =>
      ALL_ROWS.filter((row) => {
        if (filter?.companyId !== undefined
          && !String(row.companyId ?? '').includes(String(filter.companyId))) return false;
        if (filter?.assignedAccountantId !== undefined
          && row.assignedAccountantId !== filter.assignedAccountantId) return false;
        return true;
      }));

    const { req, res } = mockReqRes(ADMIN_OWN);
    await controller.getStats(req, res);

    // Two rows match by SUBSTRING (`ainative-studio` and
    // `ainative-studio-team`); only one is the caller's. Without the exact
    // in-memory comparison this reports 2.
    expect(bodyOf(res).data.totalInQueue).toBe(1);
    expect(bodyOf(res).data.unassigned).toBe(1);
  });

  it('refuses a company-scoped caller with NO company rather than counting everything', async () => {
    const { req, res } = mockReqRes({ userId: 'user_nocompany', role: 'admin', companyId: null });
    await controller.getStats(req, res);

    // The fail-closed branch `getQueue` was given in #1217 and this handler
    // never received. Showing everything to a caller whose tenancy is unknown
    // is the failure mode, so either a refusal or an empty count is correct —
    // what must not happen is the full platform total.
    const body = bodyOf(res);
    const total = body && body.data ? body.data.totalInQueue : 0;
    expect(total).not.toBe(ALL_ROWS.length);
  });

  it('STILL lets a platform super_admin see across companies', async () => {
    const { req, res } = mockReqRes(SUPER_ADMIN);
    await controller.getStats(req, res);

    expect(bodyOf(res).data.totalInQueue).toBe(ALL_ROWS.length);
  });

  it('STILL scopes an accountant by assignment, not company', async () => {
    const { req, res } = mockReqRes({ userId: 'acct_rival', role: 'accountant', companyId: null });
    await controller.getStats(req, res);

    // The deliberate cross-company exception, unchanged.
    expect(bodyOf(res).data.totalInQueue).toBe(1);
  });
});
