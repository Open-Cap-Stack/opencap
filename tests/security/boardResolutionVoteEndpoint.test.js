/**
 * Issue #1539 — `POST /api/v1/board-resolutions/:id/vote`
 *
 * The concurrency behaviour itself is proved in
 * `tests/unit/models/boardResolutionVoteRace.test.js` (genuinely concurrent
 * calls against a store reproducing ZeroDB's last-write-wins semantics). This
 * suite asserts the HTTP layer around it, because a race-safe model reached
 * through an unguarded route would be a worse outcome than the race: the vote
 * would be durable AND forgeable.
 *
 * What is pinned here, and why each one is a real hazard rather than a
 * box-tick:
 *
 *   1. OWNERSHIP — the endpoint must refuse another company's resolution. This
 *      file's own history is the argument: #847 scoped the three GET handlers
 *      and not their six write siblings; #1057 fixed PUT/DELETE; #1203 then
 *      found the LIST and CREATE paths had the same hole. Every one of those
 *      was a new handler added next to guarded ones and assumed to inherit the
 *      guard. A vote endpoint is exactly that shape again.
 *
 *   2. THE VOTER COMES FROM THE TOKEN, NEVER THE BODY. If `voterId` were
 *      caller-supplied, a board-eligible user could cast a vote attributed to
 *      another director — forgery of a governance record, the harm class #1203
 *      described for a planted resolution, not a data leak.
 *
 *   3. THE ROLE GATE must match its siblings, so that guarding the handler
 *      while someone later widens the gate still gets caught.
 *
 *   4. CONFLICTS SURFACE AS 409, not as a fabricated success. A caller told its
 *      write succeeded when it did not is the whole failure mode the guard
 *      exists to prevent, and it applies to the HTTP mapping as much as to the
 *      model.
 *
 *   5. The business id passed to the write is the RESOLVED record's
 *      `resolutionId`, not the raw URL parameter. #1560's lesson: six SAFE
 *      handlers passed the raw URL id straight to a write, so every
 *      row_id-addressed edit silently matched nothing and reported success.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn().mockResolvedValue([]),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  create: jest.fn((m, d) => Promise.resolve(d)),
  count: jest.fn().mockResolvedValue(0),
  _modelToTableName: jest.fn(() => 'board_resolution'),
}));

jest.mock('../../models/BoardResolution', () => ({
  recordResolutionVote: jest.fn(),
}));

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
const BoardResolution = require('../../models/BoardResolution');
const resolutionRoutes = require('../../routes/v1/boardResolutionRoutes');

const OWN = 'ainative-studio';
const VICTIM = 'spacetime-industries';
const ID = 'brd-0001';
const RES_ID = 'RES-ABCD1234';

// None of these is a platform role after #1007/#1008 narrowed that tier to
// super_admin — which is precisely why an ordinary tenant user can reach this.
const BOARD_ROLES = ['admin', 'founder', 'manager'];

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const req = (role, { body = {}, companyId = OWN, id = ID, userId = 'u-self' } = {}) => ({
  params: { id },
  query: {},
  body,
  user: companyId
    ? { userId, _id: userId, role, companyId }
    : { userId, _id: userId, role },
});

const record = (companyId, over = {}) => ({
  row_id: ID,
  resolutionId: RES_ID,
  companyId,
  title: 'Approve the 2026 option pool increase',
  status: 'pending',
  votes: [],
  votesFor: 0,
  votesAgainst: 0,
  ...over,
});

// Pull the registered handler out of the router's stack, so the test exercises
// exactly what is mounted rather than a re-import of the factory.
const handlerFor = (router, method, path) => {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === path && l.route.methods[method]
  );
  if (!layer) throw new Error(`no ${method.toUpperCase()} ${path} on router`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
};

const gateFor = (router, method, path) => {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === path && l.route.methods[method]
  );
  if (!layer) throw new Error(`no ${method.toUpperCase()} ${path} on router`);
  const withRoles = layer.route.stack.map((s) => s.handle).find((h) => h.__roles);
  return withRoles ? withRoles.__roles : null;
};

describe('Issue #1539 — POST /board-resolutions/:id/vote', () => {
  let vote;

  beforeEach(() => {
    jest.clearAllMocks();
    vote = handlerFor(resolutionRoutes, 'post', '/:id/vote');
    BoardResolution.recordResolutionVote.mockResolvedValue(
      record(OWN, { votes: [{ voterId: 'u-self', vote: 'for' }], votesFor: 1 })
    );
  });

  describe('the endpoint exists and is gated like its siblings', () => {
    it('is registered as POST /:id/vote', () => {
      expect(typeof vote).toBe('function');
    });

    it('carries the same role gate as the PUT it replaces', () => {
      // If someone later widens this gate, the handler being correct will not
      // save it — so the gate is asserted rather than assumed.
      expect(gateFor(resolutionRoutes, 'post', '/:id/vote'))
        .toEqual(gateFor(resolutionRoutes, 'put', '/:id'));
    });
  });

  describe('ownership (the #847/#1057/#1203 hole, third time in this file)', () => {
    it.each(BOARD_ROLES)('refuses %s voting on another company\'s resolution', async (role) => {
      databaseAdapter.findById.mockResolvedValue(record(VICTIM));
      const res = makeRes();

      await vote(req(role, { body: { vote: 'for' } }), res);

      expect(res.status).toHaveBeenCalledWith(403);
      // The write must not be reached at all — not merely rejected afterwards.
      expect(BoardResolution.recordResolutionVote).not.toHaveBeenCalled();
    });

    it('404s a resolution that does not exist', async () => {
      databaseAdapter.findById.mockResolvedValue(null);
      const res = makeRes();

      await vote(req('admin', { body: { vote: 'for' } }), res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(BoardResolution.recordResolutionVote).not.toHaveBeenCalled();
    });

    it('refuses a scopeless token rather than letting it vote anywhere', async () => {
      // This platform really issues tokens with no companyId (#996, #1033),
      // which is what made the `||` fallback in this same file exploitable.
      databaseAdapter.findById.mockResolvedValue(record(VICTIM));
      const res = makeRes();

      await vote(req('manager', { body: { vote: 'for' }, companyId: null }), res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(BoardResolution.recordResolutionVote).not.toHaveBeenCalled();
    });

    it('allows a legitimate owner to vote', async () => {
      databaseAdapter.findById.mockResolvedValue(record(OWN));
      const res = makeRes();

      await vote(req('founder', { body: { vote: 'for' } }), res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(BoardResolution.recordResolutionVote).toHaveBeenCalledTimes(1);
    });
  });

  describe('the voter identity is taken from the token, not the body', () => {
    it('ignores a body-supplied voterId and uses the caller', async () => {
      // THE FORGERY CASE. If the body could name the voter, a board-eligible
      // user could record a vote as another director on a permanent governance
      // record.
      databaseAdapter.findById.mockResolvedValue(record(OWN));
      const res = makeRes();

      await vote(req('admin', {
        userId: 'u-self',
        body: { vote: 'against', voterId: 'u-other-director' },
      }), res);

      expect(BoardResolution.recordResolutionVote).toHaveBeenCalledWith(
        RES_ID,
        expect.objectContaining({ voterId: 'u-self', vote: 'against' }),
        // #2173: the write is pinned to the authorised row's tenancy.
        { companyId: OWN }
      );
      const passed = BoardResolution.recordResolutionVote.mock.calls[0][1];
      expect(passed.voterId).not.toBe('u-other-director');
    });

    it('refuses when the token carries no usable identity', async () => {
      databaseAdapter.findById.mockResolvedValue(record(OWN));
      const res = makeRes();
      const r = req('admin', { body: { vote: 'for' } });
      delete r.user.userId;
      delete r.user._id;

      await vote(r, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(BoardResolution.recordResolutionVote).not.toHaveBeenCalled();
    });
  });

  describe('the id handed to the write (#1560\'s lesson)', () => {
    it('passes the resolved record\'s resolutionId, not the raw URL id', async () => {
      // The URL carries a row_id here, as the frontend's list response does.
      // Passing that straight through would filter on `resolutionId: 'brd-0001'`,
      // match nothing, and report success.
      databaseAdapter.findById.mockResolvedValue(record(OWN));
      const res = makeRes();

      await vote(req('admin', { id: ID, body: { vote: 'for' } }), res);

      expect(BoardResolution.recordResolutionVote)
        .toHaveBeenCalledWith(RES_ID, expect.anything(), { companyId: OWN });
      expect(BoardResolution.recordResolutionVote)
        .not.toHaveBeenCalledWith(ID, expect.anything(), expect.anything());
    });

    it('refuses a legacy row with no resolutionId instead of writing to a filter that matches nothing', async () => {
      databaseAdapter.findById.mockResolvedValue(record(OWN, { resolutionId: undefined }));
      const res = makeRes();

      await vote(req('admin', { body: { vote: 'for' } }), res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'RESOLUTION_NOT_VOTEABLE' })
      );
      expect(BoardResolution.recordResolutionVote).not.toHaveBeenCalled();
    });
  });

  describe('error mapping', () => {
    it('maps a concurrency conflict to 409, never to a fabricated success', async () => {
      databaseAdapter.findById.mockResolvedValue(record(OWN));
      const err = new Error('record kept changing concurrently');
      err.code = 'TRANSITION_CONFLICT';
      BoardResolution.recordResolutionVote.mockRejectedValue(err);
      const res = makeRes();

      await vote(req('admin', { body: { vote: 'for' } }), res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'TRANSITION_CONFLICT' })
      );
      expect(res.status).not.toHaveBeenCalledWith(200);
    });

    it('maps a bad vote value to 400', async () => {
      databaseAdapter.findById.mockResolvedValue(record(OWN));
      BoardResolution.recordResolutionVote.mockRejectedValue(
        new Error('Invalid vote. Must be one of: for, against, abstain')
      );
      const res = makeRes();

      await vote(req('admin', { body: { vote: 'maybe' } }), res);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('maps a withdrawn-resolution refusal to 400', async () => {
      databaseAdapter.findById.mockResolvedValue(record(OWN, { status: 'withdrawn' }));
      BoardResolution.recordResolutionVote.mockRejectedValue(
        new Error('Cannot vote on a withdrawn resolution')
      );
      const res = makeRes();

      await vote(req('admin', { body: { vote: 'for' } }), res);

      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('the generic PUT is deliberately left working', () => {
    it('still accepts a tally update so opencap-frontend PR #421 keeps working', () => {
      // Breaking the live frontend to fix the race would be the wrong trade.
      // The vote endpoint is additive; this asserts the PUT was not removed or
      // gated differently as a side effect.
      expect(typeof handlerFor(resolutionRoutes, 'put', '/:id')).toBe('function');
      expect(gateFor(resolutionRoutes, 'put', '/:id')).toBeTruthy();
    });
  });
});

describe('Issue #1539 — POST /board-resolutions seeds a voteable id', () => {
  it('assigns a resolutionId so a newly created resolution can be voted on', async () => {
    // Without this the create path leaves no business id and every brand-new
    // resolution would hit the RESOLUTION_NOT_VOTEABLE branch above.
    jest.clearAllMocks();
    const create = handlerFor(resolutionRoutes, 'post', '/');
    const res = makeRes();

    await create(req('admin', { body: { title: 'Adopt the 2026 equity plan' } }), res);

    expect(databaseAdapter.create).toHaveBeenCalledWith(
      'BoardResolution',
      expect.objectContaining({ resolutionId: expect.stringMatching(/^RES-/) })
    );
  });

  it('writes both votesAbstain spellings so abstentions round-trip', async () => {
    // The backend has only ever written `votesAbstained`; opencap-frontend
    // reads `votesAbstain`. An abstention was recorded under one name and
    // displayed from the other as zero.
    jest.clearAllMocks();
    const create = handlerFor(resolutionRoutes, 'post', '/');
    const res = makeRes();

    await create(req('admin', {
      body: { title: 'Adopt the 2026 equity plan', votesAbstain: 2 },
    }), res);

    expect(databaseAdapter.create).toHaveBeenCalledWith(
      'BoardResolution',
      expect.objectContaining({ votesAbstained: 2, votesAbstain: 2 })
    );
  });
});
