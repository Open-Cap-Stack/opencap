'use strict';

/**
 * Issue #1157 — `newsletterController.list` had no authentication or
 * authorization of any kind, and returns up to 1000 real subscriber email
 * addresses.
 *
 *     const list = async (req, res) => {
 *       const result = await zerodbService.queryRows(TABLE, { limit: 1000, ... });
 *       return res.json({ data: result?.data || [], total: result?.total || 0 });
 *     };
 *
 * It is dead code today — `routes/v1/newsletterRoutes.js` wires only
 * `POST /subscribe` — so there is no live exposure, which is why the issue is
 * filed as hardening rather than a live leak.
 *
 * WHY THE GATE IS IN THE HANDLER, NOT ON A ROUTE
 *
 * The issue offers two options: delete the unused export, or gate the function
 * before it is ever routed. Gating is the better of the two precisely because of
 * the failure mode the issue identifies — "a future route addition doesn't
 * silently inherit zero protection." A route-level gate only protects the route
 * someone remembers to write it on; a check inside the handler survives however
 * it eventually gets mounted. Deleting would also work, but the export reads as
 * intended for a future admin "view subscribers" screen, and removing it is a
 * product call rather than a security one.
 *
 * WHY super_admin AND NOT admin
 *
 * `newsletter_subscribers` is platform-wide and carries no `companyId`, so there
 * is no tenant slice of it to hand a company-scoped admin — and per #1007/#1008
 * `admin` is company-scoped. This is the same reasoning applied in #1118/#1181/
 * #1191 to other no-tenant-dimension stores.
 *
 * THE CASE THAT MAKES FAIL-CLOSED LOAD-BEARING
 *
 * `/newsletter` sits in app.js's auth-skip list (three of them) so that
 * `POST /subscribe` can stay public for the marketing site. So a route added
 * under this prefix reaches the handler with NO `req.user` at all — not merely
 * a low-privilege one. A truthiness check like `if (req.user.role !== 'admin')`
 * would have thrown a TypeError there; `isPlatformRole(undefined)` is false, so
 * it refuses. The third test pins that specific path, because it is the one a
 * future mount is most likely to produce.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

jest.mock('../../services/zerodbService', () => ({
  queryRows: jest.fn(),
  insertRow: jest.fn(),
}));

const zerodbService = require('../../services/zerodbService');
const controller = require('../../controllers/newsletterController');

const SUBSCRIBERS = [
  { email: 'a@real.test', subscribedAt: '2026-01-02T00:00:00.000Z', status: 'active' },
  { email: 'b@real.test', subscribedAt: '2026-01-01T00:00:00.000Z', status: 'active' },
];

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const callList = async (user) => {
  const res = mkRes();
  await controller.list({ user, query: {}, body: {}, params: {}, headers: {} }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  zerodbService.queryRows.mockResolvedValue({ data: SUBSCRIBERS, total: SUBSCRIBERS.length });
});

describe('#1157 newsletter list is reserved for platform administrators', () => {
  test.each([
    ['admin (company-scoped per #1007)', 'admin'],
    ['founder', 'founder'],
    ['manager', 'manager'],
    ['accountant', 'accountant'],
    ['employee', 'employee'],
    ['investor', 'investor'],
    ['client', 'client'],
    ['service_provider', 'service_provider'],
    ['agent', 'agent'],
  ])('%s is refused and no query runs', async (_label, role) => {
    const res = await callList({ userId: 'u1', role, companyId: 'COMP-1157' });

    expect(res.statusCode).toBe(403);
    // The assertion that matters: the subscriber list was never read, so no
    // email address can leak through an error path or a partial response.
    expect(zerodbService.queryRows).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).not.toContain('@real.test');
  });

  test('an unauthenticated request is refused, not crashed', async () => {
    // The realistic shape: /newsletter is in app.js's auth-skip list, so a
    // future route under this prefix arrives with no req.user whatsoever.
    for (const u of [undefined, null, {}, { role: undefined }, { role: null }, { role: '' }]) {
      const res = await callList(u);
      expect(res.statusCode).toBe(403);
      expect(zerodbService.queryRows).not.toHaveBeenCalled();
    }
  });

  test('super_admin can read the list', async () => {
    const res = await callList({ userId: 'u2', role: 'super_admin', companyId: null });

    expect(res.statusCode).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.data).toHaveLength(2);
    expect(zerodbService.queryRows).toHaveBeenCalled();
  });

  test('the alternate and mixed-case platform spellings also work', async () => {
    // isPlatformRole normalises casing and accepts 'superadmin' (#1252), so a
    // role read from a DB record is not silently denied.
    for (const role of ['superadmin', 'Super_Admin', 'SUPER_ADMIN']) {
      jest.clearAllMocks();
      zerodbService.queryRows.mockResolvedValue({ data: SUBSCRIBERS, total: 2 });

      const res = await callList({ userId: 'u3', role });
      expect(res.statusCode).toBe(200);
    }
  });

  test('a role that merely CONTAINS super_admin is refused', async () => {
    // Guard against a substring/startsWith implementation creeping in.
    for (const role of ['super_admin_readonly', 'not_super_admin', 'xsuper_admin']) {
      jest.clearAllMocks();
      const res = await callList({ userId: 'u4', role });
      expect(res.statusCode).toBe(403);
      expect(zerodbService.queryRows).not.toHaveBeenCalled();
    }
  });
});

describe('#1157 the public subscribe path is untouched', () => {
  test('an anonymous visitor can still subscribe', async () => {
    // The whole reason /newsletter is auth-skipped. Gating `list` must not
    // break the marketing site's signup form.
    zerodbService.queryRows.mockResolvedValue({ data: [] });
    zerodbService.insertRow.mockResolvedValue({});

    const res = mkRes();
    await controller.subscribe(
      { body: { email: 'New@Example.test', source: 'site' }, headers: {}, query: {}, params: {} },
      res,
    );

    expect(res.statusCode).toBe(201);
    expect(zerodbService.insertRow).toHaveBeenCalled();
    // Still normalises, as before.
    expect(zerodbService.insertRow.mock.calls[0][1].email).toBe('new@example.test');
  });

  test('subscribe still validates the address', async () => {
    const res = mkRes();
    await controller.subscribe({ body: { email: 'not-an-email' }, headers: {}, query: {}, params: {} }, res);
    expect(res.statusCode).toBe(400);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });
});

describe('#1157 the gate is in the handler, so a future mount inherits it', () => {
  const SRC = fs.readFileSync(
    path.join(__dirname, '../../controllers/newsletterController.js'), 'utf8');

  test('list checks the role itself rather than relying on a route gate', () => {
    // This is the structural claim the fix rests on: whoever adds
    // `router.get('/list', ...)` later gets the protection for free.
    const listBody = SRC.slice(SRC.indexOf('const list = async'));
    expect(listBody).toMatch(/isPlatformRole/);
  });

  test('it uses the shared predicate, not a local role list', () => {
    // #984: a local copy would not inherit later corrections to what counts as
    // a platform role.
    expect(SRC).toMatch(/require\(['"]\.\.\/middleware\/companyScope['"]\)/);
    expect(SRC).not.toMatch(/role\s*!==\s*['"]admin['"]/);
  });

  test('list is still not routed — this remains hardening, not a live fix', () => {
    // Recorded so the issue\'s reachability claim stays verifiable: if someone
    // routes it later, this test fails and they are pointed at the gate above.
    const routes = fs.readFileSync(
      path.join(__dirname, '../../routes/v1/newsletterRoutes.js'), 'utf8');
    expect(routes).not.toMatch(/newsletterController\.list/);
  });
});
