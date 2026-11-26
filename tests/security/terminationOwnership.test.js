/**
 * Regression tests for issues #940 and #975
 *
 * controllers/terminationController.js had no company check anywhere. Every
 * route in routes/v1/terminationRoutes.js is gated by
 * hasRole(['super_admin','admin','founder','manager']), which only proves the
 * caller holds one of those roles at SOME company.
 *
 * #940 — a termination record governs an ex-employee's option exercise window,
 * so cross-tenant access here is not just a read leak:
 *
 *   POST /:id/extend-window  extend (or shrink) another company's exercise
 *                            deadline
 *   POST /:id/exercise       record a share exercise against another
 *                            company's cap table
 *   PUT  /:id                rewrite the record
 *   DELETE /:id              destroy it
 *   POST /:id/update-status  flip its status
 *   POST /:id/documents      generate termination paperwork for it
 *   GET  /:id, /:id/exercise-window  read it
 *
 * The list endpoints (getTerminations, getExpiringExerciseWindows) also read
 * `companyId` straight out of the query string and passed it on unchecked.
 *
 * #975 — the quantity guards were `if (!additionalDays)` and
 * `if (!shares || !exercisePrice)`, which reject only undefined, null, 0, ''
 * and NaN. Every NEGATIVE value passed straight through:
 *
 *   - a negative additionalDays SHRINKS the exercise window, and can
 *     retroactively close one, destroying an ex-employee's right to exercise
 *   - a negative shares count corrupts sharesExercised; subtracting a negative
 *     INFLATES the remaining balance instead of drawing it down, manufacturing
 *     exercisable shares that were never granted
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn()
}));

jest.mock('../../services/terminationService', () => ({
  processTermination: jest.fn(),
  calculateVestedShares: jest.fn(),
  getExerciseWindowStatus: jest.fn(),
  extendExerciseWindow: jest.fn(),
  recordExercise: jest.fn(),
  generateTerminationDocuments: jest.fn(),
  getTerminationsByCompany: jest.fn(),
  updateTerminationStatus: jest.fn()
}));

const controller = require('../../controllers/terminationController');
const databaseAdapter = require('../../services/databaseAdapter');
const terminationService = require('../../services/terminationService');

const ATTACKER_COMPANY = 'company-attacker';
const VICTIM_COMPANY = 'company-victim';
const NON_ADMIN_ROLES = ['founder', 'manager'];

const VICTIM_MARKER = 'victim-ex-employee-ssn-ref-55182';

const victimTermination = () => ({
  _id: 'term-victim',
  terminationId: 'TERM-VICTIM-1',
  companyId: VICTIM_COMPANY,
  employeeId: 'emp-victim',
  notes: VICTIM_MARKER,
  status: 'exercise_window_open',
  sharesExercised: 0,
  vestedSharesAtTermination: 10000
});

const makeRes = () => {
  const json = jest.fn();
  return { status: jest.fn().mockReturnValue({ json }), json };
};

const makeReq = (role, { params = {}, query = {}, body = {}, companyId = ATTACKER_COMPANY } = {}) => ({
  params,
  query,
  body,
  user: { _id: 'u', userId: 'u', role, companyId }
});

describe('terminationController company ownership (#940)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimTermination());
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ modified_count: 1 });
    databaseAdapter.findByIdAndDelete.mockResolvedValue({ deleted_count: 1 });
    databaseAdapter.find.mockResolvedValue([]);
    terminationService.extendExerciseWindow.mockResolvedValue({});
    terminationService.recordExercise.mockResolvedValue({});
    terminationService.getExerciseWindowStatus.mockResolvedValue({});
    terminationService.generateTerminationDocuments.mockResolvedValue({});
    terminationService.updateTerminationStatus.mockResolvedValue({});
    terminationService.getTerminationsByCompany.mockResolvedValue([]);
    terminationService.processTermination.mockResolvedValue({});
  });

  const byIdCases = [
    { name: 'getTerminationById', run: (q, s) => controller.getTerminationById(q, s) },
    {
      name: 'updateTermination',
      run: (q, s) => controller.updateTermination(q, s),
      body: { notes: 'hijacked' },
      effect: () => databaseAdapter.findByIdAndUpdate
    },
    {
      name: 'deleteTermination',
      run: (q, s) => controller.deleteTermination(q, s),
      effect: () => databaseAdapter.findByIdAndDelete
    },
    {
      name: 'getExerciseWindowStatus',
      run: (q, s) => controller.getExerciseWindowStatus(q, s),
      effect: () => terminationService.getExerciseWindowStatus
    },
    {
      name: 'extendExerciseWindow',
      run: (q, s) => controller.extendExerciseWindow(q, s),
      body: { additionalDays: 30 },
      effect: () => terminationService.extendExerciseWindow
    },
    {
      name: 'recordExercise',
      run: (q, s) => controller.recordExercise(q, s),
      body: { shares: 100, exercisePrice: 1.5 },
      effect: () => terminationService.recordExercise
    },
    {
      name: 'generateDocuments',
      run: (q, s) => controller.generateDocuments(q, s),
      effect: () => terminationService.generateTerminationDocuments
    },
    {
      name: 'updateStatus',
      run: (q, s) => controller.updateStatus(q, s),
      effect: () => terminationService.updateTerminationStatus
    }
  ];

  describe.each(byIdCases)('$name', ({ run, body = {}, effect }) => {
    it.each(NON_ADMIN_ROLES)('refuses a %s at another company', async (role) => {
      const req = makeReq(role, { params: { id: 'term-victim' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      if (effect) expect(effect()).not.toHaveBeenCalled();
    });

    it.each(NON_ADMIN_ROLES)('never leaks the victim record to a %s', async (role) => {
      const req = makeReq(role, { params: { id: 'term-victim' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      const sent = JSON.stringify([
        res.json.mock.calls,
        res.status.mock.results.map((r) => r.value && r.value.json && r.value.json.mock.calls)
      ]);
      expect(sent).not.toContain(VICTIM_MARKER);
      expect(sent).not.toContain('emp-victim');
    });

    it('serves the owning company', async () => {
      databaseAdapter.findById.mockResolvedValue({
        ...victimTermination(),
        companyId: ATTACKER_COMPANY
      });

      const req = makeReq('manager', { params: { id: 'term-own' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('serves super_admin across companies', async () => {
      const req = makeReq('super_admin', { params: { id: 'term-victim' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });

  describe('write ordering and field protection', () => {
    it('does not write before deciding, on update', async () => {
      const req = makeReq('manager', {
        params: { id: 'term-victim' },
        body: { notes: 'hijacked' }
      });
      await controller.updateTermination(req, makeRes());

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('does not delete before deciding', async () => {
      const req = makeReq('manager', { params: { id: 'term-victim' } });
      await controller.deleteTermination(req, makeRes());

      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('will not let an update move the record to another company', async () => {
      databaseAdapter.findById.mockResolvedValue({
        _id: 'term-own',
        companyId: ATTACKER_COMPANY
      });

      const req = makeReq('manager', {
        params: { id: 'term-own' },
        body: { notes: 'fine', companyId: VICTIM_COMPANY }
      });
      await controller.updateTermination(req, makeRes());

      const update = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
      expect(update).not.toHaveProperty('companyId');
      expect(update.notes).toBe('fine');
    });
  });

  describe('list endpoints no longer trust the query companyId', () => {
    it.each(NON_ADMIN_ROLES)('getTerminations refuses a %s naming another company', async (role) => {
      const req = makeReq(role, { query: { companyId: VICTIM_COMPANY } });
      const res = makeRes();

      await controller.getTerminations(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(terminationService.getTerminationsByCompany).not.toHaveBeenCalled();
    });

    it.each(NON_ADMIN_ROLES)(
      'getExpiringExerciseWindows refuses a %s naming another company',
      async (role) => {
        const req = makeReq(role, { query: { companyId: VICTIM_COMPANY } });
        const res = makeRes();

        await controller.getExpiringExerciseWindows(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(databaseAdapter.find).not.toHaveBeenCalled();
      }
    );

    it('serves the caller their own company', async () => {
      const req = makeReq('manager', { query: { companyId: ATTACKER_COMPANY } });
      const res = makeRes();

      await controller.getTerminations(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
      expect(terminationService.getTerminationsByCompany).toHaveBeenCalledWith(
        ATTACKER_COMPANY,
        expect.any(Object)
      );
    });
  });

  describe('createTermination is pinned to the caller\'s company', () => {
    it('ignores a body companyId from a non-admin caller', async () => {
      const req = makeReq('manager', {
        body: {
          employeeId: 'e1',
          companyId: VICTIM_COMPANY,
          terminationDate: '2026-01-01',
          terminationType: 'voluntary'
        }
      });
      await controller.createTermination(req, makeRes());

      expect(terminationService.processTermination).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_COMPANY })
      );
    });

    it('refuses a caller with no company scope rather than writing a null tenant', async () => {
      const req = {
        params: {},
        query: {},
        body: {
          employeeId: 'e1',
          companyId: VICTIM_COMPANY,
          terminationDate: '2026-01-01',
          terminationType: 'voluntary'
        },
        user: { _id: 'u', userId: 'u', role: 'manager' }
      };
      const res = makeRes();
      await controller.createTermination(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(terminationService.processTermination).not.toHaveBeenCalled();
    });
  });
});

describe('terminationController rejects negative quantities (#975)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // The caller owns the record, so only the value validation is under test.
    databaseAdapter.findById.mockResolvedValue({
      ...victimTermination(),
      companyId: ATTACKER_COMPANY
    });
    terminationService.extendExerciseWindow.mockResolvedValue({});
    terminationService.recordExercise.mockResolvedValue({});
    terminationService.calculateVestedShares.mockReturnValue({});
  });

  describe('extendExerciseWindow', () => {
    // A negative extension shrinks the window; -10000 closes it outright.
    it.each([-1, -30, -10000, '-5'])('refuses additionalDays %p', async (additionalDays) => {
      const req = makeReq('manager', {
        params: { id: 'term-own' },
        body: { additionalDays }
      });
      const res = makeRes();

      await controller.extendExerciseWindow(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(terminationService.extendExerciseWindow).not.toHaveBeenCalled();
    });

    it('still accepts a positive extension', async () => {
      const req = makeReq('manager', { params: { id: 'term-own' }, body: { additionalDays: 30 } });
      await controller.extendExerciseWindow(req, makeRes());

      expect(terminationService.extendExerciseWindow).toHaveBeenCalledWith(
        'term-own',
        expect.objectContaining({ additionalDays: 30 })
      );
    });

    it('still reports a missing additionalDays as required', async () => {
      const req = makeReq('manager', { params: { id: 'term-own' }, body: {} });
      const res = makeRes();

      await controller.extendExerciseWindow(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(terminationService.extendExerciseWindow).not.toHaveBeenCalled();
    });
  });

  describe('recordExercise', () => {
    // Subtracting a negative inflates the remaining balance, manufacturing
    // exercisable shares that were never granted.
    it.each([-1, -5000, '-100'])('refuses shares %p', async (shares) => {
      const req = makeReq('manager', {
        params: { id: 'term-own' },
        body: { shares, exercisePrice: 1.5 }
      });
      const res = makeRes();

      await controller.recordExercise(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(terminationService.recordExercise).not.toHaveBeenCalled();
    });

    it.each([-0.5, -100])('refuses exercisePrice %p', async (exercisePrice) => {
      const req = makeReq('manager', {
        params: { id: 'term-own' },
        body: { shares: 100, exercisePrice }
      });
      const res = makeRes();

      await controller.recordExercise(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(terminationService.recordExercise).not.toHaveBeenCalled();
    });

    it('refuses a negative fmvAtExercise', async () => {
      const req = makeReq('manager', {
        params: { id: 'term-own' },
        body: { shares: 100, exercisePrice: 1.5, fmvAtExercise: -2 }
      });
      const res = makeRes();

      await controller.recordExercise(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(terminationService.recordExercise).not.toHaveBeenCalled();
    });

    it('still accepts a valid exercise, with fmvAtExercise omitted', async () => {
      const req = makeReq('manager', {
        params: { id: 'term-own' },
        body: { shares: 100, exercisePrice: 1.5 }
      });
      await controller.recordExercise(req, makeRes());

      expect(terminationService.recordExercise).toHaveBeenCalledWith(
        'term-own',
        expect.objectContaining({ shares: 100, exercisePrice: 1.5 })
      );
    });
  });

  describe('calculateVesting', () => {
    it('refuses a negative totalGrantedShares', async () => {
      const req = makeReq('manager', {
        body: {
          grantDate: '2024-01-01',
          terminationDate: '2026-01-01',
          totalGrantedShares: -10000,
          vestingSchedule: { type: 'monthly', totalMonths: 48 }
        }
      });
      const res = makeRes();

      await controller.calculateVesting(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(terminationService.calculateVestedShares).not.toHaveBeenCalled();
    });
  });
});
