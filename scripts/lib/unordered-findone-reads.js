/**
 * Issue #1991: `databaseAdapter.findOne(model, query)` with NO sort option.
 *
 * `findOne` passes `{ limit: 1, ...options }` to `_findInZeroDB`, which does
 * forward `sort` to the wire. So the capability exists — ask (1) of #1991 is
 * ALREADY SATISFIED and needs no adapter change. Measured, not assumed:
 * `services/databaseAdapter.js:253` spreads `options` after `limit`, and
 * `zerodbService.queryTable` puts `sort` in the request body.
 *
 * What is missing is ask (2): the AUDIT. Across controllers/, services/ and
 * models/ there are ~119 adapter `findOne` calls and, at the time of writing,
 * ZERO pass a sort. For most that is correct — the query is unique by key, so
 * order is meaningless. For a caller that means "the latest X", it is #1940's
 * bug: the backing store returns whichever row it likes and the answer is a
 * confident wrong number.
 *
 * ================================================================
 * WHY THIS IS A LEDGER AND NOT A RATCHET
 * ================================================================
 *
 * "Does this caller mean the latest one?" is not decidable from syntax. It
 * depends on whether the query can match more than one row, which depends on
 * uniqueness the schema does not declare (#1189 again). So a zero-tolerance
 * guard here would be #1235's failure mode: a large excuse list, mostly
 * correct code, which teaches readers to skip it.
 *
 * Instead this reports the ORDER-SENSITIVE SUBSET — calls where a sort is
 * absent AND there is positive textual evidence the author wanted a
 * particular row — and the ledger test records a reason per entry.
 *
 * ================================================================
 * THE THREE CONDITIONS
 * ================================================================
 *
 * A call is reported when all three hold:
 *
 *   1. It is an adapter `findOne` (receiver named `databaseAdapter`/`adapter`,
 *      or a bare `findOne` on an object that is one), with a model-name string
 *      literal as the first argument. The string literal matters: it is what
 *      makes the model knowable without resolving a variable.
 *
 *   2. NO `sort` key appears in an options argument. An explicit sort — even a
 *      wrong one — is a caller who thought about ordering, which is outside
 *      this family.
 *
 *   3. There is evidence of "pick one of several" intent, from either:
 *        (a) an ORDERING WORD in the enclosing function name, the assignment
 *            target, or a comment on the call's own line or the line above
 *            (latest/current/recent/last/newest/most recent/active); or
 *        (b) the query object containing NO field whose name looks like a
 *            unique key (`*Id` that is not a scoping field, `*_id`, `email`,
 *            `slug`, `token`, `key`) — i.e. a filter that is scoping-only, so
 *            it can match many rows by construction.
 *
 * Condition 3(b) is the one that found #1940 without relying on wording:
 * `findOne('FinancialReport', { companyId })` filters by TENANT ONLY, and a
 * company has many financial reports. A tenancy-only filter into a
 * single-row read is the structural signature of this family.
 *
 * `companyId`/`tenantId`/`userId`/`organizationId` are deliberately treated as
 * SCOPING rather than unique: that is exactly the mistake #1940 made, and
 * counting them as unique keys would make the detector blind to its own
 * positive control.
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCAN_DIRS = ['controllers', 'services', 'models'];

/** Words that say the author wanted a PARTICULAR row, not just any row. */
const ORDERING_WORDS = [
  'latest', 'current', 'recent', 'newest', 'last', 'mostrecent', 'active',
];

/**
 * Field names that plausibly identify ONE row. `companyId` and friends are
 * excluded on purpose — see the docblock. `*Id` is accepted only when it is
 * not one of the scoping keys, because `safeId`/`grantId` really are per-row.
 */
const SCOPING_FIELDS = new Set([
  'companyId', 'company_id', 'tenantId', 'tenant_id', 'userId', 'user_id',
  'organizationId', 'organization_id', 'spvId', 'spv_id', 'status', 'type',
  'isActive', 'active', 'industry', 'period', 'year', 'category',
]);

/**
 * Matched case-INSENSITIVELY, because the first run of this detector reported
 * `findOne('Admin', { Email: email })` and `findOne('Employee', { Email })` as
 * findings. An email address identifies one account; the only reason they were
 * reported is that the set was case-sensitive and the repo spells the column
 * `Email`. Fixing the comparison rather than excusing the two sites, since the
 * same blindness would hit `Slug`, `Token` and any other PascalCase column.
 */
const UNIQUEISH_EXACT = new Set([
  '_id', 'row_id', 'id', 'email', 'slug', 'token', 'key', 'apikey',
  'sessionid', 'stripeid', 'externalid', 'keyhash', 'hash', 'username',
  'subdomain', 'code', 'uuid',
]);

function looksUnique(field) {
  if (SCOPING_FIELDS.has(field)) return false;
  const lower = String(field).toLowerCase();
  if (UNIQUEISH_EXACT.has(lower)) return true;
  // `safeId`, `grantId`, `documentId`, `scheduleId`… a per-row business id.
  if (/Id$/.test(field) || /_id$/.test(field)) return true;
  // `SPVID`, `TERMID` — the PascalCase business ids #964 maps.
  if (/ID$/.test(field)) return true;
  // A hashed or tokenised secret is a lookup key by construction:
  // `keyHash`, `tokenHash`, `refreshTokenHash`, `inviteToken`.
  if (/(hash|token|secret)$/i.test(field)) return true;
  return false;
}

function parseSource(source) {
  return parse(source, {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    plugins: ['classProperties', 'optionalChaining', 'nullishCoalescingOperator',
      'objectRestSpread', 'asyncGenerators', 'classPrivateProperties'],
  });
}

function walkAst(node, visit, ancestors = []) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, ancestors);
  const next = ancestors.concat([node]);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) {
        if (child && typeof child.type === 'string') walkAst(child, visit, next);
      }
    } else if (value && typeof value.type === 'string') {
      walkAst(value, visit, next);
    }
  }
}

function listFiles(dirs = SCAN_DIRS, repoRoot = REPO_ROOT) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (e.isFile() && e.name.endsWith('.js')) out.push(full);
    }
  };
  for (const d of dirs) walk(path.join(repoRoot, d));
  return out.sort();
}

/** Is this call an adapter `findOne` with a string model name? */
function adapterFindOne(node) {
  if (node.type !== 'CallExpression') return null;
  const callee = node.callee;
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return null;
  if (!callee.property || callee.property.name !== 'findOne') return null;

  // `databaseAdapter.findOne(...)`, `adapter.findOne(...)`,
  // `this.adapter.findOne(...)`, `this.databaseAdapter.findOne(...)`.
  const recv = callee.object;
  const recvName = recv.type === 'Identifier'
    ? recv.name
    : (recv.type === 'MemberExpression' && recv.property && !recv.computed
      ? recv.property.name
      : null);
  if (!recvName || !/^(databaseAdapter|adapter|dbAdapter|db)$/.test(recvName)) return null;

  const first = node.arguments[0];
  if (!first || first.type !== 'StringLiteral') return null;
  return { model: first.value };
}

/** Does any options argument carry a `sort` key? */
function hasSortOption(node) {
  for (const arg of node.arguments.slice(1)) {
    if (!arg || arg.type !== 'ObjectExpression') continue;
    for (const prop of arg.properties || []) {
      if (prop.type === 'SpreadElement') {
        // A spread could carry a sort. Treat it as "thought about it" rather
        // than guess — conservative in the direction of FEWER findings, which
        // keeps the ledger honest about being a lower bound.
        return true;
      }
      const name = prop.key && (prop.key.name || prop.key.value);
      if (name === 'sort') return true;
    }
  }
  return false;
}

/** The query object's field names, when it is a literal we can read. */
function queryFields(node) {
  const q = node.arguments[1];
  if (!q || q.type !== 'ObjectExpression') return null;
  const fields = [];
  for (const prop of q.properties || []) {
    if (prop.type === 'SpreadElement') return null; // unknowable
    if (prop.computed) return null;
    const name = prop.key && (prop.key.name || prop.key.value);
    if (name) fields.push(name);
  }
  return fields;
}

function hasOrderingWord(text) {
  if (!text) return null;
  const flat = String(text).toLowerCase().replace(/[^a-z]/g, '');
  for (const w of ORDERING_WORDS) {
    if (flat.includes(w)) return w;
  }
  return null;
}

/** Every order-sensitive unsorted adapter findOne in one source file. */
function findUnorderedFindOnes(source) {
  let ast;
  try { ast = parseSource(source); } catch { return []; }

  const lines = source.split('\n');
  const findings = [];

  walkAst(ast, (node, ancestors) => {
    const call = adapterFindOne(node);
    if (!call) return;
    if (hasSortOption(node)) return;

    const line = node.loc.start.line;

    // --- Condition 3(a): an ordering word nearby. -------------------------
    const enclosingFn = [...ancestors].reverse().find((a) =>
      a.type === 'FunctionDeclaration' || a.type === 'ClassMethod'
      || a.type === 'ObjectMethod' || a.type === 'FunctionExpression');
    const fnName = enclosingFn && enclosingFn.id ? enclosingFn.id.name
      : (enclosingFn && enclosingFn.key ? (enclosingFn.key.name || enclosingFn.key.value) : null);

    const declarator = [...ancestors].reverse().find((a) => a.type === 'VariableDeclarator');
    const target = declarator && declarator.id && declarator.id.type === 'Identifier'
      ? declarator.id.name : null;

    // A comment on this line or the one above. Read from the raw text rather
    // than the AST's comment attachment, which is unreliable for trailing
    // comments on an awaited call.
    const nearbyText = [lines[line - 1], lines[line - 2]].filter(Boolean).join(' ');
    const commentMatch = /\/\/(.*)$|\/\*(.*)\*\//.exec(nearbyText);
    const comment = commentMatch ? (commentMatch[1] || commentMatch[2]) : null;

    const wordFrom =
      (hasOrderingWord(fnName) && `function name "${fnName}"`)
      || (hasOrderingWord(target) && `variable "${target}"`)
      || (hasOrderingWord(comment) && `comment "${String(comment).trim().slice(0, 60)}"`)
      || null;

    // --- Condition 3(b): a scoping-only filter. ---------------------------
    const fields = queryFields(node);
    const scopingOnly = Array.isArray(fields)
      && fields.length > 0
      && !fields.some(looksUnique);

    // A UNIQUE KEY IN THE FILTER OVERRIDES CONDITION 3(a).
    //
    // The first run reported `findOne('SubscriptionPlan', { planId })` three
    // times, purely because the enclosing function is called `getCurrentPlan`
    // or the result is assigned to `currentPlan`. But `planId` identifies one
    // plan: ordering is meaningless, and the word describes the FUNCTION's
    // job, not this read's. An ordering word is weak evidence that leaks
    // across every call in a long method, so it must not outvote a filter
    // that structurally cannot match twice.
    //
    // This is the asymmetry that keeps the detector honest in the direction
    // that matters: condition 3(b) is structural and stands on its own, while
    // 3(a) only promotes a filter that was already ambiguous.
    const hasUniqueKey = Array.isArray(fields) && fields.some(looksUnique);
    if (hasUniqueKey) return;

    if (!wordFrom && !scopingOnly) return;

    findings.push({
      model: call.model,
      line,
      fields: Array.isArray(fields) ? fields : null,
      // Both reasons are recorded when both apply: #1940 had BOTH, and a
      // detector that reported only the first would understate the signal.
      reasons: [
        ...(scopingOnly ? [`scoping-only filter {${fields.join(', ')}}`] : []),
        ...(wordFrom ? [`ordering word in ${wordFrom}`] : []),
      ],
      expression: source.slice(node.start, node.end).replace(/\s+/g, ' ').slice(0, 120),
    });
  });

  return findings.sort((a, b) => a.line - b.line);
}

function scanRepo(repoRoot = REPO_ROOT) {
  const files = listFiles(SCAN_DIRS, repoRoot);
  const results = [];
  for (const file of files) {
    const rel = path.relative(repoRoot, file);
    let source;
    try { source = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const hit of findUnorderedFindOnes(source)) {
      results.push({ file: rel, ...hit });
    }
  }
  return { filesScanned: files.length, results };
}

module.exports = {
  scanRepo,
  findUnorderedFindOnes,
  adapterFindOne,
  hasSortOption,
  looksUnique,
  parseSource,
  walkAst,
  listFiles,
  SCAN_DIRS,
  ORDERING_WORDS,
};
