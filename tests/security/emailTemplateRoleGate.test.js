'use strict';

/**
 * Issue #1158 (remaining half) — `routes/v1/emailTemplateRoutes.js` had no role
 * gate at all. `hasRole` was not imported, so `authenticateToken` was the only
 * barrier on all five CRUD routes.
 *
 * Any authenticated user of any role — `investor`, `client`, `employee`, the
 * lowest-privilege tiers — could create, rewrite or delete their company's
 * outbound email templates. Those templates are the body of mail the platform
 * sends to stakeholders and investors *on the company's behalf*, so a writer
 * controls what reads as an official communication: alter payout instructions,
 * insert a link, or delete the template a workflow depends on.
 *
 * WHAT THIS ISSUE NO LONGER IS
 *
 * #1158 was filed as two compounding gaps, and the QA note on the issue is
 * right that the first is already closed: `updateTemplate`/`deleteTemplate` no
 * longer write on an unscoped `{ row_id }` filter. `findOwnTemplate` resolves
 * by `{ companyId, type }` and then re-checks `template.companyId` for EXACT
 * equality, because ZeroDB substring-matches string fields (#979) — so a
 * companyId that is a prefix of another company's would otherwise resolve their
 * row. The first three tests below pin that existing behaviour so this fix
 * cannot regress it; the rest cover the role gate, which is the live half.
 *
 * WHY THE GATE IS ASSERTED THROUGH THE REAL MIDDLEWARE
 *
 * Reading the route file and asserting "the string hasRole appears" would pass
 * against a gate listing the wrong roles, or one applied to only some routes.
 * These tests extract the gate each route actually declares and run the real
 * `hasRole` middleware against concrete users, so both the allow and the deny
 * side are exercised per route.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

const { hasRole } = require('../../middleware/rbacMiddleware');

const MY_CO = 'COMP-1158';
const OTHER_CO = 'COMP-OTHER';

const user = (role, companyId = MY_CO) => ({ userId: `u-${role}`, role, companyId });

// Roles that must be able to manage communications, matching the sibling
// emailTrackingRoutes/communicationRoutes gates.
const ALLOWED = ['super_admin', 'admin', 'founder', 'manager', 'service_provider'];
// Roles that must not. These are the ones the missing gate was admitting.
const REFUSED = ['investor', 'client', 'employee', 'accountant'];

const ROUTES = [
  ['get', '/'],
  ['post', '/'],
  ['get', '/:id'],
  ['put', '/:id'],
  ['delete', '/:id'],
];

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

/** Pull the hasRole role list that a given route actually declares. */
const gateFor = (method, routePath) => {
  const src = fs.readFileSync(
    path.join(__dirname, '../../routes/v1/emailTemplateRoutes.js'), 'utf8');
  const line = src.split('\n').find((l) => l.includes(`router.${method}('${routePath}'`));
  if (!line) throw new Error(`route not found: ${method} ${routePath}`);
  const m = line.match(/hasRole\(([^)]*)\)/);
  if (!m) throw new Error(`NO hasRole gate on ${method} ${routePath}`);
  const arg = m[1].trim();
  if (arg.startsWith('[')) {
    // eslint-disable-next-line no-eval
    return eval(arg);
  }
  // A named constant — resolve it from the same file.
  const decl = src.split('\n').find((l) => l.includes(`const ${arg} =`));
  if (!decl) throw new Error(`cannot resolve gate constant ${arg}`);
  // eslint-disable-next-line no-eval
  return eval(decl.slice(decl.indexOf('[')).replace(/;\s*$/, ''));
};

const gateAdmits = (roles, u) => {
  const res = mkRes();
  let passed = false;
  hasRole(roles)({ user: u }, res, () => { passed = true; });
  return { passed, statusCode: res.statusCode };
};

// ---------------------------------------------------------------------------
// 1. The role gate — the live half of #1158
// ---------------------------------------------------------------------------

describe('#1158 every email-template route carries a role gate', () => {
  test.each(ROUTES)('%s %s declares a hasRole gate at all', (method, route) => {
    // The original failure mode: no gate, so this threw.
    expect(() => gateFor(method, route)).not.toThrow();
    expect(gateFor(method, route).length).toBeGreaterThan(0);
  });

  test.each(ROUTES)('%s %s admits every communications role', (method, route) => {
    const roles = gateFor(method, route);
    for (const r of ALLOWED) {
      expect(gateAdmits(roles, user(r)).passed).toBe(true);
    }
  });

  test.each(ROUTES)('%s %s refuses the low-privilege roles', (method, route) => {
    const roles = gateFor(method, route);
    for (const r of REFUSED) {
      const got = gateAdmits(roles, user(r));
      expect(got.passed).toBe(false);
      expect(got.statusCode).toBe(403);
    }
  });

  test('the gate matches the sibling communications route files exactly', () => {
    // #984: the reason this file was the outlier is that its gate was never
    // written. Pin it to the established list rather than inventing a new one,
    // so the three files cannot drift apart again.
    const sibling = fs.readFileSync(
      path.join(__dirname, '../../routes/v1/emailTrackingRoutes.js'), 'utf8');
    const m = sibling.match(/hasRole\((\[[^\]]*\])\)/);
    // eslint-disable-next-line no-eval
    const siblingRoles = eval(m[1]);

    for (const [method, route] of ROUTES) {
      expect(gateFor(method, route).slice().sort()).toEqual(siblingRoles.slice().sort());
    }
  });

  test('an unauthenticated request is refused by the gate too', () => {
    for (const [method, route] of ROUTES) {
      expect(gateAdmits(gateFor(method, route), undefined).statusCode).toBe(401);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. The ownership half — already fixed, pinned so this change cannot undo it
// ---------------------------------------------------------------------------

jest.mock('../../services/zerodbService', () => ({
  queryRows: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRowById: jest.fn(),
}));

describe('#1158/#1055 write and delete stay company-scoped', () => {
  const zerodbService = require('../../services/zerodbService');
  const controller = require('../../controllers/emailTemplateController');

  const MINE = { row_id: 'tpl-1', name: 'Mine', companyId: MY_CO, type: 'email_template' };
  const THEIRS = { row_id: 'tpl-2', name: 'Theirs', companyId: OTHER_CO, type: 'email_template' };

  /**
   * ZeroDB's real substring matching, not an exact-match mock (#979). An
   * exact-match mock would make the prefix test below pass even without
   * findOwnTemplate's equality re-check — the trap the #1202 suite documents.
   */
  const zeroDbLike = (rows) => async (_table, opts = {}) => {
    const f = opts.filters || opts.filter || {};
    return {
      data: rows.filter((row) => Object.entries(f).every(([k, v]) => {
        if (v === undefined || v === null) return true;
        return row[k] !== undefined && String(row[k]).includes(String(v));
      })),
    };
  };

  beforeEach(() => jest.resetAllMocks());

  test('updateTemplate cannot touch another company\'s template', async () => {
    zerodbService.queryRows.mockImplementation(zeroDbLike([MINE, THEIRS]));

    const res = mkRes();
    await controller.updateTemplate({
      params: { id: 'tpl-2' }, body: { name: 'Hijacked' }, query: {}, user: user('admin'),
    }, res);

    expect(res.statusCode).toBe(404);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  test('deleteTemplate cannot remove another company\'s template', async () => {
    zerodbService.queryRows.mockImplementation(zeroDbLike([MINE, THEIRS]));

    const res = mkRes();
    await controller.deleteTemplate({
      params: { id: 'tpl-2' }, body: {}, query: {}, user: user('admin'),
    }, res);

    expect(res.statusCode).toBe(404);
    expect(zerodbService.deleteRowById).not.toHaveBeenCalled();
  });

  test('a company whose id is a PREFIX of another\'s cannot reach their row', async () => {
    // ZeroDB substring-matches, so filtering companyId: 'COMP-1' would return
    // 'COMP-1158' rows too. findOwnTemplate re-checks exact equality (#979).
    const prefixUser = user('admin', 'COMP-1');
    zerodbService.queryRows.mockImplementation(zeroDbLike([MINE]));

    const res = mkRes();
    await controller.updateTemplate({
      params: { id: 'tpl-1' }, body: { name: 'Hijacked' }, query: {}, user: prefixUser,
    }, res);

    expect(res.statusCode).toBe(404);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  test('a legitimate owner can still update their own template', async () => {
    zerodbService.queryRows.mockImplementation(zeroDbLike([MINE, THEIRS]));
    zerodbService.updateRows.mockResolvedValue({ updated: 1 });

    const res = mkRes();
    await controller.updateTemplate({
      params: { id: 'tpl-1' }, body: { name: 'Renamed' }, query: {}, user: user('admin'),
    }, res);

    expect(res.statusCode).not.toBe(404);
    expect(res.statusCode).not.toBe(403);
    expect(zerodbService.updateRows).toHaveBeenCalled();
  });
});
