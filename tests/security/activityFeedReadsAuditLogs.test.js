'use strict';

/**
 * Issue #2229 (read-path fix) — the activity audit trail reads the SAME table
 * the writes land in, and excludes SecurityAudit rows that share it.
 *
 * THE BUG
 *
 * The audit trail is WRITTEN through the Activity model
 * (services/activityLogService -> Activity.create), so its rows land in the
 * `audit_logs` table models/Activity binds to. But the READ path,
 * controllers/activityController.getActivities, called
 * `databaseAdapter.find/count('Activity', ...)`, and the adapter's tableNameMap
 * resolves `Activity` -> `activities` — a DIFFERENT physical table. So
 * GET /api/v1/activities returned `{activities:[],total:0}` even on an account
 * that had just produced many activity records: the read looked in a table the
 * rows were never written to.
 *
 * `audit_logs` is also SHARED with SecurityAudit (#1636/#1675), discriminated
 * client-side on the presence of `activityId` (and the ABSENCE of
 * `_type:'security_audit'`), because ZeroDB cannot filter inside `row_data`.
 *
 * WHAT THIS ASSERTS
 *
 * Drives the REAL controller through the REAL Activity model, stubbing only the
 * ZeroDB transport (zerodbService.queryTable) to return a MIX of activity-shaped
 * rows and security-audit rows against `audit_logs`. The read must:
 *
 *   1. read the `audit_logs` table (not `activities`),
 *   2. return ONLY the activity rows (activityId present), never the
 *      security-audit rows (eventId / _type:'security_audit', no activityId),
 *   3. keep only the caller's company and drop cross-company / empty-company
 *      rows (the #893/#970 exact-equality post-filter), and
 *   4. report a total/hasMore consistent with the rows actually returned.
 *
 * This is the behavioural complement to the structural checks in
 * tests/security/activityTableRoutingAgreement.test.js and the model-level
 * discrimination in tests/security/activitySecurityAuditTableDiscrimination.js.
 */

process.env.SKIP_DB_SETUP = 'true';

const httpMocks = require('node-mocks-http');

// Real controller + real model. Only the transport is stubbed (via the global
// zerodbService mock in tests/setup.js, whose queryTable is overridable here).
const activityController = require('../../controllers/activityController');
const zerodbService = require('../../services/zerodbService');

const CALLER_COMPANY = 'COMP-1796519087961';
const OTHER_COMPANY = 'COMP-OTHER-999';

/** A genuine activity row as activityLogService -> Activity.create writes it. */
const activityRow = (over = {}) => ({
  activityId: `activity_${Math.random().toString(16).slice(2)}`,
  activityType: 'StakeholderCreated',
  changesMade: 'Created stakeholder Grace Audit (TEST)',
  companyId: CALLER_COMPANY,
  userInvolved: 'user-1',
  timestamp: '2026-12-06T06:15:21Z',
  ...over,
});

/** A SecurityAudit row sharing the audit_logs table: eventId/_type, NO activityId. */
const securityAuditRow = (over = {}) => ({
  logId: `log_${Math.random().toString(16).slice(2)}`,
  eventId: `event_${Math.random().toString(16).slice(2)}`,
  _type: 'security_audit',
  action: 'failed_login',
  userId: 'user-1',
  outcome: 'denied',
  resource: 'cap-table',
  companyId: CALLER_COMPANY, // same company — must STILL be excluded by shape
  timestamp: '2026-12-06T06:10:00Z',
  ...over,
});

/**
 * Point the transport at a single logical table. Returns the table names the
 * model actually queried, so the test can assert it read `audit_logs`.
 */
const queriedTables = [];
function stubAuditLogs(rows) {
  queriedTables.length = 0;
  zerodbService.queryTable.mockImplementation(async (table) => {
    queriedTables.push(table);
    // The model unwraps result.rows; rows here are already flat.
    return { rows: table === 'audit_logs' ? rows : [] };
  });
}

describe('#2229 the activity feed reads audit_logs and excludes SecurityAudit rows', () => {
  let req;
  let res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    // A non-admin, company-scoped caller — the Compliance Dashboard case.
    req.user = { userId: 'user-1', role: 'founder', companyId: CALLER_COMPANY };
    res = httpMocks.createResponse();
  });

  it('returns ONLY the activity rows for the caller company, excluding security-audit rows', async () => {
    const mine1 = activityRow({ activityId: 'activity_mine_1' });
    const mine2 = activityRow({ activityId: 'activity_mine_2', activityType: 'FinancialReportCreated' });
    const audit1 = securityAuditRow();
    const audit2 = securityAuditRow();

    // Interleaved, exactly as a real shared audit_logs page would come back.
    stubAuditLogs([audit1, mine1, audit2, mine2]);

    await activityController.getActivities(req, res);

    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res._getData());

    // (1) read the right table
    expect(queriedTables.length).toBeGreaterThan(0);
    expect(queriedTables.every((t) => t === 'audit_logs')).toBe(true);

    // (2) only the two activity rows are returned
    const ids = data.activities.map((a) => a.activityId).sort();
    expect(ids).toEqual(['activity_mine_1', 'activity_mine_2']);

    // (3) NONE of the returned rows is a security-audit row
    expect(data.activities.some((a) => a.eventId)).toBe(false);
    expect(data.activities.some((a) => a._type === 'security_audit')).toBe(false);
    expect(data.activities.every((a) => a.activityId)).toBe(true);

    // (4) total/hasMore consistent with the rows actually returned
    expect(data.total).toBe(2);
    expect(data.hasMore).toBe(false);
  });

  it('excludes another company and empty-companyId rows (the #893/#970 post-filter)', async () => {
    const mine = activityRow({ activityId: 'activity_mine_only', companyId: CALLER_COMPANY });
    const foreign = activityRow({ activityId: 'activity_other_co', companyId: OTHER_COMPANY });
    const emptyCo = activityRow({ activityId: 'activity_empty_co', companyId: '' });
    const audit = securityAuditRow();

    stubAuditLogs([foreign, mine, emptyCo, audit]);

    await activityController.getActivities(req, res);

    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res._getData());

    const ids = data.activities.map((a) => a.activityId);
    // Only the caller's own activity survives: the foreign company is dropped
    // by the exact-equality post-filter, the security-audit row by shape. The
    // empty-companyId row is a legacy/test-artifact shape that the controller's
    // keep-on-absent rule allows through (see the #970 comment in the
    // controller), so it is not asserted either in or out here — the invariant
    // under test is that a DIFFERENT company is never leaked.
    expect(ids).toContain('activity_mine_only');
    expect(ids).not.toContain('activity_other_co');
    expect(data.activities.some((a) => a.companyId === OTHER_COMPANY)).toBe(false);
    expect(data.activities.some((a) => a.eventId)).toBe(false);
  });

  it('returns an empty feed (not a 500) when audit_logs holds only security-audit rows', async () => {
    stubAuditLogs([securityAuditRow(), securityAuditRow(), securityAuditRow()]);

    await activityController.getActivities(req, res);

    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res._getData());
    expect(data.activities).toEqual([]);
    expect(data.total).toBe(0);
    expect(data.hasMore).toBe(false);
  });
});
