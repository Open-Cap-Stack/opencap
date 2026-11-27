'use strict';

/**
 * Issue #1764 (item 3) — `notifyUsers` is a caller-supplied recipient list on a
 * live HTTP route, and nothing checked whose users were in it.
 *
 * `POST /api/v1/events` destructures FOUR things from the request body:
 *
 *     const { topic, payload, metadata, notifyUsers } = req.body;
 *
 * #1121 hardened exactly one. `pinPayloadToCaller` is thorough about `payload`
 * — it strips all six #970 aliases, re-stamps the caller's company, and refuses
 * outright when there is no company to attribute to. `notifyUsers` sat in the
 * same destructure and reached `eventStreamingService.publishEvent` verbatim,
 * where services/eventStreamingService.js:147-148 loops it straight into
 * `websocketService.sendToUser`.
 *
 * This is the #1729 shape, which is why it is worth a suite of its own: a
 * handler that proves one caller-supplied id while a SECOND id-shaped field in
 * the same body is never looked at. The hardened field is whatever the
 * handler's main logic revolves around; the other one rides along.
 *
 * ## Why #1121's own suite did not catch it
 *
 * tests/security/eventStreamingTenancy.test.js mocks `websocketService` with
 * `sendToUser: jest.fn()` and never asserts on it. The mock exists so the
 * service does not blow up, not to check delivery — so 'notifyUsers' appears
 * nowhere in that file. Its tests are honest about what they cover (the
 * `payload` and read paths); they simply say nothing about the recipient list.
 * Left unchanged for that reason.
 *
 * ## Latent, not live
 *
 * `websocketService` is never initialized (`grep -n websocketService app.js`
 * returns nothing), so `sendToUser` has no connected sockets. `notifyUsers` is
 * also not persisted anywhere — `logAuditEntry` writes
 * log_id/event_id/topic/actor_id/action/company_id/metadata, and the event
 * payload goes through `zerodbService.publishEvent`; the recipient list is in
 * neither. So this fires the day the WebSocket server is wired up, which is
 * #1764's premise.
 *
 * These tests therefore assert on what the CONTROLLER hands the service, which
 * is the boundary that is real today and stays correct whichever way #1764's
 * product decision goes.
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

jest.mock('../../services/eventStreamingService', () => ({
  publishEvent: jest.fn().mockResolvedValue({ event_id: 'evt-1' }),
}));

jest.mock('../../models/User', () => ({
  findByUserId: jest.fn(),
  findById: jest.fn(),
}));

const eventStreamingService = require('../../services/eventStreamingService');
const User = require('../../models/User');
const controller = require('../../controllers/eventStreamingController');

const OWNER_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

const FOUNDER = { userId: 'f1', role: 'founder', companyId: OWNER_CO };
const MANAGER = { userId: 'm1', role: 'manager', companyId: OWNER_CO };
const SERVICE_PROVIDER = { userId: 'sp1', role: 'service_provider', companyId: OWNER_CO };
// `admin` is COMPANY-scoped in this product, not platform-wide — only
// super_admin is. Included so a future widening of isPlatformRole to admin
// fails here rather than silently granting cross-tenant notification.
const PLAIN_ADMIN = { userId: 'a1', role: 'admin', companyId: OWNER_CO };
const PLATFORM = { userId: 'sa1', role: 'super_admin', companyId: OWNER_CO };
const SCOPELESS = { userId: 'n1', role: 'founder', companyId: null };

/** Users the resolver can find, keyed by the id a caller would supply. */
const DIRECTORY = {
  'user-mine': { userId: 'user-mine', companyId: OWNER_CO },
  'user-mine-2': { userId: 'user-mine-2', companyId: OWNER_CO },
  'user-victim': { userId: 'user-victim', companyId: VICTIM_CO },
  // Tenancy under a #970 alias rather than the literal `companyId`.
  'user-mine-alias': { userId: 'user-mine-alias', company_id: OWNER_CO },
  'user-victim-alias': { userId: 'user-victim-alias', company_id: VICTIM_CO },
  // A user row with no tenancy under ANY known spelling.
  'user-untenanted': { userId: 'user-untenanted' },
};

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

// enforceCompanyScope runs globally on /api/v1 and sets resolvedCompanyId, so
// the tests supply it the way the real request pipeline does.
const publish = async (user, body) => {
  const res = mkRes();
  await controller.publishEvent({
    query: {}, params: {}, body, user,
    resolvedCompanyId: user ? user.companyId : null,
  }, res);
  return res;
};

/** What the controller actually handed the service. */
const notifiedUsers = () => {
  expect(eventStreamingService.publishEvent).toHaveBeenCalled();
  return eventStreamingService.publishEvent.mock.calls[0][0].notifyUsers;
};

beforeEach(() => {
  jest.clearAllMocks();
  eventStreamingService.publishEvent.mockResolvedValue({ event_id: 'evt-1' });
  User.findByUserId.mockImplementation(async (id) => DIRECTORY[id] || null);
  User.findById.mockImplementation(async () => null);
});

const BODY = (notifyUsers) => ({
  topic: 'document.downloaded',
  payload: { fileName: 'f.pdf' },
  notifyUsers,
});

describe('#1764 item 3 — notifyUsers is scoped to the caller\'s company', () => {
  describe('foreign recipients are dropped', () => {
    it.each([
      ['founder', FOUNDER],
      ['manager', MANAGER],
      ['service_provider', SERVICE_PROVIDER],
      ['admin (company-scoped, NOT platform)', PLAIN_ADMIN],
    ])('%s cannot notify another company\'s user', async (_name, user) => {
      const res = await publish(user, BODY(['user-mine', 'user-victim']));

      expect(notifiedUsers()).toEqual(['user-mine']);
      // The publish still SUCCEEDS — see the availability note below.
      expect(res.statusCode).toBe(201);
    });

    it('a list of ONLY foreign recipients notifies nobody', async () => {
      await publish(FOUNDER, BODY(['user-victim']));
      expect(notifiedUsers()).toEqual([]);
    });

    it('drops a foreign recipient tenanted under a #970 alias', async () => {
      // `resourceCompanyId` reads six spellings. A check written against the
      // literal `companyId` only would read `undefined` for a row carrying
      // `company_id` — and then either drop a legitimate recipient or, if the
      // comparison were written the other way, let a foreign one through.
      // Both directions are asserted, here and in the next test.
      await publish(FOUNDER, BODY(['user-mine', 'user-victim-alias']));
      expect(notifiedUsers()).toEqual(['user-mine']);
    });

    it('KEEPS an own recipient tenanted under a #970 alias', async () => {
      await publish(FOUNDER, BODY(['user-mine-alias']));
      expect(notifiedUsers()).toEqual(['user-mine-alias']);
    });

    it('drops a recipient whose row has NO tenancy', async () => {
      // #970: tenancy that cannot be established under any known field is
      // DENIED, never assumed to be the caller's.
      await publish(FOUNDER, BODY(['user-mine', 'user-untenanted']));
      expect(notifiedUsers()).toEqual(['user-mine']);
    });

    it('drops an unresolvable recipient id', async () => {
      await publish(FOUNDER, BODY(['user-mine', 'no-such-user']));
      expect(notifiedUsers()).toEqual(['user-mine']);
    });
  });

  describe('legitimate recipients still get through', () => {
    /**
     * Weighted at least as heavily as the refusal cases. An over-strict filter
     * here silently stops real notifications — a worse outcome than the leak it
     * replaces and one nothing refuses, which is #1007's and #1688's lesson in
     * this repo.
     */
    it('several own-company recipients are all kept, in order', async () => {
      await publish(FOUNDER, BODY(['user-mine', 'user-mine-2']));
      expect(notifiedUsers()).toEqual(['user-mine', 'user-mine-2']);
    });

    it('resolves a recipient reachable only by findById', async () => {
      // `findByUserId` misses rows addressed by row_id; `findById` is
      // ZeroDBModel's id resolver (#1353). Dropping such a recipient as
      // "nonexistent" would be an availability bug wearing a security fix's
      // clothes, so the fallback is pinned.
      User.findByUserId.mockImplementation(async () => null);
      User.findById.mockImplementation(async (id) => (
        id === 'row-abc' ? { userId: 'user-mine', companyId: OWNER_CO } : null
      ));

      await publish(FOUNDER, BODY(['row-abc']));
      expect(notifiedUsers()).toEqual(['row-abc']);
    });

    it('an absent notifyUsers is passed through untouched', async () => {
      await publish(FOUNDER, { topic: 't', payload: { a: 1 } });
      expect(notifiedUsers()).toBeUndefined();
    });

    it('an empty notifyUsers stays empty', async () => {
      await publish(FOUNDER, BODY([]));
      expect(notifiedUsers()).toEqual([]);
    });
  });

  describe('a platform role may notify across companies, deliberately', () => {
    it('super_admin keeps the list as given', async () => {
      // Matches pinPayloadToCaller's own platform branch and #1007's rule. If
      // this is ever considered too broad it is a policy change to make in
      // isPlatformRole, in one place, not here.
      await publish(PLATFORM, BODY(['user-mine', 'user-victim']));
      expect(notifiedUsers()).toEqual(['user-mine', 'user-victim']);
    });

    it('super_admin does not even need the user rows to exist', async () => {
      User.findByUserId.mockImplementation(async () => {
        throw new Error('should not be consulted for a platform role');
      });
      await publish(PLATFORM, BODY(['anything']));
      expect(notifiedUsers()).toEqual(['anything']);
    });
  });

  describe('failure modes fail CLOSED', () => {
    it('a throwing User lookup drops the recipient rather than passing it', async () => {
      // The dangerous direction. A resolver that throws must not mean "could
      // not disprove ownership, so allow" — that would turn an outage in the
      // user table into a cross-tenant fan-out.
      User.findByUserId.mockImplementation(async () => { throw new Error('zerodb down'); });
      User.findById.mockImplementation(async () => { throw new Error('zerodb down'); });

      await publish(FOUNDER, BODY(['user-mine', 'user-victim']));
      expect(notifiedUsers()).toEqual([]);
    });

    it('a caller with no company notifies nobody', async () => {
      // publishEvent already 403s this caller via pinPayloadToCaller, so this
      // asserts the belt-and-braces branch: if that check were ever moved or
      // removed, the recipient list must still not fan out platform-wide.
      const res = await publish(SCOPELESS, BODY(['user-mine', 'user-victim']));
      expect(res.statusCode).toBe(403);
      expect(eventStreamingService.publishEvent).not.toHaveBeenCalled();
    });

    it('falsy entries in the list are skipped, not resolved', async () => {
      await publish(FOUNDER, BODY(['user-mine', null, '', undefined, 'user-mine-2']));
      expect(notifiedUsers()).toEqual(['user-mine', 'user-mine-2']);
    });

    it('a non-array notifyUsers is passed through rather than crashing', async () => {
      // The service guards with `Array.isArray` before iterating, so a string
      // is already inert there. Asserting the controller does not throw on it
      // keeps a malformed body a 201-with-no-notifications rather than a 500.
      await publish(FOUNDER, { topic: 't', payload: { a: 1 }, notifyUsers: 'user-victim' });
      expect(notifiedUsers()).toBe('user-victim');
    });
  });

  describe('anti-vacuity', () => {
    it('the pre-fix behaviour is what these tests would otherwise see', async () => {
      // Guards against the whole suite passing because publishEvent is never
      // reached or the mock is never called. If the controller stopped scoping,
      // the foreign id would appear here — this asserts the harness genuinely
      // observes the recipient list rather than an empty default.
      await publish(FOUNDER, BODY(['user-victim', 'user-mine']));
      const seen = notifiedUsers();
      expect(Array.isArray(seen)).toBe(true);
      expect(seen).not.toContain('user-victim');
      expect(seen).toContain('user-mine');
    });

    it('the payload scoping #1121 added is still in place', async () => {
      // This fix touches the same handler. A regression in pinPayloadToCaller
      // would not be caught by any assertion above, so one case pins it.
      await publish(FOUNDER, {
        topic: 't',
        payload: { fileName: 'f.pdf', companyId: VICTIM_CO },
        notifyUsers: ['user-mine'],
      });
      const sent = eventStreamingService.publishEvent.mock.calls[0][0];
      expect(sent.payload.companyId).toBe(OWNER_CO);
    });
  });
});
