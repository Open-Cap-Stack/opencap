#!/usr/bin/env node
/**
 * Issue #1804: `@opencapstack/mcp-server@1.10.0` is the version on npm AND the
 * version in `packages/opencap-mcp/package.json`, so every check in this repo
 * agreed the package was fine — while the published tarball predated #1532 and
 * #1552 and contained ZERO confirmation gates. `dist/confirm.js` was absent
 * from it entirely, and `mercury_send_payment` sent real money with no confirm
 * step, measured straight off the registry:
 *
 *     published 1.10.0   0 tools with a `confirm:` parameter
 *     committed dist    18 across 7 files
 *
 * WHAT THIS CATCHES THAT NOTHING ELSE DID
 *
 * Four checks all passed on that state, each measuring a different boundary
 * than the one that mattered:
 *
 *     npm view version vs package.json   1.10.0 == 1.10.0, "in sync"
 *     npm run test:mcp                   221 passing — compiles src
 *     npm run check:mcp-dist (#1697)     committed dist matches src
 *     prepublishOnly: npm run build      correct, but only on a real publish
 *
 * #1697's guard is working and is NOT the gap. It asserts the COMMITTED dist
 * matches src, which it does. It says nothing about whether the PUBLISHED
 * artifact matches either — the dimension I did not think to check when I
 * built it. This closes that one.
 *
 * The specific condition it detects is "SAME VERSION NUMBER, DIFFERENT BYTES",
 * which is what made the gap undetectable: nothing compares a published
 * artifact to the tree when the versions agree, because agreeing versions are
 * normally the whole point of the check.
 *
 * WHY A SCRIPT AND NOT A JEST TEST
 *
 * It needs the network. #1593 made a deliberate call that the root suite must
 * not become network-dependent — `mcpTypecheckReachableGuard`'s header says
 * running tsc there "would make an unrelated test slow and network-dependent"
 * — and #1697 followed that. Same reasoning, harder: `npm pack` against the
 * public registry in a unit suite would be slow and flaky offline. So this is
 * a script, and `tests/security/mcpPublishedArtifactGuard.test.js` asserts
 * only that the wiring stays put.
 *
 * IT SKIPS, NEVER FAILS, WHEN THE REGISTRY IS UNREACHABLE. A guard that goes
 * red on a flaky network gets ignored, and an ignored guard is worse than
 * none — exit 0 with a clear "skipped" line instead.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const mcpDir = path.join(repoRoot, 'packages', 'opencap-mcp');
const committedDist = path.join(mcpDir, 'dist');

/** Same definition as check-mcp-dist-sync.js: the shipped product. */
function isProductFile(rel) {
  if (rel.endsWith('.map')) return false;
  return rel.endsWith('.js') || rel.endsWith('.d.ts');
}

function listProductFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        const rel = path.relative(root, full);
        if (isProductFile(rel)) out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

/**
 * Count the real gate shape, not the word "confirm".
 *
 * My first pass grepped for /confirm/ and reported several tools as GATED that
 * merely mention the word in a description — a false negative on the thing
 * being measured. The gate is an input parameter named `confirm` plus the
 * `confirmationRequired` helper, so that is what gets counted.
 */
function countGates(distRoot) {
  let total = 0;
  const perFile = {};
  const toolsDir = path.join(distRoot, 'tools');
  if (!fs.existsSync(toolsDir)) return { total: 0, perFile, hasConfirmModule: false };
  for (const f of fs.readdirSync(toolsDir)) {
    if (!f.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(toolsDir, f), 'utf8');
    const n = (src.match(/confirm:\s*z\b|confirmationRequired/g) || []).length;
    if (n) perFile[`tools/${f}`] = n;
    total += n;
  }
  return {
    total,
    perFile,
    hasConfirmModule: fs.existsSync(path.join(distRoot, 'confirm.js')),
  };
}

function publishedVersion(pkgName) {
  try {
    return execFileSync('npm', ['view', pkgName, 'version'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30000,
    })
      .toString()
      .trim();
  } catch (_) {
    return null;
  }
}

function fetchPublishedDist(pkgName, version) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-published-'));
  try {
    execFileSync('npm', ['pack', `${pkgName}@${version}`], {
      cwd: scratch,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 120000,
    });
    const tgz = fs.readdirSync(scratch).find((f) => f.endsWith('.tgz'));
    if (!tgz) return null;
    execFileSync('tar', ['xzf', tgz], { cwd: scratch, stdio: 'ignore', timeout: 60000 });
    const dist = path.join(scratch, 'package', 'dist');
    return fs.existsSync(dist) ? { dist, scratch } : null;
  } catch (_) {
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch (_e) { /* best effort */ }
    return null;
  }
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(mcpDir, 'package.json'), 'utf8'));
  const localVersion = pkg.version;

  const remoteVersion = publishedVersion(pkg.name);
  if (!remoteVersion) {
    console.log(
      `[mcp published] skipped — could not reach the registry for ${pkg.name}.\n` +
        '  Not a failure: this check needs network access and must not go red offline.'
    );
    return;
  }

  // The ONLY case that is silently dangerous. A version that differs is a
  // normal unreleased state and is reported, not failed — the repo being ahead
  // of npm is the expected condition between releases.
  if (remoteVersion !== localVersion) {
    console.log(
      `[mcp published] local ${localVersion} != published ${remoteVersion} — ` +
        'an unreleased state, which is normal between releases.\n' +
        '  Nothing compared. Publish, or bump, to bring them in line.'
    );
    return;
  }

  const fetched = fetchPublishedDist(pkg.name, remoteVersion);
  if (!fetched) {
    console.log(
      `[mcp published] skipped — could not fetch ${pkg.name}@${remoteVersion} from the registry.`
    );
    return;
  }

  try {
    const pub = listProductFiles(fetched.dist);
    const local = listProductFiles(committedDist);

    const missing = local.filter((f) => !pub.includes(f));
    const differing = local
      .filter((f) => pub.includes(f))
      .filter(
        (f) =>
          fs.readFileSync(path.join(fetched.dist, f), 'utf8') !==
          fs.readFileSync(path.join(committedDist, f), 'utf8')
      );

    const pubGates = countGates(fetched.dist);
    const localGates = countGates(committedDist);

    if (!missing.length && !differing.length) {
      console.log(
        `[mcp published] ${pkg.name}@${remoteVersion} matches the committed dist — ` +
          `${local.length} product file(s), ${localGates.total} confirmation gate(s).`
      );
      return;
    }

    console.error(
      `[mcp published] ${pkg.name}@${remoteVersion} DIFFERS from the committed dist ` +
        'while carrying the SAME version number.\n'
    );
    console.error(
      '  Users who install this version are NOT running the code in this repo,\n' +
        '  and no version comparison can tell them apart.\n'
    );

    // Lead with the safety controls. A file list is not the headline when a
    // confirmation gate is what went missing (#1532/#1552).
    if (localGates.total !== pubGates.total || localGates.hasConfirmModule !== pubGates.hasConfirmModule) {
      console.error('  CONFIRMATION GATES:');
      console.error(`    committed dist : ${localGates.total} gate(s), confirm.js ${localGates.hasConfirmModule ? 'present' : 'ABSENT'}`);
      console.error(`    published      : ${pubGates.total} gate(s), confirm.js ${pubGates.hasConfirmModule ? 'present' : 'ABSENT'}`);
      if (pubGates.total < localGates.total) {
        console.error(
          '    -> the published package gates FEWER irreversible actions than this\n' +
            '       repo does. That is a money-adjacent control present in review and\n' +
            '       absent from what npm installs (#1532, #1552, #1804).'
        );
      }
      console.error('');
    }
    if (missing.length) {
      console.error('  absent from the published package:');
      missing.forEach((f) => console.error(`    dist/${f}`));
      console.error('');
    }
    if (differing.length) {
      console.error(`  differing (${differing.length}):`);
      differing.slice(0, 15).forEach((f) => console.error(`    dist/${f}`));
      if (differing.length > 15) console.error(`    … and ${differing.length - 15} more`);
      console.error('');
    }
    console.error(
      '  Resolution is a RELEASE DECISION, not a code fix: publish a bumped\n' +
        '  version, or deprecate the stale one. See #1804.\n'
    );
    process.exit(1);
  } finally {
    try {
      fs.rmSync(fetched.scratch, { recursive: true, force: true });
    } catch (_) { /* best effort */ }
  }
}

main();
