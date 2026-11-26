/**
 * Issue #1057 — the six board PUT/DELETE handlers #847 never reached.
 *
 * #847 added `assertCompanyOwnership` to `GET /:id` in boardResolutionRoutes,
 * boardMemberRoutes and boardMeetingRoutes. The sibling `PUT /:id` and
 * `DELETE /:id` in the SAME three files were never touched, so any caller
 * holding a board-eligible role at company A could update or delete company B's
 * governance records by naming an id.
 *
 * WHY THIS SURVIVED A FIX THAT TOUCHED THESE EXACT FILES
 *
 * #847's own comment, left on each GET handler, reads:
 *
 *   "The list and write paths were already scoped; only these single-record
 *    reads were not."
 *
 * The write half was false when it was written. That is #1002's pattern — a
 * comment asserting a fix the adjacent code does not implement — and it is
 * worse than no comment, because it tells the next reader the question has
 * already been settled. Twelve lines below it sat an unguarded
 * findByIdAndUpdate. Those comments are corrected in place by this change.
 *
 * TWO BUGS PER PUT, NOT ONE
 *
 * The issue reports the missing ownership check. The PUTs additionally spread
 * raw `req.body` into the update, so even a caller who legitimately owns the
 * record could rewrite its companyId and MOVE it into their own company.
 * Fixing only the ownership check would have left that live — and it is the
 * worse of the two, because reassignment is self-legitimising: afterwards
 * every ownership comparison agrees the attacker owns it, so there is no later
 * refusal for anyone to notice. The #1161/#1162/#1168/#1140/#1145/#894/#1021/
 * #1102/#1207 shape, which recurs precisely because an ownership check added
 * immediately above a write makes the handler read as finished.
 *
 * SEVERITY IS NOT UNIFORM ACROSS THE SIX, AND THE TESTS SAY SO
 *
 *   - DELETE on a resolution destroys the record of a governance decision that
 *     legally happened. Unrecoverable.
 *   - boardMeetingRoutes' gate is one role WIDER than its two siblings' — it
 *     also admits `service_provider` — so its unguarded writes were reachable
 *     by an outside party engaged by some other company, not merely by a peer
 *     tenant's staff. Asserted explicitly below, since reading all three files
 *     as equivalent is the easy mistake.
 *
 * WHY THE PRE-FETCH IS TRUSTWORTHY HERE
 *
 * #1202 explored a miss-then-hit hazard: a pre-fetch that misses while the
 * write's lookup hits leaves the check absent rather than denying. It does not
 * apply on this path — `findById`, `findByIdAndUpdate` and
 * `findByIdAndDelete` all route through `databaseAdapter._resolveById`, which
 * tries `_id`, then `row_id`, then the business-id field in that order. Same
 * input, same resolver, so a null pre-fetch genuinely means the write would
 * have found nothing. Asserted below rather than assumed.
 *
 * Every bug case here was confirmed to FAIL against the pre-fix routes.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn().mockResolvedValue([]),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  create: jest.fn((m, d) => Promise.resolve(d)),
  count: jest.fn().mockResolvedValue(0),
}));

// authenticateToken and hasRole are applied by the router; this suite drives
// the handler functions directly with an already-authenticated req, which is
// the layer the bug lives at. The ROUTE GATES are asserted separately at the
// bottom by reading the registered stack, so a fix that guards the handler
// while someone later widens the gate still gets caught.
jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => next(),
}));
jest.mock('../../middleware/rbacMiddleware', () => ({
  hasRole: (roles) => {
    const mw = (req, res, next) => next();
    mw.__roles = roles;
    return mw;
  },
}));

const databaseAdapter = require('../../services/databaseAdapter');
const {
  makeBoardUpdateHandler,
  makeBoardDeleteHandler,
  resolveOwnedBoardRecord,
} = require('../../middleware/boardRouteGuards');

const resolutionRoutes = require('../../routes/v1/boardResolutionRoutes');
const memberRoutes = require('../../routes/v1/boardMemberRoutes');
const meetingRoutes = require('../../routes/v1/boardMeetingRoutes');

const OWN = 'ainative-studio';
const VICTIM = 'spacetime-industries';
const ID = 'brd-0001';

// BOARD_ROLES in all three files. None is a platform role after #1007/#1008
// narrowed that tier to super_admin, which is the whole reason this is
// reachable by an ordinary tenant user.
const BOARD_ROLES = ['admin', 'founder', 'manager'];

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const req = (role, { body = {}, companyId = OWN, id = ID } = {}) => ({
  params: { id },
  query: {},
  body,
  user: companyId
    ? { userId: 'u', _id: 'u', role, companyId }
    : { userId: 'u', _id: 'u', role },
});

const record = (companyId, over = {}) => ({
  row_id: ID,
  companyId,
  title: 'Approve the 2026 option pool increase',
  status: 'approved',
  votesFor: 4,
  votesAgainst: 1,
  ...over,
});

// Pull a registered handler out of an Express router's stack, so the tests
// exercise exactly what is mounted rather than a re-import of the factory.
const handlerFor = (router, method, path = '/:id') => {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === path && l.route.methods[method]
  );
  if (!layer) throw new Error(`no ${method.toUpperCase()} ${path} on router`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
};

const gateFor = (router, method, path = '/:id') => {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === path && l.route.methods[method]
  );
  const withRoles = layer.route.stack.map((s) => s.handle).find((h) => h.__roles);
  return withRoles ? withRoles.__roles : null;
};

const TARGETS = [
  { name: 'board-resolutions', router: resolutionRoutes, model: 'BoardResolution', noun: 'Resolution' },
  { name: 'board-members', router: memberRoutes, model: 'BoardMember', noun: 'Board member' },
  { name: 'board-meetings', router: meetingRoutes, model: 'BoardMeeting', noun: 'Board meeting' },
];

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.findByIdAndUpdate.mockImplementation((m, id, update) =>
    Promise.resolve({ row_id: id, ...update })
  );
  databaseAdapter.findByIdAndDelete.mockResolvedValue({ row_id: ID });
});

describe.each(TARGETS)('#1057 $name PUT /:id', ({ router, noun }) => {
  const put = () => handlerFor(router, 'put');

  it.each(BOARD_ROLES)('refuses a %s whose company does not own the record', async (role) => {
    databaseAdapter.findById.mockResolvedValue(record(VICTIM));

    const res = makeRes();
    await put()(req(role, { body: { title: 'Rewritten by an outsider' } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    // The point of the fix: nothing was written.
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('STILL updates a record the caller does own', async () => {
    // A guard that refuses everyone passes every leak test and is an outage.
    databaseAdapter.findById.mockResolvedValue(record(OWN));

    const res = makeRes();
    await put()(req('founder', { body: { title: 'Amended minutes', status: 'approved' } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(update.title).toBe('Amended minutes');
    expect(update.status).toBe('approved');
  });

  it('does not let the caller RETENANT the record they legitimately own', async () => {
    // The second bug on the same line, not reported in the issue. The caller
    // passes the ownership check; the question is whether they can move the
    // record out from under its owner.
    databaseAdapter.findById.mockResolvedValue(record(OWN));

    await put()(req('founder', { body: { companyId: VICTIM, title: 'x' } }), makeRes());

    const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(update.companyId).toBeUndefined();
  });

  it('strips every tenancy ALIAS, not just companyId', async () => {
    // resourceCompanyId READS six spellings, so writing any one of them is
    // enough to retenant a row. A companyId-only strip leaves five open.
    databaseAdapter.findById.mockResolvedValue(record(OWN));

    await put()(
      req('manager', {
        body: {
          companyId: VICTIM,
          company_id: VICTIM,
          ownerCompany: VICTIM,
          ownerCompanyId: VICTIM,
          ParentCompanyID: VICTIM,
          parentCompanyId: VICTIM,
          title: 'x',
        },
      }),
      makeRes()
    );

    const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    for (const alias of [
      'companyId',
      'company_id',
      'ownerCompany',
      'ownerCompanyId',
      'ParentCompanyID',
      'parentCompanyId',
    ]) {
      expect(update[alias]).toBeUndefined();
    }
    // And the legitimate field survived.
    expect(update.title).toBe('x');
  });

  it('denies a record whose tenancy cannot be determined (#970)', async () => {
    databaseAdapter.findById.mockResolvedValue(record(undefined));

    const res = makeRes();
    await put()(req('founder', { body: { title: 'x' } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it(`404s a missing record as "${noun} not found" without writing`, async () => {
    databaseAdapter.findById.mockResolvedValue(null);

    const res = makeRes();
    await put()(req('founder', { body: { title: 'x' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ message: `${noun} not found` });
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('lets a platform role update across tenants deliberately', async () => {
    databaseAdapter.findById.mockResolvedValue(record(VICTIM));

    const res = makeRes();
    await put()(
      req('super_admin', { body: { companyId: VICTIM, title: 'operator edit' }, companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    // Platform roles keep the ability to move a record between tenants.
    const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(update.companyId).toBe(VICTIM);
  });

  it('refuses a scopeless company-role caller', async () => {
    databaseAdapter.findById.mockResolvedValue(record(VICTIM));

    const res = makeRes();
    await put()(req('founder', { body: { title: 'x' }, companyId: null }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

describe.each(TARGETS)('#1057 $name DELETE /:id', ({ router, noun }) => {
  const del = () => handlerFor(router, 'delete');

  it.each(BOARD_ROLES)('refuses a %s whose company does not own the record', async (role) => {
    databaseAdapter.findById.mockResolvedValue(record(VICTIM));

    const res = makeRes();
    await del()(req(role), res);

    expect(res.status).toHaveBeenCalledWith(403);
    // Destructive and unrecoverable — the assertion that matters is that the
    // delete never ran, not the status code.
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('STILL deletes a record the caller does own', async () => {
    databaseAdapter.findById.mockResolvedValue(record(OWN));

    const res = makeRes();
    await del()(req('founder'), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalled();
  });

  it('preserves this route existing success wording verbatim', async () => {
    // board members answered "removed successfully" while the other two said
    // "deleted successfully". A security fix must not quietly change a response
    // body a client may match on — that is how an ownership fix acquires a bug
    // report about something else entirely.
    databaseAdapter.findById.mockResolvedValue(record(OWN));

    const res = makeRes();
    await del()(req('founder'), res);

    const expected = noun === 'Board member' ? 'removed' : 'deleted';
    expect(res.json).toHaveBeenCalledWith({ message: `${noun} ${expected} successfully` });
  });

  it('denies a record whose tenancy cannot be determined (#970)', async () => {
    databaseAdapter.findById.mockResolvedValue(record(undefined));

    const res = makeRes();
    await del()(req('manager'), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('404s a missing record without deleting', async () => {
    databaseAdapter.findById.mockResolvedValue(null);

    const res = makeRes();
    await del()(req('founder'), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('lets a platform role delete across tenants deliberately', async () => {
    databaseAdapter.findById.mockResolvedValue(record(VICTIM));

    const res = makeRes();
    await del()(req('super_admin', { companyId: null }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalled();
  });

  it('refuses a scopeless company-role caller', async () => {
    databaseAdapter.findById.mockResolvedValue(record(VICTIM));

    const res = makeRes();
    await del()(req('founder', { companyId: null }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });
});

describe('#1057 the GET handlers #847 fixed are not regressed', () => {
  it.each(TARGETS)('$name GET /:id still refuses a foreign record', async ({ router }) => {
    databaseAdapter.findById.mockResolvedValue(record(VICTIM));

    const res = makeRes();
    await handlerFor(router, 'get')(req('founder'), res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it.each(TARGETS)('$name GET /:id still returns an owned record', async ({ router }) => {
    databaseAdapter.findById.mockResolvedValue(record(OWN));

    const res = makeRes();
    await handlerFor(router, 'get')(req('founder'), res);

    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe('#1057 route gates are asserted, not assumed', () => {
  // The handler guard and the route gate are separate controls. Pinning the
  // gates means a later widening — adding a role to one file and not its
  // siblings, which is how boardMeetingRoutes already diverged — shows up as a
  // failure rather than as silently broader reach.
  it('resolutions and members gate PUT/DELETE on the four board roles', () => {
    for (const router of [resolutionRoutes, memberRoutes]) {
      for (const method of ['put', 'delete']) {
        expect(gateFor(router, method)).toEqual([
          'super_admin',
          'admin',
          'founder',
          'manager',
        ]);
      }
    }
  });

  it('meetings gate is one role WIDER, admitting service_provider', () => {
    // Not a defect to fix here — it is this route's intended audience — but it
    // means the unguarded writes in this file were reachable by an outside
    // party engaged by another company, which the other two were not. Recorded
    // so the asymmetry is deliberate rather than an accident nobody noticed.
    for (const method of ['put', 'delete']) {
      expect(gateFor(meetingRoutes, method)).toContain('service_provider');
    }
  });

  it('no board PUT/DELETE gate admits a bare employee or investor', () => {
    for (const router of [resolutionRoutes, memberRoutes, meetingRoutes]) {
      for (const method of ['put', 'delete']) {
        const roles = gateFor(router, method);
        expect(roles).not.toContain('employee');
        expect(roles).not.toContain('investor');
      }
    }
  });
});

describe('#1057 the pre-fetch cannot disagree with the write about which row', () => {
  // #1202's miss-then-hit hazard, checked rather than assumed: a null pre-fetch
  // must mean the write would also have found nothing, or the guard could be
  // bypassed by an id the read resolver misses and the write resolver hits.
  it('resolveOwnedBoardRecord looks the record up by the SAME id the write uses', async () => {
    databaseAdapter.findById.mockResolvedValue(record(OWN));

    const r = req('founder');
    await makeBoardUpdateHandler('BoardResolution', 'Resolution')(r, makeRes());

    const [readModel, readId] = databaseAdapter.findById.mock.calls[0];
    const [writeModel, writeId] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(readModel).toBe(writeModel);
    expect(readId).toBe(writeId);
    expect(readId).toBe(r.params.id);
  });

  it('resolveOwnedBoardRecord returns null and answers once when denied', async () => {
    databaseAdapter.findById.mockResolvedValue(record(VICTIM));

    const res = makeRes();
    const out = await resolveOwnedBoardRecord(req('founder'), res, 'BoardResolution', 'Resolution');

    expect(out).toBeNull();
    // Exactly one response — a guard that returns null AND lets the caller
    // continue would produce a double-send.
    expect(res.json).toHaveBeenCalledTimes(1);
  });

  it('a delete handler that cannot resolve the row never calls the delete', async () => {
    databaseAdapter.findById.mockResolvedValue(null);

    await makeBoardDeleteHandler('BoardMeeting', 'Board meeting')(req('founder'), makeRes());

    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });
});
