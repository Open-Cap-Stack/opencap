'use strict';

/**
 * Issue #1889, model-level half. See
 * `tests/security/emailAndReportCounterCoercion.test.js` for the full
 * reasoning — this file exists only because of a HARNESS constraint, not a
 * conceptual split, and that constraint is worth recording.
 *
 * WHY THIS IS A SEPARATE FILE
 *
 * `models/EmailTracking.js` and `models/CustomReport.js` do their I/O through
 * `baseModel.find.call(baseModel, …)` / `baseModel.updateOne.call(baseModel, …)`
 * — the object `createModel()` returned — NOT through the `find`/`updateOne`
 * they re-export at the bottom of the file. Those exports are
 * `baseModel.X.bind(baseModel)` snapshots, so `jest.spyOn(Model, 'find')`
 * replaces the export and the internal call sails straight past it.
 *
 * That is a genuine trap and it fails in the WORST direction: the spy is never
 * called, so the handler runs against the real base model, and the test fails
 * with a TypeError deep inside the assertion rather than "your mock did not
 * fire". I hit exactly that and spent a cycle on it, so: the only seam that
 * works for these two models is mocking `createModel` itself, which has to
 * happen at module scope and therefore cannot coexist in one file with the
 * service tests that need the real `databaseAdapter` shape.
 *
 * The house pattern for this is `tests/security/equityPlanParticipantRace.test.js`
 * and `tests/security/securityAuditReadScope.test.js`; this follows it rather
 * than inventing a fourth approach.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

// Prefixed `mock` because jest hoists `jest.mock` factories above every const
// in the file, and only `mock*` names may be referenced inside one. The house
// pattern (equityPlanParticipantRace.test.js) reaches for `global.__x` for the
// same reason; the prefix is the smaller of the two.
//
// A PROXY rather than an enumerated method list, and this is not laziness.
// Both models bind EVERY base method at module load
// (`findOneAndDelete: baseModel.findOneAndDelete.bind(baseModel)`, …), so a
// mock that omits one throws "Cannot read properties of undefined (reading
// 'bind')" at require time — which jest reports as `Tests: 0 total`, i.e. as a
// suite that ran nothing, not as a suite that failed to load. That reads at a
// glance exactly like a clean pass, which is the trap CLAUDE.md names. A proxy
// makes the mock total by construction, so adding a method to the base model
// tomorrow cannot silently zero this suite.
const mockStore = {};
const mockFor = (name) => {
  if (!mockStore[name]) mockStore[name] = jest.fn();
  return mockStore[name];
};

jest.mock('../../models/base/ZeroDBModel', () => ({
  createModel: () => new Proxy({}, {
    get: (_t, prop) => {
      if (typeof prop !== 'string') return undefined;
      return (...args) => mockFor(prop)(...args);
    },
    // `bind` is looked up ON each method, not on the model, so the trap above
    // is about the methods existing — but `has` is answered too in case
    // anything probes with `in`.
    has: () => true,
  }),
}));

const EmailTracking = require('../../models/EmailTracking');
const CustomReport = require('../../models/CustomReport');

beforeEach(() => {
  for (const fn of Object.values(mockStore)) fn.mockReset();
});

// ---------------------------------------------------------------------------
// B2 — getDeliveryStats
// ---------------------------------------------------------------------------

describe('#1889 getDeliveryStats sums per-status counters as numbers', () => {
  it('groups by status with real totals, not concatenations', async () => {
    // Two rows share a status so the accumulator runs more than once. Note a
    // single row per bucket would ALSO have exposed the bug — `0 + '3'` is
    // already the string `'03'` — but two makes the compounding visible and
    // matches how the stats are actually used.
    mockFor('find').mockResolvedValue([
      { status: 'opened', openCount: '3', clickCount: '1', createdAt: '2026-01-01' },
      { status: 'opened', openCount: '4', clickCount: '2', createdAt: '2026-01-02' },
      { status: 'bounced', openCount: '0', clickCount: '0', createdAt: '2026-01-03' },
    ]);

    const stats = await EmailTracking.getDeliveryStats('c1');
    const opened = stats.find((s) => s._id === 'opened');
    const bounced = stats.find((s) => s._id === 'bounced');

    expect(opened.count).toBe(2);
    expect(opened.totalOpens).toBe(7);
    expect(opened.totalClicks).toBe(3);
    // The measured pre-fix value, named so the defect is legible.
    expect(opened.totalOpens).not.toBe('034');

    // A genuinely-zero bucket must stay 0 and be a NUMBER, not '00'.
    expect(bounced.totalOpens).toBe(0);
    expect(typeof bounced.totalOpens).toBe('number');
  });

  it('absent, null and non-numeric counters contribute 0, never NaN', async () => {
    // #1189: nothing upstream rejects a malformed field. A single NaN here
    // would propagate through the whole bucket silently.
    mockFor('find').mockResolvedValue([
      { status: 'sent', openCount: undefined, clickCount: null, createdAt: '2026-01-01' },
      { status: 'sent', openCount: 'garbage', clickCount: '', createdAt: '2026-01-02' },
      { status: 'sent', openCount: '5', clickCount: '2', createdAt: '2026-01-03' },
    ]);

    const stats = await EmailTracking.getDeliveryStats('c1');
    const sent = stats.find((s) => s._id === 'sent');

    expect(sent.totalOpens).toBe(5);
    expect(sent.totalClicks).toBe(2);
    expect(Number.isNaN(sent.totalOpens)).toBe(false);
  });

  it('an empty company yields an empty list, not a bucket of NaN', async () => {
    mockFor('find').mockResolvedValue([]);

    const stats = await EmailTracking.getDeliveryStats('c1');

    expect(stats).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The already-safe sites, pinned so nobody "fixes" them
// ---------------------------------------------------------------------------

describe('#1889 getEngagementScore was already safe and must stay unchanged', () => {
  it('scores STRING counters correctly, because * and Math.min coerce', () => {
    // status delivered (+1) + Math.min('3',5) opens (+3) + '1' click * 2 (+2)
    const score = EmailTracking.getEngagementScore({
      status: 'delivered', openCount: '3', clickCount: '1',
    });

    expect(score).toBe(6);
    expect(typeof score).toBe('number');
  });

  it('caps opens at 5 even for a large string count', () => {
    const score = EmailTracking.getEngagementScore({
      status: 'opened', openCount: '99', clickCount: '0',
    });

    // 1 (status) + 5 (capped) + 0 = 6. If `Math.min` were removed in a
    // misguided "coercion sweep" this would be 100.
    expect(score).toBe(6);
  });

  it('isEngaged reads string counters correctly, because > coerces', () => {
    // '>' coerces a numeric string, so '3' > 0 is true and '0' > 0 is false.
    // Both correct, and the reason these comparisons were deliberately left
    // alone rather than wrapped.
    expect(EmailTracking.isEngaged({ openCount: '3', clickCount: '0' })).toBe(true);
    expect(EmailTracking.isEngaged({ openCount: '0', clickCount: '0' })).toBe(false);
    expect(EmailTracking.isEngaged({ openCount: '0', clickCount: '2' })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// A2 — recordExecution
// ---------------------------------------------------------------------------

describe('#1889 CustomReport.recordExecution increments relatively', () => {
  it('sends $inc, carrying NO absolute executionCount at all', async () => {
    // The strongest available assertion, and stronger than checking the
    // arithmetic: the update must not carry a computed count — not the right
    // number and not the wrong one. $inc is correct twice over, because the
    // adapter coerces it (#972) AND it is relative to current state, so it
    // retries under contention (#1573). A merely-coerced read-modify-write
    // would still lose a concurrent increment and report success to both
    // callers.
    mockFor('findOne').mockResolvedValue({
      row_id: 'r1', reportId: 'RPT-1', executionCount: '7',
    });
    mockFor('updateOne').mockResolvedValue({ modifiedCount: 1 });

    await CustomReport.recordExecution('RPT-1');

    const [filter, update] = mockFor('updateOne').mock.calls[0];
    expect(filter).toEqual({ reportId: 'RPT-1' });
    expect(update.$inc).toEqual({ executionCount: 1 });
    expect(update.executionCount).toBeUndefined();
    expect(update.$set?.executionCount).toBeUndefined();
    // The pre-fix concatenation of '7' + 1.
    //
    // Issue #1387: scanned WITHOUT `$set.lastExecutedAt`. That field is the
    // real wall clock, and a timestamp contains "71" often enough to fail
    // this assertion on its own — observed in a full run as
    // `"lastExecutedAt":"2026-12-02T21:12:21.171Z"`, with a correct $inc.
    const { lastExecutedAt, ...restOfSet } = update.$set || {};
    expect(lastExecutedAt).toBeTruthy();
    expect(JSON.stringify({ ...update, $set: restOfSet })).not.toContain('71');
  });

  it('still records lastExecutedAt alongside the increment', async () => {
    mockFor('findOne').mockResolvedValue({ row_id: 'r1', reportId: 'RPT-1' });
    mockFor('updateOne').mockResolvedValue({ modifiedCount: 1 });

    await CustomReport.recordExecution('RPT-1');

    const [, update] = mockFor('updateOne').mock.calls[0];
    expect(update.$set.lastExecutedAt).toBeTruthy();
  });

  it('still returns null for a report that does not exist', async () => {
    // The pre-read was kept ONLY as the existence check that decides between
    // an update and null — the increment no longer depends on the value it
    // returns, which is the point. Pin that it still does that job.
    mockFor('findOne').mockResolvedValue(null);

    const result = await CustomReport.recordExecution('RPT-missing');

    expect(result).toBeNull();
    expect(mockFor('updateOne')).not.toHaveBeenCalled();
  });
});
