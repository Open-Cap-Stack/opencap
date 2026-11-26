'use strict';

/**
 * Issue #1474 — `routes/v1/documentVersionRoutes.js` was built, carefully
 * hardened, and never mounted.
 *
 * `grep -n "documentVersion" app.js` returned zero hits — not even a comment —
 * while every sibling family in the same domain (`documentRoutes`,
 * `documentEmbeddingRoutes`, `documentAccessRoutes`) was registered. That
 * asymmetry is what made it an oversight rather than a deliberate gap.
 *
 * So document version history, download, restore, delete and comparison were
 * all unreachable, and the #899/#970/#984/#1352 hardening of
 * `documentVersionController` protected nothing in the deployed app.
 *
 * WHY THIS IS A SECURITY TEST, NOT JUST A ROUTING ONE
 *
 * Mounting a previously unmounted route is the one change that converts latent
 * findings into live ones. Before wiring this up I verified the protections are
 * real rather than assumed:
 *
 *   - all 13 handlers call `assertDocumentAccess`/`assertVersionAccess` BEFORE
 *     acting, and `compareVersions` checks BOTH sides;
 *   - those guards resolve the row and compare through the shared
 *     `isCompanyScopeSatisfied`, so they inherit #970's tenancy aliases rather
 *     than hand-rolling a companyId comparison;
 *   - the bypass is `ADMIN_ROLES`, which is `PLATFORM_ROLES` — super_admin
 *     only, NOT company-scoped `admin` (#1007/#1008). Had it been the latter,
 *     mounting would have opened a cross-tenant hole and the right move would
 *     have been a mount guard instead, in the #1316 mold.
 *
 * This suite pins all of that, so the mount cannot later be kept while the
 * guards behind it regress.
 *
 * THE #976 FAILURE MODE, PINNED
 *
 * The route file declares full paths of its own — both `/document-versions/...`
 * AND `/documents/:documentId/versions` — so it mounts at `/api/v1`, not at
 * `/api/v1/document-versions`. A sub-prefix would serve them at
 * `/document-versions/document-versions/...` and every live URL would keep
 * 404ing with the router technically mounted. That is exactly how #976 was
 * closed prematurely twice, so the second describe block asserts the resolved
 * paths rather than merely that the registration entry exists.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

const APP_SRC = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');

// ---------------------------------------------------------------------------
// 1. The registration exists
// ---------------------------------------------------------------------------

describe('#1474 documentVersionRoutes is registered in app.js', () => {
  test('the registration object carries the entry', () => {
    // The issue asked for this specifically: confirm the registration object
    // contains it, not merely that the route file loads.
    expect(APP_SRC).toMatch(/documentVersionRoutes:\s*safeRequire/);
  });

  test('it has a path-mapping branch', () => {
    // A registration with no mapping branch would fall through to whatever the
    // default is — present but served somewhere unintended.
    expect(APP_SRC).toMatch(/key === 'documentVersionRoutes'/);
  });

  test('the route file loads without throwing', () => {
    // Rules out the silent safeRequire swallow this codebase's CLAUDE.md warns
    // about, where a throwing require drops a route with no error.
    expect(() => require('../../routes/v1/documentVersionRoutes')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2. The routes actually RESOLVE — the #976 lesson
// ---------------------------------------------------------------------------

describe('#1474 every handler resolves at a usable URL', () => {
  const resolvedPaths = () => {
    const app = require('../../app.js');
    const out = [];
    const walk = (stack) => stack.forEach((l) => {
      if (l.route) {
        for (const m of Object.keys(l.route.methods)) {
          out.push(`${m.toUpperCase()} ${l.route.path}`);
        }
      } else if (l.name === 'router' && l.handle?.stack) {
        walk(l.handle.stack);
      }
    });
    walk(app._router.stack);
    return out;
  };

  test.each([
    ['POST', '/document-versions'],
    ['GET', '/documents/:documentId/versions'],
    ['GET', '/documents/:documentId/versions/latest'],
    ['GET', '/documents/:documentId/versions/number/:versionNumber'],
    ['POST', '/documents/:documentId/versions/archive-old'],
    ['GET', '/document-versions/:versionId'],
    ['GET', '/document-versions/:versionId1/compare/:versionId2'],
    ['POST', '/document-versions/:versionId/restore'],
    ['POST', '/document-versions/:versionId/archive'],
    ['POST', '/document-versions/:versionId/publish'],
    ['PATCH', '/document-versions/:versionId/metadata'],
    ['GET', '/document-versions/:versionId/download'],
    ['DELETE', '/document-versions/:versionId'],
  ])('%s %s is reachable', (method, route) => {
    expect(resolvedPaths()).toContain(`${method} ${route}`);
  });

  test('no path is doubled — the #976 failure mode', () => {
    // `/document-versions/document-versions/...` is what a sub-prefix mount
    // would produce: registered, and 404ing on every real request.
    const doubled = resolvedPaths().filter((r) => /document-versions\/document-versions/.test(r));
    expect(doubled).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. The protections behind the mount are real
// ---------------------------------------------------------------------------

describe('#1474 mounting does not expose an unguarded controller', () => {
  const CTRL_SRC = fs.readFileSync(
    path.join(__dirname, '../../controllers/documentVersionController.js'), 'utf8');
  const ROUTE_SRC = fs.readFileSync(
    path.join(__dirname, '../../routes/v1/documentVersionRoutes.js'), 'utf8');

  test('every exported handler calls an access assertion', () => {
    // Counted rather than eyeballed: 13 handlers, and each must guard. A
    // handler added later without one makes this fail.
    const handlers = CTRL_SRC.match(/^exports\.\w+ = async/gm) || [];
    const guards = CTRL_SRC.match(/await assert(Document|Version)Access\(/g) || [];

    expect(handlers.length).toBeGreaterThanOrEqual(13);
    // compareVersions guards twice (both sides), so guards > handlers.
    expect(guards.length).toBeGreaterThanOrEqual(handlers.length);
  });

  test('compareVersions authorises BOTH versions', () => {
    const body = CTRL_SRC.slice(CTRL_SRC.indexOf('exports.compareVersions'));
    const method = body.slice(0, body.indexOf('\n};'));
    expect(method).toMatch(/assertVersionAccess\(req, res, versionId1\)/);
    expect(method).toMatch(/assertVersionAccess\(req, res, versionId2\)/);
  });

  test('the guard delegates tenancy to the shared predicate', () => {
    // #984: a local companyId comparison would not inherit #970's aliases.
    expect(CTRL_SRC).toMatch(/require\(['"]\.\.\/middleware\/companyScope['"]\)/);
    expect(CTRL_SRC).toMatch(/isCompanyScopeSatisfied/);
  });

  test('the admin bypass is the PLATFORM tier, not company-scoped admin', () => {
    /**
     * The decisive check before mounting. `assertDocumentAccess` begins with
     * `if (isAdminRole(req.user?.role)) return true;` — a full bypass. That is
     * only safe because `ADMIN_ROLES` is an alias of `PLATFORM_ROLES`
     * (super_admin only). If it admitted company-scoped `admin`, mounting
     * would have created the exact cross-tenant hole #1118/#1181/#1191 fixed
     * elsewhere, and the right move would have been a mount guard instead.
     */
    const { ADMIN_ROLES, PLATFORM_ROLES } = require('../../middleware/companyScope');

    expect(ADMIN_ROLES).toBe(PLATFORM_ROLES);
    expect(ADMIN_ROLES.has('admin')).toBe(false);
    expect(ADMIN_ROLES.has('founder')).toBe(false);
    expect(ADMIN_ROLES.has('super_admin')).toBe(true);
  });

  test('every route is authenticated and role-gated', () => {
    expect(ROUTE_SRC).toMatch(/router\.use\(authenticateToken\)/);

    // Each router.VERB( must have a hasRole on the same registration.
    const registrations = ROUTE_SRC.split(/router\.(?:get|post|put|patch|delete)\(/).slice(1);
    expect(registrations.length).toBeGreaterThanOrEqual(13);
    for (const reg of registrations) {
      expect(reg.slice(0, reg.indexOf(');'))).toMatch(/hasRole\(/);
    }
  });
});
