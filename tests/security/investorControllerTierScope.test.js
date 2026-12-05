'use strict';

/**
 * Issue #1071 — controllers/investorController.js had no company scoping.
 *
 * Routes (routes/v1/investorRoutes.js, mounted at /api/v1/investor) are
 * role-gated to super_admin/admin/founder/manager/service_provider but never
 * company-scoped, and per #1050 the global verifyCompanyAccess() gate cannot
 * see `:id` path params. So this was a full cross-tenant read/write/delete
 * IDOR for five roles.
 *
 * THE DETAIL THAT MAKES THE OBVIOUS FIX WRONG. This table is deliberately
 * TWO-TIER, which the codebase states in its own comments:
 *
 *   companyId: 'platform'  -> the shared VC/angel fund directory every PAID
 *                             tenant legitimately searches. bulkCreateInvestors
 *                             comments this value as "global master database
 *                             entry"; searchInvestors reads the whole table on
 *                             purpose to power the SPV co-investor typeahead,
 *                             gated on plan.limits.investorDatabaseAccess.
 *   companyId: <tenant>    -> that tenant's private investor records.
 *
 * Scoping everything to req.user.companyId would have silently broken a paid
 * feature. The rule is therefore "own company PLUS the platform tier" for
 * reads, and "own company ONLY" for writes — a tenant may read the shared
 * directory but must never mutate rows that are served to every other tenant.
 * The suite below asserts BOTH halves, so it fails on an over-tight fix as well
 * as an absent one.
 *
 * Five problems beyond the four handlers the report named:
 *
 *   1. createInvestor never persisted companyId at all (#1013 shape). Every row
 *      was tenant-less — and under the #970 rule an unattributable row is
 *      denied to everyone, so each investor created this way would have been
 *      immediately unreadable by its own creator once scoping landed.
 *   2. searchInvestors read the ENTIRE table with no tenancy filter, leaking
 *      every tenant's private angel/VC investors. Its investorType filter is
 *      not a tenancy control — a rival's VCs are exactly the rows that pass it.
 *   3. getAllInvestors returned the WHOLE TABLE when neither the query param
 *      nor the JWT carried a companyId (#1033 shape), not merely the wrong
 *      tenant's rows.
 *   4. bulkCreateInvestors gated on `role !== 'admin'`, wrong in both
 *      directions: it EXCLUDED super_admin (the actual platform operator) while
 *      ADMITTING every tenant's own company-scoped admin, who could seed the
 *      shared directory or write rows into another tenant's private list.
 *   5. bulkCreateInvestors spread `...inv` LAST, so caller-supplied keys
 *      overrode the computed companyId default and generated investorId.
 *
 * updateInvestor and deleteInvestor assertions check that the WRITE DID NOT
 * HAPPEN, because both previously called findByIdAndUpdate/findByIdAndDelete on
 * the raw path param and decided the 404 from the return value — the mutation
 * had already landed before anything was checked.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));
jest.mock('../../config/stripe', () => ({
  getPlanById: jest.fn(() => ({ limits: { investorDatabaseAccess: true } })),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const controller = require('../../controllers/investorController');

const OWN_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';
// A real sibling tenant whose id has OWN_CO as a strict PREFIX — the #979
// substring-matching trap, on a table where it would leak a rival's investors.
const SIBLING_CO = 'ainative-studio-team';

const OWN_ROW = { _id: 'row-own', investorId: 'inv-own', name: 'Own Angel', investorType: 'angel', companyId: OWN_CO };
const VICTIM_ROW = { _id: 'row-victim', investorId: 'inv-victim', name: 'Sequoia Capital', email: 'lp@sequoia.example', investorType: 'venture_capital', companyId: VICTIM_CO, investmentAmount: 5000000 };
const SIBLING_ROW = { _id: 'row-sibling', investorId: 'inv-sib', name: 'Sibling Ventures', investorType: 'venture_capital', companyId: SIBLING_CO };
const PLATFORM_ROW = { _id: 'row-platform', investorId: 'inv-plat', name: 'a16z', investorType: 'venture_capital', companyId: 'platform' };
const ORPHAN_ROW = { _id: 'row-orphan', investorId: 'inv-orphan', name: 'Unattributed', investorType: 'angel' };

const FOUNDER = { userId: 'u-f', role: 'founder', companyId: OWN_CO };
const MANAGER = { userId: 'u-m', role: 'manager', companyId: OWN_CO };
const SERVICE_PROVIDER = { userId: 'u-s', role: 'service_provider', companyId: OWN_CO };
const ADMIN = { userId: 'u-a', role: 'admin', companyId: OWN_CO };
const SUPER_ADMIN = { userId: 'u-sa', role: 'super_admin', companyId: OWN_CO };
const SCOPELESS = { userId: 'u-n', role: 'admin', companyId: null };

const VALID_BODY = {
  investorId: 'inv-x',
  investmentAmount: 1000,
  equityPercentage: 1,
  investorType: 'angel',
  relatedFundraisingRound: 'seed',
};

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = (handler, user, { params = {}, body = {}, query = {} } = {}) => {
  const res = mkRes();
  return Promise.resolve(controller[handler]({ params, body, query, user }, res)).then(() => res);
};

const expectNoWrite = () => {
  expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  expect(databaseAdapter.create).not.toHaveBeenCalled();
};

const expectNoVictimLeak = (res) => {
  const s = JSON.stringify(res.body ?? '');
  expect(s).not.toContain('Sequoia');
  expect(s).not.toContain('lp@sequoia.example');
  expect(s).not.toContain('5000000');
};

beforeEach(() => {
  jest.resetAllMocks();
  require('../../config/stripe').getPlanById.mockReturnValue({ limits: { investorDatabaseAccess: true } });
});

describe('Issue #1071 — investorController tenancy, with a shared platform tier', () => {
  describe('getInvestorById', () => {
    it.each([
      ['founder', FOUNDER],
      ['manager', MANAGER],
      ['service_provider', SERVICE_PROVIDER],
      ['admin', ADMIN],
    ])('refuses %s reading another tenant\'s investor', async (_l, user) => {
      databaseAdapter.findById.mockResolvedValue(VICTIM_ROW);

      const res = await call('getInvestorById', user, { params: { id: 'row-victim' } });

      expect(res.statusCode).toBe(404);
      expectNoVictimLeak(res);
    });

    it('refuses a scopeless caller rather than matching null against null', async () => {
      databaseAdapter.findById.mockResolvedValue(VICTIM_ROW);

      const res = await call('getInvestorById', SCOPELESS, { params: { id: 'row-victim' } });

      expect(res.statusCode).toBe(404);
    });

    it('refuses a row with no companyId (#970) — unattributable is not public', async () => {
      // Distinct from the platform tier, which is an explicit opt-in value.
      databaseAdapter.findById.mockResolvedValue(ORPHAN_ROW);

      const res = await call('getInvestorById', FOUNDER, { params: { id: 'row-orphan' } });

      expect(res.statusCode).toBe(404);
    });

    it('serves the caller its own investor', async () => {
      databaseAdapter.findById.mockResolvedValue(OWN_ROW);

      const res = await call('getInvestorById', FOUNDER, { params: { id: 'row-own' } });

      expect(res.statusCode).toBe(200);
      expect(res.body.investor.companyId).toBe(OWN_CO);
    });

    it('serves a PLATFORM-TIER row to any tenant — the paid feature', async () => {
      // The decisive over-tightening guard: a fix that scoped to
      // req.user.companyId alone would 404 here and break the shared directory.
      databaseAdapter.findById.mockResolvedValue(PLATFORM_ROW);

      const res = await call('getInvestorById', FOUNDER, { params: { id: 'row-platform' } });

      expect(res.statusCode).toBe(200);
      expect(res.body.investor.name).toBe('a16z');
    });

    it('keeps super_admin platform reach', async () => {
      databaseAdapter.findById.mockResolvedValue(VICTIM_ROW);

      const res = await call('getInvestorById', SUPER_ADMIN, { params: { id: 'row-victim' } });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('getAllInvestors', () => {
    it('ignores a client-supplied companyId naming another tenant', async () => {
      databaseAdapter.find.mockResolvedValue([VICTIM_ROW, OWN_ROW]);

      const res = await call('getAllInvestors', FOUNDER, { query: { companyId: VICTIM_CO } });

      expect(res.statusCode).toBe(200);
      expect(res.body.investors.map((i) => i._id)).toEqual(['row-own']);
      expectNoVictimLeak(res);
    });

    it('returns the platform tier alongside the caller\'s own rows', async () => {
      databaseAdapter.find.mockResolvedValue([VICTIM_ROW, OWN_ROW, PLATFORM_ROW]);

      const res = await call('getAllInvestors', FOUNDER, {});

      expect(res.body.investors.map((i) => i._id).sort()).toEqual(['row-own', 'row-platform']);
    });

    it('excludes a SIBLING tenant whose id has the caller\'s as a prefix (#979)', async () => {
      // ZeroDB substring-matches JSON fields on reads and queryTable has no
      // exact-match post-filter, so a datastore filter for 'ainative-studio'
      // also matches 'ainative-studio-team'. Both are real tenants here, so
      // this would have leaked a neighbour's investors.
      databaseAdapter.find.mockResolvedValue([OWN_ROW, SIBLING_ROW]);

      const res = await call('getAllInvestors', FOUNDER, {});

      expect(res.body.investors.map((i) => i._id)).toEqual(['row-own']);
      expect(JSON.stringify(res.body)).not.toContain('Sibling Ventures');
    });

    it('returns NOTHING, not everything, for a caller with no company scope', async () => {
      // The old code left the filter EMPTY when neither source had a companyId
      // and returned the whole table — the #1033 shape, worse than returning
      // the wrong tenant.
      databaseAdapter.find.mockResolvedValue([VICTIM_ROW, OWN_ROW, PLATFORM_ROW]);

      const res = await call('getAllInvestors', { userId: 'x', role: 'founder', companyId: null }, {});

      expect(res.statusCode).toBe(200);
      expect(res.body.investors).toEqual([]);
      expectNoVictimLeak(res);
    });

    it('lets super_admin use the override', async () => {
      databaseAdapter.find.mockResolvedValue([VICTIM_ROW, OWN_ROW]);

      const res = await call('getAllInvestors', SUPER_ADMIN, { query: { companyId: VICTIM_CO } });

      expect(res.statusCode).toBe(200);
      expect(res.body.investors.length).toBe(2);
    });
  });

  describe('updateInvestor — refusal must precede the write', () => {
    it('refuses a cross-tenant update and writes nothing', async () => {
      databaseAdapter.findById.mockResolvedValue(VICTIM_ROW);

      const res = await call('updateInvestor', ADMIN, { params: { id: 'row-victim' }, body: VALID_BODY });

      expect(res.statusCode).toBe(404);
      expectNoWrite();
    });

    it('refuses a tenant MUTATING a platform-tier row it may read', async () => {
      // The asymmetry that matters: those rows are served to every other
      // tenant, so letting one customer edit them is a cross-tenant write
      // disguised as editing "their" search result.
      databaseAdapter.findById.mockResolvedValue(PLATFORM_ROW);

      const res = await call('updateInvestor', FOUNDER, { params: { id: 'row-platform' }, body: VALID_BODY });

      expect(res.statusCode).toBe(404);
      expectNoWrite();
    });

    it('refuses a scopeless caller', async () => {
      databaseAdapter.findById.mockResolvedValue(VICTIM_ROW);

      const res = await call('updateInvestor', SCOPELESS, { params: { id: 'row-victim' }, body: VALID_BODY });

      expect(res.statusCode).toBe(404);
      expectNoWrite();
    });

    it('allows the owning tenant to update its own investor', async () => {
      databaseAdapter.findById.mockResolvedValue(OWN_ROW);
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({ ...OWN_ROW, investmentAmount: 2000 });

      const res = await call('updateInvestor', FOUNDER, { params: { id: 'row-own' }, body: VALID_BODY });

      expect(res.statusCode).toBe(200);
      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
    });

    it('never writes companyId, so tenancy cannot be re-pointed', async () => {
      databaseAdapter.findById.mockResolvedValue(OWN_ROW);
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(OWN_ROW);

      await call('updateInvestor', FOUNDER, {
        params: { id: 'row-own' },
        body: { ...VALID_BODY, companyId: VICTIM_CO },
      });

      const written = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
      expect(written).not.toHaveProperty('companyId');
    });

    it('still validates the body before anything else', async () => {
      const res = await call('updateInvestor', FOUNDER, { params: { id: 'row-own' }, body: {} });

      expect(res.statusCode).toBe(400);
      expectNoWrite();
    });
  });

  describe('deleteInvestor — refusal must precede the delete', () => {
    it('refuses a cross-tenant delete and deletes nothing', async () => {
      databaseAdapter.findById.mockResolvedValue(VICTIM_ROW);

      const res = await call('deleteInvestor', ADMIN, { params: { id: 'row-victim' } });

      expect(res.statusCode).toBe(404);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('refuses a tenant DELETING a platform-tier row', async () => {
      // Would remove an entry from the directory every other tenant reads.
      databaseAdapter.findById.mockResolvedValue(PLATFORM_ROW);

      const res = await call('deleteInvestor', FOUNDER, { params: { id: 'row-platform' } });

      expect(res.statusCode).toBe(404);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('allows the owning tenant to delete its own investor', async () => {
      databaseAdapter.findById.mockResolvedValue(OWN_ROW);
      databaseAdapter.findByIdAndDelete.mockResolvedValue(OWN_ROW);

      const res = await call('deleteInvestor', FOUNDER, { params: { id: 'row-own' } });

      expect(res.statusCode).toBe(200);
      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalled();
    });
  });

  describe('createInvestor — companyId was never persisted (#1013 shape)', () => {
    it('persists the caller\'s companyId', async () => {
      // Without this every row was tenant-less, and the #970 rule then denies
      // an unattributable row to everyone — so a freshly created investor
      // would have been unreadable by its own creator.
      databaseAdapter.create.mockResolvedValue({ ...VALID_BODY, companyId: OWN_CO });

      const res = await call('createInvestor', FOUNDER, { body: VALID_BODY });

      expect(res.statusCode).toBe(201);
      expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN_CO);
    });

    it('derives companyId from the JWT, never the body', async () => {
      databaseAdapter.create.mockResolvedValue({});

      await call('createInvestor', FOUNDER, { body: { ...VALID_BODY, companyId: VICTIM_CO } });

      expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN_CO);
    });

    it('refuses a caller with no company scope rather than writing a tenant-less row', async () => {
      const res = await call('createInvestor',
        { userId: 'x', role: 'founder', companyId: null }, { body: VALID_BODY });

      expect(res.statusCode).toBe(403);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('still validates required fields first', async () => {
      const res = await call('createInvestor', FOUNDER, { body: { investorId: 'x' } });

      expect(res.statusCode).toBe(400);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });
  });

  describe('searchInvestors — a whole-table read that was never filtered', () => {
    it('returns the platform tier but not another tenant\'s investors', async () => {
      // The investorType filter is NOT a tenancy control: a rival's angels and
      // VCs are exactly the rows that pass it, so this leaked the most
      // sensitive records (who is raising from whom).
      databaseAdapter.find.mockResolvedValue([VICTIM_ROW, OWN_ROW, PLATFORM_ROW, SIBLING_ROW]);

      const res = await call('searchInvestors', FOUNDER, { query: { q: '' } });

      expect(res.statusCode).toBe(200);
      const ids = res.body.investors.map((i) => i._id).sort();
      // OWN_ROW is an angel and PLATFORM_ROW a VC, so both pass the type gate.
      expect(ids).toEqual(['row-own', 'row-platform']);
      expectNoVictimLeak(res);
      expect(JSON.stringify(res.body)).not.toContain('Sibling Ventures');
    });

    it('does not surface a foreign investor via a name query that matches it', async () => {
      databaseAdapter.find.mockResolvedValue([VICTIM_ROW, PLATFORM_ROW]);

      const res = await call('searchInvestors', FOUNDER, { query: { q: 'sequoia' } });

      expect(res.body.investors).toEqual([]);
      expectNoVictimLeak(res);
    });

    it('still enforces the paid-plan gate before reading anything', async () => {
      require('../../config/stripe').getPlanById.mockReturnValue({ limits: { investorDatabaseAccess: false } });
      // Issue #1991: the plan gate itself now resolves the company's CURRENT
      // subscription through an ordered `find` — `companyId` is not unique on
      // `subscriptions`, so the previous unordered `findOne` could enforce a
      // tier read off an arbitrary row. So `find` IS called once, for
      // Subscription.
      databaseAdapter.find.mockResolvedValue([{ planId: 'free', status: 'active' }]);

      const res = await call('searchInvestors', FOUNDER, { query: { q: '' } });

      expect(res.statusCode).toBe(403);
      expect(res.body.code).toBe('PLAN_FEATURE_RESTRICTED');
      // Issue #1991: narrowed from "find was never called" to "no INVESTOR read
      // happened", which is what this test actually protects — the gate must
      // refuse before any investor row is touched. The blanket assertion would
      // now fail on the gate's own subscription lookup and so would have to be
      // deleted outright; narrowing it keeps the protection instead.
      const modelsRead = databaseAdapter.find.mock.calls.map(([model]) => model);
      expect(modelsRead).toEqual(['Subscription']);
      expect(modelsRead).not.toContain('Investor');
      expect(modelsRead).not.toContain('Stakeholder');
    });

    it('lets super_admin see across tenants', async () => {
      databaseAdapter.find.mockResolvedValue([VICTIM_ROW, PLATFORM_ROW]);

      const res = await call('searchInvestors', SUPER_ADMIN, { query: { q: '' } });

      expect(res.body.investors.length).toBe(2);
    });
  });

  describe('bulkCreateInvestors — the role gate was wrong in both directions', () => {
    const bulk = (user, investors) => call('bulkCreateInvestors', user, { body: { investors } });

    it('now ADMITS super_admin, the actual platform operator', async () => {
      // The old `role !== 'admin'` test excluded super_admin, so the real
      // platform administrator could not use the endpoint whose own error
      // message says it is for platform administrators.
      databaseAdapter.create.mockResolvedValue({});

      const res = await bulk(SUPER_ADMIN, [{ name: 'a16z', investorType: 'venture_capital' }]);

      expect(res.statusCode).toBe(201);
      expect(databaseAdapter.create).toHaveBeenCalled();
    });

    it('now REFUSES a company-scoped admin seeding the shared directory', async () => {
      // Post-#1007/#1008 plain `admin` is company-scoped, so every tenant's own
      // admin used to pass and could write into the global master database all
      // other tenants read.
      const res = await bulk(ADMIN, [{ name: 'Fake Fund' }]);

      expect(res.statusCode).toBe(403);
      expect(res.body.code).toBe('ADMIN_REQUIRED');
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('refuses a company admin writing rows into ANOTHER tenant\'s private list', async () => {
      const res = await bulk(ADMIN, [{ name: 'Planted', companyId: VICTIM_CO }]);

      expect(res.statusCode).toBe(403);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('refuses founder/manager/service_provider too', async () => {
      for (const user of [FOUNDER, MANAGER, SERVICE_PROVIDER]) {
        jest.resetAllMocks();
        const res = await bulk(user, [{ name: 'x' }]);

        expect(res.statusCode).toBe(403);
        expect(databaseAdapter.create).not.toHaveBeenCalled();
      }
    });

    it('defaults to the platform tier, and the caller cannot override it via spread', async () => {
      // `...inv` came LAST, so every key spelled above it — the computed
      // companyId default and the generated investorId included — was
      // overridable by the caller. The defaults read as authoritative and
      // were not.
      databaseAdapter.create.mockResolvedValue({});

      await bulk(SUPER_ADMIN, [{ name: 'a16z', investorId: null, companyId: null, extra: 'kept' }]);

      const written = databaseAdapter.create.mock.calls[0][1];
      expect(written.companyId).toBe('platform');
      expect(written.investorId).toBeTruthy();
      // Unrecognised caller fields are still carried through.
      expect(written.extra).toBe('kept');
    });

    it('still validates the investors array', async () => {
      const res = await bulk(SUPER_ADMIN, []);

      expect(res.statusCode).toBe(400);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });
  });

  describe('the victim tenant is unaffected in its own right', () => {
    it('can still read the investor the attacker was refused', async () => {
      databaseAdapter.findById.mockResolvedValue(VICTIM_ROW);

      const res = await call('getInvestorById',
        { userId: 'v', role: 'founder', companyId: VICTIM_CO }, { params: { id: 'row-victim' } });

      expect(res.statusCode).toBe(200);
      expect(res.body.investor.name).toBe('Sequoia Capital');
    });
  });
});
