/**
 * Issue #1593: TypeScript changes in packages/opencap-mcp shipped unverified —
 * no typecheck, and the package's own tests never ran from the repo root.
 *
 * Three PRs touching money-moving and cap-table-mutating MCP tools (#1538,
 * #1552, #1589) were merged on read-plus-reasoning alone. All three do in fact
 * compile and pass — I ran `tsc` and the package suite against current main
 * before changing anything (0 errors, 9/9 suites, 208/208 tests). The problem
 * was never the code; it was that nothing in the loop could produce that
 * evidence, so the verification floor for a `.ts` change was "it parses" while
 * the floor for a `.js` change was "the suite runs and failing suites were
 * diffed both ways".
 *
 * TWO CORRECTIONS to the issue's diagnosis, both of which change the fix:
 *
 *   1. The toolchain was never actually missing. `packages/opencap-mcp` already
 *      declares `typescript: ^5.3.0` in its OWN devDependencies — it simply was
 *      not installed in the agent worktrees. `npm --prefix packages/opencap-mcp
 *      ci` takes about a second. So no root devDependency is needed, which also
 *      removes the repo-wide decision the issue was (correctly) reluctant to
 *      make unilaterally.
 *
 *   2. The three reported `SyntaxError` suites are NOT broken, and are not
 *      "invisible to CI's root suite" by way of failing. The root config's
 *      `testMatch` is `**\/*.test.js` only, so it never collected a `.ts` test
 *      at all — verified: `jest --config config/jest.config.js --listTests`
 *      returns zero paths under `opencap-mcp`. The SyntaxErrors came from a
 *      bare `npx jest packages/opencap-mcp`, which bypasses the project config.
 *      The suite was ABSENT, not failing — and those same three files pass
 *      under the package's own jest.
 *
 * WHY THE FIX DELEGATES RATHER THAN ADDING A TS TRANSFORM TO ROOT JEST.
 * Teaching the root config to collect `.ts` would put ts-jest into the module
 * resolution path of all ~400 JS suites. That is a real stability risk to the
 * main suite for no benefit, since the package's own jest already runs these
 * tests correctly. So the root exposes scripts that delegate to it.
 *
 * This guard asserts the scripts exist and stay wired, so the gap cannot
 * silently come back — the same ratchet discipline as #913/#1235's KNOWN_UNSCOPED
 * and #1494's route-mount ledger. It deliberately does NOT run tsc itself: that
 * needs `npm ci` inside the package, which is not this suite's job and would
 * make an unrelated test slow and network-dependent.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const rootPkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
);
const mcpDir = path.join(repoRoot, 'packages', 'opencap-mcp');

describe('#1593 the MCP package is verifiable from the repo root', () => {
  it('the package still exists where the scripts point', () => {
    expect(fs.existsSync(path.join(mcpDir, 'package.json'))).toBe(true);
  });

  it('the package brings its own TypeScript, so no root devDependency is needed', () => {
    const mcpPkg = JSON.parse(
      fs.readFileSync(path.join(mcpDir, 'package.json'), 'utf8')
    );
    const dev = mcpPkg.devDependencies || {};
    // If this ever stops being true, `typecheck:mcp` would silently stop
    // typechecking — the exact failure mode #1593 reported, back again.
    expect(dev.typescript).toBeDefined();
    // And the build script the root delegates to has to be the compiler.
    expect(mcpPkg.scripts && mcpPkg.scripts.build).toBe('tsc');
    expect(mcpPkg.scripts && mcpPkg.scripts.test).toBeDefined();
  });

  describe('root scripts that make the floor reachable', () => {
    const required = ['mcp:install', 'typecheck:mcp', 'test:mcp', 'verify:mcp'];

    required.forEach((name) => {
      it(`npm run ${name} exists`, () => {
        expect(rootPkg.scripts[name]).toBeDefined();
        expect(String(rootPkg.scripts[name]).trim()).not.toBe('');
      });
    });

    it('typecheck:mcp actually invokes the package build, not a no-op', () => {
      const s = rootPkg.scripts['typecheck:mcp'];
      expect(s).toContain('packages/opencap-mcp');
      expect(s).toMatch(/run build|tsc/);
    });

    it('test:mcp actually invokes the package test run', () => {
      const s = rootPkg.scripts['test:mcp'];
      expect(s).toContain('packages/opencap-mcp');
      expect(s).toMatch(/test/);
    });

    it('verify:mcp chains install, typecheck and tests', () => {
      const s = rootPkg.scripts['verify:mcp'];
      expect(s).toContain('mcp:install');
      expect(s).toContain('typecheck:mcp');
      expect(s).toContain('test:mcp');
    });
  });

  /**
   * The deliberate non-change, pinned so a future "helpful" edit does not
   * introduce the stability risk explained in the header. If someone decides
   * root jest SHOULD transform TypeScript, that is a legitimate choice — but it
   * must be a deliberate one that updates this test, not a silent side effect
   * of another change.
   */
  it('root jest still collects only .js tests (no ts-jest in the main suite)', () => {
    const cfg = require(path.join(repoRoot, 'config', 'jest.config.js'));
    const patterns = cfg.testMatch || [];
    expect(patterns.length).toBeGreaterThan(0);
    patterns.forEach((p) => {
      expect(p).toMatch(/\.test\.js$/);
    });
    // No TS transform wired into the root config.
    const transform = cfg.transform || {};
    Object.keys(transform).forEach((k) => {
      expect(k).not.toMatch(/tsx?\$?\)?$/);
    });
  });
});
