'use strict';

/**
 * Issue #1892 — the READ-MODIFY-WRITE half of the string-concatenation family,
 * and the sub-shape `tests/security/numericAccumulationLedger.test.js` (#1811)
 * is structurally blind to.
 *
 * WHY A SECOND GUARD RATHER THAN WIDENING THE FIRST
 *
 * #1811's ledger is an AST pass and a good one, and this file reuses its
 * machinery deliberately rather than inventing a parallel one. But its detector
 * fires on exactly two node shapes:
 *
 *   `x += row.field`                       (AssignmentExpression, `+=`)
 *   `rows.reduce((s, r) => s + r.field)`   (a reduce accumulator)
 *
 * The shape that caused #1892 is neither:
 *
 *   `{ failureCount: (webhook.failureCount || 0) + 1 }`
 *
 * That is a plain `BinaryExpression` sitting in an object property, a variable
 * declarator or a function argument. #1811's walk never visits it as an
 * accumulation, so all twenty-six #1892 sites were invisible to a guard written
 * for this exact bug family. #1889 identified that blindness; this file closes
 * it. A guard against one spelling cannot find another spelling — the same
 * lesson #1811's own header records about the three guards that preceded it.
 *
 * WHY THIS SUB-SHAPE IS WORSE THAN THE ACCUMULATOR IT COMPLEMENTS
 *
 * An accumulator is wrong once per report and then the wrong number is
 * discarded. A read-modify-write counter is WRITTEN BACK, so it COMPOUNDS —
 * one digit per operation, permanently, in the stored row:
 *
 *   operation 1:  read 0      -> 1
 *   operation 2:  read "1"    -> "11"
 *   operation 3:  read "11"   -> "111"
 *   operation 4:  read "111"  -> "1111"
 *
 * And because the stored value is then compared against a limit, it changes
 * DECISIONS. #1892 reproduced six such gates, and they do not fail in one
 * direction — which way a given site fails depends on whether the OTHER operand
 * happens to be a string too, and that is not visible at the call site:
 *
 *   Webhook.js            disabled a customer's webhook on failure 2 of 10
 *   ScheduledReport.js    failed a schedule on failure 2 of a documented 3
 *   ScheduledTrigger.js   `"11" >= "3"` is FALSE  -> retried FOREVER
 *   webhookService.js     `"21" >= "3"` is FALSE  -> retried FOREVER
 *   SignatureRequest.js   `"11" >= "3"` is FALSE  -> reminders FOREVER
 *   Rule701Disclosure.js  a company $700k into a $1M SEC Rule 701 allowance
 *                         reported as IN VIOLATION, owing enhanced disclosure,
 *                         with -$499,999,200,000 of remaining capacity
 *                         -- DELETED by #2124. Kept in this list because the
 *                         SHAPE is the clearest illustration of the family, but
 *                         read it as a worked example rather than as a defect
 *                         that was ever reachable: the model had zero callers,
 *                         so `addGrant` never ran and no company was ever
 *                         actually misreported. That inversion is the finding
 *                         #2124 is about -- the fix was real, the code was
 *                         dead, and the #1892 comment on it made the dead path
 *                         look maintained.
 *
 * The inverted cases are the operationally dangerous ones: an unbounded retry
 * loop against a third party, not an early stop.
 *
 * WHY THE LEDGER IS AT ZERO AND THE EXCUSE LIST IS EMPTY
 *
 * #1892 worried, correctly, that a ratchet over this shape would need an excuse
 * list and that an excuse list needs every site classified — the #1235 failure
 * mode, where a ratchet shipped with 53 routes excused and a revert of any of
 * them passed green. That worry is why the ratchet was deferred rather than
 * shipped with the four threshold fixes.
 *
 * It turned out not to need one. Scoping to fields that models/ declares as
 * numbers — the same scoping #1811 arrived at, for the same reason — separates
 * the population cleanly, and MEASURED rather than asserted:
 *
 *   pre-fix  (saas-backend/main at 7b62b213)   16 sites
 *   post-fix                                    0 sites
 *
 * Every one of the 16 was a real defect, and they are fixed across TWO
 * changes: #1963 landed nine of them (documentVersionService's four,
 * fileStorageService, models/DocumentFolder, digitalSignatureService and
 * reportSchedulingService) concurrently with this work, and this change covers
 * the remaining seven — models/SignatureRequest's inverted reminder gate
 * (#1963 fixed only the SERVICE twin, leaving the model's gate live),
 * models/IntegrationMarketplaceItem, models/MessageTrigger,
 * models/ValuationDocument, models/Document, partnerApiService and
 * webhookService. The ledger reaching 0 is therefore a joint result, which is
 * worth stating so nobody reads the number as one agent's scorecard.
 * The twelve sites the scan still reports OUTSIDE the schema scoping are all
 * genuine false positives, excluded STRUCTURALLY by the field set rather than
 * by name, so there is nothing to excuse:
 *
 *   databaseAdapter.js:1191         an in-process diagnostic counter on a
 *                                   module singleton; never persisted, never
 *                                   sent over the wire (#1892 flagged this one
 *                                   itself as the known false positive)
 *   memoryService.js:131            round-trips as JSON.stringify -> a text
 *                                   `content` column -> JSON.parse, which
 *                                   restores the real JS number; ZeroDB never
 *                                   sees the field as a declared numeric
 *   zerodbMonitoringService.js:250  an in-process Map of active alerts
 *   zerodbSyncService.js:425,:585   Mongoose, not ZeroDB — despite the name.
 *                                   The schema enforces `type: Number`, which
 *                                   is precisely the enforcement #1189 records
 *                                   the ZeroDB base model as lacking
 *   documentGeneratorService.js     PDFKit cursor positions (`doc.y + 10`)
 *   valuation409APdfService.js      likewise, five sites
 *
 * That classification is the work #1892 said the ratchet needed, and it is
 * recorded here so nobody has to re-derive it. An empty DELIBERATE map is the
 * goal state, not an oversight.
 *
 * WHY IT DOES NOT SHARE #1811's SCHEMA READER
 *
 * #1811's `declaredNumericFields()` matches `name: { ... type: 'number'` with
 * `[^}]*`, which cannot cross a nested brace — so a field declared inside a
 * nested object is missed. That is not hypothetical: it missed BOTH Rule 701
 * compliance fields, `aggregateSales.totalSales` and
 * `grantsSummary.totalGrants`, which read at the time as the highest-severity
 * sites in this whole sweep. The reader here walks braces instead, which
 * recovered them.
 *
 * #2124 since deleted `models/Rule701Disclosure.js` — those two fields had no
 * callers, so the brace walk's best catch turned out to be dead code. The
 * detection argument stands unchanged and is why this is still a brace walk:
 * nested numerics are missed by the `[^}]*` form, and the repo has plenty that
 * are live (see the `accumulatedDepreciation` pin below). What does NOT stand
 * is reading the Rule 701 example as a severity claim about today.
 *
 * Left as a separate reader rather than refactoring #1811's in the same change:
 * raising its field set would change ITS exact-match count, mid-flight, in a
 * repo merging ~36 commits an hour (#1838), which is how #1826 went stale by
 * nineteen units. Worth doing, as its own change, with its own measurement.
 *
 * WHAT THIS DOES NOT COVER — stated plainly, because #1590 and #1235 are both
 * cases of a guard believed stronger than it was:
 *
 *   - A counter field no models/ schema declares. `recipient.retryCount` in
 *     bulkMessageService is a REAL site fixed in this change and this guard
 *     cannot see it, because `retryCount` is declared nowhere — `recipients` is
 *     just `type: 'array'`. Fields nested inside a JSON array column are a
 *     blind spot for any schema-derived scoping.
 *   - A counter nested under a declared OBJECT, which neither this guard nor
 *     #1811's sees. `models/BulkMessage.js:getStatsByCompany`'s four
 *     `+= msg.deliveryStats?.<field>` accumulations and
 *     `bulkMessageService`'s `deliveryStats.sent` read-modify-write are all
 *     REAL and all fixed in this change, and NEITHER ledger's count moves —
 *     `sent`/`delivered`/`failed`/`totalRecipients` live inside
 *     `deliveryStats`, so the schema readers do not attribute them. This one
 *     was found by reading, not by either detector, which is the honest limit
 *     of both: a count of 0 here means the matched population is clean, not
 *     that the family is gone.
 *   - The COMPARISON itself. This guard finds the increment, not the
 *     `attempts >= maxAttempts` gate beside it. Both operands of such a gate
 *     can be strings and a naive detector for it would be mostly noise, which
 *     is #1811's reason for leaving the comparison half alone too.
 *   - A stored value reaching the increment through a local variable
 *     (`const n = row.attempts; const next = n + 1;`). Needs dataflow.
 *   - `++` and `--`, which coerce and are genuinely safe.
 *
 * It is a tripwire for the spelling that caused all twenty-six, not a proof of
 * absence.
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCAN_DIRS = ['services', 'controllers', 'models', 'jobs', 'utils', 'middleware'];

/**
 * Anything that turns a value into a number — same set as #1811's ledger, kept
 * deliberately identical so the two guards agree on what "coerced" means.
 */
const COERCERS = new Set([
  'Number', 'parseFloat', 'parseInt', 'numericField',
  'toNumber', '_toNumber', '_shareCount', 'BigInt', 'Math',
]);

/** Fields that are numeric by construction whatever the store does. */
const INTRINSIC_FIELDS = new Set(['length', 'size', 'count']);

/**
 * Read-modify-write increments that are deliberately uncoerced, with the
 * reason. Each entry is `file:line` plus a justification.
 *
 * KEEP THIS EMPTY. It is empty today because the schema scoping is precise
 * enough that every finding was a real defect — see the header. An addition
 * needs a reason that survives being read aloud; "it is probably fine" is not
 * one, and a bare file list is what #1748 records going stale.
 */
const DELIBERATE = new Map([
  // No entries, and that is the measured outcome rather than an aspiration:
  // the pre-fix scan found 16 sites and all 16 were genuine. The twelve
  // in-process counters this shape also matches are excluded by the field set,
  // structurally, so none of them needs excusing. The first genuine exception
  // should land here rather than widening the scope.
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
 * Does a coercion appear anywhere inside this expression? Whole subtree, so a
 * coercion a formatter wrapped onto the next line still reads as present.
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

/** A lookup rooted at an ALL_CAPS identifier is a module constant. */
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
 * `x || 0` and `x ?? 0` do NOT coerce — they guard absence, not type, and
 * `'11' || 0` is the string `'11'`. That idiom is why all twenty-six sites
 * survived review, so unwrapping it is the single most important thing this
 * detector does.
 */
function unwrapAbsenceGuard(node) {
  if (!node) return null;
  if (node.type === 'LogicalExpression' && (node.operator === '||' || node.operator === '??')) {
    return unwrapAbsenceGuard(node.left);
  }
  return node;
}

/**
 * Every uncoerced read-modify-write increment in one source file: a
 * `<stored field> + <numeric literal>` whose left side is a field read with no
 * coercion anywhere in it.
 *
 * @returns {Array<{line:number,field:string,operand:string,expr:string}>}
 */
function findUncoercedCounterIncrements(source) {
  const ast = parse(source, {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    plugins: ['classProperties', 'objectRestSpread'],
  });

  const findings = [];
  const text = (n) => source.slice(n.start, n.end).replace(/\s+/g, ' ');

  walkAst(ast, (node, ancestors) => {
    if (node.type !== 'BinaryExpression' || node.operator !== '+') return;

    // The step must be a numeric literal. `row.a + row.b` is a sum, which is
    // #1811's territory, not a counter increment — keeping the two guards
    // disjoint is what stops a site being double-counted in two ledgers that
    // then disagree.
    if (!node.right || node.right.type !== 'NumericLiteral') return;

    // `x += 1` is also #1811's shape. Skip so neither guard owns it twice.
    const parent = ancestors[ancestors.length - 1];
    if (parent && parent.type === 'AssignmentExpression' && parent.operator === '+=') return;

    const target = unwrapAbsenceGuard(node.left);
    if (!target || target.type !== 'MemberExpression') return;
    if (isConstantLookup(target)) return;

    const field = tailField(target);
    if (!field || INTRINSIC_FIELDS.has(field)) return;

    // Coercion anywhere in the left side clears it.
    if (containsCoercion(node.left)) return;

    findings.push({
      line: node.loc.start.line,
      field,
      operand: text(target),
      expr: text(node),
    });
  });

  const seen = new Set();
  return findings.filter((f) => {
    const key = `${f.line}|${f.expr}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Field names any models/ schema declares as `type: 'number'`.
 *
 * Brace-walking rather than #1811's `[^}]*`, which cannot cross a nested brace
 * and therefore misses any field declared inside a nested object — originally
 * demonstrated on Rule 701's `aggregateSales.totalSales` and
 * `grantsSummary.totalGrants` (that model was deleted as dead code by #2124;
 * `models/BalanceSheet.js`'s `propertyPlantEquipment.accumulatedDepreciation`
 * is the live witness the test below pins). Derived by reading the schemas, not
 * hand-listed, so a numeric field added tomorrow is covered the day it is
 * declared (the property #1748 records the `_id` guard as lacking).
 */
function declaredNumericFields() {
  const fields = new Set();
  const modelsDir = path.join(REPO_ROOT, 'models');

  const ownBody = (src, openIndex) => {
    // Return the text of this brace block with nested blocks removed, so a
    // child's `type: 'number'` is not attributed to its parent.
    let i = openIndex;
    let depth = 0;
    let body = '';
    while (i < src.length) {
      const c = src[i];
      if (c === '{') {
        depth++;
        if (depth > 1) body += c;
      } else if (c === '}') {
        depth--;
        if (depth === 0) break;
        body += c;
      } else if (depth >= 1) {
        body += c;
      }
      i++;
    }
    // Strip nested blocks, innermost first.
    let own = body;
    let prev;
    do {
      prev = own;
      own = own.replace(/\{[^{}]*\}/g, '');
    } while (own !== prev);
    return own;
  };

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
      for (const m of src.matchAll(/(\w+)\s*:\s*\{/g)) {
        const open = m.index + m[0].length - 1;
        if (/type\s*:\s*['"]number['"]/.test(ownBody(src, open))) fields.add(m[1]);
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
 * The EXACT live count, not a ceiling.
 *
 * EXACT MATCH rather than a ceiling, for the reason #1811's ledger learned the
 * hard way twice in one night and #1826 learned over four months: a single
 * number maintained by hand, in a repo merging ~36 commits an hour (#1838),
 * goes stale between the measurement and the merge — reliably, regardless of
 * how carefully it was measured. Five units of slack is five regressions that
 * land green.
 *
 * Fixing a site therefore fails this test until the number is lowered in the
 * same change, which is the only moment anyone reliably knows the new figure.
 * The friction is the mechanism.
 *
 * 16 -> 0 (#1892). Measured against `saas-backend/main` at 7b62b213 before the
 * fixes in this change and again after:
 *
 * Marked [#1963] where that change owns the fix rather than this one.
 *
 *   models/Document.js:304                      version        (latent)
 *   models/DocumentFolder.js:111                level  [#1963]
 *   models/IntegrationMarketplaceItem.js:170    installCount
 *   models/MessageTrigger.js:300                fireCount
 *   models/SignatureRequest.js:623              remindersSent  GATED, inverted
 *   models/ValuationDocument.js:287             version
 *   services/digitalSignatureService.js:671     remindersSent  GATED, inverted  [#1963]
 *   services/documentVersionService.js:73       versionNumber  -> storage key  [#1963]
 *   services/documentVersionService.js:81       majorVersion  [#1963]
 *   services/documentVersionService.js:85       minorVersion  [#1963]
 *   services/documentVersionService.js:334      versionNumber  -> storage key  [#1963]
 *   services/documentVersionService.js:356      minorVersion  [#1963]
 *   services/fileStorageService.js:456          version  [#1963]
 *   services/partnerApiService.js:608           usageCount     (billing)
 *   services/reportSchedulingService.js:588     failureCount   GATED  [#1963]
 *       (#2189: this file was later DELETED with the dead report-scheduling
 *        subsystem; the historical 16-site measurement above is left intact.)
 *   services/webhookService.js:479              attempts       GATED, inverted
 *
 * ZERO IS A REAL STATE HERE, NOT A BROKEN DETECTOR, and the way to tell them
 * apart is not to trust this number. `describe('the detector itself')` below
 * pins the positive cases against inline fixtures, so a detector that silently
 * stopped matching fails those tests rather than quietly reporting a clean
 * repo. A ledger at zero whose detector is dead is #1235's shape with better
 * optics; the self-tests are what make zero mean something.
 */
const EXPECTED_SITE_COUNT = 0;

function scanRepo() {
  const findings = [];
  for (const file of FILES) {
    const rel = path.relative(REPO_ROOT, file);
    let source;
    try { source = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
    let found;
    try {
      found = findUncoercedCounterIncrements(source);
    } catch (e) {
      // A file this parser cannot read is reported rather than skipped
      // silently: a parse failure that hides findings is the failure mode a
      // ledger cannot afford.
      throw new Error(`counter ledger could not parse ${rel}: ${e.message}`);
    }
    for (const f of found) {
      if (!NUMERIC_FIELDS.has(f.field)) continue;
      if (DELIBERATE.has(`${rel}:${f.line}`)) continue;
      findings.push({ ...f, file: rel });
    }
  }
  return findings;
}

describe('read-modify-write counter ledger (#1892)', () => {
  const findings = scanRepo();

  it('finds no uncoerced counter increment over a schema-declared numeric field', () => {
    const report = findings
      .map((f) => `  ${f.file}:${f.line}  ${f.field}  ${f.expr}`)
      .join('\n');
    expect(findings.length).toBe(EXPECTED_SITE_COUNT);
    // Second assertion so a failure PRINTS the sites rather than just a count
    // delta, which is the difference between an actionable failure and a
    // puzzle.
    if (findings.length !== EXPECTED_SITE_COUNT) {
      throw new Error(
        `${findings.length} uncoerced counter increments (expected ${EXPECTED_SITE_COUNT}):\n${report}`
      );
    }
  });

  it('scans a plausible number of files, so an empty result cannot come from an empty scan', () => {
    // A ledger at zero must prove it actually looked. If SCAN_DIRS, the walk,
    // or the repo layout changes such that nothing is read, this fails instead
    // of reporting a clean repo.
    expect(FILES.length).toBeGreaterThan(200);
  });

  it('derives a plausible numeric field set from models/, not a hand-written list', () => {
    expect(NUMERIC_FIELDS.size).toBeGreaterThan(300);
    // A NESTED numeric field, which is what #1811's `[^}]*` reader could not
    // reach and this file's brace walk exists to recover. Pinned so a
    // regression in the walk is loud.
    //
    // #2124: this pin was `totalSales` / `totalGrants` — Rule701Disclosure's
    // two nested compliance fields, named in this file's header as "the
    // highest-severity sites in this whole sweep". models/Rule701Disclosure.js
    // was deleted as dead code (zero callers; the accumulation it guarded
    // never ran), so it no longer declares them and those pins would assert
    // against a file that is gone. Re-pinned on a nested numeric that is still
    // declared — models/BalanceSheet.js:47, inside propertyPlantEquipment —
    // which exercises the identical brace-crossing property. The #1892
    // coercion lesson is unchanged; only its witness moved.
    expect(NUMERIC_FIELDS.has('accumulatedDepreciation')).toBe(true);
    expect(NUMERIC_FIELDS.has('failureCount')).toBe(true);
    expect(NUMERIC_FIELDS.has('attempts')).toBe(true);
    expect(NUMERIC_FIELDS.has('versionNumber')).toBe(true);
  });

  it('keeps the excuse list empty, or explains every entry', () => {
    // #1235: a ratchet shipped with 53 excused routes, where reverting any of
    // them passed green. The contract here is that an entry must carry a
    // reason, so an undocumented addition fails rather than accumulating.
    for (const [site, reason] of DELIBERATE) {
      expect(typeof reason).toBe('string');
      expect(reason.length).toBeGreaterThan(40);
      expect(site).toMatch(/^[\w./-]+:\d+$/);
    }
  });
});

// ---------------------------------------------------------------------------
// The detector's own tests. These are what make a ledger of 0 meaningful:
// without them, a detector that stopped matching anything would report a clean
// repo and pass.
// ---------------------------------------------------------------------------

describe('the detector itself', () => {
  const findIn = (src) => findUncoercedCounterIncrements(src).map((f) => f.expr);

  it('flags the exact shape that caused #1892', () => {
    expect(findIn('const u = { failureCount: (webhook.failureCount || 0) + 1 };'))
      .toEqual(['(webhook.failureCount || 0) + 1']);
  });

  it('flags the bare form with no absence guard', () => {
    // `delivery.attempts + 1` — webhookService:479 and documentVersionService's
    // two version numbers. The #1892 issue's own grep required `|| 0` and so
    // could not see these; they were found only because this detector does not.
    expect(findIn('const n = delivery.attempts + 1;'))
      .toEqual(['delivery.attempts + 1']);
  });

  it('flags a `?? 0` absence guard, which coerces no more than `|| 0`', () => {
    expect(findIn('const n = (row.attempts ?? 0) + 1;'))
      .toEqual(['(row.attempts ?? 0) + 1']);
  });

  it('flags a non-zero absence guard, which is where numericField bites back', () => {
    // `(x.version || 1) + 1`. Worth a test of its own because the natural fix,
    // `numericField(x.version, 1)`, returns 0 and NOT 1 — `Number(null)` is 0
    // and finite, so the fallback never fires. utils/numericField's own header
    // documents that trap; it cost #1779 a $0 MFN cap and it cost #1892's first
    // attempt a trigger that disabled on its first failure.
    expect(findIn('const v = (originalData.version || 1) + 1;'))
      .toEqual(['(originalData.version || 1) + 1']);
  });

  it('flags a computed member access with a literal key', () => {
    expect(findIn("const n = (row['attempts'] || 0) + 1;"))
      .toEqual(["(row['attempts'] || 0) + 1"]);
  });

  it('flags a deeper field path', () => {
    expect(findIn('const n = (doc.grantsSummary.totalGrants || 0) + 1;'))
      .toEqual(['(doc.grantsSummary.totalGrants || 0) + 1']);
  });

  it('reports the line, field and operand so a finding is actionable', () => {
    const found = findUncoercedCounterIncrements(
      'const a = 1;\nconst n = (webhook.failureCount || 0) + 1;'
    );
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(2);
    expect(found[0].field).toBe('failureCount');
    expect(found[0].operand).toBe('webhook.failureCount');
  });

  it('does NOT flag numericField(), the repo-wide fix', () => {
    expect(findIn('const n = numericField(webhook.failureCount, 0) + 1;')).toEqual([]);
  });

  it('does NOT flag Number(), parseInt() or a unary plus', () => {
    expect(findIn('const a = Number(r.attempts) + 1;')).toEqual([]);
    expect(findIn('const b = parseInt(r.attempts, 10) + 1;')).toEqual([]);
    expect(findIn('const c = +r.attempts + 1;')).toEqual([]);
  });

  it('does NOT flag a Math.* wrapper', () => {
    expect(findIn('const n = Math.max(0, r.attempts) + 1;')).toEqual([]);
  });

  it('does NOT flag a coercion wrapped across lines', () => {
    // The false-negative class a line-based matcher cannot see, and the reason
    // #1892's own grep is not a sufficient ratchet.
    expect(findIn(`
      const n = numericField(
        webhook.failureCount,
        0
      ) + 1;
    `)).toEqual([]);
  });

  it('does NOT flag `++`, which coerces', () => {
    // `todayEntry.count++` in partnerApiService sits two lines from a real
    // site and is genuinely safe. Pinned so nobody "fixes" it and so nobody
    // assumes the neighbour was safe for the same reason.
    expect(findIn('row.attempts++;')).toEqual([]);
    expect(findIn('row.attempts += 1;')).toEqual([]);
  });

  it('does NOT flag a sum of two fields — that is #1811 ledger territory', () => {
    // Keeping the two guards disjoint. If this started matching, a site would
    // appear in two ledgers with two counts that drift apart.
    expect(findIn('const t = g.vestedShares + g.unvestedShares;')).toEqual([]);
  });

  it('does NOT flag an ALL_CAPS constant lookup', () => {
    expect(findIn('const n = LIMITS.MAX_ATTEMPTS + 1;')).toEqual([]);
  });

  it('does NOT flag an intrinsically numeric field', () => {
    expect(findIn('const n = rows.length + 1; const m = map.size + 1;')).toEqual([]);
  });

  it('does NOT flag a bare identifier, a named blind spot', () => {
    // `const n = row.attempts; const next = n + 1;` carries no field name at
    // the increment, so there is nothing to look up in the schema set. Recorded
    // as a limitation rather than pretended away.
    expect(findIn('const n = row.attempts; const next = n + 1;')).toEqual([]);
  });

  it('does NOT flag string concatenation with a non-numeric literal', () => {
    expect(findIn("const s = row.name + ' suffix';")).toEqual([]);
  });
});
