'use strict';

/**
 * Issue #1120 — two gaps in the RLHF stack.
 *
 * PART 1 (live): the five aggregate analytics/export endpoints were gated
 * `hasRole(['super_admin','admin'])`. `admin` is a per-company role
 * (#1007/#1008), but `rlhfService` has NO tenant dimension whatsoever —
 * `grep -c companyId services/rlhfService.js` returns 0, and the stored rows
 * carry only a `userId`. So any one company's admin could read every tenant's
 * AI feedback, interactions and corrections mixed together, and `/export`
 * returned that as a bulk dump.
 *
 * PART 2: six handlers resolved their subject as
 * `req.user?.userId || req.body.userId` (and, in getConsent,
 * `|| req.query.userId`).
 *
 * A CORRECTION TO HOW THE ISSUE DESCRIBES PART 2
 *
 * The issue says "client can override" and "a client-supplied ?userId= wins
 * when present". That is not what `||` does — the client value is only reached
 * when `req.user.userId` is FALSY, so for any ordinary token the authenticated
 * id wins and the fallback is dead. Part 2 was therefore LATENT, not live, and
 * the write-up overstates it.
 *
 * It was still worth removing, for two reasons that are real:
 *
 *   1. `authMiddleware` has two branches that set `userId: tokenUserId` where
 *      `tokenUserId = decoded.userId || decoded.sub` — the agent-token branch
 *      and the `!user && decoded.role` branch. A token carrying neither claim
 *      yields `req.user.userId === undefined`, which arms the fallback. The
 *      `decoded.role` branch is non-production-only and the agent branch gets
 *      `role: 'agent'` (refused by this gate), so neither is exploitable here
 *      today — but both are one `hasRole` edit away from being so.
 *
 *   2. The consequence when it IS armed is worse than an override. An absent
 *      userId flowed into `filter: { userId: undefined }` in
 *      `getConsentSettings` — the #1146 shape, where a valueless filter key
 *      leaves the query unconstrained — and `results[0]` then returned SOME
 *      OTHER user's consent row. Not "read a chosen user's data", but "read an
 *      arbitrary user's data", on an endpoint holding GDPR-relevant personal
 *      data. That is the gap the last describe block covers, and it is the one
 *      the issue did not identify.
 *
 * WHY PART 1 IS GATED RATHER THAN SCOPED
 *
 * The issue offers both. Threading `companyId` through the service is not
 * implementable without a data migration: the write paths never recorded a
 * company, so there is no field to filter on and every existing row is
 * unattributable. Filtering on an absent field is again #1146 — it would read
 * as fixed while changing nothing. Gating is the honest fix.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

const { hasRole } = require('../../middleware/rbacMiddleware');

const COMPANY_ADMIN = { userId: 'u-admin', role: 'admin', companyId: 'COMP-1120' };
const SUPER_ADMIN = { userId: 'u-super', role: 'super_admin', companyId: null };
const SUPERADMIN_ALT = { userId: 'u-super2', role: 'superadmin', companyId: null };

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const ROUTE_SRC = fs.readFileSync(
  path.join(__dirname, '../../routes/v1/rlhfRoutes.js'), 'utf8');

/** Read the gate a route actually declares, so a later widening is caught. */
const gateFor = (method, routePath) => {
  const line = ROUTE_SRC.split('\n').find((l) => l.includes(`router.${method}('${routePath}'`));
  if (!line) throw new Error(`route not found: ${method} ${routePath}`);
  const m = line.match(/hasRole\((\[[^\]]*\])\)/);
  if (!m) throw new Error(`no hasRole gate on ${method} ${routePath}`);
  // eslint-disable-next-line no-eval
  return eval(m[1]);
};

const gateAdmits = (roles, user) => {
  const res = mkRes();
  let passed = false;
  hasRole(roles)({ user }, res, () => { passed = true; });
  return { passed, statusCode: res.statusCode };
};

// ---------------------------------------------------------------------------
// Part 1 — platform-wide aggregates are super_admin only
// ---------------------------------------------------------------------------

const PLATFORM_ROUTES = [
  ['get', '/analytics'],
  ['get', '/analytics/feedback'],
  ['get', '/analytics/interactions'],
  ['get', '/analytics/corrections'],
  ['get', '/export'],
];

describe('#1120 RLHF aggregate analytics and export are platform-only', () => {
  test.each(PLATFORM_ROUTES)('%s %s refuses a company-scoped admin', (method, route) => {
    const roles = gateFor(method, route);
    expect(roles).not.toContain('admin');
    const got = gateAdmits(roles, COMPANY_ADMIN);
    expect(got.passed).toBe(false);
    expect(got.statusCode).toBe(403);
  });

  test.each(PLATFORM_ROUTES)('%s %s still admits super_admin', (method, route) => {
    // Narrowing is only correct if the platform operator still gets through.
    expect(gateAdmits(gateFor(method, route), SUPER_ADMIN).passed).toBe(true);
    expect(gateAdmits(gateFor(method, route), SUPERADMIN_ALT).passed).toBe(true);
  });

  test('the service genuinely has no tenant dimension to scope by', () => {
    // This is the justification for gating instead of scoping, so it is pinned
    // rather than asserted in a comment. If a companyId is ever threaded
    // through, this test fails and the gating decision gets revisited.
    const svc = fs.readFileSync(
      path.join(__dirname, '../../services/rlhfService.js'), 'utf8');
    const filterMatches = svc.match(/companyId/g) || [];
    expect(filterMatches).toHaveLength(0);
  });
});

describe('#1120 the per-user GDPR endpoints deliberately stay at admin', () => {
  const USER_ROUTES = [
    ['get', '/user-export'],
    ['get', '/consent'],
    ['put', '/consent'],
    ['delete', '/user-data'],
  ];

  test.each(USER_ROUTES)('%s %s still admits admin', (method, route) => {
    // These resolve strictly from the caller's own req.user.userId, so they are
    // not cross-tenant. Narrowing them would stop a company admin from managing
    // their own consent or exercising their own data rights.
    expect(gateAdmits(gateFor(method, route), COMPANY_ADMIN).passed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Part 2 — no handler accepts a client-supplied identity
// ---------------------------------------------------------------------------

jest.mock('../../services/rlhfService', () => ({
  captureFeedback: jest.fn(async (x) => ({ ok: true, ...x })),
  storeInteraction: jest.fn(async (x) => ({ ok: true, ...x })),
  recordFeatureUsage: jest.fn(async (x) => ({ ok: true, ...x })),
  recordCorrection: jest.fn(async (x) => ({ ok: true, ...x })),
  updateConsentSettings: jest.fn(async (x) => ({ ok: true, ...x })),
  getConsentSettings: jest.fn(async (id) => ({ userId: id })),
}));

describe('#1120 no RLHF handler reads an identity from the request body or query', () => {
  const rlhfService = require('../../services/rlhfService');
  const controller = require('../../controllers/rlhfController');

  const VICTIM = 'victim-user-id';
  const CALLER = { userId: 'caller-user-id', role: 'admin', companyId: 'COMP-1120' };

  beforeEach(() => jest.clearAllMocks());

  test('submitFeedback attributes to the caller, never req.body.userId', async () => {
    const res = mkRes();
    await controller.submitFeedback({
      user: CALLER, query: {},
      body: { interactionId: 'i1', feedbackType: 'thumbs_up', userId: VICTIM },
    }, res);

    expect(rlhfService.captureFeedback).toHaveBeenCalled();
    expect(rlhfService.captureFeedback.mock.calls[0][0].userId).toBe(CALLER.userId);
  });

  test('recordInteraction attributes to the caller', async () => {
    const res = mkRes();
    await controller.recordInteraction({
      user: CALLER, query: {},
      body: { prompt: 'p', response: 'r', userId: VICTIM },
    }, res);

    expect(rlhfService.storeInteraction.mock.calls[0][0].userId).toBe(CALLER.userId);
  });

  test('trackUsage attributes to the caller', async () => {
    const res = mkRes();
    await controller.trackUsage({
      user: CALLER, query: {},
      body: { feature: 'f', action: 'a', userId: VICTIM },
    }, res);

    expect(rlhfService.recordFeatureUsage.mock.calls[0][0].userId).toBe(CALLER.userId);
  });

  test('submitCorrection attributes to the caller', async () => {
    const res = mkRes();
    await controller.submitCorrection({
      user: CALLER, query: {},
      body: {
        interactionId: 'i1', originalResponse: 'o',
        correctedResponse: 'c', correctionType: 'factual_error', userId: VICTIM,
      },
    }, res);

    expect(rlhfService.recordCorrection.mock.calls[0][0].userId).toBe(CALLER.userId);
  });

  test('updateConsent writes the caller\'s own consent, not a named user\'s', async () => {
    const res = mkRes();
    await controller.updateConsent({
      user: CALLER, query: {},
      body: { collectInteractions: false, userId: VICTIM },
    }, res);

    // Overwriting another user's privacy preferences is the worst case here.
    expect(rlhfService.updateConsentSettings.mock.calls[0][0].userId).toBe(CALLER.userId);
  });

  test('getConsent ignores ?userId= entirely', async () => {
    const res = mkRes();
    await controller.getConsent({ user: CALLER, query: { userId: VICTIM }, body: {} }, res);

    expect(rlhfService.getConsentSettings).toHaveBeenCalledWith(CALLER.userId);
  });

  test('the fallbacks are gone from the source, not merely unreached', async () => {
    // The behavioural tests above would also pass against the old `||` code,
    // because `req.user.userId` is truthy there and short-circuits. This is the
    // test that actually distinguishes fixed from vulnerable.
    const src = fs.readFileSync(
      path.join(__dirname, '../../controllers/rlhfController.js'), 'utf8');
    expect(src).not.toMatch(/req\.body\.userId/);
    expect(src).not.toMatch(/req\.query\.userId/);
  });
});

// ---------------------------------------------------------------------------
// Part 2b — the real consequence: an unfiltered consent read (#1146 shape)
// ---------------------------------------------------------------------------

describe('#1120 an absent userId cannot return an arbitrary user\'s consent', () => {
  // Unmock the service so the guard under test is the real one.
  const realService = jest.requireActual('../../services/rlhfService');

  test('getConsentSettings refuses rather than querying unfiltered', async () => {
    // Previously: filter { userId: undefined } -> unconstrained query ->
    // results[0] is SOME OTHER user's consent row. Personal data, handed to
    // whoever arrived without a subject claim.
    await expect(realService.getConsentSettings(undefined)).rejects.toThrow(/userId is required/i);
    await expect(realService.getConsentSettings(null)).rejects.toThrow(/userId is required/i);
    await expect(realService.getConsentSettings('')).rejects.toThrow(/userId is required/i);
  });

  test('the sibling per-user methods already guarded, and still do', async () => {
    // Pinned so the asymmetry that made getConsentSettings the odd one out
    // cannot reappear.
    await expect(realService.deleteUserData(undefined)).rejects.toThrow(/required/i);
    await expect(realService.exportForUser(undefined)).rejects.toThrow(/required/i);
    await expect(realService.anonymizeData(undefined)).rejects.toThrow(/required/i);
    await expect(realService.updateConsentSettings({})).rejects.toThrow(/required/i);
  });
});
