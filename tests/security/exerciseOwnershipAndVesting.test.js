/**
 * Regression tests for issues #909 and #936
 *
 * #909 — controllers/exerciseController.js had no company-ownership check on
 * any handler. Every route in routes/v1/exerciseRoutes.js is gated by
 * hasRole(['super_admin','admin','founder','manager']), which only proves the
 * caller holds one of those roles at SOME company. These handlers drive the
 * option-exercise workflow and completion issues REAL SHARES against a cap
 * table, so a cross-tenant write approves another company's equity
 * transaction:
 *
 *   POST /:id/approve | /reject | /process | /complete | /cancel
 *   GET  /:id
 *   GET  /company/:companyId                 their whole exercise pipeline
 *   GET  /stakeholder/:stakeholderId         no company term at all
 *   GET  /grant/:equityGrantId[/summary]     keyed purely off a grant id
 *   POST /validate-partial                   grant id from the body
 *   GET  /company/:companyId/iso-exercises/:taxYear   IRS Form 3921 data
 *
 * #936 — services/exerciseService.js never loaded the EquityGrant at all. The
 * available-shares validation compared `vestedShares` and `grantTotalShares`
 * from req.body against each other, and the whole check sat behind
 * `if (grantTotalShares !== undefined)`. So a caller could:
 *   (a) omit grantTotalShares and skip validation entirely, or
 *   (b) claim vestedShares: 999999 and raise the ceiling it was checked against
 * and have the request approved and COMPLETED, issuing real shares beyond what
 * was vested. Nothing re-checked at approve/process/complete either, and
 * nothing ever called EquityGrant.recordExercise(), so the grant's own
 * exercisedShares counter stayed 0 forever.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/ExerciseRequest', () => ({
  create: jest.fn(),
  // #1700: `findById` resolves nothing, as the real base model does on a
  // ZeroDB row — those carry `row_id` and never `_id`, and
  // `ZeroDBModel.findById` compares `_id` in both of its halves. The finders
  // the service actually uses are declared alongside it.
  findById: jest.fn(),
  findByExerciseRequestId: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  findOneAndUpdate: jest.fn(),
  getExerciseSummaryByGrant: jest.fn(),
  getISOExercisesForTaxYear: jest.fn(),
  findByEquityGrant: jest.fn()
}));
jest.mock('../../models/EquityGrant', () => ({
  findByGrantId: jest.fn(),
  recordExercise: jest.fn()
}));
jest.mock('../../models/Form3921', () => ({ create: jest.fn() }));
jest.mock('../../services/taxWithholdingService');

const ExerciseService = require('../../services/exerciseService');
const ExerciseRequest = require('../../models/ExerciseRequest');
const EquityGrant = require('../../models/EquityGrant');

const ATTACKER_COMPANY = 'company-attacker';
const VICTIM_COMPANY = 'company-victim';

describe('exerciseService validates against the real grant (#936)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ExerciseRequest.create.mockResolvedValue({ _id: 'req-1', status: 'pending' });
    ExerciseRequest.getExerciseSummaryByGrant.mockResolvedValue({
      totalExercisedShares: 0,
      exerciseCount: 0
    });
  });

  // A grant for 1000 shares, fully vested, with 900 already exercised.
  // Only 100 shares remain exercisable, whatever the request body claims.
  const grantWith100Left = () => {
    EquityGrant.findByGrantId.mockResolvedValue({
      grantId: 'grant-1',
      companyId: ATTACKER_COMPANY,
      numberOfShares: 1000,
      exercisedShares: 900,
      strikePrice: 1,
      vestingSchedule: {}
    });
  };

  const request = (extra = {}) => ({
    companyId: ATTACKER_COMPANY,
    stakeholderId: 'sh-1',
    equityGrantId: 'grant-1',
    optionType: 'ISO',
    sharesRequested: 500,
    exercisePrice: 1,
    currentFMV: 10,
    requestedBy: 'u1',
    ...extra
  });

  it('refuses an over-exercise even when the body claims a huge vestedShares', async () => {
    // (b) from the issue: the lie used to set its own ceiling.
    grantWith100Left();

    await expect(
      ExerciseService.createExerciseRequest(
        request({ grantTotalShares: 999999, vestedShares: 999999 })
      )
    ).rejects.toThrow('Only 100 shares available');
    expect(ExerciseRequest.create).not.toHaveBeenCalled();
  });

  it('refuses an over-exercise when the body omits the grant fields entirely', async () => {
    // (a) from the issue: the whole check used to be opt-in, so omitting
    // grantTotalShares skipped validation and nothing else re-checked.
    grantWith100Left();

    await expect(ExerciseService.createExerciseRequest(request())).rejects.toThrow(
      'Only 100 shares available'
    );
    expect(ExerciseRequest.create).not.toHaveBeenCalled();
  });

  it('allows an exercise within the real remaining balance', async () => {
    grantWith100Left();

    await ExerciseService.createExerciseRequest(request({ sharesRequested: 100 }));

    expect(ExerciseRequest.create).toHaveBeenCalled();
  });

  it('records the grant-derived figures, ignoring whatever the body claimed', async () => {
    grantWith100Left();

    await ExerciseService.createExerciseRequest(
      request({ sharesRequested: 50, grantTotalShares: 999999, vestedShares: 999999 })
    );

    const created = ExerciseRequest.create.mock.calls[0][0];
    expect(created.exerciseDetails.grantTotalShares).toBe(1000);
    expect(created.exerciseDetails.vestedShares).toBe(1000);
    expect(created.exerciseDetails.previouslyExercised).toBe(900);
    expect(created.exerciseDetails.remainingExercisable).toBe(50);
  });

  it('respects the vesting schedule, not just the total grant size', async () => {
    // 1000 shares granted, vesting started one year ago on a 4-year monthly
    // schedule with a 1-year cliff: roughly a quarter vested, so a request for
    // the full 1000 must be refused even with nothing exercised yet.
    const oneYearAgo = new Date();
    oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
    EquityGrant.findByGrantId.mockResolvedValue({
      grantId: 'grant-1',
      companyId: ATTACKER_COMPANY,
      numberOfShares: 1000,
      exercisedShares: 0,
      strikePrice: 1,
      vestingSchedule: {
        vestingStartDate: oneYearAgo.toISOString(),
        cliffMonths: 12,
        vestingPeriodMonths: 48,
        vestingFrequency: 'monthly'
      }
    });

    await expect(
      ExerciseService.createExerciseRequest(request({ sharesRequested: 1000 }))
    ).rejects.toThrow(/shares available/);

    const resolved = await ExerciseService.resolveGrantExercisableShares('grant-1');
    expect(resolved.vestedShares).toBeGreaterThan(0);
    expect(resolved.vestedShares).toBeLessThan(1000);
  });

  it('refuses when the grant does not exist, rather than skipping validation', async () => {
    EquityGrant.findByGrantId.mockResolvedValue(null);

    await expect(ExerciseService.createExerciseRequest(request())).rejects.toThrow(
      'Equity grant not found'
    );
    expect(ExerciseRequest.create).not.toHaveBeenCalled();
  });

  it('falls back to request history when the grant has no exercisedShares counter', async () => {
    // Older rows predate the counter; the fallback must still draw down.
    EquityGrant.findByGrantId.mockResolvedValue({
      grantId: 'grant-1',
      companyId: ATTACKER_COMPANY,
      numberOfShares: 1000,
      exercisedShares: null,
      vestingSchedule: {}
    });
    ExerciseRequest.getExerciseSummaryByGrant.mockResolvedValue({
      totalExercisedShares: 950,
      exerciseCount: 3
    });

    const resolved = await ExerciseService.resolveGrantExercisableShares('grant-1');
    expect(resolved.availableShares).toBe(50);
  });

  describe('completion re-validates and records against the grant', () => {
    beforeEach(() => {
      // #1700: staged as a real ZeroDB row (`row_id` + `exerciseRequestId`, no
      // `_id`) and reached through the finder the service actually uses. The
      // previous fixture staged it on `findById` with an `_id`, a row shape
      // production cannot produce — so this suite's #936 share-ceiling
      // assertions were running against a record that, in production, could
      // never have been found at all.
      const row = {
        row_id: 'zr_req1row',
        exerciseRequestId: 'exr_req-1',
        companyId: ATTACKER_COMPANY,
        equityGrantId: 'grant-1',
        optionType: 'NSO',
        status: 'processed',
        paymentMethod: 'cash',
        exerciseDetails: { sharesRequested: 500, exercisePrice: 1, totalExerciseCost: 500 }
      };
      ExerciseRequest.findById.mockResolvedValue(null);
      ExerciseRequest.findByExerciseRequestId.mockImplementation(
        async (id) => (id === 'exr_req-1' ? { ...row } : null)
      );
      ExerciseRequest.findOne.mockImplementation(
        async (q = {}) => (q.row_id === 'zr_req1row' ? { ...row } : null)
      );
      ExerciseRequest.findOneAndUpdate.mockResolvedValue({
        ...row,
        status: 'completed'
      });
    });

    it('refuses to complete when the shares are no longer available', async () => {
      // Approve/process/complete were pure state transitions with no re-check,
      // so a request created when shares were free could still complete after
      // another exercise consumed them. Completion is where shares are issued.
      grantWith100Left();

      await expect(
        ExerciseService.completeExerciseRequest('exr_req-1', 'u1', { certificateNumber: 'C-1' })
      ).rejects.toThrow('Only 100 shares available');
      expect(ExerciseRequest.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('records the exercise on the grant when it does complete', async () => {
      EquityGrant.findByGrantId.mockResolvedValue({
        grantId: 'grant-1',
        companyId: ATTACKER_COMPANY,
        numberOfShares: 1000,
        exercisedShares: 0,
        strikePrice: 1,
        vestingSchedule: {}
      });
      EquityGrant.recordExercise.mockResolvedValue({ modifiedCount: 1 });

      await ExerciseService.completeExerciseRequest('exr_req-1', 'u1', { certificateNumber: 'C-1' });

      // Nothing in the codebase called this before, so exercisedShares stayed
      // 0 forever and a fully-exercised grant could be exercised again.
      expect(EquityGrant.recordExercise).toHaveBeenCalledWith(
        'grant-1',
        expect.objectContaining({ sharesExercised: 500 })
      );
    });
  });

  describe('validatePartialExercise ignores the caller\'s claimed ceiling', () => {
    it('uses the grant rather than the vestedShares argument', async () => {
      grantWith100Left();

      const result = await ExerciseService.validatePartialExercise('grant-1', 500, 999999);

      expect(result.isValid).toBe(false);
      expect(result.availableShares).toBe(100);
    });
  });
});

describe('exerciseController company ownership (#909)', () => {
  // The controller is exercised against a mocked service, so these cases are
  // about the authorization decision rather than the share arithmetic.
  jest.resetModules();

  const serviceMock = {
    getExerciseRequestById: jest.fn(),
    resolveGrantExercisableShares: jest.fn(),
    createExerciseRequest: jest.fn(),
    approveExerciseRequest: jest.fn(),
    rejectExerciseRequest: jest.fn(),
    processExerciseRequest: jest.fn(),
    completeExerciseRequest: jest.fn(),
    cancelExerciseRequest: jest.fn(),
    getExerciseRequestsByCompany: jest.fn(),
    getExerciseRequestsByStakeholder: jest.fn(),
    getExerciseSummaryByGrant: jest.fn(),
    getExercisesByGrant: jest.fn(),
    validatePartialExercise: jest.fn(),
    getISOExercisesForTaxYear: jest.fn(),
    generateForm3921: jest.fn(),
    checkExerciseWindow: jest.fn(),
    calculateExerciseDetails: jest.fn()
  };

  let controller;
  beforeAll(() => {
    jest.doMock('../../services/exerciseService', () => serviceMock);
    jest.doMock('../../services/taxWithholdingService', () => ({}));
    controller = require('../../controllers/exerciseController');
  });

  const VICTIM_MARKER = 'victim-exercise-detail-44120';

  const makeRes = () => ({
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  });

  const makeReq = (role, { params = {}, query = {}, body = {}, companyId = ATTACKER_COMPANY } = {}) => ({
    params,
    query,
    body,
    user: { _id: 'u', userId: 'u', role, companyId }
  });

  beforeEach(() => {
    Object.values(serviceMock).forEach((fn) => fn.mockReset());
    serviceMock.getExerciseRequestById.mockResolvedValue({
      _id: 'req-victim',
      companyId: VICTIM_COMPANY,
      equityGrantId: 'grant-victim',
      status: 'pending',
      notes: VICTIM_MARKER,
      exerciseDetails: { sharesRequested: 5000 }
    });
    serviceMock.resolveGrantExercisableShares.mockResolvedValue({
      grant: { grantId: 'grant-victim', companyId: VICTIM_COMPANY, notes: VICTIM_MARKER },
      totalShares: 10000,
      vestedShares: 10000,
      previouslyExercised: 0,
      availableShares: 10000
    });
  });

  const NON_ADMIN_ROLES = ['founder', 'manager'];

  const transitions = [
    { name: 'approveExerciseRequest', effect: 'approveExerciseRequest' },
    { name: 'rejectExerciseRequest', effect: 'rejectExerciseRequest', body: { reason: 'no' } },
    { name: 'processExerciseRequest', effect: 'processExerciseRequest' },
    {
      name: 'completeExerciseRequest',
      effect: 'completeExerciseRequest',
      body: { certificateNumber: 'C-1' }
    },
    { name: 'cancelExerciseRequest', effect: 'cancelExerciseRequest', body: { reason: 'no' } },
    { name: 'getExerciseRequestById', effect: null }
  ];

  describe.each(transitions)('$name', ({ name, effect, body = {} }) => {
    it.each(NON_ADMIN_ROLES)('refuses a %s at another company', async (role) => {
      const req = makeReq(role, { params: { id: 'req-victim' }, body: { ...body } });
      const res = makeRes();

      await controller[name](req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      if (effect) expect(serviceMock[effect]).not.toHaveBeenCalled();
    });

    it.each(NON_ADMIN_ROLES)('never leaks the victim request to a %s', async (role) => {
      const req = makeReq(role, { params: { id: 'req-victim' }, body: { ...body } });
      const res = makeRes();

      await controller[name](req, res);

      expect(JSON.stringify(res.json.mock.calls)).not.toContain(VICTIM_MARKER);
    });

    it('serves the owning company', async () => {
      serviceMock.getExerciseRequestById.mockResolvedValue({
        _id: 'req-own',
        companyId: ATTACKER_COMPANY,
        equityGrantId: 'grant-own',
        status: 'pending',
        exerciseDetails: { sharesRequested: 10 }
      });

      const req = makeReq('manager', { params: { id: 'req-own' }, body: { ...body } });
      const res = makeRes();

      await controller[name](req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('serves super_admin across companies', async () => {
      const req = makeReq('super_admin', { params: { id: 'req-victim' }, body: { ...body } });
      const res = makeRes();

      await controller[name](req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });

  describe('company- and grant-keyed endpoints', () => {
    it.each(NON_ADMIN_ROLES)(
      'getExerciseRequestsByCompany refuses a %s naming another company',
      async (role) => {
        const req = makeReq(role, { params: { companyId: VICTIM_COMPANY } });
        const res = makeRes();

        await controller.getExerciseRequestsByCompany(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(serviceMock.getExerciseRequestsByCompany).not.toHaveBeenCalled();
      }
    );

    it.each(NON_ADMIN_ROLES)(
      'getISOExercisesForTaxYear refuses a %s naming another company',
      async (role) => {
        const req = makeReq(role, { params: { companyId: VICTIM_COMPANY, taxYear: '2026' } });
        const res = makeRes();

        await controller.getISOExercisesForTaxYear(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(serviceMock.getISOExercisesForTaxYear).not.toHaveBeenCalled();
      }
    );

    it.each(['getExerciseSummaryByGrant', 'getExercisesByGrant'])(
      '%s refuses a grant owned by another company',
      async (name) => {
        const req = makeReq('manager', { params: { equityGrantId: 'grant-victim' } });
        const res = makeRes();

        await controller[name](req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(JSON.stringify(res.json.mock.calls)).not.toContain(VICTIM_MARKER);
      }
    );

    it('validatePartialExercise refuses a grant owned by another company', async () => {
      const req = makeReq('manager', {
        body: { equityGrantId: 'grant-victim', sharesRequested: 10, vestedShares: 100 }
      });
      const res = makeRes();

      await controller.validatePartialExercise(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(serviceMock.validatePartialExercise).not.toHaveBeenCalled();
    });

    it('getExerciseRequestsByStakeholder filters out other companies\' rows', async () => {
      // This endpoint has no company parameter at all, so the result is
      // filtered to the caller's own company.
      serviceMock.getExerciseRequestsByStakeholder.mockResolvedValue([
        { _id: 'r1', companyId: ATTACKER_COMPANY, notes: 'mine' },
        { _id: 'r2', companyId: VICTIM_COMPANY, notes: VICTIM_MARKER }
      ]);

      const req = makeReq('manager', { params: { stakeholderId: 'sh-1' } });
      const res = makeRes();

      await controller.getExerciseRequestsByStakeholder(req, res);

      const sent = JSON.stringify(res.json.mock.calls);
      expect(sent).toContain('mine');
      expect(sent).not.toContain(VICTIM_MARKER);
    });
  });

  describe('createExerciseRequest cannot be pointed at another company', () => {
    it('refuses a non-admin naming another company in the body', async () => {
      const req = makeReq('manager', {
        body: {
          companyId: VICTIM_COMPANY,
          stakeholderId: 'sh-1',
          equityGrantId: 'grant-1',
          optionType: 'ISO',
          sharesRequested: 10,
          exercisePrice: 1,
          currentFMV: 10
        }
      });
      const res = makeRes();

      await controller.createExerciseRequest(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(serviceMock.createExerciseRequest).not.toHaveBeenCalled();
    });
  });
});
