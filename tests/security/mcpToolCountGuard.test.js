/**
 * Issue #1856: `public/.well-known/mcp-servers.json` advertised `"tools": 29`
 * while `packages/opencap-mcp` registers 69. MCP directories and agent clients
 * read that document to decide whether to install this server, and the tool
 * count is one of the few comparable numbers in it — so the stale value
 * undersold the integration by a factor of ~2.4 to every consumer of the
 * document, live in production.
 *
 * It had no guard. The number was correct when written and decayed silently as
 * tools were added, which is the same failure mode as #1842's missing discovery
 * files: a factual claim about the package with nothing recomputing it.
 *
 * WHAT THIS FILE ASSERTS, AND WHY IT IS NOT A WIRING TEST.
 * #1697's dist guard deliberately asserts only that its check script stays
 * wired, because the comparison it delegates needs a `tsc` build and `npm ci`
 * inside the package. That constraint does not apply here: the count is derived
 * by reading source text, which costs nothing and needs no install. So this
 * file recomputes the count and compares it to the advertised one directly —
 * the thing that can actually break — and keeps the wiring assertions only as
 * a secondary ratchet.
 *
 * That distinction is the whole value. A test that checked only "the script
 * exists and npm run points at it" would have passed on the day #1856 was
 * filed, with the wrong number live in production. Asserting the count itself
 * means this suite goes red the moment a 70th tool is added without updating
 * the document, which is the event that caused the bug.
 */

const fs = require('fs');
const path = require('path');

const {
  countMcpTools,
  readAdvertisedToolCount,
  readRegisteredArrayNames,
  DISCOVERY_FILE,
  TOOLS_DIR,
} = require('../../scripts/lib/mcp-tool-count');

const repoRoot = path.resolve(__dirname, '..', '..');
const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const checkScript = path.join(repoRoot, 'scripts', 'check-mcp-tool-count.js');
const mcpPkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'packages', 'opencap-mcp', 'package.json'), 'utf8')
);
const mcpPkgName = mcpPkg.name;

describe('#1856 the advertised MCP tool count matches the package', () => {
  it('mcp-servers.json advertises exactly the number of tools the server registers', () => {
    const { advertised } = readAdvertisedToolCount();
    const { count } = countMcpTools();

    // The assertion that would have caught #1856: 29 !== 69.
    expect(advertised).toBe(count);
  });

  it('the advertised count is an integer, not a string or a range', () => {
    // A directory that parses this field numerically silently drops a string.
    const { advertised } = readAdvertisedToolCount();
    expect(Number.isInteger(advertised)).toBe(true);
    expect(advertised).toBeGreaterThan(0);
  });

  /**
   * ANTI-VACUITY FLOOR.
   *
   * The risk with a derive-and-compare test is that the derivation quietly
   * starts returning something degenerate — 0 tools, or 1 array — at which
   * point `advertised === count` can still be made to pass by "fixing" the
   * document to the degenerate value, and the guard becomes a rubber stamp.
   *
   * So pin the shape of the derivation against the real package, not against a
   * proxy for it. These floors are deliberately well below today's values (18
   * arrays, 69 tools) so that ordinary growth does not touch this file, but far
   * enough above zero that a broken parse cannot slip through.
   *
   * The per-array floor matters most: a parse that found the arrays but read no
   * tools from one of them would under-report by exactly the amount that is
   * hardest to notice.
   */
  describe('the derivation cannot degenerate into a rubber stamp', () => {
    it('reads every tool array that server.ts actually registers', () => {
      const arrays = readRegisteredArrayNames();
      const { perArray } = countMcpTools();

      expect(arrays.length).toBeGreaterThanOrEqual(15);
      // Nothing registered may be skipped, in either direction.
      expect(perArray.map((a) => a.array).sort()).toEqual([...arrays].sort());
    });

    it('every registered array contributes at least one tool', () => {
      const { perArray } = countMcpTools();
      const empty = perArray.filter((a) => a.count === 0);
      expect(empty).toEqual([]);
    });

    it('the derived total is in the right order of magnitude', () => {
      const { count, names } = countMcpTools();
      expect(count).toBeGreaterThanOrEqual(50);
      // Names, not just a tally — a count built from nothing has no names.
      expect(names).toHaveLength(count);
      expect(new Set(names).size).toBe(count);
    });

    it('known tools resolve by name, so the parse is reading real declarations', () => {
      // Sampled across separate files, including the two that a
      // whole-file regex is most likely to mis-scan (documents.ts has the most
      // tools; reconciliation.ts is the newest addition, from #767).
      const { names } = countMcpTools();
      for (const tool of [
        'whoami',
        'list_stakeholders',
        'create_safe',
        'run_waterfall_analysis',
        'list_documents',
        'kyc_status',
      ]) {
        expect(names).toContain(tool);
      }
    });

    it('does not count `name:` keys that are not tool declarations', () => {
      // `name: z.string()` in a Zod schema and `name: input.name` in a handler
      // both appear in these files. If either were counted the total would
      // exceed the number of real tools, which the runtime registration
      // cross-check in the issue pinned at 69.
      const sources = fs
        .readdirSync(TOOLS_DIR)
        .filter((f) => f.endsWith('.ts'))
        .map((f) => fs.readFileSync(path.join(TOOLS_DIR, f), 'utf8'))
        .join('\n');

      const nonLiteralNameKeys = [...sources.matchAll(/\bname:\s*(?!')/g)].length;
      // Guard the guard: if this ever hits zero the assertion below proves
      // nothing, because there would be no decoys left to exclude.
      expect(nonLiteralNameKeys).toBeGreaterThan(0);

      const allNameKeys = [...sources.matchAll(/\bname:/g)].length;
      const { count } = countMcpTools();
      expect(count).toBeLessThan(allNameKeys);
    });
  });

  describe('the check stays runnable and wired', () => {
    it('the check script exists where the npm script points', () => {
      expect(fs.existsSync(checkScript)).toBe(true);
    });

    it('npm run check:mcp-tool-count invokes that script', () => {
      const s = rootPkg.scripts['check:mcp-tool-count'];
      expect(s).toBeDefined();
      expect(s).toContain('check-mcp-tool-count');
    });

    it('verify:mcp runs the count check, so a release path cannot skip it', () => {
      // Without this the script is one nobody runs — a guard that cannot fail,
      // in a different costume (#1235).
      expect(rootPkg.scripts['verify:mcp']).toContain('check:mcp-tool-count');
    });
  });

  describe('the facts that make a wrong count a real defect', () => {
    it('the document is served publicly, so the claim reaches consumers', () => {
      // If this file ever stops being published, this guard is scaffolding and
      // should be deleted rather than left running.
      expect(fs.existsSync(DISCOVERY_FILE)).toBe(true);
      expect(path.relative(repoRoot, DISCOVERY_FILE)).toBe(
        path.join('public', '.well-known', 'mcp-servers.json')
      );
    });

    it('the advertised server is the package this count is derived from', () => {
      const { server } = readAdvertisedToolCount();
      // Pin the identity link. Deriving a count from a package the document is
      // not describing would be a confidently wrong number.
      //
      // `name` is the logical server name (`opencap-mcp`, which is also the
      // `bin`), NOT the npm package name — public/mcp-server-card.json (#1842)
      // establishes that convention by carrying both fields separately. So the
      // link to assert is `package`.
      expect(server.package).toBe(mcpPkgName);
    });
  });

  /**
   * SECOND DEFECT IN THE SAME DOCUMENT, found by the identity assertion above
   * while fixing the count.
   *
   * `"install": "npm install -g opencap-mcp"` was a 404. `opencap-mcp` is the
   * `bin` name, not the package name; the published package is
   * `@opencapstack/mcp-server` (confirmed live: `npm view opencap-mcp` ->
   * E404, `npm view @opencapstack/mcp-server` -> 1.10.0).
   *
   * This is strictly worse than the wrong count that #1856 was filed for. A
   * stale count undersells the integration; a wrong install command makes the
   * advertised installation fail outright for anybody who follows it. Same
   * class of bug — an unguarded factual claim about the package, in the same
   * document, decaying unnoticed — so it is guarded here rather than deferred.
   *
   * public/mcp-server-card.json already had this right, which is what settles
   * the convention: `name` is the server/bin name, `package` is the npm name,
   * and `install` must name the latter.
   */
  describe('the advertised install command names a package that exists', () => {
    it('install names the published package, not the bin name', () => {
      const { server } = readAdvertisedToolCount();
      // The assertion that would have caught the 404.
      expect(server.install).toContain(mcpPkgName);
    });

    it('the bin name alone is never offered as the install target', () => {
      const { server } = readAdvertisedToolCount();
      const binNames = Object.keys(mcpPkg.bin || {});
      expect(binNames.length).toBeGreaterThan(0);

      for (const bin of binNames) {
        if (bin === mcpPkgName) continue;
        // `npm install -g <bin>` resolves a package named <bin>, which is a
        // different thing and here does not exist.
        expect(server.install).not.toMatch(
          new RegExp(`install\\s+(?:-g\\s+)?${bin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`)
        );
      }
    });

    it('agrees with mcp-server-card.json, which already named it correctly', () => {
      // Two discovery documents describing one package must not disagree —
      // whichever an agent reads first decides whether its install succeeds.
      const card = JSON.parse(
        fs.readFileSync(path.join(repoRoot, 'public', 'mcp-server-card.json'), 'utf8')
      );
      const { server } = readAdvertisedToolCount();

      expect(card.package).toBe(mcpPkgName);
      expect(server.package).toBe(card.package);
      expect(server.install).toBe(card.install);
      expect(server.name).toBe(card.name);
    });
  });
});
