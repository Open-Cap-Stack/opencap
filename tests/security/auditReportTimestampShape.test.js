'use strict';

/**
 * Issue #1979 defect 1 — `POST /api/v1/audit/report` 500s whenever the period
 * contains any entry.
 *
 * `services/documentAuditService.js:459` called `.toISOString()` on a
 * timestamp the store returns as a STRING:
 *
 *   const dateKey = entry.timestamp.toISOString().split('T')[0];
 *
 * `logAction` writes `timestamp: new Date()` (`:94`) through
 * `databaseAdapter.create`. `row_data` is serialised to JSON, so a `Date`
 * cannot survive the round trip — and `databaseAdapter.js:169-171` says so
 * outright, which is why IT writes its own timestamps as
 * `new Date().toISOString()`:
 *
 *   "ISO strings rather than Date objects: row_data is serialised to JSON,
 *    and the string form is what the existing comparisons are written against."
 *
 * So on a real read `entry.timestamp` is a string, `.toISOString()` is not a
 * function, and the TypeError propagates to
 * `documentAuditController.js:279-286` as a 500. An EMPTY period succeeds —
 * the endpoint worked exactly when there was nothing to report, which is the
 * worst possible failure distribution for a compliance surface.
 *
 * THE GIVEAWAY IS THREE LINES UP. The same `forEach` reads its other fields
 * defensively — `entry.actor?.userId?.toString() || 'unknown'` (`:440`) and
 * `entry.documentId?.toString() || 'unknown'` (`:455`). This one line was the
 * exception, which reads like it was written against a `Date`-shaped fixture
 * rather than a real row.
 *
 * WHY THE EXISTING SUITE PASSED ON A FALSE PREMISE
 *
 * `tests/unit/services/documentAuditService.test.js` mocks `databaseAdapter`
 * wholesale and its fixtures hand back `timestamp: new Date('2024-01-15')` — a
 * shape the real adapter never produces. It asserts `totalActions`,
 * `uniqueUsers`, `uniqueDocuments` and `highRiskActionsCount`, and
 * `grep -c dailyActivity` on it returns **0**. So the code and its tests shared
 * one wrong assumption and agreed with each other: the #1873/#1945 shape.
 *
 * This suite therefore feeds ISO STRINGS throughout, which is what the real
 * adapter returns. That is the whole point of it — a fixture that matches the
 * storage layer rather than the author's mental model.
 *
 * TWO THINGS VERIFIED BEFORE FIXING, so the change stays minimal:
 *
 * 1. Is `document_audit_trails` uniformly ISO, or MIXED? If mixed, the
 *    lexicographic `<`/`>` comparisons at `getDocumentActionStats:663-673`
 *    would be unsound too. Measured: `logAction` is the only live writer and
 *    goes through the adapter (JSON → string); `models/DocumentAuditTrail.js`
 *    writes `new Date().toISOString()` where it sets one, and has ZERO
 *    requires anywhere in services/, controllers/, models/, jobs/ or routes/,
 *    so it is dead and cannot be a second writer. The table is uniformly
 *    string, ISO-8601 sorts lexicographically, and those comparisons are
 *    SOUND. Deliberately not touched — coercing them would be churn on
 *    speculation, which is the assumption that produced this defect.
 *
 * 2. Does a malformed timestamp deserve a throw? No. Per #1189 nothing
 *    upstream validates the field, and one bad row should not 500 an entire
 *    compliance report. It lands in an 'unknown' bucket, which is visible in
 *    the output rather than silently dropped.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  count: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const DocumentAuditService = require('../../services/documentAuditService');

const COMPANY = 'c1';

/**
 * Audit entries as the REAL adapter returns them: `timestamp` is an ISO
 * STRING, because row_data is JSON and a Date cannot survive that.
 */
const ISO_ENTRIES = [
  {
    auditId: 'a1', documentId: 'doc-1', actionType: 'viewed',
    actor: { userId: 'u1', email: 'a@x.com' },
    timestamp: '2026-03-01T09:00:00.000Z',
    metadata: { companyId: COMPANY },
  },
  {
    auditId: 'a2', documentId: 'doc-1', actionType: 'downloaded',
    actor: { userId: 'u2', email: 'b@x.com' },
    timestamp: '2026-03-01T17:30:00.000Z',
    metadata: { companyId: COMPANY },
  },
  {
    auditId: 'a3', documentId: 'doc-2', actionType: 'deleted',
    actor: { userId: 'u1', email: 'a@x.com' },
    timestamp: '2026-03-02T11:00:00.000Z',
    metadata: { companyId: COMPANY },
  },
];

const generate = () => DocumentAuditService.generateAuditReport({
  companyId: COMPANY,
  startDate: new Date('2026-02-01T00:00:00.000Z'),
  endDate: new Date('2026-04-01T00:00:00.000Z'),
});

beforeEach(() => {
  jest.resetAllMocks();
  databaseAdapter.find.mockResolvedValue(ISO_ENTRIES);
  databaseAdapter.count.mockResolvedValue(ISO_ENTRIES.length);
});

describe('#1979 the premise — a Date cannot survive the store', () => {
  it('a Date round-tripped through JSON comes back as a string', () => {
    // The fact the fixtures in the existing suite contradict. Asserted here so
    // that if the storage layer ever changes, this suite is revisited rather
    // than silently passing for a different reason.
    const round = JSON.parse(JSON.stringify({ t: new Date('2026-03-01T09:00:00.000Z') }));
    expect(typeof round.t).toBe('string');
    expect(round.t).toBe('2026-03-01T09:00:00.000Z');
  });

  it('calling .toISOString() on that string throws', () => {
    const stored = '2026-03-01T09:00:00.000Z';
    expect(() => stored.toISOString()).toThrow(TypeError);
  });
});

describe('#1979 generateAuditReport does not throw on real stored timestamps', () => {
  it('returns a report instead of a TypeError', async () => {
    // Pre-fix this threw `entry.timestamp.toISOString is not a function`,
    // which the controller turned into a 500.
    await expect(generate()).resolves.toBeDefined();
  });

  it('buckets dailyActivity by calendar day — the field no test asserted', async () => {
    // `grep -c dailyActivity` on the existing suite returns 0, which is why
    // the defect survived. This is the assertion that was missing.
    const report = await generate();

    // The real shape: a date-sorted array of { date, actionCount }, not a map.
    // Checked against the implementation rather than assumed — my first
    // version of this asserted a map and failed, which is the right outcome
    // for a guess about a return shape.
    expect(report.dailyActivity).toEqual([
      { date: '2026-03-01', actionCount: 2 },
      { date: '2026-03-02', actionCount: 1 },
    ]);
  });

  it('still computes the summary fields the old suite did assert', async () => {
    // Anti-regression: the fix must not disturb what already worked, which is
    // the half the existing tests cover.
    const report = await generate();

    expect(report.summary.totalActions).toBe(3);
    expect(report.summary.uniqueUsers).toBe(2);
    expect(report.summary.uniqueDocuments).toBe(2);
    // 'deleted' is in the sensitive list.
    expect(report.summary.highRiskActionsCount).toBe(1);
  });

  it('an EMPTY period still succeeds, as it always did', async () => {
    // The pre-fix behaviour worth preserving: an empty period was the only
    // case that worked. It must keep working.
    databaseAdapter.find.mockResolvedValue([]);
    databaseAdapter.count.mockResolvedValue(0);

    const report = await generate();

    expect(report.summary.totalActions).toBe(0);
    expect(report.dailyActivity).toEqual([]);
  });
});

describe('#1979 a malformed timestamp degrades, it does not 500 the report', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty string', ''],
    ['garbage', 'not-a-date'],
    ['a number', 1234567890],
  ])('a %s timestamp lands in an unknown bucket without throwing', async (_label, bad) => {
    // Per #1189 nothing upstream validates this field, and one bad row must
    // not take down an entire compliance report. The bucket is VISIBLE in the
    // output rather than silently dropped, so an operator can see that some
    // entries could not be dated.
    databaseAdapter.find.mockResolvedValue([
      ISO_ENTRIES[0],
      { ...ISO_ENTRIES[1], timestamp: bad },
    ]);

    const report = await generate();

    expect(report.summary.totalActions).toBe(2);
    const byDate = Object.fromEntries(
      report.dailyActivity.map((d) => [d.date, d.actionCount])
    );
    expect(byDate['2026-03-01']).toBe(1);
    expect(byDate.unknown).toBe(1);
  });

  it('a Date object still works, so a mocked or in-process caller is unaffected', async () => {
    // Back-compatibility that is cheap to keep and avoids breaking any caller
    // that hands in a Date — including the existing unit suite's fixtures,
    // which this change deliberately does not need to rewrite to stay green.
    databaseAdapter.find.mockResolvedValue([
      { ...ISO_ENTRIES[0], timestamp: new Date('2026-03-01T09:00:00.000Z') },
    ]);

    const report = await generate();

    expect(report.dailyActivity).toEqual([{ date: '2026-03-01', actionCount: 1 }]);
  });
});
