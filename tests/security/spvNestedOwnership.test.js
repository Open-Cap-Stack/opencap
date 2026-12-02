'use strict';

/**
 * Issue #1085 — SPVNested had no company scoping across all five handlers
 *
 * A grep for every ownership primitive in controllers/SPVNested.js returned
 * ZERO. `findSPVById` resolves by `_id` or `SPVID` alone, so the only thing
 * between a cross-tenant caller and another company's SPV was guessing an id.
 *
 * WHY closeSPV / liquidateSPV ARE THE SEVERE CASES
 *
 * They are terminal lifecycle transitions on a fund vehicle, not reversible by
 * the affected company through the API. And the business-rule checks that
 * precede the write — "already closed?", "still holds active assets?" — are
 * exactly what makes the write SUCCEED once satisfied. So an attacker who
 * picked a valid, open, asset-free SPV got a clean 200 and a closed fund.
 *
 * That is why every write assertion below checks the MUTATION DID NOT HAPPEN
 * rather than only the status code. A 403/404 returned after
 * findByIdAndUpdate has run has already closed someone's SPV.
 *
 * TENANCY FIELD
 *
 * SPVs carry tenancy under `ParentCompanyID`, NOT `companyId` — one of the two
 * tables that proved the alias problem behind #970. The fixtures therefore use
 * `ParentCompanyID`, and a dedicated case asserts the alias resolves rather
 * than trusting it. Hand-comparing `companyId` here would refuse the
 * legitimate owner, which is the failure mode #970 documents.
 *
 * WHAT THIS DELIBERATELY DOES NOT TEST
 *
 * Lifecycle permission ("may this role close an SPV at all") is a separate
 * question, kept separate in SPV.js as SPV_LIFECYCLE_ADMIN_ROLES per
 * #1007/#1081. Conflating the two is how #1007 broke SPV transitions. These
 * cases use `founder`, a role the routes admit, so they isolate tenancy.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/SPV', () => {
  // Issue #2066: closeSPV now validates the wired -> wound_up edge against the
  // model and writes through the version-asserted `transitionTo`, so the real
  // enum/validator are kept and `transitionTo` is part of the I/O surface the
  // "no mutation" assertions below must watch.
  const actual = jest.requireActual('../../models/SPV');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    LEGACY_STATUS_MAP: actual.LEGACY_STATUS_MAP,
    TRANSITION_RULES: actual.TRANSITION_RULES,
    WOUND_UP_STATUS: actual.WOUND_UP_STATUS,
    validateTransition: actual.validateTransition,
    normalizeStatus: actual.normalizeStatus,
    findById: jest.fn(),
    findOne: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    transitionTo: jest.fn(),
  };
});
jest.mock('../../models/SPVAssetModel', () => ({ find: jest.fn() }));
jest.mock('../../models/SPVInvestment', () => ({ find: jest.fn() }));

const SPV = require('../../models/SPV');
const SPVAsset = require('../../models/SPVAssetModel');
const SPVInvestment = require('../../models/SPVInvestment');
const controller = require('../../controllers/SPVNested');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

// ParentCompanyID, not companyId — the #970 alias.
const VICTIM_SPV = {
  _id: 'spv-victim-oid',
  SPVID: 'SPV-VICTIM',
  Name: 'VICTIM_SPV_MARKER',
  ParentCompanyID: VICTIM_CO,
  // Issue #2066: `wired` — the one state closeSPV may wind up — so the
  // pre-write business rules all PASS and only ownership can refuse.
  Status: 'wired',
};

const ATTACKER = { userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const OWNER = { userId: 'own', role: 'founder', companyId: VICTIM_CO };
const SCOPELESS = { userId: 'nil', role: 'founder', companyId: null };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await controller[handler]({ params, query, body, user }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  SPV.findById.mockResolvedValue(VICTIM_SPV);
  SPV.findOne.mockResolvedValue(VICTIM_SPV);
  SPV.findByIdAndUpdate.mockResolvedValue({ ...VICTIM_SPV, Status: 'canceled' });
  SPV.transitionTo.mockImplementation(async (_id, nextStatus, _pre, fields = {}) => (
    { ...VICTIM_SPV, ...fields, Status: nextStatus }
  ));
  SPVAsset.find.mockResolvedValue([]);        // no active assets -> close would succeed
  SPVInvestment.find.mockResolvedValue([]);
});

describe('Issue #1085 — SPVNested company ownership', () => {
  describe('irreversible writes change nothing when refused', () => {
    it.each([
      ['closeSPV', {}],
      // liquidateSPV validates distributionMethod BEFORE ownership, so it must
      // be supplied or the handler 400s on input and never reaches the guard —
      // the test would then pass for the wrong reason.
      ['liquidateSPV', { distributionMethod: 'proportional' }],
    ])('%s does not mutate another company\'s SPV', async (handler, body) => {
      const res = await call(handler, ATTACKER, { params: { id: 'SPV-VICTIM' }, body });

      // 404 not 403: SPVIDs must not be enumerable.
      expect(res.statusCode).toBe(404);
      // The decisive assertion. The pre-write business rules all PASS for this
      // fixture (active SPV, no active assets), so without the ownership check
      // this call returned 200 and closed the fund.
      expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(SPV.transitionTo).not.toHaveBeenCalled();
    });

    it('closeSPV still works for the owning company', async () => {
      const res = await call('closeSPV', OWNER, { params: { id: 'SPV-VICTIM' } });

      expect(res.statusCode).toBe(200);
      expect(SPV.transitionTo).toHaveBeenCalled();
    });
  });

  describe('reads are refused without disclosing the SPV', () => {
    it.each([
      ['getSPVInvestments', {}],
      ['getSPVPerformance', {}],
      // getSPVReport validates :type before ownership — same ordering caveat.
      ['getSPVReport', { type: 'summary' }],
    ])(
      '%s refuses a cross-company caller',
      async (handler, extraParams) => {
        const res = await call(handler, ATTACKER, { params: { id: 'SPV-VICTIM', ...extraParams } });

        expect(res.statusCode).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain('VICTIM_SPV_MARKER');
      }
    );

    it('does not even query investments for a foreign SPV', async () => {
      await call('getSPVInvestments', ATTACKER, { params: { id: 'SPV-VICTIM' } });

      expect(SPVInvestment.find).not.toHaveBeenCalled();
    });
  });

  describe('the #970 ParentCompanyID alias is actually resolved', () => {
    it('serves the owning company, which a companyId-only compare would refuse', async () => {
      // This is the anti-regression for the alias. The fixture has NO
      // `companyId` field at all — only `ParentCompanyID`. A hand-written
      // `spv.companyId !== req.user.companyId` would deny the real owner.
      const res = await call('getSPVPerformance', OWNER, { params: { id: 'SPV-VICTIM' } });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('scopeless and platform callers', () => {
    it('refuses a scopeless caller rather than defaulting open', async () => {
      const res = await call('closeSPV', SCOPELESS, { params: { id: 'SPV-VICTIM' } });

      expect(res.statusCode).toBe(404);
      expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(SPV.transitionTo).not.toHaveBeenCalled();
    });

    it('still allows a platform operator across companies', async () => {
      const res = await call('getSPVPerformance', PLATFORM, { params: { id: 'SPV-VICTIM' } });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('composition with the #883 LP row filtering', () => {
    it('an owning-company investor still gets their own rows filtered, not the SPV blocked', async () => {
      // #883 filters rows WITHIN an SPV so one LP cannot see another's ticket.
      // The new company check must compose with that rather than replace it:
      // an investor at the owning company reaches the SPV, then sees only
      // their own investment.
      SPVInvestment.find.mockResolvedValue([
        { investorId: 'own', investmentAmount: 100, equityPercentage: 1 },
        { investorId: 'other-lp', investmentAmount: 999, equityPercentage: 9, investorName: 'OTHER_LP_MARKER' },
      ]);

      const res = await call('getSPVInvestments',
        { userId: 'own', role: 'investor', companyId: VICTIM_CO },
        { params: { id: 'SPV-VICTIM' } });

      expect(res.statusCode).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain('OTHER_LP_MARKER');
      expect(res.body.scopedToCaller).toBe(true);
    });
  });

  describe('anti-vacuity', () => {
    it('a genuinely missing SPV is still a 404, not a crash', async () => {
      SPV.findById.mockResolvedValue(null);
      SPV.findOne.mockResolvedValue(null);

      const res = await call('getSPVReport', OWNER, { params: { id: 'SPV-NOPE', type: 'summary' } });

      expect(res.statusCode).toBe(404);
    });
  });
});
