'use strict';

/**
 * Issue #1023 — the adapter's pluralisation fallback must FAIL FAST on a model
 * it cannot resolve to a known table, instead of silently minting a new
 * mis-named table.
 *
 * ## What this closes, and what it deliberately does NOT
 *
 * `databaseAdapter._modelToTableName(name)` resolves a model to a ZeroDB table
 * via a hand-maintained `tableNameMap`, falling back to a snake-casing
 * algorithm for anything absent from it. The algorithm CANNOT pluralise and
 * most tables here are plural, so an unmapped model lands on a singular table
 * its own code never uses — and `databaseAdapter.create` then auto-creates that
 * wrong-named table on first write (it catches the 404/500, calls `createTable`
 * and retries). The break is invisible because every operation goes through the
 * same wrong name, and a write to a no-match table returns a TRUTHY
 * `{ modified_count: 0 }` that controllers read as 200.
 *
 * `tests/unit/services/tableNameDriftGuard.test.js` (#1024/#1396) already freezes
 * the CURRENT 73-pair drift as a reviewable backlog and fails on a 74th. That is
 * the *static* half. It cannot, however, stop the *runtime* mechanism: a brand
 * new model, added after that list, that nobody adds to `tableNameMap` still
 * falls through, still mints a phantom table, still reports success. The
 * measurement on #1023 found NO production data under the wrong-named tables, so
 * there is no orphan to migrate — but the latent mechanism that produced the
 * 73-pair backlog is still armed for the 74th.
 *
 * This guard disarms it. The fallback now throws for any model name it has
 * never seen before, naming the model and telling the author to add a
 * `tableNameMap` entry. It does NOT change resolution for any model that exists
 * today — the 92 names that reach the fallback right now (model files AND live
 * `databaseAdapter.<method>('Name', …)` call sites) are enumerated as a
 * grandfathered allowlist, so every current path resolves exactly as before and
 * the 73-pair drift count is untouched. Correcting those 73 is a separate
 * migration gated on a production row count (#1023); this change does not
 * attempt it and must not be mistaken for it.
 *
 * ## Why an allowlist of MODEL NAMES and not table names
 *
 * A second hand-maintained map of *table* names would reintroduce exactly the
 * drift #1023 is about. The allowlist lists *model names that currently fall
 * back* — a fact about today's call graph, not a second opinion on where a
 * model lives — and the stale-entry test below pins it to the derived reality
 * (model files ∪ adapter callers), so it cannot rot into fiction.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

jest.unmock('../../services/databaseAdapter');

const ROOT = path.join(__dirname, '..', '..');
const MODELS_DIR = path.join(ROOT, 'models');

/** Re-implement the fallback algorithm so the test can tell "mapped" from
 *  "fell back" without depending on the adapter's internals. */
const algo = (n) => n
  .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
  .replace(/([a-z])([A-Z])/g, '$1_$2')
  .toLowerCase();

/** Every model name declared by a file in models/ (comments stripped, as the
 *  #1590 drift guard does, so a `createModel('…')` placeholder in prose is not
 *  read as a declaration). */
const declaredModelNames = () => {
  const out = [];
  for (const file of fs.readdirSync(MODELS_DIR)) {
    if (!file.endsWith('.js')) continue;
    const raw = fs.readFileSync(path.join(MODELS_DIR, file), 'utf8');
    const src = raw
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    if (/createModel\(\s*['"]/.test(src)) out.push(file.replace(/\.js$/, ''));
  }
  return out;
};

/** Every model-name string literal passed as the first argument to a
 *  databaseAdapter data method anywhere in the app. These are the names that
 *  reach the fallback at RUNTIME, several of which are not backed by a model
 *  file of the same name (e.g. `Employee` the caller vs `employeeModel` the
 *  file) — which is exactly why the allowlist cannot be derived from model
 *  files alone. */
const adapterCallerNames = () => {
  const methods = [
    'find', 'findOne', 'findById', 'create', 'update', 'updateOne', 'updateMany',
    'delete', 'deleteOne', 'deleteMany', 'count', 'countDocuments',
    'findByIdAndUpdate', 'findByIdAndDelete', 'findOneAndUpdate',
    'findOneAndDelete', 'aggregate', 'distinct',
  ].join('|');
  const dirs = ['services', 'controllers', 'models', 'middleware', 'routes']
    .map((d) => path.join(ROOT, d))
    .filter((d) => fs.existsSync(d));
  const re = new RegExp(
    `databaseAdapter\\.(?:${methods})\\(\\s*['"]([A-Za-z0-9_]+)['"]`, 'g'
  );
  const names = new Set();
  // Grep is faster than a JS walk over this tree, and matches the derivation
  // used to build the allowlist, but fall back to a walk if grep is absent.
  let blob = '';
  try {
    blob = execSync(
      `grep -rhoE "databaseAdapter\\.(${methods})\\(\\s*['\\"][A-Za-z0-9_]+['\\"]" ${dirs.join(' ')}`,
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
  } catch (_grepMissOrNoMatch) {
    for (const dir of dirs) {
      const stack = [dir];
      while (stack.length) {
        const cur = stack.pop();
        for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, ent.name);
          if (ent.isDirectory()) stack.push(full);
          else if (ent.name.endsWith('.js')) blob += fs.readFileSync(full, 'utf8');
        }
      }
    }
  }
  let m;
  while ((m = re.exec(blob)) !== null) names.add(m[1]);
  return names;
};

describe('#1023 — the fallback fails fast on an unresolvable model', () => {
  let adapter;
  beforeAll(() => {
    process.env.SKIP_DB_SETUP = 'true';
    adapter = require('../../services/databaseAdapter');
  });

  it('throws a loud, actionable error for a model it has never seen', () => {
    // The future-model case: a plausible new model, in neither tableNameMap nor
    // the grandfathered allowlist. Before this guard it silently resolved to
    // the singular `brand_new_widget` and create() would auto-mint that table.
    expect(() => adapter._modelToTableName('BrandNewWidget')).toThrow(
      /BrandNewWidget/
    );
    // The message must point at the fix, not merely report a failure.
    expect(() => adapter._modelToTableName('BrandNewWidget')).toThrow(
      /tableNameMap/
    );
  });

  it('the error carries a code a caller can branch on, not just a string', () => {
    let err;
    try {
      adapter._modelToTableName('AnotherUnmappedModel');
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(err.code).toBe('UNMAPPED_MODEL_TABLE');
    expect(err.modelName).toBe('AnotherUnmappedModel');
  });

  it('a mapped model is unaffected (resolves from tableNameMap, never the throw)', () => {
    expect(adapter._modelToTableName('Stakeholder')).toBe('stakeholders');
    expect(adapter._modelToTableName('EquityGrant')).toBe('equity_grants');
    expect(adapter._modelToTableName('ShareClass')).toBe('share_classes');
  });
});

describe('#1023 — no regression: every model reachable today still resolves', () => {
  let adapter;
  beforeAll(() => {
    process.env.SKIP_DB_SETUP = 'true';
    adapter = require('../../services/databaseAdapter');
  });

  it('finds models and callers, so these assertions cannot pass vacuously', () => {
    expect(declaredModelNames().length).toBeGreaterThan(100);
    expect(adapterCallerNames().size).toBeGreaterThan(40);
  });

  it('every declared model resolves without throwing', () => {
    const threw = [];
    for (const name of declaredModelNames()) {
      try {
        const t = adapter._modelToTableName(name);
        expect(typeof t).toBe('string');
      } catch (e) {
        threw.push(`${name}: ${e.message}`);
      }
    }
    expect(threw).toEqual([]);
  });

  it('every live adapter caller name resolves without throwing', () => {
    // This is the half that a model-file-only allowlist would have broken:
    // Employee, BatchJob, BoardMeeting, RiskAlert, ... are passed to the
    // adapter but have no identically-named model file, so they fall back and
    // must be grandfathered too.
    const threw = [];
    for (const name of adapterCallerNames()) {
      try {
        adapter._modelToTableName(name);
      } catch (e) {
        threw.push(`${name}: ${e.message}`);
      }
    }
    expect(threw).toEqual([]);
  });
});

describe('#1023 — the grandfather allowlist stays honest', () => {
  let adapter;
  beforeAll(() => {
    process.env.SKIP_DB_SETUP = 'true';
    adapter = require('../../services/databaseAdapter');
  });

  it('no stale entry: every allowlisted name still uses the fallback', () => {
    // If a name is both allowlisted AND now mapped (someone added a
    // tableNameMap entry — e.g. finished a migration), it no longer needs the
    // grandfather and must be removed, or the allowlist drifts into fiction.
    // A name on the list that NO LONGER resolves via the fallback is the
    // signal.
    const allowlist = adapter._fallbackAllowedModels();
    const stale = [];
    for (const name of allowlist) {
      // A mapped name resolves to something OTHER than its raw algorithm
      // output (the map intervened). A fallback name resolves to exactly the
      // algorithm output. So if they differ, the fallback was not used.
      if (adapter._modelToTableName(name) !== algo(name)) {
        stale.push(`${name}: now mapped — remove from the fallback allowlist`);
      }
    }
    expect(stale).toEqual([]);
  });

  it('the allowlist is exactly the set of names that fall back today', () => {
    // The anti-drift pin: the allowlist must equal (declared models ∪ adapter
    // callers) restricted to names that currently fall back. A new model added
    // without a tableNameMap entry is therefore NOT silently grandfathered —
    // it is absent from this derived set, so adding it to the allowlist to
    // "make the test pass" is a conscious act a reviewer sees, and the right
    // fix (a tableNameMap entry) removes it from the set instead.
    const universe = new Set([
      ...declaredModelNames(),
      ...adapterCallerNames(),
    ]);
    const fallsBackToday = [...universe]
      .filter((n) => adapter._modelToTableName(n) === algo(n))
      .sort();
    const allowlist = [...adapter._fallbackAllowedModels()].sort();
    expect(allowlist).toEqual(fallsBackToday);
  });
});
