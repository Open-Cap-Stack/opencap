/**
 * Issue #913 follow-up — the four gaps #1307 left open on
 * `controllers/equityGrantController.js`.
 *
 * #1307 closed the read-side IDOR: it added `resolveOwnedGrant` and applied it
 * to `updateGrantStatus`, `exerciseGrant`, `getVestingSchedule` and
 * `calculateEquityValue`, and scoped `getGrantsByEmployee` by company. That is
 * the bulk of #913 and this suite does not re-test it — the cases here are the
 * four things that survived it, each of which is reachable today:
 *
 *   1. `createEquityGrant` resolved companyId as
 *      `req.user?.companyId || req.body.companyId`, so a scopeless token let
 *      the request body choose the owning company.
 *   2. `createGrantFromTemplate` set no companyId at all and spread the body in.
 *   3. `getEmployeeGrantSummary` called `getGrantSummary(employeeId)` with no
 *      company scope, and that service queried `{ employeeId }` unfiltered.
 *   4. `exerciseGrant` wrote to the raw `req.params.id` while reading through
 *      the resolved row id.
 *
 * 1 and 2 are the WRITE-side mirror of the read leak #1307 fixed, and planting
 * is worse than reading: the row then legitimately belongs to the victim's
 * tenant, passes every later ownership check, and counts toward their
 * fully-diluted share count. 4 is a correctness bug, included because it lives
 * inside a handler #1307 just rewrote and fails silently with a 200.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  aggregate: jest.fn()
}));

jest.mock('../../services/documentTemplateService', () => ({
  generateDocument: jest.fn().mockResolvedValue({ content: '', htmlContent: '' })
}));

const controller = require('../../controllers/equityGrantController');
const databaseAdapter = require('../../services/databaseAdapter');
const equityGrantService = require('../../services/equityGrantService');

const VICTIM_CO = 'victim-company';
const ATTACKER_CO = 'attacker-company';
const GRANT_ROW = 'row-victim-grant';
const EMPLOYEE_ID = 'EMP-shared-id';

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const mkReq = (user, extra = {}) => ({
  body: {},
  params: { id: GRANT_ROW, employeeId: EMPLOYEE_ID },
  query: {},
  user,
  ...extra
});

const ATTACKER_FOUNDER = { _id: 'atk', userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const SCOPELESS = { _id: 'nil', userId: 'nil', role: 'founder', companyId: null };
const OWNER = { _id: 'own', userId: 'own', role: 'founder', companyId: VICTIM_CO };
const SUPERADMIN = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const victimGrant = () => ({
  row_id: GRANT_ROW,
  grantId: 'GRANT-VICTIM1',
  companyId: VICTIM_CO,
  employeeId: EMPLOYEE_ID,
  numberOfShares: 1000,
  exercisedShares: 0,
  exerciseHistory: [],
  strikePrice: 1.5,
  status: 'active',
  vestingStartDate: '2020-01-01',
  grantDate: '2020-01-01',
  vestingSchedule: { vestingPeriodMonths: 48, cliffMonths: 12, vestingFrequency: 'monthly' }
});

describe('#913 follow-up — create paths pin the company server-side', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.create.mockImplementation(async (m, d) => ({ ...d, row_id: 'row-new' }));
    databaseAdapter.find.mockResolvedValue([]);
  });

  describe('createEquityGrant', () => {
    it('ignores a companyId in the body from a company-scoped caller', async () => {
      const req = mkReq(ATTACKER_FOUNDER, {
        body: { companyId: VICTIM_CO, numberOfShares: 1000, employeeId: 'EMP-1' }
      });
      const res = mkRes();

      await controller.createEquityGrant(req, res);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'EquityGrant',
        expect.objectContaining({ companyId: ATTACKER_CO })
      );
    });

    it('refuses a scopeless caller instead of taking the body\'s word', async () => {
      const req = mkReq(SCOPELESS, {
        body: { companyId: VICTIM_CO, numberOfShares: 1000 }
      });
      const res = mkRes();

      await controller.createEquityGrant(req, res);

      // This is the precise pre-fix hole: `req.user?.companyId ||
      // req.body.companyId` meant a token with no company scope handed the
      // decision to the attacker's own payload.
      expect([400, 403]).toContain(res.statusCode);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('still lets super_admin target another company explicitly', async () => {
      const req = mkReq(SUPERADMIN, {
        body: { companyId: VICTIM_CO, numberOfShares: 1000 }
      });
      const res = mkRes();

      await controller.createEquityGrant(req, res);

      // Operating across companies is the one legitimate platform-role action,
      // and narrowing a create path has broken it before.
      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'EquityGrant',
        expect.objectContaining({ companyId: VICTIM_CO })
      );
    });

    it('still creates normally for a caller with a real scope', async () => {
      const req = mkReq(OWNER, { body: { numberOfShares: 500, employeeId: 'EMP-2' } });
      const res = mkRes();

      await controller.createEquityGrant(req, res);

      expect(res.statusCode).toBe(201);
      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'EquityGrant',
        expect.objectContaining({ companyId: VICTIM_CO, numberOfShares: 500 })
      );
    });
  });

  describe('createGrantFromTemplate', () => {
    const templateName = () => equityGrantService.getGrantTemplates()[0].name;

    it('ignores a companyId in the body', async () => {
      const req = mkReq(ATTACKER_FOUNDER, {
        body: { templateName: templateName(), companyId: VICTIM_CO, numberOfShares: 500 }
      });
      const res = mkRes();

      await controller.createGrantFromTemplate(req, res);

      // Pre-fix this path set no companyId at all and spread the body in, so
      // the body's value was the only one present.
      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'EquityGrant',
        expect.objectContaining({ companyId: ATTACKER_CO })
      );
    });

    it('refuses a scopeless caller rather than creating an untenanted grant', async () => {
      const req = mkReq(SCOPELESS, {
        body: { templateName: templateName(), numberOfShares: 500 }
      });
      const res = mkRes();

      await controller.createGrantFromTemplate(req, res);

      // An untenanted row is not harmless: #970 denies rows with no
      // determinable tenancy to every role but super_admin, so this produced a
      // grant nobody could read, update or delete.
      expect([400, 403]).toContain(res.statusCode);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('always tenants the created grant', async () => {
      const req = mkReq(OWNER, {
        body: { templateName: templateName(), numberOfShares: 500, employeeId: 'EMP-3' }
      });
      const res = mkRes();

      await controller.createGrantFromTemplate(req, res);

      expect(res.statusCode).toBe(201);
      const [, created] = databaseAdapter.create.mock.calls[0];
      expect(created.companyId).toBe(VICTIM_CO);
      // The template still has to apply — pinning the company must not have
      // replaced the template's own fields.
      expect(created.grantType).toBeTruthy();
      expect(created.vestingSchedule).toBeTruthy();
    });

    it('still rejects an unknown template with 400', async () => {
      const req = mkReq(OWNER, { body: { templateName: 'no-such-template' } });
      const res = mkRes();

      await controller.createGrantFromTemplate(req, res);

      expect(res.statusCode).toBe(400);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });
  });
});

describe('#913 follow-up — getEmployeeGrantSummary is company-scoped', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.find.mockResolvedValue([victimGrant()]);
  });

  it('constrains the underlying query to the caller\'s company', async () => {
    const req = mkReq(ATTACKER_FOUNDER);
    const res = mkRes();

    await controller.getEmployeeGrantSummary(req, res);

    // Asserted at the database call rather than on the service mock, so this
    // test proves the query is actually scoped rather than that an argument was
    // forwarded.
    const [, query] = databaseAdapter.find.mock.calls[0];
    expect(query.companyId).toBe(ATTACKER_CO);
    expect(query.employeeId).toBe(EMPLOYEE_ID);
  });

  it('refuses a scopeless caller rather than querying every company', async () => {
    const req = mkReq(SCOPELESS);
    const res = mkRes();

    await controller.getEmployeeGrantSummary(req, res);

    expect([403, 400]).toContain(res.statusCode);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('still returns the owner\'s own summary', async () => {
    const req = mkReq(OWNER);
    const res = mkRes();

    await controller.getEmployeeGrantSummary(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.totalGrants).toBe(1);
    const [, query] = databaseAdapter.find.mock.calls[0];
    expect(query.companyId).toBe(VICTIM_CO);
  });

  describe('the service itself refuses an unscoped call', () => {
    it('throws rather than running the cross-tenant query', async () => {
      // Required rather than optional on purpose. An optional scope argument
      // silently reverts to the unconstrained query at any call site that
      // forgets it — and the controller forgot it for exactly as long as this
      // method allowed it to.
      await expect(equityGrantService.getGrantSummary(EMPLOYEE_ID))
        .rejects.toThrow(/companyId/);
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('scopes the query when given a company', async () => {
      await equityGrantService.getGrantSummary(EMPLOYEE_ID, VICTIM_CO);

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'EquityGrant',
        { companyId: VICTIM_CO, employeeId: EMPLOYEE_ID }
      );
    });
  });
});

describe('#913 follow-up — exerciseGrant writes to the resolved row', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimGrant());
    databaseAdapter.findByIdAndUpdate.mockImplementation(async (m, id) => (
      id === GRANT_ROW ? { ...victimGrant(), exercisedShares: 100 } : null
    ));
    // resolveGrantId looks a GRANT- prefixed id up by grantId.
    databaseAdapter.find.mockResolvedValue([victimGrant()]);
  });

  it('resolves a GRANT- prefixed id for the write, not just the read', async () => {
    const req = mkReq(OWNER, {
      params: { id: 'GRANT-VICTIM1' },
      body: { sharesToExercise: 100 }
    });
    const res = mkRes();

    await controller.exerciseGrant(req, res);

    // Pre-fix the read went through the resolved row id and the write passed
    // the raw `req.params.id`. For a grantId those differ, so the write
    // targeted an id that is not a row key.
    const [, writeId] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(writeId).toBe(GRANT_ROW);
    expect(res.statusCode).toBe(200);
  });

  it('does not report success when the write records nothing', async () => {
    // The silent-failure half: findByIdAndUpdate returning null was never
    // inspected, so the handler answered 200 with a null body while
    // exercisedShares and exerciseHistory never moved. An optionholder is told
    // the exercise succeeded and the ledger disagrees.
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);
    const req = mkReq(OWNER, { body: { sharesToExercise: 100 } });
    const res = mkRes();

    await controller.exerciseGrant(req, res);

    expect(res.statusCode).not.toBe(200);
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('records the exercise normally by row id', async () => {
    const req = mkReq(OWNER, { body: { sharesToExercise: 100 } });
    const res = mkRes();

    await controller.exerciseGrant(req, res);

    expect(res.statusCode).toBe(200);
    const [, writeId, update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(writeId).toBe(GRANT_ROW);
    expect(update.exercisedShares).toBe(100);
    expect(update.exerciseHistory).toHaveLength(1);
  });
});
