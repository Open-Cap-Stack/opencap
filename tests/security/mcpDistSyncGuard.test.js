/**
 * Issue #1697: `packages/opencap-mcp` commits a built `dist/` and PUBLISHES it.
 * `package.json` carries `"bin": {"opencap-mcp": "dist/index.js"}`, `"main":
 * "./dist/index.js"` and `"files": ["dist", …]`, and the root `.gitignore`
 * deliberately un-ignores `packages/opencap-mcp/dist/**` ("Allow MCP package
 * compiled output so Railway can serve it"). So `dist/` is the shipped product
 * and `src/` is read only by tsc and the package's own tests.
 *
 * Nothing checked that the two agree, and it drifted three times:
 * #1582 fixed in src -> rebuilt by #1598 -> STILL stale -> rebuilt by #1605.
 * Six commits in 30 days touched `src/` without touching `dist/`, two of them
 * #1532's money-confirmation gates. Because the package tests compile `src`
 * (`ts-jest`), a green suite is not evidence that `dist` carries the fix — the
 * same false-clean shape as #1494's green-tests-over-unloadable-code.
 *
 * WHY THIS FILE DOES NOT ITSELF REBUILD.
 * `tests/security/mcpTypecheckReachableGuard.test.js` (#1593) made a deliberate
 * call not to run tsc from the root suite: it needs `npm ci` inside the package
 * and "would make an unrelated test slow and network-dependent". That reasoning
 * is unchanged here, so the rebuild-and-compare lives in
 * `scripts/check-mcp-dist-sync.js`, wired into the existing `verify:mcp` chain,
 * and this file asserts only that the wiring stays put — the same delegation
 * that guard chose, for the same reason.
 *
 * What that buys: the comparison is decidable and runs where a build already
 * happens, while the root suite keeps a cheap ratchet so the check cannot be
 * quietly unhooked. What it does NOT buy: this file alone cannot tell you
 * whether `dist/` is stale right now. Run `npm run check:mcp-dist` for that.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const mcpDir = path.join(repoRoot, 'packages', 'opencap-mcp');
const checkScript = path.join(repoRoot, 'scripts', 'check-mcp-dist-sync.js');

describe('#1697 the committed MCP dist/ stays checkable against src/', () => {
  it('the dist-sync check script exists where the npm script points', () => {
    expect(fs.existsSync(checkScript)).toBe(true);
  });

  it('npm run check:mcp-dist exists and invokes that script', () => {
    const s = rootPkg.scripts['check:mcp-dist'];
    expect(s).toBeDefined();
    expect(s).toContain('check-mcp-dist-sync');
  });

  it('verify:mcp runs the dist check, so a build path cannot skip it', () => {
    // Without this, the check is a script nobody runs — the same failure mode
    // as a guard that cannot fail, in a different costume (#1235).
    expect(rootPkg.scripts['verify:mcp']).toContain('check:mcp-dist');
  });

  /**
   * The publish surface is the whole reason staleness matters. If `dist/` ever
   * stops being the published artifact, this guard is pointless scaffolding and
   * should be deleted rather than left running — so pin the three facts that
   * make it meaningful, and let a deliberate change here be deliberate.
   */
  describe('the facts that make a stale dist/ a shipping bug', () => {
    const mcpPkg = JSON.parse(fs.readFileSync(path.join(mcpDir, 'package.json'), 'utf8'));

    it('dist/ is what the published package resolves to', () => {
      expect(mcpPkg.main).toMatch(/dist\//);
      expect(Object.values(mcpPkg.bin || {}).join(' ')).toMatch(/dist\//);
      expect(mcpPkg.files || []).toContain('dist');
    });

    it('dist/ is tracked in git rather than ignored', () => {
      const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8');
      expect(gitignore).toMatch(/^!packages\/opencap-mcp\/dist\/\*\*$/m);
    });

    it('the build is still plain tsc into ./dist, as the check script assumes', () => {
      expect(mcpPkg.scripts.build).toBe('tsc');
      const tsconfig = JSON.parse(fs.readFileSync(path.join(mcpDir, 'tsconfig.json'), 'utf8'));
      expect(tsconfig.compilerOptions.outDir).toBe('./dist');
      // The check script overrides outDir ONLY. If map emission is ever turned
      // off here, the committed .js files lose their `//# sourceMappingURL`
      // footer and the comparison must be re-derived rather than silently
      // comparing different shapes — this is the exact mistake that made the
      // script's first version report all 52 files as stale.
      expect(tsconfig.compilerOptions.sourceMap).toBe(true);
      expect(tsconfig.compilerOptions.declaration).toBe(true);
    });
  });

  /**
   * A correctness property of the check itself, asserted here because the
   * script's own failure mode is a FALSE POSITIVE, and a false positive on a
   * build guard gets the guard switched off.
   */
  it('the check script compares product files only, never source maps', () => {
    const src = fs.readFileSync(checkScript, 'utf8');
    expect(src).toMatch(/PRODUCT_EXTENSIONS\s*=\s*\['\.js',\s*'\.d\.ts'\]/);
    // `.d.ts.map` also ends in `.d.ts`-adjacent text, so the `.map` rejection
    // has to come first; pin that ordering rather than trusting it.
    const isProduct = src.slice(src.indexOf('function isProductFile'));
    expect(isProduct.indexOf(".endsWith('.map')")).toBeLessThan(
      isProduct.indexOf('PRODUCT_EXTENSIONS.some')
    );
  });

  it('the check script builds to a scratch dir, never over the committed tree', () => {
    const src = fs.readFileSync(checkScript, 'utf8');
    expect(src).toContain('mkdtempSync');
    // `typecheck:mcp` is plain `tsc`, which writes straight into the committed
    // dist/. A checker that did the same would mutate tracked files as a side
    // effect of checking them, which is a plausible mechanism for how this
    // drift survived three rounds of people looking at it.
    expect(src).toMatch(/execFileSync\('npx',\s*\['tsc',\s*'--outDir',\s*scratch\]/);
  });
});
