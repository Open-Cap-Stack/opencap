'use strict';

/**
 * Issue #1910, piece B — the stakeholder transactions report matched zero rows
 * because of its PREDICATE, after #1924 (`9645224d`) fixed its TABLE.
 *
 * THE STATE #1924 LEFT, DELIBERATELY
 *
 * #1910 named two independent defects. #1924 fixed the second (the read went
 * to `audit_logs` while every writer writes `activities`) and left the first
 * explicitly open, with a test asserting it was still open so the suite could
 * not be misread as "the report works now":
 *
 *     const query = { stakeholderId, companyId };
 *
 * No write path has ever stored a `stakeholderId` on an activity row.
 * `models/Activity.js` declares exactly activityId, activityType, changesMade,
 * relatedObjects, timestamp, userInvolved, createdAt, updatedAt — and neither
 * writer sets a stakeholderId:
 *
 *   controllers/activityController.js   databaseAdapter.create('Activity', payload)
 *   services/bulkMessageService.js      databaseAdapter.create('Activity', activityData)
 *
 * So the query matched nothing for one reason instead of two, and the report
 * returned `transactions: []` for every stakeholder in production.
 *
 * THE MODELLING DECISION, WHICH IS THE ACTUAL CONTENT OF THIS FIX
 *
 * #1924 set out the two options and declined to pick, correctly, because
 * picking wrong produces a report that is POPULATED AND WRONG — worse than the
 * empty one. The options were:
 *
 *   (a) start writing `stakeholderId` onto activity rows, or
 *   (b) resolve via `userInvolved` / `relatedObjects`, which the schema does
 *       declare.
 *
 * (b) is taken. (a) is refused for two reasons, neither cosmetic:
 *
 *   1. #1305 records that a planted activity row is a FABRICATED AUDIT ENTRY.
 *      Introducing a new caller-influenced identity field onto an
 *      audit-adjacent record is exactly the hazard that issue is about.
 *   2. Neither writer HAS a stakeholder in scope. `activityController` has a
 *      request user; `bulkMessageService.generateAuditLog` has a `senderId`.
 *      Writing `stakeholderId` would mean inventing a lookup at both sites and
 *      backfilling every historical row, and until that backfill the report
 *      would still be empty for everything that has already happened.
 *
 * Option (b) reads the identity the writers ALREADY store, so it works on
 * rows that already exist, with no migration and no new write.
 *
 * WHAT "THE STAKEHOLDER'S IDENTITY" MEANS CONCRETELY
 *
 * `models/Stakeholder.js` declares `userId` as "Link to user account if
 * exists", and `models/Activity.js` already has the precedent finder:
 *
 *     findByUser(userId) -> find({ userInvolved: userId })
 *
 * The two writers spell it two ways on the row — the model's `log()` writes
 * `userInvolved`, `bulkMessageService` writes `userId` — so both are accepted.
 * A stakeholder is matched by its linked `userId` and by its own
 * `stakeholderId`, the latter because `relatedObjects` is the field the schema
 * provides for exactly this and a row may carry the stakeholder there.
 *
 * WHY THE MATCH IS CLIENT-SIDE RATHER THAN A WIDER FILTER
 *
 * ZeroDB cannot filter on an OR across fields, and it substring-matches
 * strings — so a server-side disjunction is not available and a single-field
 * filter would be both too narrow (one spelling) and too loose (substring).
 * The query therefore narrows on `companyId` (which every writer does set, and
 * which bounds the wire result to one tenant) and the identity match is applied
 * exactly, in-process.
 *
 * WHAT THIS SUITE REFUSES TO ASSERT
 *
 * Not "rows come back". That version passes by construction against whichever
 * fixture it was written for. The central cases instead build rows in the shape
 * the TWO REAL WRITERS produce — read out of their own payload assembly — and
 * require the report to find them, while a third stakeholder's rows and another
 * tenant's rows stay out.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

const path = require('path');
const fs = require('fs');

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(async () => []),
  findOne: jest.fn(async () => null),
  create: jest.fn(async (m, d) => d),
  count: jest.fn(async () => 0),
  aggregate: jest.fn(async () => []),
}));

jest.mock('../../models/Stakeholder', () => ({
  findOne: jest.fn(),
}));
jest.mock('../../models/StakeholderReport', () => ({
  create: jest.fn(async (r) => r),
  find: jest.fn(async () => []),
}));
jest.mock('../../models/EquityGrant', () => ({
  find: jest.fn(async () => []),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const Stakeholder = require('../../models/Stakeholder');
const service = require('../../services/stakeholderReportService');

// The report record wraps the rendered template: `reportRecord.data` holds
// `{ transactions, summary }` (renderTransactionsTemplate, :735-746). Read
// through one helper so a shape change fails in one place rather than twelve.
const txOf = (report) => report?.data?.transactions;
const summaryOf = (report) => report?.data?.summary;

const COMPANY = 'company-1910';
const OTHER_COMPANY = 'company-1910-other';

// The stakeholder under test, and its linked user account.
const SH_ID = 'stakeholder_7f3a';
const SH_USER = 'user-7f3a';

// A DIFFERENT stakeholder in the same company, to prove the match is per
// stakeholder and not "every activity in the company".
const OTHER_SH_USER = 'user-b921';

const stakeholderRow = (overrides = {}) => ({
  stakeholderId: SH_ID,
  companyId: COMPANY,
  name: 'Dana Reyes',
  email: 'dana@example.com',
  userId: SH_USER,
  ...overrides,
});

/**
 * An activity row in the shape `controllers/activityController.js` writes:
 * the model's declared fields, `userInvolved` carrying the identity.
 */
const activityByUserInvolved = (userInvolved, overrides = {}) => ({
  activityId: `ACT-${Math.random().toString(36).slice(2, 10)}`,
  activityType: 'StakeholderUpdate',
  userInvolved,
  changesMade: 'Updated vesting start date',
  relatedObjects: [],
  timestamp: '2026-06-01T12:00:00.000Z',
  companyId: COMPANY,
  ...overrides,
});

/**
 * An activity row in the shape `services/bulkMessageService.generateAuditLog`
 * writes: identity under `userId`, not `userInvolved`. Both spellings are real
 * and both must be found, which is why this suite carries two builders rather
 * than one.
 */
const activityByUserId = (userId, overrides = {}) => ({
  activityId: `ACT-BM-${Math.random().toString(36).slice(2, 10)}`,
  activityType: 'bulk_message_sent',
  userId,
  description: 'Bulk message "Q2 update" sent',
  timestamp: '2026-06-02T09:30:00.000Z',
  companyId: COMPANY,
  ...overrides,
});

/**
 * Serve these rows to whatever filter the service sends for 'Activity'.
 *
 * EVERY scalar term in the query is applied, exactly. That is the load-bearing
 * property of this double, and getting it wrong is how this suite nearly
 * passed before the fix: an earlier draft honoured only `companyId`, so the
 * unfixed `{ stakeholderId, companyId }` query — whose `stakeholderId` term no
 * row can satisfy — still returned every row in the company, and nine cases
 * went green against the bug they were written to catch.
 *
 * Matching the real adapter's semantics is also what makes the fix's own
 * reasoning testable: a term naming a field the rows do not carry must select
 * NOTHING, because that is exactly what it does in production.
 */
const serveActivities = (rows) => {
  databaseAdapter.find.mockImplementation(async (modelName, query = {}) => {
    if (modelName !== 'Activity') return [];
    return rows.filter((row) => Object.entries(query).every(([key, want]) => {
      if (want === undefined || want === null) return true;
      // Only scalar equality is modelled; the service sends nothing else here,
      // and inventing operator support would let a predicate pass against
      // semantics the adapter does not have.
      if (typeof want === 'object') return true;
      return row[key] === want;
    }));
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  Stakeholder.findOne.mockImplementation(async ({ stakeholderId }) =>
    (stakeholderId === SH_ID ? stakeholderRow() : null));
  databaseAdapter.find.mockImplementation(async () => []);
});

// ---------------------------------------------------------------------------
// The bug
// ---------------------------------------------------------------------------

describe('#1910 piece B — the transactions report finds the stakeholder\'s activity', () => {
  it('finds rows written with the identity under `userInvolved`', async () => {
    serveActivities([
      activityByUserInvolved(SH_USER, { changesMade: 'Grant issued' }),
      activityByUserInvolved(SH_USER, { changesMade: 'Address corrected' }),
    ]);

    const report = await service.generateTransactionsReport(SH_ID, COMPANY);

    expect(txOf(report)).toHaveLength(2);
    expect(txOf(report).map((t) => t.description).sort())
      .toEqual(['Address corrected', 'Grant issued']);
  });

  it('finds rows written with the identity under `userId`', async () => {
    // bulkMessageService's spelling. A fix that handled only `userInvolved`
    // would pass the case above and still miss every bulk-message audit row.
    serveActivities([activityByUserId(SH_USER)]);

    const report = await service.generateTransactionsReport(SH_ID, COMPANY);

    expect(txOf(report)).toHaveLength(1);
  });

  it('finds a row that names the stakeholder in `relatedObjects`', async () => {
    // The schema's own field for this, and the other half of #1924's stated
    // option (b).
    serveActivities([
      activityByUserInvolved('user-someone-else', { relatedObjects: [SH_ID] }),
    ]);

    const report = await service.generateTransactionsReport(SH_ID, COMPANY);

    expect(txOf(report)).toHaveLength(1);
  });

  it('reports the count in the summary, not just the array', async () => {
    serveActivities([
      activityByUserInvolved(SH_USER),
      activityByUserId(SH_USER),
    ]);

    const report = await service.generateTransactionsReport(SH_ID, COMPANY);

    expect(summaryOf(report).totalTransactions).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// The thing that makes a populated report trustworthy rather than merely
// non-empty. #1924's warning was that picking the predicate wrong yields a
// report that is POPULATED AND WRONG.
// ---------------------------------------------------------------------------

describe('#1910 piece B — the match is per stakeholder, not per company', () => {
  it('excludes another stakeholder\'s activity in the SAME company', async () => {
    serveActivities([
      activityByUserInvolved(SH_USER, { changesMade: 'mine' }),
      activityByUserInvolved(OTHER_SH_USER, { changesMade: 'not mine' }),
      activityByUserId(OTHER_SH_USER, { description: 'also not mine' }),
    ]);

    const report = await service.generateTransactionsReport(SH_ID, COMPANY);

    expect(txOf(report)).toHaveLength(1);
    expect(txOf(report)[0].description).toBe('mine');
  });

  it('is not satisfied by a SUBSTRING of the stakeholder\'s identity', async () => {
    // ZeroDB substring-matches strings, which is why the identity match is
    // applied exactly in-process rather than trusted from a filter. `user-7f3a`
    // must not be found by `user-7f3a9c`'s rows, nor the reverse.
    serveActivities([
      activityByUserInvolved(`${SH_USER}9c`, { changesMade: 'longer id' }),
      activityByUserInvolved(SH_USER.slice(0, 6), { changesMade: 'shorter id' }),
    ]);

    const report = await service.generateTransactionsReport(SH_ID, COMPANY);

    expect(txOf(report)).toEqual([]);
  });

  it('excludes an identical identity in ANOTHER company', async () => {
    // Tenancy is not weakened by widening the identity match.
    serveActivities([
      activityByUserInvolved(SH_USER, { companyId: OTHER_COMPANY, changesMade: 'other tenant' }),
      activityByUserInvolved(SH_USER, { changesMade: 'mine' }),
    ]);

    const report = await service.generateTransactionsReport(SH_ID, COMPANY);

    expect(txOf(report)).toHaveLength(1);
    expect(txOf(report)[0].description).toBe('mine');
  });

  it('a stakeholder with no linked userId matches only by its own id', async () => {
    // `Stakeholder.userId` is "link to a user account IF EXISTS". A stakeholder
    // without one must not fall back to matching every row whose identity field
    // is absent — that would hand one stakeholder the whole company's
    // unattributed activity.
    Stakeholder.findOne.mockResolvedValue(stakeholderRow({ userId: undefined }));
    serveActivities([
      activityByUserInvolved(OTHER_SH_USER, { changesMade: 'someone else' }),
      activityByUserInvolved(undefined, { changesMade: 'unattributed' }),
      activityByUserInvolved('x', { relatedObjects: [SH_ID], changesMade: 'mine by relation' }),
    ]);

    const report = await service.generateTransactionsReport(SH_ID, COMPANY);

    expect(txOf(report)).toHaveLength(1);
    expect(txOf(report)[0].description).toBe('mine by relation');
  });
});

// ---------------------------------------------------------------------------
// The date filter has to keep working on the rows that now actually arrive.
// Before this fix it filtered an always-empty list, so it was untested by
// construction.
// ---------------------------------------------------------------------------

describe('#1910 piece B — the date range now filters real rows', () => {
  it('honours startDate and endDate against the row timestamp', async () => {
    serveActivities([
      activityByUserInvolved(SH_USER, { timestamp: '2025-12-31T00:00:00.000Z', changesMade: 'before' }),
      activityByUserInvolved(SH_USER, { timestamp: '2026-06-15T00:00:00.000Z', changesMade: 'inside' }),
      activityByUserInvolved(SH_USER, { timestamp: '2027-01-02T00:00:00.000Z', changesMade: 'after' }),
    ]);

    const report = await service.generateTransactionsReport(SH_ID, COMPANY, {
      startDate: '2026-01-01', endDate: '2026-12-31',
    });

    expect(txOf(report).map((t) => t.description)).toEqual(['inside']);
  });

  it('the tax report, which scopes to one year, also sees them', async () => {
    serveActivities([
      activityByUserInvolved(SH_USER, { timestamp: '2026-03-01T00:00:00.000Z' }),
      activityByUserInvolved(SH_USER, { timestamp: '2025-03-01T00:00:00.000Z' }),
    ]);

    const report = await service.generateTaxReport(SH_ID, COMPANY, { taxYear: 2026 });

    // The second caller of aggregateTransactionData. A fix applied to only one
    // of the two would leave the tax report empty.
    expect(report.data.transactions).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Structural: the chosen option, pinned against the source rather than restated
// as a literal, so the reasoning cannot drift away from the code.
// ---------------------------------------------------------------------------

describe('#1910 piece B — option (b) was taken, and option (a) was not', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

  it('still does not write a stakeholderId onto an activity row', async () => {
    // #1924's assertion, KEPT. Resolving the predicate by reading the identity
    // the writers already store means option (a) stays un-taken — so this must
    // still hold after the fix, and if a later change starts writing the field
    // onto an audit-adjacent record, that is a #1305 question which should fail
    // here first.
    const declared = new Set(
      [...read('models/Activity.js').matchAll(/^\s{2,8}(\w+)\s*:\s*\{/gm)].map((m) => m[1])
    );
    expect(declared.has('stakeholderId')).toBe(false);

    for (const rel of ['controllers/activityController.js', 'services/bulkMessageService.js']) {
      const src = read(rel);
      const activityWrites = [...src.matchAll(/databaseAdapter\.create\(\s*'Activity'\s*,\s*(\w+)/g)]
        .map((m) => m[1]);
      expect(activityWrites.length).toBeGreaterThan(0);
      for (const payloadVar of activityWrites) {
        const assembly = new RegExp(`${payloadVar}\\s*=\\s*\\{[^}]*stakeholderId`, 's');
        expect(assembly.test(src)).toBe(false);
      }
    }
  });

  it('the reader no longer sends a stakeholderId the rows do not carry', async () => {
    // #1924's companion assertion was `expect(src).toMatch(/const query = \{ stakeholderId, companyId \}/)`,
    // which pinned the OPEN state. Its inverse is the fix.
    serveActivities([activityByUserInvolved(SH_USER)]);
    await service.generateTransactionsReport(SH_ID, COMPANY);

    const activityQueries = databaseAdapter.find.mock.calls
      .filter(([m]) => m === 'Activity')
      .map(([, q]) => q || {});

    expect(activityQueries.length).toBeGreaterThan(0);
    for (const q of activityQueries) {
      // The field no writer stores must not be a filter term — that IS the bug.
      expect(q).not.toHaveProperty('stakeholderId');
      // And the query must still be tenant-bounded on the wire, so widening the
      // identity match did not widen what is fetched.
      expect(q.companyId).toBe(COMPANY);
    }
  });

  it('matches on identity fields the Activity schema actually declares', async () => {
    // Guards against a future "fix" that reintroduces an undeclared field under
    // a new name. `userId` is accepted as a real WRITER spelling even though
    // the schema omits it (#1189: an undeclared field is still stored), so it
    // is named explicitly here rather than silently allowed.
    const declared = new Set(
      [...read('models/Activity.js').matchAll(/^\s{2,8}(\w+)\s*:\s*\{/gm)].map((m) => m[1])
    );
    expect(declared.has('userInvolved')).toBe(true);
    expect(declared.has('relatedObjects')).toBe(true);

    const writerSrc = read('services/bulkMessageService.js');
    expect(writerSrc).toMatch(/activityData\s*=\s*\{[\s\S]*?userId:/);
  });
});
