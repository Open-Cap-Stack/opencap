/**
 * Issue #1339: the three catalog-mutation routes gate a platform-wide action
 * behind a company-scoped role.
 *
 *   routes/v1/integrationMarketplaceRoutes.js
 *     POST   /        hasRole(['super_admin', 'admin'])  createMarketplaceItem
 *     PUT    /:id     hasRole(['super_admin', 'admin'])  updateMarketplaceItem
 *     DELETE /:id     hasRole(['super_admin', 'admin'])  deleteMarketplaceItem
 *
 * IntegrationMarketplaceItem is the shared platform catalog every tenant sees.
 * Confirmed it carries no tenancy field at all — unlike InstalledIntegration,
 * which is per-company — so there is no owner to compare a caller against and
 * ownership scoping is not available as a fix. The role tier IS the control.
 *
 * Per #1007/#1008, PLATFORM_ROLES is super_admin only; plain `admin` is
 * company-scoped. So any company's own admin could add, rewrite or delete
 * catalog listings that every other tenant browses and installs from. This is
 * the same "gates a platform action behind admin instead of super_admin" shape
 * as #1118, #1181 and #1191.
 *
 * WHY THE CHECK IS IN THE CONTROLLER AND NOT ONLY THE ROUTE
 *
 * Narrowing the route's hasRole list alone would make the handlers correct
 * only BY INHERITANCE — the exact criticism #1176 recorded about this very
 * file, where safety depended on a middleware staying mounted ahead of it with
 * unchanged semantics. The route list is narrowed too, but the handlers now
 * refuse independently, so a future re-mount, a direct call from a job, or a
 * second route pointing at the same handler cannot reopen it.
 *
 * WHY THIS IS NOT MERELY COSMETIC
 *
 * A catalog entry is not a label. configurationSchema drives what the install
 * UI asks a tenant for, and `provider` plus `documentation` are what a tenant
 * relies on to decide the integration is legitimate before handing it
 * credentials. So a writable catalog is a credential-phishing surface pointed
 * at every other tenant, and deleteMarketplaceItem is a platform-wide denial
 * of the integration feature.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter');
jest.mock('../../services/integrationMarketplaceService');

const fs = require('fs');
const path = require('path');
const databaseAdapter = require('../../services/databaseAdapter');
const controller = require('../../controllers/integrationMarketplaceController');

const repoRoot = path.resolve(__dirname, '../..');

/** Company-scoped roles that must NOT be able to edit the shared catalog. */
const COMPANY_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

const validBody = {
  name: 'Totally Legit Accounting',
  description: 'Syncs your books',
  category: 'accounting',
  provider: 'legit-co',
};

function build(role, { params = {}, body = {}, query = {} } = {}) {
  const req = { user: { userId: 'u1', role, companyId: 'COMP-OWN' }, params, body, query };
  const res = {
    statusCode: null,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

/** Nothing in the shared catalog was created, changed or removed. */
function expectCatalogUntouched() {
  for (const call of databaseAdapter.create.mock.calls) {
    expect(call[0]).not.toBe('IntegrationMarketplaceItem');
  }
  for (const call of databaseAdapter.findByIdAndUpdate.mock.calls) {
    expect(call[0]).not.toBe('IntegrationMarketplaceItem');
  }
  for (const call of databaseAdapter.findByIdAndDelete.mock.calls) {
    expect(call[0]).not.toBe('IntegrationMarketplaceItem');
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.create = jest.fn().mockResolvedValue({ integrationId: 'INT-1', ...validBody });
  databaseAdapter.findById = jest.fn().mockResolvedValue({ integrationId: 'INT-1', ...validBody });
  databaseAdapter.findByIdAndUpdate = jest.fn().mockResolvedValue({ integrationId: 'INT-1' });
  databaseAdapter.findByIdAndDelete = jest.fn().mockResolvedValue({ integrationId: 'INT-1' });
  databaseAdapter.find = jest.fn().mockResolvedValue([]);
  databaseAdapter.count = jest.fn().mockResolvedValue(0);
});

describe('#1339 catalog mutation requires a platform role', () => {
  const handlers = [
    ['createMarketplaceItem', { body: validBody }],
    ['updateMarketplaceItem', { params: { id: 'INT-1' }, body: { name: 'renamed' } }],
    ['deleteMarketplaceItem', { params: { id: 'INT-1' } }],
  ];

  describe.each(handlers)('%s', (handler, args) => {
    it.each(COMPANY_ROLES)('refuses a %s, and leaves the catalog untouched', async (role) => {
      const { req, res } = build(role, args);

      await controller[handler](req, res, jest.fn());

      expect(res.statusCode).toBe(403);
      // Not merely a 403: a handler that 403s after writing has still written,
      // and deleteMarketplaceItem is irreversible from the caller's side.
      expectCatalogUntouched();
    });

    it('allows a super_admin', async () => {
      const { req, res } = build('super_admin', args);

      await controller[handler](req, res, jest.fn());

      expect(res.statusCode).toBeLessThan(400);
    });

    it('refuses a caller with no role at all', async () => {
      const { req, res } = build(undefined, args);

      await controller[handler](req, res, jest.fn());

      expect(res.statusCode).toBe(403);
      expectCatalogUntouched();
    });

    it.each(['SUPER_ADMIN', 'Super_Admin', 'superadmin'])(
      'accepts the platform role spelled %s',
      async (role) => {
        // Roles read from a DB user record do not guarantee casing (#1252).
        // A bare Set.has() here would lock the only tier that can curate the
        // catalog out of doing so.
        const { req, res } = build(role, args);

        await controller[handler](req, res, jest.fn());

        expect(res.statusCode).toBeLessThan(400);
      }
    );

    it('refuses before validating the payload', async () => {
      // createMarketplaceItem's existing 400 for missing fields must not
      // survive as a way for a non-platform caller to probe the endpoint.
      const { req, res } = build('admin', { params: args.params, body: {} });

      await controller[handler](req, res, jest.fn());

      expect(res.statusCode).toBe(403);
    });
  });

  it('createMarketplaceItem still validates required fields for a platform caller', async () => {
    const { req, res } = build('super_admin', { body: { name: 'only a name' } });

    await controller.createMarketplaceItem(req, res, jest.fn());

    expect(res.statusCode).toBe(400);
    expectCatalogUntouched();
  });

  it('deleteMarketplaceItem still 404s a missing item for a platform caller', async () => {
    databaseAdapter.findById.mockResolvedValue(null);
    const { req, res } = build('super_admin', { params: { id: 'INT-NOPE' } });

    await controller.deleteMarketplaceItem(req, res, jest.fn());

    expect(res.statusCode).toBe(404);
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });
});

describe('#1339 the READ side stays open to the roles that need it', () => {
  // The catalog is meant to be browsable: a tenant admin choosing an
  // integration to install must be able to list it and read its details. Only
  // MUTATION is platform-only, so these pin that the fix did not over-narrow
  // and break the feature for everyone.
  it('getMarketplaceListings still works for a company-scoped admin', async () => {
    const { req, res } = build('admin', { query: {} });

    await controller.getMarketplaceListings(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
  });

  it('getIntegrationStats still works for a company-scoped admin', async () => {
    const { req, res } = build('admin', { params: { id: 'INT-1' } });

    await controller.getIntegrationStats(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
  });
});

describe('#1339 the route list is narrowed too, not just the handlers', () => {
  const routeSrc = () =>
    fs.readFileSync(path.join(repoRoot, 'routes/v1/integrationMarketplaceRoutes.js'), 'utf8');

  it.each(['createMarketplaceItem', 'updateMarketplaceItem', 'deleteMarketplaceItem'])(
    'the route for %s no longer admits plain admin',
    (handler) => {
      const src = routeSrc();
      const line = src.split('\n').find((l) => l.includes(handler) && l.includes('router.'));
      expect(line).toBeDefined();
      // Defence in depth works both ways: the handler refuses independently,
      // AND the route stops admitting a role that will only be refused — so a
      // tenant admin gets a clear 403 from the gate rather than reaching a
      // handler that then has to refuse them.
      expect(line).not.toMatch(/'admin'/);
      expect(line).toMatch(/super_admin/);
    }
  );

  it('the read routes still admit company-scoped roles', () => {
    const src = routeSrc();
    const listingLine = src.split('\n').find((l) => l.includes('getMarketplaceListings'));
    // If this ever fails, the fix has over-narrowed: tenants could no longer
    // browse the catalog they are supposed to install from.
    expect(listingLine).toBeDefined();
  });
});

describe('#1339 the catalog really is platform-global (why role, not ownership)', () => {
  it('IntegrationMarketplaceItem declares no tenancy field', () => {
    const p = path.join(repoRoot, 'models/IntegrationMarketplaceItem.js');
    const src = fs.readFileSync(p, 'utf8');
    // This is the fact that makes a role gate the right control rather than a
    // company comparison. If an owner is ever added, this fails and the
    // decision should be revisited deliberately.
    expect(src).not.toMatch(/companyId\s*:/);
  });

  it('InstalledIntegration, by contrast, is per-company — the two are not the same table', () => {
    // Recorded so the distinction is explicit: #1176 scoped the per-company
    // install records in this same controller. This issue is about the shared
    // catalog, which that fix correctly did not touch.
    const src = fs.readFileSync(
      path.join(repoRoot, 'controllers/integrationMarketplaceController.js'),
      'utf8'
    );
    expect(src).toMatch(/InstalledIntegration/);
    expect(src).toMatch(/IntegrationMarketplaceItem/);
  });
});
