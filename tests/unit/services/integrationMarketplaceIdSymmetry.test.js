/**
 * Issue #1736 (sites-table item 11 follow-up) — install/uninstall id symmetry.
 *
 * WHAT THIS FILE PROVES, AND WHY IT IS NOT A MOCK-SHAPED TEST
 *
 * `installIntegration` normalises the URL id through the catalog row:
 *
 *     integrationId: integration.integrationId || integrationId
 *
 * ...so whatever the caller passed, the InstalledIntegration row is stamped
 * with the catalog's BUSINESS key (`INT-…`, minted by
 * models/IntegrationMarketplaceItem.create).
 *
 * The four post-install handlers do NOT normalise. They filter on the raw URL
 * param:
 *
 *     findOne('InstalledIntegration', { integrationId: <raw param>, companyId })
 *
 * `databaseAdapter.findById` resolves EITHER form for the catalog read (`_id`,
 * then `row_id`, then the `_businessIdField` map), so install accepts a row id
 * happily. Uninstall/config/test do not resolve anything. So a caller that
 * installs by row id — the id a real ZeroDB row actually carries, since
 * `row_id` is the ONLY id present in production (#1661) — gets a 201, and then
 * every subsequent operation on that integration 404s forever.
 *
 * `IntegrationMarketplaceItem` is absent from `_businessIdField`'s fixed list,
 * so it is also the 7th recurrence of the #964/#1200/#1696/#1748 gap.
 *
 * The pre-existing suite misses this because it blanket-mocks `findOne`: that
 * file installs with `'int1'` and uninstalls with `'INT-001'` — two different
 * ids — and passes, because a blanket mock answers any filter. These tests use
 * a store that matches filters EXACTLY, the way ZeroDB does, so an id mismatch
 * shows up as a miss instead of being absorbed.
 */

jest.mock('../../../services/databaseAdapter');

const databaseAdapter = require('../../../services/databaseAdapter');
const integrationMarketplaceService = require('../../../services/integrationMarketplaceService');

/**
 * The REAL `_businessIdField` map, not a copy. The store below resolves ids
 * through this, so if the #1736 map entry is ever removed these tests fail
 * rather than passing against a fiction of the test's own making — the shape
 * #1673 called out for COMPANY_ID_ALIASES (a local copy reads as hardened
 * while enforcing something else).
 */
const realBusinessIdField = (model) =>
  jest.requireActual('../../../services/databaseAdapter')._businessIdField(model);

/**
 * A store with ZeroDB's two load-bearing properties:
 *
 *  1. rows carry `row_id` and NOT `_id` (#1661), and
 *  2. a filter matches only rows whose every named field is strictly equal.
 *
 * Nothing here is clever — the point is that it cannot absorb a wrong id.
 */
function makeStore() {
  const tables = { IntegrationMarketplaceItem: [], InstalledIntegration: [] };
  let seq = 0;

  const matches = (row, filter) =>
    Object.entries(filter).every(([k, v]) => {
      if (k.startsWith('$')) return true;
      return String(row[k]) === String(v);
    });

  // Mirrors databaseAdapter._resolveById: `_id`, then `row_id`, then the
  // `_businessIdField` map — and the map is read from the REAL adapter rather
  // than hardcoded, so if someone removes the #1736 entry these tests fail
  // instead of silently testing a fiction of their own.
  //
  // Note `InstalledIntegration` is deliberately absent from that map, so
  // resolveById on an installation row has no business-id leg here either —
  // matching production.
  const businessIdField = (model) => realBusinessIdField(model);

  const resolveById = (model, id) => {
    const rows = tables[model] || [];
    const hit =
      rows.find((r) => r._id !== undefined && String(r._id) === String(id)) ||
      rows.find((r) => String(r.row_id) === String(id));
    if (hit) return hit;

    const field = businessIdField(model);
    if (!field) return null;
    return rows.find((r) => r[field] !== undefined && String(r[field]) === String(id)) || null;
  };

  databaseAdapter.findById.mockImplementation(async (model, id) => resolveById(model, id));

  databaseAdapter.findOne.mockImplementation(async (model, filter) =>
    (tables[model] || []).find((r) => matches(r, filter)) || null
  );

  databaseAdapter.find.mockImplementation(async (model, filter) =>
    (tables[model] || []).filter((r) => matches(r, filter))
  );

  databaseAdapter.create.mockImplementation(async (model, data) => {
    const row = { row_id: `row-${++seq}`, ...data };
    tables[model].push(row);
    return row;
  });

  databaseAdapter.findByIdAndDelete.mockImplementation(async (model, id) => {
    const rows = tables[model];
    const i = rows.findIndex((r) => String(r.row_id) === String(id));
    if (i === -1) return null;
    return rows.splice(i, 1)[0];
  });

  databaseAdapter.findByIdAndUpdate.mockImplementation(async (model, id, update) => {
    const row = resolveById(model, id);
    if (!row) return null;
    const { $inc, $set, ...direct } = update || {};
    Object.assign(row, $set || {}, direct);
    for (const [k, delta] of Object.entries($inc || {})) {
      row[k] = (Number(row[k]) || 0) + Number(delta);
    }
    return row;
  });

  databaseAdapter.count.mockImplementation(
    async (model, filter) => (tables[model] || []).filter((r) => matches(r, filter)).length
  );

  const seedCatalogItem = (overrides = {}) => {
    const row = {
      row_id: `row-${++seq}`,
      integrationId: 'INT-1764000000000-ABC123',
      name: 'QuickBooks',
      category: 'accounting',
      status: 'active',
      installCount: 0,
      ...overrides,
    };
    tables.IntegrationMarketplaceItem.push(row);
    return row;
  };

  return { tables, seedCatalogItem };
}

describe('#1736 item 11 — integration install/uninstall id symmetry', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = makeStore();
  });

  /**
   * THE HEADLINE. A production ZeroDB row carries only `row_id`, so `row_id`
   * is the id a client holding a catalog listing actually has. Installing by
   * it must not produce an integration that can never be uninstalled.
   */
  it('uninstalls an integration that was installed by the catalog row id', async () => {
    const item = store.seedCatalogItem();

    await integrationMarketplaceService.installIntegration(item.row_id, {
      companyId: 'COMP-1',
      configuration: {},
      installedBy: 'user-1',
    });

    expect(store.tables.InstalledIntegration).toHaveLength(1);

    const result = await integrationMarketplaceService.uninstallIntegration(item.row_id, 'COMP-1');

    expect(result).not.toBeNull();
    expect(result.success).toBe(true);
    expect(store.tables.InstalledIntegration).toHaveLength(0);
  });

  it('uninstalls an integration that was installed by the business id', async () => {
    const item = store.seedCatalogItem();

    await integrationMarketplaceService.installIntegration(item.integrationId, {
      companyId: 'COMP-1',
      configuration: {},
      installedBy: 'user-1',
    });

    const result = await integrationMarketplaceService.uninstallIntegration(
      item.integrationId,
      'COMP-1'
    );

    expect(result).not.toBeNull();
    expect(store.tables.InstalledIntegration).toHaveLength(0);
  });

  /**
   * The security consequence #1736 names for this site: the webhookSecret is
   * minted per installation row. A row that cannot be deleted is a LIVE
   * webhook secret for a company that believes it uninstalled.
   */
  it('leaves no row holding a live webhookSecret after an uninstall by row id', async () => {
    const item = store.seedCatalogItem();

    const installed = await integrationMarketplaceService.installIntegration(item.row_id, {
      companyId: 'COMP-1',
      configuration: {},
      installedBy: 'user-1',
    });
    expect(installed.webhookSecret).toMatch(/^whsec_[0-9a-f]{64}$/);

    await integrationMarketplaceService.uninstallIntegration(item.row_id, 'COMP-1');

    const survivors = store.tables.InstalledIntegration.filter((r) => r.webhookSecret);
    expect(survivors).toEqual([]);
  });

  /**
   * installCount is decremented only when the installation row was found, so
   * the asymmetry also silently desynchronises the catalog's own counter.
   */
  it('keeps installCount balanced across an install/uninstall by row id', async () => {
    const item = store.seedCatalogItem();

    await integrationMarketplaceService.installIntegration(item.row_id, {
      companyId: 'COMP-1',
      configuration: {},
      installedBy: 'user-1',
    });
    expect(item.installCount).toBe(1);

    await integrationMarketplaceService.uninstallIntegration(item.row_id, 'COMP-1');
    expect(item.installCount).toBe(0);
  });

  it('reads configuration for an integration installed by the catalog row id', async () => {
    const item = store.seedCatalogItem();

    await integrationMarketplaceService.installIntegration(item.row_id, {
      companyId: 'COMP-1',
      configuration: { realmId: '123' },
      installedBy: 'user-1',
    });

    const updated = await integrationMarketplaceService.updateConfiguration(
      item.row_id,
      'COMP-1',
      { realmId: '456' },
      'user-1'
    );

    expect(updated).not.toBeNull();
    expect(updated.configuration).toEqual({ realmId: '456' });
  });

  it('tests the connection of an integration installed by the catalog row id', async () => {
    const item = store.seedCatalogItem();

    await integrationMarketplaceService.installIntegration(item.row_id, {
      companyId: 'COMP-1',
      configuration: {},
      installedBy: 'user-1',
    });

    const testResult = await integrationMarketplaceService.testConnection(item.row_id, 'COMP-1');

    expect(testResult).not.toBeNull();
    expect(testResult.success).toBe(true);
  });

  /**
   * The duplicate-install half of #1736 item 11. Normalising the id must not
   * weaken the ALREADY_INSTALLED guard: installing once by row id and again by
   * business id is the SAME integration and must be refused the second time.
   * Without normalisation the guard's own findOne uses the raw param too, so
   * the second call sees no existing row and mints a SECOND webhookSecret.
   */
  it('refuses a second install of the same integration addressed by its other id', async () => {
    const item = store.seedCatalogItem();

    await integrationMarketplaceService.installIntegration(item.row_id, {
      companyId: 'COMP-1',
      configuration: {},
      installedBy: 'user-1',
    });

    await expect(
      integrationMarketplaceService.installIntegration(item.integrationId, {
        companyId: 'COMP-1',
        configuration: {},
        installedBy: 'user-1',
      })
    ).rejects.toMatchObject({ code: 'ALREADY_INSTALLED' });

    expect(store.tables.InstalledIntegration).toHaveLength(1);
  });

  /**
   * GUARD, intended to pass both before and after the fix: normalisation must
   * not let one company's id resolve another company's installation. Pinned so
   * no future change to the resolver can quietly drop the company term.
   */
  it('does not resolve another company\'s installation', async () => {
    const item = store.seedCatalogItem();

    await integrationMarketplaceService.installIntegration(item.row_id, {
      companyId: 'COMP-1',
      configuration: {},
      installedBy: 'user-1',
    });

    expect(await integrationMarketplaceService.uninstallIntegration(item.row_id, 'COMP-2')).toBeNull();
    expect(
      await integrationMarketplaceService.updateConfiguration(item.row_id, 'COMP-2', {}, 'u')
    ).toBeNull();
    expect(await integrationMarketplaceService.testConnection(item.row_id, 'COMP-2')).toBeNull();
    expect(store.tables.InstalledIntegration).toHaveLength(1);
  });

  /**
   * GUARD: an id matching no catalog row must still be refused, and must not
   * be normalised into something that matches. Covers the case where the fix
   * resolves the catalog row and finds nothing.
   */
  /**
   * Pins the `_businessIdField` half specifically — the map entry, not the
   * service resolver. Fails if `IntegrationMarketplaceItem` is dropped from the
   * map, independently of whether `findInstallation` exists.
   */
  it('maps IntegrationMarketplaceItem to its business id field', () => {
    expect(realBusinessIdField('IntegrationMarketplaceItem')).toBe('integrationId');
  });

  /**
   * And pins the hazard the map entry must NOT create: `InstalledIntegration`
   * carries `integrationId` as a FOREIGN key, so mapping it would make
   * `findById('InstalledIntegration', 'INT-…')` return an arbitrary tenant's
   * installation row — the WebhookDelivery child-by-parent hazard.
   */
  it('does not map InstalledIntegration by its parent\'s id', () => {
    // `null`, not `undefined`: `_businessIdField` ends `return map[x] || null`,
    // and `_resolveById` branches on `if (!field) return null`.
    expect(realBusinessIdField('InstalledIntegration')).toBeNull();
  });

  it('refuses to uninstall an integration that is genuinely not installed', async () => {
    store.seedCatalogItem();

    expect(await integrationMarketplaceService.uninstallIntegration('no-such-id', 'COMP-1')).toBeNull();
    expect(
      await integrationMarketplaceService.installIntegration('no-such-id', {
        companyId: 'COMP-1',
      }).catch((e) => e.code)
    ).toBe('NOT_FOUND');
  });
});
