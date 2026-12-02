/**
 * Issue #1321: a self-signup account can never acquire a companyId.
 *
 * #1197 correctly stopped `PUT /auth/profile` from writing `companyId`, `role`
 * and `permissions` — a self-service profile endpoint must not write
 * authorization state. But that was the only path by which a first user at a
 * new company ever got a scope, and nothing replaced it. #1197's own comment
 * says the legitimate paths "all go through someone who already holds
 * authority (an inviter's JWT, a claim token, an admin role-management route)",
 * and for the FIRST user at a NEW company none of those three exists yet.
 *
 * Observable effect, taking #1321's own worked example: POST /equity-grants
 * returns 201, the row is written with `companyId: undefined`, GET
 * /equity-grants returns [], and #970's deny-indeterminable-tenancy rule makes
 * the row unreadable by everyone except a platform role. The user gets a
 * success response and sees nothing. Silently orphaned data, not an error.
 *
 * WHICH OF #1321's TWO OPTIONS, AND WHY IT IS NOT A PRODUCT GUESS
 *
 * #1321 asks for a product decision between (1) letting POST /companies link
 * its creator as founder, and (2) keeping company creation claim-only. It
 * flags option 1 as "the natural answer" but wants the decision owned.
 *
 * The codebase already made that decision. `POST /api/v1/companies` is gated by
 * `middleware/companySetupMiddleware.allowCompanySetup`, whose own doc comment
 * reads:
 *
 *     Allows authenticated users without a company to create their first
 *     company during onboarding, bypassing the normal RBAC permission check.
 *     Once a user has a companyId, normal permission checks apply.
 *
 * So the route exists SPECIFICALLY to let a scopeless user create their first
 * company — it was built for exactly this flow and simply never finished the
 * linkage. Option 1 is not a new product direction; it is completing an
 * existing one. And the guard #1321 asks for ("link only when the user
 * currently has no companyId") is already enforced by that middleware, which
 * falls through to normal RBAC the moment a user has one.
 *
 * The authority question is answered too: a user who just created a company
 * demonstrably has authority over it, so the linkage is still derived
 * server-side from a real act rather than from a client assertion. #1197's
 * principle holds — the client never names the company it wants.
 */

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));

/**
 * Issue #2148: the User model is backed by an in-memory store whose rows have
 * the shape a real ZeroDB store holds. This file previously used a fixture
 * where `userId === _id === 'u_new'` and an `updateRows` mock that answered
 * `{ modifiedCount: 1 }` for ANY filter, so linking by the wrong key passed
 * every test here while silently linking nobody in a real store.
 *
 * Real rows (registerUser -> User.create -> ZeroDBModel.create): `userId` is
 * the business id that goes into the JWT (`<emailprefix>_<ts>`), `_id` is an
 * independent uuidv4 written by ZeroDBModel.create, and `row_id` is ZeroDB's
 * own row key. `updateOne` here matches EXACTLY on every query key, as the
 * model's exact-match post-filter does, and reports how many rows it modified.
 */
jest.mock('../../models/User', () => {
  const store = { rows: [] };
  const matches = (row, query) => Object.entries(query).every(([k, v]) => row[k] === v);
  return {
    __store: store,
    findById: jest.fn(),
    findOne: jest.fn(async (query) => store.rows.find((r) => matches(r, query)) || null),
    findByIdAndUpdate: jest.fn(),
    updateOne: jest.fn(async (query, update) => {
      const row = store.rows.find((r) => matches(r, query));
      if (!row) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
      Object.assign(row, update.$set || update);
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    }),
  };
});

const zerodbService = require('../../services/zerodbService');
const User = require('../../models/User');
const companyController = require('../../controllers/Company');

/** The stored users row for a freshly-registered self-signup user. */
const storedRow = (overrides = {}) => ({
  row_id: '932b4ddb-e58f-4fe0-8086-570dfae7f660',
  _id: '6210f9eb-85ad-4656-a942-e8e9a54a14eb',
  userId: 'founder_6lksfo',
  email: 'founder@newco.example',
  role: 'investor',
  companyId: null,
  ...overrides,
});

/** req.user exactly as middleware/authMiddleware.js builds it from a row. */
const reqUserFor = (row) => ({
  userId: row.userId,
  _id: row._id || row.userId,
  email: row.email,
  role: row.role,
  permissions: [],
  companyId: row.companyId || null,
});

/** A freshly-registered self-signup user: authenticated, no company. */
let SCOPELESS;

/** A user who already belongs to a company. */
let SCOPED;

function mockReqRes(user, body = {}) {
  return {
    req: { params: {}, query: {}, body, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const bodyOf = (res) => res.json.mock.calls[0][0];

/** The scopeless user's row as it is now persisted. */
const persistedScopeless = () => User.__store.rows.find((r) => r.email === 'founder@newco.example');

/** The companyId PERSISTED on the creating user's row (not merely requested). */
const linkedCompanyId = () => persistedScopeless()?.companyId ?? undefined;

/** The role PERSISTED on the creating user's row. */
const linkedRole = () => persistedScopeless()?.role;

beforeEach(() => {
  jest.clearAllMocks();
  const scopelessRow = storedRow();
  const scopedRow = storedRow({
    row_id: 'r-old', _id: 'b3f0c1d2-0000-4000-8000-000000000001', userId: 'old_abc123',
    email: 'old@existing.example', role: 'founder', companyId: 'COMP-EXISTING',
  });
  User.__store.rows = [scopelessRow, scopedRow];
  SCOPELESS = reqUserFor(scopelessRow);
  SCOPED = reqUserFor(scopedRow);
  // No duplicate company exists.
  zerodbService.queryTable.mockResolvedValue({ data: [] });
  zerodbService.insertRow.mockImplementation(async (_t, row) => ({ data: [{ row_id: 'r1', row_data: row }] }));
  zerodbService.updateRows.mockResolvedValue({ modified_count: 0, matched_count: 0 });
  User.findById.mockResolvedValue(null);
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  console.error.mockRestore?.();
});

describe('#2148 the link must use the key the stored users row actually carries', () => {
  it('the fixture models the real store: row _id is NOT the JWT userId', () => {
    // Guard against this file regressing to the fixture that hid #2148.
    const row = persistedScopeless();
    expect(row._id).not.toBe(row.userId);
    expect(SCOPELESS.userId).toBe(row.userId);
  });

  it('persists companyId and founder role on the row addressed by the JWT userId', async () => {
    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    const body = bodyOf(res);
    expect(linkedCompanyId()).toBe(body.companyId);
    expect(linkedRole()).toBe('founder');
    expect(User.updateOne).toHaveBeenCalledWith(
      { userId: 'founder_6lksfo' },
      expect.objectContaining({ companyId: body.companyId })
    );
  });

  it('reports companyLinked:true only because the row was actually modified', async () => {
    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(bodyOf(res).companyLinked).toBe(true);
    expect(bodyOf(res).tokenRefreshRequired).toBe(true);
  });

  it('reports companyLinked:false and logs when no users row matched', async () => {
    // THE BUG: the write matched nothing, and the handler still said
    // companyLinked/tokenRefreshRequired true because it never read the result.
    User.__store.rows = [];
    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(bodyOf(res).companyLinked).toBe(false);
    expect(bodyOf(res).tokenRefreshRequired).toBe(false);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/#2148/));
  });

  it('does not report a link when the store reports anything other than exactly one row', async () => {
    User.updateOne.mockResolvedValueOnce({ acknowledged: true, matchedCount: 2, modifiedCount: 2 });
    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(bodyOf(res).companyLinked).toBe(false);
  });

  it('never addresses the users row through the raw updateRows({ _id: <JWT userId> }) shape', async () => {
    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    const usersWrites = zerodbService.updateRows.mock.calls.filter(([t]) => t === 'users');
    expect(usersWrites).toEqual([]);
  });

  it('falls back to the row _id only for a legacy row that has no userId', async () => {
    const legacy = storedRow({ userId: undefined, email: 'founder@newco.example' });
    delete legacy.userId;
    User.__store.rows = [legacy];
    const user = { _id: legacy._id, email: legacy.email, role: 'investor', companyId: null };

    const { req, res } = mockReqRes(user, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(User.updateOne).toHaveBeenCalledWith({ _id: legacy._id }, expect.any(Object));
    expect(bodyOf(res).companyLinked).toBe(true);
  });
});

describe('#1321 a scopeless user who creates a company becomes linked to it', () => {
  it('writes the new companyId onto the creating user', async () => {
    // THE BUG. createCompany wrote the company row and never touched the User,
    // so the creator remained scopeless and every subsequent create orphaned
    // its data.
    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(linkedCompanyId()).toBeTruthy();
  });

  it('links the user to the company that was actually created', async () => {
    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    const created = bodyOf(res);
    const createdId = created?.companyId || created?.company?.companyId || created?.data?.companyId;
    expect(linkedCompanyId()).toBe(createdId);
  });

  it('still returns the created company', async () => {
    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('reports the linkage so the client knows to refresh its token', async () => {
    // The caller's existing JWT still carries companyId: null. Without a
    // signal, the client would create the company, believe it succeeded, and
    // keep making scopeless calls until it happened to re-login — which is the
    // same silent-orphan failure in a new costume.
    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    const body = bodyOf(res);
    expect(JSON.stringify(body)).toMatch(/companyLinked|tokenRefreshRequired|reauth/i);
  });
});

describe('#1321 the linkage must not become a way to re-point an existing user', () => {
  // #1321 asks for a guard against "a user re-pointing themselves by creating
  // a throwaway company". allowCompanySetup already falls through to normal
  // RBAC once a user has a companyId, but the controller must not rely on the
  // middleware alone — a second caller (a script, a future route) would bypass
  // it. Defence at the write, per #973's lesson.
  it('does NOT overwrite the companyId of a user who already has one', async () => {
    const { req, res } = mockReqRes(SCOPED, { name: 'ThrowawayCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(User.updateOne).not.toHaveBeenCalled();
    const scopedRow = User.__store.rows.find((r) => r.userId === SCOPED.userId);
    expect(scopedRow.companyId).toBe('COMP-EXISTING');
  });

  it('still lets an already-scoped user create a company', async () => {
    // Creating additional companies is a legitimate operation for someone with
    // the permission; it just must not move them.
    const { req, res } = mockReqRes(SCOPED, { name: 'SecondCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('never takes the companyId to link from the request body', async () => {
    // #1197's principle: the client must not name the tenant it joins. The
    // linked company is the one the server just created, not one the caller
    // asked for.
    // NOTE: supplying companyId also requires the other three fields, per
    // createCompany's own validation — otherwise this 400s before reaching
    // the linkage and the test would pass vacuously.
    const { req, res } = mockReqRes(SCOPELESS, {
      name: 'NewCo',
      companyType: 'startup',
      companyId: 'COMP-VICTIM',
      RegisteredAddress: '1 Main St',
      TaxID: '00-0000000',
      corporationDate: '2026-01-01',
    });
    await companyController.createCompany(req, res);

    expect(linkedCompanyId()).not.toBe('COMP-VICTIM');
  });
});

describe('#1321 a failed linkage must not silently orphan the user', () => {
  it('still returns 201 when the company was created but the link failed', async () => {
    // The company row exists; failing the request would tell the caller their
    // company was not created when it was, and a retry would hit the duplicate
    // check. Report success with the linkage flagged as not done.
    User.updateOne.mockRejectedValueOnce(new Error('zerodb down'));

    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('does not claim the user was linked when the write failed', async () => {
    User.updateOne.mockRejectedValueOnce(new Error('zerodb down'));

    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    const body = bodyOf(res);
    // Whatever the flag is called, it must not be truthy on a failed write —
    // a client that trusts it would keep making scopeless calls believing it
    // is scoped.
    const flag = body.companyLinked ?? body.data?.companyLinked;
    expect(flag).not.toBe(true);
  });

  it('tolerates a caller with no resolvable user id', async () => {
    const { req, res } = mockReqRes({ email: 'x@y.z', companyId: null }, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(linkedCompanyId()).toBeUndefined();
  });
});

describe('#1321 the end-to-end property the issue asks to be asserted', () => {
  // "Worth asserting in a test that a freshly-registered user can reach a
  // state with a non-null companyId through public API calls alone — the
  // property that is currently false and that no existing test covers."
  it('a scopeless user reaches a non-null companyId via POST /companies alone', async () => {
    expect(persistedScopeless().companyId).toBeNull();

    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    // Asserted on the PERSISTED row, keyed the way the store keys it — not on
    // what the handler asked for, which is how #2148 stayed green.
    expect(persistedScopeless().companyId).toBeTruthy();
    expect(persistedScopeless().companyId).not.toBeNull();
  });
});
