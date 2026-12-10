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

// #1261 moved exerciseGrant's ledger write into the model (see the note on the
// exerciseGrant describe block below). Mocked so these cases stay
// controller-level; the model's own behaviour is covered by
// tests/security/exerciseLedgerLostUpdate.test.js and
// tests/security/exercisePriceIntegrity.test.js.
jest.mock('../../models/EquityGrant', () => ({
  recordExercise: jest.fn()
}));

const controller = require('../../controllers/equityGrantController');
const databaseAdapter = require('../../services/databaseAdapter');
const EquityGrant = require('../../models/EquityGrant');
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
    // Issue #2273: createEquityGrant now confirms employeeId resolves to a
    // stakeholder in the SERVER-RESOLVED company. These tenancy tests must see a
    // matching stakeholder in whichever company the row lands in, or the new
    // validation would 400 before the tenancy assertion under test is reached.
    // The stakeholders span both companies and every employeeId these cases use;
    // the per-company filter inside the check still prevents a cross-tenant match.
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model === 'Stakeholder') {
        return [
          { stakeholderId: 'EMP-1', companyId: ATTACKER_CO },
          { stakeholderId: 'EMP-2', companyId: VICTIM_CO },
          { stakeholderId: 'EMP-3', companyId: VICTIM_CO },
          { stakeholderId: EMPLOYEE_ID, companyId: VICTIM_CO },
          { stakeholderId: EMPLOYEE_ID, companyId: ATTACKER_CO },
        ];
      }
      return [];
    });
  });

  // Issue #2273: the tenancy cases supply a complete, valid grant body so they
  // exercise the company-pinning they are about rather than tripping the new
  // required-field validation first.
  const validBody = (extra = {}) => ({
    employeeId: EMPLOYEE_ID,
    grantType: 'ISO',
    numberOfShares: 1000,
    grantDate: '2020-01-01',
    ...extra,
  });

  describe('createEquityGrant', () => {
    it('ignores a companyId in the body from a company-scoped caller', async () => {
      const req = mkReq(ATTACKER_FOUNDER, {
        body: validBody({ companyId: VICTIM_CO, employeeId: 'EMP-1' })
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
        body: validBody({ companyId: VICTIM_CO })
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
      const req = mkReq(OWNER, { body: validBody({ numberOfShares: 500, employeeId: 'EMP-2' }) });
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
  // REPAIRED after #1261. These three cases were left broken on main: #1261's
  // fix moved the ledger write out of this handler and into
  // `EquityGrant.recordExercise`, so `databaseAdapter.findByIdAndUpdate` is
  // never called here any more. Two of them died on
  // `const [, writeId] = ...mock.calls[0]` with "undefined is not iterable",
  // and the third ("does not report success when the write records nothing")
  // was passing only by accident — it stubbed a function the handler no longer
  // calls, and the 500 it asserted came from an unrelated path.
  //
  // The #913 guarantee they exist to protect is unchanged and still
  // load-bearing: the write must target the grant that authorization RESOLVED,
  // never the raw `req.params.id`. That property now manifests as
  // `recordExercise` being keyed on the resolved grant's own `grantId`, which
  // is a STRONGER form of it — the handler can no longer pass an id of its own
  // choosing at all. Asserted that way below rather than through a call shape
  // that no longer exists.
  //
  // Rewritten rather than deleted: a security guard that stops executing is
  // worse than one that fails, because the suite still reports 14 passing
  // cases and nobody notices the coverage left.
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimGrant());
    EquityGrant.recordExercise.mockResolvedValue({ acknowledged: true, modifiedCount: 1 });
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

    // Pre-#1307 the read went through the resolved row id while the write
    // passed the raw `req.params.id`. For a grantId those differ, so the write
    // targeted an id that is not a row key.
    expect(EquityGrant.recordExercise).toHaveBeenCalledWith(
      victimGrant().grantId,
      expect.objectContaining({ sharesExercised: 100 })
    );
    expect(res.statusCode).toBe(200);
  });

  it('does not report success when the write cannot be read back', async () => {
    // The silent-failure half: a write whose effect never landed was reported
    // as a completed exercise — 200 with a null body while exercisedShares and
    // exerciseHistory never moved. An optionholder is told the exercise
    // succeeded and the ledger disagrees.
    databaseAdapter.findById
      .mockResolvedValueOnce(victimGrant())   // authorization read
      .mockResolvedValueOnce(null);           // post-write re-read
    const req = mkReq(OWNER, { body: { sharesToExercise: 100 } });
    const res = mkRes();

    await controller.exerciseGrant(req, res);

    expect(res.statusCode).not.toBe(200);
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('records the exercise normally by row id', async () => {
    databaseAdapter.findById
      .mockResolvedValueOnce(victimGrant())
      .mockResolvedValueOnce({ ...victimGrant(), exercisedShares: 100 });

    const req = mkReq(OWNER, { body: { sharesToExercise: 100 } });
    const res = mkRes();

    await controller.exerciseGrant(req, res);

    expect(res.statusCode).toBe(200);
    expect(EquityGrant.recordExercise).toHaveBeenCalledWith(
      victimGrant().grantId,
      expect.objectContaining({ sharesExercised: 100 })
    );
    expect(res.body.exercisedShares).toBe(100);
  });

  it('never reaches the ledger write for a grant the caller does not own', async () => {
    // The actual #913 property, now asserted directly instead of only via the
    // id the write used: an unauthorized caller must not get as far as a write
    // at all. This case did not exist before and is the one worth having.
    const req = mkReq(ATTACKER_FOUNDER, { body: { sharesToExercise: 100 } });
    const res = mkRes();

    await controller.exerciseGrant(req, res);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(EquityGrant.recordExercise).not.toHaveBeenCalled();
  });
});
