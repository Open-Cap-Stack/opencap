'use strict';

/**
 * Issue #2110 — the two vector-search siblings #1982/#2022 did not reach are
 * now HARDENED but still UNWIRED, and that combination needs recording.
 *
 * WHY THIS IS A GUARD AND NOT JUST A COMMENT
 *
 * The disposition call on #2110 (delete / harden+wire / ledger as deliberately
 * unmounted) is a product decision and is still open — whether
 * `semanticSearchService` is the single intended vector-search entry point is
 * not a hardening pass's call to make. So this deletes nothing and wires
 * nothing. It records option 3, with the reason, so the choice is explicit
 * rather than implicit.
 *
 * The risk being recorded is not untidiness, and it is sharper now than before
 * the hardening:
 *
 *   A hardened, unreferenced service is MORE likely to be wired in than an
 *   obviously-broken one. The #2110 fix gave both files deny-by-default and a
 *   tenant filter, so they now read as safe and ready — which is precisely the
 *   state in which the next agent reaches for one instead of
 *   `semanticSearchService`, giving this repo two vector-search entry points
 *   where #2022 deliberately produced one.
 *
 * That is the #1147 shape (green tests read as "reviewed") one step along: here
 * the code really IS hardened, and the thing still missing is the decision. The
 * route-built-never-mounted record this repo already carries four times (#976,
 * #1316, #1474, #1494) is the same pattern on the routes layer, and #1284's
 * `unwiredAccessControlGuard` is the services-layer precedent this follows.
 *
 * WHAT TO DO WHEN THIS FAILS
 *
 *   "is unreferenced by production code" fails
 *       -> someone wired one in. Do NOT just update this test. Decide #2110
 *          first: if these are now an intended entry point, say so on the
 *          issue, delete the corresponding assertion here, and make sure the
 *          caller cannot reach the search without a scope (which the hardening
 *          enforces, so a wire-up should fail loudly rather than leak). If it
 *          was wired by accident, unwire it.
 *
 *   "carries the #2110 scope guard" fails
 *       -> the deny-by-default was removed. Put it back; it is the only thing
 *          standing between a shared namespace and a cross-tenant read, and
 *          unlike a route guard it CANNOT be re-added above the function,
 *          because the cache leak happens after any such guard has passed.
 *
 *   The file was deleted (disposition option 1)
 *       -> delete that file's entries here, and close #2110 when both are gone.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');

/**
 * The two files, with what makes each one safe today.
 *
 * `guardPattern` is deliberately the DENY, not the filter: a tenant post-filter
 * can be re-added by any caller, whereas refusing an unscoped call is what
 * stops the tenant-blind cache entry from existing at all.
 */
const LEDGER = [
  {
    file: 'services/vectorSearchOptimizer.js',
    /*
     * Landmine B in #2110, and the one that justified a separate issue from
     * #1982. Its query cache was keyed `${namespace}:${query}:${options}` with
     * no tenant discriminator, so the leak sat AFTER any perimeter guard:
     * tenant A caches "Series A SPA", tenant B issues the identical text,
     * passes its own scope check legitimately, and is served A's rows.
     *
     * Its cold path leaked too — `searchResults.vectors` was returned raw with
     * no companyId predicate anywhere — which the filed issue did not claim and
     * which measurement found.
     */
    reason: 'query cache had no tenant in its key; leak sat after any route guard',
    guardPattern: /a companyId is required/,
    keyMustNameTenant: true
  },
  {
    file: 'services/documentEmbeddingService.js',
    /*
     * Landmine A in #2110. `if (filters.companyId)` was a CONDITIONAL filter
     * over the shared 'documents' namespace, so an unscoped caller got every
     * tenant's rows. It compared `vector_metadata?.companyId` while the indexer
     * writes `company_id`, so it failed CLOSED by accident — and fixing that
     * spelling alone would have turned "returns nothing" into "returns
     * everything". #1982 defect 3 is that exact trap.
     */
    reason: 'conditional tenant filter over a shared namespace; failed closed only by a key-spelling accident',
    guardPattern: /a companyId is\s*'?\s*\+?\s*'?required/,
    keyMustNameTenant: false
  }
];

/** Directories where a reference would mean the module is live. */
const PRODUCTION_DIRS = ['controllers', 'services', 'routes', 'middleware', 'models', 'utils'];
const PRODUCTION_FILES = ['app.js'];

const walk = (dir) => {
  const out = [];
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(rel));
    else if (entry.name.endsWith('.js')) out.push(rel);
  }
  return out;
};

const productionFiles = () => [
  ...PRODUCTION_DIRS.flatMap((d) => walk(d)),
  ...PRODUCTION_FILES.filter((f) => fs.existsSync(path.join(ROOT, f)))
];

describe('Issue #2110 — the unwired vector-search siblings stay unwired and guarded', () => {
  describe.each(LEDGER)('$file', (entry) => {
    const moduleName = path.basename(entry.file, '.js');

    it('is unreferenced by production code (the disposition is still open)', () => {
      const referrers = productionFiles().filter((f) => {
        // A file referring to itself is not a wire-up.
        if (f === entry.file) return false;
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
        // Match a require of this module by path, not a mention of its name in
        // a comment — otherwise this suite's own documentation of the hazard
        // would trip it.
        return new RegExp(`require\\([^)]*['"\`][^'"\`]*${moduleName}['"\`]`).test(src);
      });

      expect(referrers).toEqual([]);
    });

    it('carries the #2110 scope guard (deny-by-default)', () => {
      // The load-bearing assertion. Unlike a route guard, this one cannot be
      // re-added from above: for the optimizer the cross-tenant hit happens
      // inside the cache, after any perimeter check has already passed.
      const src = fs.readFileSync(path.join(ROOT, entry.file), 'utf8');
      expect(src).toMatch(entry.guardPattern);
    });

    it('records WHY it is a landmine, so a future reader need not re-derive it', () => {
      // The reason lives in the file, not only in this ledger — #1284's
      // precedent, and the reason its guard asserts on the warning text.
      const src = fs.readFileSync(path.join(ROOT, entry.file), 'utf8');
      expect(src).toMatch(/#2110/);
    });

    if (entry.keyMustNameTenant) {
      it('names the tenant as its own cache-key segment, not via stringified options', () => {
        /*
         * `options` used to be JSON-stringified into the key, which meant a
         * caller threading `companyId` through it discriminated INCIDENTALLY —
         * the "doubly incidental" closure #1982 criticised. Measured before the
         * fix:
         *
         *   {companyId:'A'}  -> documents:<q>:{"companyId":"A"}
         *   {company_id:'A'} -> documents:<q>:{"company_id":"A"}  (missed its own entry)
         *   {}               -> documents:<q>:{}                 (EVERY unscoped caller)
         *
         * So this asserts the key is built from a RESOLVED company rather than
         * from whatever the caller happened to pass.
         */
        // eslint-disable-next-line global-require
        const Optimizer = require(path.join(ROOT, entry.file));
        const optimizer = new Optimizer();
        try {
          const camel = optimizer._generateQueryCacheKey('q', 'documents', { companyId: 'COMP-A' });
          const snake = optimizer._generateQueryCacheKey('q', 'documents', { company_id: 'COMP-A' });
          const nested = optimizer._generateQueryCacheKey('q', 'documents', {
            filters: { companyId: 'COMP-A' }
          });
          const other = optimizer._generateQueryCacheKey('q', 'documents', { companyId: 'COMP-B' });

          // All three spellings of the same tenant are ONE entry...
          expect(snake).toBe(camel);
          expect(nested).toBe(camel);
          // ...and a different tenant is a different entry.
          expect(other).not.toBe(camel);
          // And the tenant appears literally, so the discrimination is not an
          // accident of serialisation order or key naming.
          expect(camel).toContain('COMP-A');
        } finally {
          if (optimizer.destroy) optimizer.destroy();
        }
      });
    }
  });

  it('lists exactly the two files #2110 filed, so a third instance must be added deliberately', () => {
    // Pinned so a future sibling cannot be quietly folded in without an
    // issue — the one-at-a-time discovery pattern this guard exists to break.
    expect(LEDGER.map((e) => e.file).sort()).toEqual([
      'services/documentEmbeddingService.js',
      'services/vectorSearchOptimizer.js'
    ]);
  });
});
