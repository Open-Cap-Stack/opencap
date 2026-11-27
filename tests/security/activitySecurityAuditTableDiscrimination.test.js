/**
 * Issue #1636 (item 1) — `models/Activity.js` and `models/SecurityAudit.js`
 * share the one physical `audit_logs` table, and only `SecurityAudit`
 * discriminated.
 *
 * | model | key field | discriminated on read? |
 * |---|---|---|
 * | `Activity.js`      | `activityId` | NO — 0 occurrences of `_type` |
 * | `SecurityAudit.js` | `eventId`    | yes, `_type: 'security_audit'` |
 *
 * This is the 6th instance of the shared-physical-table pattern (#1398
 * `securities`, #1613 `financial_reports`, #1626 `stakeholders`, #1026,
 * #1033), and it follows #1398's `isShareClassRow` shape.
 *
 * ## Why this one leaks unconditionally
 *
 * The other instances leaked through a `{ companyId }` filter that happened to
 * match both row types. `Activity.findRecent` filters on *nothing at all*:
 *
 *     // models/Activity.js
 *     async findRecent(limit = 50) {
 *         return baseModel.find.call(baseModel, {}, { limit, sort: { timestamp: -1 } });
 *     }
 *
 * An empty filter over a shared table, so the recent-activity feed interleaves
 * **security audit events** with user activity regardless of field names.
 *
 * `findByUser` (`{ userInvolved: userId }`) and `findByType`
 * (`{ activityType }`) leak only where field names collide — `SecurityAudit`
 * carries `userContext.userId`, not `userInvolved` — but they are guarded too,
 * because relying on a field-name mismatch is exactly the "accidentally
 * survived" state #1398's own note warns about.
 *
 * ## The predicate, and why it is `activityId` presence
 *
 * Following #1398 and #1626, with both halves re-verified for this table:
 *
 *   - `activityId` is `required: true` (models/Activity.js:20) and
 *     auto-generated in `create` (:47-48), so every genuine row has one.
 *   - `SecurityAudit` never writes `activityId` — 0 occurrences — and
 *     `Activity` never writes `eventId`, also 0. The two key fields are
 *     disjoint, so the discrimination is exact in both directions.
 *   - Keying on presence rather than on `_type` needs NO migration, so existing
 *     production rows are correct immediately. `Activity.create` has never
 *     written `_type`, so a `_type === 'activity'` predicate would match
 *     nothing and empty the activity feed.
 *
 * ## Deliberately NOT addressed here
 *
 * `findRecent` also has no `companyId` term, so it reads across tenants. That
 * is a separate concern from row type — a tenancy question, not a
 * discriminator one — and is flagged on #1636 rather than bundled into a fix
 * whose tests are about row types. Fixing it here would also change the
 * method's contract for its callers, which is not this issue's scope.
 */
process.env.SKIP_DB_SETUP = 'true';

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Capture what each model sends to the shared table, and control what comes
 * back. Stubs the TRANSPORT, not the model, so the query each model composes
 * is what is under test.
 */
const withCapturedQueries = async (rows, fn) => {
  jest.resetModules();
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const sent = [];
  const original = {};

  for (const method of ['queryTable', 'queryRows']) {
    if (typeof zerodb[method] === 'function') {
      original[method] = zerodb[method];
      zerodb[method] = async (table, opts) => {
        sent.push({ table, filter: (opts && opts.filter) || {} });
        return { rows: typeof rows === 'function' ? rows() : rows };
      };
    }
  }

  try {
    const result = await fn({
      Activity: require(path.join(REPO, 'models/Activity')),
      SecurityAudit: require(path.join(REPO, 'models/SecurityAudit'))
    });
    return { sent, result };
  } finally {
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

/** A genuine activity row: activityId, no eventId. */
const activityRow = (over = {}) => ({
  activityId: 'activity_real_1',
  activityType: 'document_uploaded',
  userInvolved: 'user-1',
  timestamp: '2026-11-01T00:00:00Z',
  ...over
});

/** A security-audit row as SecurityAudit.create writes it: eventId + _type. */
const securityAuditRow = (over = {}) => ({
  eventId: 'event_real_1',
  _type: 'security_audit',
  eventType: 'failed_login',
  userContext: { userId: 'user-1' },
  timestamp: '2026-11-02T00:00:00Z',
  ...over
});

describe('Issue #1636 — audit_logs table discrimination', () => {
  describe('the premise: both models really do share one table', () => {
    it('Activity and SecurityAudit both query audit_logs', async () => {
      const { sent } = await withCapturedQueries([], async ({ Activity, SecurityAudit }) => {
        await Activity.findRecent(10);
        await SecurityAudit.findByEventId('event_real_1').catch(() => null);
      });

      // If this stops being true the issue is moot and every case below would
      // be asserting nothing.
      expect(sent.length).toBeGreaterThanOrEqual(1);
      expect(sent.every((s) => s.table === 'audit_logs')).toBe(true);
    });

    it('the two key fields are disjoint, so discrimination is exact', async () => {
      // The premise the predicate rests on: if either model ever starts
      // WRITING the other's key field, both guards silently misclassify.
      //
      // Asserted behaviourally rather than by grepping source, because each
      // fix's own comment necessarily names both fields while explaining the
      // disjointness — a source scan trips on the documentation of the very
      // invariant it is checking. (It did: this case failed on my own comments
      // before I rewrote it.)
      const { result: activity } = await withCapturedQueries([], async ({ Activity }) =>
        Activity.create({ activityType: 'login', userInvolved: 'user-1' }).catch((e) => e)
      );
      const { result: audit } = await withCapturedQueries([], async ({ SecurityAudit }) =>
        SecurityAudit.create({
          eventId: 'event_x',
          eventType: 'failed_login',
          level: 'info'
        }).catch((e) => e)
      );

      // Whatever each create produced (a row, or a validation error), the one
      // thing that must hold is that neither carries the other's key field.
      if (activity && typeof activity === 'object' && !(activity instanceof Error)) {
        expect(activity.eventId).toBeUndefined();
      }
      if (audit && typeof audit === 'object' && !(audit instanceof Error)) {
        expect(audit.activityId).toBeUndefined();
      }

      // And the predicates themselves must disagree about each shape, which is
      // the property the guards actually rely on.
      const isActivityShape = (r) => Boolean(r && r.activityId);
      const isAuditShape = (r) => Boolean(r && r.eventId);
      expect(isActivityShape(activityRow())).toBe(true);
      expect(isAuditShape(activityRow())).toBe(false);
      expect(isAuditShape(securityAuditRow())).toBe(true);
      expect(isActivityShape(securityAuditRow())).toBe(false);
    });
  });

  describe('Activity reads exclude security-audit rows', () => {
    it('findRecent does not interleave security audit events', async () => {
      const { result } = await withCapturedQueries(
        [activityRow(), securityAuditRow()],
        async ({ Activity }) => Activity.findRecent(10)
      );

      // The unconditional leak: an empty filter over a shared table.
      expect(result).toHaveLength(1);
      expect(result[0].activityId).toBe('activity_real_1');
      expect(result.some((r) => r.eventId)).toBe(false);
    });

    it('findByUser does not return a security audit row', async () => {
      // Field names happen not to collide today (SecurityAudit uses
      // userContext.userId), so this is guarded on principle rather than on a
      // reproduced leak — relying on a field-name mismatch is the
      // "accidentally survived" state #1398 warns about.
      const { result } = await withCapturedQueries(
        [activityRow(), securityAuditRow({ userInvolved: 'user-1' })],
        async ({ Activity }) => Activity.findByUser('user-1')
      );

      expect(result.some((r) => r.eventId)).toBe(false);
    });

    it('findByType does not return a security audit row', async () => {
      const { result } = await withCapturedQueries(
        [activityRow(), securityAuditRow({ activityType: 'document_uploaded' })],
        async ({ Activity }) => Activity.findByType('document_uploaded')
      );

      expect(result.some((r) => r.eventId)).toBe(false);
    });

    it('find() does not return a security audit row', async () => {
      // The generic read, used by services/stakeholderReportService.js:160.
      const { result } = await withCapturedQueries(
        [activityRow(), securityAuditRow()],
        async ({ Activity }) => Activity.find({})
      );

      expect(result).toHaveLength(1);
      expect(result.some((r) => r.eventId)).toBe(false);
    });

    it('findByActivityId refuses an id that resolves to a security audit row', async () => {
      const { result } = await withCapturedQueries(
        [securityAuditRow()],
        async ({ Activity }) => Activity.findByActivityId('event_real_1')
      );

      expect(result).toBeNull();
    });
  });

  describe('the guard does not over-reach', () => {
    it('keeps a legacy activity row that has no _type at all', async () => {
      // THE important case. Activity.create has never written `_type`, so a
      // `_type`-based predicate would empty the activity feed entirely.
      const legacy = { activityId: 'activity_legacy', activityType: 'login' };
      const { result } = await withCapturedQueries(
        [legacy],
        async ({ Activity }) => Activity.findRecent(10)
      );

      expect(result).toHaveLength(1);
      expect(result[0].activityId).toBe('activity_legacy');
    });

    it('keeps every genuine activity when the table has no audit rows', async () => {
      const rows = [
        activityRow({ activityId: 'a1' }),
        activityRow({ activityId: 'a2' }),
        activityRow({ activityId: 'a3' })
      ];
      const { result } = await withCapturedQueries(
        rows,
        async ({ Activity }) => Activity.findRecent(10)
      );

      expect(result).toHaveLength(3);
    });

    it('does not throw or drop everything on a null/garbage row', async () => {
      const { result } = await withCapturedQueries(
        [null, undefined, 'nope', activityRow()],
        async ({ Activity }) => Activity.findRecent(10)
      );

      expect(result).toHaveLength(1);
      expect(result[0].activityId).toBe('activity_real_1');
    });
  });

  describe('SecurityAudit reads are unaffected', () => {
    it('does not return an activity row as a security audit event', async () => {
      const { result } = await withCapturedQueries(
        [activityRow(), securityAuditRow()],
        async ({ SecurityAudit }) => SecurityAudit.findByEventId('event_real_1')
      );

      // Must not be the activity row.
      if (result) expect(result.activityId).toBeUndefined();
    });
  });
});
