'use strict';

/**
 * Issue #1910, piece A — the activity reader and the activity writers must
 * resolve to the SAME physical table.
 *
 * THE BUG
 *
 * Two sources of truth disagreed about where activity rows live:
 *
 *   services/databaseAdapter.js:943   'Activity': 'activities'
 *   models/Activity.js:31/:79         createModel('audit_logs', …) / tableName
 *
 * And the split across call sites was total rather than occasional:
 *
 *   WRITERS, all through the adapter -> `activities`
 *     controllers/activityController.js:150   databaseAdapter.create('Activity', payload)
 *     services/bulkMessageService.js:507      databaseAdapter.create('Activity', activityData)
 *
 *   READERS through the model -> `audit_logs`
 *     services/stakeholderReportService.js    the ONLY one, repo-wide
 *
 * So every activity this application has ever written went to `activities`,
 * and the one read looked in `audit_logs`. The stakeholder transactions report
 * could not have matched a row — not "usually empty", structurally empty.
 *
 * WHY THE READER MOVED RATHER THAN THE MAPPING
 *
 *   1. Repointing the adapter at `audit_logs` would send activityController's
 *      five handlers (create/list/get/update/delete) at a table none of their
 *      rows are in — breaking a working feed to fix an unused read.
 *   2. `audit_logs` is a SHARED table (#1636: Activity + SecurityAudit,
 *      discriminated client-side on the presence of `activityId`, because
 *      ZeroDB cannot filter inside `row_data`). Moving the high-traffic
 *      activity feed onto it would widen that discriminator's exposure.
 *
 * WHAT THIS DOES NOT FIX — piece B of #1910
 *
 * `stakeholderId` is still a field no write path stores on an activity row, so
 * the query matches nothing for ONE reason now instead of two. That is a
 * modelling decision (start writing it on an audit-adjacent record, which
 * #1305 says deserves scrutiny, or resolve via `userInvolved`/`relatedObjects`),
 * not a rename — and it is asserted below so this file does not read as a
 * claim that the report now works.
 *
 * WHY THESE ASSERTIONS AND NOT "THE QUERY RETURNS ROWS"
 *
 * The tempting test is to feed a fixture and assert rows come back. That
 * passes by construction against whichever table the fixture was written to,
 * and proves nothing about production. These assertions instead derive both
 * table names from the two real sources — the adapter's own mapping and the
 * model's own binding — so a future divergence in EITHER fails here, and so
 * does a revert of the reader.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

/** The table the adapter resolves a model name to, from its own mapping. */
function adapterTableFor(modelName) {
  const src = read('services/databaseAdapter.js');
  const m = src.match(new RegExp(`'${modelName}'\\s*:\\s*'([a-z0-9_]+)'`));
  return m ? m[1] : null;
}

/** The table a model binds itself to, from its own createModel call. */
function modelTableFor(modelFile) {
  const src = read(modelFile);
  const m = src.match(/createModel\(\s*'([a-z0-9_]+)'/);
  return m ? m[1] : null;
}

describe('#1910 the two sources of truth about where activities live', () => {
  it('still disagree — this is the defect, recorded so the fix is not misread', () => {
    // Deliberately asserting the disagreement EXISTS rather than fixing it.
    // Unifying the two names is a migration question (both tables may hold
    // real rows), and this change is a routing fix, not a data repair.
    expect(adapterTableFor('Activity')).toBe('activities');
    expect(modelTableFor('models/Activity.js')).toBe('audit_logs');
    expect(adapterTableFor('Activity')).not.toBe(modelTableFor('models/Activity.js'));
  });

  it('audit_logs is a shared table, so the activity feed must not be moved onto it', () => {
    // The reason the fix moved the reader and not the mapping. If SecurityAudit
    // ever stops sharing that table, revisit the choice — hence an assertion
    // rather than a sentence.
    expect(modelTableFor('models/SecurityAudit.js')).toBe('audit_logs');
    expect(modelTableFor('models/Activity.js')).toBe('audit_logs');
  });
});

describe('#1910 the reader and the writers agree on one table', () => {
  const READER = 'services/stakeholderReportService.js';

  it('the transactions reader goes through the adapter, not the model', () => {
    const src = read(READER);
    expect(src).toMatch(/databaseAdapter\.find\(\s*'Activity'/);
  });

  it('the reader does not import models/Activity at all', () => {
    // Stronger than "does not call it": an unused import is how the mismatched
    // read gets reintroduced, by a later edit reaching for a name already in
    // scope. Also what keeps this file's own premise honest — a `models/Activity`
    // mock in a suite the service no longer requires would be vacuous (#1512).
    const src = read(READER);
    expect(src).not.toMatch(/require\(\s*['"]\.\.\/models\/Activity['"]\s*\)/);
  });

  it('every repo-wide activity read and write resolves to the same table', () => {
    // The assertion that actually pins the fix. Collects both kinds of call
    // site from source and requires one resolved table across all of them,
    // rather than restating 'activities' as a literal.
    const files = [];
    for (const dir of ['controllers', 'services', 'jobs', 'utils', 'middleware']) {
      let entries = [];
      try {
        entries = fs.readdirSync(path.join(REPO_ROOT, dir));
      } catch (e) {
        continue;
      }
      for (const f of entries) if (f.endsWith('.js')) files.push(path.join(dir, f));
    }

    const adapterSites = [];
    const modelSites = [];
    for (const rel of files) {
      const src = read(rel);
      // databaseAdapter.<op>('Activity', …) -> the adapter's table
      if (/databaseAdapter\.\w+\(\s*['"]Activity['"]/.test(src)) adapterSites.push(rel);
      // a real import of the Activity model (the model's table). Exclude the
      // model itself and comment-only mentions by requiring the require form.
      if (rel !== 'models/Activity.js'
          && /require\(\s*['"][^'"]*models\/Activity['"]\s*\)/.test(src)) modelSites.push(rel);
    }

    // Non-vacuity: if the walk found no adapter sites at all, something is
    // wrong with the scan rather than right with the code.
    expect(adapterSites.length).toBeGreaterThan(0);

    const tables = new Set();
    if (adapterSites.length) tables.add(adapterTableFor('Activity'));
    if (modelSites.length) tables.add(modelTableFor('models/Activity.js'));

    expect({ tables: [...tables], modelSites }).toEqual({
      tables: ['activities'],
      modelSites: [],
    });
  });
});

describe('#1910 piece B is still open, and this file does not pretend otherwise', () => {
  it('no write path stores a stakeholderId on an activity row', () => {
    // The remaining reason the report returns nothing. Asserted so that a
    // reader of this suite cannot conclude the transactions report works now,
    // and so that the day someone DOES start writing the field, this test
    // fails and points them at piece B.
    const declared = new Set(
      [...read('models/Activity.js').matchAll(/^\s{2,8}(\w+)\s*:\s*\{/gm)].map((m) => m[1])
    );
    expect(declared.has('stakeholderId')).toBe(false);
    // And it is genuinely absent from the writers, not merely undeclared —
    // #1189 means an undeclared field can still be stored.
    for (const rel of ['controllers/activityController.js', 'services/bulkMessageService.js']) {
      const src = read(rel);
      // the write payloads in these files must not introduce the field onto an
      // Activity row; `bulkMessageService` does use `stakeholderId` on
      // Stakeholder rows, which is why this looks for the adapter call shape.
      const activityWrites = [...src.matchAll(/databaseAdapter\.create\(\s*'Activity'\s*,\s*(\w+)/g)]
        .map((m) => m[1]);
      for (const payloadVar of activityWrites) {
        const assembly = new RegExp(`${payloadVar}\\s*=\\s*\\{[^}]*stakeholderId`, 's');
        expect(assembly.test(src)).toBe(false);
      }
    }
  });

  it('the reader still names the field, so the gap is visible in the code', () => {
    const src = read('services/stakeholderReportService.js');
    expect(src).toMatch(/const query = \{ stakeholderId, companyId \}/);
  });
});
