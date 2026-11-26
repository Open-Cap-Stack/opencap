/**
 * Regression tests for issue #957 (and the two investorPortal sites from #996)
 *
 * #957 — getSummary (GET /api/v1/investor-portal/summary) queried the
 * platform's `securities` and `stakeholders` tables with an EMPTY filter:
 *
 *   zerodbService.queryRows('securities', {}, { limit: 1000 })
 *   zerodbService.queryRows('stakeholders', {}, { limit: 5000 })
 *
 * so it aggregated total capital raised, SAFE count, investor count and
 * average valuation cap across EVERY company on the platform. The route admits
 * the `investor` role — the lowest-privilege authenticated role, and the one
 * obtainable through self-registration under #851's hardening. No id guessing
 * was required: the leak was in the aggregation itself, not in a missing
 * per-record check, which is what makes it the same shape as #948.
 *
 * #996 — inviteInvestor and getAccessList both resolved
 * `req.user.companyId || req.user.company_id || 'default'`. Both operands are
 * req.user, so unlike the rest of that issue's sites there is no
 * client-supplied override here; the defect is purely the `'default'`
 * fallback, which makes 'default' a REAL tenant value written to invite rows
 * and queried against — pooling unrelated companies into one shared bucket
 * where nothing errors and the data looks correctly scoped.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryRows: jest.fn(),
  insertRow: jest.fn(),
  createTable: jest.fn(),
  listTables: jest.fn().mockResolvedValue([])
}));

const controller = require('../../controllers/investorPortalController');
const zerodbService = require('../../services/zerodbService');

const OWN = 'company-own';
const VICTIM = 'company-victim';

// Rows belonging to two different companies, so a leak is detectable by value
// rather than only by whether a filter was passed.
const SAFE_ROWS = [
  { safeId: 'SAFE-OWN-1', companyId: OWN, status: 'funded', investmentAmount: 100, valuationCap: 1000 },
  { safeId: 'SAFE-VICTIM-1', companyId: VICTIM, status: 'funded', investmentAmount: 9000000, valuationCap: 99000000 }
];
const STAKEHOLDER_ROWS = [
  { stakeholderId: 'SH-OWN-1', companyId: OWN, role: 'investor' },
  { stakeholderId: 'SH-VICTIM-1', companyId: VICTIM, role: 'investor' },
  { stakeholderId: 'SH-VICTIM-2', companyId: VICTIM, role: 'investor' }
];

const makeRes = () => {
  const json = jest.fn();
  const res = { json, status: jest.fn().mockReturnValue({ json }) };
  return res;
};

const req = (role, { companyId = OWN, body = {}, query = {} } = {}) => ({
  body,
  query,
  params: {},
  user: companyId
    ? { _id: 'u', userId: 'u', role, companyId }
    : { _id: 'u', userId: 'u', role }
});

const summaryOf = (res) => {
  const direct = res.json.mock.calls[0];
  if (direct) return direct[0]?.data;
  const viaStatus = res.status.mock.results
    .map((r) => r.value && r.value.json && r.value.json.mock.calls[0])
    .find(Boolean);
  return viaStatus?.[0]?.data;
};

describe('investorPortal getSummary is company-scoped (#957)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Honour the filter the controller passes, the way ZeroDB would.
    zerodbService.queryRows.mockImplementation(async (table, filter) => {
      const rows = table === 'securities' ? SAFE_ROWS : STAKEHOLDER_ROWS;
      if (!filter || Object.keys(filter).length === 0) return { data: rows };
      return { data: rows.filter((r) => r.companyId === filter.companyId) };
    });
  });

  it.each(['investor', 'accountant', 'founder'])(
    'a %s sees only their own company\'s totals',
    async (role) => {
      const res = makeRes();
      await controller.getSummary(req(role), res);

      const data = summaryOf(res);
      // Own company: one funded SAFE of 100, cap 1000, one investor.
      expect(data.totalRaised).toBe(100);
      expect(data.safeCount).toBe(1);
      expect(data.investorCount).toBe(1);
      expect(data.avgValuationCap).toBe(1000);
    }
  );

  it.each(['investor', 'accountant', 'founder'])(
    'a %s never sees the victim company\'s figures in the aggregate',
    async (role) => {
      const res = makeRes();
      await controller.getSummary(req(role), res);

      // The specific numbers that would appear if the empty filter were back.
      const data = summaryOf(res);
      expect(data.totalRaised).not.toBe(9000100);
      expect(data.safeCount).not.toBe(2);
      expect(data.investorCount).not.toBe(3);
      expect(JSON.stringify(data)).not.toContain('9000000');
      expect(JSON.stringify(data)).not.toContain('99000000');
    }
  );

  it('passes a company filter to both tables rather than an empty object', async () => {
    await controller.getSummary(req('investor'), makeRes());

    const tables = zerodbService.queryRows.mock.calls.map((c) => [c[0], c[1]]);
    const securities = tables.find(([t]) => t === 'securities');
    const stakeholders = tables.find(([t]) => t === 'stakeholders');

    expect(securities[1]).toEqual({ companyId: OWN });
    expect(stakeholders[1]).toEqual({ companyId: OWN });
  });

  it('returns zeros rather than everything when a non-admin has no company', async () => {
    // A falsy company must never mean "aggregate the whole platform".
    const res = makeRes();
    await controller.getSummary(req('investor', { companyId: null }), res);

    expect(zerodbService.queryRows).not.toHaveBeenCalled();
    const data = summaryOf(res);
    expect(data).toEqual({
      totalRaised: 0,
      safeCount: 0,
      investorCount: 0,
      avgValuationCap: 0
    });
  });

  it('still lets an admin with no company of their own see platform-wide totals', async () => {
    // Narrowing access is the goal; platform administration must keep working.
    const res = makeRes();
    await controller.getSummary(req('super_admin', { companyId: null }), res);

    const data = summaryOf(res);
    expect(data.safeCount).toBe(2);
    expect(data.investorCount).toBe(3);
  });

  it('drops rows whose companyId only prefix-matches the caller', async () => {
    // ZeroDB substring-matches string fields, so a company whose id prefixes
    // another's could pull in the neighbour's rows even with a filter passed.
    zerodbService.queryRows.mockImplementation(async (table) => ({
      data:
        table === 'securities'
          ? [
              { safeId: 'S1', companyId: OWN, status: 'funded', investmentAmount: 100, valuationCap: 10 },
              { safeId: 'S2', companyId: `${OWN}-subsidiary`, status: 'funded', investmentAmount: 500000, valuationCap: 7000000 }
            ]
          : []
    }));

    const res = makeRes();
    await controller.getSummary(req('founder'), res);

    const data = summaryOf(res);
    expect(data.totalRaised).toBe(100);
    expect(data.safeCount).toBe(1);
  });
});

describe("investorPortal no longer pools into a shared 'default' tenant (#996)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.queryRows.mockResolvedValue({ data: [] });
    zerodbService.insertRow.mockResolvedValue({ data: [{ row_id: 'r1' }] });
    zerodbService.createTable.mockResolvedValue({});
  });

  it('inviteInvestor refuses a caller with no company instead of using default', async () => {
    const res = makeRes();
    await controller.inviteInvestor(
      req('founder', { companyId: null, body: { email: 'a@b.c', name: 'A' } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    // The critical assertion: 'default' must never be written to a row.
    expect(JSON.stringify(zerodbService.insertRow.mock.calls)).not.toContain('default');
  });

  it('getAccessList refuses a caller with no company instead of listing default', async () => {
    const res = makeRes();
    await controller.getAccessList(req('founder', { companyId: null }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(JSON.stringify(zerodbService.queryRows.mock.calls)).not.toContain('default');
  });

  it('inviteInvestor still works for a scoped caller, under their own company', async () => {
    await controller.inviteInvestor(
      req('founder', { body: { email: 'a@b.c', name: 'A' } }),
      makeRes()
    );

    const written = JSON.stringify(zerodbService.insertRow.mock.calls);
    expect(written).toContain(OWN);
    expect(written).not.toContain('default');
  });

  it('getAccessList lists only the caller\'s own company', async () => {
    await controller.getAccessList(req('founder'), makeRes());

    const filters = zerodbService.queryRows.mock.calls.map((c) => c[1]);
    expect(filters.some((f) => f && f.companyId === OWN)).toBe(true);
    expect(JSON.stringify(filters)).not.toContain('default');
  });
});
