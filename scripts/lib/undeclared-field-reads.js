'use strict';

/**
 * Issue #1906: the fourth defect class — a reader asks a row for a field name
 * NO models/ schema declares, gets `undefined`, and `|| 0` turns it into a
 * confident zero.
 *
 * Two known instances, both found by someone happening to read a file:
 *   #1873  all 4 stakeholder reports read undeclared names -> silent zeros
 *   #1869  option-pool-summary read grant.quantity / vestedQuantity /
 *          exercisedQuantity -> every company's pool reported 0 granted, 0%
 *
 * Existing detectors cannot see it, because each matches a different mechanism:
 * `_id` vs `row_id` is the right field wrongly SPELLED; string concatenation is
 * the right field with the wrong TYPE; an undefined `companyId` is the right
 * field with a missing PREDICATE. Here the field simply is not there, so there
 * is no type confusion and no id confusion to match on.
 *
 * Strikingly, `numericAccumulationLedger` already *saw* #1869's fields and
 * discarded them — its docblock records `grant.vestedQuantity`,
 * `grant.exercisedQuantity` and `plan.sharesReserved` as "filtered out — no
 * models/ schema declares it". This detector is deliberately that filter's
 * COMPLEMENT: the population the numeric ledger throws away is exactly the
 * population this family lives in.
 *
 * WHY THIS IS NOT JUST "FLAG EVERY UNDECLARED FIELD".
 * #1189: the base model does not enforce declared schema, so an undeclared
 * field CAN legitimately be stored and read back — `plan.sharesReserved` is a
 * real production number whose model drifted from its table. A guard flagging
 * every undeclared access would be a large excuse list, which is #1235's
 * failure mode (53 already-fixed routes still excused, and a revert of any of
 * them passing green).
 *
 * So the population is scoped by three conditions, all structural:
 *
 *   1. The binding must be provably a row of a KNOWN model — obtained from
 *      `Model.find/findOne/findById/findByCompany/...` in the SAME function.
 *      Same-function only keeps this a shape pass with no dataflow. It also
 *      means every count is a LOWER BOUND, and this module says so rather
 *      than letting a reader infer completeness.
 *
 *   2. The field must not be declared by that model's own schema. Read from
 *      models/ by parsing it — never a hand list, which is the property
 *      #1748 records the `_id` guard as lacking and #1494's route ledger as
 *      having lost within hours.
 *
 *   3. The read must be ZERO-PRODUCING: consumed by arithmetic, a comparison,
 *      or a `|| 0` / `?? 0` default. This is the condition that separates a
 *      wrong NUMBER from a merely missing STRING. An undeclared string read
 *      renders as `undefined` in output, which is visible; an undeclared
 *      number behind `|| 0` renders as `0`, which is a confident lie and the
 *      one with the compliance consequence.
 *
 * Condition 3 is the whole trick, and it cuts both ways deliberately: `|| 0` is
 * what converts the bug into a silent zero AND is perfectly legitimate on a
 * genuinely optional declared field. Flagging it only when the field is
 * undeclared is what makes the predicate decidable.
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** Production code only. A detector over tests/ would be noisy — see #1906. */
const SCAN_DIRS = ['services', 'controllers', 'jobs', 'utils', 'middleware'];

/** Model read methods that return a row (or rows) of that model. */
const ROW_RETURNING = new Set([
  'find', 'findOne', 'findById', 'findByCompany', 'findByTransaction',
  'findAll', 'findPending', 'findByEmail', 'findByStatus', 'findByIds',
]);

/**
 * Members that exist on every object/array and are never schema fields.
 * Same reasoning as the numeric ledger's INTRINSIC_FIELDS, widened because
 * this detector looks at all reads rather than only accumulated ones.
 */
const INTRINSIC = new Set([
  'length', 'size', 'count', 'constructor', 'prototype', '__proto__',
  'then', 'catch', 'finally', 'toString', 'valueOf', 'hasOwnProperty',
  'map', 'filter', 'reduce', 'forEach', 'find', 'some', 'every', 'sort',
  'slice', 'splice', 'push', 'pop', 'shift', 'unshift', 'concat', 'join',
  'includes', 'indexOf', 'keys', 'values', 'entries', 'flat', 'flatMap',
  'reverse', 'at', 'findIndex', 'toFixed', 'trim', 'split', 'replace',
]);

/**
 * Infrastructure fields every ZeroDB row carries regardless of schema.
 * `row_id` is the real id (never `_id` — that spelling is #1661's family).
 */
const ROW_INFRASTRUCTURE = new Set([
  'row_id', 'id', 'data', 'created_at', 'updated_at', 'createdAt', 'updatedAt',
  'table_name', 'project_id',
]);

/** Visit every AST node, passing the ancestor chain. */
function walkAst(node, visit, ancestors = []) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) walkAst(n, visit, ancestors);
    return;
  }
  if (typeof node.type !== 'string') return;
  visit(node, ancestors);
  const next = ancestors.concat(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'leadingComments'
        || key === 'trailingComments' || key === 'innerComments') continue;
    walkAst(node[key], visit, next);
  }
}

function parseSource(source) {
  return parse(source, {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    plugins: ['classProperties', 'objectRestSpread'],
  });
}

/**
 * Every field name each models/ file declares, keyed by model variable name.
 *
 * Returns `{ byModel: Map<modelName, Set<field>>, allDeclared: Set<field> }`.
 *
 * Declarations are matched in both shapes the repo uses — `field: { type: ... }`
 * and a bare `field: 'string'` in a schema literal — plus any key appearing in
 * a `VALID_*`/`FIELDS` array, because several models declare their surface that
 * way. Over-collecting here is the SAFE direction: a field wrongly believed
 * declared is a missed finding (false negative), while one wrongly believed
 * undeclared is a false positive, and a detector that cries wolf gets disabled.
 */
function declaredFieldsByModel() {
  const byModel = new Map();
  const allDeclared = new Set();
  const modelsDir = path.join(REPO_ROOT, 'models');

  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(p); continue; }
      if (!entry.name.endsWith('.js')) continue;
      let src;
      try { src = fs.readFileSync(p, 'utf8'); } catch (e) { continue; }

      const fields = new Set();
      // `field: { type: '...' }` — the canonical declaration.
      for (const m of src.matchAll(/(\w+)\s*:\s*\{[^}]*type\s*:\s*['"]/g)) fields.add(m[1]);
      // `field: 'string'` / `field: Number` shorthand inside a schema object.
      for (const m of src.matchAll(/^\s{2,}(\w+)\s*:\s*(?:['"]\w+['"]|Number|String|Boolean|Date)\s*,?\s*$/gm)) {
        fields.add(m[1]);
      }
      // Declared surfaces listed as string arrays.
      for (const m of src.matchAll(/(?:VALID_\w*FIELDS|FIELDS|SCHEMA_FIELDS)\s*=\s*\[([^\]]*)\]/g)) {
        for (const q of m[1].matchAll(/['"](\w+)['"]/g)) fields.add(q[1]);
      }

      // Model variable name: the file's basename, and any `module.exports` name.
      const base = entry.name.replace(/\.js$/, '').replace(/Model$/, '');
      const names = new Set([base, base.charAt(0).toUpperCase() + base.slice(1)]);
      for (const name of names) {
        const existing = byModel.get(name) || new Set();
        for (const f of fields) existing.add(f);
        byModel.set(name, existing);
      }
      for (const f of fields) allDeclared.add(f);
    }
  };
  walk(modelsDir);
  return { byModel, allDeclared };
}

/** `a.b.c` -> 'c'. Only non-computed string keys. */
function tailField(member) {
  if (!member || member.type !== 'MemberExpression') return null;
  if (member.computed) return null;
  const prop = member.property;
  if (!prop || prop.type !== 'Identifier') return null;
  return prop.name;
}

/** The root identifier of `a.b.c` -> 'a'. */
function rootIdentifier(node) {
  let cur = node;
  while (cur && cur.type === 'MemberExpression') cur = cur.object;
  return cur && cur.type === 'Identifier' ? cur.name : null;
}

/**
 * Model bindings created in one function body.
 *
 * Recognises the shapes the known instances use:
 *   const g  = await EquityGrant.find(...)        -> g  is EquityGrant
 *   const [x] = await Model.find(...)             -> x  is Model
 *   for (const row of rows)                       -> row inherits rows' model
 *   rows.map((r) => ...) / .filter / .forEach     -> r  inherits rows' model
 *
 * Same-function scope only, by design: following a row across a function
 * boundary needs dataflow, which turns a shape pass into something else. The
 * cost is that counts are a LOWER BOUND.
 */
function modelBindingsInFunction(fnNode) {
  const bindings = new Map(); // varName -> modelName

  const modelFromCall = (init) => {
    let node = init;
    if (node && node.type === 'AwaitExpression') node = node.argument;
    if (!node || node.type !== 'CallExpression') return null;
    const callee = node.callee;
    if (!callee || callee.type !== 'MemberExpression') return null;
    const method = tailField(callee);
    if (!method || !ROW_RETURNING.has(method)) return null;
    const receiver = callee.object;
    if (!receiver || receiver.type !== 'Identifier') return null;

    // SHAPE 1: `EquityGrant.find(...)` — the model is the receiver, Capitalised
    // by convention throughout this repo.
    if (/^[A-Z]/.test(receiver.name)) return receiver.name;

    // SHAPE 2: `databaseAdapter.find('EquityGrant', { ... })` — the model is a
    // STRING ARGUMENT and the receiver is the adapter.
    //
    // This is the shape #1869's option-pool-summary uses, and missing it cost
    // that positive control outright: the detector reported 13 confident
    // findings while scoring 0 on a known instance sitting in the file it was
    // built to catch. It is also, on measurement, a dominant read pattern in
    // this codebase rather than an exception — so a detector that only
    // understood `Model.find` would have a blind spot roughly the size of the
    // thing it was looking for.
    if (/^(databaseAdapter|adapter|db)$/.test(receiver.name)) {
      const first = node.arguments[0];
      if (first && first.type === 'StringLiteral' && /^[A-Z]/.test(first.value)) {
        return first.value;
      }
    }
    return null;
  };

  // Pass 1: direct `const x = await Model.find(...)`.
  walkAst(fnNode, (node) => {
    if (node.type !== 'VariableDeclarator' || !node.init) return;
    const model = modelFromCall(node.init);
    if (!model) return;
    if (node.id.type === 'Identifier') {
      bindings.set(node.id.name, model);
    } else if (node.id.type === 'ArrayPattern') {
      for (const el of node.id.elements) {
        if (el && el.type === 'Identifier') bindings.set(el.name, model);
      }
    }
  });

  // Pass 1b: LATER ASSIGNMENT to an already-declared variable.
  //
  //     let equities = [];
  //     equities = await EquityGrant.find({ ... });     <- not a declarator
  //
  // Missing this is not a corner case: it is precisely how #1873's
  // `stakeholderReportService.aggregateHoldingsData` binds its rows, because
  // the read is wrapped in try/catch with a `[]` fallback — a shape any
  // fault-tolerant reader uses. A first version of this detector scanned only
  // declarators and therefore found NEITHER known instance, while still
  // reporting six confident findings elsewhere. That is the #1852 lesson in
  // miniature: the sweep looked like it worked.
  walkAst(fnNode, (node) => {
    if (node.type !== 'AssignmentExpression' || node.operator !== '=') return;
    if (!node.left || node.left.type !== 'Identifier') return;
    const model = modelFromCall(node.right);
    if (!model) return;
    bindings.set(node.left.name, model);
  });

  // Pass 2: propagate through iteration over a known collection. Repeated to a
  // fixed point so `rows -> row -> inner` chains resolve regardless of order.
  for (let i = 0; i < 4; i += 1) {
    const before = bindings.size;
    walkAst(fnNode, (node) => {
      // for (const row of rows)
      if (node.type === 'ForOfStatement') {
        const src = rootIdentifier(node.right);
        if (src && bindings.has(src) && node.left.type === 'VariableDeclaration') {
          const d = node.left.declarations[0];
          if (d && d.id.type === 'Identifier') bindings.set(d.id.name, bindings.get(src));
        }
        return;
      }
      // rows.map((r) => ...)
      if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
        const method = tailField(node.callee);
        if (!['map', 'filter', 'forEach', 'reduce', 'find', 'some', 'every', 'flatMap'].includes(method)) return;
        const src = rootIdentifier(node.callee.object);
        if (!src || !bindings.has(src)) return;
        const fn = node.arguments[0];
        if (!fn || (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression')) return;
        // reduce's row is the SECOND parameter; the first is the accumulator.
        const rowParam = method === 'reduce' ? fn.params[1] : fn.params[0];
        if (rowParam && rowParam.type === 'Identifier') bindings.set(rowParam.name, bindings.get(src));
      }
    });
    if (bindings.size === before) break;
  }

  return bindings;
}

/**
 * Is this member read ZERO-PRODUCING — i.e. does an `undefined` here silently
 * become a value rather than a visible `undefined`?
 *
 * Condition 3 from the header. Three accepted shapes:
 *   arithmetic   `a.x + 1`, `a.x * 2`, `sum += a.x`, `-a.x`
 *   comparison   `a.x > 0`, `a.x >= limit`
 *   zero default `a.x || 0`, `a.x ?? 0`
 *
 * `a.x || 'none'` is deliberately NOT included: it defaults to a string, so the
 * absence is visible in output rather than silently numeric.
 */
function zeroProducingContext(member, ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const parent = ancestors[i];
    const child = i === ancestors.length - 1 ? member : ancestors[i + 1];

    if (parent.type === 'BinaryExpression') {
      if (['+', '-', '*', '/', '%', '**'].includes(parent.operator)) return 'arithmetic';
      if (['>', '>=', '<', '<='].includes(parent.operator)) return 'comparison';
      return null;
    }
    if (parent.type === 'UnaryExpression' && ['-', '+'].includes(parent.operator)) return 'arithmetic';
    if (parent.type === 'AssignmentExpression'
        && ['+=', '-=', '*=', '/='].includes(parent.operator)
        && parent.right === child) {
      return 'arithmetic';
    }
    if (parent.type === 'LogicalExpression'
        && ['||', '??'].includes(parent.operator)
        && parent.left === child) {
      // Only a NUMERIC zero default hides the absence as a number.
      const r = parent.right;
      if (r && r.type === 'NumericLiteral' && r.value === 0) return 'zero-default';
      // Keep walking: `(a.x || 0) + 1` is still arithmetic.
      continue;
    }
    // A CALL WRAPPING THE READ.
    //
    // The first version of this detector exempted every CallExpression,
    // reasoning that `Number(a.x)` is a coercion the author chose deliberately.
    // That reasoning is wrong for THIS family, and it cost both positive
    // controls: #1869's pre-fix code reads
    //
    //     totalGranted += numericField(grant.quantity, 0);
    //
    // which is the zero-producing idiom exactly — just spelled with the shared
    // helper from #1784 instead of `|| 0`. Coercing an `undefined` to 0 is the
    // step that turns a missing field into a confident zero, so a coercion
    // helper with a 0 default is the *strongest* signal in this family, not an
    // exemption from it.
    //
    // The distinction that matters is the DEFAULT, not the call: a coercion
    // defaulting to 0 hides the absence as a number; one defaulting to null or
    // throwing does not.
    if (parent.type === 'CallExpression') {
      if (parent.callee && parent.callee.type === 'Identifier'
          && /^(numericField|toNumber|asNumber|num|parseAmount)$/.test(parent.callee.name)) {
        const fallback = parent.arguments[1];
        // `numericField(x, 0)` and the one-arg form (which defaults to 0).
        if (!fallback || (fallback.type === 'NumericLiteral' && fallback.value === 0)) {
          return 'coerced-zero-default';
        }
        return null;
      }
      if (parent.callee && parent.callee.type === 'Identifier'
          && /^(Number|parseInt|parseFloat)$/.test(parent.callee.name)) {
        // `Number(undefined)` is NaN, not 0 — visible rather than silent — so
        // it only joins this family when something downstream defaults it.
        continue;
      }
      return null;
    }
    if (parent.type === 'MemberExpression' && parent.object === child) continue;
    if (parent.type === 'ConditionalExpression') continue;
    if (parent.type === 'ParenthesizedExpression') continue;
    return null;
  }
  return null;
}

/**
 * Issue #1945 exposed a SECOND SURFACE FORM of this family that the member-read
 * walk below cannot see, and it produces the identical confident zero:
 *
 *     const { currentAssets = 0, currentLiabilities = 0 } = data;
 *     return currentLiabilities > 0 ? currentAssets / currentLiabilities : null;
 *
 * There is no MemberExpression anywhere. The `= 0` in the pattern IS the zero
 * default — `row.x || 0` written differently — so conditions 1 and 2 are
 * unchanged, and condition 3 is satisfied by the default itself rather than by
 * the surrounding expression.
 *
 * Measured with a positive control before widening, not inferred. Identical
 * undeclared names, two syntaxes:
 *
 *     destructure+default -> []                                    MISSED
 *     member || 0         -> [shareholdersEquity, costOfGoodsSold]  caught
 *
 * All three of `services/financialAnalyticsService.js`'s ratio calculators are
 * written this way, which is why that whole 11-field instance scored ZERO hits.
 * The ledger's count was therefore a count of ONE SPELLING rather than a
 * population figure — now said in the ledger header instead of left to be read
 * as coverage.
 *
 * Only NUMERIC defaults are accepted, matching `zeroProducingContext`'s rule
 * that `|| 'none'` is excluded: a string or `null` default leaves the absence
 * visible in output instead of silently numeric.
 */
function destructuredZeroDefaults(fnNode, bindings) {
  const out = [];

  const numericDefault = (node) => {
    if (!node) return false;
    if (node.type === 'NumericLiteral') return true;
    // `-1` and other unary-negated numeric forms.
    return node.type === 'UnaryExpression'
      && node.operator === '-'
      && node.argument
      && node.argument.type === 'NumericLiteral';
  };

  walkAst(fnNode, (node) => {
    const isDeclarator = node.type === 'VariableDeclarator'
      && node.id && node.id.type === 'ObjectPattern' && node.init;
    const isAssign = node.type === 'AssignmentExpression'
      && node.operator === '='
      && node.left && node.left.type === 'ObjectPattern';
    if (!isDeclarator && !isAssign) return;

    const pattern = isDeclarator ? node.id : node.left;
    const rhs = isDeclarator ? node.init : node.right;

    // The right-hand side must be a known model binding, read directly.
    const root = rootIdentifier(rhs);
    if (!root) return;
    const model = bindings.get(root);
    if (!model) return;

    for (const prop of pattern.properties || []) {
      if (!prop || prop.type !== 'ObjectProperty' || prop.computed) continue;
      if (!prop.value || prop.value.type !== 'AssignmentPattern') continue;
      if (!numericDefault(prop.value.right)) continue;
      const field = prop.key && (prop.key.name || prop.key.value);
      if (!field) continue;

      out.push({
        field,
        model,
        binding: root,
        line: prop.loc.start.line,
        // Named distinctly from the member contexts so the ledger can tell the
        // two surface forms apart rather than conflating them.
        context: 'destructured zero default',
      });
    }
  });

  return out;
}

/** Every zero-producing read of an undeclared field in one source file. */
function findUndeclaredFieldReads(source, { byModel, allDeclared }) {
  let ast;
  try { ast = parseSource(source); } catch (e) { return []; }

  const findings = [];
  const seen = new Set();

  /**
   * #1945, condition 1 relaxed by ONE HOP, and only along a statically certain
   * edge: `this._helper(row)` where `row` is already a resolved model binding
   * and `_helper` is a sibling method in the same file taking one parameter.
   *
   * WHY THIS HOP AND NO OTHER
   *
   * Condition 1 is same-function-only, which makes every count a lower bound —
   * stated honestly by this module from the start. But #1945's whole 11-field
   * instance lives on the far side of exactly this edge:
   *
   *     const financialData = await databaseAdapter.findOne('FinancialReport', …);
   *     result.liquidity = this._calculateLiquidityRatios(financialData);   // <- hop
   *     ...
   *     _calculateLiquidityRatios(data) {
   *       const { currentAssets = 0, currentLiabilities = 0 } = data;        // <- defect
   *
   * So the detector scored ZERO on an 11-field instance not because of the
   * destructuring syntax alone, but because `bindings.size === 0` inside the
   * helper — it never looked. Measured, not assumed: `modelBindingsInFunction`
   * on `_calculateLiquidityRatios` returns an empty map.
   *
   * The edge is kept deliberately narrow, because general interprocedural
   * dataflow is how a detector starts crying wolf and gets disabled:
   *
   *   - receiver must be `this`, so the callee is resolvable within the file;
   *   - the callee must be a method in THIS file, matched by name;
   *   - the callee must take exactly ONE parameter, an Identifier, so there is
   *     no positional ambiguity about which argument it binds;
   *   - the argument must ALREADY be a resolved binding — never a guess.
   *
   * One hop only, and not transitive. A helper calling a further helper is not
   * followed, so the count remains a lower bound and this module keeps saying
   * so rather than implying completeness.
   */
  const methodsByName = new Map();
  walkAst(ast, (node) => {
    if (node.type !== 'ClassMethod' && node.type !== 'ObjectMethod') return;
    const name = node.key && (node.key.name || node.key.value);
    if (name) methodsByName.set(name, node);
  });

  /** `fnNode`'s bindings, plus one hop into `this._helper(boundRow)` callees. */
  const bindingsWithOneHop = (fnNode) => {
    const own = modelBindingsInFunction(fnNode);
    const hops = [];
    if (own.size === 0) return { own, hops };

    walkAst(fnNode, (node) => {
      if (node.type !== 'CallExpression') return;
      const callee = node.callee;
      if (!callee || callee.type !== 'MemberExpression' || callee.computed) return;
      if (!callee.object || callee.object.type !== 'ThisExpression') return;
      const name = callee.property && callee.property.name;
      if (!name) return;
      const target = methodsByName.get(name);
      if (!target || target === fnNode) return;
      if (!target.params || target.params.length !== 1) return;
      const param = target.params[0];
      if (!param || param.type !== 'Identifier') return;
      if (node.arguments.length !== 1) return;
      const arg = node.arguments[0];
      if (!arg || arg.type !== 'Identifier') return;
      const model = own.get(arg.name);
      if (!model) return;
      hops.push({ node: target, bindings: new Map([[param.name, model]]) });
    });

    return { own, hops };
  };

  /** Every function body to inspect, with the bindings that apply inside it. */
  const scopes = [];
  const seenScopes = new Set();
  walkAst(ast, (node) => {
    const isFn = node.type === 'FunctionDeclaration'
      || node.type === 'FunctionExpression'
      || node.type === 'ArrowFunctionExpression'
      || node.type === 'ObjectMethod'
      || node.type === 'ClassMethod';
    if (!isFn) return;
    const { own, hops } = bindingsWithOneHop(node);
    if (own.size > 0) scopes.push({ node, bindings: own });
    for (const hop of hops) {
      // A helper called from several places resolves to the same model each
      // time in practice; dedupe on (node, model) so it is reported once.
      const key = `${hop.node.start}|${[...hop.bindings.values()].join(',')}`;
      if (seenScopes.has(key)) continue;
      seenScopes.add(key);
      scopes.push({ node: hop.node, bindings: hop.bindings, viaHop: true });
    }
  });

  for (const scope of scopes) {
    const node = scope.node;
    const bindings = scope.bindings;

    // #1945: the destructuring surface form. Conditions 1 and 2 below are
    // applied identically — only condition 3 differs, being satisfied by the
    // pattern's own numeric default rather than by a surrounding expression.
    for (const hit of destructuredZeroDefaults(node, bindings)) {
      const declaredHere = byModel.get(hit.model);
      // Same "cannot tell" rule as the member path: a model with no schema file
      // makes "undeclared" undeterminable, not true.
      if (!declaredHere || declaredHere.size === 0) continue;
      if (declaredHere.has(hit.field)) continue;
      if (allDeclared.has(hit.field)) continue;

      const key = `${hit.line}|${hit.binding}.${hit.field}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        ...hit,
        expression: `{ ${hit.field} = <number> } = ${hit.binding}`,
        ...(scope.viaHop ? { viaHop: true } : {}),
      });
    }

    walkAst(node, (inner, innerAncestors) => {
      if (inner.type !== 'MemberExpression' || inner.computed) return;
      const field = tailField(inner);
      if (!field || INTRINSIC.has(field) || ROW_INFRASTRUCTURE.has(field)) return;

      // The object must be a known model binding, read directly off the row.
      if (!inner.object || inner.object.type !== 'Identifier') return;
      const model = bindings.get(inner.object.name);
      if (!model) return;

      // Condition 2: undeclared by that model AND by every other model.
      // Requiring both is what keeps a cross-model name collision — the exact
      // false-positive family the numeric ledger documents — out of the list.
      const declaredHere = byModel.get(model);

      // NO SCHEMA FILE AT ALL -> "undeclared" is UNDETERMINABLE, not true.
      //
      // `BulkReportJob` has no models/ file, so every field read on one of its
      // rows looked undeclared by construction. That produced 4 of the first
      // run's 19 findings — 21% noise, all of it structural rather than
      // interesting, and all of it in one file. Reporting those would start the
      // ledger with an excuse list, which is #1235's failure mode (53
      // already-fixed routes still excused, and a revert of any of them passing
      // green).
      //
      // "I cannot tell" must not be reported as "this is a bug", for the same
      // reason exit 2 must never read as exit 0.
      if (!declaredHere || declaredHere.size === 0) return;

      if (declaredHere.has(field)) return;
      if (allDeclared.has(field)) return;

      // Condition 3: the read must silently become a number.
      const context = zeroProducingContext(inner, innerAncestors);
      if (!context) return;

      const key = `${inner.loc.start.line}|${inner.object.name}.${field}`;
      if (seen.has(key)) return;
      seen.add(key);

      findings.push({
        line: inner.loc.start.line,
        model,
        binding: inner.object.name,
        field,
        context,
        expression: source.slice(inner.start, inner.end).replace(/\s+/g, ' '),
        ...(scope.viaHop ? { viaHop: true } : {}),
      });
    });
  }

  return findings.sort((a, b) => a.line - b.line);
}

/** Production source files in scope. */
function listFiles(repoRoot = REPO_ROOT) {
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
  for (const d of SCAN_DIRS) walk(path.join(repoRoot, d));
  return out.sort();
}

/**
 * Scan the whole repo.
 *
 * The returned count is a LOWER BOUND — same-function scoping cannot see a row
 * that crosses a function boundary. Labelled here so no caller reports it as a
 * total, which is the mistake #1811's ledger documents having made.
 */
function scanRepo(repoRoot = REPO_ROOT) {
  const schemas = declaredFieldsByModel();
  const results = [];
  for (const file of listFiles(repoRoot)) {
    let src;
    try { src = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
    const hits = findUndeclaredFieldReads(src, schemas);
    for (const hit of hits) {
      results.push({ file: path.relative(repoRoot, file), ...hit });
    }
  }
  return { results, isLowerBound: true, declaredFieldCount: schemas.allDeclared.size };
}

module.exports = {
  scanRepo,
  findUndeclaredFieldReads,
  // #1945: exported so the ledger can pin the destructuring surface form
  // independently of the member form, and prove each is load-bearing.
  destructuredZeroDefaults,
  declaredFieldsByModel,
  modelBindingsInFunction,
  zeroProducingContext,
  listFiles,
  parseSource,
  walkAst,
  SCAN_DIRS,
  ROW_RETURNING,
};
