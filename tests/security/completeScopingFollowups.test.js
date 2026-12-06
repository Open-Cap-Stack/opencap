/**
 * Issues #891 and #893 — two incomplete fixes from this session, completed.
 *
 * Both are the same mistake on my part: I fixed the handlers a filing's
 * acceptance criteria named, and missed a sibling behind the identical gate
 * that the filing described only in passing.
 *
 *   #893  controllers/activityController.js::buildActivityFilter was the THIRD
 *         sibling of the falsy-companyId-fallback family. #875 fixed
 *         kycController::getAuditLog and Notification::buildNotificationFilter
 *         and left this one byte-for-byte unchanged.
 *
 *   #891  controllers/SPVNested.js::getSPVReport sits behind the same route
 *         gate as getSPVInvestments and is reachable by the same `investor`
 *         role. #889 scoped /investments only, so the `detailed` report still
 *         returned every co-investor's name/amount/equity and the `tax` report
 *         additionally returned each one's proportional dollar gain.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  count: jest.fn(),
  create: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn()
}));

// Issue #2229: the activity feed READS now go through the Activity model
// (audit_logs + isActivityRow discriminator). The write handlers (#904, below)
// still use the adapter, so both mocks are present.
jest.mock('../../models/Activity', () => ({
  find: jest.fn(),
  countDocuments: jest.fn(),
  findByActivityId: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn()
}));

jest.mock('../../models/SPV', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn()
}));
jest.mock('../../models/SPVAssetModel', () => ({ find: jest.fn(), updateMany: jest.fn() }));
jest.mock('../../models/SPVInvestment', () => ({ find: jest.fn() }));

const httpMocks = require('node-mocks-http');
const activityController = require('../../controllers/activityController');
const spvNested = require('../../controllers/SPVNested');
const databaseAdapter = require('../../services/databaseAdapter');
const Activity = require('../../models/Activity');
const SPV = require('../../models/SPV');
const SPVAsset = require('../../models/SPVAssetModel');
const SPVInvestment = require('../../models/SPVInvestment');

const CO_A = 'ainative-studio-team';
const CO_B = 'ainative-studio'; // a real, different company — also a prefix of CO_A

// ───────────────────────────────────────────────────────────────── #893
describe('Issue #893 — activity feed company scoping', () => {
  const act = (companyId, extra = {}) => ({
    activityId: `a-${companyId}`, companyId, activityType: 'created', ...extra
  });

  const call = async ({ user, query = {} }) => {
    const req = httpMocks.createRequest({ query });
    req.user = user;
    const res = httpMocks.createResponse();
    await activityController.getActivities(req, res);
    return { res, body: res._getData() ? JSON.parse(res._getData()) : null };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    Activity.find.mockResolvedValue([act(CO_A)]);
    Activity.countDocuments.mockResolvedValue(1);
  });

  it('returns nothing to a caller with no company scope', async () => {
    Activity.find.mockResolvedValue([]);
    Activity.countDocuments.mockResolvedValue(0);

    const { res, body } = await call({ user: { userId: 'u1', role: 'founder', companyId: null } });

    expect(res.statusCode).toBe(200);
    expect(body.activities).toEqual([]);
    // Never an unconstrained filter — that was the bug.
    const used = Activity.find.mock.calls[0][0];
    expect(Object.keys(used)).toContain('companyId');
    expect(used.companyId).toBeTruthy();
  });

  it.each([undefined, ''])('returns nothing when companyId is %p', async (companyId) => {
    Activity.find.mockResolvedValue([]);
    Activity.countDocuments.mockResolvedValue(0);

    await call({ user: { userId: 'u1', role: 'founder', companyId } });

    const used = Activity.find.mock.calls[0][0];
    expect(used.companyId).toBeTruthy();
  });

  it('scopes to the caller company', async () => {
    await call({ user: { userId: 'u1', role: 'founder', companyId: CO_A } });

    expect(Activity.find).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: CO_A }), expect.anything()
    );
  });

  it('ignores a companyId query override from a non-admin', async () => {
    await call({ user: { userId: 'u1', role: 'founder', companyId: CO_B }, query: { companyId: CO_A } });

    expect(Activity.find).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: CO_B }), expect.anything()
    );
  });

  it('honours a companyId query param for an admin', async () => {
    await call({ user: { userId: 'a1', role: 'super_admin', companyId: CO_B }, query: { companyId: CO_A } });

    expect(Activity.find).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: CO_A }), expect.anything()
    );
  });

  // Issue #1007/#1008: this asserted that a scopeless *admin* read
  // platform-wide. Admin is company-scoped now, so a scopeless admin resolves
  // to the non-matching sentinel rather than an unconstrained query — which is
  // the correct outcome: a caller with no company gets nothing, not everything
  // (the #875 falsy-fallback rule this file exists to enforce).
  it('does NOT let a scopeless plain admin read platform-wide', async () => {
    await call({ user: { userId: 'a1', role: 'admin', companyId: null } });

    const used = Activity.find.mock.calls[0][0];
    expect(used.companyId).toBe('__no_company_scope__');
  });

  it('still lets a scopeless super_admin read platform-wide', async () => {
    await call({ user: { userId: 'sa', role: 'super_admin', companyId: null } });

    const used = Activity.find.mock.calls[0][0];
    expect(used.companyId).toBeUndefined();
  });

  // ZeroDB substring-matches string fields; "ainative-studio" is a prefix of
  // "ainative-studio-team", so the filter alone is not a guarantee.
  it('post-filters a prefix companyId match', async () => {
    Activity.find.mockResolvedValue([act(CO_B), act(CO_A)]);
    Activity.countDocuments.mockResolvedValue(2);

    const { body } = await call({ user: { userId: 'u1', role: 'founder', companyId: CO_B } });

    expect(body.activities).toHaveLength(1);
    expect(body.activities[0].companyId).toBe(CO_B);
  });

  it('keeps rows that carry no companyId at all (legacy/global)', async () => {
    Activity.find.mockResolvedValue([{ activityId: 'legacy', activityType: 'created' }]);
    Activity.countDocuments.mockResolvedValue(1);

    const { body } = await call({ user: { userId: 'u1', role: 'founder', companyId: CO_A } });

    expect(body.activities).toHaveLength(1);
  });

  it('keeps hasMore consistent after post-filtering', async () => {
    Activity.find.mockResolvedValue([act(CO_B), act(CO_A)]);
    Activity.countDocuments.mockResolvedValue(2);

    const { body } = await call({ user: { userId: 'u1', role: 'founder', companyId: CO_B } });

    expect(body.activities).toHaveLength(1);
    expect(body.hasMore).toBe(true); // 1 shown of 2 counted
  });

  // getActivityById had no ownership check at all — any caller who knew or
  // guessed an id received the record regardless of which company owned it.
  describe('getActivityById', () => {
    const byId = async (user) => {
      const req = httpMocks.createRequest({ params: { id: 'a-1' } });
      req.user = user;
      const res = httpMocks.createResponse();
      await activityController.getActivityById(req, res);
      // This handler uses res.send(), so _getData() may already be an object.
      const raw = res._getData();
      const body = typeof raw === 'string' ? (raw ? JSON.parse(raw) : null) : (raw || null);
      return { res, body };
    };

    beforeEach(() => {
      // Issue #2229: getActivityById resolves through the model —
      // findByActivityId (business id, the `a-1` shape here) first, then
      // findById. The ownership check that this suite asserts is unchanged.
      Activity.findByActivityId.mockResolvedValue(act(CO_A));
      Activity.findById.mockResolvedValue(null);
    });

    it('does not serve another company\'s activity', async () => {
      const { res } = await byId({ userId: 'u1', role: 'founder', companyId: CO_B });

      // 404 not 403, so ids at other companies cannot be probed.
      expect(res.statusCode).toBe(404);
    });

    it('does not serve it to a caller with no company', async () => {
      const { res } = await byId({ userId: 'u1', role: 'founder', companyId: null });
      expect(res.statusCode).toBe(404);
    });

    it('serves it to the owning company', async () => {
      const { res, body } = await byId({ userId: 'u1', role: 'founder', companyId: CO_A });
      expect(res.statusCode).toBe(200);
      expect(body.companyId).toBe(CO_A);
    });

        // Issue #1007/#1008: 'admin' removed — the product owner decided admin is
    // COMPANY-SCOPED and only super_admin crosses company boundaries
    // (rbacMiddleware reserves platform:manage_tenants to super_admin).
    it.each(['super_admin'])('serves it to "%s" platform-wide', async (role) => {
      const { res } = await byId({ userId: 'a1', role, companyId: CO_B });
      expect(res.statusCode).toBe(200);
    });

    // Issue #984: this asserted 200 — that a single activity record with no
    // companyId was served to any caller. That WAS the #970 vulnerability:
    // production proved rows without companyId are not tenant-less, they carry
    // tenancy under other field names. Inverted rather than deleted, so the
    // file states the corrected rule.
    //
    // Deliberately the OPPOSITE of the list-level expectation further up
    // ("keeps rows that carry no companyId at all"). The two are consistent:
    // list rows were already constrained by filter.companyId, so the survivors
    // are the caller's own legacy rows — whereas reaching a SINGLE record by id
    // requires guessing that id, so an unattributable row must be denied.
    it('REFUSES a record whose tenancy cannot be determined', async () => {
      Activity.findByActivityId.mockResolvedValue({ activityId: 'legacy' });
      const { res } = await byId({ userId: 'u1', role: 'founder', companyId: CO_A });
      expect(res.statusCode).toBe(404);
    });

    it('still 404s a genuinely missing activity', async () => {
      Activity.findByActivityId.mockResolvedValue(null);
      Activity.findById.mockResolvedValue(null);
      const { res } = await byId({ userId: 'u1', role: 'founder', companyId: CO_A });
      expect(res.statusCode).toBe(404);
    });
  });

  // Issue #904: #893 fixed the reads in this file but left both write handlers
  // unprotected. updateActivity wrote FIRST and checked nothing;
  // deleteActivity deleted unconditionally with no existence check either, so
  // it reported success for an id that was never there.
  describe('write handlers (#904)', () => {
    const call = async (fn, user, body = {}) => {
      const req = httpMocks.createRequest({ params: { id: 'a-1' }, body });
      req.user = user;
      const res = httpMocks.createResponse();
      await activityController[fn](req, res);
      return res;
    };

    beforeEach(() => {
      databaseAdapter.findById.mockResolvedValue(act(CO_A));
      databaseAdapter.findByIdAndUpdate = jest.fn().mockResolvedValue(act(CO_A));
      databaseAdapter.findByIdAndDelete = jest.fn().mockResolvedValue(act(CO_A));
    });

    it('updateActivity denies another company and writes NOTHING', async () => {
      const res = await call('updateActivity', { userId: 'u1', role: 'founder', companyId: CO_B }, { description: 'x' });

      expect(res.statusCode).toBe(404);
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('deleteActivity denies another company and deletes NOTHING', async () => {
      const res = await call('deleteActivity', { userId: 'u1', role: 'founder', companyId: CO_B });

      expect(res.statusCode).toBe(404);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('updateActivity allows the owning company', async () => {
      const res = await call('updateActivity', { userId: 'u1', role: 'founder', companyId: CO_A }, { description: 'x' });

      expect(res.statusCode).toBe(200);
      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
    });

    it('deleteActivity allows the owning company', async () => {
      const res = await call('deleteActivity', { userId: 'u1', role: 'founder', companyId: CO_A });

      expect(res.statusCode).toBe(200);
      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalled();
    });

        // Issue #1007/#1008: 'admin' removed — the product owner decided admin is
    // COMPANY-SCOPED and only super_admin crosses company boundaries
    // (rbacMiddleware reserves platform:manage_tenants to super_admin).
    it.each(['super_admin'])('allows "%s" to update platform-wide', async (role) => {
      const res = await call('updateActivity', { userId: 'a1', role, companyId: CO_B }, { description: 'x' });
      expect(res.statusCode).toBe(200);
    });

    // companyId is the tenant boundary: letting a caller set it would allow
    // moving a record into their own company and defeat the check above.
    it('strips a companyId reassignment attempt from a non-admin', async () => {
      await call('updateActivity', { userId: 'u1', role: 'founder', companyId: CO_A }, { companyId: CO_B, description: 'x' });

      const written = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
      expect(written.companyId).toBeUndefined();
      expect(written.description).toBe('x');
    });

    it('lets an admin reassign companyId deliberately', async () => {
      await call('updateActivity', { userId: 'a1', role: 'super_admin', companyId: CO_B }, { companyId: CO_A });

      const written = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
      expect(written.companyId).toBe(CO_A);
    });

    it('deleteActivity 404s a missing record without attempting a delete', async () => {
      databaseAdapter.findById.mockResolvedValue(null);
      const res = await call('deleteActivity', { userId: 'u1', role: 'founder', companyId: CO_A });

      expect(res.statusCode).toBe(404);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });
  });
});

// ───────────────────────────────────────────────────────────────── #891
describe('Issue #891 — SPV report must not leak co-investors', () => {
  const SPV_ID = '507f1f77bcf86cd799439011';
  // Issue #1085: the SPV fixture carried no tenancy field, so under #970 it is
  // refused as indeterminable. SPVs carry tenancy as ParentCompanyID (the #970
  // alias). These cases are about the report not leaking CO-INVESTORS within
  // an SPV the caller may reach — company ownership is covered in
  // tests/security/spvNestedOwnership.test.js — so the callers below are given
  // the owning company.
  const SPV_CO = 'COMPANY001';
  const spv = { _id: SPV_ID, SPVID: 'SPV001', Name: 'Test SPV', ParentCompanyID: SPV_CO, Status: 'raising', ComplianceStatus: 'Compliant' };

  const ALICE = {
    _id: 'i-alice', investorId: 'alice-1', investorName: 'Alice Anderson', email: 'alice@example.com',
    investmentAmount: 25000, equityPercentage: 2.5, investmentDate: '2026-01-01'
  };
  // Bob's amount is deliberately a value that appears NOWHERE in the SPV's own
  // asset figures, so the no-leak assertion below cannot pass or fail by
  // coincidence with legitimate SPV-level data (acquisitionCost/currentValue).
  const BOB = {
    _id: 'i-bob', investorId: 'bob-2', investorName: 'Bob Brown', email: 'bob@example.com',
    investmentAmount: 987654, equityPercentage: 60, investmentDate: '2026-01-02'
  };
  const CAROL = {
    _id: 'i-carol', investorId: 'carol-3', investorName: 'Carol Chen', email: 'carol@example.com',
    investmentAmount: 400000, equityPercentage: 37.5, investmentDate: '2026-01-03'
  };

  const call = async (type, { user, lpRecord } = {}) => {
    const req = httpMocks.createRequest({ params: { id: SPV_ID, type } });
    req.user = user;
    if (lpRecord) req.lpRecord = lpRecord;
    const res = httpMocks.createResponse();
    await spvNested.getSPVReport(req, res);
    return { res, body: res._getData() ? JSON.parse(res._getData()) : null };
  };

  const asAlice = {
    user: { userId: 'alice-1', role: 'investor', email: 'alice@example.com', companyId: SPV_CO },
    lpRecord: { _id: 'lp-alice', email: 'alice@example.com' }
  };

  beforeEach(() => {
    jest.clearAllMocks();
    SPV.findById.mockResolvedValue(spv);
    SPV.findOne.mockResolvedValue(spv);
    SPVAsset.find.mockResolvedValue([
      { _id: 'as-1', name: 'Asset 1', type: 'equity', acquisitionCost: 1000000, currentValue: 1500000, status: 'active' }
    ]);
    SPVInvestment.find.mockResolvedValue([ALICE, BOB, CAROL]);
  });

  describe('detailed report', () => {
    it('shows an LP only their own investment row', async () => {
      const { res, body } = await call('detailed', asAlice);

      expect(res.statusCode).toBe(200);
      expect(body.investments).toHaveLength(1);
      expect(body.investments[0].investorName).toBe('Alice Anderson');
    });

    it('leaks no co-investor name, amount or equity anywhere in the payload', async () => {
      const { body } = await call('detailed', asAlice);
      const s = JSON.stringify(body);

      for (const leaked of ['Bob Brown', 'Carol Chen', '987654', '400000']) {
        expect(s).not.toContain(leaked);
      }
    });

    it('derives the summary from the caller rows and flags the narrowing', async () => {
      const { body } = await call('detailed', asAlice);

      expect(body.summary.totalInvestors).toBe(1);
      expect(body.summary.totalInvested).toBe(25000);
      expect(body.scopedToCaller).toBe(true);
    });

    it.each(['super_admin', 'admin', 'founder', 'manager', 'service_provider'])(
      '"%s" still sees every investment',
      async (role) => {
        // Issue #1085: was companyId 'C1', which does not own this SPV, so the
        // company-scoped roles are now refused and only super_admin got
        // through. These cases assert a company-side role sees the FULL list,
        // so the caller must own the SPV.
        const { body } = await call('detailed', { user: { userId: 'u1', role, companyId: SPV_CO } });

        expect(body.investments).toHaveLength(3);
        expect(body.summary.totalInvestors).toBe(3);
        expect(body.scopedToCaller).toBeUndefined();
      }
    );
  });

  describe('tax report', () => {
    it('shows an LP only their own distribution', async () => {
      const { res, body } = await call('tax', asAlice);

      expect(res.statusCode).toBe(200);
      expect(body.investorDistributions).toHaveLength(1);
      expect(body.investorDistributions[0].investorName).toBe('Alice Anderson');
    });

    it('does not disclose another LP\'s proportional gain', async () => {
      const { body } = await call('tax', asAlice);
      const s = JSON.stringify(body);

      expect(s).not.toContain('Bob Brown');
      expect(s).not.toContain('Carol Chen');
      expect(s).not.toContain('bob-2');
      expect(s).not.toContain('carol-3');
    });

    it('still gives company-side roles every distribution', async () => {
      const { body } = await call('tax', { user: { userId: 'u1', role: 'founder', companyId: SPV_CO } });

      expect(body.investorDistributions).toHaveLength(3);
    });
  });

  describe('summary report', () => {
    it('narrows the investor totals for an LP', async () => {
      const { body } = await call('summary', asAlice);

      expect(body.summary.totalInvestors).toBe(1);
      expect(body.summary.totalInvested).toBe(25000);
      expect(body.scopedToCaller).toBe(true);
    });

    it('keeps SPV-level asset metrics, which are not per-LP data', async () => {
      const { body } = await call('summary', asAlice);

      // NAV and acquisition cost describe the SPV's assets, not other LPs.
      expect(body.summary.nav).toBe(1500000);
      expect(body.summary.totalInvestment).toBe(1000000);
      expect(body.summary.assetCount).toBe(1);
    });

    it('gives company-side roles the deal-wide totals', async () => {
      const { body } = await call('summary', { user: { userId: 'u1', role: 'admin', companyId: SPV_CO } });

      expect(body.summary.totalInvestors).toBe(3);
      expect(body.summary.totalInvested).toBe(1412654);
    });
  });

  describe('unchanged behaviour', () => {
    it('rejects an invalid report type', async () => {
      const { res } = await call('bogus', asAlice);
      expect(res.statusCode).toBe(400);
    });

    it('404s an unknown SPV', async () => {
      SPV.findById.mockResolvedValue(null);
      SPV.findOne.mockResolvedValue(null);
      const { res } = await call('detailed', asAlice);
      expect(res.statusCode).toBe(404);
    });

    it('returns an empty list rather than everyone when the LP matches nothing', async () => {
      const { body } = await call('detailed', {
        // Issue #1085: the stranger must still OWN the SPV to reach it — the
        // point of this case is that an LP matching no investment row gets an
        // empty list rather than everyone's, not that they are blocked at the
        // company boundary (that is spvNestedOwnership's job).
        user: { userId: 'stranger', role: 'investor', email: 'stranger@example.com', companyId: SPV_CO },
        lpRecord: { _id: 'lp-x', email: 'stranger@example.com' }
      });

      expect(body.investments).toEqual([]);
      expect(body.summary.totalInvested).toBe(0);
    });
  });
});
