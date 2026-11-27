'use strict';

/**
 * Issue #1856: `public/.well-known/mcp-servers.json` advertises a tool count to
 * MCP directories and agent clients. It said 29 while the package exported 69 —
 * correct once, then silently decayed as tools were added, because nothing
 * recomputed it.
 *
 * This module derives the count from the package instead of trusting a literal.
 *
 * WHY PARSE `src/` AND NOT LOAD `dist/`.
 * Loading the built modules and reading `ALL_TOOLS.length` would be exact, and
 * I measured it that way while reproducing the issue (it also returns 69). It is
 * the wrong thing to ship, for two reasons:
 *
 *   1. `dist/` is a committed build that has drifted from `src/` three separate
 *      times (#1582 -> #1598 -> #1605, which is what #1697 exists to catch). A
 *      count read from `dist/` would go green on a newly added tool only after
 *      somebody rebuilt, i.e. it would report the stale truth and blame the
 *      wrong file. Staleness is #1697's job; this guard must answer "does the
 *      advertised number match the tools that exist in source".
 *   2. `require`ing the package from the root suite drags in `zod` and the SDK
 *      and makes an unrelated test depend on `npm ci` inside the package —
 *      exactly the dependency #1593's typecheck guard and #1697's dist guard
 *      both deliberately refused to take on.
 *
 * HOW THE PARSE AVOIDS AGEING OUT.
 * A bare `grep "name: '...'"` over `src/tools/*.ts` happens to give the right
 * answer today, but it counts any `name:` key anywhere in the file — including
 * one inside a Zod schema or a handler payload — and it silently under-reports
 * if the quoting style changes. So instead of pattern-matching the whole file,
 * this reads the structure that actually determines the answer:
 *
 *   - `src/server.ts` names the arrays that make up `ALL_TOOLS`. That list IS
 *     the registered tool set, so it is the authority on which arrays count.
 *   - each named array is located by its `export const <name>` declaration and
 *     only its own extent is scanned.
 *
 * Every step asserts its own result rather than returning a plausible-looking
 * number: zero arrays, an array that cannot be found, an array with zero tools,
 * or a duplicate tool name all throw. That is the property that matters — a
 * detector whose failure mode is "small number" decays into a rubber stamp,
 * whereas one whose failure mode is "throws" gets fixed. If the package's
 * syntax shifts far enough that this parse stops working, it breaks loudly and
 * somebody updates it, which is the outcome the silent-decay bug asked for.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const mcpSrc = path.join(repoRoot, 'packages', 'opencap-mcp', 'src');

const SERVER_FILE = path.join(mcpSrc, 'server.ts');
const TOOLS_DIR = path.join(mcpSrc, 'tools');

/** Path of the discovery document that advertises the count. */
const DISCOVERY_FILE = path.join(
  repoRoot,
  'public',
  '.well-known',
  'mcp-servers.json'
);

/**
 * The arrays spread into `ALL_TOOLS` in server.ts, in declaration order.
 *
 * Scoped to the `ALL_TOOLS` literal specifically — not every `...xTools` in the
 * file — so that a helper array built elsewhere for some other purpose cannot
 * inflate the count.
 */
function readRegisteredArrayNames() {
  const source = fs.readFileSync(SERVER_FILE, 'utf8');

  const start = source.indexOf('ALL_TOOLS');
  if (start === -1) {
    throw new Error(
      `ALL_TOOLS not found in ${path.relative(repoRoot, SERVER_FILE)}. ` +
        'The MCP server no longer aggregates its tools under that name, so this ' +
        'count cannot be derived — update scripts/lib/mcp-tool-count.js.'
    );
  }

  const open = source.indexOf('[', start);
  const close = source.indexOf('\n];', open);
  if (open === -1 || close === -1) {
    throw new Error(
      'Could not delimit the ALL_TOOLS array literal in server.ts — ' +
        'update scripts/lib/mcp-tool-count.js.'
    );
  }

  const body = source.slice(open, close);
  const names = [...body.matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);

  if (names.length === 0) {
    throw new Error(
      'ALL_TOOLS was found but lists no spread arrays. Either the aggregation ' +
        'changed shape or the parse is broken; refusing to report a count of 0.'
    );
  }

  const dupes = names.filter((n, i) => names.indexOf(n) !== i);
  if (dupes.length) {
    throw new Error(
      `ALL_TOOLS spreads the same array twice: ${[...new Set(dupes)].join(', ')}. ` +
        'That double-registers tools; fix server.ts.'
    );
  }

  return names;
}

/**
 * Extent of a single `export const <arrayName> ... = [ ... ];` declaration.
 *
 * Bounded by the next top-level `export ` or end of file rather than by brace
 * matching, which keeps this indifferent to how the tool objects nest.
 */
function sliceArrayDeclaration(source, arrayName) {
  const decl = new RegExp(`export\\s+const\\s+${arrayName}\\b`);
  const m = decl.exec(source);
  if (!m) return null;

  const after = source.slice(m.index + m[0].length);
  const nextExport = after.search(/\n(?:export|const)\s/);
  return nextExport === -1 ? after : after.slice(0, nextExport);
}

/**
 * Tool names declared in one registered array.
 *
 * `name:` keys are only counted at the array's own top level of tool objects.
 * In this package every tool object opens with `name: '<tool>'` as its first
 * property, so anchoring on a `name:` that is followed by a quoted
 * snake_case-or-lowercase identifier is specific enough to exclude the `name`
 * fields that appear inside Zod schemas (`name: z.string()`) and inside handler
 * request bodies (`name: input.name`) — neither of which is a quoted literal.
 */
function readToolNames(arrayName) {
  for (const entry of fs.readdirSync(TOOLS_DIR).sort()) {
    if (!entry.endsWith('.ts')) continue;
    const file = path.join(TOOLS_DIR, entry);
    const source = fs.readFileSync(file, 'utf8');
    const extent = sliceArrayDeclaration(source, arrayName);
    if (extent === null) continue;

    const names = [...extent.matchAll(/\bname:\s*'([a-z][a-z0-9_]*)'/g)].map((x) => x[1]);
    if (names.length === 0) {
      throw new Error(
        `${arrayName} was found in ${entry} but no tool names could be read from it. ` +
          'Refusing to report 0 tools for a registered array — the parse in ' +
          'scripts/lib/mcp-tool-count.js needs updating.'
      );
    }
    return { file: entry, names };
  }

  throw new Error(
    `${arrayName} is spread into ALL_TOOLS but no file under ` +
      `${path.relative(repoRoot, TOOLS_DIR)} exports it.`
  );
}

/**
 * Every tool the MCP server registers, derived from source.
 *
 * @returns {{count: number, names: string[], perArray: Array<{array: string, file: string, count: number}>}}
 */
function countMcpTools() {
  const arrays = readRegisteredArrayNames();
  const perArray = [];
  const names = [];

  for (const arrayName of arrays) {
    const { file, names: toolNames } = readToolNames(arrayName);
    perArray.push({ array: arrayName, file, count: toolNames.length });
    names.push(...toolNames);
  }

  const seen = new Set();
  const dupes = names.filter((n) => (seen.has(n) ? true : (seen.add(n), false)));
  if (dupes.length) {
    throw new Error(
      `Duplicate MCP tool name(s): ${[...new Set(dupes)].join(', ')}. ` +
        'ALL_TOOLS resolves a call by the first match, so the later one is dead ' +
        'code — fix the package rather than the count.'
    );
  }

  return { count: names.length, names: names.sort(), perArray };
}

/** The count currently advertised in the discovery document. */
function readAdvertisedToolCount() {
  const doc = JSON.parse(fs.readFileSync(DISCOVERY_FILE, 'utf8'));
  const server = (doc.servers || []).find((s) => s.name === 'opencap-mcp');
  if (!server) {
    throw new Error(
      `No server named "opencap-mcp" in ${path.relative(repoRoot, DISCOVERY_FILE)}.`
    );
  }
  return { doc, server, advertised: server.tools };
}

/**
 * The npm package name the server actually publishes under.
 *
 * Needed because the discovery document's `name` is the logical server name
 * (`opencap-mcp`, which is also the `bin`) and NOT the npm package. Conflating
 * the two is how `"install": "npm install -g opencap-mcp"` shipped as a 404 —
 * see the install check in check-mcp-tool-count.js.
 */
function readPackageIdentity() {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'packages', 'opencap-mcp', 'package.json'), 'utf8')
  );
  return { name: pkg.name, bins: Object.keys(pkg.bin || {}) };
}

module.exports = {
  countMcpTools,
  readAdvertisedToolCount,
  readRegisteredArrayNames,
  readPackageIdentity,
  DISCOVERY_FILE,
  SERVER_FILE,
  TOOLS_DIR,
};
