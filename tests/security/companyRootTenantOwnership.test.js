'use strict';

/**
 * Issue #1091 — controllers/Company.js had no ownership check anywhere on the
 * platform's ROOT TENANT ENTITY.
 *
 * routes/v1/companyRoutes.js gates these endpoints with `hasPermission`, which
 * reads as restrictive but is not. In middleware/rbacMiddleware.js:
 *
 *   read:companies    -> granted in ALL NINE role blocks, `investor`,
 *                        `employee` and `client` included
 *   write:companies   -> super_admin, admin, founder, manager
 *   delete:companies  -> the admin tiers, which post-#1007 are COMPANY-scoped
 *
 * So the read path was open to the platform's lowest-privilege accounts and the
 * write/delete paths to roles that must not reach another tenant.
 *
 * Why this is not just another by-ID IDOR: a company row IS the tenant. It
 * holds TaxID/EIN, registered agent, state and date of incorporation, entity
 * type and authorized shares — and deleteCompanyById cascade-deletes
 * stakeholders, equity_grants, securities, valuations, documents, activities,
 * notifications and transactions under ?force=true. The destructive assertions
 * below therefore check that deleteRows was NOT CALLED AT ALL, because a 404
 * returned after the cascade has run would be no fix.
 *
 * Four problems beyond the three handlers the report named are pinned here too:
 *
 *   1. getAllCompanies carried the client-supplied-override shape
 *      (`req.query?.companyId || req.user?.companyId`) directly above a comment
 *      claiming the endpoint was scoped. The override came FIRST and had no
 *      role check.
 *   2. updateCompanyById wrote BEFORE deciding the 404 — update, then fetch,
 *      then "not found". The refusal came after the mutation had landed.
 *   3. updateCompanyById let `companyId` through, so an authorized caller could
 *      re-point their own company row at another tenant's identifier.
 *   4. updateCompanyById's response skipped stripClaimFields, leaking
 *      claimTokenHash on the write path that every read path strips.
 *
 * ON ids AND WHY THE DECISION IS MADE AGAINST THE ROW, NEVER THE PATH PARAM:
 * the same company row is addressable three ways — business `companyId`, ZeroDB
 * `row_id`, and the `_id` unwrapZeroDBResponse derives from row_id. A caller
 * legitimately addressing their OWN company by `_id` presents an id that does
 * not equal their req.user.companyId, so a comparison against the URL would
 * wrongly refuse them. The 'legitimate access' block below asserts exactly that
 * case, which is what makes this suite able to catch an over-tight fix as well
 * as an absent one.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  insertRow: jest.fn(),
}));
jest.mock('../../services/emailService', () => ({
  sendOnboardingComplete: jest.fn().mockResolvedValue(true),
}));

const zerodbService = require('../../services/zerodbService');
const companyController = require('../../controllers/Company');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

/** A victim tenant's root record, with the sensitive legal fields that leaked. */
const VICTIM_ROW = {
  row_id: 'row-victim-co',
  row_data: {
    companyId: VICTIM_CO,
    CompanyName: 'SpaceTime Industries, Inc.',
    CompanyType: 'startup',
    TaxID: '88-8888888',
    ein: '88-8888888',
    RegisteredAddress: '1 Victim Way, Dover, DE',
    registeredAgentName: 'Legalinc Corporate Services',
    stateOfIncorporation: 'DE',
    entityType: 'DELAWARE_C_CORP',
    authorizedShares: 10000000,
    status: 'active',
    claimTokenHash: 'SECRET_CLAIM_HASH',
  },
};

const ATTACKER_ROW = {
  row_id: 'row-attacker-co',
  row_data: {
    companyId: ATTACKER_CO,
    CompanyName: 'AINative Studio',
    CompanyType: 'startup',
    TaxID: '11-1111111',
    RegisteredAddress: '1 Attacker St',
    status: 'active',
  },
};

const INVESTOR = { userId: 'u-inv', role: 'investor', companyId: ATTACKER_CO };
const CLIENT = { userId: 'u-cli', role: 'client', companyId: ATTACKER_CO };
const EMPLOYEE = { userId: 'u-emp', role: 'employee', companyId: ATTACKER_CO };
const MANAGER = { userId: 'u-mgr', role: 'manager', companyId: ATTACKER_CO };
const FOUNDER = { userId: 'u-fnd', role: 'founder', companyId: ATTACKER_CO };
const ADMIN = { userId: 'u-adm', role: 'admin', companyId: ATTACKER_CO };
const SUPER_ADMIN = { userId: 'u-sa', role: 'super_admin', companyId: ATTACKER_CO };
const SCOPELESS = { userId: 'u-none', role: 'admin', companyId: null };

const VICTIM_FOUNDER = { userId: 'u-vf', role: 'founder', companyId: VICTIM_CO };

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = (handler, user, { params = {}, body = {}, query = {} } = {}) => {
  const res = mkRes();
  return companyController[handler]({ params, body, query, user }, res).then(() => res);
};

/** No write of any kind may occur on a refusal. */
const expectNoWrite = () => {
  expect(zerodbService.updateRows).not.toHaveBeenCalled();
  expect(zerodbService.deleteRows).not.toHaveBeenCalled();
};

/** Nothing in the response may carry the victim's legal identifiers. */
const expectNoVictimLeak = (res) => {
  const s = JSON.stringify(res.body ?? '');
  expect(s).not.toContain('88-8888888');
  expect(s).not.toContain('SpaceTime Industries');
  expect(s).not.toContain('Legalinc');
  expect(s).not.toContain('SECRET_CLAIM_HASH');
};

beforeEach(() => {
  // resetAllMocks, not clearAllMocks: clearAllMocks preserves implementations,
  // so a mockResolvedValue set in one test would leak into later tests and
  // satisfy assertions that never stubbed anything.
  jest.resetAllMocks();
});

describe('Issue #1091 — Company.js root-tenant ownership', () => {
  describe('getCompanyById — every role is admitted by read:companies', () => {
    beforeEach(() => {
      zerodbService.queryTable.mockResolvedValue({ data: [VICTIM_ROW] });
    });

    it.each([
      ['investor', INVESTOR],
      ['client', CLIENT],
      ['employee', EMPLOYEE],
      ['manager', MANAGER],
      ['founder', FOUNDER],
      ['admin', ADMIN],
    ])('refuses a cross-company read by %s', async (_label, user) => {
      const res = await call('getCompanyById', user, { params: { id: 'row-victim-co' } });

      expect(res.statusCode).toBe(404);
      expectNoVictimLeak(res);
    });

    it('refuses a scopeless caller rather than matching null against null', async () => {
      const res = await call('getCompanyById', SCOPELESS, { params: { id: 'row-victim-co' } });

      expect(res.statusCode).toBe(404);
      expectNoVictimLeak(res);
    });

    it('answers 404 not 403, so a foreign id is not an existence oracle', async () => {
      // These endpoints are directly enumerable, so a 403/404 split would
      // confirm which tenants exist. A cross-tenant id must be
      // indistinguishable from one that does not exist.
      const foreign = await call('getCompanyById', INVESTOR, { params: { id: 'row-victim-co' } });

      zerodbService.queryTable.mockResolvedValue({ data: [] });
      const absent = await call('getCompanyById', INVESTOR, { params: { id: 'row-nonexistent' } });

      expect(foreign.statusCode).toBe(absent.statusCode);
      expect(JSON.stringify(foreign.body)).toBe(JSON.stringify(absent.body));
    });

    it('keeps super_admin platform-operator reach', async () => {
      const res = await call('getCompanyById', SUPER_ADMIN, { params: { id: 'row-victim-co' } });

      expect(res.statusCode).toBe(200);
    });

    it('refuses a row whose tenancy cannot be determined (#970)', async () => {
      // An untenanted row is not "owned by nobody" — it must not become
      // readable by every caller just because the comparison has no value.
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-orphan', row_data: { CompanyName: 'Orphan Co', status: 'active' } }],
      });

      const res = await call('getCompanyById', ADMIN, { params: { id: 'row-orphan' } });

      expect(res.statusCode).toBe(404);
    });
  });

  describe('getCompanyById — legitimate access must survive', () => {
    it('serves the caller its OWN company addressed by surrogate _id', async () => {
      // The decisive over-tightening guard. The row is addressed by row_id,
      // which does NOT equal req.user.companyId, so a fix that compared the
      // PATH PARAMETER against req.user.companyId would wrongly 404 here.
      zerodbService.queryTable.mockResolvedValue({ data: [ATTACKER_ROW] });

      const res = await call('getCompanyById', EMPLOYEE, { params: { id: 'row-attacker-co' } });

      expect(res.statusCode).toBe(200);
      expect(res.body.CompanyName).toBe('AINative Studio');
    });

    it('still strips claim secrets from an authorized read', async () => {
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-attacker-co', row_data: { ...ATTACKER_ROW.row_data, claimTokenHash: 'SECRET' } }],
      });

      const res = await call('getCompanyById', FOUNDER, { params: { id: 'row-attacker-co' } });

      expect(res.statusCode).toBe(200);
      expect(res.body).not.toHaveProperty('claimTokenHash');
    });

    it('still hides a pending_claim company from its own would-be company', async () => {
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-pending', row_data: { companyId: ATTACKER_CO, status: 'pending_claim' } }],
      });

      const res = await call('getCompanyById', FOUNDER, { params: { id: 'row-pending' } });

      expect(res.statusCode).toBe(404);
    });
  });

  describe('getCompanyByCompanyId — the cheapest enumeration path in the API', () => {
    it('refuses a foreign business identifier without reading the table', async () => {
      // The parameter is a guessable business id ('spacetime-industries'), so
      // this needed no id-guessing at all. Refused before the datastore call,
      // which is also why the whole-table read no longer runs for an attacker.
      const res = await call('getCompanyByCompanyId', INVESTOR, {
        params: { companyId: VICTIM_CO },
      });

      expect(res.statusCode).toBe(404);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
      expectNoVictimLeak(res);
    });

    it('refuses a scopeless caller', async () => {
      const res = await call('getCompanyByCompanyId', SCOPELESS, {
        params: { companyId: VICTIM_CO },
      });

      expect(res.statusCode).toBe(404);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });

    it('serves the caller its own company by business identifier', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [VICTIM_ROW, ATTACKER_ROW] });

      const res = await call('getCompanyByCompanyId', EMPLOYEE, {
        params: { companyId: ATTACKER_CO },
      });

      expect(res.statusCode).toBe(200);
      expect(res.body.companyId).toBe(ATTACKER_CO);
      // The whole-table read still happens for an authorized caller (ZeroDB
      // cannot filter inside row_data), so the victim row was in memory — it
      // must not reach the response.
      expectNoVictimLeak(res);
    });

    it('lets super_admin reach another company by identifier', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [VICTIM_ROW] });

      const res = await call('getCompanyByCompanyId', SUPER_ADMIN, {
        params: { companyId: VICTIM_CO },
      });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('updateCompanyById — the refusal must precede the write', () => {
    beforeEach(() => {
      zerodbService.queryTable.mockResolvedValue({ data: [VICTIM_ROW] });
    });

    it.each([
      ['manager', MANAGER],
      ['founder', FOUNDER],
      ['admin', ADMIN],
    ])('refuses a cross-company write by %s and writes nothing', async (_l, user) => {
      const res = await call('updateCompanyById', user, {
        params: { id: 'row-victim-co' },
        body: { CompanyName: 'Seized Inc', TaxID: '00-0000000' },
      });

      expect(res.statusCode).toBe(404);
      // Decisive: the old order was update-then-fetch-then-404, so the write
      // had already landed by the time a status was chosen.
      expectNoWrite();
    });

    it('refuses before writing even when the company does not exist', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [] });

      const res = await call('updateCompanyById', ADMIN, {
        params: { id: 'row-nonexistent' },
        body: { CompanyName: 'Ghost' },
      });

      expect(res.statusCode).toBe(404);
      expectNoWrite();
    });

    it('refuses a scopeless caller', async () => {
      const res = await call('updateCompanyById', SCOPELESS, {
        params: { id: 'row-victim-co' },
        body: { CompanyName: 'Seized' },
      });

      expect(res.statusCode).toBe(404);
      expectNoWrite();
    });

    it('allows the owning company to update its own record', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [ATTACKER_ROW] });
      zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });

      const res = await call('updateCompanyById', FOUNDER, {
        params: { id: 'row-attacker-co' },
        body: { CompanyName: 'AINative Studio, Inc.' },
      });

      expect(res.statusCode).toBe(200);
      expect(zerodbService.updateRows).toHaveBeenCalled();
    });

    it('refuses to let an authorized caller re-point its own companyId', async () => {
      // Otherwise a founder could rewrite their own row's tenancy to another
      // tenant's identifier, hijacking it and orphaning every child row that
      // referenced the old one.
      zerodbService.queryTable.mockResolvedValue({ data: [ATTACKER_ROW] });
      zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });

      await call('updateCompanyById', FOUNDER, {
        params: { id: 'row-attacker-co' },
        body: { CompanyName: 'X', companyId: VICTIM_CO, _id: 'row-victim-co' },
      });

      const written = zerodbService.updateRows.mock.calls[0][1].update;
      expect(written).not.toHaveProperty('companyId');
      expect(written).not.toHaveProperty('_id');
    });

    it('strips claim secrets from the update response too', async () => {
      // Every read path stripped these; the write path did not.
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-attacker-co', row_data: { ...ATTACKER_ROW.row_data, claimTokenHash: 'SECRET' } }],
      });
      zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });

      const res = await call('updateCompanyById', FOUNDER, {
        params: { id: 'row-attacker-co' },
        body: { CompanyName: 'X' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).not.toHaveProperty('claimTokenHash');
    });

    it('still validates CompanyType before anything else', async () => {
      const res = await call('updateCompanyById', FOUNDER, {
        params: { id: 'row-attacker-co' },
        body: { CompanyType: 'not-a-type' },
      });

      expect(res.statusCode).toBe(400);
      expectNoWrite();
    });
  });

  describe('deleteCompanyById — the most destructive operation in the API', () => {
    beforeEach(() => {
      zerodbService.queryTable.mockResolvedValue({ data: [VICTIM_ROW] });
    });

    it('refuses a cross-company delete and deletes nothing', async () => {
      const res = await call('deleteCompanyById', ADMIN, { params: { id: 'row-victim-co' } });

      expect(res.statusCode).toBe(404);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('refuses a cross-company FORCE delete before any cascade runs', async () => {
      // ?force=true cascade-deletes stakeholders, equity_grants, securities,
      // valuations, documents, activities, notifications and transactions. A
      // 404 after that has run would have already destroyed the tenant.
      const res = await call('deleteCompanyById', ADMIN, {
        params: { id: 'row-victim-co' },
        query: { force: 'true' },
      });

      expect(res.statusCode).toBe(404);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
      // The cascade PROBE must not run either — its 409 lists which child
      // tables hold data, disclosing the shape of a foreign tenant's records.
      const probed = zerodbService.queryTable.mock.calls.map((c) => c[0]);
      expect(probed).not.toContain('stakeholders');
      expect(probed).not.toContain('equity_grants');
      expect(probed).not.toContain('documents');
    });

    it('refuses a scopeless caller', async () => {
      const res = await call('deleteCompanyById', SCOPELESS, {
        params: { id: 'row-victim-co' },
        query: { force: 'true' },
      });

      expect(res.statusCode).toBe(404);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('lets the owning company delete its own record when it has no children', async () => {
      zerodbService.queryTable.mockImplementation((table) =>
        Promise.resolve(table === 'companies' ? { data: [ATTACKER_ROW] } : { data: [] })
      );
      zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });

      const res = await call('deleteCompanyById', ADMIN, { params: { id: 'row-attacker-co' } });

      expect(res.statusCode).toBe(200);
      expect(zerodbService.deleteRows).toHaveBeenCalledWith('companies', { filter: { _id: 'row-attacker-co' } });
    });

    it('still 409s on its own company with children and no force flag', async () => {
      zerodbService.queryTable.mockImplementation((table) =>
        Promise.resolve(table === 'companies'
          ? { data: [ATTACKER_ROW] }
          : { data: [{ row_id: 'child', row_data: { companyId: ATTACKER_CO } }] })
      );

      const res = await call('deleteCompanyById', ADMIN, { params: { id: 'row-attacker-co' } });

      expect(res.statusCode).toBe(409);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });
  });

  describe('getAllCompanies — the override hiding under a comment claiming scoping', () => {
    it('ignores a client-supplied companyId naming another tenant', async () => {
      // The mock honours the filter it is given, so this asserts the real
      // behaviour rather than a stub that returns the victim unconditionally.
      zerodbService.queryTable.mockImplementation((_t, opts) => {
        const want = opts?.filter?.companyId;
        const rows = [VICTIM_ROW, ATTACKER_ROW].filter((r) => r.row_data.companyId === want);
        return Promise.resolve({ data: rows });
      });

      const res = await call('getAllCompanies', INVESTOR, { query: { companyId: VICTIM_CO } });

      // The query must have been pinned to the CALLER's company, so the
      // victim's id never reaches the datastore filter.
      const filters = zerodbService.queryTable.mock.calls.map((c) => JSON.stringify(c[1]));
      expect(filters.join(' ')).not.toContain(VICTIM_CO);
      expect(filters.join(' ')).toContain(ATTACKER_CO);
      expectNoVictimLeak(res);
    });

    it('post-filters rather than trusting the datastore filter alone', async () => {
      // #979: ZeroDB substring-matches string fields on read queries, so a
      // filter for 'ainative-studio' also matches 'ainative-studio-team' — a
      // real sibling tenant on this platform. Asking for one company by
      // filter is therefore not the same as being returned only that company,
      // which on the ROOT TENANT table means a neighbouring tenant's legal
      // record. The handler must drop what it did not ask for.
      zerodbService.queryTable.mockResolvedValue({
        data: [
          ATTACKER_ROW,
          { row_id: 'row-sibling', row_data: { companyId: 'ainative-studio-team', CompanyName: 'AINative Team', TaxID: '99-9999999', status: 'active' } },
        ],
      });

      const res = await call('getAllCompanies', EMPLOYEE, {});

      expect(res.statusCode).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].companyId).toBe(ATTACKER_CO);
      expect(JSON.stringify(res.body)).not.toContain('99-9999999');
    });

    it('lets super_admin use the override', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [VICTIM_ROW] });

      await call('getAllCompanies', SUPER_ADMIN, { query: { companyId: VICTIM_CO } });

      const filters = zerodbService.queryTable.mock.calls.map((c) => JSON.stringify(c[1]));
      expect(filters.join(' ')).toContain(VICTIM_CO);
    });

    it('returns empty for a caller with no company scope', async () => {
      const res = await call('getAllCompanies', { userId: 'x', role: 'employee', companyId: null }, {});

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual([]);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });

    it('still serves the caller its own company', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [ATTACKER_ROW] });

      const res = await call('getAllCompanies', EMPLOYEE, {});

      expect(res.statusCode).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].companyId).toBe(ATTACKER_CO);
    });
  });

  describe('getCompaniesByType — a platform directory query, not a tenant filter', () => {
    it('refuses every non-platform role', async () => {
      for (const user of [INVESTOR, CLIENT, EMPLOYEE, MANAGER, FOUNDER, ADMIN]) {
        const res = await call('getCompaniesByType', user, { params: { type: 'startup' } });

        expect(res.statusCode).toBe(403);
        expect(zerodbService.queryTable).not.toHaveBeenCalled();
      }
    });

    it('allows super_admin', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [VICTIM_ROW, ATTACKER_ROW] });

      const res = await call('getCompaniesByType', SUPER_ADMIN, { params: { type: 'startup' } });

      expect(res.statusCode).toBe(200);
      expect(res.body).toHaveLength(2);
    });

    it('still validates the type before the role gate decides', async () => {
      const res = await call('getCompaniesByType', SUPER_ADMIN, { params: { type: 'bogus' } });

      expect(res.statusCode).toBe(400);
    });
  });

  describe('the victim tenant is unaffected in its own right', () => {
    it('can still read its own record that the attacker was refused', async () => {
      // Confirms the refusals above are tenancy decisions, not the row having
      // become unreadable to everyone.
      zerodbService.queryTable.mockResolvedValue({ data: [VICTIM_ROW] });

      const res = await call('getCompanyById', VICTIM_FOUNDER, { params: { id: 'row-victim-co' } });

      expect(res.statusCode).toBe(200);
      expect(res.body.CompanyName).toBe('SpaceTime Industries, Inc.');
      expect(res.body).not.toHaveProperty('claimTokenHash');
    });
  });

  describe('datastore failures do not become silent successes', () => {
    it('500s a read error', async () => {
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB down'));

      const res = await call('getCompanyById', SUPER_ADMIN, { params: { id: 'row-victim-co' } });

      expect(res.statusCode).toBe(500);
    });

    it('500s a delete-path read error without deleting', async () => {
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB down'));

      const res = await call('deleteCompanyById', SUPER_ADMIN, {
        params: { id: 'row-victim-co' },
        query: { force: 'true' },
      });

      expect(res.statusCode).toBe(500);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });
  });
});
