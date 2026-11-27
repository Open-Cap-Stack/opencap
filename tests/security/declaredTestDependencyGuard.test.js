'use strict';

/**
 * Issue #1858 — ratchet: every third-party package a test suite actually
 * RESOLVES must be declared in `package.json`.
 *
 * THE BUG THIS EXISTS TO PREVENT
 *
 * `tests/security/numericAccumulationLedger.test.js:125` and
 * `tests/security/duplicateObjectKeys.test.js` both open with:
 *
 *   const { parse } = require('@babel/parser');
 *
 * and `@babel/parser` was declared nowhere. Not `dependencies`, not
 * `devDependencies`, not `optionalDependencies`, not `peerDependencies`:
 *
 *   dependencies            {}
 *   devDependencies         {}
 *   optionalDependencies    {}
 *   peerDependencies        {}
 *
 * It resolved only because npm hoisted a grandchild of `jest`'s own dependency
 * graph to the top level:
 *
 *   jest ^29.7.0 -> @jest/core -> ... -> babel-jest -> @babel/core -> @babel/parser
 *
 * That graph is not part of jest's public API and is not pinned, so a
 * `npm update jest`, a jest major bump, or any lockfile regeneration that
 * hoists differently removes it.
 *
 * WHY IT MATTERS MORE THAN A MISSING LINE IN A MANIFEST
 *
 * Those two suites are the only systemic detectors this repo has for its two
 * recurring silent-corruption families:
 *
 *   numericAccumulationLedger   string-concatenation of numeric row fields
 *                               (#1784/#1811 — 5 recurrences before anyone
 *                                built a detector at all)
 *   duplicateObjectKeys         shadowed duplicate object literal keys
 *                               (#1707 — #1658's guard was dead code)
 *
 * 41 assertions between them. And when the package goes missing they do not
 * go RED — they stop existing:
 *
 *   $ npx jest --config config/jest.config.js tests/security/numericAccumulationLedger.test.js
 *   FAIL tests/security/numericAccumulationLedger.test.js
 *     ● Test suite failed to run
 *       Cannot find module '@babel/parser' from '...'
 *
 *   Test Suites: 1 failed, 1 total
 *   Tests:       0 total
 *
 * `Tests: 0 total` is the failure mode CLAUDE.md names by name —
 * "indistinguishable from a clean pass" at a glance — and the same shape
 * #1793's case-sensitivity guard was built for. There is no test CI workflow
 * (`.github/workflows/` is `mcp-publish.yml` only) and per #1387 a full local
 * run already reports 282-286 order-dependent failures, so one extra
 * "Test suite failed to run" line is not a signal anyone separates from noise.
 *
 * WHY THIS ASSERTS AGAINST `package.json` AND NOT AGAINST RESOLVABILITY —
 * THE LOAD-BEARING CHOICE
 *
 * The obvious version of this guard is `expect(() => require(spec)).not.toThrow()`.
 * That guard is worthless in BOTH directions:
 *
 *   - it passed BEFORE this fix, because the accidental hoist made the require
 *     succeed — so it would never have caught the bug it exists for;
 *   - it keeps passing AFTER the hoist disappears only if the package is also
 *     declared, which is the thing we actually want asserted — so it measures
 *     the symptom's absence rather than the cause's.
 *
 * The declared set in `package.json` is the only oracle that distinguishes
 * "we asked for this package" from "npm happened to put it there", which is
 * exactly the distinction the bug turned on. Same reasoning #1793 gives for
 * consulting `git ls-files` instead of `fs.existsSync`.
 *
 * WHAT IS NOT A VIOLATION, AND WHY — measured, not assumed
 *
 * A sweep of all 926 `.js` files under `tests/` finds four bare specifiers
 * that `package.json` does not declare. Only one is a real resolution:
 *
 *   @babel/parser    REAL — top-level require, resolved for effect, 2 files.
 *                    This is the bug. Now declared.
 *
 *   neo4j-driver     NOT a violation. `jest.mock('neo4j-driver', factory)` in
 *                    the same file, so the require resolves to the factory and
 *                    the real package is never loaded. Phase 6 (#34) removed
 *                    Neo4j deliberately, and
 *                    tests/security/cypherQueryEndpointDisabled.test.js:254
 *                    ASSERTS it stays absent from package.json. Declaring it
 *                    would break that test and undo a migration.
 *
 *   mongoose         NOT a violation. Same deliberate absence (Phase 6).
 *                    Appears only inside assertion strings, comments, and one
 *                    try/catch at tests/migration/post-migration/zerodb-only.test.js:28
 *                    whose whole purpose is to prove the require FAILS. That
 *                    path is also in `testPathIgnorePatterns` already.
 *
 * So the rule cannot be "every bare specifier must be declared" — that would
 * demand installing two packages whose removal is a completed migration, and
 * the ratchet would be deleted by the first person it inconvenienced. The rule
 * is: declared, OR locally mocked, OR an explicitly-reasoned exception.
 *
 * SCOPE, STATED HONESTLY
 *
 * Covers static `require('pkg')` with a literal specifier in `.js` files under
 * `tests/`. It does NOT catch:
 *   - a computed specifier (`require(someVar)`) — the #1676/#1033 blind spot,
 *     and it is the same one here: a package name held in a variable is
 *     invisible to this guard
 *   - `import` statements (this codebase is CommonJS; none present today)
 *   - a package declared but at a version incompatible with how tests use it
 *   - production code requiring something undeclared (different directory;
 *     worth its own guard if it ever happens, but today `@babel/parser` is
 *     required from `tests/` only — grep across services/controllers/models/
 *     utils/middleware/jobs returns nothing)
 *
 * A tripwire for the shape that actually bit us, not a proof of absence. Said
 * plainly because #1590, #1235 and #1844 are all guards that were believed
 * stronger than they were.
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const REPO_ROOT = path.resolve(__dirname, '../..');
const TESTS_DIR = path.join(REPO_ROOT, 'tests');

/**
 * Packages a test may require without declaring, each with the reason it is
 * legitimate. A bare list is #1748's failure mode verbatim ("the guard built
 * for this family is itself a fixed list"), so the reason is mandatory and
 * every entry names the mechanism that makes the require safe.
 *
 * KEEP THIS SHRINKING. "It works today" is not a reason.
 */
const DELIBERATELY_UNDECLARED = new Map([
  [
    'mongoose',
    'Removed by the ZeroDB migration (Phase 6, #34). Appears in tests only '
      + 'inside assertion strings and a try/catch that proves the require FAILS '
      + '(tests/migration/post-migration/zerodb-only.test.js:28). Declaring it '
      + 'would reinstall a dependency whose removal is the completed migration.',
  ],
  [
    'neo4j-driver',
    'Removed by the ZeroDB migration (Phase 6, #34). Every test require is '
      + 'satisfied by a jest.mock factory in the same file, so the real package '
      + 'is never loaded. tests/security/cypherQueryEndpointDisabled.test.js:254 '
      + 'actively ASSERTS it stays absent from package.json.',
  ],
]);

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

function listTestFiles(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.js')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/**
 * The package name a specifier belongs to. `@scope/name/deep/path` -> `@scope/name`,
 * `pkg/sub` -> `pkg`. Returns null for anything that is not a bare specifier.
 */
function packageNameOf(spec) {
  if (typeof spec !== 'string' || spec === '') return null;
  if (spec.startsWith('.') || spec.startsWith('/')) return null;
  if (spec.startsWith('node:')) return null;
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

const BUILTINS = new Set(require('module').builtinModules);

/**
 * WHY AN AST AND NOT A REGEX — measured, after the regex version failed.
 *
 * The first cut of this guard scanned source text for `require('x')`. It
 * reported three violations, and all three were false:
 *
 *   tests/security/caseSensitiveRequireGuard.test.js:133   '…'
 *   (this file, header comment)                            'pkg'
 *   (this file, a JSDoc line)                              'literal'
 *
 * Every one was prose — a `require('pkg')` written inside a doc comment, and an
 * ellipsis inside #1793's documentation. None was code. A guard whose output is
 * mostly noise is a guard people learn to ignore, which is the #1235 drift this
 * repo has already paid for once.
 *
 * `@babel/parser` sees comments and string contents as what they are, so they
 * cannot be mistaken for calls. That it is the very package this issue is about
 * is a convenience, not the reason: the two sibling detectors
 * (numericAccumulationLedger, duplicateObjectKeys) already parse for exactly
 * this reason, and a third hand-rolled text scan would be a fourth local copy
 * of a solved problem — the #1784/#1779 shape.
 */
function parseFile(source, file) {
  return parse(source, {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    errorRecovery: true,
    plugins: ['jsx', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator'],
    sourceFilename: file,
  });
}

/**
 * Walk every node, calling `visit` on each. Deliberately generic rather than
 * using @babel/traverse: traverse is a SECOND undeclared transitive package,
 * and depending on one while fixing exactly that bug would be absurd.
 */
function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkAst(child, visit);
    return;
  }
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments') continue;
    const value = node[key];
    if (value && typeof value === 'object') walkAst(value, visit);
  }
}

/** A literal string argument, or null if the argument is computed. */
function literalArg(call) {
  const arg = call.arguments && call.arguments[0];
  if (!arg) return null;
  if (arg.type === 'StringLiteral') return arg.value;
  // A template literal with no interpolation is still a literal.
  if (arg.type === 'TemplateLiteral' && arg.expressions.length === 0 && arg.quasis.length === 1) {
    return arg.quasis[0].value.cooked;
  }
  return null;
}

function isCalleeNamed(call, name) {
  return call.callee && call.callee.type === 'Identifier' && call.callee.name === name;
}

function isJestMockCall(call) {
  const c = call.callee;
  return (
    c
    && c.type === 'MemberExpression'
    && c.object.type === 'Identifier'
    && c.object.name === 'jest'
    && c.property.type === 'Identifier'
    && ['mock', 'doMock', 'unstable_mockModule'].includes(c.property.name)
  );
}

/** `require('literal')` call sites, with their 1-based line numbers. */
function bareRequires(source, file = 'unknown.js') {
  const found = [];
  let ast;
  try {
    ast = parseFile(source, file);
  } catch (e) {
    // A file this repo's own jest can parse but babel cannot is itself worth
    // knowing about, so surface it rather than treating it as "no requires".
    throw new Error(`${file}: could not parse for dependency scan — ${e.message}`);
  }
  walkAst(ast.program, (node) => {
    if (node.type !== 'CallExpression') return;
    if (!isCalleeNamed(node, 'require')) return;
    const spec = literalArg(node);
    const pkg = packageNameOf(spec);
    if (!pkg) return;
    if (BUILTINS.has(pkg)) return;
    found.push({ pkg, spec, line: node.loc ? node.loc.start.line : 0 });
  });
  return found;
}

/** Packages this file replaces with a `jest.mock(...)` factory. */
function locallyMocked(source, file = 'unknown.js') {
  const mocked = new Set();
  const ast = parseFile(source, file);
  walkAst(ast.program, (node) => {
    if (node.type !== 'CallExpression') return;
    if (!isJestMockCall(node)) return;
    const pkg = packageNameOf(literalArg(node));
    if (pkg) mocked.add(pkg);
  });
  return mocked;
}

function declaredPackages() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {}),
    ...Object.keys(pkg.peerDependencies || {}),
  ]);
}

/**
 * Memoised, because three tests consult the scan and parsing 926 files each
 * time took ~18s. A guard slow enough to be annoying is a guard someone
 * eventually excludes from the run, which would reproduce this issue's own
 * failure mode — a detector that silently stops detecting.
 */
let cachedScan = null;

function collectViolations() {
  if (cachedScan) return cachedScan;
  const declared = declaredPackages();
  const violations = [];
  const files = listTestFiles(TESTS_DIR);

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const rel = path.relative(REPO_ROOT, file);
    const mocked = locallyMocked(source, rel);
    for (const req of bareRequires(source, rel)) {
      if (declared.has(req.pkg)) continue;
      if (mocked.has(req.pkg)) continue;
      if (DELIBERATELY_UNDECLARED.has(req.pkg)) continue;
      violations.push({
        file: path.relative(REPO_ROOT, file),
        line: req.line,
        pkg: req.pkg,
      });
    }
  }
  cachedScan = { violations, fileCount: files.length };
  return cachedScan;
}

// ---------------------------------------------------------------------------
// The ratchet
// ---------------------------------------------------------------------------

describe('#1858 — tests may only require packages package.json declares', () => {
  it('scans a non-trivial number of test files (so a green is not vacuous)', () => {
    const { fileCount } = collectViolations();
    // 926 at the time of writing. A floor well below that catches the case
    // where the walk silently finds nothing — #1355/#1590's shape, a guard
    // that measures zero and reports success.
    expect(fileCount).toBeGreaterThan(500);
  });

  it('finds the two detector suites it was built to protect', () => {
    // If these files are renamed or deleted, this guard's premise changed and
    // somebody should read the header rather than see a silent green.
    const ledger = path.join(TESTS_DIR, 'security/numericAccumulationLedger.test.js');
    const dupKeys = path.join(TESTS_DIR, 'security/duplicateObjectKeys.test.js');
    expect(fs.existsSync(ledger)).toBe(true);
    expect(fs.existsSync(dupKeys)).toBe(true);

    // And that they are still the thing this is about: a bare require of a
    // parser, not a relative helper.
    for (const f of [ledger, dupKeys]) {
      const src = fs.readFileSync(f, 'utf8');
      expect(bareRequires(src, f).some((r) => r.pkg === '@babel/parser')).toBe(true);
    }
  });

  it('has no undeclared, unmocked, unexcepted package require anywhere under tests/', () => {
    const { violations } = collectViolations();
    const report = violations
      .map((v) => `  ${v.file}:${v.line}  requires '${v.pkg}'`)
      .join('\n');
    expect(violations).toEqual([]);
    // Unreachable when the expectation above holds; present so a failure in a
    // future refactor still prints the sites rather than "[] !== [ ... ]".
    if (violations.length) throw new Error(`Undeclared test dependencies:\n${report}`);
  });

  it('@babel/parser specifically is declared, since two detectors load it for effect', () => {
    const declared = declaredPackages();
    expect(declared.has('@babel/parser')).toBe(true);
  });

  it('every exception carries a reason, not just a name', () => {
    for (const [pkg, reason] of DELIBERATELY_UNDECLARED) {
      expect(typeof reason).toBe('string');
      // Long enough to be an argument rather than a label. "it is fine" does
      // not survive being read aloud, and that is the bar #1748 asks for.
      expect(reason.length).toBeGreaterThan(80);
      expect(pkg).toEqual(expect.any(String));
    }
  });

  it('keys on "declared", not on "happens to resolve" — the two are different sets', () => {
    // The anti-vacuity case for this whole file. `@babel/parser` RESOLVED FINE
    // throughout the entire bug, so a resolvability-based guard would have been
    // green the whole time and caught nothing. Prove the two oracles genuinely
    // differ right now, by exhibiting a package that resolves and is still not
    // declared: `@babel/core`, hoisted by jest exactly as `@babel/parser` was.
    let coreResolves = true;
    try {
      require.resolve('@babel/core');
    } catch (e) {
      coreResolves = false;
    }

    expect(coreResolves).toBe(true);
    expect(declaredPackages().has('@babel/core')).toBe(false);

    // And it is correctly NOT a violation, because nothing under tests/
    // requires it — which is only expressible by a guard keyed on require
    // sites rather than on the contents of node_modules.
    const { violations } = collectViolations();
    expect(violations.filter((v) => v.pkg === '@babel/core')).toEqual([]);
  });

  it('reads code, not prose — a require() written inside a comment is not a dependency', () => {
    // Regression test for a real false-positive this guard shipped with on its
    // first cut. A source-text regex flagged three sites, all of them prose:
    // `require('pkg')` inside a doc comment here, and an ellipsis inside
    // #1793's documentation. Parsing fixed it; this pins that it stays fixed,
    // because a text scan is the obvious "simplification" a later reader might
    // apply to this file.
    const prose = [
      "// const x = require('definitely-not-installed-a');",
      '/**',
      " * Historically this did require('definitely-not-installed-b').",
      ' */',
      "const re = /require\\(['\"]([^'\"]+)['\"]\\)/g;",
      "const s = \"require('definitely-not-installed-c')\";",
      "const real = require('fs');",
    ].join('\n');

    const found = bareRequires(prose, 'synthetic.js').map((r) => r.pkg);

    // `fs` is a builtin and filtered; the three fakes are comments/strings.
    expect(found).toEqual([]);
    for (const fake of ['definitely-not-installed-a', 'definitely-not-installed-b', 'definitely-not-installed-c']) {
      expect(prose).toContain(fake); // the text really is present...
      expect(found).not.toContain(fake); // ...and correctly not reported
    }
  });

  it('still sees a real require when one is present (the matching control)', () => {
    // The other half of the test above: proving it ignores prose is only
    // meaningful alongside proving it does not ignore everything.
    const real = "const { parse } = require('@babel/parser');\nrequire('some-undeclared-thing');";
    const found = bareRequires(real, 'synthetic.js').map((r) => r.pkg);
    expect(found).toEqual(['@babel/parser', 'some-undeclared-thing']);
  });

  it('treats a computed specifier as out of scope rather than reporting garbage', () => {
    // Stated as a test because it is a real blind spot and the header claims
    // it: a package name held in a variable is invisible here, the same
    // #1676/#1033 shape where a model name passed as a variable defeated a
    // sweep. Better recorded in an assertion than in a sentence nobody runs.
    const computed = 'const n = "lodash";\nconst m = require(n);\nrequire(`@scope/${n}`);';
    expect(bareRequires(computed, 'synthetic.js')).toEqual([]);
  });

  it('counts a jest.mock’d package as satisfied, with a literal specifier only', () => {
    const mocked = "jest.mock('neo4j-driver', () => ({}));\njest.mock(someVar, () => ({}));";
    const names = locallyMocked(mocked, 'synthetic.js');
    expect(names.has('neo4j-driver')).toBe(true);
    expect(names.size).toBe(1);
  });
});
