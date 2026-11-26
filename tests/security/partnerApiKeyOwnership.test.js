/**
 * Issue #1095: partnerApiController/partnerApiService have no company-ownership
 * enforcement anywhere. The controller has zero `req.user` references, and
 * every by-apiKeyId function in the service does a bare
 * `findOne('ApiKey', { apiKeyId })` and then reads or mutates.
 *
 * ENFORCEMENT LIVES IN THE SERVICE, PER THE ISSUE'S HANDOFF
 *
 * All six by-id service functions take only the id, so a controller-only guard
 * would leave every other caller open — #973's lesson, where a controller was
 * guarded, the issue closed, and it was correctly reopened. The company is
 * therefore a parameter on the service functions, and these tests exercise
 * BOTH layers: the service directly, and the controller through it.
 *
 * refreshApiKey is the sharpest of them. It mutates `secretHash` and RETURNS
 * THE NEW PLAINTEXT SECRET, so an unguarded call hands the caller a working
 * credential for another tenant's partner integration. That is credential
 * issuance, not a data read — which is why its tests assert on the returned
 * secret and on the write separately.
 *
 * updateApiKey is the second: `permissions` is in its allowed-updates list with
 * no validation, so an unguarded call can widen another company's key — a `*`
 * wildcard, for instance.
 *
 * THE companyId: null QUESTION, DECIDED EXPLICITLY (handoff point 3)
 *
 * The handoff correctly warns this is not inferable and goes both ways: on
 * `valuationPartner` a null company means "platform-wide, visible to all", so
 * #970's deny-on-null would HIDE real rows. Here it is the opposite, and the
 * model settles it rather than a judgement call — models/ApiKey.js:24 declares
 *
 *     companyId: { type: 'string', required: true }
 *
 * and generateApiKey is the only writer, with the controller refusing a request
 * that omits companyId. So an ApiKey row without a company is corrupt data, not
 * a deliberate global: DENY is correct, and these tests pin it.
 *
 * NO ROUTE IS ADDED. The handoff's ordering caveat is that the gaps are all in
 * the service, so adding a router would take every gap live in one commit.
 * Service first, route not at all — whether these endpoints should exist is the
 * #1020 question.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter');

const databaseAdapter = require('../../services/databaseAdapter');
const service = require('../../services/partnerApiService');
const controller = require('../../controllers/partnerApiController');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';
const KEY_ID = 'APIK-A1B2C3D4';

const admin = { userId: 'u-admin', role: 'admin', companyId: OWN };
const platform = { userId: 'u-super', role: 'super_admin', companyId: OWN };
const scopeless = { userId: 'u-nos', role: 'admin', companyId: null };

const keyRow = (overrides = {}) => ({
  _id: 'row-1',
  row_id: 'row-1',
  apiKeyId: KEY_ID,
  partnerId: 'partner-1',
  companyId: VICTIM,
  name: 'victim integration',
  status: 'active',
  permissions: ['read:cap-table'],
  secretHash: 'old-hash',
  usageCount: 42,
  usageHistory: [{ at: '2026-01-01', path: '/v1/cap-table' }],
  ...overrides,
});

function build(user, { params = {}, body = {}, query = {} } = {}) {
  const req = { user, params, body, query };
  const res = {
    statusCode: null,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

function expectNoWrite() {
  expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  expect(databaseAdapter.delete).not.toHaveBeenCalled();
  expect(databaseAdapter.create).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  // findByIdAndUpdate really returns ZeroDB's count object, not the document —
  // handoff point 2. Mocking it faithfully is what lets the "misleading return"
  // assertion below be meaningful rather than an artifact of a friendly mock.
  databaseAdapter.findByIdAndUpdate = jest.fn().mockResolvedValue({ modified_count: 1 });
  databaseAdapter.findByIdAndDelete = jest.fn().mockResolvedValue({ deleted_count: 1 });
  databaseAdapter.delete = jest.fn().mockResolvedValue({ deleted_count: 1 });
  databaseAdapter.create = jest.fn().mockResolvedValue({ apiKeyId: 'APIK-NEW00001' });
  databaseAdapter.findOne = jest.fn().mockResolvedValue(keyRow());
  databaseAdapter.find = jest.fn().mockResolvedValue([keyRow()]);
});

describe('#1095 service: by-id functions refuse another company (the real boundary)', () => {
  const mutators = [
    ['revokeApiKey', (id, co) => service.revokeApiKey(id, co)],
    ['refreshApiKey', (id, co) => service.refreshApiKey(id, co)],
    ['suspendApiKey', (id, co) => service.suspendApiKey(id, 'because', { expectedCompanyId: co })],
    ['reactivateApiKey', (id, co) => service.reactivateApiKey(id, co)],
    ['deleteApiKey', (id, co) => service.deleteApiKey(id, co)],
  ];

  describe.each(mutators)('%s', (name, call) => {
    it('does not mutate a key owned by another company', async () => {
      // reactivateApiKey needs a suspended key to get past its own precondition.
      databaseAdapter.findOne.mockResolvedValue(
        keyRow({ status: name === 'reactivateApiKey' ? 'suspended' : 'active' })
      );

      const result = await call(KEY_ID, OWN);

      expect(result.success).toBe(false);
      expectNoWrite();
    });

    it('acts on a key the company owns', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        keyRow({ companyId: OWN, status: name === 'reactivateApiKey' ? 'suspended' : 'active' })
      );

      const result = await call(KEY_ID, OWN);

      expect(result.success).toBe(true);
    });

    it('with no expected company, keeps platform-wide behaviour', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        keyRow({ status: name === 'reactivateApiKey' ? 'suspended' : 'active' })
      );

      const result = await call(KEY_ID, null);

      expect(result.success).toBe(true);
    });

    it('refuses a key with no companyId at all (ApiKey declares it required)', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        keyRow({ companyId: undefined, status: name === 'reactivateApiKey' ? 'suspended' : 'active' })
      );

      const result = await call(KEY_ID, OWN);

      expect(result.success).toBe(false);
      expectNoWrite();
    });

    it('reports not-found rather than a distinguishable refusal', async () => {
      // apiKeyIds are enumerable (APIK- + 8 hex), so "yours but denied" and
      // "does not exist" must read the same from outside.
      databaseAdapter.findOne.mockResolvedValue(keyRow());
      const denied = await call(KEY_ID, OWN);

      databaseAdapter.findOne.mockResolvedValue(null);
      const absent = await call('APIK-NOPE1234', OWN);

      expect(denied.error).toBe(absent.error);
    });
  });

  it('getApiKeyById does not return another company\'s key', async () => {
    const found = await service.getApiKeyById(KEY_ID, OWN);
    expect(found).toBeNull();
  });

  it('getApiKeyById returns the company\'s own key', async () => {
    databaseAdapter.findOne.mockResolvedValue(keyRow({ companyId: OWN }));
    const found = await service.getApiKeyById(KEY_ID, OWN);
    expect(found).not.toBeNull();
  });

  it('getApiKeyUsage does not leak another company\'s usage history', async () => {
    const usage = await service.getApiKeyUsage(KEY_ID, OWN);
    expect(usage.usageHistory).toBeUndefined();
    expect(usage.error).toBeTruthy();
  });

  it('updateApiKey cannot widen another company\'s permissions', async () => {
    const updated = await service.updateApiKey(KEY_ID, { permissions: ['*'] }, OWN);

    expect(updated).toBeNull();
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('updateApiKey still applies a legitimate update', async () => {
    databaseAdapter.findOne.mockResolvedValue(keyRow({ companyId: OWN }));

    await service.updateApiKey(KEY_ID, { name: 'renamed' }, OWN);

    const update = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
    expect(update.name).toBe('renamed');
  });

  it('updateApiKey never writes companyId, even for an owned key', async () => {
    databaseAdapter.findOne.mockResolvedValue(keyRow({ companyId: OWN }));

    await service.updateApiKey(KEY_ID, { name: 'x', companyId: VICTIM }, OWN);

    const update = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
    expect(update.companyId).toBeUndefined();
  });
});

describe('#1095 refreshApiKey is credential issuance, not a read', () => {
  it('does not return a new secret for another company\'s key', async () => {
    const result = await service.refreshApiKey(KEY_ID, OWN);

    // The two halves are separate failures: handing over a working credential,
    // and rotating the victim's secret out from under their integration.
    expect(result.newSecret).toBeUndefined();
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('does not rotate the victim\'s secretHash', async () => {
    await service.refreshApiKey(KEY_ID, OWN);

    for (const call of databaseAdapter.findByIdAndUpdate.mock.calls) {
      expect(call[2].secretHash).toBeUndefined();
    }
  });

  it('still issues a new secret for the company\'s own key', async () => {
    databaseAdapter.findOne.mockResolvedValue(keyRow({ companyId: OWN }));

    const result = await service.refreshApiKey(KEY_ID, OWN);

    expect(result.success).toBe(true);
    expect(result.newSecret).toMatch(/^ocs_/);
    expect(databaseAdapter.findByIdAndUpdate.mock.calls[0][2].secretHash).toBeTruthy();
  });
});

describe('#1095 controller: by-id handlers scope to the caller', () => {
  const handlers = [
    ['getApiKeyById', {}],
    ['updateApiKey', { name: 'renamed', permissions: ['*'] }],
    ['deleteApiKey', {}],
    ['revokeApiKey', {}],
    ['refreshApiKey', {}],
    ['getApiKeyUsage', {}],
    ['suspendApiKey', { reason: 'r' }],
    ['reactivateApiKey', {}],
  ];

  describe.each(handlers)('%s', (handler, body) => {
    it('refuses another company\'s key, and writes nothing', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        keyRow({ status: handler === 'reactivateApiKey' ? 'suspended' : 'active' })
      );
      const { req, res } = build(admin, { params: { id: KEY_ID }, body });

      await controller[handler](req, res);

      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expectNoWrite();
    });

    it('allows the owning company', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        keyRow({ companyId: OWN, status: handler === 'reactivateApiKey' ? 'suspended' : 'active' })
      );
      const { req, res } = build(admin, { params: { id: KEY_ID }, body });

      await controller[handler](req, res);

      expect(res.statusCode).toBeLessThan(400);
    });

    it('lets a platform role act across companies', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        keyRow({ status: handler === 'reactivateApiKey' ? 'suspended' : 'active' })
      );
      const { req, res } = build(platform, { params: { id: KEY_ID }, body });

      await controller[handler](req, res);

      expect(res.statusCode).toBeLessThan(400);
    });

    it('refuses a scopeless caller', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        keyRow({ status: handler === 'reactivateApiKey' ? 'suspended' : 'active' })
      );
      const { req, res } = build(scopeless, { params: { id: KEY_ID }, body });

      await controller[handler](req, res);

      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expectNoWrite();
    });
  });

  it('refreshApiKey does not put another company\'s new secret in the response', async () => {
    const { req, res } = build(admin, { params: { id: KEY_ID } });

    await controller.refreshApiKey(req, res);

    expect(JSON.stringify(res.payload || {})).not.toMatch(/ocs_/);
  });
});

describe('#1095 controller: create and list do not take tenancy from the client', () => {
  it('createApiKey pins companyId to the caller, ignoring the body', async () => {
    const { req, res } = build(admin, {
      body: { partnerId: 'p1', companyId: VICTIM, name: 'mine' },
    });

    await controller.createApiKey(req, res);

    expect(res.statusCode).toBe(201);
    const created = databaseAdapter.create.mock.calls[0][1];
    expect(created.companyId).toBe(OWN);
  });

  it('createApiKey refuses a scopeless caller rather than letting the body choose', async () => {
    const { req, res } = build(scopeless, {
      body: { partnerId: 'p1', companyId: VICTIM, name: 'mine' },
    });

    await controller.createApiKey(req, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('createApiKey lets a platform role name a company', async () => {
    const { req, res } = build(platform, {
      body: { partnerId: 'p1', companyId: VICTIM, name: 'theirs' },
    });

    await controller.createApiKey(req, res);

    expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(VICTIM);
  });

  it('createApiKey still validates its other required fields', async () => {
    const { req, res } = build(admin, { body: { name: 'no partner' } });

    await controller.createApiKey(req, res);

    expect(res.statusCode).toBe(400);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('getApiKeys does not list another company\'s keys for a partner', async () => {
    // The store honours the filter it is given, so an unscoped query returns
    // every tenant's rows exactly as the real store would.
    databaseAdapter.find.mockImplementation(async (_m, filter) => {
      const all = [keyRow({ companyId: OWN }), keyRow({ companyId: VICTIM })];
      return all.filter(r => Object.entries(filter || {}).every(([k, v]) => v === undefined || r[k] === v));
    });

    const { req, res } = build(admin, { query: { partnerId: 'partner-1' } });

    await controller.getApiKeys(req, res);

    expect(res.statusCode).toBe(200);
    for (const k of res.payload) {
      expect(k.companyId).toBe(OWN);
    }
  });

  it('getApiKeys scopes the query itself, not just the response', async () => {
    const { req, res } = build(admin, { query: { partnerId: 'partner-1' } });

    await controller.getApiKeys(req, res);

    const filter = databaseAdapter.find.mock.calls[0][1];
    expect(filter.companyId).toBe(OWN);
  });

  it('getApiKeys never returns a secretHash or keyHash', async () => {
    databaseAdapter.find.mockResolvedValue([keyRow({ companyId: OWN })]);
    const { req, res } = build(admin, { query: { partnerId: 'partner-1' } });

    await controller.getApiKeys(req, res);

    expect(JSON.stringify(res.payload)).not.toMatch(/secretHash|keyHash/);
  });
});

describe('#1095 exact-match id resolution (#979 substring class)', () => {
  it('does not act on a key whose apiKeyId merely contains the requested one', async () => {
    // apiKeyId is `APIK-${uuid.slice(0,8).toUpperCase()}` — the short
    // business-id shape ZeroDB's substring matching collides on.
    const nearMiss = keyRow({ apiKeyId: `${KEY_ID}E5`, companyId: OWN });
    databaseAdapter.findOne.mockResolvedValue(nearMiss);
    databaseAdapter.find.mockResolvedValue([nearMiss]);

    const result = await service.revokeApiKey(KEY_ID, OWN);

    expect(result.success).toBe(false);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('finds the exact match when it is not first in the result set', async () => {
    const nearMiss = keyRow({ apiKeyId: `${KEY_ID}E5`, companyId: VICTIM });
    const exact = keyRow({ companyId: OWN });
    databaseAdapter.findOne.mockResolvedValue(nearMiss);
    databaseAdapter.find.mockResolvedValue([nearMiss, exact]);

    const result = await service.revokeApiKey(KEY_ID, OWN);

    expect(result.success).toBe(true);
  });
});

describe('#1095 handoff point 2 — the adapter mutator return is a count, not a document', () => {
  it('findByIdAndUpdate resolves to a count object, so an `if (!x)` guard would be dead code', async () => {
    const out = await databaseAdapter.findByIdAndUpdate('ApiKey', 'row-1', { a: 1 }, {});
    expect(out).toEqual({ modified_count: 1 });
    // Truthy even when nothing matched — which is why success is asserted from
    // the pre-fetch, never from this return value.
    expect(Boolean({ modified_count: 0 })).toBe(true);
  });

  it('updateApiKey returns the merged key rather than the adapter count object', async () => {
    databaseAdapter.findOne.mockResolvedValue(keyRow({ companyId: OWN }));

    const updated = await service.updateApiKey(KEY_ID, { name: 'renamed' }, OWN);

    // Previously this returned findByIdAndUpdate's result — a count object
    // presented to the caller as "the updated API key".
    expect(updated.modified_count).toBeUndefined();
    expect(updated.apiKeyId).toBe(KEY_ID);
    expect(updated.name).toBe('renamed');
  });

  it('updateApiKey does not leak secretHash back to the caller', async () => {
    databaseAdapter.findOne.mockResolvedValue(keyRow({ companyId: OWN }));

    const updated = await service.updateApiKey(KEY_ID, { name: 'renamed' }, OWN);

    expect(updated.secretHash).toBeUndefined();
  });
});

describe('#1095 still unmounted — the ordering caveat is respected', () => {
  it('no route file mounts partnerApiController', () => {
    const { execSync } = require('child_process');
    const path = require('path');
    const repoRoot = path.resolve(__dirname, '../..');
    const hits = execSync(
      `grep -rln "partnerApiController" ${repoRoot}/routes ${repoRoot}/app.js || true`,
      { encoding: 'utf8' }
    ).trim();
    // The gaps were all in the service, so adding a router would have taken
    // every one live in a single commit. The fix lands first, deliberately
    // without a route: whether these endpoints should exist at all is #1020's
    // question, not this issue's.
    expect(hits).toBe('');
  });
});
