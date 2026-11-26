/**
 * Issue #1305 — activityController.createActivity trusts client-supplied
 * companyId.
 *
 *     exports.createActivity = async (req, res) => {
 *       const activity = await databaseAdapter.create('Activity', req.body);
 *
 * `req.body` goes straight into the row with no tenancy pinning at all, so a
 * caller names the tenant their activity is written into — cross-tenant
 * activity-feed injection. An activity feed is an audit-adjacent surface: a
 * planted row is a fabricated record of something having happened in another
 * company.
 *
 * THE LAST UNHARDENED HANDLER IN THIS FILE, which is what makes it the #1075
 * partial-sweep shape rather than an oversight:
 *
 *   getActivities    scoped by #893 (buildActivityFilter, falsy -> match nothing)
 *   getActivityById  scoped, with a 404-not-403 note so ids cannot be probed
 *   updateActivity   scoped by #904 (resolve-then-authorize, before mutating)
 *   deleteActivity   scoped by #904
 *   createActivity   NOTHING
 *
 * #904's own comment says it "fixed the reads in this file but left these two
 * write handlers unprotected" — and then fixed update and delete. Create was
 * the third write handler and was missed again.
 *
 * TWO THINGS BEYOND THE ISSUE'S SUGGESTION:
 *
 * 1. Setting `companyId` is not enough — the tenancy ALIASES have to be
 *    stripped. `{ ...req.body, companyId }` is correct only by key order, and a
 *    body carrying `company_id`, `ownerCompany`, `ParentCompanyID` etc. leaves
 *    a second tenancy field that the read side honours via `resourceCompanyId`.
 *    That is #1203's finding, and the reason these tests assert on alias
 *    spellings rather than just on `companyId`.
 *
 * 2. `updateActivity` does `delete updates.companyId` for non-admins — the
 *    literal key only, with the same alias hole. Asserted here so the two write
 *    paths cannot disagree about what "tenancy field" means.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  count: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const controller = require('../../controllers/activityController');

const OWN = 'comp_mine';
const VICTIM = 'comp_victim';

function mockRes() {
  return {
    status: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
}

const MEMBER = { userId: 'u1', _id: 'u1', role: 'founder', companyId: OWN };
const PLATFORM = { userId: 'u2', _id: 'u2', role: 'super_admin', companyId: 'comp_hq' };

/** The row actually handed to the data layer. */
function createdRow() {
  expect(databaseAdapter.create).toHaveBeenCalled();
  return databaseAdapter.create.mock.calls[0][1];
}

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.create.mockImplementation((_m, data) => Promise.resolve({ row_id: 'a1', ...data }));
});

describe('#1305 createActivity pins tenancy from the JWT, not the body', () => {
  it('writes the caller\'s own company when the body names another', async () => {
    // The exploit: a founder at comp_mine planting an activity in comp_victim.
    const req = {
      body: { activityType: 'login', description: 'planted', companyId: VICTIM },
      user: MEMBER,
      query: {},
      params: {},
    };
    const res = mockRes();

    await controller.createActivity(req, res);

    expect(createdRow().companyId).toBe(OWN);
    expect(createdRow().companyId).not.toBe(VICTIM);
  });

  it('writes the caller\'s company when the body names none', async () => {
    const req = { body: { activityType: 'login' }, user: MEMBER, query: {}, params: {} };
    const res = mockRes();

    await controller.createActivity(req, res);

    expect(createdRow().companyId).toBe(OWN);
  });

  it('keeps the non-tenancy fields the caller legitimately supplied', async () => {
    // A tenancy fix must not become a payload filter — the handler still has to
    // do its job.
    const req = {
      body: { activityType: 'document_upload', description: 'real', metadata: { k: 'v' } },
      user: MEMBER,
      query: {},
      params: {},
    };
    const res = mockRes();

    await controller.createActivity(req, res);

    const row = createdRow();
    expect(row.activityType).toBe('document_upload');
    expect(row.description).toBe('real');
    expect(row.metadata).toEqual({ k: 'v' });
  });

  it('answers 201 on the happy path', async () => {
    const req = { body: { activityType: 'login' }, user: MEMBER, query: {}, params: {} };
    const res = mockRes();

    await controller.createActivity(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
  });
});

describe('#1305 every tenancy ALIAS is stripped, not just the literal key', () => {
  /**
   * #1203's finding: `{ ...req.body, companyId }` is correct only because of
   * key order, and a body carrying a DIFFERENT spelling leaves a second
   * tenancy field on the row which `resourceCompanyId` honours on read. So the
   * row would be pinned to the caller under one name and to the victim under
   * another.
   */
  const ALIASES = ['company_id', 'ownerCompany', 'ownerCompanyId', 'ParentCompanyID', 'parentCompanyId'];

  it.each(ALIASES)('does not persist a client-supplied %s', async (alias) => {
    const req = {
      body: { activityType: 'login', [alias]: VICTIM },
      user: MEMBER,
      query: {},
      params: {},
    };
    const res = mockRes();

    await controller.createActivity(req, res);

    const row = createdRow();
    expect(row[alias]).toBeUndefined();
    expect(row.companyId).toBe(OWN);
  });

  it('strips an alias even when the literal companyId is also supplied', async () => {
    // Both spellings at once: the literal is overridden by key order, so only
    // the alias would survive — the case a `{...body, companyId}` fix misses.
    const req = {
      body: { activityType: 'login', companyId: OWN, ParentCompanyID: VICTIM },
      user: MEMBER,
      query: {},
      params: {},
    };
    const res = mockRes();

    await controller.createActivity(req, res);

    const row = createdRow();
    expect(row.ParentCompanyID).toBeUndefined();
    expect(row.companyId).toBe(OWN);
  });

  it('does not strip a field that merely contains the word company', async () => {
    // Non-vacuity for the stripper: over-broad removal would silently drop real
    // payload, which is a different bug in the same place.
    const req = {
      body: { activityType: 'login', companyName: 'Acme Inc', description: 'company offsite' },
      user: MEMBER,
      query: {},
      params: {},
    };
    const res = mockRes();

    await controller.createActivity(req, res);

    const row = createdRow();
    expect(row.companyName).toBe('Acme Inc');
    expect(row.description).toBe('company offsite');
  });
});

describe('#1305 a caller with no company scope is refused, not defaulted', () => {
  it('refuses rather than writing an untenanted row', async () => {
    /**
     * The platform really issues scopeless tokens — every authController mint
     * site uses `companyId: user.companyId || null` (#996/#1033). An
     * untenanted activity row is invisible to every scoped read (#970 denies
     * rows with no resolvable tenancy), so it would be written and then lost.
     */
    const req = {
      body: { activityType: 'login', companyId: VICTIM },
      user: { userId: 'u9', role: 'founder', companyId: null },
      query: {},
      params: {},
    };
    const res = mockRes();

    await controller.createActivity(req, res);

    expect(databaseAdapter.create).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('does not invent a default tenant', async () => {
    // #996: `|| 'default'` manufactures a REAL shared tenant that looks
    // correctly scoped because it genuinely is — to a company nobody owns.
    const req = {
      body: { activityType: 'login' },
      user: { userId: 'u9', role: 'founder' },
      query: {},
      params: {},
    };
    const res = mockRes();

    await controller.createActivity(req, res);

    for (const call of databaseAdapter.create.mock.calls) {
      expect(call[1]?.companyId).not.toBe('default');
    }
  });
});

describe('#1305 a platform role may still act for another company', () => {
  it('honours an explicit companyId from super_admin', async () => {
    // Removing this would break a real capability: a platform operator acting
    // on another company's behalf. #1003 records that a blanket "ignore the
    // body" fix silently removed exactly that.
    const req = {
      body: { activityType: 'login', companyId: VICTIM },
      user: PLATFORM,
      query: {},
      params: {},
    };
    const res = mockRes();

    await controller.createActivity(req, res);

    expect(createdRow().companyId).toBe(VICTIM);
  });

  it('falls back to the platform caller\'s own company when none is named', async () => {
    const req = { body: { activityType: 'login' }, user: PLATFORM, query: {}, params: {} };
    const res = mockRes();

    await controller.createActivity(req, res);

    expect(createdRow().companyId).toBe('comp_hq');
  });

  it('does NOT let a company-scoped admin name another company', async () => {
    /**
     * The #1007/#1008 line. `admin` is company-scoped, not platform-wide, and
     * this file imports ADMIN_ROLES — which is an alias of PLATFORM_ROLES, so
     * `admin` is correctly excluded. Asserted because the NAME suggests
     * otherwise and a future reader might "fix" it.
     */
    const req = {
      body: { activityType: 'login', companyId: VICTIM },
      user: { userId: 'u3', role: 'admin', companyId: OWN },
      query: {},
      params: {},
    };
    const res = mockRes();

    await controller.createActivity(req, res);

    expect(createdRow().companyId).toBe(OWN);
  });
});

describe('#1305 updateActivity strips aliases too, so the write paths agree', () => {
  /**
   * `updateActivity` does `delete updates.companyId` for non-admins — the
   * literal key only, with the same alias hole createActivity had. Two write
   * paths in one file disagreeing about what counts as a tenancy field is how
   * the next sweep misses one.
   */
  const EXISTING = { row_id: 'a1', companyId: OWN, activityType: 'login' };

  beforeEach(() => {
    databaseAdapter.findById.mockResolvedValue(EXISTING);
    databaseAdapter.findByIdAndUpdate.mockImplementation((_m, _id, data) => Promise.resolve({ ...EXISTING, ...data }));
  });

  it.each(['company_id', 'ownerCompany', 'ParentCompanyID'])(
    'does not let a non-admin move an activity via %s',
    async (alias) => {
      const req = {
        body: { description: 'edited', [alias]: VICTIM },
        user: MEMBER,
        params: { id: 'a1' },
        query: {},
      };
      const res = mockRes();

      await controller.updateActivity(req, res);

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
      const updates = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
      expect(updates[alias]).toBeUndefined();
      // ...while the legitimate edit still lands.
      expect(updates.description).toBe('edited');
    }
  );

  it('still blocks the literal companyId for a non-admin', async () => {
    const req = {
      body: { description: 'edited', companyId: VICTIM },
      user: MEMBER,
      params: { id: 'a1' },
      query: {},
    };
    const res = mockRes();

    await controller.updateActivity(req, res);

    const updates = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
    expect(updates.companyId).toBeUndefined();
  });
});
