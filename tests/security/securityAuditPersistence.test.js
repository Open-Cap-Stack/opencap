'use strict';

/**
 * Issue #1238 — the SecurityAudit model is never written to, so the entire
 * security audit trail is either ephemeral or permanently empty.
 *
 * VERIFIED, NOT TAKEN ON TRUST
 *
 * - No `SecurityAudit.create`/insert exists anywhere in production code.
 *   `models/SecurityAudit.js` is referenced only by its own definition, a
 *   table-creation script, and READ calls (`routes/v1/securityAuditRoutes.js`,
 *   `controllers/analyticsController.js:109,335`).
 * - `middleware/securityAuditLogger.js` — which is genuinely mounted
 *   (`app.js:183`) and does capture the events — writes only to files, and in
 *   production to `/tmp/opencap-logs` (`:50-55`), which is wiped on every
 *   container restart.
 * - The two taxonomies match EXACTLY: all 17 `SECURITY_EVENTS` values are
 *   present in the model's `EVENT_TYPES` enum, and the four severity levels
 *   match too. These systems were designed to connect and never were.
 *
 * WHY THE OBVIOUS FIX WOULD HAVE BEEN A SECURITY REGRESSION
 *
 * `routes/v1/securityAuditRoutes.js` is mounted, gated at
 * `hasRole(['admin','security_analyst'])` — `admin` being a PER-COMPANY role
 * post-#1007 — and contains **zero** company filtering (grep: 0 occurrences of
 * companyId). Each log entry carries `userEmail`, `userRole`, IP, URL and
 * session id.
 *
 * So simply wiring the write path would have converted a permanently-empty
 * table into a live cross-tenant leak of every company's user emails and
 * access patterns. That is the inverse of the usual failure: the reads are
 * unscoped today and harmless only because the table is empty.
 *
 * The model also has NO companyId field at all (#1188 bucket 3), while
 * `analyticsController` already queries `SecurityAudit.find({ companyId })` —
 * a filter that can never match anything.
 *
 * So this fix does both halves, because either alone is wrong:
 *   1. capture companyId on write, so rows are attributable;
 *   2. scope the reads, so a per-company admin sees only their own.
 *
 * A THIRD BUG FOUND WHILE READING, NOT IN THE REPORT
 *
 * `createLogEntry` reads `req.user?.id` (`:100`). No `req.user` assignment in
 * `middleware/authMiddleware.js` ever sets `id` — all four sites set `userId`
 * and `_id` (`:193`, `:218`, `:240`) — so EVERY security event ever logged has
 * recorded `userId: 'anonymous'`, including for fully authenticated users.
 * The audit trail could not attribute an action to a person even where it did
 * survive.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/SecurityAudit', () => ({
  create: jest.fn(),
  find: jest.fn(),
}));

const SecurityAudit = require('../../models/SecurityAudit');
const { SecurityAuditLogger, SECURITY_EVENTS, SECURITY_LEVELS } = require('../../middleware/securityAuditLogger');

const OWN = 'ainative-studio';

const mkReq = (over = {}) => ({
  ip: '203.0.113.9',
  method: 'POST',
  originalUrl: '/api/v1/auth/login',
  headers: {},
  get: () => 'jest-agent',
  user: { userId: 'u-1', _id: 'u-1', email: 'person@example.com', role: 'founder', companyId: OWN },
  ...over,
});

let logger;

beforeEach(() => {
  jest.clearAllMocks();
  SecurityAudit.create.mockResolvedValue({ eventId: 'evt-1' });
  logger = new SecurityAuditLogger();
});

describe('Issue #1238 — security events reach durable storage', () => {
  it('logSecurityEvent persists to the SecurityAudit model', async () => {
    // The whole point of the issue: before this, the only output was a file
    // under /tmp that a redeploy erases.
    logger.logSecurityEvent(
      SECURITY_EVENTS.AUTH_LOGIN_FAILURE,
      SECURITY_LEVELS.HIGH,
      { reason: 'bad password' },
      mkReq()
    );
    await new Promise((r) => setImmediate(r));

    expect(SecurityAudit.create).toHaveBeenCalled();
  });

  it('logAuditEvent persists too', async () => {
    logger.logAuditEvent(SECURITY_EVENTS.DATA_EXPORT_REQUEST || SECURITY_EVENTS.EXPORT_REQUEST, { scope: 'cap-table' }, mkReq());
    await new Promise((r) => setImmediate(r));

    expect(SecurityAudit.create).toHaveBeenCalled();
  });

  it('the persisted row satisfies the model\'s required fields', async () => {
    // eventId, eventType, level, timestamp, requestContext.ip and details are
    // all required:true in securityAuditSchema. A row missing any of them
    // would be rejected at write time, which would look exactly like the
    // silent no-op this issue is about.
    logger.logSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_SUCCESS, SECURITY_LEVELS.LOW, { ok: true }, mkReq());
    await new Promise((r) => setImmediate(r));

    const [row] = SecurityAudit.create.mock.calls[0];
    expect(row.eventId).toBeTruthy();
    expect(row.eventType).toBe('auth.login.success');
    expect(row.level).toBe('low');
    expect(row.timestamp).toBeTruthy();
    expect(row.requestContext.ip).toBe('203.0.113.9');
    expect(row.details).toEqual({ ok: true });
  });

  it('eventType stays inside the model enum', async () => {
    // The model enum and the logger's taxonomy agree today; this pins that so
    // a new SECURITY_EVENTS entry cannot silently start failing validation.
    for (const eventType of Object.values(SECURITY_EVENTS)) {
      SecurityAudit.create.mockClear();
      logger.logSecurityEvent(eventType, SECURITY_LEVELS.LOW, {}, mkReq());
      await new Promise((r) => setImmediate(r));

      const [row] = SecurityAudit.create.mock.calls[0];
      expect(row.eventType).toBe(eventType);
    }
  });
});

describe('Issue #1238 — rows are attributable to a company', () => {
  it('captures the caller\'s companyId', async () => {
    // Without this the rows are untenanted (#1188 bucket 3), no company-scoped
    // read can ever return them, and analyticsController's existing
    // SecurityAudit.find({ companyId }) stays a filter that matches nothing.
    logger.logSecurityEvent(SECURITY_EVENTS.DATA_ACCESS, SECURITY_LEVELS.LOW, {}, mkReq());
    await new Promise((r) => setImmediate(r));

    const [row] = SecurityAudit.create.mock.calls[0];
    expect(row.companyId).toBe(OWN);
  });

  it('records null rather than a guess when there is no company', async () => {
    // Pre-auth events (a failed login) genuinely have no company. null is
    // honest and keeps them out of every tenant's view, which is the right
    // default for an unauthenticated event.
    logger.logSecurityEvent(
      SECURITY_EVENTS.AUTH_LOGIN_FAILURE,
      SECURITY_LEVELS.HIGH,
      {},
      mkReq({ user: undefined })
    );
    await new Promise((r) => setImmediate(r));

    const [row] = SecurityAudit.create.mock.calls[0];
    expect(row.companyId).toBeNull();
  });
});

describe('Issue #1238 — the actor is recorded, not "anonymous"', () => {
  it('records the real userId for an authenticated request', async () => {
    // createLogEntry read req.user?.id, and no req.user assignment in
    // authMiddleware ever sets `id` — only userId and _id. So every event ever
    // logged recorded 'anonymous', even for authenticated users.
    logger.logSecurityEvent(SECURITY_EVENTS.ADMIN_ACTION, SECURITY_LEVELS.HIGH, {}, mkReq());
    await new Promise((r) => setImmediate(r));

    const [row] = SecurityAudit.create.mock.calls[0];
    expect(row.userContext.userId).toBe('u-1');
    expect(row.userContext.userId).not.toBe('anonymous');
    expect(row.userContext.userEmail).toBe('person@example.com');
  });

  it('still records anonymous when there genuinely is no user', async () => {
    logger.logSecurityEvent(SECURITY_EVENTS.AUTH_LOGIN_FAILURE, SECURITY_LEVELS.HIGH, {}, mkReq({ user: undefined }));
    await new Promise((r) => setImmediate(r));

    const [row] = SecurityAudit.create.mock.calls[0];
    expect(row.userContext.userId).toBe('anonymous');
  });
});

describe('Issue #1238 — logging must never break the request it is auditing', () => {
  it('a database failure does not throw out of logSecurityEvent', async () => {
    // An audit write that can take down a login is worse than a missing audit
    // row. Persistence is best-effort and additive to the existing output.
    SecurityAudit.create.mockRejectedValue(new Error('zerodb unavailable'));

    expect(() => logger.logSecurityEvent(
      SECURITY_EVENTS.AUTH_LOGIN_SUCCESS, SECURITY_LEVELS.LOW, {}, mkReq()
    )).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });

  it('a malformed request object does not throw either', async () => {
    expect(() => logger.logSecurityEvent(
      SECURITY_EVENTS.DATA_ACCESS, SECURITY_LEVELS.LOW, {}, { headers: {}, get: () => undefined }
    )).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });
});

describe('anti-vacuity', () => {
  it('the suite is not passing because create is never called', async () => {
    logger.logSecurityEvent(SECURITY_EVENTS.DATA_ACCESS, SECURITY_LEVELS.LOW, { a: 1 }, mkReq());
    await new Promise((r) => setImmediate(r));

    expect(SecurityAudit.create).toHaveBeenCalledTimes(1);
  });

  it('a critical event is persisted once, not duplicated by the audit-log branch', async () => {
    // logSecurityEvent already writes CRITICAL events to both files. The DB
    // write must not double up, or the trail inflates its own event counts and
    // getSecuritySummary reports twice the real number.
    logger.logSecurityEvent(SECURITY_EVENTS.SUSPICIOUS_ACTIVITY, SECURITY_LEVELS.CRITICAL, {}, mkReq());
    await new Promise((r) => setImmediate(r));

    expect(SecurityAudit.create).toHaveBeenCalledTimes(1);
  });
});
