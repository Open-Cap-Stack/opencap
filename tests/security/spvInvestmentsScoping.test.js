/**
 * Issue #883 — GET /spv/:id/investments must show an LP only their own position
 *
 * routes/v1/spvRoutes.js:172 lets the `investor` role reach this endpoint behind
 * requireLPMembership, which only establishes that the caller holds *some* LP
 * record on *this* SPV. It does not scope the response. getSPVInvestments then
 * returned every SPVInvestment row for the whole SPV, each carrying
 * investorName, investmentAmount, equityPercentage, investorType and notes.
 *
 * Net effect before the fix: any LP in SPV X — even at the minimum ticket —
 * could read every co-investor's name, exact cheque size and equity percentage
 * in that deal.
 *
 * Same authorization-gap shape as the Round 1-5 sweep: a gate confirms the
 * caller is in the right bucket, then nothing confirms the specific rows being
 * returned are theirs.
 *
 * Note on identity matching: spv_investments rows key on `investorId`, while the
 * spv_investors (LP) rows requireLPMembership resolves into req.lpRecord carry
 * an `email` and frequently NO userId at all — verified against the production
 * table. So ownership is matched across several identifiers; these tests pin
 * each of those paths, because a missed match would wrongly hide an LP's own
 * investment from their portfolio view.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SPV', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn()
}));
jest.mock('../../models/SPVAssetModel', () => ({ find: jest.fn(), updateMany: jest.fn() }));
jest.mock('../../models/SPVInvestment', () => ({ find: jest.fn() }));

const httpMocks = require('node-mocks-http');
const controller = require('../../controllers/SPVNested');
const SPV = require('../../models/SPV');
const SPVInvestment = require('../../models/SPVInvestment');

const SPV_ID = '507f1f77bcf86cd799439011';
// Issue #1085: the SPV fixture carried no tenancy field, so under #970 it is
// now refused as indeterminable. SPVs carry tenancy as ParentCompanyID (the
// #970 alias), and the investor fixtures below are given the same company —
// these cases are about per-LP ROW filtering within an SPV the caller may
// reach, not about company ownership, which is covered in
// tests/security/spvNestedOwnership.test.js.
const SPV_CO = 'COMPANY001';
const spv = { _id: SPV_ID, SPVID: 'SPV001', Name: 'Test SPV', ParentCompanyID: SPV_CO };

// Three LPs in one deal. ALICE is the caller in the investor cases.
const ALICE = {
  investorId: 'alice-user-1', investorName: 'Alice Anderson', email: 'alice@example.com',
  investmentAmount: 25000, equityPercentage: 2.5, investorType: 'individual', spvId: SPV_ID
};
const BOB = {
  investorId: 'bob-user-2', investorName: 'Bob Brown', email: 'bob@example.com',
  investmentAmount: 1000000, equityPercentage: 60, investorType: 'entity',
  notes: 'Lead investor, board seat', spvId: SPV_ID
};
const CAROL = {
  investorId: 'carol-user-3', investorName: 'Carol Chen', email: 'carol@example.com',
  investmentAmount: 400000, equityPercentage: 37.5, investorType: 'individual', spvId: SPV_ID
};
const ALL = [ALICE, BOB, CAROL];

const call = async ({ user, lpRecord } = {}) => {
  const req = httpMocks.createRequest({ params: { id: SPV_ID } });
  req.user = user;
  if (lpRecord) req.lpRecord = lpRecord;
  const res = httpMocks.createResponse();
  await controller.getSPVInvestments(req, res);
  return { res, body: res._getData() ? JSON.parse(res._getData()) : null };
};

describe('Issue #883 — SPV investments per-LP scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    SPV.findById.mockResolvedValue(spv);
    SPV.findOne.mockResolvedValue(spv);
    SPVInvestment.find.mockResolvedValue(ALL);
  });

  describe('investor role', () => {
    it('shows an LP only their own investment (the reported leak)', async () => {
      const { res, body } = await call({
        user: { userId: 'alice-user-1', role: 'investor', email: 'alice@example.com', companyId: SPV_CO },
        lpRecord: { _id: 'lp-alice', email: 'alice@example.com', spvId: SPV_ID }
      });

      expect(res.statusCode).toBe(200);
      expect(body.investments).toHaveLength(1);
      expect(body.investments[0].investorName).toBe('Alice Anderson');
    });

    it('does not disclose any co-investor name, amount or equity', async () => {
      const { body } = await call({
        user: { userId: 'alice-user-1', role: 'investor', email: 'alice@example.com', companyId: SPV_CO },
        lpRecord: { _id: 'lp-alice', email: 'alice@example.com', spvId: SPV_ID }
      });

      const serialized = JSON.stringify(body);
      for (const leaked of ['Bob Brown', 'Carol Chen', '1000000', 'board seat']) {
        expect(serialized).not.toContain(leaked);
      }
    });

    it('derives the summary from the caller rows only, and flags the narrowing', async () => {
      const { body } = await call({
        user: { userId: 'alice-user-1', role: 'investor', email: 'alice@example.com', companyId: SPV_CO },
        lpRecord: { _id: 'lp-alice', email: 'alice@example.com', spvId: SPV_ID }
      });

      // The SPV-wide totals are themselves inferable information an LP should
      // not get: 1,425,000 invested across 3 investors must not appear.
      expect(body.summary.totalInvestors).toBe(1);
      expect(body.summary.totalInvested).toBe(25000);
      expect(body.summary.totalEquityAllocated).toBe(2.5);
      expect(body.totalInvested).toBe(25000);
      expect(body.scopedToCaller).toBe(true);
    });

    // The two tables do not share one key, so each identity path must work.
    it('matches on req.user.userId', async () => {
      const { body } = await call({
        user: { userId: 'alice-user-1', role: 'investor', companyId: SPV_CO }
      });
      expect(body.investments).toHaveLength(1);
      expect(body.investments[0].investorId).toBe('alice-user-1');
    });

    it('matches on the caller email when the LP record carries no userId', async () => {
      const { body } = await call({
        user: { userId: 'unrelated-auth-id', role: 'investor', email: 'alice@example.com', companyId: SPV_CO },
        lpRecord: { _id: 'lp-alice', email: 'alice@example.com', spvId: SPV_ID }
      });
      expect(body.investments).toHaveLength(1);
      expect(body.investments[0].investorName).toBe('Alice Anderson');
    });

    it('matches case-insensitively on email', async () => {
      const { body } = await call({
        user: { userId: 'unrelated', role: 'investor', email: 'ALICE@EXAMPLE.COM', companyId: SPV_CO },
        lpRecord: { _id: 'lp-alice', email: 'Alice@Example.com', spvId: SPV_ID }
      });
      expect(body.investments).toHaveLength(1);
    });

    it('matches on the resolved LP record id when that is what the row references', async () => {
      SPVInvestment.find.mockResolvedValue([
        { ...ALICE, investorId: 'lp-alice' }, BOB, CAROL
      ]);

      const { body } = await call({
        user: { userId: 'auth-only-id', role: 'investor', companyId: SPV_CO },
        lpRecord: { _id: 'lp-alice', spvId: SPV_ID }
      });

      expect(body.investments).toHaveLength(1);
      expect(body.investments[0].investorName).toBe('Alice Anderson');
    });

    it('returns multiple rows when one LP holds several investments', async () => {
      SPVInvestment.find.mockResolvedValue([
        ALICE, { ...ALICE, investmentAmount: 10000, equityPercentage: 1 }, BOB
      ]);

      const { body } = await call({
        user: { userId: 'alice-user-1', role: 'investor', email: 'alice@example.com', companyId: SPV_CO }
      });

      expect(body.investments).toHaveLength(2);
      expect(body.summary.totalInvested).toBe(35000);
    });

    it('returns an empty list rather than everyone when nothing matches', async () => {
      const { res, body } = await call({
        user: { userId: 'stranger', role: 'investor', email: 'stranger@example.com', companyId: SPV_CO },
        lpRecord: { _id: 'lp-stranger', email: 'stranger@example.com', spvId: SPV_ID }
      });

      expect(res.statusCode).toBe(200);
      expect(body.investments).toEqual([]);
      expect(body.summary.totalInvested).toBe(0);
    });
  });

  describe('company-side roles keep the full list', () => {
    it.each(['super_admin', 'admin', 'founder', 'manager', 'service_provider'])(
      '"%s" sees every investment',
      async (role) => {
        // Issue #1085: was companyId 'COMP-1', which does not own this SPV —
        // so the four company-scoped roles are now correctly refused and only
        // super_admin (platform tier) got through. These cases are about a
        // company-side role seeing the FULL LP list, so the caller must own
        // the SPV; cross-company refusal is covered in spvNestedOwnership.
        const { res, body } = await call({ user: { userId: 'u1', role, companyId: SPV_CO } });

        expect(res.statusCode).toBe(200);
        expect(body.investments).toHaveLength(3);
        expect(body.summary.totalInvestors).toBe(3);
        expect(body.summary.totalInvested).toBe(1425000);
        expect(body.scopedToCaller).toBeUndefined();
      }
    );
  });

  describe('unchanged behaviour', () => {
    it('still 404s an unknown SPV', async () => {
      SPV.findById.mockResolvedValue(null);
      SPV.findOne.mockResolvedValue(null);
      const { res } = await call({ user: { userId: 'u1', role: 'admin', companyId: SPV_CO } });
      expect(res.statusCode).toBe(404);
    });

    it('tolerates an empty investments table', async () => {
      SPVInvestment.find.mockResolvedValue([]);
      const { res, body } = await call({ user: { userId: 'alice-user-1', role: 'investor', companyId: SPV_CO } });
      expect(res.statusCode).toBe(200);
      expect(body.investments).toEqual([]);
    });

    it('tolerates rows missing numeric fields without producing NaN', async () => {
      SPVInvestment.find.mockResolvedValue([{ investorId: 'alice-user-1', investorName: 'Alice' }]);
      const { body } = await call({ user: { userId: 'alice-user-1', role: 'investor', companyId: SPV_CO } });
      expect(body.summary.totalInvested).toBe(0);
      expect(body.summary.totalEquityAllocated).toBe(0);
    });
  });
});
