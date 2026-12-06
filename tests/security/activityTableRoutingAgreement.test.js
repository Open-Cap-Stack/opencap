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
 * PIECE B OF #1910 — SINCE RESOLVED, ELSEWHERE
 *
 * This file originally recorded piece B as open: `stakeholderId` was a field no
 * write path stored on an activity row, so the query matched nothing for ONE
 * reason instead of two. It named the two options and said the choice was a
 * modelling decision rather than a rename.
 *
 * Option (b) was taken — resolve via `userInvolved` / `userId` /
 * `relatedObjects`, the identities the writers already store — rather than
 * option (a), writing `stakeholderId` onto an audit-adjacent record, which
 * #1305 flags as the fabricated-audit-entry hazard. See
 * tests/security/stakeholderTransactionsPredicate.test.js for that behaviour
 * and the full reasoning.
 *
 * The assertion below that NO writer stores a `stakeholderId` on an activity
 * row therefore still holds, and is still worth holding: it is what pins option
 * (a) as un-taken, so a later change that starts writing the field fails here
 * first and gets the #1305 scrutiny it is owed.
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

/*
 * Issue #2229 (read-path fix) UPDATE to this suite.
 *
 * #1910 recorded the mismatch and, for piece A, moved the ONE reader it knew of
 * (stakeholderReportService) onto the adapter so reader and writers agreed on
 * `activities`. That premise held only while the activity feed had no real
 * writers. #2229 then added the real ones: services/activityLogService.js
 * writes through the Activity MODEL (Activity.create -> `audit_logs`) on every
 * cap-table / fundraise / board / document / valuation mutation. So the rows the
 * compliance "Audit Trail" must show now live in `audit_logs`, and
 * activityController.getActivities — which read `activities` via the adapter —
 * returned {activities:[],total:0} against a table those rows were never in.
 *
 * The #2229 read-path fix routes the controller's READS (getActivities,
 * getActivityById) through the model, so the feed reads the same `audit_logs`
 * the writer writes, and inherits the model's #1636/#1675 isActivityRow guard
 * that excludes SecurityAudit rows. The adapter mapping is intentionally left
 * at `activities`: the controller's own write handlers and bulkMessageService
 * still use it, and the adapter never applies the discriminator.
 *
 * These assertions are updated to that reality rather than deleted, so they
 * still fail on a REVERT of the read-path fix (the controller reading
 * `activities` again) and on a drift of the model's table binding.
 */
describe('#1910/#2229 where activities live', () => {
  it('the adapter still maps Activity -> activities, the model still binds audit_logs', () => {
    // Both sources of truth are unchanged by the #2229 read-path fix: the fix
    // moved the READER, not the mapping. (Repointing the adapter would send the
    // controller's write handlers and bulkMessageService at a table none of
    // their rows are in, and would skip the shared-table discriminator the
    // model applies.)
    expect(adapterTableFor('Activity')).toBe('activities');
    expect(modelTableFor('models/Activity.js')).toBe('audit_logs');
  });

  it('audit_logs is a shared table — Activity and SecurityAudit both bind it', () => {
    // Why reads MUST go through the model: the model owns the isActivityRow
    // discriminator that excludes SecurityAudit rows. A raw adapter read of
    // audit_logs would return them as activities.
    expect(modelTableFor('models/SecurityAudit.js')).toBe('audit_logs');
    expect(modelTableFor('models/Activity.js')).toBe('audit_logs');
  });
});

describe('#2229 the activity feed reader reads the table the writer writes', () => {
  const FEED = 'controllers/activityController.js';
  const WRITER = 'services/activityLogService.js';

  it('the feed controller reads through the Activity model, not the adapter', () => {
    const rawSrc = read(FEED);
    // Strip comments before scanning for call shapes: this file's own #2229
    // comment QUOTES the old `databaseAdapter.find('Activity', ...)` pattern to
    // explain what was removed, and a naive scan trips on that prose — the
    // exact "a source scan trips on the documentation of the invariant it is
    // checking" trap recorded in activitySecurityAuditTableDiscrimination.test.js.
    const src = rawSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')   // block comments
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1'); // line comments (not URLs)

    // getActivities/getActivityById resolve through the model (audit_logs +
    // discriminator) ...
    expect(rawSrc).toMatch(/require\(\s*['"]\.\.\/models\/Activity['"]\s*\)/);
    expect(src).toMatch(/Activity\.find\(/);
    expect(src).toMatch(/Activity\.countDocuments\(/);
    // ... and no longer READ via the adapter. The adapter is still used for the
    // write handlers, so this asserts the specific read ops are gone from the
    // ACTIVE code, not that the adapter is absent from the file.
    expect(src).not.toMatch(/databaseAdapter\.find\(\s*['"]Activity['"]/);
    expect(src).not.toMatch(/databaseAdapter\.count\(\s*['"]Activity['"]/);
  });

  it('the activity-trail writer also goes through the model, so reader and writer agree', () => {
    // The row the feed must surface is written here, through the model, into
    // audit_logs. Reader (model) and this writer (model) therefore resolve to
    // the same physical table — the property #1910 was pinning, now pinned for
    // the real writer instead of a reader that had no rows to find.
    const src = read(WRITER);
    expect(src).toMatch(/require\(\s*['"]\.\.\/models\/Activity['"]\s*\)/);
    expect(src).toMatch(/Activity\.create\(/);
    expect(modelTableFor('models/Activity.js')).toBe('audit_logs');
  });

  it('the feed reader and the trail writer resolve to one table: audit_logs', () => {
    // Derived from the model's own binding rather than restated as a literal,
    // so a drift of createModel('audit_logs', …) fails here.
    const feedSrc = read(FEED);
    const writerSrc = read(WRITER);
    const bothThroughModel =
      /Activity\.find\(/.test(feedSrc) && /Activity\.create\(/.test(writerSrc);
    expect(bothThroughModel).toBe(true);
    expect(modelTableFor('models/Activity.js')).toBe('audit_logs');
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

  // Issue #1910 piece B — RESOLVED. This case used to assert the OPEN state:
  //
  //     expect(src).toMatch(/const query = \{ stakeholderId, companyId \}/);
  //
  // which was the right assertion while the predicate was deliberately
  // deferred (it stopped this suite being misread as "the transactions report
  // works now"). It is now inverted rather than deleted, because the property
  // worth holding is still about that exact filter term — only the direction
  // changed. The positive behaviour lives in
  // tests/security/stakeholderTransactionsPredicate.test.js.
  it('the reader no longer filters on the field no writer stores', () => {
    const src = read('services/stakeholderReportService.js');
    expect(src).not.toMatch(/const query = \{ stakeholderId, companyId \}/);
    // And specifically: the activity read is tenant-bounded on the wire, with
    // the identity match applied in-process (ZeroDB has no OR across fields
    // and substring-matches strings, so it could not be sent as a filter).
    expect(src).toMatch(/const query = \{ companyId \}/);
    expect(src).toMatch(/activityNamesIdentity/);
  });
});
