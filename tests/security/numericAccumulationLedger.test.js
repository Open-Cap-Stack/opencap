'use strict';

/**
 * Issue #1811 — the DETECTION half of the string-concatenation family.
 *
 * WHY THIS EXISTS AT ALL
 *
 * ZeroDB returns numeric fields as STRINGS for real rows (#1220 measured this
 * against live production data), the base model does not enforce declared
 * schema types (#1189), and `+` on strings CONCATENATES. That one fact has now
 * been rediscovered, independently, in SIX files:
 *
 *   #1220  capTableHealthService       the COMPARISON half (lexicographic `<`)
 *   #1772  waterfallAnalysisService    fullyDilutedShares
 *   #1779  safeDilutionService         created utils/numericField
 *   #1784  (consolidation)             one definition of the rule
 *   #1800  equityGrantService          an employee's own equity summary
 *   #1811  equityPlanReportService     this issue — fifteen sites, incl. a
 *                                      100%-consumed option pool reported as
 *                                      50% utilised
 *
 * `utils/numericField` exists and #1784 made it the single definition. That was
 * the right move and it is NOT sufficient, because the three guards that
 * existed were all about the rule's DEFINITION or a single file:
 *
 *   numericFieldSingleDefinitionGuard   asserts one definition exists
 *   safeDilutionNumericFields           one file
 *   waterfallShareCountCoercion         one file
 *
 * None of them can see a site where the rule is simply ABSENT, which is what
 * every one of the six was. A guard against a WRONG helper cannot find a
 * MISSING one. So the sixth instance was found the same way as the first five —
 * by someone happening to read the file — and #1706 is still cleaning up the
 * half of the `_id` family that its ratchet could not see. Same trajectory.
 *
 * WHY AN AST PASS AND NOT A LINE REGEX
 *
 * #1811's own measurement is the argument: its line-based sweep reported 172,
 * filtered to 76, and the issue says plainly that the effort goes into the
 * filter rather than the matcher. That matches the most expensive lesson from
 * #1707, where a naive regex sweep produced 53 false positives and the filter
 * kept needing one more special case — because the information needed to
 * decide is STRUCTURAL and is not on the line:
 *
 *   - is this `+=` a loop step (`for (…; …; i += n)`) or an accumulator?
 *   - is the operand `WEIGHT.AMOUNT_EXACT` (an in-module constant that really
 *     is a number) or `grant.numberOfShares` (a stored field)?
 *   - is a coercion present somewhere in the enclosing expression, perhaps
 *     wrapped onto the next line by a formatter?
 *   - does `x || 0` coerce? (It does not. It guards absence, not type, and
 *     `'1000000' || 0` is the string — the idiom that made all six survive.)
 *
 * The AST pass answers all four. Running it over services/, controllers/,
 * models/, jobs/, utils/ and middleware/ found 235 uncoerced accumulations —
 * MORE than the line pass's 76, not fewer, because it also unwraps `|| 0`,
 * reads multi-line expressions, and understands `reduce`.
 *
 * WHY THE LEDGER IS SCOPED TO SCHEMA-DECLARED NUMERIC FIELDS
 *
 * 235 is not a reviewable list, and most of it is not a bug. The findings split
 * into two clean populations, by field name:
 *
 *   STORED      numberOfShares, exercisedShares, dilutedShares,
 *               authorizedShares, investmentAmount, amountRaised, …
 *               — declared `type: 'number'` in models/, so they come back
 *               from ZeroDB and really can be strings.
 *   IN-PROCESS  duration, executionTimeMs, estimatedHitRatio, waiting,
 *               confidence, similarity_score, …
 *               — computed in memory by the same module that sums them, never
 *               round-tripped through the store, so coercing them is noise.
 *
 * `services/performanceOptimizer.js` is the clearest case: thirteen findings,
 * every one `query.duration` or similar, all in-process metrics. Demanding
 * coercion there is exactly the ratchet that gets excused on its first run,
 * which is #1235's failure mode (53 already-fixed routes still excused, and a
 * revert of any of them passing) and #1650's lesson about establishing whether
 * instances of a pattern are deliberate before calling the pattern the bug.
 *
 * So this guard covers accumulations over fields that models/ declares as
 * numbers. Derived from the schemas by reading them, NOT from a hand-written
 * list, so a new numeric field is covered the day it is declared.
 *
 * WHAT THIS DOES NOT COVER — said plainly, because #1590 and #1235 are both
 * cases of a guard believed stronger than it was:
 *
 *   - The COMPARISON half (#1220's lexicographic `<`/`>`). Different operator,
 *     different detector; `>` is also safe whenever one operand is already a
 *     number, so a naive version would be mostly false positives.
 *   - A stored value reaching an accumulator through a local variable
 *     (`const n = row.numberOfShares; total += n;`). Needs dataflow, not shape.
 *   - A field stored but never declared in any models/ schema.
 *   - Arithmetic that is not accumulation (a bare `a + b` in a return).
 *
 * It is a tripwire for the spelling that caused all six, not a proof of
 * absence.
 *
 * MEASURED PRECISION, AND THE FALSE POSITIVES IT STILL HAS
 *
 * Of the 137 findings this guard reports, 13 are known false positives, all of
 * one kind: a NAME COLLISION between a schema-declared field and an unrelated
 * in-process value.
 *
 *   services/performanceOptimizer.js    8   `query.duration`, `batch.duration`
 *   services/zerodbMonitoringService.js 5   `query.duration`, `op.duration`
 *
 * `duration` really is declared `type: 'number'` — in models/WebhookDelivery.js
 * and models/ValuationPartner.js — but the `query.duration` these two services
 * sum is a timing number they computed themselves moments earlier, never
 * round-tripped through ZeroDB. Same field NAME, different provenance.
 *
 * They are left IN rather than excepted, deliberately. Excluding them needs
 * either a hand-written name exception (which goes stale, #1748) or dataflow
 * analysis of where each binding came from (which is a much larger change than
 * this bug family warrants). 13 known-benign entries out of 137 is a cost worth
 * paying for a guard that walks the tree; a guard that excused them by name
 * would be the start of the #1235 drift.
 *
 * So: ~90% of findings are real. Anyone fixing from this list should expect to
 * look at `duration` and conclude "in-process, skip" — and that conclusion is
 * recorded here so each person does not have to re-derive it.
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCAN_DIRS = ['services', 'controllers', 'models', 'jobs', 'utils', 'middleware'];

/**
 * Anything that turns a value into a number. `Math` is here because
 * `Math.floor(x)` / `Math.max(0, x)` coerce; a `Math.*` call in the operand
 * means the string is already gone.
 */
const COERCERS = new Set([
  'Number', 'parseFloat', 'parseInt', 'numericField',
  'toNumber', '_toNumber', '_shareCount', 'BigInt', 'Math',
]);

/** Fields that are numeric by construction whatever the store does. */
const INTRINSIC_FIELDS = new Set(['length', 'size', 'count']);

/**
 * Accumulations that are deliberately uncoerced, with the reason. Each entry is
 * `file:line` plus a justification — a bare file list is what #1748 records
 * going stale ("the guard built for this family is itself a fixed list"), so
 * the reason is mandatory and the entry is as narrow as a single line.
 *
 * KEEP THIS SHRINKING. An addition needs a reason that survives being read
 * aloud; "it is probably fine" is not one.
 */
const DELIBERATE = new Map([
  // No entries. The scoping to schema-declared numeric fields turned out to be
  // precise enough that every remaining finding is a real site, so there is
  // nothing to excuse yet. Left in place with its contract documented because
  // the first genuine exception should land here rather than widening the
  // scope — the in-memory-constant cases #1811 worried about
  // (capitalReconciliationService's WEIGHT.* and blackScholesService's `for`
  // steps) are already excluded structurally, not by exception.
]);

// ---------------------------------------------------------------------------
// The detector
// ---------------------------------------------------------------------------

function listFiles() {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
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

/** Visit every AST node, passing the ancestor chain. */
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

/**
 * Does a coercion appear anywhere inside this expression? Scoped to the whole
 * subtree deliberately: a coercion split across lines by a formatter reads as
 * absent to a line-based matcher, which is one of the false-negative classes
 * the AST pass is here to remove.
 */
function containsCoercion(node) {
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (n.type === 'UnaryExpression' && n.operator === '+') found = true;
    if (n.type !== 'CallExpression') return;
    const callee = n.callee;
    if (callee.type === 'Identifier' && COERCERS.has(callee.name)) found = true;
    if (callee.type === 'MemberExpression'
        && callee.object
        && callee.object.type === 'Identifier'
        && COERCERS.has(callee.object.name)) found = true;
  });
  return found;
}

/**
 * `WEIGHT.AMOUNT_EXACT` and friends: a lookup rooted at an ALL_CAPS identifier
 * is a module constant, not a stored field. This is the structural exclusion
 * that makes capitalReconciliationService's weights a non-finding rather than a
 * documented exception.
 */
function isConstantLookup(member) {
  let root = member;
  while (root.type === 'MemberExpression') root = root.object;
  return root.type === 'Identifier' && /^[A-Z][A-Z0-9_]*$/.test(root.name);
}

/** The trailing field name of a member expression, or null. */
function tailField(member) {
  if (!member || member.type !== 'MemberExpression') return null;
  if (member.computed) {
    return member.property.type === 'StringLiteral' ? member.property.value : null;
  }
  return member.property.type === 'Identifier' ? member.property.name : null;
}

/**
 * Every uncoerced accumulation in one source file.
 * @returns {Array<{line:number,target:string,operand:string,field:string,kind:string}>}
 */
function findUncoercedAccumulations(source) {
  const ast = parse(source, {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    plugins: ['classProperties', 'objectRestSpread'],
  });

  const findings = [];
  const text = (n) => source.slice(n.start, n.end).replace(/\s+/g, ' ');

  const examineOperand = (operand, info) => {
    if (!operand) return;
    // `x || 0` and `x ?? 0` do NOT coerce — they guard absence, not type.
    // Recurse into the left side, which is the value actually being added.
    if (operand.type === 'LogicalExpression') {
      examineOperand(operand.left, info);
      return;
    }
    if (operand.type === 'ConditionalExpression') {
      examineOperand(operand.consequent, info);
      examineOperand(operand.alternate, info);
      return;
    }
    // Only `+` concatenates. `*`, `/`, `-` and `%` all coerce, so an operand
    // built with those is already a number.
    if (operand.type === 'BinaryExpression') {
      if (operand.operator === '+') {
        examineOperand(operand.left, info);
        examineOperand(operand.right, info);
      }
      return;
    }
    if (operand.type !== 'MemberExpression') return;
    if (isConstantLookup(operand)) return;
    const field = tailField(operand);
    if (!field || INTRINSIC_FIELDS.has(field)) return;
    if (containsCoercion(operand)) return;
    findings.push({ ...info, operand: text(operand), field });
  };

  walkAst(ast, (node, ancestors) => {
    if (node.type === 'AssignmentExpression' && node.operator === '+=') {
      // A `for (…; …; i += step)` update is a loop counter, not an accumulator.
      const parent = ancestors[ancestors.length - 1];
      if (parent && parent.type === 'ForStatement' && parent.update === node) return;
      if (containsCoercion(node.right)) return;
      examineOperand(node.right, {
        line: node.loc.start.line,
        target: text(node.left),
        kind: '+=',
      });
      return;
    }

    // `rows.reduce((sum, r) => sum + r.field, 0)`
    if (node.type === 'CallExpression'
        && node.callee.type === 'MemberExpression'
        && tailField(node.callee) === 'reduce'
        && node.arguments.length >= 1) {
      const fn = node.arguments[0];
      if (!fn) return;
      if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return;
      const accParam = fn.params[0];
      if (!accParam || accParam.type !== 'Identifier') return;
      const accName = accParam.name;
      walkAst(fn.body, (n) => {
        if (n.type !== 'BinaryExpression' || n.operator !== '+') return;
        const isAcc = (side) => side.type === 'Identifier' && side.name === accName;
        if (isAcc(n.left)) {
          examineOperand(n.right, {
            line: n.loc.start.line, target: `reduce(${accName})`, kind: 'reduce',
          });
        } else if (isAcc(n.right)) {
          examineOperand(n.left, {
            line: n.loc.start.line, target: `reduce(${accName})`, kind: 'reduce',
          });
        }
      });
    }
  });

  const seen = new Set();
  return findings.filter((f) => {
    const key = `${f.line}|${f.target}|${f.operand}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Field names any models/ schema declares as `type: 'number'`.
 *
 * Derived by reading the schemas rather than hand-listed, so a numeric field
 * added tomorrow is covered without touching this file — the property #1748
 * records the `_id` guard as lacking, and #1494's route ledger as having lost
 * within hours.
 */
function declaredNumericFields() {
  const fields = new Set();
  const modelsDir = path.join(REPO_ROOT, 'models');
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(p); continue; }
      if (!entry.name.endsWith('.js')) continue;
      let src;
      try { src = fs.readFileSync(p, 'utf8'); } catch (e) { continue; }
      for (const m of src.matchAll(/(\w+)\s*:\s*\{[^}]*type\s*:\s*['"]number['"]/g)) {
        fields.add(m[1]);
      }
    }
  };
  walk(modelsDir);
  return fields;
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

const FILES = listFiles();
const NUMERIC_FIELDS = declaredNumericFields();

/**
 * The EXACT live count, not a ceiling — so the list can only shrink, and so a
 * shrink that is not recorded here fails loudly.
 *
 * THIS STARTED AS A CEILING AND THE CEILING WENT STALE TWICE IN ONE NIGHT.
 *
 * First: I set 150, the count on my base commit. By the time I rebased,
 * concurrent work had taken the real figure to 142. Caught that one only by
 * re-measuring before merge, and wrote "re-measure before changing it, and
 * never round up for comfort" into this comment.
 *
 * Then, within two hours of merging, #1829/#1835 fixed the SPV model sums and
 * the real figure became 137. Five units of slack — in the guard whose own
 * header warns about this, written by the person who had just fixed #1826 for
 * being stale by nineteen units over four months.
 *
 * So the lesson is NOT "re-measure more carefully". That instruction was
 * followed and was still not enough. A single number maintained by hand, in a
 * repo merging ~36 commits an hour (#1838 measured it), goes stale between the
 * measurement and the merge — reliably, regardless of attention.
 *
 * Hence EXACT MATCH, the mechanism #1826 applied to
 * bareAdminRoleComparisonGuard after the same failure. Fixing sites now fails
 * this test until the number is lowered in the same change, which is the only
 * moment anyone reliably knows the new figure.
 *
 * THE FRICTION IS THE MECHANISM, and it is worth naming the objection: this
 * makes the guard fail on good news. A ledger whose sole purpose is to reach
 * zero should make recording progress part of making progress; the alternative
 * is a guard that silently tolerates its own staleness, which is decorative.
 * Five units of allowance is five regressions that land green.
 *
 * 123 -> 115 (#1911 item 2): all EIGHT `models/WaterfallAllocation.js`
 * entries, by RESOLVING the module's status rather than excusing them.
 *
 * I filed #1911 observing this file was the fourth-largest entry on this list
 * while being referenced only by tests, and argued on #1898 that coercing it
 * "would buy nothing". **That was wrong, and the correction is the useful
 * part.** Reading both implementations to make #1316's
 * wire-it-up-or-delete call showed the module is NOT redundant with
 * `services/waterfallAnalysisService.js`: it implements
 * `findConversionBreakpoints` (participation-cap thresholds, and the exit
 * value at which non-participating preferred should convert), for which the
 * live service has no counterpart. Verified by hand before deciding — a $5M
 * 1x preference on 5,000,000 preferred against 5,000,000 common gives a
 * $10,000,000 conversion threshold; a 3x cap on $10M gives $30,000,000.
 *
 * So it is real code, intended to run, exposing `find`/`findOne`. The first
 * thing that wires it up reads stored rows, and every sum here would then
 * concatenate. Leaving a known defect in real code to keep this number tidy is
 * backwards.
 *
 * AND THE BEHAVIOURAL TESTS FOUND NINE MORE SITES THIS GUARD CANNOT SEE.
 * Coercing the 8 listed entries left three tests still failing, because nine
 * further `.shares` reads assign to a LOCAL VARIABLE first
 * (`const shares = result.shares || 0;` at :436/:494/:512/:523, plus
 * :344/:368/:374/:589/:724). That is this file's second documented blind spot
 * — "a stored value reaching an accumulator through a local variable … needs
 * dataflow, not shape" — and it accounted for MORE sites in this module than
 * the ledger reported. 17 real defects, 8 of them visible here.
 *
 * Worth stating as a ratio: in the one file where both numbers are known, this
 * guard saw 47% of the family. That is a tripwire doing its job, not a census.
 *
 * 130 -> 129 (#1898): `controllers/waterfallAnalysisController.js:402`,
 * `avgExitValuation: comparison.reduce((sum, c) => sum + c.exitValuation, 0) / n`.
 * Live bug — min and max beside it were correct because `Math.*` coerces, so
 * three real scenarios at $50M/$20M/$100M averaged to `1.6666666733333334e+24`
 * in a response that otherwise looked sane.
 *
 * TWO THINGS THIS ENTRY TAUGHT ABOUT THIS GUARD, both measured by mutation
 * rather than reasoned about:
 *
 * 1. A PRODUCER-SIDE FIX DOES NOT CLEAR THE ENTRY. The real fix is in
 *    `waterfallAnalysisService.compareScenarios`, which now coerces so every
 *    consumer is correct by construction. With only that change the bug was
 *    GONE and this guard still listed the line and still counted 131 — it keys
 *    on the operand at the accumulation, so it cannot tell "fixed upstream"
 *    from "not fixed". Left alone it would have reported a resolved site
 *    indefinitely, which is #1235's drift arriving from the opposite
 *    direction: not an excused-but-broken site, a listed-but-fixed one.
 *
 *    Resolved by coercing at the consumer too (redundant today, deliberately)
 *    rather than by a DELIBERATE exception — that map's staleness check only
 *    verifies the FILE still exists, not the line, so a line-keyed exception
 *    here would rot silently the first time the file shifted.
 *
 * 2. THE CONSUMER-SIDE FIX IS INVISIBLE TO THIS GUARD EITHER WAY. The rewritten
 *    metric block reduces over a bare identifier (`sum + v`), which the
 *    detector cannot see at all — its own passing test says so ("does NOT flag
 *    accumulation of a bare identifier"). Deleting the `numericField` call
 *    while keeping that shape leaves the count at 130 with the site unlisted
 *    and genuinely broken. So this line's correctness now rests entirely on
 *    `tests/security/waterfallExitValuationCoercion.test.js`, not on this
 *    ratchet. Worth knowing before reading a decreasing count as increasing
 *    safety.
 *
 * 3. THE EXACT-MATCH MECHANISM EARNED ITS KEEP AGAIN, on a near-collision. I
 *    measured 131 -> 130 on my base commit; while I was writing tests, #1873
 *    independently took main's EXPECTED to 130 for
 *    `stakeholderReportService`. Rebasing before pushing turned my number into
 *    a stale 130 against a real 129, and this test failed and said so. Under
 *    the old ceiling semantics both changes would have merged green and the
 *    guard would have carried one unit of silent slack — from two people each
 *    doing the arithmetic correctly on their own branch.
 *
 * 133 -> 131 (#1890): `#1869`/`#1884` fixed more than it recorded, and left
 * `main` RED on this test. Two separate effects, and the second one is a
 * mechanism nobody had hit before:
 *
 *   1. `services/optionPoolCalculatorService.js` stopped reading
 *      `grant.quantity` / `vestedQuantity` / `exercisedQuantity` — field
 *      names that do not exist on an equity grant — and now reads the real
 *      ones, coerced.
 *
 *   2. `models/EquityPlanModel.js` gained `sharesReserved: { type: 'number' }`.
 *
 * EFFECT 2 IS THE ONE TO REMEMBER: **a schema change can move this counter
 * with no arithmetic changing anywhere.** The detector derives its field list
 * by reading `models/` for `type: 'number'` (deliberately, so a new numeric
 * field is covered the day it is declared), which means declaring or removing
 * a declaration moves the count in either direction. Declaring a field can
 * make previously invisible sites visible — raising the count — or, as here,
 * accompany a fix that lowers it.
 *
 * So when this counter moves and `git diff` shows no `+=` touched, look at
 * `models/` before concluding the guard is broken. That is not a flaw in
 * #1869 — the declaration was correct and overdue, since `sharesReserved`
 * carries 1.5M real shares in production while no schema declared it.
 *
 * 136 -> 133 (#1879): all three `services/terminationService.js` sites —
 * `totalGrantedShares += grant.totalShares`, `totalVestedShares +=
 * vestingResult.vestedShares`, `totalUnvestedShares +=
 * vestingResult.unvestedShares` in `processTermination`.
 *
 * These three are the clearest evidence so far that this guard's VALUE is in
 * what it lists, not in its count. It had reported all three correctly for
 * hours; what nobody had done was follow the corrupted value downstream.
 * `vestedSharesAtTermination` is persisted and then becomes the authority on
 * how many shares a terminated employee may exercise
 * (`terminationService.js:456`), so a 140,000-share employee was getting a
 * 40,000,100,000-share cap — `Number("040000100000")`. The precondition there
 * is correct code and already coerces; it cannot help, because the producer
 * had already concatenated.
 *
 * So a listed-but-unfixed entry here is not necessarily low severity. It is
 * unassessed severity. Worth saying because a 133-item list invites triage by
 * guess, and this entry would have looked like a reporting-only defect.
 *
 * 137 -> 136 (#1859): `services/optionPoolCalculatorService.js:257`,
 * `totalGranted += grant.quantity` in `getCompanyOptionPoolSummary`, now goes
 * through `numericField`. Re-measured AFTER rebasing onto main rather than on
 * the base commit, per the warning above — main had moved four commits
 * (#1852, #1856, #1857, #1858) during the fix, and the mechanism worked:
 * this test failed on good news and named the exact number.
 *
 * WORTH RECORDING, because it bounds what this guard can promise. #1859 made
 * 26 uncoerced sites safe across the dilution calculator — 22 bare `+`
 * BinaryExpressions plus 4 `+=` accumulations, counted by parsing the
 * pre-fix files at saas-backend/main rather than estimated — and exactly ONE
 * of them moved this counter. The other 25 were invisible here, and not by
 * oversight: the header's own exclusion list predicted it.
 *
 * Of the 4 accumulations, 3 sat in the SAME function as the 1 this guard
 * reported (`getCompanyOptionPoolSummary`), and the reason it saw only one is
 * the THIRD blind spot in the list below, not the first two. Measured by
 * running this file's own detector against the pre-fix source:
 *
 *   plan.sharesReserved        filtered out — no models/ schema declares it
 *   grant.quantity             REPORTED
 *   grant.vestedQuantity       filtered out — no models/ schema declares it
 *   grant.exercisedQuantity    filtered out — no models/ schema declares it
 *
 * And `grant.quantity` was reported only because `models/Subscription.js:35`
 * happens to declare an unrelated `quantity: { type: 'number' }` — the exact
 * name-collision mechanism this file documents for `duration`. So it is a
 * known-class false positive that happened to land on a real bug.
 *
 * Meanwhile `sharesReserved` is a real stored number carrying 1,500,000 shares
 * in production (verified live on ainative-studio), invisible here because
 * `models/EquityPlanModel.js` has drifted away from its own table entirely.
 *
 * The honest reading: this guard's coverage of that function was accidental in
 * both directions at once. Filed as #1869, which also found that three of
 * those four field names do not exist on an equity grant at all — so the sums
 * were reading `undefined` before they were concatenating anything.
 *
 * The three excluded shapes:
 *
 *   - "arithmetic that is not accumulation (a bare `a + b` in a return)"
 *       e.g. `postMoney: preMoney + newInvestment`, which returned the string
 *       "100000002000000" for a $12M post-money
 *   - "a stored value reaching an accumulator through a local variable …
 *      needs dataflow, not shape"
 *       e.g. `valuations.reduce((sum, v) => sum + v, 0)`, which averaged three
 *       Series A valuations to 4.0e+21 — and which this file has a PASSING
 *       test for ("does NOT flag accumulation of a bare identifier")
 *   - "a field stored but never declared in any models/ schema"
 *       e.g. `plan.sharesReserved`, a real production number, filtered out as
 *       not-a-numeric-field because its model drifted from its table
 *
 * Confirmed against the AST rather than inferred: the operands at those sites
 * are bare `Identifier` nodes, so no widening of this detector's matcher
 * reaches them. That is not a defect to fix here — a shape pass cannot do
 * dataflow — but it does mean the ratchet's count is a lower bound on this
 * family's real size, and should not be read as "136 sites left to fix".
 * #1859's guard for the shapes this one cannot see is behavioural:
 * `tests/security/dilutionNumericCoercion.test.js`.
 *
 * 131 -> 130 (#1873): `services/stakeholderReportService.js` no longer
 * accumulates an uncoerced share count. The site was
 * `reduce((sum, e) => sum + (e.shares || 0), 0)` in generateValuationsReport,
 * and the `|| 0` is why it read as safe — it guards absence, not type, which
 * is exactly the shape this detector's "flags `|| 0`" case exists for.
 *
 * Worth recording how it got here, because it is a combination this ledger
 * cannot see on its own: `e.shares` is a field `models/EquityGrant` never
 * declares, so the read was `undefined` and the `|| 0` made every total a
 * confident ZERO rather than a concatenation. Correcting the name to
 * `numberOfShares` without also coercing would have converted that zero into
 * "075000" — i.e. fixing the #1873 defect alone would have ADDED a real
 * instance of this family. Both halves shipped together, through
 * `utils/numericField`.
 *
 * 129 -> 123 (#1889): the six email-tracking counter sites, all now through
 * `numericField`:
 *
 *   services/emailTrackingService.js:668/669  opens/clicks += email.*Count
 *   services/emailTrackingService.js:688/689  reduce(sum) += e.*Count
 *   models/EmailTracking.js:316/317           totalOpens/totalClicks += r.*Count
 *
 * Re-measured from this detector's own output after rebasing onto main, not
 * decremented by hand — per the warning above, which has now been earned twice
 * more: main moved four commits during the fix, and #1873 was in flight
 * against this same number from the other direction.
 *
 * Worth recording WHY these six needed finding by hand despite being reported
 * here since this guard existed: the assertion is an exact match on a TOTAL,
 * not on the SET of sites. That mechanism is right and was chosen for the
 * documented reason above — but 131 green is indistinguishable from 131
 * reviewed, so nothing could tell anyone that six of them were a live
 * wrong-policy defect on a mailing path rather than a `duration` false
 * positive. The gap is in triage, not in the mechanism.
 *
 * A FOURTH BLIND SPOT FOR THE LIST ABOVE, and it is the severe one.
 *
 * #1889 also fixed three sites this detector cannot see, in a shape that is
 * NOT any of the three excluded shapes already listed:
 *
 *   services/emailTrackingService.js:444   const n = (s.softBounceCount || 0) + 1
 *   models/CustomReport.js:170             $set: { executionCount: (r.x || 0) + 1 }
 *   services/reportLibraryService.js:309   updateData.version = (e.version || 1) + 1
 *
 * These are READ-MODIFY-WRITE counters: read a stored value, add to it, write
 * it back. `const n = (x.f || 0) + 1` is a plain BinaryExpression in a
 * VariableDeclarator and `obj.v = (x.v || 1) + 1` is an `=` assignment —
 * neither is `+=` nor a `reduce`, so the matcher never looks at them.
 *
 * Worth stating plainly because it inverts the severity ordering this guard
 * implies: every site it DOES catch is a read-side aggregation, recomputed
 * from scratch each request, so the error lives in one response. The shape it
 * CANNOT catch persists the corruption and compounds it — one digit per
 * operation, with no self-correcting path. `softBounceCount` reached '11' on
 * the second bounce and permanently suppressed a recipient's email against a
 * configured threshold of 3.
 *
 * Deliberately NOT widening the matcher for it here: `x = y + 1` is far more
 * common than `x += y` and the false-positive rate is unmeasured, so that is a
 * judgement for whoever owns this detector rather than a change to smuggle in
 * alongside a fix. #1889's guard for these three is behavioural, the #1859
 * pattern: `tests/security/emailAndReportCounterCoercion.test.js` and
 * `tests/security/emailAndReportModelCounters.test.js`.
 *
 * 115 -> 111 (#1955, NOT #1892): main was RED when this change rebased onto it.
 *
 * #1955 coerced four accumulations in `services/paymentService.js` and did not
 * lower this number, so `EXPECTED` said 115 while the detector measured 111 —
 * and because the assertion is an exact match, that fails the suite for every
 * agent in the fleet until someone corrects it. Measured on a clean checkout of
 * `2d71ef7b` in a separate worktree before touching anything, so the
 * attribution is not inferred from my own diff.
 *
 * Corrected here rather than filed, because it is a one-line unblock and the
 * measurement was already in hand — but the credit belongs to #1955, and none
 * of this delta is #1892's work.
 *
 * #1892's OWN sites contribute ZERO to this count, which is the point worth
 * keeping: all nine of them (documentVersionService versionNumber/major/minor
 * on both the create and restore paths, fileStorageService's file version,
 * reportSchedulingService's failureCount, DocumentFolder's level,
 * digitalSignatureService's remindersSent) are `x = (y || 0) + 1` assignments
 * or bare `y + 1` expressions. Verified by running `currentFindings()` and
 * filtering for those five files: no matches before the fix, no matches after.
 * They are the fourth blind spot described above, and the reason #1892's own
 * item 2 cannot reuse this detector for that sub-shape.
 */
/**
 * 111 -> 101. Lowered by #1946, which coerced 8 accumulations in
 * `controllers/valuation409AExportController.js` (numberOfShares and
 * exercisedShares in both `reduce` and `+=` shapes, amountRaised,
 * sharesExercised, authorizedShares, dilutedShares) plus 2 in
 * `models/FundraisingRoundModel.js` (`getTotalRaised`, `getTotalEquityGiven`).
 *
 * TAKE THE MEASURED NUMBER, NEVER AN ARITHMETIC ONE. I first wrote 115 -> 101
 * from the count my own branch saw, then rebased onto #1892/#1963 which had
 * already lowered it to 111 — so both sides' figures were right about their own
 * tree and wrong about the merged one. Re-running the detector on the merged
 * tree reported exactly 101, which is where this sits.
 *
 * Anyone lowering this should run it and paste what it says rather than
 * subtracting their own fix count. This constant is a merge point for
 * concurrent work in one family, and subtraction is how slack gets left behind
 * — which is not harmless, because a regression has to EXCEED this number to
 * fail. The guard caught my stale value on both passes rather than me
 * remembering, which is the argument for keeping it exact.
 *
 * One note for whoever takes the next batch: `sharesExercised` was NOT visible
 * to a top-level-row scan, because that export reads it from
 * `grant.exerciseHistory[]`, a nested array on an EquityGrant. The matcher
 * found it only because it keys on the accumulation shape rather than on row
 * provenance — worth knowing before anyone assumes a provenance-based detector
 * would strictly dominate this one.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * 101 -> 100: #1952, `services/taxWithholdingService.js`. MEASURED, not
 * subtracted — and the instruction above is why, because subtracting is
 * exactly the mistake I made and this guard caught.
 *
 * That fix changed SIX accumulations in `calculateWithholding`:
 *
 *   totalWithholding += federalWithholding
 *   totalWithholding += stateWithholding
 *   totalWithholding += ssWithholding
 *   totalWithholding += medicareWithholding
 *   totalWithholding += additionalMedicare
 *   totalWithholding += employeeProfile.additionalWithholding
 *
 * I expected a drop of five or six. The detector reported ONE, across two
 * independent rebases of the same branch (111 -> 110, then 101 -> 100), so the
 * delta is a property of the matcher and not of either baseline. Only the last
 * line was ever counted: this detector keys on an accumulation whose OPERAND
 * is a member access on a schema-declared field, and the other five accumulate
 * locally-computed variables. Confirmed by reverting only the service, where
 * the ledger passes at its unmodified value.
 *
 * So those five are a clean instance of this file's own THIRD documented blind
 * spot — "a stored value reaching an accumulator through a local variable.
 * Needs dataflow, not shape." The stored `ytdWages` was concatenated into
 * `cumulativeSupplemental` two statements earlier, which selected a wrong tax
 * tier whose output flowed into `federalWithholding` and onward into the
 * total. Every link in that chain was invisible here.
 *
 * What that blind spot cost, since it is the sharpest available measure of it:
 * $28,323.20 of IRS withholding was reported as $809,905,923.20, and the
 * figure propagated through `calculateSharesToWithhold` into
 * `exerciseService.js:938` to print **-412,952,021 shares** onto a stock
 * certificate. The file's only ledger-visible entry was an unrelated
 * voluntary-withholding line. The single decrement below therefore understates
 * the fix by five sites — by design of the matcher, not by an error in the
 * count.
 *
 * It is also a counter-example to this file's severity framing above, which
 * says every site the detector CATCHES is "a read-side aggregation, recomputed
 * from scratch each request, so the error lives in one response", and that the
 * invisible shapes are the ones that persist. The one site caught here BOTH
 * persisted and printed: the result is written to a `TaxWithholding` row and
 * onto a share certificate. Do not deprioritise a finding here on the strength
 * of that ordering.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * 100 -> 84: #2001, `services/fundraisingAnalyticsService.js`, removed from
 * PER_FILE_CAP entirely (16 -> 0). All sixteen money/equity accumulations now
 * route through `numericField`, which that file ALREADY imported at :14 and
 * already used correctly in `_resolveBurnAndRunway` (#1940) — a partially
 * adopted fix, finished. The model half of the same computation had been fixed
 * separately by #1946 (`models/FundraisingRoundModel.js:333,342`), leaving the
 * service that actually serves the analytics route as the only concatenating
 * copy.
 *
 * Both numbers pasted from a detector run, per the instruction above: it
 * reported "Only 84 uncoerced accumulations remain" and
 * "services/fundraisingAnalyticsService.js: 0 findings remain, cap says 16 ...
 * (remove the entry entirely)". Neither was derived by subtracting.
 *
 * This decrement UNDERSTATES the fix by one site, the same way the #1952 entry
 * above understates by five, and for the same documented reason. #2001 also
 * fixed `getDilutionHistory`'s
 *
 *   const dilution = round.equityGiven || 0;
 *   cumulativeDilution += dilution;
 *
 * which is the row -> local -> accumulator dataflow shape this file lists as
 * its third blind spot. What that one site cost is the sharpest measure of the
 * blind spot available here: `founderEquityRemaining` was reported as **-105**
 * for a founder who had given up 25%, and `averageDilutionPerRound` as 102.5
 * against a benchmark of 20 — both rendered on a founder-facing analytics page.
 * Behavioural coverage is in
 * `tests/security/fundraisingAnalyticsNumericCoercion.test.js`, which asserts
 * those DERIVED figures rather than only the accumulators, because a fix that
 * coerced the sums alone would still have shown a negative founder stake.
 * ──────────────────────────────────────────────────────────────────────────
 * 84 -> 80: #2035, `services/advancedAnalyticsService.js`, cap 6 -> 2.
 *
 * NOTE ON THE BASELINE: this landed immediately after #2001 above, and both
 * branches edited this constant from the SAME pre-#2001 baseline of 100 —
 * #2001 measured 84, #2035 measured 96. Neither number is right once both
 * fixes apply, so the rebase was resolved by RE-RUNNING the detector against
 * the combined tree rather than by keeping either side. The quoted detector
 * output below is from that combined run.
 *
 * Four share-class accumulations now route through `numericField`:
 * `totalAuthorizedShares` and `totalDilutedShares` in `getCapTableSummary`,
 * and `preDilution.foundersOwnership` / `preDilution.totalShares` in
 * `getDilutionAnalysis`. All three fields are declared `type: 'number'` in
 * models/ShareClass.js, and #1220 measured this exact `share_classes` table
 * returning them as strings.
 *
 * Both numbers pasted from a detector run, per the instruction above: it
 * reported, on the PRE-rebase tree, "Only 96 uncoerced accumulations remain"
 * and "services/advancedAnalyticsService.js: 2 findings remain, cap says 6 ...
 * (set it to 2)". After rebasing onto #2001 the per-file caps were re-summed
 * against the combined tree and came to 80, which is the value below. The
 * per-file figure of 2 is unchanged by the rebase, since #2001 touched a
 * different file. Neither number was derived by subtracting.
 *
 * THE REMAINING 2 ARE DELIBERATE. They are the moving average at :235 and the
 * regression sums at :271-272, which accumulate arrays the service itself
 * computed rather than stored row fields — the cap stays at 2 rather than
 * dropping to 0 because those are not defects, and `concentrationIndex` at
 * :340 already reads declared share fields correctly after #1942.
 *
 * Worth recording WHY these four survived #1942, which passed over this same
 * file: that fix routed its share-field reads through
 * `utils/stakeholderShares.js` instead of adding a numeric coercion, so the
 * file carried no `numericField` import and these arithmetic sites were
 * outside its scope. A fix landing next door is not coverage.
 *
 * What the four cost: `getCapTableSummary` reported a 10,000,000-share company
 * as "080000002000000" authorized, and `getDilutionAnalysis` told a founder
 * they would hold **4832%** post-round, on an endpoint
 * routes/v1/advancedAnalyticsRoutes.js:22 exposes to nine roles including
 * `investor`, `employee` and `client`.
 */
/**
 * #2034: 80 -> 77. Three SAFE-conversion accumulations fixed:
 *
 *   services/safeConversionService.js:512  summary.totalSharesIssued       +=
 *   services/safeConversionService.js:513  summary.totalInvestmentConverted +=
 *   models/SAFEConversion.js:414           total + (conv.sharesIssued || 0)
 *
 * The first two were latent (no caller — only a jest mock at
 * tests/security/safeConversionOwnership.test.js:46 references the function),
 * fixed on this repo's standing rule that a dead function which is silently
 * wrong is worse than no function. The third was NOT latent and was not in
 * #2034's report: `|| 0` does not coerce a string, so it concatenated the
 * figure that model's own :121 calls "how many shares a funding round issued".
 *
 * Pasted from a detector run on the REBASED tree, per the instruction above,
 * not derived by subtracting from the pre-rebase 84. This branch was written
 * against 84, then rebased onto a main that other fixes (#2035, #2024 and the
 * rest of that batch) had already taken to 80; re-running the detector on the
 * combined tree reported 77. Had I subtracted my own 3 from my own 84 I would
 * have written 81 and reintroduced four units of exactly the slack #1968 was
 * filed about.
 */
// #2061's fix coerced complianceTrackingService's Rule 701 aggregates (both
// sites) — re-measured on the combined tree: 77 -> 76.
// #2074's fix coerced both ownership-percentage accumulations — re-measured
// on the combined tree: 76 -> 74.
// #2096's fix (PR #2098) coerced SPVasset's getTotalValueBySPVID — re-measured
// on the merged tree: 74 -> 73. (Coordinator re-derive: the sweep-merge of a
// stranded PR skipped the author-side ledger pass.)
// secondaryTransactionService's 3 sites were coerced without the re-derive
// (same gap as #2105's). Re-measured on main: 73 -> 70.
// #2163: advancedAnalyticsService `generateCustomReport` revenue total now
// coerces via numericField. Detector-measured: 70 -> 69. This corrects #2035's
// note above: that total (and the `revenues` arrays) were stored
// FinancialReport reads, not locally-computed values. The array reads were
// coerced too, but the detector cannot see them (row -> array -> reduce
// dataflow); behavioural coverage is tests/security/analyticsRevenueCoercion.test.js.
const EXPECTED = 69;

/**
 * Issue #1968: the PER-FILE ledger, and why a global count cannot be the
 * primary guard.
 *
 * MEASURED RECURRENCE. `EXPECTED` has been hand-lowered TEN times, traced
 * through this file's own history:
 *
 *   137 d767ced0   136 ff9da90b   133 5c5de6d9   131 b6bd7100   130 b504be3e
 *   129 80520e9d   123 136bd121   115 85c186ca   111 3cb2c20d   100 (#1968)
 *
 * One of those commits is titled "unbreaking main's ledger" and this file's
 * header documents three separate staleness incidents, one of them in the
 * guard whose own comment warns about staleness, written by the author who had
 * just fixed #1826 for being stale by nineteen units. That is not carelessness
 * ten times over; it is the structural property #1748 identified about the
 * hand-maintained `_businessIdField` list — a floor that must be lowered by
 * hand after every fix will go stale, and at this fleet's merge rate the
 * window is minutes.
 *
 * DEMONSTRATED WHILE WRITING THIS FIX, which is the best available evidence
 * that the recurrence is structural. #1968 was filed reporting EXPECTED=115
 * against a real 111. By the time this change was written the floor had been
 * hand-corrected to 111; by the time it was rebased before opening the PR,
 * THREE more fixes had landed (#1946's valuation409AExportController, plus
 * FundraisingRoundModel and taxWithholdingService) and the real figure was
 * 100. So the floor went stale twice more inside one ~30-minute change.
 *
 * The difference the per-file ledger already made, on that very rebase: the
 * new staleness assertion named all three files and the exact value to set,
 *
 *   controllers/valuation409AExportController.js: 0 findings remain, cap says 8
 *   models/FundraisingRoundModel.js:              0 findings remain, cap says 2
 *   services/taxWithholdingService.js:            0 findings remain, cap says 1
 *
 * where the global count could only have said "100, but EXPECTED says 111" and
 * left the reader to find the eleven. That is the whole argument for the
 * change: the bookkeeping still exists, but it is attributable and local
 * instead of global and anonymous.
 *
 * WHY THE STALENESS MATTERS rather than being tidy-up: slack is a hole. The
 * regression assertion is `out.length > EXPECTED`, so while the floor sat at
 * 115 against a real 111, four NEW uncoerced accumulations could merge green —
 * in the only systemic detector for a family that has produced #1811, #1889,
 * #1892, #1898, #1911, #1939, #1941, #1949, #1950, #1952 and #1955.
 *
 * THE FIX IS TO DERIVE THE GUARANTEE PER FILE. A file that currently has N
 * findings may never have more than N. That is strictly stronger than the
 * global count and needs no hand-maintenance in the direction everyone is
 * pushing:
 *
 *   - A fix in file A can no longer create slack in file B. Under the global
 *     count it always did, which is exactly how all nine lowerings happened.
 *   - A file that reaches zero is pinned at zero automatically, so the
 *     hand-written "stays fixed" list below stops being the only thing
 *     protecting a fixed file — it covered 4 files out of the ~20 fixed.
 *   - Lowering is still RECORDED, but only for the file that changed, and the
 *     failure message names it. Bookkeeping is proportional to the fix.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO. It does not auto-accept a lowered count
 * by rewriting itself. "Progress must be recorded" is the right rule and
 * #1826's argument for keeping both directions distinguishable in CI output
 * stands: a regression and a bookkeeping lapse must not look alike. What
 * changes is the BLAST RADIUS of the bookkeeping, from global to one file.
 *
 * The global EXPECTED is kept as a secondary total, because it is the number
 * the issue history refers to and because it catches a whole file disappearing
 * from FILES (a per-file cap of N on a file that is no longer scanned reads as
 * 0 findings, which per-file alone would accept).
 */
const PER_FILE_CAP = new Map([
  // #2001 removed services/fundraisingAnalyticsService.js (was 16, the largest
  // entry here). An absent file caps at 0 via `PER_FILE_CAP.get(file) || 0`,
  // so it is now pinned clean rather than merely reduced.
  ['models/Stakeholder.js', 10],
  ['services/performanceOptimizer.js', 8],
  ['models/CashFlowStatement.js', 7],
  ['models/Investor.js', 7],
  // #2035: 6 -> 2. #2163: 2 -> 1 (the revenue total). The one remaining
  // finding is `forecasts.reduce(... f.confidence)`, an in-process array.
  ['services/advancedAnalyticsService.js', 1],
  ['services/zerodbMonitoringService.js', 5],
  // #2034: 3 -> 1. `getCompanyConversionSummary`'s two `+=` sites now coerce.
  // The ONE remaining finding is `:121 totalShares += calculation.sharesIssued`,
  // which is a detector limitation rather than a defect: that value is computed
  // by `SAFEConversion.calculateConversion` via `Math.floor(... / ...)`, and
  // division coerces where `+` does not. The file documents this asymmetry at
  // :134-139 as "the whole reason this family hides". Left at 1 rather than
  // suppressed, so the entry stays visible if that derivation ever changes.
  ['services/safeConversionService.js', 1],
  ['services/stakeholderReportService.js', 3],
  ['models/EquityGrant.js', 2],
  ['models/investmentTrackerModel.js', 2],
  ['models/RiskFactors.js', 2],
  ['models/TriggerHistory.js', 2],
  ['services/rlhfService.js', 2],
  ['controllers/mercuryController.js', 1],
  ['controllers/transactionController.js', 1],
  ['models/ConvertibleNote.js', 1],
  ['models/DilutionCalculation.js', 1],
  ['models/FinancialForecast.js', 1],
  ['models/PreferredTerms.js', 1],
  ['models/SAFE.js', 1],
  // #2034: entry REMOVED (was 1). `getTotalSharesForRound:414` was
  // `total + (conv.sharesIssued || 0)` — `|| 0` does not coerce, so it
  // concatenated. It now uses `numericField`, and the file has no findings
  // left. This was the only REACHABLE of #2034's three sites, and per that
  // model's own :121 the figure is "how many shares a funding round issued".
  ['models/ShareClass.js', 1],
  ['models/TaxCalculator.js', 1],
  ['models/ValuationDocument.js', 1],
  ['models/ValuationMethods.js', 1],
  ['models/Warrant.js', 1],
  ['models/WebhookDelivery.js', 1],
  ['services/documentClassificationService.js', 1],
  ['services/financialAnalyticsService.js', 1],
  ['services/investmentSimilarityService.js', 1],
  ['services/tenderOfferService.js', 1],
]);

/**
 * Issue #1911 item 1: SEVERITY-WHEN-ASSESSED, per finding.
 *
 * #1911's measurement: of the entries anyone traced downstream, roughly two in
 * three were decision-affecting (an exercise cap, a suppression threshold, the
 * version served as current) while reading like reporting chores — and
 * nothing on the list distinguished "traced, harmless" from "never looked at".
 * So every live finding is listed here with the severity it was assessed at:
 *
 *   UNASSESSED          listed by the detector; nobody has followed the value
 *                       downstream. NOT "low severity" — unknown.
 *   FALSE_POSITIVE      traced; the operand is not a stored string (computed
 *                       in-process, or produced by coercing arithmetic).
 *   REPORTING_ONLY      traced; a real defect whose wrong value only reaches a
 *                       read-side response.
 *   DECISION_AFFECTING  traced; the value gates a decision, is persisted, or
 *                       sets a money/authorization figure. Fix these first.
 *
 * Anything other than UNASSESSED must name where it was assessed
 * (`assessedIn: '#NNNN'`) and say why in `note`, so the claim can be checked.
 *
 * KEYED BY `file target += operand`, NOT BY LINE. Line-keyed entries rot the
 * first time the file shifts (the DELIBERATE map's documented weakness), and
 * this map is checked for exact coverage in both directions, so a fixed site
 * fails here until its entry is removed — the same bookkeeping PER_FILE_CAP
 * already asks for, at the same moment. `count` covers identical expressions
 * at several lines (e.g. Investor.js's two `reduce(sum) += inv.amount`).
 *
 * Re-derived from a detector run on the tree this landed on (70 findings,
 * 65 distinct keys), and re-checked after #1973's numericField change, which
 * does not move it: numericField is a coercer here whatever its fallback does.
 *
 * KNOWN GAP, stated so the vocabulary is not over-read: a severity applies to
 * the finding, and #1911 measured that this detector sees under half of a
 * file's real defects (WaterfallAllocation: 8 of 17). An all-FALSE_POSITIVE
 * file is not a clean file.
 */
const SEVERITY = new Map([
  ["controllers/mercuryController.js totalInflows += txn.amount", { count: 1, severity: "UNASSESSED" }],
  ["controllers/transactionController.js summary.totalAmount += txn.amount", { count: 1, severity: "UNASSESSED" }],
  ["models/CashFlowStatement.js operatingCashFlow += operating.changeInAccountsPayable", { count: 1, severity: "UNASSESSED" }],
  ["models/CashFlowStatement.js operatingCashFlow += operating.changeInAccountsReceivable", { count: 1, severity: "UNASSESSED" }],
  ["models/CashFlowStatement.js operatingCashFlow += operating.changeInAccruedExpenses", { count: 1, severity: "UNASSESSED" }],
  ["models/CashFlowStatement.js operatingCashFlow += operating.changeInDeferredRevenue", { count: 1, severity: "UNASSESSED" }],
  ["models/CashFlowStatement.js operatingCashFlow += operating.changeInInventory", { count: 1, severity: "UNASSESSED" }],
  ["models/CashFlowStatement.js operatingCashFlow += operating.changeInPrepaidExpenses", { count: 1, severity: "UNASSESSED" }],
  ["models/CashFlowStatement.js operatingCashFlow += operating.otherWorkingCapitalChanges", { count: 1, severity: "UNASSESSED" }],
  ["models/ConvertibleNote.js totalPrincipal += n.principalAmount", { count: 1, severity: "UNASSESSED" }],
  ["models/DilutionCalculation.js reduce(total) += stakeholder.dilutionPercentage", { count: 1, severity: "UNASSESSED" }],
  ["models/EquityGrant.js recognizedExpense += grant.asc718ExpenseRecognized", { count: 1, severity: "UNASSESSED" }],
  ["models/EquityGrant.js totalExpense += grant.asc718ExpenseTotal", { count: 1, severity: "UNASSESSED" }],
  ["models/FinancialForecast.js summary[line.metric].total += line.value", { count: 1, severity: "UNASSESSED" }],
  ["models/investmentTrackerModel.js reduce(total) += tracker.CurrentValue", { count: 1, severity: "UNASSESSED" }],
  ["models/investmentTrackerModel.js reduce(total) += tracker.EquityPercentage", { count: 1, severity: "UNASSESSED" }],
  ["models/Investor.js reduce(sum) += inv.amount", { count: 2, severity: "UNASSESSED" }],
  ["models/Investor.js reduce(total) += inv.equityPercentage", { count: 1, severity: "UNASSESSED" }],
  ["models/Investor.js reduce(total) += inv.totalInvested", { count: 1, severity: "UNASSESSED" }],
  ["models/Investor.js summary.byType[type].invested += inv.totalInvested", { count: 1, severity: "UNASSESSED" }],
  ["models/Investor.js summary.totalInvested += inv.totalInvested", { count: 1, severity: "UNASSESSED" }],
  ["models/Investor.js summary.totalShares += inv.totalShares", { count: 1, severity: "UNASSESSED" }],
  ["models/PreferredTerms.js preference += preferredTerms.accruedDividends", { count: 1, severity: "UNASSESSED" }],
  ["models/RiskFactors.js reduce(sum) += f.riskScore", { count: 2, severity: "UNASSESSED" }],
  ["models/SAFE.js reduce(total) += safe.investmentAmount", { count: 1, severity: "UNASSESSED" }],
  ["models/ShareClass.js reduce(sum) += sc.outstandingShares", { count: 1, severity: "UNASSESSED" }],
  ["models/Stakeholder.js reduce(sum) += s.totalExercisedShares", { count: 1, severity: "UNASSESSED" }],
  ["models/Stakeholder.js reduce(sum) += s.totalForfeitedShares", { count: 1, severity: "UNASSESSED" }],
  ["models/Stakeholder.js reduce(sum) += s.totalGrantedShares", { count: 2, severity: "UNASSESSED" }],
  ["models/Stakeholder.js reduce(sum) += s.totalUnvestedShares", { count: 1, severity: "UNASSESSED" }],
  ["models/Stakeholder.js reduce(sum) += s.totalVestedShares", { count: 2, severity: "UNASSESSED" }],
  ["models/Stakeholder.js totalExercisedShares += grant.exercisedShares", { count: 1, severity: "UNASSESSED" }],
  ["models/Stakeholder.js totalUnvestedShares += grant.unvestedShares", { count: 1, severity: "UNASSESSED" }],
  ["models/Stakeholder.js totalVestedShares += grant.vestedShares", { count: 1, severity: "UNASSESSED" }],
  ["models/TaxCalculator.js reduce(sum) += calc.CalculatedTax", { count: 1, severity: "UNASSESSED" }],
  ["models/TriggerHistory.js stats.totalRecipients += r.recipientCount", { count: 1, severity: "UNASSESSED" }],
  ["models/TriggerHistory.js totalDuration += r.executionDurationMs", { count: 1, severity: "UNASSESSED" }],
  ["models/ValuationDocument.js reduce(sum) += d.fileSize", { count: 1, severity: "UNASSESSED" }],
  ["models/ValuationMethods.js reduce(sum) += m.weight", { count: 1, severity: "UNASSESSED" }],
  ["models/Warrant.js reduce(sum) += w.remainingShares", { count: 1, severity: "UNASSESSED" }],
  ["models/WebhookDelivery.js totalDuration += delivery.duration", { count: 1, severity: "UNASSESSED" }],
  ["services/advancedAnalyticsService.js reduce(sum) += f.confidence", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1911", note: "`forecasts` is built a few lines above from Math.max(...) numbers; never read from the store" }],
  ["services/advancedAnalyticsService.js reduce(sum) += r.totalRevenue", { count: 1, severity: "REPORTING_ONLY", assessedIn: "#1911", note: "LIVE DEFECT, contrary to #2035's note that both remaining entries are deliberate: rows come from FinancialReport.find, so `(r.totalRevenue || 0)` concatenates into report.revenue.total. Read-side report only; not fixed here" }],
  ["services/documentClassificationService.js reduce(sum) += e.confidence", { count: 1, severity: "UNASSESSED" }],
  ["services/financialAnalyticsService.js reduce(sum) += dp.value", { count: 1, severity: "UNASSESSED" }],
  ["services/investmentSimilarityService.js totalAmount += metadata.amount", { count: 1, severity: "UNASSESSED" }],
  ["services/performanceOptimizer.js byTable[tableName].totalDuration += query.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/performanceOptimizer.js fieldFrequency[compoundKey].totalDuration += query.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/performanceOptimizer.js fieldFrequency[key].totalDuration += query.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/performanceOptimizer.js patterns[pattern].totalDuration += query.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/performanceOptimizer.js performanceBySize[size].totalDuration += batch.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/performanceOptimizer.js querySignatures[signature].totalDuration += query.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/performanceOptimizer.js reduce(sum) += b.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/performanceOptimizer.js reduce(sum) += q.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/rlhfService.js ratingSum += fb.rating", { count: 2, severity: "UNASSESSED" }],
  ["services/safeConversionService.js totalShares += calculation.sharesIssued", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#2034", note: "computed by SAFEConversion.calculateConversion via Math.floor(.../...), which coerces; detector cannot see provenance" }],
  ["services/stakeholderReportService.js reduce(sum) += h.shares", { count: 1, severity: "UNASSESSED" }],
  ["services/stakeholderReportService.js reduce(sum) += h.unvestedShares", { count: 1, severity: "UNASSESSED" }],
  ["services/stakeholderReportService.js reduce(sum) += h.vestedShares", { count: 1, severity: "UNASSESSED" }],
  ["services/tenderOfferService.js totalSharesAccepted += allocation.sharesAccepted", { count: 1, severity: "UNASSESSED" }],
  ["services/zerodbMonitoringService.js byTable[tableName].totalDuration += query.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/zerodbMonitoringService.js fieldFrequency[key].totalDuration += op.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/zerodbMonitoringService.js patterns[pattern].totalDuration += query.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/zerodbMonitoringService.js querySignatures[signature].totalDuration += op.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
  ["services/zerodbMonitoringService.js reduce(sum) += q.duration", { count: 1, severity: "FALSE_POSITIVE", assessedIn: "#1811", note: "in-process timing the service computed itself; `duration` only collides by NAME with a declared field (see this file's header)" }],
]);

/** Live findings grouped by line-independent key, with counts. */
function findingsByKey(out) {
  const byKey = new Map();
  for (const entry of out) {
    const key = entry.replace(/^([^:]+):\d+ /, '$1 ');
    byKey.set(key, (byKey.get(key) || 0) + 1);
  }
  return byKey;
}

/** Findings grouped by file path, from the live scan. */
function findingsByFile(out) {
  const byFile = new Map();
  for (const entry of out) {
    const file = entry.slice(0, entry.indexOf(':'));
    byFile.set(file, (byFile.get(file) || 0) + 1);
  }
  return byFile;
}

function currentFindings() {
  const out = [];
  const unparseable = [];
  for (const file of FILES) {
    let src;
    try { src = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
    let found;
    try {
      found = findUncoercedAccumulations(src);
    } catch (e) {
      // Reported, never skipped: a silent skip is how a guard quietly stops
      // covering what it claims to.
      unparseable.push(`${path.relative(REPO_ROOT, file)}: ${e.message.slice(0, 120)}`);
      continue;
    }
    const rel = path.relative(REPO_ROOT, file);
    for (const f of found) {
      if (!NUMERIC_FIELDS.has(f.field)) continue;
      if (DELIBERATE.has(`${rel}:${f.line}`)) continue;
      out.push(`${rel}:${f.line} ${f.target} += ${f.operand}`);
    }
  }
  return { out, unparseable };
}

describe('#1811 the numeric-accumulation ledger', () => {
  it('scans a real production tree, not an empty list', () => {
    // Anti-vacuity. Without this the whole suite is green while proving
    // nothing — the #1494 shape of 272 green tests guarding unloadable code.
    expect(FILES.length).toBeGreaterThan(400);
    expect(FILES.some((f) => f.endsWith('services/equityPlanReportService.js'))).toBe(true);
    expect(FILES.some((f) => f.endsWith('services/equityGrantService.js'))).toBe(true);
    expect(FILES.some((f) => f.endsWith('models/Stakeholder.js'))).toBe(true);
  });

  it('reads the numeric field names out of the real schemas', () => {
    // If this set were empty the guard would report zero findings and look
    // clean, which is the most likely way for it to fail silently.
    expect(NUMERIC_FIELDS.size).toBeGreaterThan(100);
    for (const f of ['numberOfShares', 'exercisedShares', 'authorizedShares']) {
      expect(NUMERIC_FIELDS.has(f)).toBe(true);
    }
  });

  it('parses every file it scans', () => {
    const { unparseable } = currentFindings();
    expect(unparseable).toEqual([]);
  });

  it('no NEW uncoerced accumulation is introduced', () => {
    const { out } = currentFindings();
    // The message carries the whole list, so a failure tells you what to fix
    // rather than only that a number moved.
    if (out.length > EXPECTED) {
      throw new Error(
        `${out.length} uncoerced accumulations over schema-declared numeric `
        + `fields, up from ${EXPECTED}. New sites must use utils/numericField.\n\n`
        + out.join('\n')
      );
    }
    expect(out.length).toBeLessThanOrEqual(EXPECTED);
  });

  /**
   * The counterpart, and the reason EXPECTED is exact rather than a ceiling.
   *
   * Kept as a SEPARATE assertion from the one above even though exact match
   * subsumes both directions, because they fail for different reasons and a
   * reader has to tell them apart instantly: the test above failing means a
   * regression was introduced; this one failing means progress was made and
   * not recorded. Collapsing them into one `toBe(EXPECTED)` would make a new
   * cross-tenant-arithmetic bug and a bookkeeping lapse indistinguishable in
   * CI output — the same argument #1826 made for keeping both there.
   */
  it('EXPECTED is not stale — sites fixed must be recorded here', () => {
    const { out } = currentFindings();
    if (out.length < EXPECTED) {
      throw new Error(
        `Only ${out.length} uncoerced accumulations remain, but EXPECTED says `
        + `${EXPECTED}. ${EXPECTED - out.length} site(s) were fixed without `
        + 'lowering it.\n\n'
        + `Set EXPECTED = ${out.length} and note in a comment which file was `
        + 'fixed. Slack here is not harmless: a regression must exceed EXPECTED, '
        + `so right now ${EXPECTED - out.length} new site(s) would land green.\n\n`
        + 'Remaining:\n' + out.join('\n')
      );
    }
    expect(out.length).toBe(EXPECTED);
  });

  /**
   * Issue #1968: the per-file guarantee. This is the assertion that actually
   * prevents a regression; the global EXPECTED above is now a secondary total.
   *
   * A file not in PER_FILE_CAP has a cap of ZERO, so every already-clean file
   * is pinned clean automatically — including the ~16 fixed files the
   * hand-written "stays fixed" list below never covered.
   */
  it('no file exceeds its recorded number of uncoerced accumulations', () => {
    const { out } = currentFindings();
    const byFile = findingsByFile(out);

    const regressions = [];
    for (const [file, count] of byFile.entries()) {
      const cap = PER_FILE_CAP.get(file) || 0;
      if (count > cap) {
        const sites = out.filter((o) => o.startsWith(`${file}:`));
        regressions.push(
          `${file}: ${count} findings, recorded cap ${cap}\n`
          + sites.map((s) => `    ${s}`).join('\n')
        );
      }
    }

    if (regressions.length) {
      throw new Error(
        `${regressions.length} file(s) gained uncoerced accumulations over `
        + 'schema-declared numeric fields. New sites must use '
        + 'utils/numericField.\n\n'
        + regressions.join('\n\n')
        + '\n\nA file absent from PER_FILE_CAP has a cap of 0 — deliberate, so '
        + 'a clean file stays clean without anyone having to list it.\n'
      );
    }
    expect(regressions).toEqual([]);
  });

  /**
   * Issue #1968: the counterpart, scoped per file so bookkeeping is
   * proportional to the fix.
   *
   * Under the global count, fixing ANY file made EXPECTED stale and turned the
   * suite red for the whole fleet until someone re-measured — which happened
   * nine times (see PER_FILE_CAP's header). Here, fixing file A requires
   * lowering only file A's entry, and the message names it.
   */
  it('no file has a stale cap — a fix must be recorded against that file', () => {
    const { out } = currentFindings();
    const byFile = findingsByFile(out);

    const stale = [];
    for (const [file, cap] of PER_FILE_CAP.entries()) {
      const actual = byFile.get(file) || 0;
      if (actual < cap) {
        stale.push(
          `${file}: ${actual} findings remain, cap says ${cap} — `
          + `${cap - actual} fixed without lowering it`
          + (actual === 0 ? ' (remove the entry entirely)' : ` (set it to ${actual})`)
        );
      }
    }

    if (stale.length) {
      throw new Error(
        'Progress was made and not recorded. Slack is not harmless: a '
        + 'regression must EXCEED the cap, so each unit of slack is one new '
        + 'site that would land green.\n\n'
        + stale.join('\n')
        // Only mention the global total when it actually needs moving. Saying
        // "set EXPECTED = 111 (currently 111)" on an offsetting change is the
        // kind of noise that teaches a reader to skim the message.
        + (out.length !== EXPECTED
          ? `\n\nAlso set EXPECTED = ${out.length} (currently ${EXPECTED}).\n`
          : '\n')
      );
    }
    expect(stale).toEqual([]);
  });

  it('PER_FILE_CAP sums to EXPECTED, so the two signals cannot disagree', () => {
    // Guards the one thing per-file alone cannot see: a file dropping out of
    // FILES entirely reads as 0 findings and would be accepted as "fixed".
    // Cross-checking the total catches that.
    let sum = 0;
    for (const n of PER_FILE_CAP.values()) sum += n;
    expect(sum).toBe(EXPECTED);
  });

  /**
   * Issue #1911 item 1: every listed finding carries the severity it was
   * ASSESSED at, so "traced, reporting-only" and "never looked at" stop
   * reading alike. See SEVERITY for the vocabulary.
   */
  it('#1911: every live finding has a SEVERITY entry, with an exact count', () => {
    const live = findingsByKey(currentFindings().out);
    const problems = [];
    for (const [key, count] of live) {
      const entry = SEVERITY.get(key);
      if (!entry) problems.push(`${key}: no SEVERITY entry (add one; UNASSESSED is a valid answer)`);
      else if (entry.count !== count) problems.push(`${key}: SEVERITY says ${entry.count}, found ${count}`);
    }
    for (const key of SEVERITY.keys()) {
      if (!live.has(key)) problems.push(`${key}: no longer found — remove its SEVERITY entry`);
    }
    expect(problems).toEqual([]);
  });

  it('#1911: SEVERITY uses the fixed vocabulary, and every assessment cites where it was made', () => {
    for (const [key, entry] of SEVERITY) {
      expect(`${key}: ${entry.severity}`).toMatch(
        /: (UNASSESSED|FALSE_POSITIVE|REPORTING_ONLY|DECISION_AFFECTING)$/
      );
      if (entry.severity !== 'UNASSESSED') {
        expect(`${key}: ${entry.assessedIn}`).toMatch(/: #\d+/);
        expect(typeof entry.note).toBe('string');
        expect(entry.note.length).toBeGreaterThan(20);
      }
    }
  });

  it('#1911: SEVERITY counts sum to EXPECTED', () => {
    let sum = 0;
    for (const entry of SEVERITY.values()) sum += entry.count;
    expect(sum).toBe(EXPECTED);
  });

  it('PER_FILE_CAP names no file that is no longer scanned', () => {
    // Same reasoning as the DELIBERATE staleness check: a cap on a file the
    // detector cannot see is an excuse nothing can check (#1235).
    const scanned = new Set(FILES.map((f) => path.relative(REPO_ROOT, f)));
    for (const file of PER_FILE_CAP.keys()) {
      expect(scanned.has(file)).toBe(true);
    }
  });

  it('the files fixed for #1811, #1800, #1772 and #1779 stay fixed', () => {
    // EXPECTED alone would let a fixed file regress as long as something
    // else was fixed in the same change. These four are pinned at zero.
    const { out } = currentFindings();
    const fixed = [
      'services/equityPlanReportService.js',
      'services/equityGrantService.js',
      'services/waterfallAnalysisService.js',
      'services/safeDilutionService.js',
      // #2001: was this ledger's largest entry at 16 sites.
      'services/fundraisingAnalyticsService.js',
    ];
    for (const file of fixed) {
      const offenders = out.filter((o) => o.startsWith(`${file}:`));
      expect(offenders).toEqual([]);
    }
  });

  it('every deliberate exception carries a reason', () => {
    for (const [site, reason] of DELIBERATE.entries()) {
      expect(site).toMatch(/^[\w/.-]+:\d+$/);
      expect(typeof reason).toBe('string');
      expect(reason.length).toBeGreaterThan(30);
    }
  });

  it('no deliberate exception names a site that no longer exists', () => {
    // An exception for a line that has moved or gone is an excuse the guard
    // can no longer check — the way #1235's ratchet came to excuse 53 routes
    // that were already fixed.
    for (const site of DELIBERATE.keys()) {
      const [rel] = site.split(':');
      expect(fs.existsSync(path.join(REPO_ROOT, rel))).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// The detector's own tests — it is the load-bearing part, so it is tested
// ---------------------------------------------------------------------------

describe('#1811 the detector itself', () => {
  const findIn = (src) => findUncoercedAccumulations(src).map((f) => f.operand);

  it('flags a plain uncoerced accumulation', () => {
    expect(findIn('let t = 0; for (const g of gs) { t += g.numberOfShares; }'))
      .toEqual(['g.numberOfShares']);
  });

  it('flags `|| 0`, which guards absence but not type', () => {
    // The single most important case: this idiom is on every site in all six
    // files and is why they read as safe.
    expect(findIn('let t = 0; t += g.numberOfShares || 0;'))
      .toEqual(['g.numberOfShares']);
  });

  it('flags `?? 0` for the same reason', () => {
    expect(findIn('let t = 0; t += g.numberOfShares ?? 0;'))
      .toEqual(['g.numberOfShares']);
  });

  it('flags an uncoerced reduce', () => {
    expect(findIn('const t = gs.reduce((sum, g) => sum + g.numberOfShares, 0);'))
      .toEqual(['g.numberOfShares']);
  });

  it('flags a reduce with the accumulator on the right', () => {
    expect(findIn('const t = gs.reduce((sum, g) => g.numberOfShares + sum, 0);'))
      .toEqual(['g.numberOfShares']);
  });

  it('flags a reduce whose operand is wrapped in `|| 0`', () => {
    expect(findIn('const t = gs.reduce((sum, g) => sum + (g.numberOfShares || 0), 0);'))
      .toEqual(['g.numberOfShares']);
  });

  it('does NOT flag Number()', () => {
    expect(findIn('let t = 0; t += Number(g.numberOfShares);')).toEqual([]);
  });

  it('does NOT flag numericField()', () => {
    expect(findIn('let t = 0; t += numericField(g.numberOfShares);')).toEqual([]);
  });

  it('does NOT flag parseFloat or parseInt', () => {
    expect(findIn('let t = 0; t += parseFloat(g.x); t += parseInt(g.y, 10);')).toEqual([]);
  });

  it('does NOT flag a unary plus', () => {
    expect(findIn('let t = 0; t += +g.numberOfShares;')).toEqual([]);
  });

  it('does NOT flag a Math.* wrapper', () => {
    expect(findIn('let t = 0; t += Math.max(0, g.numberOfShares);')).toEqual([]);
  });

  it('does NOT flag a coercion wrapped across lines', () => {
    // The false-negative class a line-based matcher cannot see.
    expect(findIn(`
      let t = 0;
      t += numericField(
        g.numberOfShares
      );
    `)).toEqual([]);
  });

  it('does NOT flag an ALL_CAPS constant lookup', () => {
    // capitalReconciliationService's WEIGHT.* — in-memory numbers, excluded
    // structurally rather than by a documented exception.
    expect(findIn('let s = 0; s += WEIGHT.AMOUNT_EXACT;')).toEqual([]);
    expect(findIn('let s = 0; s += SCORES.HIGH.value;')).toEqual([]);
  });

  it('does NOT flag a for-loop step', () => {
    // blackScholesService's integration steps.
    expect(findIn('for (let i = 0; i < n; i += opts.step) { x(); }')).toEqual([]);
  });

  it('does NOT flag an intrinsically numeric field', () => {
    expect(findIn('let t = 0; t += rows.length; t += m.size; t += r.count;')).toEqual([]);
  });

  it('does NOT flag an operand built with a coercing operator', () => {
    // `-`, `*`, `/` all coerce, so the string is already gone. This is the
    // real case at equityPlanReportService's outstandingOptions, which the
    // issue's line-based pass over-reported.
    expect(findIn('let t = 0; t += (g.numberOfShares || 0) - (g.exercisedShares || 0);'))
      .toEqual([]);
    expect(findIn('let t = 0; t += g.shares * g.price;')).toEqual([]);
  });

  it('flags BOTH operands of an uncoerced `+` inside an accumulation', () => {
    expect(findIn('let t = 0; t += g.vestedShares + g.unvestedShares;'))
      .toEqual(['g.vestedShares', 'g.unvestedShares']);
  });

  it('flags a computed member access with a literal key', () => {
    expect(findIn("let t = 0; t += row['numberOfShares'];"))
      .toEqual(["row['numberOfShares']"]);
  });

  it('does NOT flag accumulation of a bare identifier', () => {
    // `total += n` carries no field name, so there is nothing to look up in
    // the schema set. Named as a known blind spot in the header rather than
    // pretended away.
    expect(findIn('let t = 0; const n = g.numberOfShares; t += n;')).toEqual([]);
  });

  it('reports the line and target so a finding is actionable', () => {
    const found = findUncoercedAccumulations('let t = 0;\nt += g.numberOfShares;');
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(2);
    expect(found[0].target).toBe('t');
    expect(found[0].field).toBe('numberOfShares');
  });
});
