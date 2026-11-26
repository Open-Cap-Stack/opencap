/**
 * Regression tests for issues #941 and #973
 *
 * controllers/investorRightsController.js had no company-ownership check on
 * any handler. Every route in routes/v1/investorRightsRoutes.js is gated by
 * hasRole(['super_admin','admin','founder','manager']), which only proves the
 * caller holds one of those roles at SOME company.
 *
 * These records are ROFR, co-sale and pro-rata rights — the contractual terms
 * governing who may buy or block a share transfer — so cross-tenant access is
 * not just a read leak:
 *
 *   POST   /:id/exercise  exercise another company's investor right
 *   POST   /:id/waive     waive their investor protection
 *   PUT    /:id           rewrite its terms
 *   DELETE /:id           destroy it
 *   GET    /:id, /:id/audit            read it and its full audit log
 *   GET    /report/:companyId          their complete rights report
 *   POST   /check-conflicts            which rights they have already granted
 *   GET    /share-class/:shareClassId  queried across every tenant
 *   GET    /expiring                   `req.query.companyId || null`, and the
 *                                      service treats null as EVERY company
 *
 * #973 — waiveRight had no status guard at all, while its sibling
 * exerciseRight has had both an already-exercised and an expired check since
 * it was written. So an already-EXERCISED right could be waived afterwards,
 * rewriting the record of a transfer that has already legally occurred.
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

jest.mock('../../services/investorRightsService', () => ({
  createRight: jest.fn(),
  updateRight: jest.fn(),
  exerciseRight: jest.fn(),
  waiveRight: jest.fn(),
  findExpiringRights: jest.fn(),
  checkConflicts: jest.fn(),
  generateRightsReport: jest.fn()
}));

const controller = require('../../controllers/investorRightsController');
const databaseAdapter = require('../../services/databaseAdapter');
const investorRightsService = require('../../services/investorRightsService');

const ATTACKER_COMPANY = 'company-attacker';
const VICTIM_COMPANY = 'company-victim';
const NON_ADMIN_ROLES = ['founder', 'manager'];

const VICTIM_MARKER = 'victim-rofr-terms-confidential-77213';

const victimRight = (overrides = {}) => ({
  _id: 'right-victim',
  rightId: 'RIGHT-VICTIM1',
  companyId: VICTIM_COMPANY,
  investorId: 'inv-victim',
  rightType: 'ROFR',
  status: 'ACTIVE',
  terms: VICTIM_MARKER,
  auditLog: [{ event: 'created', notes: VICTIM_MARKER }],
  ...overrides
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

describe('investorRightsController company ownership (#941)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimRight());
    databaseAdapter.findByIdAndDelete.mockResolvedValue({ deleted_count: 1 });
    databaseAdapter.find.mockResolvedValue([]);
    investorRightsService.updateRight.mockResolvedValue({});
    investorRightsService.exerciseRight.mockResolvedValue({});
    investorRightsService.waiveRight.mockResolvedValue({});
    investorRightsService.findExpiringRights.mockResolvedValue([]);
    investorRightsService.checkConflicts.mockResolvedValue([]);
    investorRightsService.generateRightsReport.mockResolvedValue({});
    investorRightsService.createRight.mockResolvedValue({});
  });

  const byIdCases = [
    { name: 'getInvestorRightById', run: (q, s) => controller.getInvestorRightById(q, s) },
    {
      name: 'updateInvestorRight',
      run: (q, s) => controller.updateInvestorRight(q, s),
      body: { notes: 'hijacked' },
      effect: () => investorRightsService.updateRight
    },
    {
      name: 'deleteInvestorRight',
      run: (q, s) => controller.deleteInvestorRight(q, s),
      effect: () => databaseAdapter.findByIdAndDelete
    },
    {
      name: 'exerciseRight',
      run: (q, s) => controller.exerciseRight(q, s),
      effect: () => investorRightsService.exerciseRight
    },
    {
      name: 'waiveRight',
      run: (q, s) => controller.waiveRight(q, s),
      body: { reason: 'because' },
      effect: () => investorRightsService.waiveRight
    },
    { name: 'getAuditHistory', run: (q, s) => controller.getAuditHistory(q, s) }
  ];

  describe.each(byIdCases)('$name', ({ run, body = {}, effect }) => {
    it.each(NON_ADMIN_ROLES)('refuses a %s at another company', async (role) => {
      const req = makeReq(role, { params: { id: 'right-victim' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      if (effect) expect(effect()).not.toHaveBeenCalled();
    });

    it.each(NON_ADMIN_ROLES)('never leaks the victim right to a %s', async (role) => {
      const req = makeReq(role, { params: { id: 'right-victim' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      const sent = JSON.stringify([
        res.json.mock.calls,
        res.status.mock.results.map((r) => r.value && r.value.json && r.value.json.mock.calls)
      ]);
      expect(sent).not.toContain(VICTIM_MARKER);
      expect(sent).not.toContain('inv-victim');
    });

    it('serves the owning company', async () => {
      databaseAdapter.findById.mockResolvedValue(
        victimRight({ companyId: ATTACKER_COMPANY })
      );

      const req = makeReq('manager', { params: { id: 'right-own' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('serves super_admin across companies', async () => {
      const req = makeReq('super_admin', { params: { id: 'right-victim' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });

  describe('write ordering and field protection', () => {
    it('does not delete before deciding', async () => {
      const req = makeReq('manager', { params: { id: 'right-victim' } });
      await controller.deleteInvestorRight(req, makeRes());

      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('will not let an update move a right to another company', async () => {
      databaseAdapter.findById.mockResolvedValue(
        victimRight({ companyId: ATTACKER_COMPANY })
      );

      const req = makeReq('manager', {
        params: { id: 'right-own' },
        body: { notes: 'fine', companyId: VICTIM_COMPANY }
      });
      await controller.updateInvestorRight(req, makeRes());

      const update = investorRightsService.updateRight.mock.calls[0][1];
      expect(update).not.toHaveProperty('companyId');
      expect(update.notes).toBe('fine');
    });
  });

  describe('company-named endpoints are checked', () => {
    it.each(NON_ADMIN_ROLES)(
      'generateReport refuses a %s naming another company in the URL',
      async (role) => {
        const req = makeReq(role, { params: { companyId: VICTIM_COMPANY } });
        const res = makeRes();

        await controller.generateReport(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(investorRightsService.generateRightsReport).not.toHaveBeenCalled();
      }
    );

    it.each(NON_ADMIN_ROLES)(
      'checkConflicts refuses a %s naming another company in the body',
      async (role) => {
        const req = makeReq(role, {
          body: { companyId: VICTIM_COMPANY, rightType: 'ROFR' }
        });
        const res = makeRes();

        await controller.checkConflicts(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(investorRightsService.checkConflicts).not.toHaveBeenCalled();
      }
    );

    it('generateReport serves the caller their own company', async () => {
      const req = makeReq('manager', { params: { companyId: ATTACKER_COMPANY } });
      const res = makeRes();

      await controller.generateReport(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
      expect(investorRightsService.generateRightsReport).toHaveBeenCalledWith(ATTACKER_COMPANY);
    });
  });

  describe('list endpoints are company-scoped', () => {
    it.each(NON_ADMIN_ROLES)('getExpiringRights pins a %s to their company', async (role) => {
      const req = makeReq(role, { query: { days: '30' } });
      await controller.getExpiringRights(req, makeRes());

      // Previously `req.query.companyId || null`, and the service treats null
      // as every company — so omitting the param returned platform-wide rows.
      expect(investorRightsService.findExpiringRights).toHaveBeenCalledWith(30, ATTACKER_COMPANY);
    });

    it('getExpiringRights ignores a companyId query override', async () => {
      const req = makeReq('manager', { query: { companyId: VICTIM_COMPANY } });
      await controller.getExpiringRights(req, makeRes());

      expect(investorRightsService.findExpiringRights).toHaveBeenCalledWith(30, ATTACKER_COMPANY);
    });

    it.each(NON_ADMIN_ROLES)('getRightsByShareClass pins a %s to their company', async (role) => {
      const req = makeReq(role, { params: { shareClassId: 'SC-1' } });
      await controller.getRightsByShareClass(req, makeRes());

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'InvestorRights',
        expect.objectContaining({ shareClassId: 'SC-1', companyId: ATTACKER_COMPANY }),
        expect.any(Object)
      );
    });

    it('returns nothing rather than everything when a non-admin has no company', async () => {
      const req = {
        params: { shareClassId: 'SC-1' },
        query: {},
        body: {},
        user: { _id: 'u', userId: 'u', role: 'manager' }
      };
      const res = makeRes();
      await controller.getRightsByShareClass(req, res);

      expect(databaseAdapter.find).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('createInvestorRight is pinned to the caller\'s company', () => {
    it('ignores a body companyId from a non-admin caller', async () => {
      const req = makeReq('manager', {
        body: {
          rightId: 'RIGHT-NEW',
          investorId: 'inv-1',
          companyId: VICTIM_COMPANY,
          rightType: 'ROFR'
        }
      });
      await controller.createInvestorRight(req, makeRes());

      expect(investorRightsService.createRight).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_COMPANY }),
        expect.anything()
      );
    });
  });
});

describe('waiveRight status guards (#973)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    investorRightsService.waiveRight.mockResolvedValue({});
  });

  const ownedWith = (overrides) =>
    databaseAdapter.findById.mockResolvedValue(
      victimRight({ companyId: ATTACKER_COMPANY, ...overrides })
    );

  it('refuses to waive an already-EXERCISED right', async () => {
    // The core #973 case: waiving after exercise rewrites the record of a
    // transfer that has already legally occurred.
    ownedWith({ status: 'EXERCISED' });

    const req = makeReq('manager', { params: { id: 'right-own' }, body: { reason: 'r' } });
    const res = makeRes();

    await controller.waiveRight(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(investorRightsService.waiveRight).not.toHaveBeenCalled();
  });

  it('refuses to waive an already-WAIVED right', async () => {
    ownedWith({ status: 'WAIVED' });

    const req = makeReq('manager', { params: { id: 'right-own' }, body: { reason: 'r' } });
    const res = makeRes();

    await controller.waiveRight(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(investorRightsService.waiveRight).not.toHaveBeenCalled();
  });

  it('refuses to waive an expired right', async () => {
    ownedWith({ expirationDate: '2020-01-01T00:00:00.000Z' });

    const req = makeReq('manager', { params: { id: 'right-own' }, body: { reason: 'r' } });
    const res = makeRes();

    await controller.waiveRight(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(investorRightsService.waiveRight).not.toHaveBeenCalled();
  });

  it('still waives an active, unexpired right', async () => {
    ownedWith({ status: 'ACTIVE', expirationDate: '2099-01-01T00:00:00.000Z' });

    const req = makeReq('manager', { params: { id: 'right-own' }, body: { reason: 'r' } });
    const res = makeRes();

    await controller.waiveRight(req, res);

    expect(investorRightsService.waiveRight).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('matches the guards exerciseRight already had', async () => {
    // exerciseRight has refused already-exercised and expired rights since it
    // was written; waiveRight is the sibling that never got them.
    ownedWith({ status: 'EXERCISED' });
    const exRes = makeRes();
    await controller.exerciseRight(
      makeReq('manager', { params: { id: 'right-own' } }),
      exRes
    );
    expect(exRes.status).toHaveBeenCalledWith(400);

    ownedWith({ status: 'EXERCISED' });
    const wvRes = makeRes();
    await controller.waiveRight(
      makeReq('manager', { params: { id: 'right-own' }, body: { reason: 'r' } }),
      wvRes
    );
    expect(wvRes.status).toHaveBeenCalledWith(400);
  });
});
