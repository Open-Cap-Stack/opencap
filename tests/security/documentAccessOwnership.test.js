/**
 * Regression tests for issue #955
 *
 * controllers/documentAccessController.js manages document access-control
 * GRANTS, so a cross-tenant write here reconfigures another company's document
 * permissions rather than merely leaking a row. Three distinct defects, all
 * reachable by the lowest-privilege role its routes admit:
 *
 * 1. NO OWNERSHIP CHECK. Every route in routes/v1/documentAccessRoutes.js is
 *    gated by hasRole(['super_admin','admin','founder','manager',
 *    'service_provider']), which only proves the caller holds one of those
 *    roles at SOME company. Nothing compared the grant's companyId to the
 *    caller's, so a manager at Company A could read, rewrite, or revoke
 *    Company B's grants. Revoking one is a denial-of-access attack on that
 *    tenant, not just an information leak.
 *
 * 2. THE LOOKUP KEY NEVER EXISTED. createDocumentAccess writes `accessId`
 *    (`access_<uuid>`), but every read/update/delete filtered on `id` — a
 *    field nothing ever writes. So every by-ID operation matched zero rows for
 *    every caller. Worse, updateDocumentAccess wrote FIRST and looked for the
 *    row afterwards, so it answered 200 while changing nothing. Same class as
 *    #961/#963/#964.
 *
 * 3. UNCONSTRAINED READ ON FALSY COMPANY. getDocumentAccesses built
 *    `const filter = {}; if (companyId) filter.companyId = companyId;` — so
 *    whenever the company could not be resolved, the filter stayed empty and
 *    the endpoint returned every tenant's grants. The #834/#845/#875 shape.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService');

const controller = require('../../controllers/documentAccessController');
const zerodbService = require('../../services/zerodbService');

const ATTACKER_COMPANY = 'company-attacker';
const VICTIM_COMPANY = 'company-victim';

const NON_ADMIN_ROLES = ['founder', 'manager', 'service_provider'];

// Marker content that must never reach the caller. Asserting on the marker,
// not just the status code, is what proves data stayed in: a cross-company 404
// is ambiguous between "refused" and "genuinely missing".
const VICTIM_MARKER = 'victim-confidential-document-id';

const victimGrant = () => ({
  accessId: 'access-victim',
  companyId: VICTIM_COMPANY,
  AccessLevel: 'Admin',
  RelatedDocument: VICTIM_MARKER,
  User: 'cfo@victim.example'
});

const makeRes = () => {
  const json = jest.fn();
  return { status: jest.fn().mockReturnValue({ json }), json };
};

const makeReq = (role, { params = {}, query = {}, body = {}, companyId = ATTACKER_COMPANY } = {}) => ({
  params,
  query,
  body,
  user: { _id: 'user-attacker', userId: 'user-attacker', role, companyId }
});

describe('documentAccessController company ownership (#955)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Whatever id is requested, the store holds the victim's grant.
    zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [victimGrant()] });
    zerodbService.updateRows = jest.fn().mockResolvedValue({ modified_count: 1 });
    zerodbService.deleteRows = jest.fn().mockResolvedValue({ deleted_count: 1 });
    zerodbService.insertRow = jest.fn().mockResolvedValue({ rows: [{ accessId: 'access-new' }] });
  });

  const byIdCases = [
    { name: 'getDocumentAccessById', run: (q, s) => controller.getDocumentAccessById(q, s) },
    {
      name: 'updateDocumentAccess',
      run: (q, s) => controller.updateDocumentAccess(q, s),
      body: { AccessLevel: 'Read' },
      effect: () => zerodbService.updateRows
    },
    {
      name: 'deleteDocumentAccess',
      run: (q, s) => controller.deleteDocumentAccess(q, s),
      effect: () => zerodbService.deleteRows
    }
  ];

  describe.each(byIdCases)('$name', ({ run, body = {}, effect }) => {
    it.each(NON_ADMIN_ROLES)('refuses a %s at another company', async (role) => {
      const req = makeReq(role, { params: { id: 'access-victim' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      if (effect) expect(effect()).not.toHaveBeenCalled();
    });

    it.each(NON_ADMIN_ROLES)('never leaks the victim grant to a %s', async (role) => {
      const req = makeReq(role, { params: { id: 'access-victim' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      const sent = JSON.stringify([
        res.json.mock.calls,
        res.status.mock.results.map((r) => r.value && r.value.json && r.value.json.mock.calls)
      ]);
      expect(sent).not.toContain(VICTIM_MARKER);
      expect(sent).not.toContain('cfo@victim.example');
    });

    it('serves the owning company', async () => {
      zerodbService.queryTable = jest.fn().mockResolvedValue({
        rows: [{ ...victimGrant(), accessId: 'access-own', companyId: ATTACKER_COMPANY }]
      });

      const req = makeReq('manager', { params: { id: 'access-own' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('serves super_admin across companies', async () => {
      const req = makeReq('super_admin', { params: { id: 'access-victim' }, body: { ...body } });
      const res = makeRes();

      await run(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });

  describe('the lookup resolves the field rows actually carry (#961 class)', () => {
    it('resolves by accessId, which is what createDocumentAccess writes', async () => {
      zerodbService.queryTable = jest.fn().mockResolvedValue({
        rows: [{ ...victimGrant(), accessId: 'access-own', companyId: ATTACKER_COMPANY }]
      });

      const req = makeReq('manager', { params: { id: 'access-own' } });
      await controller.getDocumentAccessById(req, makeRes());

      // The old code filtered on `id`, a field nothing ever writes, so every
      // by-ID operation matched zero rows regardless of role or company.
      expect(zerodbService.queryTable).toHaveBeenCalledWith('document_access', {
        filter: { accessId: 'access-own' },
        limit: 1
      });
    });

    it('does not resolve a grant from a mere prefix of its id', async () => {
      // ZeroDB substring-matches string fields. A prefix must not resolve a
      // different grant — on the delete path that destroys the wrong row.
      zerodbService.queryTable = jest.fn().mockResolvedValue({
        rows: [{ accessId: 'access-own-full-value', companyId: ATTACKER_COMPANY }]
      });

      const req = makeReq('manager', { params: { id: 'access-own' } });
      const res = makeRes();
      await controller.deleteDocumentAccess(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('refuses a falsy id instead of letting it reach a ZeroDB filter (#818)', async () => {
      const req = makeReq('manager', { params: { id: '' } });
      const res = makeRes();
      await controller.deleteDocumentAccess(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });
  });

  describe('write ordering and field protection', () => {
    it('authorizes before writing, not after', async () => {
      const req = makeReq('manager', {
        params: { id: 'access-victim' },
        body: { AccessLevel: 'Admin' }
      });
      await controller.updateDocumentAccess(req, makeRes());

      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('will not let an update move a grant to another company', async () => {
      zerodbService.queryTable = jest.fn().mockResolvedValue({
        rows: [{ accessId: 'access-own', companyId: ATTACKER_COMPANY }]
      });

      const req = makeReq('manager', {
        params: { id: 'access-own' },
        body: { AccessLevel: 'Read', companyId: VICTIM_COMPANY, accessId: 'access-hijack' }
      });
      await controller.updateDocumentAccess(req, makeRes());

      const written = zerodbService.updateRows.mock.calls[0][1].update.$set;
      expect(written).not.toHaveProperty('companyId');
      expect(written).not.toHaveProperty('accessId');
      expect(written.AccessLevel).toBe('Read');
    });
  });

  describe('the list endpoint is constrained (#834 shape)', () => {
    it.each(NON_ADMIN_ROLES)('pins a %s to their own company', async (role) => {
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      const req = makeReq(role);
      await controller.getDocumentAccesses(req, makeRes());

      expect(zerodbService.queryTable).toHaveBeenCalledWith('document_access', {
        filter: { companyId: ATTACKER_COMPANY }
      });
    });

    it('returns nothing rather than everything when a non-admin has no company', async () => {
      const req = {
        params: {},
        query: {},
        body: {},
        user: { _id: 'u', userId: 'u', role: 'manager' }
      };
      const res = makeRes();
      await controller.getDocumentAccesses(req, res);

      // The regression: an empty filter is an unconstrained read of every
      // tenant's access grants.
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('drops rows whose companyId only prefix-matches the caller', async () => {
      zerodbService.queryTable = jest.fn().mockResolvedValue({
        rows: [
          { accessId: 'a1', companyId: ATTACKER_COMPANY, RelatedDocument: 'mine' },
          { accessId: 'a2', companyId: `${ATTACKER_COMPANY}-subsidiary`, RelatedDocument: VICTIM_MARKER }
        ]
      });

      const req = makeReq('manager');
      const res = makeRes();
      await controller.getDocumentAccesses(req, res);

      const sent = JSON.stringify(res.json.mock.calls);
      expect(sent).toContain('mine');
      expect(sent).not.toContain(VICTIM_MARKER);
    });

    it('ignores a companyId query override from a non-admin', async () => {
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      const req = makeReq('manager', { query: { companyId: VICTIM_COMPANY } });
      await controller.getDocumentAccesses(req, makeRes());

      expect(zerodbService.queryTable).toHaveBeenCalledWith('document_access', {
        filter: { companyId: ATTACKER_COMPANY }
      });
    });
  });

  describe('create cannot be pointed at another company', () => {
    it('ignores a body companyId from a non-admin caller', async () => {
      const req = makeReq('manager', {
        body: { companyId: VICTIM_COMPANY, AccessLevel: 'Read', RelatedDocument: 'doc-1' }
      });
      await controller.createDocumentAccess(req, makeRes());

      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'document_access',
        expect.objectContaining({ companyId: ATTACKER_COMPANY })
      );
    });
  });
});
