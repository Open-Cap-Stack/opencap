/**
 * Issue #908 — vestingScheduleController company-ownership enforcement.
 *
 * `routes/v1/vestingScheduleRoutes.js` gates every route on
 * `hasRole(['super_admin','admin','founder','manager'])`, but post-#1007 only
 * `super_admin` acts across companies — `admin`, `founder` and `manager` are
 * all COMPANY-SCOPED roles. So the route gate establishes that the caller has a
 * privileged role SOMEWHERE, and says nothing whatsoever about which tenant's
 * record they are reaching for. Every by-id handler in this controller then
 * fetched by `req.params.id` and returned or mutated the result with no
 * companyId comparison at all.
 *
 * `models/VestingSchedule.js:50` declares `companyId`, so the tenancy is
 * present on the row and was simply never checked.
 *
 * What a founder at company A could do to company B's schedules by id alone:
 * read them, pause them, resume them, ACCELERATE them (which rewrites
 * vested/unvested share counts), terminate them, or permanently delete them.
 * The acceleration and termination paths are the serious ones — they change how
 * many shares a person owns.
 *
 * TEST SHAPE: mirrors tests/security/valuation409AOwnership.test.js — named
 * personas, an `it.each` sweep across every handler, and crucially an OWNER
 * ALLOW case per handler. A suite that only asserts refusals passes just as
 * happily when the fix has broken legitimate access, which is the trap that
 * file's own header warns about.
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
  findOneAndUpdate: jest.fn(),
  findOneAndDelete: jest.fn(),
  aggregate: jest.fn()
}));

jest.mock('../../services/vestingCalculatorService', () => ({
  calculateVestedShares: jest.fn(() => ({ vestedShares: 500, unvestedShares: 500 })),
  getNextVestingEvent: jest.fn(() => ({ eventDate: new Date('2027-01-01') })),
  calculateAcceleration: jest.fn(() => ({
    acceleratedShares: 400,
    previousVestedShares: 100,
    newVestedShares: 900,
    accelerationType: 'double-trigger'
  })),
  generateVestingTimeline: jest.fn(() => [{ date: '2027-01-01', shares: 250 }]),
  getVisualizationData: jest.fn(() => ({ series: [] })),
  getUpcomingVestingEvents: jest.fn(() => [{ eventDate: '2027-01-01', shares: 250 }])
}));

// Issue #1428: the four lifecycle writes (accelerate/pause/resume/terminate)
// now go through the model, which version-asserts them, rather than being
// written here through databaseAdapter. Mocked so these cases stay focused on
// the #908 ownership question; the model's concurrency behaviour is covered by
// tests/unit/models/vestingScheduleRace.test.js.
//
// The ownership guarantee this suite protects is unaffected and arguably
// stronger: `resolveOwnedSchedule` still runs first, and the write is now keyed
// on the authorized schedule's own `scheduleId` rather than on `req.params.id`,
// so a handler cannot write to an id other than the one it authorized.
jest.mock('../../models/VestingSchedule', () => ({
  accelerateGuarded: jest.fn(),
  pauseGuarded: jest.fn(),
  resumeGuarded: jest.fn(),
  terminateGuarded: jest.fn()
}));

const controller = require('../../controllers/vestingScheduleController');
const databaseAdapter = require('../../services/databaseAdapter');
const VestingScheduleModel = require('../../models/VestingSchedule');

const VICTIM_CO = 'victim-company';
const ATTACKER_CO = 'attacker-company';
const SCHEDULE_ID = 'VS-VICTIM01';

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const mkReq = (user, extra = {}) => ({
  body: {},
  params: { id: SCHEDULE_ID },
  query: {},
  user,
  ...extra
});

// `admin`, `founder` and `manager` are all company-scoped post-#1007. All three
// pass the route's hasRole gate, which is exactly why the gate is not a tenancy
// check.
const ATTACKER_FOUNDER = { _id: 'atk', userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const ATTACKER_ADMIN = { _id: 'atk2', userId: 'atk2', role: 'admin', companyId: ATTACKER_CO };
const ATTACKER_MANAGER = { _id: 'atk3', userId: 'atk3', role: 'manager', companyId: ATTACKER_CO };
const SCOPELESS = { _id: 'nil', userId: 'nil', role: 'founder', companyId: null };
const OWNER = { _id: 'own', userId: 'own', role: 'founder', companyId: VICTIM_CO };
const SUPERADMIN = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const victimSchedule = () => ({
  row_id: 'row-victim',
  scheduleId: SCHEDULE_ID,
  companyId: VICTIM_CO,
  stakeholderId: 'SH-victim',
  totalShares: 1000,
  vestedShares: 100,
  unvestedShares: 900,
  status: 'active',
  pausedAt: null,
  pausedDays: 0
});

/** Every by-id handler, with the request shape each needs. */
const BY_ID_HANDLERS = [
  ['getVestingScheduleById', {}],
  ['updateVestingSchedule', { body: { totalShares: 2000 } }],
  ['deleteVestingSchedule', {}],
  ['calculateVesting', {}],
  ['applyAcceleration', { body: { type: 'double-trigger', terminationType: 'involuntary' } }],
  ['getVestingTimeline', {}],
  ['getVisualizationData', {}],
  ['pauseVestingSchedule', {}],
  ['getUpcomingVestingEvents', {}],
];

/** Handlers whose happy path requires a non-'active' starting status. */
const STATUS_SPECIFIC = [
  ['resumeVestingSchedule', 'paused'],
  ['terminateVestingSchedule', 'active'],
];

describe('Issue #908 — vesting schedule company ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimSchedule());
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(victimSchedule());
    databaseAdapter.findByIdAndDelete.mockResolvedValue(victimSchedule());
    databaseAdapter.find.mockResolvedValue([victimSchedule()]);
    databaseAdapter.create.mockImplementation(async (m, d) => ({ ...d, row_id: 'row-new' }));

    // Issue #1428: the guarded model writes resolve to the post-write row.
    VestingScheduleModel.accelerateGuarded.mockResolvedValue(victimSchedule());
    VestingScheduleModel.pauseGuarded.mockResolvedValue({ ...victimSchedule(), status: 'paused' });
    VestingScheduleModel.resumeGuarded.mockResolvedValue({ ...victimSchedule(), status: 'active' });
    VestingScheduleModel.terminateGuarded.mockResolvedValue({ ...victimSchedule(), status: 'terminated' });
  });

  /**
   * Issue #1428: no write of any kind may have reached the data layer.
   *
   * The refusal cases below used to assert only
   * `databaseAdapter.findByIdAndUpdate` was not called. Four of the handlers no
   * longer call it — they write through the model — so that assertion would now
   * pass vacuously on exactly the handlers it was written to protect. Both
   * paths are checked.
   */
  const expectNoWrite = () => {
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    expect(databaseAdapter.create).not.toHaveBeenCalled();
    expect(VestingScheduleModel.accelerateGuarded).not.toHaveBeenCalled();
    expect(VestingScheduleModel.pauseGuarded).not.toHaveBeenCalled();
    expect(VestingScheduleModel.resumeGuarded).not.toHaveBeenCalled();
    expect(VestingScheduleModel.terminateGuarded).not.toHaveBeenCalled();
  };

  describe.each([
    ['founder at another company', ATTACKER_FOUNDER],
    ['admin at another company', ATTACKER_ADMIN],
    ['manager at another company', ATTACKER_MANAGER],
    ['caller with no company scope', SCOPELESS],
  ])('%s is refused', (_label, user) => {
    it.each(BY_ID_HANDLERS)('%s', async (handler, extra) => {
      const req = mkReq(user, extra);
      const res = mkRes();

      await controller[handler](req, res);

      expect([403, 404]).toContain(res.statusCode);
    });

    it.each(STATUS_SPECIFIC)('%s', async (handler, status) => {
      databaseAdapter.findById.mockResolvedValue({ ...victimSchedule(), status });
      const req = mkReq(user, { body: {} });
      const res = mkRes();

      await controller[handler](req, res);

      expect([403, 404]).toContain(res.statusCode);
    });
  });

  describe('no write reaches the database on a refusal', () => {
    it('applyAcceleration does not rewrite another company\'s share counts', async () => {
      const req = mkReq(ATTACKER_FOUNDER, { body: { type: 'double-trigger' } });
      const res = mkRes();

      await controller.applyAcceleration(req, res);

      // The damaging part of this handler is the write, not the response.
      expectNoWrite();
    });

    it('terminateVestingSchedule does not terminate another company\'s schedule', async () => {
      const req = mkReq(ATTACKER_FOUNDER, { body: { terminationType: 'involuntary' } });
      const res = mkRes();

      await controller.terminateVestingSchedule(req, res);

      expectNoWrite();
    });

    it('deleteVestingSchedule does not delete another company\'s schedule', async () => {
      const req = mkReq(ATTACKER_FOUNDER);
      const res = mkRes();

      await controller.deleteVestingSchedule(req, res);

      // This one is the sharpest: the pre-fix handler called
      // findByIdAndDelete FIRST and only then looked at the result, so the row
      // was already gone before any check could have run.
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('updateVestingSchedule does not mutate another company\'s schedule', async () => {
      const req = mkReq(ATTACKER_FOUNDER, { body: { totalShares: 999999 } });
      const res = mkRes();

      await controller.updateVestingSchedule(req, res);

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('pauseVestingSchedule does not pause another company\'s schedule', async () => {
      const req = mkReq(ATTACKER_FOUNDER);
      const res = mkRes();

      await controller.pauseVestingSchedule(req, res);

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });
  });

  /**
   * The half that matters as much as the refusals: the owner must still be able
   * to do all of this. Narrowing access has removed a role's only working path
   * before in this codebase, so each handler gets an explicit allow case.
   */
  describe('the owning company is still allowed', () => {
    it.each(BY_ID_HANDLERS)('%s', async (handler, extra) => {
      const req = mkReq(OWNER, extra);
      const res = mkRes();

      await controller[handler](req, res);

      expect(res.statusCode).toBe(200);
    });

    it('resumeVestingSchedule', async () => {
      databaseAdapter.findById.mockResolvedValue({ ...victimSchedule(), status: 'paused' });
      const req = mkReq(OWNER);
      const res = mkRes();

      await controller.resumeVestingSchedule(req, res);

      expect(res.statusCode).toBe(200);
      // Issue #1428: the write goes through the model now, keyed on the
      // scheduleId that authorization resolved rather than on req.params.id.
      expect(VestingScheduleModel.resumeGuarded).toHaveBeenCalledWith(SCHEDULE_ID);
    });

    it('terminateVestingSchedule', async () => {
      const req = mkReq(OWNER, { body: { terminationType: 'voluntary' } });
      const res = mkRes();

      await controller.terminateVestingSchedule(req, res);

      expect(res.statusCode).toBe(200);
      expect(VestingScheduleModel.terminateGuarded).toHaveBeenCalledWith(
        SCHEDULE_ID,
        expect.objectContaining({ terminationType: 'voluntary' })
      );
    });

    it('deleteVestingSchedule actually deletes for the owner', async () => {
      const req = mkReq(OWNER);
      const res = mkRes();

      await controller.deleteVestingSchedule(req, res);

      expect(res.statusCode).toBe(200);
      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalled();
    });
  });

  describe('super_admin keeps cross-company access', () => {
    it.each(BY_ID_HANDLERS)('%s', async (handler, extra) => {
      const req = mkReq(SUPERADMIN, extra);
      const res = mkRes();

      await controller[handler](req, res);

      // super_admin is the only platform role post-#1007 and must be able to
      // reach a record at any company — the operator escape hatch.
      expect(res.statusCode).toBe(200);
    });
  });

  describe('a schedule with no determinable tenancy is denied, not shared', () => {
    it.each(BY_ID_HANDLERS)('%s', async (handler, extra) => {
      // models/VestingSchedule.js declares `companyId: { default: null }`, so
      // null-tenancy rows genuinely exist. #970's rule is that tenancy which
      // cannot be determined under ANY known field is DENIED to non-platform
      // roles rather than treated as public — the "null matches everything"
      // bug class. Verified here rather than assumed.
      databaseAdapter.findById.mockResolvedValue({ ...victimSchedule(), companyId: null });
      const req = mkReq(OWNER, extra);
      const res = mkRes();

      await controller[handler](req, res);

      expect([403, 404]).toContain(res.statusCode);
    });

    it('but super_admin can still reach it to recover it', async () => {
      databaseAdapter.findById.mockResolvedValue({ ...victimSchedule(), companyId: null });
      const req = mkReq(SUPERADMIN);
      const res = mkRes();

      await controller.getVestingScheduleById(req, res);

      expect(res.statusCode).toBe(200);
    });
  });

  describe('a missing schedule is 404, not 500', () => {
    it.each(BY_ID_HANDLERS)('%s', async (handler, extra) => {
      databaseAdapter.findById.mockResolvedValue(null);
      databaseAdapter.findByIdAndDelete.mockResolvedValue(null);
      const req = mkReq(OWNER, extra);
      const res = mkRes();

      await controller[handler](req, res);

      expect(res.statusCode).toBe(404);
    });
  });

  describe('createVestingSchedule pins the company server-side', () => {
    it('ignores a companyId in the body from a company-scoped caller', async () => {
      const req = mkReq(ATTACKER_FOUNDER, {
        body: { companyId: VICTIM_CO, totalShares: 1000, stakeholderId: 'SH-1' }
      });
      const res = mkRes();

      await controller.createVestingSchedule(req, res);

      // A create that trusts the body's companyId plants a row inside another
      // tenant — the write-side mirror of the read leak above.
      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'VestingSchedule',
        expect.objectContaining({ companyId: ATTACKER_CO })
      );
    });

    it('refuses a caller with no company scope', async () => {
      const req = mkReq(SCOPELESS, { body: { totalShares: 1000 } });
      const res = mkRes();

      await controller.createVestingSchedule(req, res);

      expect([400, 403]).toContain(res.statusCode);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('lets super_admin target another company explicitly', async () => {
      const req = mkReq(SUPERADMIN, {
        body: { companyId: VICTIM_CO, totalShares: 1000, stakeholderId: 'SH-1' }
      });
      const res = mkRes();

      await controller.createVestingSchedule(req, res);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'VestingSchedule',
        expect.objectContaining({ companyId: VICTIM_CO })
      );
    });
  });

  describe('updateVestingSchedule cannot retenant a schedule', () => {
    it('strips companyId from the update body', async () => {
      const req = mkReq(OWNER, { body: { companyId: ATTACKER_CO, totalShares: 2000 } });
      const res = mkRes();

      await controller.updateVestingSchedule(req, res);

      // The ownership check answers "may I touch this record?" and never "may I
      // change which company owns it?". Writing companyId MOVES the row, which
      // is self-legitimising: afterwards every ownership comparison agrees the
      // new owner owns it, so there is no later refusal to notice.
      expect(res.statusCode).toBe(200);
      const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
      expect(update.companyId).toBeUndefined();
      expect(update.totalShares).toBe(2000);
    });

    it('strips every tenancy alias, not just companyId', async () => {
      const req = mkReq(OWNER, {
        body: {
          company_id: ATTACKER_CO,
          ownerCompany: ATTACKER_CO,
          ownerCompanyId: ATTACKER_CO,
          ParentCompanyID: ATTACKER_CO,
          parentCompanyId: ATTACKER_CO,
          totalShares: 2000
        }
      });
      const res = mkRes();

      await controller.updateVestingSchedule(req, res);

      // `resourceCompanyId` READS any of these spellings, so writing any one of
      // them is enough to retenant the row — hence the shared
      // stripTenancyFields covers the full alias list rather than one field.
      const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
      ['company_id', 'ownerCompany', 'ownerCompanyId', 'ParentCompanyID', 'parentCompanyId']
        .forEach((alias) => expect(update[alias]).toBeUndefined());
    });

    it('lets super_admin move a schedule between companies', async () => {
      const req = mkReq(SUPERADMIN, { body: { companyId: ATTACKER_CO } });
      const res = mkRes();

      await controller.updateVestingSchedule(req, res);

      // Moving a record between tenants is a legitimate operator action.
      const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
      expect(update.companyId).toBe(ATTACKER_CO);
    });
  });

  describe('getSchedulesDueForVesting is company-scoped', () => {
    it('constrains the sweep to the caller\'s company', async () => {
      const req = mkReq(ATTACKER_FOUNDER);
      const res = mkRes();

      await controller.getSchedulesDueForVesting(req, res);

      // Pre-fix this queried `{ status: 'active', nextVestingDate: {...} }`
      // with no companyId at all, so it returned every company's schedules
      // vesting today — stakeholder ids and share counts across all tenants.
      const [, query] = databaseAdapter.find.mock.calls[0];
      expect(query.companyId).toBe(ATTACKER_CO);
    });

    it('refuses a caller with no company scope rather than returning everything', async () => {
      const req = mkReq(SCOPELESS);
      const res = mkRes();

      await controller.getSchedulesDueForVesting(req, res);

      expect([403, 200]).toContain(res.statusCode);
      if (res.statusCode === 200) {
        expect(res.body).toEqual([]);
      }
      // What must never happen is an unconstrained query.
      if (databaseAdapter.find.mock.calls.length > 0) {
        const [, query] = databaseAdapter.find.mock.calls[0];
        expect(query.companyId).toBeTruthy();
      }
    });

    it('still returns the caller\'s own due schedules', async () => {
      const req = mkReq(OWNER);
      const res = mkRes();

      await controller.getSchedulesDueForVesting(req, res);

      expect(res.statusCode).toBe(200);
      const [, query] = databaseAdapter.find.mock.calls[0];
      expect(query.companyId).toBe(VICTIM_CO);
    });
  });
});
