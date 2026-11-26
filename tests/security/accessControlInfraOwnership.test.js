/**
 * Regression tests for issue #960
 *
 * accessGroupController and accessPolicyController both scoped their LIST and
 * CREATE endpoints correctly by req.user.companyId, but every by-ID
 * read/update/delete handler in both files was keyed purely on groupId /
 * policyId with no ownership check.
 *
 * This is access-control INFRASTRUCTURE, so a cross-tenant write here
 * reconfigures another company's own RBAC rather than merely leaking a row —
 * the same severity class as #955's document access grants. An attacker who
 * can rewrite a victim's access groups and policies can grant themselves
 * standing access rather than exfiltrating once.
 *
 * Both update and both delete handlers also mutated FIRST and inferred
 * "not found" from modified_count / deleted_count afterwards, so a
 * cross-tenant write had already landed by the time anything was inspected.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  queryRows: jest.fn()
}));

const groupController = require('../../controllers/accessGroupController');
const policyController = require('../../controllers/accessPolicyController');
const zerodbService = require('../../services/zerodbService');

const OWN = 'company-own';
const VICTIM = 'company-victim';

// The non-admin roles these routes admit. NOTE: 'admin' is deliberately not
// listed — assertCompanyOwnership currently treats it as platform-wide, and
// whether that is correct for this product is an open question raised
// separately (see #1001 and #958). These cases assert the behaviour for roles
// where there is no ambiguity.
const NON_ADMIN_ROLES = ['founder', 'manager'];

const VICTIM_MARKER = 'victim-rbac-permission-set-31187';

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis()
});

const req = (role, { params = {}, body = {}, query = {}, companyId = OWN } = {}) => ({
  params,
  body,
  query,
  user: companyId
    ? { userId: 'u', _id: 'u', role, companyId }
    : { userId: 'u', _id: 'u', role }
});

const sent = (res) => JSON.stringify(res.json.mock.calls);

describe('accessGroupController by-ID handlers are company-scoped (#960)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Whatever group id is asked for, the store holds the victim's row.
    zerodbService.queryTable.mockResolvedValue({
      data: [
        {
          groupId: 'GRP-VICTIM',
          companyId: VICTIM,
          name: 'Victim Admins',
          permissions: [VICTIM_MARKER]
        }
      ]
    });
    zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });
    zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });
  });

  const cases = [
    { name: 'getAccessGroupById', run: (q, s) => groupController.getAccessGroupById(q, s) },
    {
      name: 'updateAccessGroup',
      run: (q, s) => groupController.updateAccessGroup(q, s),
      body: { name: 'hijacked' },
      effect: () => zerodbService.updateRows
    },
    {
      name: 'deleteAccessGroup',
      run: (q, s) => groupController.deleteAccessGroup(q, s),
      effect: () => zerodbService.deleteRows
    }
  ];

  describe.each(cases)('$name', ({ run, body = {}, effect }) => {
    it.each(NON_ADMIN_ROLES)('refuses a %s at another company', async (role) => {
      const res = makeRes();
      await run(req(role, { params: { id: 'GRP-VICTIM' }, body: { ...body } }), res);

      expect(res.status).toHaveBeenCalledWith(403);
      if (effect) expect(effect()).not.toHaveBeenCalled();
    });

    it.each(NON_ADMIN_ROLES)("never leaks the victim's permission set to a %s", async (role) => {
      const res = makeRes();
      await run(req(role, { params: { id: 'GRP-VICTIM' }, body: { ...body } }), res);

      expect(sent(res)).not.toContain(VICTIM_MARKER);
      expect(sent(res)).not.toContain('Victim Admins');
    });

    it('serves the owning company', async () => {
      zerodbService.queryTable.mockResolvedValue({
        data: [{ groupId: 'GRP-OWN', companyId: OWN, name: 'Mine' }]
      });

      const res = makeRes();
      await run(req('manager', { params: { id: 'GRP-OWN' }, body: { ...body } }), res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });

  it('does not write before deciding, on update', async () => {
    // The old code called updateRows first and inferred not-found from
    // modified_count, so the write had already landed.
    await groupController.updateAccessGroup(
      req('manager', { params: { id: 'GRP-VICTIM' }, body: { name: 'hijacked' } }),
      makeRes()
    );

    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('does not delete before deciding', async () => {
    await groupController.deleteAccessGroup(
      req('manager', { params: { id: 'GRP-VICTIM' } }),
      makeRes()
    );

    expect(zerodbService.deleteRows).not.toHaveBeenCalled();
  });

  it('will not let an update move a group to another company', async () => {
    zerodbService.queryTable.mockResolvedValue({
      data: [{ groupId: 'GRP-OWN', companyId: OWN }]
    });

    await groupController.updateAccessGroup(
      req('manager', { params: { id: 'GRP-OWN' }, body: { name: 'fine', companyId: VICTIM } }),
      makeRes()
    );

    const update = zerodbService.updateRows.mock.calls[0][1].update;
    expect(update).not.toHaveProperty('companyId');
    expect(update.name).toBe('fine');
  });

  it('does not resolve a group from a mere prefix of its id', async () => {
    // ZeroDB substring-matches string fields; on the delete path a prefix
    // match would destroy the wrong group.
    zerodbService.queryTable.mockResolvedValue({
      data: [{ groupId: 'GRP-OWN-FULL', companyId: OWN }]
    });

    const res = makeRes();
    await groupController.deleteAccessGroup(req('manager', { params: { id: 'GRP-OWN' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(zerodbService.deleteRows).not.toHaveBeenCalled();
  });

  it('refuses a falsy id rather than letting it reach a ZeroDB filter (#818)', async () => {
    const res = makeRes();
    await groupController.deleteAccessGroup(req('manager', { params: { id: '' } }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
    expect(zerodbService.deleteRows).not.toHaveBeenCalled();
  });

  it('still serves synthetic default groups, which are per-company by construction', async () => {
    // Default groups are generated from the caller's own companyId rather than
    // stored, so they must stay reachable — and resolving them first means a
    // stored group from another company can no longer shadow the caller's own.
    const res = makeRes();
    await groupController.getAccessGroupById(
      req('manager', { params: { id: 'admin' } }),
      res
    );

    // Either it matched a default (200) or fell through to the scoped lookup,
    // but it must never answer with the victim's row.
    expect(sent(res)).not.toContain(VICTIM_MARKER);
  });
});

describe('accessPolicyController by-ID handlers are company-scoped (#960)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.queryTable.mockResolvedValue({
      data: [
        {
          policyId: 'POL-VICTIM',
          companyId: VICTIM,
          name: 'Victim Policy',
          rules: [VICTIM_MARKER]
        }
      ]
    });
    zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });
    zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });
  });

  const cases = [
    { name: 'getAccessPolicyById', run: (q, s) => policyController.getAccessPolicyById(q, s) },
    {
      name: 'updateAccessPolicy',
      run: (q, s) => policyController.updateAccessPolicy(q, s),
      body: { name: 'hijacked' },
      effect: () => zerodbService.updateRows
    },
    {
      name: 'deleteAccessPolicy',
      run: (q, s) => policyController.deleteAccessPolicy(q, s),
      effect: () => zerodbService.deleteRows
    }
  ];

  describe.each(cases)('$name', ({ run, body = {}, effect }) => {
    it.each(NON_ADMIN_ROLES)('refuses a %s at another company', async (role) => {
      const res = makeRes();
      await run(req(role, { params: { id: 'POL-VICTIM' }, body: { ...body } }), res);

      expect(res.status).toHaveBeenCalledWith(403);
      if (effect) expect(effect()).not.toHaveBeenCalled();
    });

    it.each(NON_ADMIN_ROLES)("never leaks the victim's rules to a %s", async (role) => {
      const res = makeRes();
      await run(req(role, { params: { id: 'POL-VICTIM' }, body: { ...body } }), res);

      expect(sent(res)).not.toContain(VICTIM_MARKER);
      expect(sent(res)).not.toContain('Victim Policy');
    });

    it('serves the owning company', async () => {
      zerodbService.queryTable.mockResolvedValue({
        data: [{ policyId: 'POL-OWN', companyId: OWN, name: 'Mine' }]
      });

      const res = makeRes();
      await run(req('manager', { params: { id: 'POL-OWN' }, body: { ...body } }), res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });

  it('does not write before deciding, on update', async () => {
    await policyController.updateAccessPolicy(
      req('manager', { params: { id: 'POL-VICTIM' }, body: { name: 'hijacked' } }),
      makeRes()
    );

    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('does not delete before deciding', async () => {
    await policyController.deleteAccessPolicy(
      req('manager', { params: { id: 'POL-VICTIM' } }),
      makeRes()
    );

    expect(zerodbService.deleteRows).not.toHaveBeenCalled();
  });

  it('will not let an update move a policy to another company', async () => {
    zerodbService.queryTable.mockResolvedValue({
      data: [{ policyId: 'POL-OWN', companyId: OWN }]
    });

    await policyController.updateAccessPolicy(
      req('manager', { params: { id: 'POL-OWN' }, body: { name: 'fine', companyId: VICTIM } }),
      makeRes()
    );

    const update = zerodbService.updateRows.mock.calls[0][1].update;
    expect(update).not.toHaveProperty('companyId');
  });

  it('still serves the static policy templates, which have no tenant', async () => {
    // Predefined templates are read from code, identical for every tenant, so
    // there is no record to scope. Asserted so the exemption is intentional
    // rather than an oversight a later sweep re-flags.
    const res = makeRes();
    await policyController.getAccessPolicyTemplates(req('manager'), res);

    expect(res.status).toHaveBeenCalledWith(200);
  });
});
