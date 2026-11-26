'use strict';

/**
 * Issue #1553 — a router handler that `app.js` shadows is dead code that
 * actively misleads.
 *
 * WHY THIS IS WORTH A GUARD RATHER THAN JUST A DELETION
 *
 * `routes/v1/googleIntegrationRoutes.js` declared four OAuth handlers on paths
 * `app.js` also registers DIRECTLY, hundreds of lines earlier. Express serves
 * the first registration for a method+path, and the direct `app.get(...)` calls
 * run during module evaluation while the router only mounts later in the
 * dynamic loading loop — so the router's four never executed.
 *
 * That cost real work twice, by #1553's own account:
 *
 *   - #1529 was FILED against the dead file: its author grepped the router,
 *     found no `state` parameter, and reported a CSRF hole in code that cannot
 *     run, while the real and differently-shaped bug sat in `app.js`.
 *   - PR #1548 then nearly repeated it — "I had patched the route file before
 *     noticing, and reverted it. That patch would have changed nothing in
 *     production while looking like a fix."
 *
 * So the deletion removes the trap, and this guard stops a new one appearing:
 * any future handler declared on a path `app.js` already owns fails here, with
 * the explanation attached. Same argument as #1242/#1355 — a structural check
 * rather than N point-fixes, because the next person to fall in will not have
 * read this issue.
 *
 * WHAT MAKES THE SHADOWING DETECTABLE
 *
 * `app.js` mounts each router at a known prefix, so a router's declared path
 * plus its prefix is comparable against the literal paths `app.js` registers
 * with `app.get`/`app.post`. Both sides are static text, so no dataflow is
 * needed — the #1242 argument for why this kind of check is worth having.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');
const { stripComments } = require('../utils/stripComments');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Literal paths registered directly on the app, e.g.
 * `app.get('/api/v1/connect/google/gmail/auth', ...)`.
 *
 * Comments are stripped with the #1544 tokeniser rather than a regex, because
 * `app.js` is the very file whose wildcard-mime string literals and line
 * comments containing a block-open token made the naive strip swallow real
 * code. (Writing those tokens literally in THIS docstring would close it
 * early — the same hazard, one level up.)
 */
function directAppRoutes() {
  const src = stripComments(fs.readFileSync(path.join(REPO_ROOT, 'app.js'), 'utf8'));
  const re = /\bapp\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g;
  const out = new Set();
  let m;
  while ((m = re.exec(src)) !== null) {
    out.add(`${m[1].toUpperCase()} ${m[2]}`);
  }
  return out;
}

/** The prefix each router is mounted at, read out of app.js's loader. */
function mountPrefixes() {
  const src = stripComments(fs.readFileSync(path.join(REPO_ROOT, 'app.js'), 'utf8'));
  const re = /key === '([A-Za-z0-9_]+)'\)?\s*\{?\s*path\s*=\s*['"]([^'"]+)['"]/g;
  const out = {};
  let m;
  while ((m = re.exec(src)) !== null) out[m[1]] = m[2];
  return out;
}

/** Routes a router file declares, as `METHOD /path`. */
function routerRoutes(relFile) {
  const full = path.join(REPO_ROOT, relFile);
  if (!fs.existsSync(full)) return [];
  const src = stripComments(fs.readFileSync(full, 'utf8'));
  const re = /\brouter\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g;
  const out = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    out.push({ method: m[1].toUpperCase(), routePath: m[2] });
  }
  return out;
}

const joinPath = (prefix, routePath) =>
  `${prefix.replace(/\/$/, '')}${routePath === '/' ? '' : routePath}`;

describe('#1553: the detector can see both sides', () => {
  it('finds the direct app.get/app.post registrations', () => {
    const direct = directAppRoutes();
    // eslint-disable-next-line no-console
    console.log(`[#1553] ${direct.size} literal paths registered directly on the app`);
    expect(direct.size).toBeGreaterThan(5);
  });

  it('reads the router mount prefixes out of app.js', () => {
    const prefixes = mountPrefixes();
    // eslint-disable-next-line no-console
    console.log(`[#1553] ${Object.keys(prefixes).length} explicit router mount prefixes`);
    expect(Object.keys(prefixes).length).toBeGreaterThan(5);
    // If this ever empties, the two checks below become vacuous.
    expect(prefixes.googleIntegrationRoutes).toBe('/api/v1/connect/google');
  });
});

describe('#1553: googleIntegrationRoutes no longer declares shadowed handlers', () => {
  const REL = 'routes/v1/googleIntegrationRoutes.js';

  it('declares no route that app.js already registers directly', () => {
    const direct = directAppRoutes();
    const prefix = mountPrefixes().googleIntegrationRoutes;
    const shadowed = routerRoutes(REL)
      .map((r) => `${r.method} ${joinPath(prefix, r.routePath)}`)
      .filter((key) => direct.has(key));

    if (shadowed.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\n${shadowed.length} router handler(s) are SHADOWED by a direct app.js registration:\n  `
        + shadowed.join('\n  ')
        + '\n\nExpress serves the FIRST registration for a method+path, and the direct '
        + 'app.get/app.post calls run during module evaluation while routers mount '
        + 'later in the dynamic loading loop. So these handlers never execute.\n\n'
        + 'This is not cosmetic: #1529 was filed against exactly such a handler, '
        + 'reporting a CSRF hole in code that cannot run, while the real bug sat in '
        + 'app.js. Either delete the dead handler, or move the live logic into the '
        + 'router and remove the direct app.js registration — but do not leave both.\n'
      );
    }

    expect(shadowed).toEqual([]);
  });

  it('keeps the five genuinely live routes', () => {
    // The deletion must be surgical. These sit behind
    // `router.use(authenticateToken)` and have no app.js twin, so removing them
    // would be an outage — the opposite mistake to the one being fixed.
    const declared = routerRoutes(REL).map((r) => `${r.method} ${r.routePath}`);
    for (const live of [
      'GET /status',
      'GET /google-drive/files',
      'POST /google-drive/import',
      'GET /gmail/attachments',
      'POST /gmail/import',
    ]) {
      expect(declared).toContain(live);
    }
  });

  it('still mounts the router, so the live routes remain reachable', () => {
    const appSrc = stripComments(fs.readFileSync(path.join(REPO_ROOT, 'app.js'), 'utf8'));
    expect(appSrc).toMatch(/googleIntegrationRoutes:\s*safeRequire/);
    expect(appSrc).toContain("'/api/v1/connect/google'");
  });

  it('leaves the OAuth handlers in app.js untouched — they are the live ones', () => {
    const direct = directAppRoutes();
    for (const live of [
      'GET /api/v1/connect/google/google-drive/auth',
      'GET /api/v1/connect/google/google-drive/callback',
      'GET /api/v1/connect/google/gmail/auth',
      'GET /api/v1/connect/google/gmail/callback',
    ]) {
      expect(direct.has(live)).toBe(true);
    }
  });
});

/**
 * Three further shadowed handlers exist and are DELIBERATE, so the repo-wide
 * check ratchets against them rather than demanding zero.
 *
 *   billingRoutes.js        POST /api/v1/billing/webhook
 *   billingRoutes.js        GET  /api/v1/billing/plans
 *   employeeInviteRoutes.js POST /api/v1/employees/accept-invite
 *
 * Each is registered early in app.js ON PURPOSE, to sit in front of the auth
 * middleware — app.js:931's `skipPaths` names all three explicitly, and the
 * comment at app.js:309 spells out the arrangement. A Stripe webhook also needs
 * `express.raw` before the JSON body parser, which only a direct registration
 * can give it.
 *
 * So the router copies are redundant rather than misleading in the #1553 sense:
 * the intent is recorded in app.js. They are listed here so the count is
 * EXPLAINED rather than quietly tolerated, and so a NEW one fails the build.
 * Collapsing them into the same "dead code" bucket as the Google four would be
 * wrong — and deleting them on that basis could remove the only registration
 * that bypasses auth correctly.
 */
const KNOWN_DELIBERATE_SHADOWS = new Set([
  'routes/v1/billingRoutes.js  POST /api/v1/billing/webhook',
  'routes/v1/billingRoutes.js  GET /api/v1/billing/plans',
  'routes/v1/employeeInviteRoutes.js  POST /api/v1/employees/accept-invite',
]);

describe('#1553: no OTHER router file is NEWLY shadowed', () => {
  it('reports any shadowed handler across every mounted router', () => {
    // Repo-wide, because #1553's trap is not specific to the Google file — any
    // router whose path app.js also registers directly has it.
    const direct = directAppRoutes();
    const prefixes = mountPrefixes();
    const routesDir = path.join(REPO_ROOT, 'routes', 'v1');

    const findings = [];
    for (const [key, prefix] of Object.entries(prefixes)) {
      // routeKey -> file name: `googleIntegrationRoutes` -> googleIntegrationRoutes.js
      const rel = path.join('routes', 'v1', `${key}.js`);
      if (!fs.existsSync(path.join(REPO_ROOT, rel))) continue;
      for (const r of routerRoutes(rel)) {
        const full = `${r.method} ${joinPath(prefix, r.routePath)}`;
        if (direct.has(full)) findings.push(`${rel}  ${full}`);
      }
    }

    // eslint-disable-next-line no-console
    console.log(
      `[#1553] scanned ${Object.keys(prefixes).length} mounted router(s) under ${path.relative(REPO_ROOT, routesDir)}; `
      + `${findings.length} shadowed handler(s)`
    );

    const unexplained = findings.filter((f) => !KNOWN_DELIBERATE_SHADOWS.has(f));

    if (unexplained.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\n${unexplained.length} UNEXPLAINED shadowed router handler(s):\n  `
        + unexplained.join('\n  ')
        + '\n\nExpress serves the first registration, so these never run. Either '
        + 'delete the dead handler, or — if the direct app.js registration is '
        + 'deliberate (auth bypass, raw body parsing) — add it to '
        + 'KNOWN_DELIBERATE_SHADOWS with the reason.\n'
      );
    }
    expect(unexplained).toEqual([]);

    // The ratchet must not keep stale excuses either (#1235): an entry that no
    // longer occurs has to be deleted, or it silently authorises a revert.
    const stale = [...KNOWN_DELIBERATE_SHADOWS].filter((k) => !findings.includes(k));
    expect(stale).toEqual([]);
  });
});
