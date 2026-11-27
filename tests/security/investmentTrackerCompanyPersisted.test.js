/**
 * Regression tests for issue #1013
 *
 * investmentTrackerController.trackInvestment resolved the caller's company
 * from the JWT and then dropped it on the floor:
 *
 *   req.body.companyId = req.user?.companyId || req.body.companyId;   // dead
 *   const investmentData = { TrackID, Company, EquityPercentage, CurrentValue };
 *   await databaseAdapter.create(MODEL_NAME, investmentData);         // no companyId
 *
 * Nothing downstream read req.body.companyId — only the four destructured
 * fields reached the write — so every InvestmentTracker row was created with
 * no company association at all.
 *
 * Classified as data integrity rather than IDOR: there is no read/list/update
 * /delete endpoint for this model anywhere (grep confirms only the controller
 * and the model file reference it), so nothing leaks across tenants through
 * this gap TODAY. The cost is deferred — a future scoped read sees nothing for
 * these rows, and a future naively-scoped read of the #996 'default'-fallback
 * shape would pool every company's rows together.
 *
 * The pre-existing unit suite
 * (tests/unit/controllers/investmentTrackerController.zerodb.test.js) asserted
 * `create` was called with exactly the four-field object, i.e. it encoded the
 * company-less write as the expected contract, and constructed its req with no
 * `user` at all — a shape that cannot occur behind authenticateToken, and
 * precisely why this went unnoticed. Those fixtures are updated alongside this
 * file.
 */

/**
 * ISSUE #1994 UPDATE — repointed from `databaseAdapter` to the model.
 *
 * The controller now writes through `models/investmentTrackerModel`, because
 * `databaseAdapter.create('InvestmentTracker', ...)` resolved to a SINGULAR
 * `investment_tracker` table that nothing reads, no model names, and
 * scripts/createZeroDBTables.js declares `false`.
 *
 * That is worth recording here specifically, because it is the second time this
 * file's own lesson has applied to itself. The docblock above notes that the
 * previous suite "encoded the company-less write as the expected contract."
 * The #1013 fix then made `companyId` reach the write correctly — and it was
 * reaching a table from which it could never be read back. Verifying "does this
 * row carry the right companyId?" requires reading the row, so this guard could
 * not have detected the destination being wrong. #1994 is what makes the
 * assertions below describe an observable row rather than a well-formed write
 * into a void.
 *
 * The argument index changes with the signature: the adapter took
 * `(modelName, data)` so the payload was `calls[0][1]`; the model is already
 * bound to its table and takes `(data)`, so it is `calls[0][0]`.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/investmentTrackerModel', () => ({
  create: jest.fn(),
  findByTrackId: jest.fn(),
}));

const investmentTrackerModel = require('../../models/investmentTrackerModel');
const { trackInvestment } = require('../../controllers/investmentTrackerController');

const OWN = 'company-own';
const OTHER = 'company-other';

const VALID_BODY = {
  TrackID: 'TRACK-1013',
  Company: 'Portfolio Co',
  EquityPercentage: 12.5,
  CurrentValue: 250000,
};

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

/** The object actually handed to the write. */
const written = () => investmentTrackerModel.create.mock.calls[0][0];

describe('trackInvestment persists the caller company (#1013)', () => {
  let res;
  let next;

  beforeEach(() => {
    jest.clearAllMocks();
    investmentTrackerModel.create.mockResolvedValue({ row_id: 'r1', ...VALID_BODY });
    res = makeRes();
    next = jest.fn();
  });

  it('writes companyId from the JWT onto the record', async () => {
    const req = {
      body: { ...VALID_BODY },
      params: {},
      user: { userId: 'u1', role: 'founder', companyId: OWN },
    };

    await trackInvestment(req, res, next);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(investmentTrackerModel.create).toHaveBeenCalledTimes(1);
    // The assertion that actually failed before the fix: the row reached the
    // database with no company on it.
    expect(written()).toHaveProperty('companyId', OWN);
  });

  it('ignores a client-supplied companyId in favour of the JWT', async () => {
    // The dead line it replaced was `req.user?.companyId || req.body.companyId`
    // — the exact expression #1203 catalogues. Now that the value is actually
    // persisted, that fallback would become a live write-side override, so the
    // body value must lose to the JWT rather than be OR'd with it.
    const req = {
      body: { ...VALID_BODY, companyId: OTHER },
      params: {},
      user: { userId: 'u1', role: 'founder', companyId: OWN },
    };

    await trackInvestment(req, res, next);

    expect(written()).toHaveProperty('companyId', OWN);
    expect(written().companyId).not.toBe(OTHER);
  });

  it('refuses the write when the caller has no company, rather than storing a company-less row', async () => {
    // Writing an unattributable row is the bug, so a scopeless caller must not
    // be allowed to create one by a different route. Denying is safe: there is
    // no legitimate "platform-wide investment tracker row" concept here, and
    // assertCompanyOwnership already denies indeterminable tenancy on read
    // (#970).
    const req = {
      body: { ...VALID_BODY },
      params: {},
      user: { userId: 'u1', role: 'founder' },
    };

    await trackInvestment(req, res, next);

    expect(investmentTrackerModel.create).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('refuses the write when there is no authenticated user at all', async () => {
    const req = { body: { ...VALID_BODY }, params: {} };

    await trackInvestment(req, res, next);

    expect(investmentTrackerModel.create).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('still validates required fields before anything else', async () => {
    // Field validation must not regress behind the new company check, and a
    // missing-field request must not be answered 403 — that would mislabel a
    // client error as an authorization failure.
    const req = {
      body: { Company: 'Portfolio Co', EquityPercentage: 1, CurrentValue: 2 },
      params: {},
      user: { userId: 'u1', role: 'founder', companyId: OWN },
    };

    await trackInvestment(req, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(investmentTrackerModel.create).not.toHaveBeenCalled();
  });

  it('does not leak the raw body into the write', async () => {
    // Only the known fields plus the server-pinned companyId should land. A
    // `{ ...req.body }` spread here would re-admit arbitrary caller-authored
    // columns, including a second tenancy alias (#970 lists six) that a later
    // scoped read might resolve instead of companyId.
    const req = {
      body: { ...VALID_BODY, row_id: 'forged', company_id: OTHER, isAdmin: true },
      params: {},
      user: { userId: 'u1', role: 'founder', companyId: OWN },
    };

    await trackInvestment(req, res, next);

    const row = written();
    expect(row).not.toHaveProperty('isAdmin');
    expect(row).not.toHaveProperty('row_id');
    expect(row).not.toHaveProperty('company_id');
    expect(row).toHaveProperty('companyId', OWN);
  });

  it('propagates a database error to next() unchanged', async () => {
    const req = {
      body: { ...VALID_BODY },
      params: {},
      user: { userId: 'u1', role: 'founder', companyId: OWN },
    };
    const dbError = new Error('Database connection failed');
    investmentTrackerModel.create.mockRejectedValue(dbError);

    await trackInvestment(req, res, next);

    expect(next).toHaveBeenCalledWith(dbError);
  });
});
