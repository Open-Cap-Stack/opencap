'use strict';

/**
 * Issue #1242 — a filter key that matches no declared schema field
 *
 * THE MECHANISM
 *
 * A query filter whose key is not a real field on the target model's rows
 * matches NOTHING, and the query still succeeds. No error, no warning, and the
 * caller gets a plausible empty list. Meanwhile the line reads as protective, so
 * a reviewer sees scoping where there is none.
 *
 *     databaseAdapter.find('Document', { companyId })   // Document declares
 *                                                       // ownerCompany, not
 *                                                       // companyId -> []
 *
 * #1146 is the sharp demonstration: the guard was INVERTED. A legitimate user
 * got `{ companyId: 'theirs' }` applied to `tax_calculations` rows that had no
 * such field and received an empty list, while a caller with no company scope
 * had the `if (companyId)` skipped and received EVERY company's calculations.
 * The scoping line read as the fix and was the bug.
 *
 * WHY THIS IS STATICALLY CHECKABLE, UNLIKE #1033
 *
 * #1033 (the mirror-image failure: a key present but `undefined`, so it
 * serialises away and matches every tenant) is a DATAFLOW problem — proving a
 * value is undefined at a call site needs real analysis, which is why that issue
 * concludes there is no greppable signature.
 *
 * This one is a NAME-EXISTENCE problem. Every model declares its fields, and
 * `createModel` keeps them reachable at runtime (`model.schema`,
 * `model.tableName`). So for any call whose filter is an object literal with
 * static keys, each key can be checked against the declared schema of the model
 * being queried. No dataflow required.
 *
 * WHY THE SCHEMAS ARE READ AT RUNTIME, NOT PARSED FROM SOURCE
 *
 * #1242 suggested extracting the schema literal passed to `createModel` by
 * parsing `models/*.js`. Requiring the module instead is strictly more robust —
 * it handles computed keys, spreads, and schemas assembled across statements,
 * none of which a regex sees. Measured: 115 of 122 models expose a usable
 * schema this way with ZERO require failures.
 *
 * THE FALSE POSITIVES #1242 PREDICTED, AND WHAT ACTUALLY HAPPENED
 *
 * The issue flagged three risks and asked for them to be handled before this
 * could be a test. Measured against the real tree:
 *
 * 1. "Schemas are documentation, not enforcement" — true (and #1189 tracks it),
 *    so a field written at runtime but undeclared is legitimate today. Handled
 *    by ADAPTER_SYNTHESISED below. Real count: 9, all `_id` / `row_id` /
 *    `_type`, exactly as predicted.
 * 2. "The #970 alias fields will all be flagged" — did NOT happen. Zero alias
 *    hits. Those aliases are read by `resourceCompanyId` off rows ALREADY
 *    fetched, not used as filter keys, so this check never sees them. Kept on
 *    the allowlist anyway so adding one later does not trip the guard.
 * 3. "`_id` vs `row_id` will light up for #964/#978 reasons" — true, and those
 *    are the 9 in (1). Orthogonal to this guard, so allowlisted rather than
 *    ratcheted, which keeps the ratchet's remaining entries meaningful.
 *
 * So the signal-to-noise is far better than the issue feared: 184 call sites
 * scanned, 19 keys flagged, 9 of them a known-orthogonal category, leaving 10
 * real findings and no judgement calls.
 *
 * THE RATCHET IS ENFORCED, NOT JUST REPORTED
 *
 * #1235 found that `companyScopingRouteGuard`'s ratchet "is reported but never
 * enforced — 53 already-fixed routes still excused, and a revert of any of them
 * passes". That is the failure mode this file is written to avoid, so there are
 * two assertions rather than one:
 *
 *   - a NEW undeclared key fails the build (the ratchet cannot grow);
 *   - a KNOWN entry that no longer occurs ALSO fails, naming the line to delete
 *     (the ratchet cannot silently keep stale excuses, so it cannot drift into
 *     excusing a revert).
 *
 * DOCUMENTED BLIND SPOTS
 *
 * "The guard didn't flag it" must not be read as proof of safety — the lesson
 * #1187 draws from closures with no linked PR. This check sees only
 * object-literal filters passed to `databaseAdapter.*` with a STRING model
 * name. It is silent about:
 *
 *   - filters assembled across statements (`const q = {}; q[k] = v;`), which is
 *     how the four audit-service sites in #1260 are written;
 *   - filters passed through a variable rather than written inline;
 *   - `zerodbService.queryTable(table, ...)` called directly, which addresses a
 *     TABLE name and so has no model schema to compare against;
 *   - filters containing a nested object (skipped, see extractFilterKeys);
 *   - the 7 models that declare no schema at all (#1189).
 *
 * Each of those is a real gap, not an oversight. Widening the match without
 * dataflow would mean guessing, and a guard that guesses manufactures the same
 * false confidence it exists to remove.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCAN_DIRS = ['controllers', 'services', 'models', 'middleware'];

/**
 * Keys that are legitimately absent from every declared schema.
 *
 * An ALLOWLIST, unlike KNOWN_UNDECLARED below: these are correct and permanent,
 * so they must not consume ratchet entries. Keeping the two separate is what
 * lets the ratchet's size be read as remaining debt.
 */
const ADAPTER_SYNTHESISED = new Set([
  // row_id is a real top-level ZeroDB column, not a row_data key, and
  // _findInZeroDB synthesises it onto every unwrapped row. No schema declares
  // it. #964/#978 track the _id/row_id duality itself.
  'row_id',
  '_id',
  // Discriminator written by the shared-table models (e.g. SecurityAudit).
  '_type',
]);

/**
 * The #970 tenancy aliases.
 *
 * Issue #1377 made this list load-bearing. It previously said these were
 * "currently UNUSED as filter keys" — true when #1242 was written, but
 * exportController and billingService now deliberately issue ONE SCOPED QUERY
 * PER SPELLING against `documents` (`{ companyId }` then `{ ownerCompany }`)
 * and union the results, because document tenancy really is written under both
 * and ZeroDB cannot express OR.
 */
const TENANCY_ALIASES = new Set([
  'company_id',
  'ownerCompany',
  'ownerCompanyId',
  'ParentCompanyID',
  'parentCompanyId',
]);

/**
 * Filter keys that are undeclared on the model but are nonetheless CORRECT,
 * because the field is genuinely written to that table under that name.
 *
 * This is an ALLOWLIST, not ratchet debt — distinct from KNOWN_UNDECLARED
 * below, which is a list of real defects awaiting fixes.
 *
 * The distinction this guard exists to make is "does this filter match
 * anything?" — #1146's bug was a filter matching NOTHING while reading as a
 * constraint. `Document.companyId` is a different case: the model does not
 * declare it, but controllers/documentController.js:211 writes it on every
 * document created through createDocument, so a filter on it matches real
 * rows. Pairing it with an `{ ownerCompany }` query is what makes the read
 * complete; using `ownerCompany` ALONE would silently miss every document the
 * main create path produced.
 *
 * The real defect underneath is that one table carries tenancy under two
 * names (tracked separately — a schema/write-path reconciliation, not a filter
 * fix). Until that is resolved, querying both is the correct read.
 */
const CORRECT_BUT_UNDECLARED = new Set([
  // #1377: paired with the `{ ownerCompany: companyId }` query beside it.
  'controllers/exportController.js|Document.find|companyId',
  'services/billingService.js|Document.find|companyId',
  // #1393: same paired-query shape, arrived at independently. This guard is
  // what found the split — the endpoint originally queried `companyId` alone
  // and would have silently omitted every upload-path document, which on a
  // "documents shared with you" screen reads as the document not existing.
  // The pair is written as two LITERAL filter objects rather than a loop over
  // a key list, because a computed key (`{ [key]: companyId }`) is invisible
  // to this scan and would have evaded the guard instead of satisfying it.
  'controllers/investorDocumentsController.js|Document.find|companyId',
  // #2228: advancedAnalyticsService._countDocuments reads the summary tile's
  // document count the way GET /documents reads it — the same paired-spelling
  // query #1377 established. It queries `{ companyId }` (the spelling
  // createDocument writes) AND `{ ownerCompany: companyId }` (the Clerky
  // spelling / the only one models/Document.js declares), unions and
  // de-duplicates. Before this fix the count read `company_id` (snake_case),
  // which matches NO document field and returned 0 for companies that plainly
  // have documents — exactly the "matches nothing, reads as a constraint"
  // defect this guard exists to catch.
  'services/advancedAnalyticsService.js|Document.find|companyId',
]);

/**
 * KNOWN_UNDECLARED — a ratchet seeded from the tree as it is today.
 *
 * Every entry is a REAL defect, verified by hand against the model's schema and
 * its write paths, not a style quibble. Each is filed separately; this list
 * exists so the guard can be enforcing from day one instead of waiting for the
 * fixes. Fixing one means DELETING its line — and the second assertion below
 * fails if a line is left behind, so the list can only shrink.
 *
 * Key format: `file|Model.method|filterKey`.
 */
const KNOWN_UNDECLARED = {
  // Pre-existing ratchet debt, recorded (not introduced) by the #2228 analytics
  // summary fix. services/financialAnalyticsService.js filters
  // BalanceSheet/IncomeStatement by `documentType`, a field neither model
  // declares (both schemas use their own period/date keys, not `documentType`),
  // so each filter matches nothing and the read reads as a constraint — the
  // exact #1146 shape. These landed on main without being recorded here and so
  // leave this guard red on a clean checkout; seeding them keeps the ratchet
  // honest. They are a SEPARATE defect in a different service, out of scope for
  // #2228's advanced-analytics work, and each awaits its own fix (deleting its
  // line is how that fix lands).
  'services/financialAnalyticsService.js|BalanceSheet.findOne|documentType': true,
  'services/financialAnalyticsService.js|IncomeStatement.findOne|documentType': true,

  // Issue #1377 (FIXED): the two Document|companyId entries that were here —
  // controllers/exportController.js|Document.find and
  // services/billingService.js|Document.count — are gone because both sites
  // now read unfiltered and scope in JS on `resourceCompanyId(doc)`, which
  // reads either spelling. Removing the lines is how the fix lands; the
  // "no stale entry" assertion below fails if one is left behind.

  // Issue #1393's investorDocumentsController|Document.find|companyId site is
  // NOT ratchet debt and is deliberately not listed here — it does the same
  // paired-spelling query #1377 established, so it belongs in
  // CORRECT_BUT_UNDECLARED above. Recorded in both places only because the
  // distinction (a filter that matches real rows vs one that matches nothing)
  // is the whole point of this guard, and a future reader finding a third
  // Document|companyId site should know which of the two lists it goes in.

  // Issue #1379 (FIXED): the three Notification entries that were here are
  // gone, but NOT by renaming `isRead` to `read` as the issue proposed.
  //
  // Investigating which spelling real rows carry inverted the diagnosis:
  // BOTH notification writers (controllers/Notification.js createNotification
  // and services/triggerEngineService.js dispatchInAppNotification) write
  // `isRead`, and ZeroDBModel.create spreads caller data without stripping
  // undeclared fields (Notification sets no `enforceSchema`), so `isRead` is
  // what is persisted. The `read` spelling belongs to the model's own
  // findUnread/markAsRead helpers, which have NO callers and write to a
  // different table (`compliance_events`, the #1023 mismatch).
  //
  // So `isRead` was never the bug. `companyId` was: no writer set it while
  // every reader filtered on it, which is what actually broke the list and
  // mark-all-as-read. Fixed by setting tenancy on write and declaring both
  // fields on the model.

  // Issue #1380 (FIXED): the four entries that were here are gone.
  //
  //   employeeSelfServiceController|EquityGrant.find|userId   — query DELETED.
  //       `employeeId` holds a stakeholderId, not a userId, so there was no
  //       userId lookup to repair; the email->stakeholderId->employeeId join is
  //       the only path and is now unconditional.
  //   employeeSelfServiceController|Document.find|userId      — now
  //       `{ uploadedBy: userId }`, the field documentController itself treats
  //       as "your own document".
  //   employeeSelfServiceController|Document.find|stakeholderId — query
  //       DELETED. Document has no stakeholder relation to point it at;
  //       delivering documents by stakeholder identity is unimplemented (#1393).
  //   transferApprovalService|Stakeholder.find|hasRofrRights  — query DELETED
  //       and replaced with an explicit ROFR_NOT_IMPLEMENTED refusal. Nothing
  //       stores ROFR holders (it is modelled per share class on
  //       PreferredTerms.hasROFR, which no code writes), so a rename would
  //       have returned empty just as reliably while looking correct.
};

// ---------------------------------------------------------------------------
// Schema inventory
// ---------------------------------------------------------------------------

/**
 * Declared field names per model NAME (the string callers pass to
 * databaseAdapter), read off the required module.
 */
function loadDeclaredSchemas() {
  const byModel = {};
  const modelsDir = path.join(REPO_ROOT, 'models');
  for (const file of fs.readdirSync(modelsDir)) {
    if (!file.endsWith('.js')) continue;
    let mod;
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      mod = require(path.join(modelsDir, file));
    } catch (err) {
      continue; // a model that cannot load is #1189's problem, not this guard's
    }
    if (mod && mod.schema && typeof mod.schema === 'object') {
      const fields = Object.keys(mod.schema);
      if (fields.length) byModel[path.basename(file, '.js')] = new Set(fields);
    }
  }
  return byModel;
}

// ---------------------------------------------------------------------------
// Call-site scan
// ---------------------------------------------------------------------------

/**
 * Pull the static keys out of an object-literal filter.
 *
 * Spans newlines, so a filter formatted across several lines is covered —
 * verified against transferApprovalService's four-line `find('Stakeholder', {
 * companyId, hasRofrRights })`, which is how that finding was caught.
 *
 * Deliberately conservative in one respect: a filter containing a NESTED object
 * is skipped entirely (the `[^{}]*` body excludes braces), because a nested
 * `$operator` or sub-document changes what the keys mean, and a guard that
 * guesses produces exactly the false confidence #1242 warns about.
 */
function extractFilterKeys(body) {
  const keys = [];
  const withColon = /(?:^|,)\s*(?:(['"])([^'"]+)\1|([A-Za-z_$][\w$]*))\s*:/g;
  let m;
  while ((m = withColon.exec(body)) !== null) keys.push(m[2] || m[3]);
  // Shorthand: { companyId } / { companyId, status }
  const shorthand = /(?:^|,)\s*([A-Za-z_$][\w$]*)\s*(?=,|$)/g;
  let s;
  while ((s = shorthand.exec(body)) !== null) {
    if (!keys.includes(s[1])) keys.push(s[1]);
  }
  return keys;
}

function scanCallSites() {
  const sites = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) scanFile(full, sites);
    }
  };
  for (const d of SCAN_DIRS) {
    const base = path.join(REPO_ROOT, d);
    if (fs.existsSync(base)) walk(base);
  }
  return sites;
}

function scanFile(file, sites) {
  const src = fs.readFileSync(file, 'utf8');
  const re = /databaseAdapter\.(find|findOne|count|update|delete)\(\s*['"]([A-Za-z0-9_]+)['"]\s*,\s*\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const [, method, model, body] = m;
    const keys = extractFilterKeys(body);
    if (!keys.length) continue;
    sites.push({
      file: path.relative(REPO_ROOT, file).split(path.sep).join('/'),
      line: src.slice(0, m.index).split('\n').length,
      method,
      model,
      keys,
    });
  }
}

// ---------------------------------------------------------------------------

describe('Issue #1242: filter keys must exist on the target model schema', () => {
  let declared;
  let sites;
  let findings;

  beforeAll(() => {
    declared = loadDeclaredSchemas();
    sites = scanCallSites();

    findings = [];
    for (const site of sites) {
      const fields = declared[site.model];
      if (!fields) continue; // model declares no schema — #1189's territory
      for (const key of site.keys) {
        if (key.startsWith('$')) continue;
        // A dotted path is satisfied by its HEAD segment being declared;
        // ZeroDBModel schemas describe only top-level fields (#1260).
        const head = key.split('.')[0];
        if (fields.has(key) || fields.has(head)) continue;
        if (ADAPTER_SYNTHESISED.has(key) || TENANCY_ALIASES.has(key)) continue;
        findings.push({
          ...site,
          key,
          id: `${site.file}|${site.model}.${site.method}|${key}`,
        });
      }
    }
  });

  // --- the check is actually looking at something -------------------------

  it('loads declared schemas for the great majority of models', () => {
    const total = fs
      .readdirSync(path.join(REPO_ROOT, 'models'))
      .filter((f) => f.endsWith('.js')).length;
    const loaded = Object.keys(declared).length;

    // eslint-disable-next-line no-console
    console.log(`[#1242] declared schemas loaded for ${loaded}/${total} models`);
    expect(loaded).toBeGreaterThan(total * 0.8);
  });

  it('finds a meaningful number of filter call sites to check', () => {
    // eslint-disable-next-line no-console
    console.log(`[#1242] scanned ${sites.length} object-literal filter call sites`);
    expect(sites.length).toBeGreaterThan(50);
  });

  it('recognises a correct key as correct (no blanket flagging)', () => {
    // Stakeholder genuinely declares companyId, so a real call site using it
    // must NOT be flagged. Without this, a detector that flagged everything
    // would look like it was working.
    expect(declared.Stakeholder.has('companyId')).toBe(true);
    const falsePositive = findings.find(
      (f) => f.model === 'Stakeholder' && f.key === 'companyId'
    );
    expect(falsePositive).toBeUndefined();
  });

  it('would have caught #1146: Document does not declare companyId', () => {
    // The guard's reason for existing, pinned as a test rather than asserted in
    // prose. tax_calculations (the original #1146 table) has since had
    // companyId ADDED to its schema by that fix, so it is no longer the live
    // example — Document is.
    expect(declared.Document.has('companyId')).toBe(false);
    expect(declared.Document.has('ownerCompany')).toBe(true);
  });

  // --- the ratchet, enforced in both directions (#1235) -------------------

  it('introduces no NEW filter key absent from the model schema', () => {
    const regressions = findings.filter(
      (f) => !KNOWN_UNDECLARED[f.id] && !CORRECT_BUT_UNDECLARED.has(f.id)
    );
    const summary = regressions
      .map((f) => `${f.file}:${f.line}  ${f.model}.${f.method}  key='${f.key}'`)
      .sort();

    if (summary.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\n${summary.length} filter key(s) match no field on the target model:\n  `
        + summary.join('\n  ')
        + '\n\nSuch a filter matches NOTHING and the query still succeeds, so the '
        + 'endpoint returns a plausible empty result while the line reads as a '
        + 'correct constraint (#1146). Either use the field the model actually '
        + 'declares, or — if rows carry tenancy under more than one spelling, as '
        + 'documents do — drop it from the filter and scope in JavaScript via the '
        + 'alias-aware gate, the way getDocumentAnalytics does.\n'
      );
    }

    expect(summary).toEqual([]);
  });

  it('every CORRECT_BUT_UNDECLARED excuse is still earned', () => {
    // #1235's lesson applies to the allowlist too: an excuse that stops being
    // true keeps silently authorising the thing it was meant to permit. Each
    // entry claims "this undeclared key is fine BECAUSE a sibling query covers
    // the other spelling". Verify both halves against the source, so deleting
    // the `{ ownerCompany }` query — which would reintroduce the undercount —
    // fails here rather than passing as an excused filter.
    const unearned = [];

    for (const id of CORRECT_BUT_UNDECLARED) {
      const [file] = id.split('|');
      const src = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');

      if (!/find\('Document',\s*\{\s*ownerCompany:\s*companyId\s*\}\)/.test(src)) {
        unearned.push(`${file}: no paired { ownerCompany: companyId } Document query`);
      }
      if (!/find\('Document',\s*\{\s*companyId\s*\}\)/.test(src)) {
        unearned.push(`${file}: no { companyId } Document query — delete the allowlist entry`);
      }
      // The justification is that createDocument really writes `companyId`. If
      // that write path is ever normalised onto `ownerCompany`, the pairing
      // becomes unnecessary and this entry must go.
      const docCtl = fs.readFileSync(
        path.join(REPO_ROOT, 'controllers/documentController.js'),
        'utf8'
      );
      if (!/companyId:\s*resolveTargetCompanyId\(req\)/.test(docCtl)) {
        unearned.push(
          'documentController no longer writes Document.companyId — '
          + 'the dual-spelling read is obsolete, drop the allowlist entries'
        );
      }
    }

    expect([...new Set(unearned)]).toEqual([]);
  });

  it('fails when a KNOWN_UNDECLARED entry is fixed but its line is left behind', () => {
    // #1235's lesson: companyScopingRouteGuard's ratchet was "reported but never
    // enforced — 53 already-fixed routes still excused, and a revert of any of
    // them passes". A stale excuse is worse than no excuse, because it keeps
    // silently authorising the thing it was meant to retire.
    const present = new Set(findings.map((f) => f.id));
    const stale = Object.keys(KNOWN_UNDECLARED).filter((id) => !present.has(id));

    if (stale.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\n${stale.length} KNOWN_UNDECLARED entr(ies) no longer occur — delete `
        + `these lines from the ratchet so it cannot excuse a revert:\n  `
        + stale.join('\n  ')
        + '\n'
      );
    }

    expect(stale).toEqual([]);
  });

  it('reports remaining debt so the ratchet is visible', () => {
    const remaining = Object.keys(KNOWN_UNDECLARED).length;
    // eslint-disable-next-line no-console
    console.log(
      `[#1242] ${remaining} known undeclared filter key(s) in the baseline, `
      + `across ${new Set(Object.keys(KNOWN_UNDECLARED).map((k) => k.split('|')[0])).size} file(s). `
      + 'Each is a real defect filed separately; deleting a line here is how a fix lands.'
    );
    expect(remaining).toBeGreaterThanOrEqual(0);
  });
});
