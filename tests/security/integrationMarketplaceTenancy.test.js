'use strict';

/**
 * Issue #1176 — integrationMarketplaceController trusts a client-supplied
 * companyId in seven handlers, with zero comparison to req.user.companyId.
 *
 * IMPORTANT CORRECTION TO THE ISSUE'S SEVERITY — THIS IS NOT LIVE
 *
 * The issue presents this as an exploitable cross-tenant IDOR. It is not,
 * today. `/api/v1/integrations` is in no skip list, so the global
 * `enforceCompanyScope` (app.js:727) runs on every one of these routes — and
 * unlike #1121, these handlers DO read the key the middleware rewrites:
 *
 *     if (req.method === 'POST' || 'PUT' || 'PATCH') req.body.companyId  = resolved;
 *     if (req.method === 'GET'  || 'DELETE')         req.query.companyId = resolved;
 *
 * Verified end-to-end against the real middleware before writing this suite:
 * a plain `admin` at OWN sending `{companyId: 'VICTIM'}` to updateConfiguration
 * reaches `integrationMarketplaceService.updateConfiguration` with **OWN**, not
 * VICTIM. The same holds for query-param handlers. So the forged value never
 * survives to the data layer in production.
 *
 * That is the exact mirror of #1121, where the same middleware ran and was
 * INERT because the handler never read `req.query.companyId`. The general rule
 * from both: the global gate's effectiveness depends on the handler's input
 * shape, not on the route's skip-list status — so neither "it's in app.js" nor
 * "there's no check in the controller" settles whether a route is covered.
 *
 * WHY FIX IT ANYWAY
 *
 * The controller is currently correct only by inheritance. It has no guard of
 * its own, so its safety depends on a global middleware staying mounted, ahead
 * of it, with its current semantics, forever. Three ways that breaks:
 *
 *   1. A skip-list entry added for any `/integrations/*` subpath (there is
 *      already a '/connect' entry in that list, and these routes include
 *      `/integrations/connect`) silently removes the only protection.
 *   2. Any handler switching to `req.params` or a nested body field — neither
 *      of which `enforceCompanyScope` rewrites.
 *   3. Direct invocation from another module, a job, or a test, which is how
 *      the regression would first appear as a passing test.
 *
 * So these tests deliberately call the handlers WITHOUT the middleware, which
 * is the only way to assert the controller is self-sufficient rather than
 * merely currently-shielded.
 *
 * Blast radius if it ever does become reachable: `InstalledIntegration` stores
 * OAuth/API configuration for QuickBooks, Stripe and Mercury, so
 * updateConfiguration is a cross-tenant credential/config overwrite, not a
 * data read.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
  deleteOne: jest.fn(),
}));
jest.mock('../../services/integrationMarketplaceService', () => ({
  installIntegration: jest.fn(),
  uninstallIntegration: jest.fn(),
  updateConfiguration: jest.fn(),
  testConnection: jest.fn(),
  // #1736: `getConfiguration` now resolves the installation through the shared
  // service resolver instead of reading the adapter with the raw URL param, so
  // an integration installed by the catalog row id can have its config read
  // back. Stubbed in the beforeEach in a way that still HONOURS companyId —
  // the point of this suite is that a wrong company yields the WRONG COMPANY'S
  // ROW, not an error. Left unstubbed, the destructure threw and the handler
  // 500'd, which made this file's disclosure assertion pass VACUOUSLY against
  // an error body.
  findInstallation: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const service = require('../../services/integrationMarketplaceService');
const controller = require('../../controllers/integrationMarketplaceController');

const OWN = 'ainative-studio';
const VICTIM = 'spacetime-industries';

const ADMIN = { userId: 'a1', role: 'admin', companyId: OWN };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: OWN };
const SCOPELESS = { userId: 'n1', role: 'admin', companyId: null };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

// NOTE: no enforceCompanyScope here, on purpose. See the header.
const call = async (handler, user, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await controller[handler]({ params, query, body, user }, res, jest.fn());
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  // These mocks HONOUR the companyId they are given, so a handler that queries
  // with the wrong company actually receives the wrong company's row. A mock
  // that returns victim data regardless of its filter cannot distinguish a
  // scoped query from an unscoped one — it would make the companyId assertions
  // the only real check and the payload assertions decorative.
  const ROWS = [
    {
      integrationId: 'quickbooks', companyId: VICTIM,
      configuration: { realmId: 'VICTIM_REALM', accountId: 'VICTIM_ACCOUNT' },
    },
    {
      integrationId: 'quickbooks', companyId: OWN,
      configuration: { realmId: 'OWN_REALM', accountId: 'OWN_ACCOUNT' },
    },
  ];
  databaseAdapter.find.mockImplementation(async (_table, filter = {}) =>
    ROWS.filter((r) => !filter.companyId || r.companyId === filter.companyId));
  databaseAdapter.findOne.mockImplementation(async (_table, filter = {}) =>
    ROWS.find((r) => !filter.companyId || r.companyId === filter.companyId) || null);
  databaseAdapter.findById.mockResolvedValue({ integrationId: 'quickbooks', name: 'QuickBooks' });
  // #1736: honours companyId exactly as the adapter mocks above do, so a
  // handler that resolves with the wrong company receives the VICTIM's row and
  // the disclosure assertion can actually fail. The `companyId` it is called
  // with is the decisive value, so the tests assert on THIS mock's arguments
  // rather than the adapter's.
  service.findInstallation.mockImplementation(async (_id, companyId) => ({
    installation: ROWS.find((r) => r.companyId === companyId) || null,
    integration: { integrationId: 'quickbooks', name: 'QuickBooks' },
    key: 'quickbooks',
  }));
  service.installIntegration.mockResolvedValue({ ok: true });
  service.uninstallIntegration.mockResolvedValue({ ok: true });
  service.updateConfiguration.mockResolvedValue({ ok: true });
  service.testConnection.mockResolvedValue({ ok: true });
});

describe('Issue #1176 — reads cannot name another company', () => {
  it('getInstalledIntegrations ignores a forged query companyId', async () => {
    await call('getInstalledIntegrations', ADMIN, { query: { companyId: VICTIM } });

    // The decisive assertion is the value that reached the data layer, not the
    // status code: a 200 listing the victim's integrations has already leaked.
    expect(databaseAdapter.find).toHaveBeenCalledWith(
      'InstalledIntegration',
      expect.objectContaining({ companyId: OWN })
    );
  });

  it('getConfiguration ignores a forged query companyId', async () => {
    // Values whose key matches key/secret/password are masked, but other
    // config fields (account and org identifiers) are returned in full, so
    // this is a real disclosure and not just metadata.
    const res = await call('getConfiguration', ADMIN, {
      params: { id: 'quickbooks' }, query: { companyId: VICTIM },
    });

    // #1736: the decisive value is now the companyId handed to the shared
    // resolver, which puts it in the filter unconditionally. Asserted on the
    // resolver's arguments rather than the adapter's, because the handler no
    // longer touches the adapter directly.
    expect(service.findInstallation).toHaveBeenCalledWith('quickbooks', OWN);
    // Not vacuous: the resolver mock honours companyId, so had OWN not been
    // the value passed, this body would contain the victim's row.
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('VICTIM_ACCOUNT');
  });

  it('getIntegrationDetails ignores a forged query companyId', async () => {
    await call('getIntegrationDetails', ADMIN, {
      params: { id: 'quickbooks' }, query: { companyId: VICTIM },
    });

    const installLookups = databaseAdapter.findOne.mock.calls
      .filter(([table]) => table === 'InstalledIntegration');

    for (const [, filter] of installLookups) {
      expect(filter.companyId).toBe(OWN);
    }
  });
});

describe('Issue #1176 — writes cannot target another company', () => {
  it('updateConfiguration cannot overwrite another tenant\'s integration config', async () => {
    // The most severe handler: InstalledIntegration holds OAuth/API config for
    // QuickBooks, Stripe and Mercury, so this is a cross-tenant credential
    // overwrite rather than a read.
    await call('updateConfiguration', ADMIN, {
      params: { id: 'quickbooks' },
      body: { companyId: VICTIM, configuration: { realmId: 'hijacked' } },
    });

    expect(service.updateConfiguration).toHaveBeenCalled();
    const [, passedCompanyId] = service.updateConfiguration.mock.calls[0];
    expect(passedCompanyId).toBe(OWN);
  });

  it('installIntegration cannot install into another company', async () => {
    await call('installIntegration', ADMIN, {
      params: { id: 'quickbooks' },
      body: { companyId: VICTIM, configuration: {} },
    });

    const [, payload] = service.installIntegration.mock.calls[0];
    expect(payload.companyId).toBe(OWN);
  });

  it('uninstallIntegration cannot uninstall another company\'s integration', async () => {
    await call('uninstallIntegration', ADMIN, {
      params: { id: 'quickbooks' }, query: { companyId: VICTIM },
    });

    const [, passedCompanyId] = service.uninstallIntegration.mock.calls[0];
    expect(passedCompanyId).toBe(OWN);
  });

  it('testConnection cannot probe another company\'s configured integration', async () => {
    await call('testConnection', ADMIN, {
      params: { id: 'quickbooks' }, body: { companyId: VICTIM },
    });

    const [, passedCompanyId] = service.testConnection.mock.calls[0];
    expect(passedCompanyId).toBe(OWN);
  });
});

describe('Issue #1176 — all six #970 aliases are refused, not just companyId', () => {
  it.each(['company_id', 'ownerCompany', 'ownerCompanyId', 'ParentCompanyID', 'parentCompanyId'])(
    'updateConfiguration ignores the alias %s',
    async (alias) => {
      await call('updateConfiguration', ADMIN, {
        params: { id: 'quickbooks' },
        body: { [alias]: VICTIM, configuration: {} },
      });

      const [, passedCompanyId] = service.updateConfiguration.mock.calls[0];
      expect(passedCompanyId).toBe(OWN);
    }
  );
});

describe('Issue #1176 — platform operators keep cross-company access', () => {
  it('a super_admin may still name another company', async () => {
    // These are legitimate support operations. Pinning unconditionally would
    // remove a real capability — the #1007 taxDocumentController/SPV trap.
    await call('updateConfiguration', PLATFORM, {
      params: { id: 'quickbooks' },
      body: { companyId: VICTIM, configuration: {} },
    });

    const [, passedCompanyId] = service.updateConfiguration.mock.calls[0];
    expect(passedCompanyId).toBe(VICTIM);
  });

  it('a super_admin omitting companyId falls back to their own', async () => {
    await call('updateConfiguration', PLATFORM, {
      params: { id: 'quickbooks' }, body: { configuration: {} },
    });

    const [, passedCompanyId] = service.updateConfiguration.mock.calls[0];
    expect(passedCompanyId).toBe(OWN);
  });
});

describe('Issue #1176 — a scopeless caller is refused, not widened', () => {
  it.each([
    ['updateConfiguration', { params: { id: 'q' }, body: { configuration: {} } }],
    ['installIntegration', { params: { id: 'q' }, body: { configuration: {} } }],
    ['uninstallIntegration', { params: { id: 'q' }, query: {} }],
    ['testConnection', { params: { id: 'q' }, body: {} }],
  ])('%s refuses a caller with no company', async (handler, req) => {
    const res = await call(handler, SCOPELESS, req);

    // Must not degrade to "no filter" / undefined company, which is the
    // #1146 shape where an absent filter matched everything.
    expect([400, 403]).toContain(res.statusCode);
    expect(service.updateConfiguration).not.toHaveBeenCalled();
    expect(service.installIntegration).not.toHaveBeenCalled();
    expect(service.uninstallIntegration).not.toHaveBeenCalled();
    expect(service.testConnection).not.toHaveBeenCalled();
  });

  it('getInstalledIntegrations returns nothing for a scopeless caller', async () => {
    const res = await call('getInstalledIntegrations', SCOPELESS, { query: {} });

    expect(JSON.stringify(res.body)).not.toContain('VICTIM_REALM');
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });
});

describe('unchanged behaviour — the global catalog stays role-gated only', () => {
  it('getMarketplaceListings is not company-scoped', async () => {
    // IntegrationMarketplaceItem is the platform-wide catalog of available
    // integrations and has no companyId. Scoping it would empty the
    // marketplace for everyone — a #1188 bucket-1 record (legitimately
    // platform-level), so role gating is the correct and only control.
    databaseAdapter.find.mockResolvedValue([{ integrationId: 'quickbooks', name: 'QuickBooks' }]);

    const res = await call('getMarketplaceListings', ADMIN, {});

    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).toContain('quickbooks');
  });
});

describe('anti-vacuity', () => {
  it('a legitimate own-company call genuinely succeeds and reaches the service', async () => {
    // If every assertion above passed because the handlers now refuse
    // everything, this fails. A fix that is an outage is not a fix.
    const res = await call('updateConfiguration', ADMIN, {
      params: { id: 'quickbooks' },
      body: { companyId: OWN, configuration: { realmId: 'mine' } },
    });

    expect(res.statusCode).toBe(200);
    expect(service.updateConfiguration).toHaveBeenCalled();
  });

  it('a legitimate own-company read genuinely returns data', async () => {
    databaseAdapter.find.mockResolvedValue([
      { integrationId: 'quickbooks', companyId: OWN, configuration: { realmId: 'MY_REALM' } },
    ]);

    const res = await call('getInstalledIntegrations', ADMIN, { query: { companyId: OWN } });

    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).toContain('MY_REALM');
  });

  it('the victim fixture is genuinely present in the unfiltered source', async () => {
    // If the mock stopped returning victim rows, every refusal assertion above
    // would pass for the wrong reason (the #1066 leaked-mock lesson).
    const rows = await databaseAdapter.find();
    expect(JSON.stringify(rows)).toContain(VICTIM);
  });
});
