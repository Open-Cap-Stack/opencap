'use strict';

/**
 * Issues #1041 + #1042 — the override half of the #950 pattern, twice
 *
 * Both handlers resolved their company as
 *
 *     const scopedCompanyId = req.query.companyId || req.user?.companyId;
 *
 * consulting the CLIENT value first with no role check. So any caller could
 * read another company's fundraising models (#1041) or partner engagement
 * records (#1042) by naming it in the query string.
 *
 * WHY EARLIER SWEEPS MISSED THEM
 *
 * #950 and #857 removed the FALSY-FALLBACK half of this pattern: an absent
 * company no longer produces an unconstrained query. Both sites were touched
 * at that time and both kept the OVERRIDE half — supplying someone else's id
 * still worked. That reads as fixed, because there is a comment right there
 * explaining the other half.
 *
 * So these tests deliberately assert the override case, not the falsy case:
 * a test that only checks "absent companyId returns nothing" passes against
 * the vulnerable code.
 *
 * THE #1042 BRANCH THAT MUST NOT BE "FIXED"
 *
 * getPartners queries `{ companyId: null }` on purpose — those are genuinely
 * platform-wide partners available to every company. For this table a null
 * company means global-by-design, NOT indeterminable tenancy, which is the
 * OPPOSITE of #970's rule. A reviewer applying #970 mechanically would delete
 * that branch and silently hide every shared partner, so it is asserted here
 * as a must-keep.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/FundraisingModel', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../models/ModelScenario', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../models/ValuationPartner', () => ({ find: jest.fn(), findOne: jest.fn() }));

const FundraisingModel = require('../../models/FundraisingModel');
const ValuationPartner = require('../../models/ValuationPartner');
const fundraiseController = require('../../controllers/fundraiseModelController');
const partnerController = require('../../controllers/valuationPartnerController');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

const ATTACKER = { userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const SCOPELESS = { userId: 'nil', role: 'founder', companyId: null };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, query = {}) => {
  const res = mkRes();
  await handler({ params: {}, query, body: {}, user }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  FundraisingModel.find.mockResolvedValue([]);
  ValuationPartner.find.mockResolvedValue([]);
});

describe('Issue #1041 — fundraiseModelController.getModels override', () => {
  it('IGNORES a client-supplied companyId from a non-platform caller', async () => {
    // The assertion that matters. A test checking only the falsy case would
    // pass against the vulnerable code, since #950 already fixed that half.
    await call(fundraiseController.getModels, ATTACKER, { companyId: VICTIM_CO });

    expect(FundraisingModel.find).toHaveBeenCalled();
    const [query] = FundraisingModel.find.mock.calls[0];
    expect(query.companyId).toBe(ATTACKER_CO);
    expect(query.companyId).not.toBe(VICTIM_CO);
  });

  it('pins the caller company when no query param is given', async () => {
    await call(fundraiseController.getModels, ATTACKER, {});

    const [query] = FundraisingModel.find.mock.calls[0];
    expect(query.companyId).toBe(ATTACKER_CO);
  });

  it('returns nothing for a scopeless caller rather than everything', async () => {
    const res = await call(fundraiseController.getModels, SCOPELESS, {});

    expect(res.body).toEqual([]);
    expect(FundraisingModel.find).not.toHaveBeenCalled();
  });

  it('still lets a platform operator target another company', async () => {
    await call(fundraiseController.getModels, PLATFORM, { companyId: VICTIM_CO });

    const [query] = FundraisingModel.find.mock.calls[0];
    expect(query.companyId).toBe(VICTIM_CO);
  });
});

describe('Issue #1042 — valuationPartnerController.getPartners override', () => {
  it('IGNORES a client-supplied companyId from a non-platform caller', async () => {
    await call(partnerController.getPartners, ATTACKER, { companyId: VICTIM_CO });

    // Two queries run: one for global partners, one for the caller's company.
    const companyScoped = ValuationPartner.find.mock.calls
      .map(([q]) => q.companyId)
      .filter((c) => c !== null);

    expect(companyScoped).toContain(ATTACKER_CO);
    expect(companyScoped).not.toContain(VICTIM_CO);
  });

  it('STILL QUERIES GLOBAL PARTNERS — the branch that must not be deleted', async () => {
    // companyId: null here is global-by-design, not indeterminable tenancy.
    // Applying #970 mechanically would remove this and hide every shared
    // partner from every company.
    await call(partnerController.getPartners, ATTACKER, {});

    const queried = ValuationPartner.find.mock.calls.map(([q]) => q.companyId);
    expect(queried).toContain(null);
  });

  it('a scopeless caller still sees global partners but no company ones', async () => {
    await call(partnerController.getPartners, SCOPELESS, {});

    const queried = ValuationPartner.find.mock.calls.map(([q]) => q.companyId);
    expect(queried).toContain(null);
    // No company-scoped query at all, rather than an unconstrained one.
    expect(queried.filter((c) => c !== null)).toEqual([]);
  });

  it('still lets a platform operator target another company', async () => {
    await call(partnerController.getPartners, PLATFORM, { companyId: VICTIM_CO });

    const companyScoped = ValuationPartner.find.mock.calls
      .map(([q]) => q.companyId)
      .filter((c) => c !== null);

    expect(companyScoped).toContain(VICTIM_CO);
  });
});

describe('anti-vacuity', () => {
  it('both handlers genuinely query when legitimately scoped', async () => {
    // If every assertion above passed because the handlers now refuse
    // everything, this fails.
    await call(fundraiseController.getModels, ATTACKER, {});
    await call(partnerController.getPartners, ATTACKER, {});

    expect(FundraisingModel.find).toHaveBeenCalled();
    expect(ValuationPartner.find).toHaveBeenCalled();
  });
});
