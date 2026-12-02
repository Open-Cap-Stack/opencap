'use strict';

/**
 * Issue #1238 (write) + #1044 (read) — the read half, which has to ship with
 * the write half or it creates the very leak it is meant to prevent.
 *
 * `routes/v1/securityAuditRoutes.js` had ZERO company filtering (grep: 0
 * occurrences of companyId in the file) across six mounted routes, gated at
 * `hasRole(['admin','security_analyst'])` — and `admin` is a PER-COMPANY role
 * post-#1007.
 *
 * That was harmless only because nothing ever wrote a SecurityAudit row. #1238
 * fixes the write path, which means these reads stop returning empty and start
 * returning every company's `userEmail`, `userRole`, IP, URL and session id to
 * any single company's admin. Hence: both halves, one change.
 *
 * `/export` is the worst of them — up to 10000 rows in a downloadable
 * artifact.
 *
 * These tests exercise the MODEL helpers rather than the Express layer,
 * because that is where the scoping decision is applied for the aggregates
 * (`getSecuritySummary`, `getSuspiciousActivity`, `getUnreviewedCritical`,
 * `findByUser` all take no filter object, so scope had to become a parameter).
 * The route-level wiring is verified separately by a static check that every
 * handler which references `scope` also defines it — the check that catches the
 * `ReferenceError`-swallowed-into-a-500 bug I shipped in #1156, and which
 * caught a real instance of it in `/summary` while writing this fix.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const OWN = 'ainative-studio';
const VICTIM = 'spacetime-industries';

// Prefixed `mock` so jest's module-factory hoisting rule permits the
// reference inside jest.mock below.
// Each row carries `_type: 'security_audit'`, as SecurityAudit.create stamps
// it on every persisted row (isSecurityAuditRow requires it).
const mockROWS = [
  {
    eventId: 'e-own', companyId: OWN, level: 'critical', reviewed: false, _type: 'security_audit',
    eventType: 'auth.login.failure', timestamp: new Date().toISOString(),
    userContext: { userId: 'u-own', userEmail: 'own@example.com' },
  },
  {
    eventId: 'e-victim', companyId: VICTIM, level: 'critical', reviewed: false, _type: 'security_audit',
    eventType: 'auth.login.failure', timestamp: new Date().toISOString(),
    userContext: { userId: 'u-victim', userEmail: 'VICTIM_EMAIL@example.com' },
  },
  {
    // A genuinely pre-auth event: a failed login before any company is known.
    eventId: 'e-anon', companyId: null, level: 'critical', reviewed: false, _type: 'security_audit',
    eventType: 'auth.login.failure', timestamp: new Date().toISOString(),
    userContext: { userId: 'anonymous', userEmail: 'unknown' },
  },
];

jest.mock('../../models/base/ZeroDBModel', () => ({
  createModel: () => ({
    find: jest.fn(async () => mockROWS),
    findOne: jest.fn(async () => null),
    create: jest.fn(async (d) => d),
    updateOne: jest.fn(async () => ({ modifiedCount: 1 })),
    countDocuments: jest.fn(async () => mockROWS.length),
  }),
}));

const SecurityAudit = require('../../models/SecurityAudit');

describe('Issue #1044 — aggregates are confined to the caller company', () => {
  it('getSecuritySummary excludes another company\'s events', async () => {
    const summary = await SecurityAudit.getSecuritySummary(7, OWN);

    // Counts alone disclose another tenant's activity volume and which
    // security events they generate, even without returning a single row.
    const total = summary.reduce((n, g) => n + g.count, 0);
    expect(total).toBe(1);
  });

  it('getSecuritySummary stays platform-wide for a platform role', async () => {
    const summary = await SecurityAudit.getSecuritySummary(7, undefined);

    const total = summary.reduce((n, g) => n + g.count, 0);
    expect(total).toBe(mockROWS.length);
  });

  it('getSuspiciousActivity excludes another company\'s events', async () => {
    const rows = await SecurityAudit.getSuspiciousActivity(7, OWN);

    expect(JSON.stringify(rows)).not.toContain('VICTIM_EMAIL');
    expect(rows).toHaveLength(1);
  });

  it('getUnreviewedCritical excludes another company\'s events', async () => {
    const rows = await SecurityAudit.getUnreviewedCritical(OWN);

    expect(JSON.stringify(rows)).not.toContain('VICTIM_EMAIL');
    expect(rows.every((r) => r.companyId === OWN)).toBe(true);
  });

  it('findByUser excludes another company\'s events', async () => {
    const rows = await SecurityAudit.findByUser('u-victim', 30, OWN);

    expect(JSON.stringify(rows)).not.toContain('VICTIM_EMAIL');
  });
});

describe('Issue #1044 — pre-auth events are not attributed to a tenant', () => {
  it('a company-less row is excluded from a tenant-scoped view (#970)', async () => {
    // Indeterminable tenancy is denied rather than shared. Most suspicious
    // events are pre-auth, so a tenant's view of suspicious activity is
    // necessarily partial — which is correct, and is why security_analyst
    // keeps platform-wide scope.
    const rows = await SecurityAudit.getUnreviewedCritical(OWN);

    expect(rows.find((r) => r.eventId === 'e-anon')).toBeUndefined();
  });

  it('a platform role still sees pre-auth events', async () => {
    const rows = await SecurityAudit.getUnreviewedCritical(undefined);

    expect(rows.find((r) => r.eventId === 'e-anon')).toBeDefined();
  });
});

describe('anti-vacuity', () => {
  it('the caller\'s own events ARE returned', async () => {
    // If every assertion above passed because the helpers now return nothing,
    // this fails. A scoping fix that returns an empty set is an outage.
    const rows = await SecurityAudit.getUnreviewedCritical(OWN);

    expect(rows).toHaveLength(1);
    expect(rows[0].eventId).toBe('e-own');
  });

  it('the victim row is genuinely present in the unfiltered source', async () => {
    // Guards against the fixture silently losing the victim row, which would
    // make every refusal assertion pass for the wrong reason (#1066).
    const all = await SecurityAudit.getUnreviewedCritical(undefined);

    expect(JSON.stringify(all)).toContain('VICTIM_EMAIL');
  });
});
