'use strict';

/**
 * Issue #1063 — webhookController's by-ID handlers had no company-ownership
 * check.
 *
 * The list and create paths were scoped by #950/#988, but every by-ID handler
 * fetched by `req.params.id` and acted on the result with no comparison against
 * the caller — `req.user` appeared nowhere in a tenancy comparison below
 * getWebhooks.
 *
 * WHY THIS IS WORSE THAN A TYPICAL BY-ID IDOR. A webhook is an OUTBOUND
 * DELIVERY TARGET, so the write paths are not data corruption, they are
 * redirection of another tenant's event stream:
 *
 *   - updateWebhook repoints a victim's `url` at an attacker endpoint, after
 *     which that tenant's cap-table events are delivered to the attacker
 *     continuously with no further access needed — a durable exfiltration
 *     channel established by ONE request.
 *   - regenerateSecret RETURNS the new secret and invalidates the old one, so
 *     it breaks the victim's signature verification AND hands the caller the
 *     key to forge deliveries to them.
 *   - pause/delete silently stop a tenant's integrations.
 *   - trigger/test cause a real outbound HTTP request to the victim's endpoint.
 *
 * Refusal assertions therefore check that the SERVICE WAS NEVER CALLED, not
 * merely that a 404 came back: a 404 returned after updateWebhook has already
 * rewritten the url would leave the exfiltration channel in place.
 *
 * Three problems beyond the ten handlers the report listed:
 *
 *   1. retryFailedDeliveries takes no id and called the service with NO company
 *      scope at all, so one request retried EVERY tenant's failed deliveries
 *      platform-wide — each retry a real outbound request to that tenant's
 *      endpoint. Its route carries only a rate limiter, no hasRole gate.
 *   2. /trigger, /test and /retry-failed have NO role gate on the route either
 *      (only `webhookTriggerRateLimit`), so they are reachable by every
 *      authenticated role including investor/client/employee — unlike their
 *      siblings, which are gated to five roles.
 *   3. Ownership lived only in the controller. The service methods are plain
 *      exported functions anything in-process can reach, which is exactly how
 *      #1068's controller-level fix got bypassed, so they now enforce it too.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  create: jest.fn(),
  delete: jest.fn(),
}));
jest.mock('../../services/webhookService', () => ({
  registerWebhook: jest.fn(),
  updateWebhook: jest.fn(),
  deleteWebhook: jest.fn(),
  pauseWebhook: jest.fn(),
  resumeWebhook: jest.fn(),
  regenerateSecret: jest.fn(),
  triggerWebhook: jest.fn(),
  getDeliveryHistory: jest.fn(),
  retryFailedDeliveries: jest.fn(),
  verifyWebhookSignature: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const webhookService = require('../../services/webhookService');
const controller = require('../../controllers/webhookController');

const OWN_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

const VICTIM_WEBHOOK = {
  _id: 'row-victim',
  webhookId: 'wh-victim',
  companyId: VICTIM_CO,
  name: 'SpaceTime production events',
  url: 'https://hooks.spacetime.example/captable',
  secret: 'VICTIM_SIGNING_SECRET',
  status: 'active',
  failureCount: 0,
};

const OWN_WEBHOOK = {
  _id: 'row-own',
  webhookId: 'wh-own',
  companyId: OWN_CO,
  name: 'Our events',
  url: 'https://hooks.ainative.example/captable',
  secret: 'OWN_SECRET',
  status: 'active',
  failureCount: 0,
};

const ORPHAN_WEBHOOK = { _id: 'row-orphan', webhookId: 'wh-orphan', url: 'https://x.example', status: 'active' };

const FOUNDER = { userId: 'u-f', role: 'founder', companyId: OWN_CO };
const MANAGER = { userId: 'u-m', role: 'manager', companyId: OWN_CO };
const SERVICE_PROVIDER = { userId: 'u-s', role: 'service_provider', companyId: OWN_CO };
const ADMIN = { userId: 'u-a', role: 'admin', companyId: OWN_CO };
// The route for /trigger, /test and /retry-failed has NO hasRole gate.
const INVESTOR = { userId: 'u-i', role: 'investor', companyId: OWN_CO };
const SUPER_ADMIN = { userId: 'u-sa', role: 'super_admin', companyId: OWN_CO };
const SCOPELESS = { userId: 'u-n', role: 'admin', companyId: null };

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

/** No service mutation or delivery may occur on a refusal. */
const expectNoServiceAction = () => {
  expect(webhookService.updateWebhook).not.toHaveBeenCalled();
  expect(webhookService.deleteWebhook).not.toHaveBeenCalled();
  expect(webhookService.pauseWebhook).not.toHaveBeenCalled();
  expect(webhookService.resumeWebhook).not.toHaveBeenCalled();
  expect(webhookService.regenerateSecret).not.toHaveBeenCalled();
  expect(webhookService.triggerWebhook).not.toHaveBeenCalled();
  expect(webhookService.getDeliveryHistory).not.toHaveBeenCalled();
};

const expectNoVictimLeak = (res) => {
  const s = JSON.stringify(res.body ?? '');
  expect(s).not.toContain('hooks.spacetime.example');
  expect(s).not.toContain('VICTIM_SIGNING_SECRET');
  expect(s).not.toContain('wh-victim');
};

/** Every by-ID handler, with a body that would otherwise reach the action. */
const BY_ID_HANDLERS = [
  ['getWebhookById', {}],
  ['updateWebhook', { url: 'https://attacker.example/collect' }],
  ['deleteWebhook', {}],
  ['triggerWebhook', { eventType: 'stakeholder.created' }],
  ['getDeliveryHistory', {}],
  ['pauseWebhook', {}],
  ['resumeWebhook', {}],
  ['regenerateSecret', {}],
  ['testWebhook', {}],
  ['getWebhookStatistics', {}],
];

beforeEach(() => {
  jest.resetAllMocks();
});

describe('Issue #1063 — webhook by-ID company ownership', () => {
  describe('every by-ID handler refuses a foreign webhook', () => {
    beforeEach(() => {
      databaseAdapter.findById.mockResolvedValue(VICTIM_WEBHOOK);
      databaseAdapter.find.mockResolvedValue([]);
    });

    it.each(BY_ID_HANDLERS)('%s refuses and takes no action', async (handler, body) => {
      const res = await call(handler, FOUNDER, { params: { id: 'row-victim' }, body });

      expect(res.statusCode).toBe(404);
      expectNoServiceAction();
      expectNoVictimLeak(res);
    });

    it.each([
      ['founder', FOUNDER],
      ['manager', MANAGER],
      ['service_provider', SERVICE_PROVIDER],
      ['admin', ADMIN],
    ])('refuses %s — the route gate is a role list, not a tenancy check', async (_l, user) => {
      // admin included because post-#1007/#1008 it is company-scoped.
      const res = await call('getWebhookById', user, { params: { id: 'row-victim' } });

      expect(res.statusCode).toBe(404);
    });

    it('refuses a scopeless caller rather than matching null against null', async () => {
      const res = await call('updateWebhook', SCOPELESS, {
        params: { id: 'row-victim' },
        body: { url: 'https://attacker.example' },
      });

      expect(res.statusCode).toBe(404);
      expectNoServiceAction();
    });

    it('refuses an untenanted webhook (#970) — not public just because unattributable', async () => {
      databaseAdapter.findById.mockResolvedValue(ORPHAN_WEBHOOK);

      const res = await call('updateWebhook', FOUNDER, {
        params: { id: 'row-orphan' },
        body: { url: 'https://attacker.example' },
      });

      expect(res.statusCode).toBe(404);
      expectNoServiceAction();
    });

    it('keeps super_admin platform reach', async () => {
      const res = await call('getWebhookById', SUPER_ADMIN, { params: { id: 'row-victim' } });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('the sharpest primitives, asserted individually', () => {
    beforeEach(() => {
      databaseAdapter.findById.mockResolvedValue(VICTIM_WEBHOOK);
    });

    it('cannot repoint a victim\'s delivery url at an attacker endpoint', async () => {
      // One request would otherwise establish a durable exfiltration channel:
      // the victim's cap-table events keep arriving at the attacker's URL.
      const res = await call('updateWebhook', FOUNDER, {
        params: { id: 'row-victim' },
        body: { url: 'https://attacker.example/collect' },
      });

      expect(res.statusCode).toBe(404);
      expect(webhookService.updateWebhook).not.toHaveBeenCalled();
    });

    it('cannot rotate a victim\'s signing secret', async () => {
      // regenerateSecret RETURNS the new secret and invalidates the old one, so
      // this both breaks the victim's verification and hands over the key.
      const res = await call('regenerateSecret', FOUNDER, { params: { id: 'row-victim' } });

      expect(res.statusCode).toBe(404);
      expect(webhookService.regenerateSecret).not.toHaveBeenCalled();
      expect(JSON.stringify(res.body)).not.toContain('SECRET');
    });

    it('cannot send a real outbound request to a victim\'s endpoint via trigger', async () => {
      // The /trigger route has NO hasRole gate — only a rate limiter — so this
      // is reachable by the lowest-privilege authenticated roles.
      const res = await call('triggerWebhook', INVESTOR, {
        params: { id: 'row-victim' },
        body: { eventType: 'stakeholder.created' },
      });

      expect(res.statusCode).toBe(404);
      expect(webhookService.triggerWebhook).not.toHaveBeenCalled();
    });

    it('cannot send a real outbound request to a victim\'s endpoint via test', async () => {
      const res = await call('testWebhook', INVESTOR, { params: { id: 'row-victim' } });

      expect(res.statusCode).toBe(404);
      expect(webhookService.triggerWebhook).not.toHaveBeenCalled();
    });

    it('refuses trigger BEFORE the paused/failed status branches', async () => {
      // Those branches return 400 with distinct messages, so running them first
      // would disclose a foreign webhook's operational state to a refused
      // caller.
      databaseAdapter.findById.mockResolvedValue({ ...VICTIM_WEBHOOK, status: 'paused' });

      const res = await call('triggerWebhook', FOUNDER, {
        params: { id: 'row-victim' },
        body: { eventType: 'x' },
      });

      expect(res.statusCode).toBe(404);
      expect(res.body.message).not.toMatch(/paused/i);
    });

    it('does not leak the secret even on an AUTHORIZED read', async () => {
      databaseAdapter.findById.mockResolvedValue(OWN_WEBHOOK);

      const res = await call('getWebhookById', FOUNDER, { params: { id: 'row-own' } });

      expect(res.statusCode).toBe(200);
      expect(res.body).not.toHaveProperty('secret');
    });
  });

  describe('retryFailedDeliveries — not in the filed list, and the broadest gap', () => {
    it('refuses a caller with no company scope rather than retrying everything', async () => {
      const res = await call('retryFailedDeliveries', { userId: 'x', role: 'founder', companyId: null }, {});

      expect(res.statusCode).toBe(403);
      expect(webhookService.retryFailedDeliveries).not.toHaveBeenCalled();
    });

    it('passes the caller\'s own company to the service', async () => {
      webhookService.retryFailedDeliveries.mockResolvedValue({ retried: 0 });

      await call('retryFailedDeliveries', FOUNDER, {});

      expect(webhookService.retryFailedDeliveries).toHaveBeenCalledWith(OWN_CO);
    });

    it('ignores a client-supplied companyId naming another tenant', async () => {
      webhookService.retryFailedDeliveries.mockResolvedValue({ retried: 0 });

      await call('retryFailedDeliveries', FOUNDER, { query: { companyId: VICTIM_CO } });

      expect(webhookService.retryFailedDeliveries).toHaveBeenCalledWith(OWN_CO);
    });

    it('lets a platform operator run it platform-wide', async () => {
      // The legitimate operational use: omitting companyId keeps the
      // scheduled/operator behaviour.
      webhookService.retryFailedDeliveries.mockResolvedValue({ retried: 3 });

      const res = await call('retryFailedDeliveries', { userId: 'sa', role: 'super_admin', companyId: null }, {});

      expect(res.statusCode).toBe(200);
      expect(webhookService.retryFailedDeliveries).toHaveBeenCalledWith(null);
    });
  });

  describe('legitimate access must survive', () => {
    beforeEach(() => {
      databaseAdapter.findById.mockResolvedValue(OWN_WEBHOOK);
      databaseAdapter.find.mockResolvedValue([]);
      webhookService.updateWebhook.mockResolvedValue({ ...OWN_WEBHOOK, url: 'https://new.example' });
      webhookService.deleteWebhook.mockResolvedValue(OWN_WEBHOOK);
      webhookService.pauseWebhook.mockResolvedValue({ ...OWN_WEBHOOK, status: 'paused' });
      webhookService.resumeWebhook.mockResolvedValue(OWN_WEBHOOK);
      webhookService.regenerateSecret.mockResolvedValue({ ...OWN_WEBHOOK, secret: 'NEW' });
      webhookService.triggerWebhook.mockResolvedValue({ delivered: 1 });
      webhookService.getDeliveryHistory.mockResolvedValue([]);
    });

    it.each(BY_ID_HANDLERS)('%s serves the caller its OWN webhook', async (handler, body) => {
      const res = await call(handler, FOUNDER, { params: { id: 'row-own' }, body });

      expect(res.statusCode).not.toBe(404);
      expect(res.statusCode).not.toBe(403);
    });

    it('passes the resolved companyId down to the service as a second layer', async () => {
      // #1060/#1068: an ownership check that lives only in the controller is one
      // careless new caller away from being bypassed.
      await call('updateWebhook', FOUNDER, { params: { id: 'row-own' }, body: { url: 'https://new.example' } });

      expect(webhookService.updateWebhook).toHaveBeenCalledWith(
        'row-own',
        expect.objectContaining({ url: 'https://new.example' }),
        OWN_CO
      );
    });

    it('strips companyId from an update so tenancy cannot be re-pointed', async () => {
      await call('updateWebhook', FOUNDER, {
        params: { id: 'row-own' },
        body: { url: 'https://new.example', companyId: VICTIM_CO },
      });

      const updates = webhookService.updateWebhook.mock.calls[0][1];
      expect(updates).not.toHaveProperty('companyId');
    });

    it('still rejects a trigger with no eventType', async () => {
      const res = await call('triggerWebhook', FOUNDER, { params: { id: 'row-own' }, body: {} });

      expect(res.statusCode).toBe(400);
      expect(webhookService.triggerWebhook).not.toHaveBeenCalled();
    });
  });

  describe('the victim tenant is unaffected in its own right', () => {
    it('can still read the webhook the attacker was refused', async () => {
      databaseAdapter.findById.mockResolvedValue(VICTIM_WEBHOOK);

      const res = await call('getWebhookById',
        { userId: 'v', role: 'founder', companyId: VICTIM_CO }, { params: { id: 'row-victim' } });

      expect(res.statusCode).toBe(200);
      expect(res.body.name).toBe('SpaceTime production events');
      expect(res.body).not.toHaveProperty('secret');
    });
  });
});

describe('Issue #1063 — webhookService enforces tenancy itself (#1060/#1068)', () => {
  // The service is tested against the REAL implementation, because the point is
  // that the second layer exists there and not only in the controller.
  let realService;

  beforeEach(() => {
    jest.resetModules();
    jest.resetAllMocks();
    jest.doMock('../../services/databaseAdapter', () => databaseAdapter);
    realService = jest.requireActual('../../services/webhookService');
  });

  it.each([
    ['updateWebhook', (s) => s.updateWebhook('row-victim', { name: 'x' }, OWN_CO)],
    ['deleteWebhook', (s) => s.deleteWebhook('row-victim', OWN_CO)],
    ['pauseWebhook', (s) => s.pauseWebhook('row-victim', OWN_CO)],
    ['resumeWebhook', (s) => s.resumeWebhook('row-victim', OWN_CO)],
    ['regenerateSecret', (s) => s.regenerateSecret('row-victim', OWN_CO)],
  ])('%s refuses a company mismatch and does not write', async (_name, invoke) => {
    databaseAdapter.findById.mockResolvedValue(VICTIM_WEBHOOK);

    const result = await invoke(realService);

    expect(result).toBeNull();
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('proceeds when the company matches', async () => {
    databaseAdapter.findById.mockResolvedValue(OWN_WEBHOOK);
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(OWN_WEBHOOK);

    const result = await realService.pauseWebhook('row-own', OWN_CO);

    expect(result).not.toBeNull();
    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('proceeds when no expectedCompanyId is supplied (internal callers)', async () => {
    // Optional by design so existing internal callers keep working; enforced
    // only when supplied.
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(OWN_WEBHOOK);

    const result = await realService.pauseWebhook('row-own');

    expect(result).not.toBeNull();
  });

  it('scopes retryFailedDeliveries by resolving the company\'s WEBHOOK IDS', async () => {
    // The trap this avoids: WebhookDelivery rows carry NO companyId — the
    // create calls in _deliverWebhook record only webhookId — so filtering
    // deliveries on `{ companyId }` would have matched zero rows and silently
    // turned retries into a no-op for every tenant. That would have looked
    // like a clean fix while breaking the feature.
    const deliveries = [
      { deliveryId: 'd1', webhookId: 'wh-own', status: 'failed' },
      { deliveryId: 'd2', webhookId: 'wh-victim', status: 'failed' },
    ];
    databaseAdapter.find.mockImplementation((table, query) => {
      if (table === 'WebhookDelivery') return Promise.resolve(deliveries);
      if (table === 'Webhook' && query?.companyId === OWN_CO) return Promise.resolve([OWN_WEBHOOK]);
      return Promise.resolve([]);
    });

    await realService.retryFailedDeliveries(OWN_CO);

    // The delivery query must NOT have carried a companyId.
    const deliveryQuery = databaseAdapter.find.mock.calls
      .find(c => c[0] === 'WebhookDelivery')[1];
    expect(deliveryQuery).not.toHaveProperty('companyId');
    // And the company's webhooks must have been resolved to scope by id.
    expect(databaseAdapter.find).toHaveBeenCalledWith('Webhook', { companyId: OWN_CO });
  });

  it('excludes a sibling tenant whose companyId has the caller\'s as a prefix (#979)', async () => {
    // ZeroDB substring-matches JSON fields on reads with no exact-match
    // post-filter in queryTable, so a Webhook query for 'ainative-studio' also
    // returns 'ainative-studio-team' — a real sibling tenant here. Its
    // webhookId must not end up in the retry set.
    databaseAdapter.find.mockImplementation((table) => {
      if (table === 'WebhookDelivery') {
        return Promise.resolve([{ deliveryId: 'd3', webhookId: 'wh-sibling', status: 'failed' }]);
      }
      return Promise.resolve([
        OWN_WEBHOOK,
        { _id: 'row-sib', webhookId: 'wh-sibling', companyId: 'ainative-studio-team' },
      ]);
    });

    const result = await realService.retryFailedDeliveries(OWN_CO);

    expect(result.retried).toBe(0);
  });
});
