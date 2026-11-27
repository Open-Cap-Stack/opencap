/**
 * Issue #1804: `@opencapstack/mcp-server@1.10.0` was the version on npm AND the
 * version in `packages/opencap-mcp/package.json`, so every check in this repo
 * agreed the package was fine — while the published tarball predated #1532 and
 * #1552 and contained ZERO confirmation gates. `dist/confirm.js` was absent
 * from it entirely, and the published `mercury_send_payment` sent real money
 * with no confirm step.
 *
 * Measured straight off the registry:
 *
 *     committed dist   18 gate(s), confirm.js present
 *     published        0 gate(s),  confirm.js ABSENT
 *
 * FOUR CHECKS PASSED ON THAT STATE, each measuring a different boundary than
 * the one that mattered:
 *
 *     npm view version vs package.json   1.10.0 == 1.10.0, "in sync"
 *     npm run test:mcp                   221 passing — compiles src
 *     npm run check:mcp-dist (#1697)     committed dist matches src
 *     prepublishOnly: npm run build      correct, but only on a real publish
 *
 * #1697's guard is working and is NOT the gap — it asserts the COMMITTED dist
 * matches src, which it does. It says nothing about the PUBLISHED artifact,
 * which is the dimension I failed to consider when I built it. I am recording
 * that plainly because the lesson is mine: closing one boundary made the
 * remaining one look closed too.
 *
 * WHY THIS FILE DOES NOT ITSELF HIT THE REGISTRY
 *
 * #1593 made a deliberate call that the root suite must not become
 * network-dependent (`mcpTypecheckReachableGuard`'s header: running tsc there
 * "would make an unrelated test slow and network-dependent"), and #1697
 * followed it. Same reasoning, harder — `npm pack` against the public registry
 * in a unit suite would be slow and flaky offline. So the comparison lives in
 * `scripts/check-mcp-published.js` and this file asserts the wiring stays put,
 * plus the properties of the script that make it trustworthy.
 *
 * The script SKIPS (exit 0) rather than failing when the registry is
 * unreachable, and reports-without-failing when the versions legitimately
 * differ. A guard that goes red offline or red between releases gets ignored,
 * and an ignored guard is worse than none.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const checkScript = path.join(repoRoot, 'scripts', 'check-mcp-published.js');

describe('#1804 the published MCP artifact stays comparable to the tree', () => {
  it('the check script exists where the npm script points', () => {
    expect(fs.existsSync(checkScript)).toBe(true);
  });

  it('npm run check:mcp-published exists and invokes it', () => {
    const s = rootPkg.scripts['check:mcp-published'];
    expect(s).toBeDefined();
    expect(s).toContain('check-mcp-published');
  });

  it('verify:mcp runs it, so a release path cannot skip it', () => {
    // Without this it is a script nobody runs — the same failure mode as a
    // guard that cannot fail, in a different costume (#1235).
    expect(rootPkg.scripts['verify:mcp']).toContain('check:mcp-published');
  });

  it('it runs AFTER the offline checks in the chain', () => {
    // It needs the network, so it must not gate check:mcp-dist, typecheck or
    // the package suite — those have to be able to run and fail on their own
    // merits offline.
    const chain = rootPkg.scripts['verify:mcp'];
    expect(chain.indexOf('check:mcp-published')).toBeGreaterThan(chain.indexOf('check:mcp-dist'));
    expect(chain.indexOf('check:mcp-published')).toBeGreaterThan(chain.indexOf('test:mcp'));
  });

  /**
   * Properties of the script itself. These are source assertions, which are
   * normally weak — but each one pins a decision whose reversal would make the
   * guard either useless or actively harmful, and the behavioural proof is
   * recorded in the PR rather than runnable here without the network.
   */
  describe('the script is trustworthy offline and between releases', () => {
    const src = fs.readFileSync(checkScript, 'utf8');

    it('skips rather than fails when the registry is unreachable', () => {
      // Verified behaviourally before shipping: with an unreachable registry it
      // prints "skipped" and exits 0. A guard that goes red offline is one
      // developers learn to ignore.
      expect(src).toMatch(/could not reach the registry/);
      expect(src).toMatch(/must not go red offline/);
    });

    it('reports rather than fails when local and published versions differ', () => {
      // The repo being ahead of npm is the NORMAL state between releases.
      // Failing on it would make the guard red by default.
      expect(src).toMatch(/an unreleased state, which is normal between releases/);
    });

    it('counts the real gate shape, not the word "confirm"', () => {
      // My first pass grepped /confirm/ and reported several tools as gated
      // because the word appears in their descriptions — a false negative on
      // the thing being measured. The gate is a `confirm:` input parameter
      // plus the confirmationRequired helper.
      expect(src).toMatch(/confirm:\\s\*z\\b\|confirmationRequired/);
      expect(src).not.toMatch(/match\(\/confirm\/g\)/);
    });

    it('leads its failure output with the confirmation gates, not the file list', () => {
      // A file list is not the headline when a money-adjacent safety control is
      // what went missing. Pinned because a later "tidy up the output" edit
      // would plausibly reorder it.
      const body = src.slice(src.indexOf('DIFFERS from the committed dist'));
      expect(body.indexOf('CONFIRMATION GATES')).toBeGreaterThan(-1);
      expect(body.indexOf('CONFIRMATION GATES')).toBeLessThan(
        body.indexOf('absent from the published package')
      );
    });

    it('says the resolution is a release decision, not a code fix', () => {
      // An agent reading a red guard must not conclude it should publish.
      // The npm publish hold is operator-only.
      expect(src).toMatch(/RELEASE DECISION, not a code fix/);
    });
  });

  /**
   * Anti-vacuity: every assertion above reads a file. If either path were
   * wrong, `readFileSync` throws rather than passing — but the `not.toMatch`
   * cases would pass on an empty string, so prove the content was really read.
   */
  it('the files under examination were actually read', () => {
    const src = fs.readFileSync(checkScript, 'utf8');
    expect(src.length).toBeGreaterThan(3000);
    expect(src).toMatch(/^#!\/usr\/bin\/env node/);
    expect(Object.keys(rootPkg.scripts).length).toBeGreaterThan(20);
  });
});
