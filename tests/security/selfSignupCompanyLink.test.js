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

jest.mock('../../models/User', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  updateOne: jest.fn(),
}));

const zerodbService = require('../../services/zerodbService');
const User = require('../../models/User');
const companyController = require('../../controllers/Company');

/** A freshly-registered self-signup user: authenticated, no company, no role. */
const SCOPELESS = {
  userId: 'u_new', id: 'u_new', _id: 'u_new',
  email: 'founder@newco.example', companyId: null, role: 'founder',
};

/** A user who already belongs to a company. */
const SCOPED = { ...SCOPELESS, userId: 'u_old', id: 'u_old', _id: 'u_old', companyId: 'COMP-EXISTING' };

function mockReqRes(user, body = {}) {
  return {
    req: { params: {}, query: {}, body, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const bodyOf = (res) => res.json.mock.calls[0][0];

/**
 * The companyId written onto the user row, if any.
 *
 * NOTE: createCompany links via `zerodbService.updateRows('users', ...)`, NOT
 * via the User model. #1321's table says POST /companies "creates the company
 * row but does not link the creating user to it" — that is the one row of its
 * analysis that is wrong, and a test asserting on `User.findByIdAndUpdate`
 * would have passed vacuously while reporting the feature as missing.
 */
const linkedCompanyId = () => {
  for (const [table, payload] of zerodbService.updateRows.mock.calls) {
    if (table !== 'users') continue;
    const update = payload?.update || {};
    if (update.companyId !== undefined) return update.companyId;
  }
  return undefined;
};

/** The role written onto the user row during linkage, if any. */
const linkedRole = () => {
  for (const [table, payload] of zerodbService.updateRows.mock.calls) {
    if (table !== 'users') continue;
    const update = payload?.update || {};
    if (update.role !== undefined) return update.role;
  }
  return undefined;
};

beforeEach(() => {
  jest.clearAllMocks();
  // No duplicate company exists.
  zerodbService.queryTable.mockResolvedValue({ data: [] });
  zerodbService.insertRow.mockImplementation(async (_t, row) => ({ data: [{ row_id: 'r1', row_data: row }] }));
  zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });
  User.findByIdAndUpdate.mockResolvedValue({ ...SCOPELESS, companyId: 'COMP-NEW' });
  User.updateOne.mockResolvedValue({ modifiedCount: 1 });
  User.findById.mockResolvedValue({ ...SCOPELESS });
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

    expect(linkedCompanyId()).toBeUndefined();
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
    zerodbService.updateRows.mockRejectedValue(new Error('zerodb down'));

    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('does not claim the user was linked when the write failed', async () => {
    zerodbService.updateRows.mockRejectedValue(new Error('zerodb down'));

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
    let persisted = { ...SCOPELESS };
    zerodbService.updateRows.mockImplementation(async (table, payload) => {
      if (table === 'users') persisted = { ...persisted, ...(payload?.update || {}) };
      return { modifiedCount: 1 };
    });

    expect(persisted.companyId).toBeNull();

    const { req, res } = mockReqRes(SCOPELESS, { name: 'NewCo', companyType: 'startup' });
    await companyController.createCompany(req, res);

    expect(persisted.companyId).toBeTruthy();
    expect(persisted.companyId).not.toBeNull();
  });
});
