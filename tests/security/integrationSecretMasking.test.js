'use strict';

/**
 * Issue #1951 — an InstalledIntegration row must never reach a response body
 * carrying its secrets, even for the row's own company admin.
 *
 * THE ASYMMETRY
 *
 * `getConfiguration` masked secret-shaped config values and returned an
 * explicit four-field subset. Three siblings returned the row verbatim:
 *
 *   getInstalledIntegrations  GET  /installed      EVERY row
 *   installIntegration        POST /:id/install    the created row
 *   updateConfiguration       PUT  /:id/config     the updated row
 *
 * `models/InstalledIntegration.js` declares `configuration` (the caller's
 * submitted API keys), `encryptedSecrets` and `webhookSecret` — and
 * `integrationMarketplaceService.js:71` MINTS a fresh `webhookSecret` on
 * install, which the create path echoed straight back.
 *
 * `webhookSecret` is the one that matters: it authenticates INBOUND webhook
 * calls, so a leaked one can be used to forge them.
 *
 * WHY EVERY CASE PLANTS A KNOWN SECRET VALUE
 *
 * The vacuous version of this suite asserts the response "has no
 * webhookSecret" against a fixture that never had one — green whether or not
 * the sanitiser runs. So each case feeds a row CARRYING a recognisable secret
 * and asserts that exact string is absent from the serialised body. Same shape
 * that made #1923's credential assertions meaningful.
 *
 * And the allowlist is asserted AS an allowlist: a fixture carrying an unknown
 * secret-bearing field must not have it echoed. A denylist passes every
 * named-field test and fails that one — which is the whole reason the fix is an
 * allowlist, since a denylist silently leaks the next field added to the model.
 */

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  count: jest.fn(),
}));
jest.mock('../../services/integrationMarketplaceService', () => ({
  installIntegration: jest.fn(),
  updateConfiguration: jest.fn(),
  uninstallIntegration: jest.fn(),
  testConnection: jest.fn(),
  getCategories: jest.fn(),
  getIntegrationDetails: jest.fn(),
  validateConfiguration: jest.fn(),
  INTEGRATION_CATEGORIES: [],
}));

const databaseAdapter = require('../../services/databaseAdapter');
const service = require('../../services/integrationMarketplaceService');
const controller = require('../../controllers/integrationMarketplaceController');

const OWN = 'ainative-studio';
const ADMIN = { userId: 'a1', role: 'admin', companyId: OWN };

// Recognisable, so an assertion can name the exact string that must not appear.
const WEBHOOK_SECRET = 'whsec_PLANTED_webhook_secret_abcdef0123456789';
const API_KEY = 'sk_live_PLANTED_api_key_9876543210fedcba';
const OAUTH_TOKEN = 'ya29.PLANTED_oauth_access_token_zzzz';
const ENCRYPTED_BLOB = 'ENCRYPTED_PLANTED_secrets_blob_payload';

/** A row shaped like what the model declares, secrets included. */
function rowWithSecrets(extra = {}) {
  return {
    row_id: 'row-inst-1',
    installationId: 'inst-1',
    integrationId: 'quickbooks',
    companyId: OWN,
    status: 'active',
    installedAt: '2026-11-01T00:00:00.000Z',
    installedBy: 'a1',
    permissions: ['read:ledger'],
    webhookUrl: 'https://api.opencapstack.com/webhooks/qb',
    syncSettings: { enabled: true, frequency: 'realtime' },
    usageMetrics: { apiCallsTotal: 7 },
    // the secrets
    webhookSecret: WEBHOOK_SECRET,
    encryptedSecrets: { refreshToken: ENCRYPTED_BLOB },
    configuration: {
      realmId: '123456789',            // not secret-shaped — must stay readable
      environment: 'production',       // ditto
      apiKey: API_KEY,                 // must be masked
      accessToken: OAUTH_TOKEN,        // must be masked (#1951 widened the rule)
    },
    ...extra,
  };
}

const mkRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (handler, { params = {}, query = {}, body = {} } = {}) => {
  const req = { user: ADMIN, params, query, body, resolvedCompanyId: OWN };
  const res = mkRes();
  await handler(req, res, jest.fn());
  return res;
};

/** The JSON a client would actually receive. */
const bodyOf = (res) => JSON.stringify(res.json.mock.calls[0][0]);

const EVERY_PLANTED_SECRET = [
  ['webhookSecret', WEBHOOK_SECRET],
  ['a configuration apiKey', API_KEY],
  ['a configuration accessToken', OAUTH_TOKEN],
  ['an encryptedSecrets blob', ENCRYPTED_BLOB],
];

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.findById.mockResolvedValue({ integrationId: 'quickbooks', name: 'QuickBooks' });
  databaseAdapter.findOne.mockResolvedValue(null);
});

describe('#1951 GET /installed — the broadest of the three', () => {
  // Worst of the three and the one missing from the original filing: no write
  // needed, a plain GET, and N secrets per call rather than one.
  beforeEach(() => {
    databaseAdapter.find.mockResolvedValue([
      rowWithSecrets(),
      rowWithSecrets({ row_id: 'row-inst-2', installationId: 'inst-2', integrationId: 'stripe' }),
    ]);
  });

  it.each(EVERY_PLANTED_SECRET)('does not return %s', async (_name, secret) => {
    const res = await call(controller.getInstalledIntegrations, { query: {} });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(bodyOf(res)).not.toContain(secret);
  });

  it('sanitises EVERY row, not just the first', async () => {
    const res = await call(controller.getInstalledIntegrations, { query: {} });
    const payload = res.json.mock.calls[0][0];
    expect(payload.data).toHaveLength(2);
    for (const row of payload.data) {
      expect(row.webhookSecret).toBeUndefined();
      expect(row.encryptedSecrets).toBeUndefined();
      expect(row.configuration.apiKey).not.toBe(API_KEY);
    }
  });

  it('still returns the fields a client needs', async () => {
    const res = await call(controller.getInstalledIntegrations, { query: {} });
    const [first] = res.json.mock.calls[0][0].data;
    expect(first.installationId).toBe('inst-1');
    expect(first.integrationId).toBe('quickbooks');
    expect(first.status).toBe('active');
    expect(first.row_id).toBe('row-inst-1');
    expect(first.syncSettings).toEqual({ enabled: true, frequency: 'realtime' });
  });
});

describe('#1951 POST /:id/install — where the secret is minted', () => {
  beforeEach(() => {
    service.installIntegration.mockResolvedValue(rowWithSecrets());
  });

  it.each(EVERY_PLANTED_SECRET)('does not return %s', async (_name, secret) => {
    const res = await call(controller.installIntegration, {
      params: { id: 'quickbooks' },
      body: { configuration: { apiKey: API_KEY } },
    });
    expect(bodyOf(res)).not.toContain(secret);
  });

  it('returns the installation identity the caller needs to proceed', async () => {
    const res = await call(controller.installIntegration, {
      params: { id: 'quickbooks' },
      body: { configuration: {} },
    });
    const { data } = res.json.mock.calls[0][0];
    expect(data.installationId).toBe('inst-1');
    expect(data.status).toBe('active');
  });
});

describe('#1951 PUT /:id/config — the just-submitted keys came back verbatim', () => {
  beforeEach(() => {
    service.updateConfiguration.mockResolvedValue(rowWithSecrets());
  });

  it.each(EVERY_PLANTED_SECRET)('does not return %s', async (_name, secret) => {
    const res = await call(controller.updateConfiguration, {
      params: { id: 'quickbooks' },
      body: { configuration: { apiKey: API_KEY }, updatedBy: 'a1' },
    });
    expect(bodyOf(res)).not.toContain(secret);
  });

  it('preserves a 404 for a row that is not installed', async () => {
    // The sanitiser must pass a missing row straight through rather than
    // turning it into an empty object the handler would treat as found.
    service.updateConfiguration.mockResolvedValue(null);
    const res = await call(controller.updateConfiguration, {
      params: { id: 'nope' },
      body: { configuration: {} },
    });
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('#1951 it is an ALLOWLIST, not a denylist', () => {
  it('drops an unknown secret-bearing field nobody thought to exclude', async () => {
    // The case that distinguishes the two designs. A denylist naming
    // webhookSecret/encryptedSecrets passes every test above and leaks this.
    const FUTURE_SECRET = 'PLANTED_private_key_added_to_the_model_later';
    service.installIntegration.mockResolvedValue(
      rowWithSecrets({ providerPrivateKey: FUTURE_SECRET })
    );

    const res = await call(controller.installIntegration, {
      params: { id: 'quickbooks' },
      body: { configuration: {} },
    });

    expect(bodyOf(res)).not.toContain(FUTURE_SECRET);
    expect(res.json.mock.calls[0][0].data.providerPrivateKey).toBeUndefined();
  });

  it('masks a configuration key spelled in a way the old rule missed', async () => {
    // The read path checked key/secret/password only. #1951 widened it to
    // token/credential, so an `accessToken` is no longer returned in full.
    service.installIntegration.mockResolvedValue(rowWithSecrets());
    const res = await call(controller.installIntegration, {
      params: { id: 'quickbooks' },
      body: { configuration: {} },
    });
    const { configuration } = res.json.mock.calls[0][0].data;
    expect(configuration.accessToken).not.toBe(OAUTH_TOKEN);
    expect(configuration.accessToken).toMatch(/^\*\*\*/);
  });

  it('leaves non-secret configuration values readable', async () => {
    // Masking everything would be safe and useless — the install UI shows
    // which fields are populated, so this must stay a mask and not a drop.
    service.installIntegration.mockResolvedValue(rowWithSecrets());
    const res = await call(controller.installIntegration, {
      params: { id: 'quickbooks' },
      body: { configuration: {} },
    });
    const { configuration } = res.json.mock.calls[0][0].data;
    expect(configuration.realmId).toBe('123456789');
    expect(configuration.environment).toBe('production');
  });

  it('masks to a last-four hint rather than a bare boolean', async () => {
    service.installIntegration.mockResolvedValue(rowWithSecrets());
    const res = await call(controller.installIntegration, {
      params: { id: 'quickbooks' },
      body: { configuration: {} },
    });
    const { configuration } = res.json.mock.calls[0][0].data;
    expect(configuration.apiKey).toBe(`***${API_KEY.slice(-4)}`);
    // ...and a last-four hint of a long secret is not the secret.
    expect(configuration.apiKey.length).toBeLessThan(10);
  });

  it('renders an empty secret as empty rather than "***undefined"', async () => {
    service.installIntegration.mockResolvedValue(
      rowWithSecrets({ configuration: { apiKey: '', realmId: '1' } })
    );
    const res = await call(controller.installIntegration, {
      params: { id: 'quickbooks' },
      body: { configuration: {} },
    });
    expect(res.json.mock.calls[0][0].data.configuration.apiKey).toBe('');
  });
});

describe('#1951 the sanitiser is defined once', () => {
  const fs = require('fs');
  const path = require('path');

  it('the controller has one masking rule, not one per handler', () => {
    // A second copy of a masker is how two drift — the #1938/#1917/#984 shape,
    // and the reason the read path and the write paths diverged in the first
    // place. Asserted structurally so a future handler cannot add a third.
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../controllers/integrationMarketplaceController.js'),
      'utf8'
    );
    // Exactly one definition of each helper.
    expect(src.match(/function maskConfiguration\(/g)).toHaveLength(1);
    expect(src.match(/function sanitizeInstalledIntegration\(/g)).toHaveLength(1);
    // And the inline masking loop the read path used is gone, replaced by a
    // call to the shared helper.
    expect(src).not.toMatch(/const maskedConfig = \{\};/);
  });

  it('every InstalledIntegration response goes through the sanitiser', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../controllers/integrationMarketplaceController.js'),
      'utf8'
    );
    // No handler may return one of these bindings raw. Named explicitly rather
    // than regexed loosely, so a new raw return has to be added deliberately.
    for (const raw of [
      'data: installedIntegrations\n',
      'data: installedIntegration,\n',
    ]) {
      expect(src).not.toContain(raw);
    }
  });
});
