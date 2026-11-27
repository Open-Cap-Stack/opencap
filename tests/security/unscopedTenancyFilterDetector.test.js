'use strict';

/**
 * Issue #1033 — a tenancy leak with no greppable signature.
 *
 *     JSON.stringify({ companyId: undefined })   // => '{}'
 *
 * So `databaseAdapter.find(MODEL, { companyId })` with an undefined `companyId`
 * sends a filter carrying NO constraint and matches every tenant's rows. The
 * call site reads as correctly scoped — there is no guard clause, no fallback
 * literal, nothing for a reviewer or a grep to catch. That is why #1030's
 * inventory of the `if (companyId) query.companyId = companyId` variant is a
 * floor rather than a ceiling, and why #1028's handler survived three separate
 * passes over the same file (#988 fixed one function, #1030 fixed another,
 * #1033 found the third).
 *
 * WHAT THIS CHANGE IS, AND WHAT IT DELIBERATELY IS NOT
 *
 * It is the choke-point mitigation the issue proposes, at the measurement
 * stage it asks for — NOT the open-ended per-call-site audit, and NOT yet a
 * hard refusal.
 *
 * The issue is explicit that making the adapter throw "needs care — some
 * callers may legitimately rely on undefined-means-unfiltered — so it should be
 * measured first by logging how often it happens before being made fatal."
 * That caution is right: a platform-wide read by `super_admin` is a real,
 * intended case, so throwing unmeasured would convert a confidentiality bug
 * into an availability one.
 *
 * So the adapter now DETECTS and RECORDS, naming the table and the key, which
 * turns the audit a static grep cannot perform into a runtime inventory.
 *
 * WHY THE DETECTOR IS NARROW
 *
 * Three scoping decisions, each with a test below, because a detector that
 * fires on everything gets switched off:
 *
 *   - Only TENANCY keys (#970's alias list). An undefined `status` widens a
 *     query within one tenant: a correctness bug, not a cross-tenant leak.
 *   - Only when the key is PRESENT with an absent value. A filter that never
 *     mentions a company is an explicit unscoped read — a decision made
 *     elsewhere, and not this detector's business to second-guess.
 *   - `null` and `''` count too. `{ companyId: null }` serialises as
 *     `'{"companyId":null}'` rather than evaporating, so it does not match
 *     every tenant the same way — but it is equally a scope the caller failed
 *     to resolve, and it is the #1146 shape, so it earns the same visibility.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const databaseAdapter = require('../../services/databaseAdapter');
const { COMPANY_ID_ALIASES } = require('../../middleware/companyScope');

/** Did the detector fire for this (table, filter) pair? */
const fires = (tableName, filter) => {
  const before = databaseAdapter._unscopedTenancyFilterCount || 0;
  databaseAdapter._warnOnEvaporatingTenancyFilter(tableName, filter);
  return (databaseAdapter._unscopedTenancyFilterCount || 0) > before;
};

let warnSpy;
beforeEach(() => {
  databaseAdapter._unscopedTenancyFilterCount = 0;
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warnSpy.mockRestore());

// ---------------------------------------------------------------------------
// The shape the issue reports
// ---------------------------------------------------------------------------

describe('#1033 an evaporating tenancy filter is detected', () => {
  test('the exact reported case: companyId undefined', () => {
    // Pin the premise first, so this suite documents WHY rather than just that.
    expect(JSON.stringify({ companyId: undefined })).toBe('{}');

    expect(fires('EmailTracking', { companyId: undefined })).toBe(true);
  });

  test('the warning names the table and the key, so logs are an inventory', () => {
    databaseAdapter._warnOnEvaporatingTenancyFilter('EmailTracking', { companyId: undefined });

    const msg = warnSpy.mock.calls[0][0];
    expect(msg).toContain('#1033');
    expect(msg).toContain('EmailTracking');
    expect(msg).toContain('companyId');
    // The operator needs to know which of the two situations this is.
    expect(msg).toMatch(/intentionally platform-wide|failed to resolve/);
  });

  test('every #970 tenancy alias is covered, not just companyId', () => {
    // #970 found these spellings in production data. A detector that only knew
    // `companyId` would miss the rows that leak hardest.
    for (const alias of COMPANY_ID_ALIASES) {
      expect(fires('DataRoom', { [alias]: undefined })).toBe(true);
    }
  });

  test('the ZeroDB-native snake_case spelling is covered', () => {
    // The adapter also sees raw snake_case filters that never pass through the
    // middleware layer, so `company_id` is included explicitly.
    expect(fires('rlhf_feedback', { company_id: undefined })).toBe(true);
  });

  test('null and empty-string scopes are flagged too', () => {
    // These do not evaporate — `{"companyId":null}` is sent as-is — but they are
    // equally an unresolved scope, and are the #1146 shape.
    expect(fires('EmailTracking', { companyId: null })).toBe(true);
    expect(fires('EmailTracking', { companyId: '' })).toBe(true);
  });

  test('a filter with other constraints is still flagged', () => {
    // The other keys bound the query but not by TENANT — every company's
    // 'sent' emails is still a cross-tenant read.
    expect(fires('EmailTracking', { companyId: undefined, status: 'sent' })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// What must stay quiet — a noisy detector gets switched off
// ---------------------------------------------------------------------------

describe('#1033 the detector does not cry wolf', () => {
  test('a properly scoped filter is silent', () => {
    expect(fires('EmailTracking', { companyId: 'COMP-1' })).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('an explicit unscoped read is silent', () => {
    // No company key at all is a deliberate platform-wide query, decided
    // elsewhere. Flagging it would fire on every legitimate super_admin read
    // and bury the real signal.
    expect(fires('EmailTracking', { status: 'sent' })).toBe(false);
    expect(fires('EmailTracking', {})).toBe(false);
  });

  test('an undefined NON-tenancy key is silent', () => {
    // Widens a query within one tenant — a correctness bug, not a leak, and
    // not what this detector is for.
    expect(fires('EmailTracking', { companyId: 'COMP-1', status: undefined })).toBe(false);
  });

  test('a falsy-but-valid scope is silent', () => {
    // A company id of `0` or `'0'` is a real value. Testing truthiness rather
    // than nullishness here would have been the #1146 bug all over again.
    expect(fires('EmailTracking', { companyId: 0 })).toBe(false);
    expect(fires('EmailTracking', { companyId: '0' })).toBe(false);
    expect(fires('EmailTracking', { companyId: false })).toBe(false);
  });

  test('non-object filters do not throw', () => {
    for (const bad of [undefined, null, 'string', 42, [], [{ companyId: undefined }]]) {
      expect(() => databaseAdapter._warnOnEvaporatingTenancyFilter('X', bad)).not.toThrow();
    }
  });

  test('at most one warning per query', () => {
    // A filter carrying two absent aliases is one finding, not two.
    databaseAdapter._warnOnEvaporatingTenancyFilter('DataRoom', {
      companyId: undefined, ownerCompany: undefined,
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(databaseAdapter._unscopedTenancyFilterCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// It is wired into the real read path, not just callable
// ---------------------------------------------------------------------------

describe('#1033 the detector is reached by an actual adapter read', () => {
  const zerodbService = require('../../services/zerodbService');

  beforeEach(() => {
    databaseAdapter._unscopedTenancyFilterCount = 0;
    // The adapter is initialised lazily; short-circuit it for this test.
    jest.spyOn(databaseAdapter, '_ensureInitialized').mockResolvedValue(undefined);
    zerodbService.queryTable = jest.fn(async () => ({ data: [] }));
  });

  test('find() with an undefined companyId trips it', async () => {
    // The point of putting this at the choke point: no call site had to change,
    // and every existing read is covered.
    await databaseAdapter.find('EmailTracking', { companyId: undefined });

    expect(databaseAdapter._unscopedTenancyFilterCount).toBe(1);
    // And the query still ran — detection must not alter behaviour at this
    // stage, only observe it.
    expect(zerodbService.queryTable).toHaveBeenCalled();
  });

  test('findOne() with an undefined companyId trips it', async () => {
    await databaseAdapter.findOne('EmailTracking', { companyId: undefined });

    expect(databaseAdapter._unscopedTenancyFilterCount).toBe(1);
  });

  test('a correctly scoped find() does not trip it', async () => {
    await databaseAdapter.find('EmailTracking', { companyId: 'COMP-1' });

    expect(databaseAdapter._unscopedTenancyFilterCount).toBe(0);
  });

  test('detection is observation only — results are unchanged', async () => {
    zerodbService.queryTable = jest.fn(async () => ({
      data: [{ row_id: 'r1', row_data: { companyId: 'COMP-X', subject: 'hi' } }],
    }));

    const rows = await databaseAdapter.find('EmailTracking', { companyId: undefined });

    // Still returns what it always did. Changing the result here would be the
    // unmeasured hard-fail this stage deliberately avoids.
    expect(rows).toHaveLength(1);
    expect(rows[0].subject).toBe('hi');
    expect(databaseAdapter._unscopedTenancyFilterCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// count() is the read entry point that does NOT go through _findInZeroDB
// ---------------------------------------------------------------------------

/**
 * The detector was installed in `_findInZeroDB`, which `find`, `findOne`,
 * `findById` and `aggregate`'s `$match` stage all funnel through — so one call
 * covered four entry points and the suite above proves it.
 *
 * `count` does not. It calls `_countInZeroDB`, a sibling that builds its own
 * `queryTable({ filter, countOnly: true })` request and never touches
 * `_findInZeroDB`. So `count(MODEL, { companyId })` with an undefined
 * `companyId` sends `'{}'` on the wire exactly like `find` did, counts every
 * tenant's rows, and is INVISIBLE to the #1033 runtime inventory the detector
 * exists to build.
 *
 * WHY THIS IS NOT A COSMETIC HOLE IN THE INVENTORY
 *
 * The real callers of this precise shape are the subscription and billing
 * quota reads:
 *
 *   services/billingService.js:212     count('User', { companyId })
 *   services/subscriptionService.js:544 count(modelMap[limitType], { companyId })
 *   controllers/bulkMessageController.js:558 count('BulkMessage', { companyId })
 *
 * An unscoped count there does not leak row CONTENT, so it reads as the mild
 * end of the family — but it inflates a tenant's measured usage to the
 * platform-wide total, which is how a tenant gets told they are at their plan
 * limit on the strength of everybody else's rows. A wrong number that gates an
 * action is not a lesser bug than a wrong list; it is a harder one to notice,
 * because there is no row to trace back to the wrong tenant.
 *
 * And because `count` is the one entry point the detector misses, an operator
 * reading the #1033 logs to decide whether hard refusal is now safe (the second
 * step the issue asks for, gated on this measurement) would be reading an
 * inventory with a known blind spot while believing it complete. That is the
 * specific failure this closes.
 */
describe('#1033 count() reaches the detector too', () => {
  const zerodbService = require('../../services/zerodbService');

  beforeEach(() => {
    databaseAdapter._unscopedTenancyFilterCount = 0;
    jest.spyOn(databaseAdapter, '_ensureInitialized').mockResolvedValue(undefined);
    zerodbService.queryTable = jest.fn(async () => ({ total: 7, data: [] }));
  });

  test('count() with an undefined companyId trips it', async () => {
    // The premise, pinned here as well as above, because this is the path that
    // was missed: the key evaporates identically regardless of countOnly.
    expect(JSON.stringify({ companyId: undefined })).toBe('{}');

    await databaseAdapter.count('User', { companyId: undefined });

    expect(databaseAdapter._unscopedTenancyFilterCount).toBe(1);
  });

  test('the count warning names the resolved TABLE, so the inventory stays usable', async () => {
    await databaseAdapter.count('User', { companyId: undefined });

    const msg = warnSpy.mock.calls.find((c) => String(c[0]).includes('#1033'))[0];
    // The detector is given the name AFTER `_modelToTableName`, so the log says
    // `users`, not `User`. Pinned deliberately rather than loosened: an
    // operator assembling the #1033 inventory is grouping by what went on the
    // wire, and the find path reports the same resolved name — a divergence
    // between the two paths would split one table across two log identities.
    expect(msg).toContain('users');
    expect(msg).toContain('companyId');
  });

  test('a correctly scoped count() does not trip it', async () => {
    await databaseAdapter.count('User', { companyId: 'COMP-1' });

    expect(databaseAdapter._unscopedTenancyFilterCount).toBe(0);
  });

  test('a count() that names no company at all does not trip it', async () => {
    // Same scoping decision as the find path: an explicitly unscoped read is a
    // decision made elsewhere, not a failure to resolve one.
    await databaseAdapter.count('Invoice', {});

    expect(databaseAdapter._unscopedTenancyFilterCount).toBe(0);
  });

  test('detection is observation only — the count is unchanged', async () => {
    const n = await databaseAdapter.count('User', { companyId: undefined });

    // Still answers what it always did. This stage observes; it does not refuse.
    expect(n).toBe(7);
    expect(zerodbService.queryTable).toHaveBeenCalled();
    expect(databaseAdapter._unscopedTenancyFilterCount).toBe(1);
  });

  test('the #970 tenancy aliases are covered on the count path as well', async () => {
    // The detector shares one key list across both paths, so this guards
    // against a future divergence where count is given its own narrower list.
    for (const alias of COMPANY_ID_ALIASES) {
      databaseAdapter._unscopedTenancyFilterCount = 0;
      await databaseAdapter.count('Payment', { [alias]: undefined });
      expect(databaseAdapter._unscopedTenancyFilterCount).toBe(1);
    }
  });
});
