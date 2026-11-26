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

/**
 * Issue #1255: the LIST endpoint #960 asserted was already safe.
 *
 * #960's summary states that "getAllAccessGroups/createAccessGroup and
 * getAllAccessPolicies/createAccessPolicy all do this correctly". That is true
 * of accessGroupController.getAllAccessGroups, which guards the falsy case
 * explicitly. It was NOT true of accessPolicyController.getAllAccessPolicies,
 * which built `companyId ? { companyId } : {}` — and an empty filter is
 * "match everything" to zerodbService.queryTable (#834/#1033). A scopeless
 * caller in one of the five route-admitted roles got every tenant's
 * access-policy configuration in one call.
 *
 * NOTE on the fix shape: #1255's suggested `if (!companyId) return []` would
 * ALSO have cut off a legitimate super_admin, whose platform-wide view is a
 * real two-tier feature here — the by-ID handlers in this same file grant it
 * via assertCompanyOwnership's isPlatformRole bypass. So the predicate is
 * "platform role OR has a companyId", not "has a companyId".
 */
describe('getAllAccessPolicies does not fall back to an unconstrained read (#1255)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // The store holds a row belonging to the VICTIM, reachable only by an
    // unconstrained read.
    zerodbService.queryTable.mockResolvedValue({
      data: [
        {
          policyId: 'POL-VICTIM',
          companyId: VICTIM,
          name: 'Victim Document Policy',
          resourceType: 'document',
          actions: [VICTIM_MARKER]
        }
      ]
    });
  });

  // Every non-platform role the route admits. A scopeless token for any of
  // them used to produce the platform-wide list.
  const SCOPELESS_ROLES = ['founder', 'manager', 'service_provider', 'admin'];

  SCOPELESS_ROLES.forEach((role) => {
    it(`does not return another tenant's policies to a scopeless ${role}`, async () => {
      const res = makeRes();
      await policyController.getAllAccessPolicies(req(role, { companyId: null }), res);

      // The victim's configuration must not appear in the response...
      expect(sent(res)).not.toContain(VICTIM_MARKER);
      expect(sent(res)).not.toContain('POL-VICTIM');
    });

    it(`never issues an empty (match-everything) filter for a scopeless ${role}`, async () => {
      // Asserted at the QUERY level as well as the response level: a handler
      // that reads every tenant's rows and then filters them in JS has still
      // pulled them over the wire, and the next refactor drops the JS filter.
      await policyController.getAllAccessPolicies(
        req(role, { companyId: null }),
        makeRes()
      );

      zerodbService.queryTable.mock.calls.forEach(([, options]) => {
        const filter = options?.filter;
        expect(filter).toBeDefined();
        expect(Object.keys(filter)).not.toHaveLength(0);
      });
    });
  });

  it('still scopes a normal caller to their own company', async () => {
    await policyController.getAllAccessPolicies(req('manager'), makeRes());

    expect(zerodbService.queryTable).toHaveBeenCalledWith(
      'access_policies',
      expect.objectContaining({ filter: { companyId: OWN } })
    );
  });

  it('preserves the super_admin platform-wide view', async () => {
    // The two-tier feature: a platform role legitimately sees every tenant,
    // exactly as the by-ID handlers in this file already allow via
    // isPlatformRole. A fix that denied on `!companyId` alone would have
    // broken this, since a super_admin need not belong to a company.
    const res = makeRes();
    await policyController.getAllAccessPolicies(
      req('super_admin', { companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(sent(res)).toContain('POL-VICTIM');
  });

  it('is case-insensitive about the platform role (#1007)', async () => {
    // Roles come from a stored user record, not a validated enum, so casing is
    // whatever was written. A bare Set.has() would deny this caller.
    const res = makeRes();
    await policyController.getAllAccessPolicies(
      req('Super_Admin', { companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(sent(res)).toContain('POL-VICTIM');
  });
});
