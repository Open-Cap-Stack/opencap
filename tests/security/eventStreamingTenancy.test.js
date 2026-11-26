'use strict';

/**
 * Issue #1121 — eventStreaming had zero company scoping on read OR write
 *
 * `controllers/eventStreamingController.js` and `services/eventStreamingService.js`
 * contained ZERO occurrences of any #970 tenancy alias. getEvents, getAuditLog
 * and getEventStats read platform-wide, and `routes/v1/eventStreamingRoutes.js`
 * opens all three to `founder`, `manager` and `service_provider` — ordinary
 * paying customers, not platform staff.
 *
 * WHY THE GLOBAL MIDDLEWARE DID NOT SAVE THIS
 *
 * `/api/v1/events` is in no skip list, so `enforceCompanyScope` DOES run on it.
 * It was not a mitigation:
 *
 *     if (req.query && req.query.companyId) {    // only if ALREADY present
 *       req.query.companyId = resolved;
 *     }
 *
 * These three handlers never read `req.query.companyId`, so the rewrite had
 * nothing to act on. What the middleware does provide is `req.resolvedCompanyId`,
 * which is the primitive this fix consumes. Checking that before assuming the
 * leak was real is what #1188 calls bucket confusion — this one is a genuine
 * missing check, not a middleware gap.
 *
 * THIS IS A WRITE-SIDE FIX AS WELL, WHICH MAKES IT A #1188 BUCKET-3 CASE
 *
 * Stored events carried no company field AT ALL: `publishEvent` spread
 * `event.payload` and stamped only `eventId` and `timestamp`. So there was
 * nothing to filter on, and a read-only fix would have been either vacuous or a
 * total outage. The fix stamps `companyId` at publish time and filters reads by
 * it.
 *
 * THE BACKLOG OF ALREADY-STORED COMPANY-LESS EVENTS
 *
 * Events written before this fix have no companyId and cannot be attributed
 * retroactively. Per #970 they are treated as indeterminable: NOT visible to
 * any tenant, still visible to a platform operator. That is deliberately the
 * conservative direction — a company-less event is more likely to belong to
 * someone else than to the caller, so showing it would re-leak exactly what
 * this fixes.
 *
 * The live writers are real: controllers/documentController.js:1155 and :1415
 * publish document download/view/edit events for real customers, carrying
 * documentId, fileName and userId and no company. Those were readable
 * platform-wide by any founder.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService', () => ({
  publishEvent: jest.fn(),
  listEvents: jest.fn(),
  queryTable: jest.fn(),
  insertRows: jest.fn(),
  deleteRows: jest.fn(),
}));
jest.mock('../../services/websocketService', () => ({
  sendToUser: jest.fn(),
  broadcastToAll: jest.fn(),
}));

const zerodbService = require('../../services/zerodbService');
const eventStreamingService = require('../../services/eventStreamingService');
const controller = require('../../controllers/eventStreamingController');

const OWNER_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

const FOUNDER = { userId: 'f1', role: 'founder', companyId: OWNER_CO };
const MANAGER = { userId: 'm1', role: 'manager', companyId: OWNER_CO };
const SERVICE_PROVIDER = { userId: 'sp1', role: 'service_provider', companyId: OWNER_CO };
const PLAIN_ADMIN = { userId: 'a1', role: 'admin', companyId: OWNER_CO };
const PLATFORM = { userId: 'sa1', role: 'super_admin', companyId: OWNER_CO };
const SCOPELESS = { userId: 'n1', role: 'founder', companyId: null };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

// enforceCompanyScope runs globally on /api/v1 and sets this, so the tests
// supply it the same way the real request pipeline does.
const call = async (handler, user, { query = {}, body = {}, params = {} } = {}) => {
  const res = mkRes();
  const req = {
    query, body, params, user,
    resolvedCompanyId: user ? user.companyId : null,
  };
  await controller[handler](req, res);
  return res;
};

const ownEvent = (over = {}) => ({
  event_id: 'evt-own', topic: 'document.downloaded',
  published_at: '2026-01-01T00:00:00.000Z',
  event_payload: { companyId: OWNER_CO, fileName: 'OWN_FILE.pdf' },
  ...over,
});

const victimEvent = (over = {}) => ({
  event_id: 'evt-victim', topic: 'document.downloaded',
  published_at: '2026-01-02T00:00:00.000Z',
  event_payload: { companyId: VICTIM_CO, fileName: 'VICTIM_SECRET.pdf' },
  ...over,
});

// Pre-fix rows: no company anywhere. Cannot be attributed retroactively.
const legacyEvent = (over = {}) => ({
  event_id: 'evt-legacy', topic: 'document.downloaded',
  published_at: '2025-06-01T00:00:00.000Z',
  event_payload: { documentId: 'doc-9', fileName: 'LEGACY_UNATTRIBUTED.pdf' },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.publishEvent.mockResolvedValue({ ok: true });
  zerodbService.insertRows.mockResolvedValue({ ok: true });
  zerodbService.listEvents.mockResolvedValue([ownEvent(), victimEvent()]);
  zerodbService.queryTable.mockResolvedValue([
    { log_id: 'aud-own', topic: 'document.downloaded', actor_id: 'f1', company_id: OWNER_CO },
    { log_id: 'aud-victim', topic: 'transaction.created', actor_id: 'other', company_id: VICTIM_CO },
  ]);
});

describe('Issue #1121 — getEvents is scoped to the caller company', () => {
  it.each([
    ['founder', FOUNDER],
    ['manager', MANAGER],
    ['service_provider', SERVICE_PROVIDER],
    ['plain admin', PLAIN_ADMIN],
  ])('%s does not receive another company\'s events', async (_label, user) => {
    const res = await call('getEvents', user, { query: { limit: '50' } });

    expect(res.statusCode).toBe(200);
    // The decisive assertion: payload CONTENTS. A 200 whose body carries the
    // victim's filename has already leaked, so a status-code check would pass
    // against the vulnerable code.
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('VICTIM_SECRET.pdf');
    expect(serialized).not.toContain(VICTIM_CO);
    expect(serialized).toContain('OWN_FILE.pdf');
  });

  it('a platform operator still sees across companies', async () => {
    const res = await call('getEvents', PLATFORM, { query: { limit: '50' } });

    expect(res.statusCode).toBe(200);
    const serialized = JSON.stringify(res.body);
    expect(serialized).toContain('OWN_FILE.pdf');
    expect(serialized).toContain('VICTIM_SECRET.pdf');
  });

  it('a scopeless caller receives no events rather than all of them', async () => {
    // The failure direction that matters: a null companyId must not degrade to
    // "no filter". That is the #1146 shape, where an absent filter returned
    // everything.
    const res = await call('getEvents', SCOPELESS, { query: { limit: '50' } });

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('VICTIM_SECRET.pdf');
    expect(serialized).not.toContain('OWN_FILE.pdf');
  });

  it('a caller cannot widen scope via the payload filter param', async () => {
    // getEvents accepts an arbitrary JSON `filter` applied to event_payload.
    // Naming the victim's company there must not override the tenant scope.
    const res = await call('getEvents', FOUNDER, {
      query: { filter: JSON.stringify({ companyId: VICTIM_CO }) },
    });

    expect(JSON.stringify(res.body)).not.toContain('VICTIM_SECRET.pdf');
  });

  it('an unparseable filter is still a 400', async () => {
    const res = await call('getEvents', FOUNDER, { query: { filter: '{not json' } });

    expect(res.statusCode).toBe(400);
  });
});

describe('Issue #1121 — company-less legacy events (#970)', () => {
  it('are hidden from tenants, because they cannot be attributed', async () => {
    zerodbService.listEvents.mockResolvedValue([legacyEvent()]);

    const res = await call('getEvents', FOUNDER, {});

    expect(JSON.stringify(res.body)).not.toContain('LEGACY_UNATTRIBUTED.pdf');
  });

  it('remain visible to a platform operator', async () => {
    // Otherwise the fix destroys the existing audit history rather than
    // scoping it — data loss disguised as a security fix.
    zerodbService.listEvents.mockResolvedValue([legacyEvent()]);

    const res = await call('getEvents', PLATFORM, {});

    expect(JSON.stringify(res.body)).toContain('LEGACY_UNATTRIBUTED.pdf');
  });
});

describe('Issue #1121 — getAuditLog is scoped', () => {
  it('a founder does not see another company\'s audit entries', async () => {
    const res = await call('getAuditLog', FOUNDER, {});

    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('aud-victim');
    expect(JSON.stringify(res.body)).toContain('aud-own');
  });

  it('a founder cannot read another actor\'s entries by naming actorId', async () => {
    const res = await call('getAuditLog', FOUNDER, { query: { actorId: 'other' } });

    expect(JSON.stringify(res.body)).not.toContain('aud-victim');
  });

  it('a platform operator still sees all audit entries', async () => {
    const res = await call('getAuditLog', PLATFORM, {});

    const serialized = JSON.stringify(res.body);
    expect(serialized).toContain('aud-own');
    expect(serialized).toContain('aud-victim');
  });
});

describe('Issue #1121 — getEventStats is scoped', () => {
  it('counts only the caller company\'s events', async () => {
    // Stats leak less obviously but still disclose another tenant's activity
    // volume and which event types they use.
    const res = await call('getEventStats', FOUNDER, {});

    expect(res.statusCode).toBe(200);
    expect(res.body.data.totalEvents).toBe(1);
    // NB: toHaveProperty treats '.' as a path separator, so these topic names
    // ('document.downloaded') must be asserted as literal keys, not paths.
    expect(Object.keys(res.body.data.eventsByTopic)).toEqual(['document.downloaded']);
    expect(res.body.data.eventsByTopic['transaction.created']).toBeUndefined();
  });

  it('a platform operator sees platform-wide totals', async () => {
    const res = await call('getEventStats', PLATFORM, {});

    expect(res.body.data.totalEvents).toBe(2);
  });

  it('a scopeless caller gets zero, not everything', async () => {
    const res = await call('getEventStats', SCOPELESS, {});

    expect(res.body.data.totalEvents).toBe(0);
  });
});

describe('Issue #1121 — the write side stamps company (so reads have something to filter)', () => {
  it('publishEvent stamps the caller\'s resolved company', async () => {
    await call('publishEvent', FOUNDER, {
      body: { topic: 'document.downloaded', payload: { documentId: 'd1' } },
    });

    expect(zerodbService.publishEvent).toHaveBeenCalled();
    const [, payload] = zerodbService.publishEvent.mock.calls[0];
    expect(payload.companyId).toBe(OWNER_CO);
  });

  it('a caller cannot publish an event INTO another company', async () => {
    // Without this, a tenant could forge audit history in someone else's
    // event stream — a write-side cross-tenant injection, worse than the read
    // leak this issue reports.
    await call('publishEvent', FOUNDER, {
      body: { topic: 'document.downloaded', payload: { documentId: 'd1', companyId: VICTIM_CO } },
    });

    const [, payload] = zerodbService.publishEvent.mock.calls[0];
    expect(payload.companyId).toBe(OWNER_CO);
  });

  it.each(['company_id', 'ownerCompany', 'ParentCompanyID', 'parentCompanyId', 'ownerCompanyId'])(
    'the #970 alias %s cannot be used to redirect the event either',
    async (alias) => {
      await call('publishEvent', FOUNDER, {
        body: { topic: 'document.downloaded', payload: { documentId: 'd1', [alias]: VICTIM_CO } },
      });

      const [, payload] = zerodbService.publishEvent.mock.calls[0];
      expect(payload.companyId).toBe(OWNER_CO);
      expect(payload[alias]).toBeUndefined();
    }
  );

  it('the audit entry records the company too', async () => {
    await call('publishEvent', FOUNDER, {
      body: { topic: 'document.downloaded', payload: { documentId: 'd1' } },
    });

    const auditCall = zerodbService.insertRows.mock.calls.find(([t]) => t === 'event_audit_log');
    expect(auditCall).toBeDefined();
    expect(auditCall[1][0].company_id).toBe(OWNER_CO);
  });

  it.each([
    ['publishCompanyEvent', { action: 'updated', companyData: { name: 'X' } }],
    ['publishTransactionEvent', { action: 'created', transactionData: { amount: 1 } }],
    ['publishDocumentEvent', { action: 'uploaded', documentData: { documentId: 'd' } }],
    ['publishUserEvent', { action: 'created', userData: { userId: 'u' } }],
  ])('%s also stamps the company', async (handler, body) => {
    await call(handler, FOUNDER, { body });

    const [, payload] = zerodbService.publishEvent.mock.calls[0];
    expect(payload.companyId).toBe(OWNER_CO);
  });

  it('a scopeless caller cannot publish an unattributed event', async () => {
    // Otherwise the fix keeps generating exactly the company-less rows it has
    // to hide, so the leak class never actually closes.
    const res = await call('publishEvent', SCOPELESS, {
      body: { topic: 'document.downloaded', payload: { documentId: 'd1' } },
    });

    expect(res.statusCode).toBe(403);
    expect(zerodbService.publishEvent).not.toHaveBeenCalled();
  });
});

describe('Issue #1121 — internal service callers keep working', () => {
  it('a direct service publish with an explicit companyId is preserved', async () => {
    // documentController.js:1155 and :1415 call the service directly, not
    // through the controller. They must be able to attribute events, so the
    // service must not strip or require-via-req what it is handed.
    await eventStreamingService.publishEvent({
      topic: 'document.downloaded',
      payload: { documentId: 'd1', companyId: VICTIM_CO },
      metadata: { actorId: 'sys' },
    });

    const [, payload] = zerodbService.publishEvent.mock.calls[0];
    expect(payload.companyId).toBe(VICTIM_CO);
  });

  it('a direct service publish without a company still succeeds', async () => {
    // Backwards compatibility: the service is used by triggerEngineService
    // too. It must not throw, or a security fix becomes an outage in the
    // document download path.
    await expect(eventStreamingService.publishEvent({
      topic: 'document.downloaded',
      payload: { documentId: 'd1' },
      metadata: { actorId: 'sys' },
    })).resolves.toBeDefined();
  });
});

describe('anti-vacuity', () => {
  it('the suite is not passing because every read returns nothing', async () => {
    const events = await call('getEvents', FOUNDER, {});
    const audit = await call('getAuditLog', FOUNDER, {});
    const stats = await call('getEventStats', FOUNDER, {});

    expect(events.body.data.length).toBeGreaterThan(0);
    expect(audit.body.data.length).toBeGreaterThan(0);
    expect(stats.body.data.totalEvents).toBeGreaterThan(0);
  });

  it('the suite is not passing because every write is refused', async () => {
    const res = await call('publishEvent', FOUNDER, {
      body: { topic: 'document.downloaded', payload: { documentId: 'd1' } },
    });

    expect(res.statusCode).toBe(201);
    expect(zerodbService.publishEvent).toHaveBeenCalled();
  });

  it('the victim fixture is genuinely present in the unfiltered source', async () => {
    // If the mock stopped returning the victim row, every refusal assertion
    // above would pass for the wrong reason — the #1066 leaked-mock lesson.
    const raw = await zerodbService.listEvents();
    expect(JSON.stringify(raw)).toContain('VICTIM_SECRET.pdf');
  });
});
