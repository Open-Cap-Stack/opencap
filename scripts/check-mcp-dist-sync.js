#!/usr/bin/env node
/**
 * Issue #1697: packages/opencap-mcp commits a built `dist/` AND publishes it —
 * `package.json` carries `"bin": {"opencap-mcp": "dist/index.js"}`, `"main":
 * "./dist/index.js"` and `"files": ["dist", …]`, and `.gitignore` deliberately
 * un-ignores `packages/opencap-mcp/dist/**` ("Allow MCP package compiled output
 * so Railway can serve it"). So `dist/` is not a convenience artifact; it IS
 * the shipped product, and `src/` is read only by tsc and the package tests.
 *
 * Nothing checked that the two agree, and it has drifted three times:
 * #1582 fixed in src -> rebuilt by #1598 -> STILL stale -> rebuilt by #1605.
 *
 * WHY A SCRIPT RATHER THAN A JEST TEST THAT REBUILDS.
 * `tests/security/mcpTypecheckReachableGuard.test.js` (#1593) deliberately does
 * NOT run tsc from the root suite, because that needs `npm ci` inside the
 * package and "would make an unrelated test slow and network-dependent". That
 * reasoning applies here unchanged, so the rebuild lives in a script that the
 * existing `verify:mcp` chain calls, and the root suite asserts only that the
 * wiring stays put (tests/security/mcpDistSyncGuard.test.js).
 *
 * WHAT IS COMPARED, AND WHAT IS NOT.
 * Only `.js` and `.d.ts` — the product. Source maps (`.js.map`, `.d.ts.map`)
 * embed paths and differ spuriously between worktrees; comparing them would
 * make this guard fail for reasons that have nothing to do with staleness,
 * which is how guards get disabled.
 *
 * BUT THE MAPS ARE STILL *EMITTED*, deliberately — see buildToScratch. The
 * first version of this script passed `--sourceMap false --declarationMap
 * false` to avoid writing files it did not intend to read. That silently
 * removed the trailing `//# sourceMappingURL=…` line from every emitted `.js`,
 * so the comparison reported all 52 product files as stale — a 100% false
 * positive that looked exactly like a catastrophic finding. The scratch build
 * must therefore differ from the real one in `outDir` and nothing else.
 *
 * WHY NOT COMPARE COMMIT TIMESTAMPS.
 * My first pass used `git log -1 --format=%ct` per file. It did flag this
 * correctly, but it cannot tell a comment-only change from a behavioural one,
 * and it goes red on any rebase that reorders commits. A rebuild-and-compare is
 * the only form that is actually decidable.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const mcpDir = path.join(repoRoot, 'packages', 'opencap-mcp');
const committedDist = path.join(mcpDir, 'dist');

/** Extensions that constitute the shipped product. See header. */
const PRODUCT_EXTENSIONS = ['.js', '.d.ts'];

function isProductFile(relPath) {
  // `.d.ts.map` ends with `.map`, so test it before `.d.ts`.
  if (relPath.endsWith('.map')) return false;
  return PRODUCT_EXTENSIONS.some((ext) => relPath.endsWith(ext));
}

function listProductFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(root, full);
        if (isProductFile(rel)) out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

/**
 * Build into a scratch directory rather than over the committed tree.
 *
 * This matters more than it looks: the existing `typecheck:mcp` is
 * `npm run build`, i.e. plain `tsc`, which writes straight into the committed
 * `dist/`. So running the current verify chain silently mutates tracked files,
 * and whoever runs it then either commits an unrelated rebuild or
 * `git checkout`s away one that was needed. That is a plausible mechanism for
 * how the drift survived three rounds of people looking at it. This check must
 * not add a fourth way to do the same thing.
 *
 * `outDir` is the ONLY compiler option overridden. Every other setting comes
 * from the package's own tsconfig, because any deviation changes the emitted
 * bytes and the comparison then measures the deviation instead of staleness —
 * see the header's note on `--sourceMap false`.
 */
function buildToScratch() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-dist-check-'));
  execFileSync('npx', ['tsc', '--outDir', scratch], { cwd: mcpDir, stdio: 'pipe' });
  return scratch;
}

function compare(freshDist) {
  const fresh = listProductFiles(freshDist);
  const committed = listProductFiles(committedDist);

  const missing = fresh.filter((f) => !committed.includes(f));
  const extra = committed.filter((f) => !fresh.includes(f));
  const differing = fresh
    .filter((f) => committed.includes(f))
    .filter(
      (f) =>
        fs.readFileSync(path.join(freshDist, f), 'utf8') !==
        fs.readFileSync(path.join(committedDist, f), 'utf8')
    );

  return { missing, extra, differing, count: fresh.length };
}

function main() {
  if (!fs.existsSync(path.join(mcpDir, 'node_modules'))) {
    console.error(
      'packages/opencap-mcp/node_modules is absent — run `npm run mcp:install` first.\n' +
        'The package brings its own TypeScript; the root install does not provide it (#1593).'
    );
    process.exit(2);
  }

  let scratch;
  try {
    scratch = buildToScratch();
  } catch (err) {
    console.error('tsc failed, so dist/ cannot be compared:\n');
    console.error((err.stdout || err.stderr || err.message).toString());
    process.exit(2);
  }

  try {
    const { missing, extra, differing, count } = compare(scratch);

    if (missing.length === 0 && extra.length === 0 && differing.length === 0) {
      console.log(
        `[mcp dist] committed dist/ matches src/ — ${count} product file(s) compared.`
      );
      return;
    }

    console.error('[mcp dist] committed dist/ is STALE against src/.\n');
    if (differing.length) {
      console.error('  changed in src but not rebuilt:');
      differing.forEach((f) => console.error(`    dist/${f}`));
    }
    if (missing.length) {
      console.error('  built from src but absent from the committed tree:');
      missing.forEach((f) => console.error(`    dist/${f}`));
    }
    if (extra.length) {
      console.error('  committed but no longer produced by src (delete these):');
      extra.forEach((f) => console.error(`    dist/${f}`));
    }
    console.error(
      '\n  dist/ is what npm publishes and what `bin`/`main` resolve to, so a stale\n' +
        '  file ships behaviour that is absent from src, the tests and review.\n' +
        '\n  Fix:  npm --prefix packages/opencap-mcp run build   (then commit dist/)\n'
    );
    process.exit(1);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main();
