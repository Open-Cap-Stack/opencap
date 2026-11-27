#!/usr/bin/env node
/**
 * Issue #1856: `public/.well-known/mcp-servers.json` advertised `"tools": 29`
 * while `packages/opencap-mcp` exported 69. MCP directories and agent clients
 * read that document to decide whether this server is worth installing, and the
 * tool count is one of the few comparable numbers in it, so 29-vs-69 is the
 * difference between "narrow integration" and "comprehensive one" at a glance.
 *
 * Nothing recomputed the number, so it was correct once and decayed silently as
 * tools were added — the same decay shape as #1842's missing discovery files,
 * one field over.
 *
 * `--fix` rewrites the advertised count from source. Without it the script only
 * reports, so it is safe in CI.
 *
 * The derivation itself, and why it reads `src/` rather than loading `dist/`,
 * lives in scripts/lib/mcp-tool-count.js.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const {
  countMcpTools,
  readAdvertisedToolCount,
  readPackageIdentity,
  DISCOVERY_FILE,
} = require('./lib/mcp-tool-count');

const repoRoot = path.resolve(__dirname, '..');
const rel = (p) => path.relative(repoRoot, p);

/**
 * The install command must name the PUBLISHED PACKAGE, not the `bin`.
 *
 * This document shipped `"install": "npm install -g opencap-mcp"`, which is a
 * 404 — `opencap-mcp` is the bin name; the package is `@opencapstack/mcp-server`.
 * Worse than a stale count: a wrong count undersells the integration, a wrong
 * install command makes the advertised install fail for whoever follows it.
 * Checked here because it is the same kind of claim in the same document, and
 * it was equally unguarded. Not auto-fixed — picking an install command is a
 * decision, not a derivation.
 */
function checkInstallCommand(server) {
  const { name: pkgName, bins } = readPackageIdentity();
  const problems = [];

  if (typeof server.install !== 'string' || !server.install.includes(pkgName)) {
    problems.push(
      `install is ${JSON.stringify(server.install)} but the published package is "${pkgName}".`
    );
  }
  if (server.package !== undefined && server.package !== pkgName) {
    problems.push(`package is ${JSON.stringify(server.package)}, expected "${pkgName}".`);
  }
  for (const bin of bins) {
    if (bin === pkgName) continue;
    const bare = new RegExp(
      `install\\s+(?:-g\\s+)?${bin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`
    );
    if (typeof server.install === 'string' && bare.test(server.install)) {
      problems.push(
        `install offers the bin name "${bin}" as the package to install; ` +
          `\`npm install -g ${bin}\` resolves a package of that name, which does not exist.`
      );
    }
  }
  return problems;
}

function main() {
  const fix = process.argv.includes('--fix');

  let derived;
  let advertisedRead;
  try {
    derived = countMcpTools();
    advertisedRead = readAdvertisedToolCount();
  } catch (err) {
    // Exit 2, never 0: "I could not tell" must not read as "clear".
    console.error(`[mcp tools] could not derive the tool count:\n  ${err.message}`);
    process.exit(2);
  }

  const { advertised, server } = advertisedRead;

  const installProblems = checkInstallCommand(server);
  if (installProblems.length) {
    console.error(`[mcp tools] ${rel(DISCOVERY_FILE)} advertises a broken install:\n`);
    installProblems.forEach((p) => console.error(`    ${p}`));
    console.error(
      `\n  Anyone following this cannot install the server.\n` +
        `  Fix: set "install" (and "package") to the published package name.\n`
    );
    process.exit(1);
  }

  if (advertised === derived.count) {
    console.log(
      `[mcp tools] ${rel(DISCOVERY_FILE)} advertises ${advertised} tools — ` +
        `matches the ${derived.perArray.length} registered arrays in src/.`
    );
    return;
  }

  if (fix) {
    const raw = fs.readFileSync(DISCOVERY_FILE, 'utf8');
    // Rewrite the literal in place so formatting, key order and the trailing
    // newline survive — a JSON round-trip would reflow the whole document and
    // bury a one-number change in diff noise.
    const patched = raw.replace(
      /("tools"\s*:\s*)\d+/,
      (_m, prefix) => `${prefix}${derived.count}`
    );
    if (patched === raw) {
      console.error(
        `[mcp tools] could not locate the "tools" literal in ${rel(DISCOVERY_FILE)} to rewrite.`
      );
      process.exit(2);
    }
    fs.writeFileSync(DISCOVERY_FILE, patched);
    console.log(`[mcp tools] updated ${rel(DISCOVERY_FILE)}: ${advertised} -> ${derived.count}`);
    return;
  }

  console.error(
    `[mcp tools] ${rel(DISCOVERY_FILE)} advertises ${advertised} tools, ` +
      `but the package registers ${derived.count}.\n`
  );
  derived.perArray.forEach((a) => {
    console.error(`    ${String(a.count).padStart(3)}  ${a.array} (tools/${a.file})`);
  });
  console.error(
    `\n  This document is read by MCP directories and agent clients, so a wrong\n` +
      `  count misrepresents the integration to everyone deciding whether to install it.\n` +
      `\n  Fix:  npm run check:mcp-tool-count -- --fix\n`
  );
  process.exit(1);
}

main();
