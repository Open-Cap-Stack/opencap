'use strict';

/**
 * Issue #1536 — the audit trail recorded the caller's own company, not the
 * company the action was performed against.
 *
 *     auditLogService.logAction({
 *       userId: req.user?.userId,
 *       userRole: req.user?.role,
 *       companyId: req.user?.companyId,     // <-- the CALLER's company
 *       ...
 *     })
 *
 * For every non-platform role the two are identical: `resolveTargetCompanyId`
 * returns the JWT company and deliberately refuses to read a target from the
 * request, precisely so a caller cannot name someone else's tenant. So nothing
 * changes for them, and the tests below assert that.
 *
 * For a PLATFORM role they diverge, and that is the bug. `super_admin` may name
 * a target company in the body or query — that is what `resolveTargetCompanyId`
 * exists to honour — and the entry was filed under their own home company, or
 * under `null`, since a platform operator frequently has no company of their
 * own.
 *
 * WHY A MISATTRIBUTED AUDIT ENTRY IS WORSE THAN A MISSING ONE
 *
 * A missing entry is a visible gap. A misattributed one is affirmatively
 * misleading evidence, in exactly the records a compliance review relies on,
 * and it fails in both directions at once: the affected company's trail shows
 * nothing happened, while an unrelated company's trail shows an action nobody
 * there performed. Neither party can detect it from their own data.
 *
 * It became live rather than theoretical with #768 (PR #1528), which added
 * `auditAction(...)` to eight routes that all include `super_admin` in their
 * allowed roles.
 *
 * WHY THE FIX IS IN THE MIDDLEWARE
 *
 * `auditLogService.logAction` does no resolution of its own — it stores
 * `companyId || null` verbatim. So the middleware is the only place this can be
 * corrected, and correcting it there covers every current and future call site
 * rather than each route remembering to pass the right value.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/auditLogService', () => ({
  logAction: jest.fn(async () => ({})),
}));

const auditLogService = require('../../services/auditLogService');
const { auditAction } = require('../../middleware/auditLog');

const HOME = 'ainative-studio';
const TARGET = 'spacetime-industries';

const SUPER = { userId: 'u_super', role: 'super_admin', companyId: HOME };
const SUPER_NO_CO = { userId: 'u_super2', role: 'super_admin', companyId: null };
const FOUNDER = { userId: 'u_f', role: 'founder', companyId: HOME };
const ADMIN = { userId: 'u_a', role: 'admin', companyId: HOME };

/**
 * Drive the middleware the way Express does: install it, then have the handler
 * call res.json — the wrapper logs on that call, not on next().
 */
const run = (user, { body = {}, query = {}, params = {} } = {}, status = 200) => {
  const req = { user, body, query, params, method: 'POST', originalUrl: '/x', ip: '1.2.3.4', headers: {} };
  const res = {
    statusCode: status,
    json: jest.fn((b) => b),
  };
  const mw = auditAction('sync_quickbooks', 'accounting_connection');
  mw(req, res, () => {});
  res.json({ success: true });
  return auditLogService.logAction.mock.calls[0]?.[0];
};

beforeEach(() => jest.clearAllMocks());

// ---------------------------------------------------------------------------
// The bug
// ---------------------------------------------------------------------------

describe('#1536 a platform action is logged against the TARGET company', () => {
  test('super_admin naming a company in the body is logged under that company', async () => {
    // Previously logged under HOME — the operator's own company — so
    // spacetime-industries' trail showed nothing and ainative-studio's showed
    // an action that never touched it.
    const logged = run(SUPER, { body: { companyId: TARGET } });

    expect(logged.companyId).toBe(TARGET);
    expect(logged.companyId).not.toBe(HOME);
  });

  test('super_admin naming a company in the query is logged under that company', async () => {
    const logged = run(SUPER, { query: { companyId: TARGET } });

    expect(logged.companyId).toBe(TARGET);
  });

  test('a platform operator with NO company of their own still logs the target', async () => {
    // The worse variant: `req.user.companyId` is null, so the entry carried no
    // company at all and the action was untraceable to any tenant.
    const logged = run(SUPER_NO_CO, { body: { companyId: TARGET } });

    expect(logged.companyId).toBe(TARGET);
    expect(logged.companyId).not.toBeNull();
  });

  test('super_admin naming no target falls back to their own company', async () => {
    const logged = run(SUPER, {});

    expect(logged.companyId).toBe(HOME);
  });

  test('who did it is recorded regardless', async () => {
    // The resolution change must not cost the identity fields — those are the
    // part of an audit entry that cannot be reconstructed later.
    const logged = run(SUPER, { body: { companyId: TARGET } });

    expect(logged.userId).toBe('u_super');
    expect(logged.userRole).toBe('super_admin');
    expect(logged.action).toBe('sync_quickbooks');
    expect(logged.resource).toBe('accounting_connection');
  });
});

// ---------------------------------------------------------------------------
// Non-platform roles must be completely unaffected
// ---------------------------------------------------------------------------

describe('#1536 a non-platform caller cannot shift their own audit entry', () => {
  test.each([['founder', FOUNDER], ['admin', ADMIN]])(
    'a %s naming another company is still logged under their OWN', async (_label, user) => {
      /**
       * The important non-regression, and the reason this fix is safe.
       *
       * `resolveTargetCompanyId` refuses to read a target from the request for
       * any non-platform role (#1007 narrowed `admin` out of that tier). So
       * routing the audit entry through it cannot let a caller relocate their
       * own trail — a spoofed `companyId` in the body is ignored for logging
       * exactly as it is ignored for authorization.
       *
       * If this ever regressed, the fix would have introduced a far worse bug
       * than the one it closed: a caller able to write their actions into
       * another tenant's audit log.
       */
      const logged = run(user, { body: { companyId: TARGET } });

      expect(logged.companyId).toBe(HOME);
      expect(logged.companyId).not.toBe(TARGET);
    });

  test('a founder with no company logs null rather than a spoofed value', async () => {
    const logged = run({ userId: 'u_x', role: 'founder', companyId: null },
      { body: { companyId: TARGET } });

    expect(logged.companyId).toBeFalsy();
    expect(logged.companyId).not.toBe(TARGET);
  });
});

// ---------------------------------------------------------------------------
// Logging must never break the request
// ---------------------------------------------------------------------------

describe('#1536 audit resolution never affects the response', () => {
  test('the original res.json result is still returned', async () => {
    const req = { user: SUPER, body: {}, query: {}, params: {}, headers: {} };
    const original = jest.fn((b) => ({ returned: b }));
    const res = { statusCode: 200, json: original };

    auditAction('a', 'r')(req, res, () => {});
    const out = res.json({ success: true });

    expect(out).toEqual({ returned: { success: true } });
    expect(original).toHaveBeenCalledWith({ success: true });
  });

  test('a logging failure is swallowed, not surfaced', async () => {
    // Fire-and-forget by design: an audit write must never block or alter the
    // primary response.
    auditLogService.logAction.mockRejectedValue(new Error('audit store down'));

    expect(() => run(SUPER, { body: { companyId: TARGET } })).not.toThrow();
  });

  test('a malformed req does not throw inside the middleware', async () => {
    // The resolver reads req.body/req.query; a route that somehow lacks them
    // must still produce an entry rather than an exception on the response path.
    const req = { user: SUPER, headers: {} };
    const res = { statusCode: 200, json: jest.fn((b) => b) };

    expect(() => {
      auditAction('a', 'r')(req, res, () => {});
      res.json({ ok: true });
    }).not.toThrow();

    expect(auditLogService.logAction).toHaveBeenCalled();
  });

  test('an absent req.user still produces an entry', async () => {
    // Better a trail entry with no actor than no record that the call happened.
    const logged = run(undefined, { body: { companyId: TARGET } });

    expect(auditLogService.logAction).toHaveBeenCalled();
    expect(logged.userId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Outcome classification is unchanged
// ---------------------------------------------------------------------------

describe('#1536 the outcome mapping still holds', () => {
  test.each([
    [200, 'success'],
    [201, 'success'],
    [403, 'denied'],
    [400, 'error'],
    [500, 'error'],
  ])('status %i maps to %s', async (status, outcome) => {
    // A denied action is the one a reviewer most wants to find, so the 403 ->
    // 'denied' distinction is worth pinning alongside the company fix.
    const logged = run(SUPER, { body: { companyId: TARGET } }, status);

    expect(logged.outcome).toBe(outcome);
    // And a denied action is still attributed to the right company.
    expect(logged.companyId).toBe(TARGET);
  });
});

// ---------------------------------------------------------------------------
// The shared resolver, not a local copy
// ---------------------------------------------------------------------------

describe('#1536 resolution is delegated, not reimplemented', () => {
  const fs = require('fs');
  const path = require('path');
  const SRC = fs.readFileSync(path.join(__dirname, '../../middleware/auditLog.js'), 'utf8');

  test('it uses companyScope.resolveTargetCompanyId', () => {
    // #984: a local "is this a platform role, did they name a company"
    // comparison would not inherit later corrections to that definition —
    // and #1007 already changed it once by narrowing `admin` out.
    expect(SRC).toMatch(/require\(['"]\.\/companyScope['"]\)/);
    expect(SRC).toMatch(/resolveTargetCompanyId\(req\)/);
  });

  test('it no longer reads req.user.companyId as the primary source', () => {
    const logCall = SRC.slice(SRC.indexOf('auditLogService.logAction({'));
    const block = logCall.slice(0, logCall.indexOf('})'));
    expect(block).not.toMatch(/companyId:\s*req\.user\?\.companyId/);
  });
});
