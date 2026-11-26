/**
 * Issue #1353 — `controllers/safeController.js::resolveSafe` cannot resolve a
 * SAFE by its ZeroDB `row_id`.
 *
 * #1353 filed this as TEST DEBT and recommended aligning the stale fixture in
 * tests/safeStatusTransition.test.js to the code. It also raised, as option
 * (2), whether the code's fallback is itself wrong. It is — so option (1)
 * would have pinned a fallback that can never fire:
 *
 *     async function resolveSafe(id) {
 *       let safe = await SAFE.findOne({ safeId: id });
 *       if (!safe) safe = await SAFE.findOne({ _id: id });   // <- dead
 *       return safe;
 *     }
 *
 * Its own doc comment says "tries safeId first, falls back to _id/row_id".
 * The code never tries `row_id`, and `_id` is not a column ZeroDB rows have
 * (#1178) — rows carry `row_id`. `databaseAdapter.findOne` passes the filter
 * straight through to ZeroDB, so `findOne({ _id: id })` filters on a
 * non-existent field and matches nothing. The comment states the intent; the
 * code implements half of it.
 *
 * `findById` is the method that actually does what the comment describes:
 * `_resolveById` tries `_id`, then `row_id`, then the model's business-id
 * field (`SAFE: 'safeId'` is in the map), with an exact-match post-filter
 * because ZeroDB substring-matches strings (#979).
 *
 * So the stale test was asserting the CORRECT behaviour against code that had
 * regressed away from it. `1a2cfd7a` ("SAFE lookups resolve by both safeId and
 * _id to prevent 404s") introduced the second `findOne` and left the test red,
 * and the red test has been reporting a real defect ever since.
 *
 * Consequence: any SAFE endpoint reached by row_id 404s. Everything routed
 * through `resolveSafe` — updateStatus, sendSAFE, markFunded, cancelSAFE,
 * getSAFE, updateSAFE, deleteSAFE — is affected for a caller holding a row_id
 * rather than the business `safeId`.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SAFE', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  find: jest.fn(),
  transitionTo: jest.fn(),
  findOneAndUpdate: jest.fn(),
  // `updateStatus` gates on this before transitioning. Left unstubbed it
  // returns undefined and the handler 400s, which looks exactly like a
  // resolution failure from the outside — so it is stubbed to the real
  // draft -> sent rule rather than blanket-true, keeping the terminal-state
  // behaviour honest.
  canTransitionTo: jest.fn((from, to) => {
    const allowed = {
      draft: ['sent', 'cancelled'],
      sent: ['fully_signed', 'cancelled', 'expired'],
      fully_signed: ['funded', 'cancelled'],
      funded: ['converted', 'cancelled'],
      converted: [],
      cancelled: [],
      expired: [],
    };
    return (allowed[from] || []).includes(to);
  }),
  VALID_STATUSES: ['draft', 'sent', 'fully_signed', 'funded', 'converted', 'cancelled', 'expired'],
}));

const SAFE = require('../../models/SAFE');
const safeController = require('../../controllers/safeController');

const ROW_ID = '9a097271-4df9-4cf1-8efa-889fa7411a60';
const SAFE_ROW = {
  row_id: ROW_ID,
  safeId: 'SAFE-001',
  status: 'draft',
  companyId: 'comp_a',
  amount: 250000,
};

function mockRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
}

const OWNER = { userId: 'u1', _id: 'u1', role: 'founder', companyId: 'comp_a' };

beforeEach(() => {
  jest.clearAllMocks();
  SAFE.transitionTo.mockResolvedValue({ ...SAFE_ROW, status: 'sent' });
});

describe('#1353 resolveSafe must resolve a SAFE by its ZeroDB row_id', () => {
  /**
   * The real ZeroDB shape: no row matches `{ _id: <row_id> }` because there is
   * no `_id` column, and no row matches `{ safeId: <row_id> }` because the
   * caller is holding a row_id, not a business id. Only `findById` resolves it.
   */
  function stubZeroDBShape() {
    SAFE.findOne.mockResolvedValue(null);
    SAFE.findById.mockResolvedValue(SAFE_ROW);
  }

  it('resolves via findById when the id is a row_id, rather than 404ing', async () => {
    stubZeroDBShape();
    const req = { params: { safeId: ROW_ID }, body: { status: 'sent' }, user: OWNER };
    const res = mockRes();

    await safeController.updateStatus(req, res);

    expect(SAFE.findById).toHaveBeenCalledWith(ROW_ID);
    expect(res.status).not.toHaveBeenCalledWith(404);
  });

  it('actually performs the transition for a row_id caller', async () => {
    // Stronger than "did not 404": a resolve that returns the row but is then
    // dropped on the floor would still pass the assertion above.
    stubZeroDBShape();
    const req = { params: { safeId: ROW_ID }, body: { status: 'sent' }, user: OWNER };
    const res = mockRes();

    await safeController.updateStatus(req, res);

    expect(SAFE.transitionTo).toHaveBeenCalled();
  });

  it('still resolves the business safeId on the first lookup, without reaching findById', async () => {
    // The happy path must not regress: a business-id caller is the common case
    // and should cost exactly one lookup.
    SAFE.findOne.mockResolvedValue(SAFE_ROW);
    const req = { params: { safeId: 'SAFE-001' }, body: { status: 'sent' }, user: OWNER };
    const res = mockRes();

    await safeController.updateStatus(req, res);

    expect(SAFE.findOne).toHaveBeenCalledWith({ safeId: 'SAFE-001' });
    expect(SAFE.findById).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(404);
  });

  it('404s when neither lookup finds anything', async () => {
    // The fallback must not become a way to resolve nothing into something.
    SAFE.findOne.mockResolvedValue(null);
    SAFE.findById.mockResolvedValue(null);
    const req = { params: { safeId: 'nope' }, body: { status: 'sent' }, user: OWNER };
    const res = mockRes();

    await safeController.updateStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(SAFE.transitionTo).not.toHaveBeenCalled();
  });

  it('does not query a non-existent `_id` column', async () => {
    // ZeroDB rows have row_id, not _id (#1178). A filter on `_id` matches
    // nothing, so issuing it is pure dead weight and misleads the next reader
    // into thinking _id resolution works.
    stubZeroDBShape();
    const req = { params: { safeId: ROW_ID }, body: { status: 'sent' }, user: OWNER };
    const res = mockRes();

    await safeController.updateStatus(req, res);

    for (const call of SAFE.findOne.mock.calls) {
      expect(call[0]).not.toHaveProperty('_id');
    }
  });

  it('404s rather than 500s when findById itself rejects', async () => {
    // A lookup failure must not be reported as a server error: 500 on a
    // not-found is how a boundary stops being tested (the #1344 lesson from
    // resolveSPVRecord). Caught for real by
    // tests/unit/controllers/safeController's `getSAFE: should return 404`,
    // whose SAFE mock declares findOne but not findById.
    SAFE.findOne.mockResolvedValue(null);
    SAFE.findById.mockRejectedValue(new Error('backend unavailable'));
    const req = { params: { safeId: ROW_ID }, body: { status: 'sent' }, user: OWNER };
    const res = mockRes();

    await safeController.updateStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.status).not.toHaveBeenCalledWith(500);
  });

  it('404s rather than 500s when findById returns a non-promise', async () => {
    // A test double may return a plain value; a bare `.catch()` on that raises
    // a TypeError and surfaces as 500.
    SAFE.findOne.mockResolvedValue(null);
    SAFE.findById.mockReturnValue(null);
    const req = { params: { safeId: ROW_ID }, body: { status: 'sent' }, user: OWNER };
    const res = mockRes();

    await safeController.updateStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.status).not.toHaveBeenCalledWith(500);
  });

  it('keeps enforcing company ownership on a row_id-resolved SAFE', async () => {
    // Widening how a record is REACHED must not widen who may reach it — the
    // #1142 shape, where a resolution fix quietly became an access change.
    SAFE.findOne.mockResolvedValue(null);
    SAFE.findById.mockResolvedValue(SAFE_ROW); // belongs to comp_a
    const req = {
      params: { safeId: ROW_ID },
      body: { status: 'sent' },
      user: { userId: 'u2', _id: 'u2', role: 'founder', companyId: 'comp_other' },
    };
    const res = mockRes();

    await safeController.updateStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SAFE.transitionTo).not.toHaveBeenCalled();
  });
});

describe('#1353 the doc comment and the code agree', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(
    path.join(__dirname, '../../controllers/safeController.js'),
    'utf8'
  );

  it('resolveSafe no longer issues a findOne on `_id`', () => {
    // Scoped to the function body: the file legitimately reads `req.user?._id`
    // in many places, which is a user object property, not a ZeroDB column.
    const fn = src.slice(src.indexOf('async function resolveSafe'));
    const body = fn.slice(0, fn.indexOf('\n}'));

    expect(body).not.toMatch(/findOne\(\s*\{\s*_id/);
    // Non-vacuity: the slice must actually contain the function.
    expect(body).toMatch(/findOne\(\s*\{\s*safeId/);
  });
});
