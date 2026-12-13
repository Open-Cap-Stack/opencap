'use strict';

/**
 * Issue #1973 (option D, the backstop to option B).
 *
 * Option B made `numericField(x, N)` return N for an ABSENT value (undefined,
 * null, '', whitespace, []). It deliberately still returns 0 for a STORED 0,
 * because for many fields 0 is a real value. So every caller that passes a
 * NON-ZERO fallback has one decision left, and #1973's history is six-plus
 * callers who did not know they had to make it:
 *
 *   LEGITIMATE  a stored 0 means something real; no guard.
 *   IMPOSSIBLE  nothing ever writes 0 to this field; no guard needed.
 *   FLOOR       0 is invalid; `numericField(x, N) || N`.
 *   GUARD       0 (and negatives) are invalid; the result is assigned to a
 *               variable and tested `> 0` before use.
 *
 * This ledger lists every two-argument call whose fallback is not literally
 * `0`, `undefined` or `null` (those cannot exhibit the trap: 0 is 0 either
 * way, and undefined/null are "absent stays absent"), with its decision and
 * the reason. The test fails when:
 *
 *   - a NEW non-zero-fallback call appears without an entry (decide, record);
 *   - a listed call disappears (remove the entry — no stale exemptions, #1235);
 *   - the code's shape stops matching the recorded decision (a FLOOR whose
 *     `|| N` was "tidied" away, a GUARD whose `> 0` was dropped, or a floor
 *     added to a field recorded as LEGITIMATE).
 *
 * Found by AST, not regex: a formatter wrapping the `|| N` onto the next line
 * is invisible to a line matcher, which is #1811's argument for the AST pass.
 *
 * WHAT THIS DOES NOT SEE: a fallback reaching numericField through a wrapper
 * (`const num = (v, d) => numericField(v, d)` called as `num(x, 48)`). None
 * exists today; the scan would show the wrapper itself as a non-literal
 * fallback (`d`) and force an entry, which is the intended tripwire.
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCAN_DIRS = ['services', 'controllers', 'models', 'jobs', 'utils', 'middleware', 'routes'];

/**
 * `file::valueExpression::fallbackExpression` -> decision. `count` is how many
 * call sites share that exact key (e.g. a create path and a restore path).
 */
const LEDGER = new Map([
  ['services/grantVestingService.js::grant.vestingDuration ?? sched.durationMonths ?? sched.vestingPeriodMonths ?? sched.totalMonths::48', {
    policy: 'FLOOR', count: 1,
    why: 'the duration is a divisor, so an absent or stored 0 takes the 48-month default via || 48'
  }],
  ['models/ScheduledTrigger.js::trigger.maxAttempts::DEFAULT_MAX_ATTEMPTS', {
    policy: 'GUARD', count: 1,
    why: 'a limit of 0 means "never attempt"; stored 0/negative must fall back to 3'
  }],
  ['models/WebhookDelivery.js::maxRetries::DEFAULT_MAX_RETRIES', {
    policy: 'GUARD', count: 1,
    why: 'a retry ceiling of 0 means "never retry"; stored 0/negative must fall back'
  }],
  ['models/WaterfallAllocation.js::shareClass?.conversionRatio::1', {
    policy: 'GUARD', count: 1,
    why: 'a ratio of 0 converts the class to nothing (#1962); non-positive means 1:1'
  }],
  ['services/documentVersionService.js::latestVersion.versionNumber::1', {
    policy: 'IMPOSSIBLE', count: 2,
    why: 'models/DocumentVersion.js rewrites a falsy versionNumber to 1 and this '
      + 'service only writes 1 or latest+1; the #2111 `|| 1` floor guarded absence only'
  }],
  ['services/documentVersionService.js::latestVersion.majorVersion::1', {
    policy: 'IMPOSSIBLE', count: 3,
    why: 'majorVersion is only ever written as 1 or an existing major (+1); the '
      + '#1889 `|| 1` floor guarded absence only'
  }],
  ['services/vestingCalculatorService.js::schedule.vestingPeriodMonths::48', {
    policy: 'FLOOR', count: 1,
    why: 'a divisor: a stored 0 period yields Infinity/NaN, not a schedule (#2117)'
  }],
  ['services/equityPlanReportService.js::schedule.vestingPeriodMonths::48', {
    policy: 'FLOOR', count: 1,
    why: 'same divisor as vestingCalculatorService'
  }],
  ['services/fileStorageService.js::originalData.version::1', {
    policy: 'FLOOR', count: 1,
    why: 'version comes from the ZeroDB file-metadata endpoint, whose initial '
      + 'value this repo does not control, so 0 is not provably impossible'
  }],
  ['services/reportLibraryService.js::existing.version::1', {
    policy: 'FLOOR', count: 1,
    why: 'templates are created at 1, so the floor is redundant after #1973; left '
      + 'in place to avoid colliding with concurrent work on that file — safe to '
      + 'reclassify IMPOSSIBLE and drop the `|| 1` later'
  }]
]);

const POLICIES = new Set(['LEGITIMATE', 'IMPOSSIBLE', 'FLOOR', 'GUARD']);

function listFiles() {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        walk(p);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        out.push(p);
      }
    }
  };
  for (const d of SCAN_DIRS) walk(path.join(REPO_ROOT, d));
  return out.sort();
}

function walkAst(node, visit, ancestors = []) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) walkAst(n, visit, ancestors);
    return;
  }
  if (typeof node.type !== 'string') return;
  visit(node, ancestors);
  const next = ancestors.concat([node]);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'extra'
        || key === 'leadingComments' || key === 'trailingComments') continue;
    const value = node[key];
    if (value && typeof value === 'object') walkAst(value, visit, next);
  }
}

/** A fallback that cannot exhibit the trap: literal 0, undefined or null. */
function isInertFallback(node) {
  if (node.type === 'NumericLiteral' && node.value === 0) return true;
  if (node.type === 'NullLiteral') return true;
  if (node.type === 'Identifier' && node.name === 'undefined') return true;
  return false;
}

/**
 * Every non-inert two-argument numericField call in the scanned tree.
 * @returns {Array<{key:string, line:number, floored:boolean, guarded:boolean}>}
 */
function scan() {
  const found = [];
  const unparseable = [];
  for (const file of listFiles()) {
    const src = fs.readFileSync(file, 'utf8');
    if (!src.includes('numericField')) continue;
    const rel = path.relative(REPO_ROOT, file);
    if (rel === path.join('utils', 'numericField.js')) continue;
    let ast;
    try {
      ast = parse(src, {
        sourceType: 'unambiguous',
        allowReturnOutsideFunction: true,
        plugins: ['classProperties', 'objectRestSpread', 'optionalChaining']
      });
    } catch (e) {
      unparseable.push(`${rel}: ${e.message.slice(0, 120)}`);
      continue;
    }
    const text = (n) => src.slice(n.start, n.end).replace(/\s+/g, ' ');
    walkAst(ast, (node, ancestors) => {
      if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
      const callee = node.callee;
      const name = callee.type === 'Identifier' ? callee.name
        : (callee.type === 'MemberExpression' && callee.property && callee.property.name);
      if (name !== 'numericField' || node.arguments.length < 2) return;
      const [value, fallback] = node.arguments;
      if (isInertFallback(fallback)) return;

      const parent = ancestors[ancestors.length - 1];
      const floored = Boolean(parent && parent.type === 'LogicalExpression'
        && parent.operator === '||' && parent.left === node
        && text(parent.right) === text(fallback));

      // GUARD: `const v = numericField(...)` and `v > 0` in the enclosing function.
      let guarded = false;
      if (parent && parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') {
        const fn = [...ancestors].reverse().find((a) => /Function|ClassMethod|ObjectMethod/.test(a.type));
        const body = fn ? src.slice(fn.start, fn.end) : src;
        guarded = new RegExp(`\\b${parent.id.name}\\s*>\\s*0\\b`).test(body);
      }

      const valueText = text(value);
      found.push({
        key: `${rel.split(path.sep).join('/')}::${valueText}::${text(fallback)}`,
        line: node.loc.start.line,
        floored,
        guarded
      });
    });
  }
  return { found, unparseable };
}

const { found, unparseable } = scan();

function grouped() {
  const byKey = new Map();
  for (const f of found) {
    if (!byKey.has(f.key)) byKey.set(f.key, []);
    byKey.get(f.key).push(f);
  }
  return byKey;
}

describe('#1973 numericField non-zero-fallback ledger', () => {
  it('parses every file it scans', () => {
    expect(unparseable).toEqual([]);
  });

  it('finds the known population (the scan is not vacuous)', () => {
    expect(found.length).toBeGreaterThanOrEqual(5);
  });

  it('every ledger entry carries a known policy and a reason', () => {
    for (const [key, entry] of LEDGER) {
      expect(`${key}: ${entry.policy}`).toMatch(/: (LEGITIMATE|IMPOSSIBLE|FLOOR|GUARD)$/);
      expect(POLICIES.has(entry.policy)).toBe(true);
      expect(typeof entry.why).toBe('string');
      expect(entry.why.length).toBeGreaterThan(20);
    }
  });

  it('every non-zero-fallback call is recorded with a decision', () => {
    const unlisted = [...grouped().entries()]
      .filter(([key]) => !LEDGER.has(key))
      .map(([key, sites]) => `${key} (line ${sites.map((s) => s.line).join(', ')})`);
    if (unlisted.length) {
      throw new Error(
        'numericField called with a non-zero fallback and no recorded decision:\n  '
        + unlisted.join('\n  ')
        + '\n\nSince #1973 an ABSENT value reaches the fallback, but a STORED 0 '
        + 'still returns 0. Decide whether 0 is LEGITIMATE, IMPOSSIBLE, or invalid '
        + '(FLOOR with `|| N`, or GUARD with `> 0`) and add an entry to LEDGER.'
      );
    }
  });

  it('no ledger entry is stale, and each count is exact', () => {
    const live = grouped();
    const problems = [];
    for (const [key, entry] of LEDGER) {
      const n = (live.get(key) || []).length;
      if (n !== entry.count) problems.push(`${key}: ledger says ${entry.count}, found ${n}`);
    }
    expect(problems).toEqual([]);
  });

  it('each call site still has the shape its decision requires', () => {
    const problems = [];
    for (const [key, sites] of grouped()) {
      const entry = LEDGER.get(key);
      if (!entry) continue;
      for (const site of sites) {
        const where = `${key} (line ${site.line})`;
        if (entry.policy === 'FLOOR' && !site.floored) {
          problems.push(`${where}: recorded FLOOR but has no \`|| N\` — a stored 0 now leaks through`);
        }
        if (entry.policy === 'GUARD' && !site.guarded) {
          problems.push(`${where}: recorded GUARD but no \`> 0\` test on its result`);
        }
        if ((entry.policy === 'LEGITIMATE' || entry.policy === 'IMPOSSIBLE') && site.floored) {
          problems.push(`${where}: recorded ${entry.policy} but carries a \`|| N\` floor — `
            + (entry.policy === 'LEGITIMATE' ? 'it destroys a real 0' : 'reclassify as FLOOR'));
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
