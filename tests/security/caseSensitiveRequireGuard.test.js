'use strict';

/**
 * Issue #1793 — ratchet: every relative `require()` must spell its target's
 * filename with the EXACT case git records.
 *
 * THE BUG THIS EXISTS TO PREVENT
 *
 * `models/SPVAsset.js` does not exist in this repository. The real filenames
 * are `models/SPVassetModel.js`-adjacent spellings — specifically
 * `models/SPVasset.js` (lowercase `a`) and `models/SPVAssetModel.js`. git says
 * so in the plainest possible terms:
 *
 *   $ git cat-file -e HEAD:models/SPVAsset.js
 *   fatal: path 'models/SPVAsset.js' exists on disk, but not in 'HEAD'
 *
 * "exists on disk, but not in HEAD" is git telling us the only reason the path
 * opens at all is that macOS case-folds it. Two security suites required and
 * `jest.mock`ed that spelling:
 *
 *   tests/unit/controllers/listEndpointCompanyScoping.test.js   (#849…#858)
 *   tests/security/paymentAmountAndTenancyStrip.test.js         (#1223/#1211/#1209)
 *
 * Measured on a case-sensitive APFS volume (the same semantics as Linux):
 *
 *   macOS            Test Suites: 2 passed       Tests: 76 passed
 *   case-sensitive   Test Suites: 2 failed       Tests: 0 total
 *
 * Not 76 failures — ZERO tests load, because a `jest.mock` of a nonexistent
 * path kills module resolution for the whole file. And `Tests: 0 total` is the
 * exact failure mode CLAUDE.md already warns about by name: "indistinguishable
 * from a clean pass" at a glance.
 *
 * WHY THIS IS A PRODUCTION CONCERN AND NOT A STYLE NIT
 *
 * Linux is the deployment target, not the developer's machine. `Dockerfile:1`
 * is `FROM node:20-bookworm-slim` (Debian) and CI is `runs-on: ubuntu-latest`.
 * So the filesystem on which these suites silently do nothing is the one that
 * gates releases — meaning the regression guards for seven confirmed
 * cross-tenant list leaks and a server-side price-pinning fix were not running
 * where it counted, and a revert of any of those fixes would have passed.
 *
 * WHY `git ls-files` AND NOT `fs.existsSync` — THE LOAD-BEARING CHOICE
 *
 * On this host `fs.existsSync('models/SPVAsset.js')` returns **true**. Any
 * check built on the filesystem finds nothing and ships a guard that measures
 * zero — the #1355/#1590 shape. git's index is the only case-exact oracle
 * available on a case-insensitive host, so the matcher consults it instead.
 *
 * Node and Jest also disagree about this, which is worth knowing before
 * "it passes locally" is offered as evidence:
 *
 *   plain node:  require('./models/SPVasset') !== require('./models/SPVAsset')
 *                -> two module-cache entries, because the cache is keyed on the
 *                   literal resolved path string
 *   jest:        the two spellings collapse to ONE module
 *                -> which is why the wrong-case `jest.mock` really did reach
 *                   the controller on macOS, and the 76 tests were meaningful
 *                   there rather than silently inert
 *
 * So the macOS green was real, and still worthless as evidence about Linux.
 *
 * SCOPE, STATED HONESTLY
 *
 * Covers relative `require('./x')` / `require('../x')` in git-tracked `.js`
 * files, resolving `x`, `x.js`, `x.json` and `x/index.js`. It does NOT catch:
 *   - `import` statements (this codebase is CommonJS; none present today)
 *   - a dynamic or computed specifier (`require(someVar)`)
 *   - a bare package specifier whose own internals mismatch case
 *   - a directory component mismatched in case where the leaf is correct AND
 *     no tracked candidate path exists to compare against
 *   - a case mismatch in a NON-required path (a fs.readFile, a jest config glob)
 *
 * A tripwire for the spelling that actually bit us, not a proof of absence —
 * said plainly because #1590 and #1235 are both guards believed stronger than
 * they were.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Deliberate case mismatches, if one is ever genuinely needed. Each entry must
 * name the file and why. An empty object is the goal and the current state.
 */
const KNOWN_CASE_EXCEPTIONS = {
  // none — a case mismatch is never correct; the target either exists or not.
};

/** Git's index: the only case-exact listing available on a case-folding host. */
const trackedFiles = () => new Set(
  execSync('git ls-files', { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024 })
    .toString()
    .trim()
    .split('\n')
    .filter(Boolean)
);

/**
 * Pure matcher, so the anti-vacuity cases drive it directly rather than
 * asserting on a literal (#1635: two tests in resolveThenSpreadGuard named
 * themselves anti-vacuity checks and never called the detector they certified).
 *
 * @param {string} src        file contents
 * @param {string} rel        the file's own repo-relative path
 * @param {Set<string>} tracked  git-tracked paths, case-exact
 */
const findCaseMismatchedRequiresInSource = (src, rel, tracked) => {
  const lowerToActual = new Map();
  for (const t of tracked) lowerToActual.set(t.toLowerCase(), t);

  const hits = [];
  const re = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  let m;

  while ((m = re.exec(src)) !== null) {
    // A `require(...)` appearing INSIDE a string literal is sample text, not a
    // module load — this guard's own anti-vacuity cases pass offending
    // specifiers as strings, and so does any test asserting on a require line.
    //
    // Found the hard way, twice:
    //
    //  1. The first version had no skip at all and went red on ITSELF the
    //     moment the file was git-tracked. How that surfaced is worth
    //     recording: the case-sensitive-volume run caught it a cycle before the
    //     macOS run would have, because macOS had not yet tracked the new file
    //     and the sweep silently skipped its own directory. Exempting this file
    //     in the ledger would have "fixed" it and left a guard blind to tests/.
    //  2. The second version checked only the two characters before `require`,
    //     which misses `"const X = require('…')"` — one long string literal
    //     whose opening quote is far to the left. So the skip has to decide
    //     whether the match is inside a string, not merely adjacent to a quote.
    //
    // Hence a real quote-state scan of the line up to the match. Cheap, and
    // exact for the single-line literals this codebase actually contains.
    const lineStart = src.lastIndexOf('\n', m.index - 1) + 1;
    const prefix = src.slice(lineStart, m.index);
    let quote = null;
    for (let i = 0; i < prefix.length; i += 1) {
      const ch = prefix[i];
      if (ch === '\\') { i += 1; continue; }
      if (quote) { if (ch === quote) quote = null; } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    }
    if (quote) continue;

    const spec = m[1];
    const base = path.normalize(path.join(path.dirname(rel), spec));
    const candidates = [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')];

    // Correct case: some candidate is tracked verbatim. Nothing to report.
    if (candidates.some((c) => tracked.has(c))) continue;

    // Wrong case: no candidate is tracked verbatim, but one IS tracked when
    // compared case-insensitively. That is precisely the
    // works-on-macOS-breaks-on-Linux class.
    const folded = candidates
      .map((c) => lowerToActual.get(c.toLowerCase()))
      .filter(Boolean);

    if (folded.length) {
      const line = src.slice(0, m.index).split('\n').length;
      hits.push(
        `${rel}:${line} — require('${spec}') does not exist; `
        + `it resolves only by case-folding to '${folded[0]}'`
      );
    }
    // If NEITHER matches, the specifier points at an untracked or generated
    // path. Not this guard's business, and flagging it would produce the
    // exception list that makes a ratchet worthless.
  }

  return hits;
};

const sweep = () => {
  const tracked = trackedFiles();
  const jsFiles = [...tracked].filter((f) => f.endsWith('.js'));

  const hits = [];
  for (const rel of jsFiles) {
    if (KNOWN_CASE_EXCEPTIONS[rel]) continue;
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    hits.push(...findCaseMismatchedRequiresInSource(fs.readFileSync(abs, 'utf8'), rel, tracked));
  }

  return { tracked, jsFiles, hits };
};

describe('#1793 every relative require spells its target with git-exact case', () => {
  it('sees a real file listing, so the sweep still measures something', () => {
    // Anti-vacuity on the SWEEP. If `git ls-files` stops working inside the
    // test environment, the assertion below passes while checking nothing —
    // the #1355 shape, and how #1590's scanner reported a drift that did not
    // exist.
    const { tracked, jsFiles } = sweep();

    expect(tracked.size).toBeGreaterThan(500);
    expect(jsFiles.length).toBeGreaterThan(300);
    // The two files this issue was about must still be in the sweep's input,
    // or the guard has silently stopped covering what it was built for.
    expect(jsFiles).toContain('tests/unit/controllers/listEndpointCompanyScoping.test.js');
    expect(jsFiles).toContain('tests/security/paymentAmountAndTenancyStrip.test.js');
  });

  it('no relative require resolves only by case-folding', () => {
    expect(sweep().hits.join('\n')).toBe('');
    // If this failed for you: the path you required does not exist. It opens on
    // macOS only because the filesystem is case-insensitive, and it will throw
    // MODULE_NOT_FOUND on Linux — which is Docker and CI. Fix the spelling to
    // match `git ls-files` exactly. Do NOT add an exception; a case mismatch is
    // never correct, because the target either exists or it does not.
  });

  it('the exception ledger has no stale entries', () => {
    // Honest in the other direction, the way adapterIdKeyGuard and
    // tableNameDriftGuard are: an excuse for a file that no longer offends is
    // fiction, and fiction in a guard is what #1235 is about.
    const { tracked } = sweep();

    const stale = Object.keys(KNOWN_CASE_EXCEPTIONS).filter((rel) => {
      const abs = path.join(REPO_ROOT, rel);
      if (!fs.existsSync(abs)) return true;
      return findCaseMismatchedRequiresInSource(
        fs.readFileSync(abs, 'utf8'),
        rel,
        tracked
      ).length === 0;
    });

    expect(stale).toEqual([]);
  });

  describe('the matcher actually matches', () => {
    // A small synthetic index, so these cases do not depend on the real repo
    // still containing any particular offender.
    const tracked = new Set([
      'models/SPVasset.js',
      'models/SPVAssetModel.js',
      'models/User.js',
      'utils/rowKey.js',
      'services/sub/index.js',
      'config/pricing.json',
    ]);

    it('flags #1793 exactly as it was written', () => {
      // The real historical defect, verbatim from
      // tests/unit/controllers/listEndpointCompanyScoping.test.js:40. A guard
      // that only agrees with today's clean tree is not evidence it would have
      // caught anything.
      const found = findCaseMismatchedRequiresInSource(
        "const SPVAsset = require('../../../models/SPVAsset');",
        'tests/unit/controllers/listEndpointCompanyScoping.test.js',
        tracked
      );

      expect(found).toHaveLength(1);
      expect(found[0]).toContain("require('../../../models/SPVAsset')");
      expect(found[0]).toContain("'models/SPVasset.js'");
    });

    it('flags the other spelling from the same issue', () => {
      expect(findCaseMismatchedRequiresInSource(
        "const SPVAsset = require('../../models/SPVAsset');",
        'tests/security/paymentAmountAndTenancyStrip.test.js',
        tracked
      )).toHaveLength(1);
    });

    it('does NOT flag the corrected spelling', () => {
      // The opposite vacuity: a matcher flagging everything would satisfy the
      // cases above while being useless.
      expect(findCaseMismatchedRequiresInSource(
        "const SPVAsset = require('../../../models/SPVasset');",
        'tests/unit/controllers/listEndpointCompanyScoping.test.js',
        tracked
      )).toEqual([]);
    });

    it('does NOT flag a correct require of a differently-cased sibling', () => {
      // `SPVAssetModel` and `SPVasset` both exist with different case. Requiring
      // either one correctly must stay green, or the guard would force the two
      // models to be renamed.
      expect(findCaseMismatchedRequiresInSource(
        "const SPVAsset = require('../models/SPVAssetModel');",
        'controllers/SPVNested.js',
        tracked
      )).toEqual([]);
    });

    it('resolves a directory index and a .json extension', () => {
      expect(findCaseMismatchedRequiresInSource(
        "require('../services/sub'); require('../config/pricing');",
        'controllers/x.js',
        tracked
      )).toEqual([]);
      expect(findCaseMismatchedRequiresInSource(
        "require('../services/Sub');",
        'controllers/x.js',
        tracked
      )).toHaveLength(1);
    });

    it('does NOT flag a bare package specifier', () => {
      expect(findCaseMismatchedRequiresInSource(
        "const express = require('express'); const { v4 } = require('uuid');",
        'app.js',
        tracked
      )).toEqual([]);
    });

    it('does NOT flag a specifier with no tracked counterpart at any case', () => {
      // A generated or untracked target is not this guard's business, and
      // flagging it is how a ratchet acquires the long exception list that
      // makes it worthless (#1235).
      expect(findCaseMismatchedRequiresInSource(
        "require('../dist/generated/bundle');",
        'controllers/x.js',
        tracked
      )).toEqual([]);
    });

    it('reports the file and line it was given', () => {
      const src = ['// 1', '// 2', "require('../models/SPVAsset');"].join('\n');

      expect(findCaseMismatchedRequiresInSource(src, 'controllers/sample.js', tracked)[0])
        .toContain('controllers/sample.js:3');
    });

    describe('the string-literal skip', () => {
      // This skip is the one place the matcher deliberately looks away, so it
      // needs its own cases in BOTH directions — an unexercised exemption is
      // how a guard acquires a blind spot nobody can see (#1512's shape).
      it('does NOT flag an offending specifier quoted as sample text', () => {
        // Exactly what this file's own fixtures look like. Before this skip
        // existed, the guard flagged itself the moment it was git-tracked.
        const src = 'expect(find("const x = require(\'../models/SPVAsset\');")).toHaveLength(1);';

        expect(findCaseMismatchedRequiresInSource(src, 'tests/security/x.test.js', tracked))
          .toEqual([]);
      });

      it('does NOT flag one where the opening quote is far from the require', () => {
        // The case that defeated the first attempt at this skip, which only
        // looked at the two characters before `require` and so saw `= ` rather
        // than a quote. This is the literal shape of this file's own line 254,
        // so without this case the guard regresses into flagging itself.
        const src = '  "const SPVAsset = require(\'../../models/SPVAsset\');",';

        expect(findCaseMismatchedRequiresInSource(src, 'tests/security/x.test.js', tracked))
          .toEqual([]);
      });

      it('STILL flags a real require on a line that also contains a string', () => {
        // The opposite risk: a skip keyed too loosely would swallow real
        // offenders. Anchored on a quote immediately before `require`, so a
        // quote elsewhere on the line does not grant an exemption.
        const src = "const label = 'spv asset'; const M = require('../models/SPVAsset');";

        expect(findCaseMismatchedRequiresInSource(src, 'controllers/x.js', tracked))
          .toHaveLength(1);
      });

      it('STILL flags a real require that follows a comment mentioning quotes', () => {
        const src = [
          "// see 'models/SPVAsset' below",
          "const M = require('../models/SPVAsset');",
        ].join('\n');

        expect(findCaseMismatchedRequiresInSource(src, 'controllers/x.js', tracked))
          .toHaveLength(1);
      });
    });
  });

  describe('the premise this guard rests on', () => {
    it('git disagrees with the filesystem about models/SPVAsset.js', () => {
      // This is the whole reason the guard consults git rather than fs. If this
      // ever inverts — the host becomes case-sensitive, or the file is really
      // added — the guard is still correct but this comment would be stale, so
      // pin it rather than describe it.
      const tracked = trackedFiles();

      expect(tracked.has('models/SPVasset.js')).toBe(true);
      expect(tracked.has('models/SPVAsset.js')).toBe(false);
    });

    it('the two SPV asset models are distinct files on distinct tables', () => {
      // #1622's retraction turned on exactly this, and a future reader
      // comparing the two names will want it stated rather than re-derived.
      // Distinct tables, so this is NOT a shared-physical-table leak (#1636).
      const assetModel = fs.readFileSync(path.join(REPO_ROOT, 'models/SPVAssetModel.js'), 'utf8');
      const asset = fs.readFileSync(path.join(REPO_ROOT, 'models/SPVasset.js'), 'utf8');

      expect(assetModel).toContain("tableName: 'spv_asset_models'");
      expect(asset).toContain("tableName: 'spv_assets'");
    });
  });
});
