'use strict';

/**
 * Issue #1675 remainder — `models/Investor.js` and `models/SecurityAudit.js`
 * still delete through UNGUARDED write seams.
 *
 * #1675 made the base class's write seams honour a per-model row-type guard
 * (`setRowTypeGuard`) and registered it on the models swept at the time.
 * These two were left: both share a physical table with another model, both
 * already carry a READ predicate, and neither registers it on the write side.
 *
 *   models/Investor.js:451      deleteByInvestorId
 *     -> baseModel.deleteOne({ investorId, _type: 'investor' })
 *   models/SecurityAudit.js:499 the retention sweep
 *     -> baseModel.deleteOne({ eventId: audit.eventId, _type: 'security_audit' })
 *
 * WHY THE `_type` TERM DOES NOT SAVE THEM. It is inert: ZeroDB cannot filter
 * inside `row_data` (documented at `ZeroDBModel._scanPagesFor`), so the term is
 * accepted and ignored. Both models' own comments already say this — see
 * `Investor.js:151-157` and `SecurityAudit.js:144`, which record that naming
 * `_type` in a read "looks like" a filter and is not one, which is why each
 * added a client-side predicate. The write side never got the same treatment.
 *
 * WHY THE EXISTING READ PREDICATE DOES NOT SAVE THEM EITHER — the mechanism
 * #1675 documents at length. A model's guarded read is an own property of the
 * object literal the model EXPORTS (`{ ...baseModel, … }`), while `deleteOne`
 * is bound to the base INSTANCE and resolves its target through
 * `this.findOne` — the instance's. Two different objects:
 *
 *     Investor.findOne.name    -> 'findOne'          (guarded, on the literal)
 *     Investor.deleteOne.name  -> 'bound deleteOne'  (unguarded, on the instance)
 *
 * So the same key that a read correctly refuses, a delete happily acts on.
 *
 * THE SHAPE, which is the one #1675 reproduced destructively for `Migration`:
 * a foreign row sharing the table and carrying a colliding key is deleted.
 * `Investor` shares `stakeholders` (#1626) and `SecurityAudit` shares `audit_logs` with
 * `Activity` (#1636) — and the retention sweep is the worse of the two, because
 * it iterates and deletes in a loop rather than acting on one caller-named key.
 *
 * The fix is two `setRowTypeGuard` registrations reusing each model's existing
 * read predicate, so the two sides cannot drift apart — #1675's stated reason
 * for making the predicate per-model rather than generic.
 */

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Stubs the TRANSPORT, not the model, so what is under test is the base class's
 * own write-path resolution. Mirrors `tests/security/writePathRowTypeGuard.test.js`
 * deliberately: a second private harness for the same mechanism is how two
 * tests for one behaviour drift apart.
 *
 * `_ensureInitialized` is stubbed because it reaches the network before any
 * read and 401s on the expired credential tracked by #1409 — without it none of
 * these paths is reachable at all.
 */
const withStubbedTransport = async (rows, fn) => {
  jest.resetModules();
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const base = require(path.join(REPO, 'models/base/ZeroDBModel'));

  const writes = [];
  const original = {};

  for (const method of ['queryTable', 'queryRows']) {
    if (typeof zerodb[method] === 'function') {
      original[method] = zerodb[method];
      zerodb[method] = async () => ({ rows: typeof rows === 'function' ? rows() : rows });
    }
  }
  for (const method of ['deleteRowById', 'deleteRows', 'updateRows', 'updateRowById']) {
    if (typeof zerodb[method] === 'function') {
      original[method] = zerodb[method];
      zerodb[method] = async (table, ...args) => {
        writes.push({ method, table, args });
        return { ok: true, updated: 1, deleted: 1 };
      };
    }
  }

  original._withRetry = zerodb._withRetry;
  zerodb._withRetry = async (f) => f();
  original.client = zerodb.client;
  original.projectId = zerodb.projectId;
  zerodb.projectId = zerodb.projectId || 'proj-test';
  zerodb.client = {
    put: async (url, body) => {
      writes.push({ method: 'client.put', table: 'rows', args: [String(url).split('/rows/')[1], body] });
      return { data: { ok: true } };
    },
    patch: async (url, body) => {
      writes.push({ method: 'client.patch', table: 'rows', args: [String(url).split('/rows/')[1], body] });
      return { data: { ok: true } };
    }
  };

  const realEnsure = base.ZeroDBModel.prototype._ensureInitialized;
  base.ZeroDBModel.prototype._ensureInitialized = async function stubEnsure() {
    this._initialized = true;
  };

  try {
    const result = await fn({ base, zerodb, writes });
    return { writes, result };
  } finally {
    base.ZeroDBModel.prototype._ensureInitialized = realEnsure;
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

/** A genuine investor row. Keyed by `investorId`, per isInvestorRow. */
const investorRow = () => ({
  investorId: 'INV-1',
  name: 'Real Investor',
  _type: 'investor',
  row_id: 'row-investor'
});

/**
 * A FOREIGN row sharing the shared `stakeholders` table and carrying a colliding
 * `investorId`. It has no `investorId` of its own in the row-type sense —
 * `isInvestorRow` keys on that field's PRESENCE, so the discriminator here is
 * a row that genuinely lacks it while still matching the inert wire filter.
 */
const foreignInvestorsTableRow = () => ({
  companyId: 'company_real_1',
  CompanyName: 'Real Co',
  row_id: 'row-foreign-investor'
});

/** A genuine security-audit row. Keyed by `eventId`, per isSecurityAuditRow. */
const securityAuditRow = (overrides = {}) => ({
  eventId: 'EVT-1',
  eventType: 'login_failure',
  timestamp: '2020-01-01T00:00:00.000Z',
  _type: 'security_audit',
  row_id: 'row-audit',
  ...overrides
});

/**
 * An ACTIVITY row in the shared `audit_logs` table (#1636). It carries
 * `activityId` and no `eventId`, which is exactly the disjointness #1636
 * established — so `isSecurityAuditRow` rejects it, and the retention sweep
 * must not delete it.
 */
const activityRowInAuditLogs = (overrides = {}) => ({
  activityId: 'activity_real_1',
  activityType: 'DocumentUpload',
  timestamp: '2020-01-01T00:00:00.000Z',
  row_id: 'row-activity',
  ...overrides
});

const deletedRowIds = (writes) => writes
  .filter((w) => w.method === 'deleteRowById')
  .map((w) => w.args[0]);

describe('#1675 remainder — Investor and SecurityAudit register a write guard', () => {
  describe('Investor.deleteByInvestorId — the reported destructive shape', () => {
    it('does NOT delete a foreign row in the shared investors table', async () => {
      const { writes } = await withStubbedTransport(
        [foreignInvestorsTableRow()],
        async () => {
          const Investor = require(path.join(REPO, 'models/Investor'));
          return Investor.deleteByInvestorId('INV-1');
        }
      );

      // The wire filter's `_type: 'investor'` term is inert, so the foreign row
      // reaches the write seam. Only the guard stops it.
      expect(deletedRowIds(writes)).not.toContain('row-foreign-investor');
      expect(writes).toHaveLength(0);
    });

    it('STILL deletes a genuine investor row', async () => {
      // The availability half. A write guard that refuses legitimate writes is
      // worse than the bug — #1675's own stated reason for making it opt-in.
      const { writes } = await withStubbedTransport(
        [investorRow()],
        async () => {
          const Investor = require(path.join(REPO, 'models/Investor'));
          return Investor.deleteByInvestorId('INV-1');
        }
      );

      expect(deletedRowIds(writes)).toContain('row-investor');
    });

    it('with BOTH rows present, deletes only the investor row', async () => {
      const { writes } = await withStubbedTransport(
        [foreignInvestorsTableRow(), investorRow()],
        async () => {
          const Investor = require(path.join(REPO, 'models/Investor'));
          return Investor.deleteByInvestorId('INV-1');
        }
      );

      const ids = deletedRowIds(writes);
      expect(ids).toContain('row-investor');
      expect(ids).not.toContain('row-foreign-investor');
    });
  });

  describe('SecurityAudit retention sweep', () => {
    /**
     * WHAT THE GUARD CAN AND CANNOT DO HERE — measured, and narrower than the
     * Investor case. Stated rather than asserted away, because an over-claiming
     * test here would be worse than no test.
     *
     * `deleteOlderThan` reads via `findAudits` (:181), which already applies
     * `onlySecurityAudits`. So the rows it ITERATES are always genuine audit
     * rows — an `Activity` row sharing `audit_logs` (#1636) cannot enter the
     * loop. I wrote an Activity-row test first and it passed BEFORE the fix,
     * which is what sent me to read `findAudits`.
     *
     * One step further in, `deleteOne({ eventId, _type: 'security_audit' })`
     * resolves through the unguarded instance `findOne`. But the guard cannot
     * discriminate that case either, and the reason is structural:
     *
     *     isSecurityAuditRow({ activityId: 'a1', eventId: 'EVT-1' })  -> true
     *     isSecurityAuditRow({ activityId: 'a1' })                    -> false
     *
     * A foreign row is only REACHABLE by `{ eventId: 'EVT-1' }` if it carries
     * that `eventId` — and if it carries it, the predicate accepts it. The
     * field used to resolve is the field used to discriminate, so there is no
     * gap between them for a guard to sit in.
     *
     * The registration is still correct and worth having: it covers
     * `deleteMany`/`updateMany` (unbounded by construction, per #1675) and any
     * future seam resolving on something other than `eventId`. What it does NOT
     * do is make this particular retention sweep safe against a colliding
     * `eventId` — that would need the sweep to delete by `row_id`, which is a
     * change to the sweep rather than a guard registration, and is out of scope
     * for #1675's remainder.
     *
     * So the tests below pin the AVAILABILITY half (the sweep still works) and
     * the unbounded seams, not a discrimination the predicate cannot perform.
     */
    it('STILL deletes genuine aged security-audit rows', async () => {
      // The availability half. A guard that refused legitimate deletes would
      // make the retention sweep silently stop working, and nothing reports
      // that — #1675's stated reason for making the guard opt-in.
      const { writes } = await withStubbedTransport(
        [securityAuditRow()],
        async () => {
          const SecurityAudit = require(path.join(REPO, 'models/SecurityAudit'));
          return SecurityAudit.deleteOlderThan(365);
        }
      );

      expect(deletedRowIds(writes)).toContain('row-audit');
    });

    it('leaves a row younger than the cutoff alone', async () => {
      const { writes } = await withStubbedTransport(
        [securityAuditRow({ timestamp: new Date().toISOString(), row_id: 'row-fresh' })],
        async () => {
          const SecurityAudit = require(path.join(REPO, 'models/SecurityAudit'));
          return SecurityAudit.deleteOlderThan(365);
        }
      );

      expect(deletedRowIds(writes)).not.toContain('row-fresh');
    });

    it('refuses an Activity row through the unbounded deleteMany seam', async () => {
      // Where the registration DOES bite: `deleteMany` resolves a SET and is
      // unbounded by construction, so a guard is the only thing standing
      // between it and every foreign row in the shared table.
      const { writes } = await withStubbedTransport(
        [activityRowInAuditLogs(), activityRowInAuditLogs({ activityId: 'a2', row_id: 'row-activity-2' })],
        async () => {
          const SecurityAudit = require(path.join(REPO, 'models/SecurityAudit'));
          return SecurityAudit.deleteMany({ timestamp: { $lt: '2099-01-01' } });
        }
      );

      const ids = deletedRowIds(writes);
      expect(ids).not.toContain('row-activity');
      expect(ids).not.toContain('row-activity-2');
    });

    it('still deletes genuine audit rows through deleteMany', async () => {
      const { writes } = await withStubbedTransport(
        [securityAuditRow(), activityRowInAuditLogs()],
        async () => {
          const SecurityAudit = require(path.join(REPO, 'models/SecurityAudit'));
          return SecurityAudit.deleteMany({ timestamp: { $lt: '2099-01-01' } });
        }
      );

      const ids = deletedRowIds(writes);
      expect(ids).toContain('row-audit');
      expect(ids).not.toContain('row-activity');
    });
  });

  describe('the guard reuses each model\'s existing READ predicate', () => {
    it('Investor keys on investorId presence, matching its read filter', async () => {
      // #1675 makes the predicate per-model specifically so the two sides
      // cannot drift. A row with an investorId is accepted even without
      // `_type`, because `_type` has never been a reliable discriminator here
      // (the wire filter carrying it is inert).
      const { writes } = await withStubbedTransport(
        [{ investorId: 'INV-1', name: 'No type stamp', row_id: 'row-no-type' }],
        async () => {
          const Investor = require(path.join(REPO, 'models/Investor'));
          return Investor.deleteByInvestorId('INV-1');
        }
      );

      expect(deletedRowIds(writes)).toContain('row-no-type');
    });

    it('SecurityAudit requires the _type stamp, matching its read filter', async () => {
      // Tightened after #2159: an `eventId` alone is not an audit row, because
      // an activity written from a request body can carry one. Every persisted
      // audit row is stamped by SecurityAudit.create, so an unstamped row is
      // never a genuine audit event (see models/SecurityAudit.js).
      const { writes } = await withStubbedTransport(
        [securityAuditRow({ _type: undefined, row_id: 'row-audit-no-type' })],
        async () => {
          const SecurityAudit = require(path.join(REPO, 'models/SecurityAudit'));
          return SecurityAudit.deleteOlderThan(365);
        }
      );

      expect(deletedRowIds(writes)).not.toContain('row-audit-no-type');
    });
  });
});
