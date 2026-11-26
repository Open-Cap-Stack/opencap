'use strict';

/**
 * An inline middleware mock must not omit an export its app uses (#1541)
 *
 * WHY THIS EXISTS
 *
 * tests/integration/settingsEndpoints.test.js replaced the WHOLE of
 * middleware/rbacMiddleware with a two-key factory:
 *
 *     jest.mock('../../middleware/rbacMiddleware', () => ({
 *       hasPermission: () => (req, res, next) => next(),
 *       hasRole: () => (req, res, next) => next(),
 *     }));
 *
 * The real module exports eleven things. So `requireUserNotAgent` was
 * `undefined` everywhere app.js loaded, and Express threw
 * "Route.get() requires a callback function but got a [object Undefined]" at
 * the first route registration that used it (app.js:1130) — several hundred
 * lines from this suite's actual subject, which is why the stack trace read as
 * a billingController problem.
 *
 * WHY IT IS WORTH A GUARD RATHER THAN A ONE-LINE FIX
 *
 * The throw happens at jest.mock HOISTING time, so the whole file is dropped:
 * `Tests: 0 total`. That is the shape this repo's own CLAUDE.md warns about —
 * at a glance it is indistinguishable from a clean pass, and the suite had been
 * contributing ZERO coverage to CI, silently. Fixing it reveals 18 real tests.
 *
 * I hit the same `Tests: 0 total` trap myself an hour earlier in #1529, from
 * `jest.mock('axios')` breaking zerodbService's axios.create(). Twice in one
 * session, two different modules, same failure mode, same misleading signal.
 *
 * MEASURED SCOPE, WHICH IS WHAT SHAPES THE RULE
 *
 * 22 suites declare an inline rbacMiddleware factory. NINETEEN of them omit
 * `requireUserNotAgent`. Only one fails today — the one that loads app.js.
 * The other 18 are latent: they break the moment they require app.js, which is
 * an ordinary thing to add to a controller test.
 *
 * So flagging every incomplete factory would mean flagging 19 suites that are
 * currently fine, which is the churn that makes a guard get disabled. The rule
 * below is therefore narrow and provable: a factory is only a bug when the
 * suite ALSO loads the app that consumes the missing export.
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * It asserts the real module's export list is non-empty and contains the
 * specific export behind #1541 before testing anything, and that it found a
 * non-trivial number of inline factories. If a rename or a path change made
 * either scan match nothing, the guard fails loudly rather than silently
 * checking nothing — the failure mode it exists to catch.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const TESTS_DIR = path.join(REPO_ROOT, 'tests');

/**
 * The rule is about exports used DIRECTLY AS EXPRESS HANDLERS in app.js's or a
 * router's route table — those are the ones whose absence throws
 * "requires a callback function but got [object Undefined]" at registration.
 *
 * Narrowed to that after two false positives in the first draft:
 *
 *   - authMiddleware also exports internal helpers (checkTokenBlacklist,
 *     validateAINativeToken, provisionAINativeUser, __clearCacheForTesting…).
 *     A suite replacing the module need not stub those: nothing registers them
 *     as route middleware, so omitting them breaks nothing. Flagging them made
 *     settingsEndpoints look broken for eight exports it is right to omit.
 *
 *   - This guard flagged ITSELF, because the synthetic `fakeSrc` below contains
 *     a literal jest.mock factory as test data. Scanning files for source
 *     patterns means the scanner's own fixtures are in scope; excluded by name.
 *
 * So the set is derived from how the exports are USED, not from the module's
 * full surface: an export counts only if some route file or app.js passes it
 * positionally to a route registration.
 */
const GUARDED_MIDDLEWARE = ['rbacMiddleware', 'authMiddleware', 'companyAuth'];

/** This file's own synthetic fixtures are test data, not real mocks. */
const SELF = 'inlineMiddlewareMockCompletenessGuard.test.js';

/**
 * Exports of `basename` that are actually used as route middleware somewhere in
 * app.js or routes/**. Read from the code, so the rule tightens or relaxes with
 * real usage instead of drifting against the module's full export list.
 */
function routeUsedExports(basename) {
  const exps = realExports(basename);
  if (exps.length === 0) return [];

  const sources = [path.join(REPO_ROOT, 'app.js')];
  const routesDir = path.join(REPO_ROOT, 'routes', 'v1');
  if (fs.existsSync(routesDir)) {
    for (const f of fs.readdirSync(routesDir)) {
      if (f.endsWith('.js')) sources.push(path.join(routesDir, f));
    }
  }

  const used = new Set();
  for (const src of sources) {
    const code = fs.readFileSync(src, 'utf8');
    for (const name of exps) {
      // Passed positionally to a route/use registration, or invoked as a
      // factory in that position: `, requireUserNotAgent,` / `hasRole([...])`.
      const asHandler = new RegExp(`(router|app)\\.(get|post|put|patch|delete|use)\\([^;]*\\b${name}\\b`);
      if (asHandler.test(code)) used.add(name);
    }
  }
  return [...used];
}

function walkTests(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'fixtures' || entry.name === 'tmp') continue;
      walkTests(full, acc);
    } else if (/\.test\.js$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

/** Function exports of the real middleware module. */
function realExports(basename) {
  const modulePath = path.join(REPO_ROOT, 'middleware', `${basename}.js`);
  if (!fs.existsSync(modulePath)) return [];
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const actual = jest.requireActual(modulePath);
  return Object.entries(actual)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k);
}

/**
 * The keys an inline object-literal factory for `basename` declares, or null
 * when the suite does not declare one (or declares one this cannot parse,
 * which is treated as "not inspectable" rather than guessed at).
 */
function inlineFactoryKeys(src, basename) {
  const re = new RegExp(
    `jest\\.mock\\(\\s*['"][^'"]*${basename}['"]\\s*,\\s*\\(\\)\\s*=>\\s*\\(\\{([\\s\\S]*?)\\}\\)\\s*\\)`,
  );
  const m = src.match(re);
  if (!m) return null;
  return new Set(
    (m[1].match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/gm) || [])
      .map((s) => s.trim().replace(':', ''))
  );
}

/** Does this suite load the Express app, whose route table consumes them? */
function loadsApp(src) {
  return /require\(\s*['"][^'"]*\/app['"]\s*\)/.test(src)
    || /require\(\s*['"]\.\.\/\.\.\/app['"]\s*\)/.test(src);
}

const suites = walkTests(TESTS_DIR);

describe('#1541 the scan works, so nothing below passes vacuously', () => {
  it('reads a real export list for each guarded middleware', () => {
    for (const basename of GUARDED_MIDDLEWARE) {
      const exps = realExports(basename);
      // eslint-disable-next-line no-console
      console.log(`[#1541] ${basename}: ${exps.length} function exports`);
      expect(exps.length).toBeGreaterThan(0);
    }
    // The specific export behind #1541 — if it is ever renamed, or stops being
    // used as route middleware, this fails rather than the guard quietly
    // stopping checking for it.
    expect(routeUsedExports('rbacMiddleware')).toContain('requireUserNotAgent');
  });

  it('finds a non-trivial number of inline factories to inspect', () => {
    const withFactory = suites.filter((f) => {
      const src = fs.readFileSync(f, 'utf8');
      return GUARDED_MIDDLEWARE.some((b) => inlineFactoryKeys(src, b) !== null);
    });
    // eslint-disable-next-line no-console
    console.log(`[#1541] ${withFactory.length} suites declare an inline middleware factory`);
    expect(withFactory.length).toBeGreaterThan(10);
  });

  it('detects the #1541 shape when it is reintroduced', () => {
    // A synthetic check of the predicate itself, independent of any real file:
    // a two-key factory against an eleven-export module, in a suite that loads
    // the app, must be classified as incomplete.
    const fakeSrc = `
      jest.mock('../../middleware/rbacMiddleware', () => ({
        hasPermission: () => (req, res, next) => next(),
        hasRole: () => (req, res, next) => next()
      }));
      const app = require('../../app');
    `;
    const keys = inlineFactoryKeys(fakeSrc, 'rbacMiddleware');
    expect(keys).not.toBeNull();
    expect(loadsApp(fakeSrc)).toBe(true);
    const missing = routeUsedExports('rbacMiddleware').filter((k) => !keys.has(k));
    expect(missing).toContain('requireUserNotAgent');
  });
});

describe('#1541 no app-loading suite replaces a middleware module incompletely', () => {
  it('every suite that loads app.js supplies the exports its routes use', () => {
    const offenders = [];

    for (const file of suites) {
      const src = fs.readFileSync(file, 'utf8');
      if (!loadsApp(src)) continue;
      if (file.endsWith(SELF)) continue;

      for (const basename of GUARDED_MIDDLEWARE) {
        const keys = inlineFactoryKeys(src, basename);
        if (keys === null) continue; // no inline object factory for this module

        const missing = routeUsedExports(basename).filter((k) => !keys.has(k));
        if (missing.length > 0) {
          offenders.push(
            `${path.relative(REPO_ROOT, file).split(path.sep).join('/')}: `
            + `inline ${basename} factory omits ${missing.join(', ')}`
          );
        }
      }
    }

    /**
     * A failure here is the #1541 bug: the suite will die at jest.mock
     * hoisting time with "Route.X() requires a callback function but got a
     * [object Undefined]", reported as `Tests: 0 total` — which looks like a
     * pass.
     *
     * The fix is not to list the missing names. It is to spread the real
     * module and override only the gates the suite wants to bypass:
     *
     *   jest.mock('../../middleware/rbacMiddleware', () => {
     *     const actual = jest.requireActual('../../middleware/rbacMiddleware');
     *     return { ...actual, hasRole: () => (req, res, next) => next() };
     *   });
     *
     * which inherits future exports instead of becoming the next `undefined`.
     */
    expect(offenders).toEqual([]);
  });

  /**
   * The 18 latent cases are deliberately NOT failed here — they do not load the
   * app, so their incomplete factories are harmless today, and flagging 18
   * currently-fine suites is the churn that gets a guard disabled. Reported so
   * the debt is visible and so anyone ADDING `require('../../app')` to one of
   * them is warned by the number rather than by a `Tests: 0 total`.
   */
  it('reports the latent incomplete factories without failing on them', () => {
    const latent = [];

    for (const file of suites) {
      const src = fs.readFileSync(file, 'utf8');
      if (loadsApp(src)) continue;
      if (file.endsWith(SELF)) continue;

      for (const basename of GUARDED_MIDDLEWARE) {
        const keys = inlineFactoryKeys(src, basename);
        if (keys === null) continue;
        const missing = routeUsedExports(basename).filter((k) => !keys.has(k));
        if (missing.length > 0) {
          latent.push(`${path.relative(REPO_ROOT, file).split(path.sep).join('/')} (${basename})`);
        }
      }
    }

    if (latent.length > 0) {
      // eslint-disable-next-line no-console
      console.log(
        `[#1541] ${latent.length} suites have an incomplete inline middleware factory but do `
        + `NOT load app.js, so they are latent rather than broken. Adding `
        + `require('../../app') to any of them will break it:\n  ${latent.slice(0, 8).join('\n  ')}`
        + (latent.length > 8 ? `\n  …and ${latent.length - 8} more` : '')
      );
    }

    expect(typeof latent.length).toBe('number');
  });
});
