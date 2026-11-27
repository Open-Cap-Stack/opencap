'use strict';

/**
 * Issue #2075 — `Valuation409A.findCurrentValuation` delegated its
 * `effectiveDate` ordering to the storage layer, which compares dates as
 * STRINGS.
 *
 * `models/Valuation409A.js:694-698`:
 *
 *     const valuations = await this.find(
 *       { companyId, status: 'approved' },
 *       { sort: { effectiveDate: -1 } }      // <- lexicographic
 *     );
 *     return valuations.find(v => v.expirationDate && new Date(v.expirationDate) > now)
 *
 * Sibling of the fix in #2064 (#2062), which deliberately sorted in-process by
 * a parsed timestamp for this exact reason and was scoped to
 * services/stakeholderReportService.js — leaving this call site, with the same
 * field and the same risk, untouched.
 *
 * WHY STRING ORDERING IS WRONG HERE RATHER THAN MERELY INELEGANT
 *
 * Both query paths compare the raw value:
 *
 *   - remote: `ZeroDBModel.find` forwards `sort` to `zerodbService.queryTable`,
 *     which puts it on the wire for ZeroDB to order.
 *   - local:  `zerodbService._localQuery` sorts with bare `<` / `>` on
 *     `row_data[key]` (zerodbService.js:2637-2638), which for two strings is
 *     lexicographic.
 *
 * And `effectiveDate` genuinely can hold a non-ISO string. It is declared
 * `{ type: 'date' }` (Valuation409A.js:141), but a declared type is not
 * enforced at the ZeroDB layer (#1189), and `receiveDraft` stores the caller's
 * value verbatim:
 *
 *     Valuation409A.js:546-547   if (draftData.effectiveDate) {
 *                                  updateData.effectiveDate = draftData.effectiveDate;
 *
 * fed straight from `req.body` (valuation409AController.js:678). So the #2015
 * shape — 'March 15, 2026' — reaches the column, and 'M' (0x4D) sorts above
 * every ISO date's leading '2' (0x32).
 *
 * WHY IT SURVIVES THE EXPIRY FILTER, which is what makes it reachable rather
 * than self-correcting. `approveValuation` derives `expirationDate` from
 * `effectiveDate` via `new Date(...)` + `.toISOString()`
 * (Valuation409A.js:477-480), and 'March 15, 2026' parses fine — so the row
 * gets a VALID ISO expirationDate twelve months out and passes
 * `new Date(v.expirationDate) > now` unchanged. A verbose-dated valuation from
 * within the last year is therefore both unexpired and first in the
 * lexicographic order, so it is returned as "current" over a genuinely newer
 * ISO-dated one.
 *
 * MEASURED, with both rows unexpired and approved:
 *
 *     eff '2026-11-01'      FMV 3.00
 *     eff 'March 15, 2026'  FMV 0.25     <- older, but sorts first
 *
 *     lexicographic  -> 'March 15, 2026'  @ 0.25
 *     chronological  -> '2026-11-01'      @ 3.00     (12x understated)
 *
 * `fairMarketValue` from this method is the 409A strike-price basis. Four live
 * callers surface it: `getCurrentValuation` and `getCompanySummary` and the
 * `/valuations/latest` lookup in controllers/valuation409AController.js, and
 * `generateComprehensiveAuditReport` in services/valuationAuditService.js.
 * Routes walked in-process (every /api/v1 path 401s before routing, so a curl
 * status proves nothing about existence):
 *
 *     GET /api/v1/valuations/latest
 *     GET /api/v1/valuations/company/:companyId/current
 *     GET /api/v1/valuations/company/:companyId/summary
 *
 * ASSERTION STYLE. The method is exercised for real with only `find` stubbed,
 * so these pin the ORDERING DECISION rather than re-stating a comparator. The
 * `find` stub deliberately does NOT itself sort: it returns rows in a fixed
 * order and asserts on what the method picks, so a test cannot pass by having
 * the fixture pre-sorted the way the assertion wants.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const Valuation409A = require('../../models/Valuation409A');

const COMPANY = 'COMP-2075';
const YEAR = 365 * 24 * 60 * 60 * 1000;

/**
 * Build a row the way `approveValuation` would have left it: expirationDate
 * derived from effectiveDate by `new Date(...)` + `.toISOString()`, twelve
 * months on. Deriving rather than hard-coding is the point — it is what makes
 * a verbose-dated row survive the expiry filter, and hard-coding an ISO
 * expiration would quietly assume the thing under test.
 */
const approvedRow = (valuationId, effectiveDate, fairMarketValue) => {
  const expiration = new Date(effectiveDate);
  expiration.setFullYear(expiration.getFullYear() + 1);
  return {
    valuationId,
    companyId: COMPANY,
    status: 'approved',
    effectiveDate,
    expirationDate: expiration.toISOString(),
    fairMarketValue
  };
};

/** An ISO date `days` ago, for rows that must be unexpired right now. */
const isoDaysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 10);

let findSpy;
let lastOptions;

beforeEach(() => {
  lastOptions = undefined;
});

afterEach(() => {
  if (findSpy) findSpy.mockRestore();
  findSpy = undefined;
});

/**
 * Stub the data access only. Rows are returned in the order given, NOT sorted
 * here — any ordering the method ends up with is its own doing.
 */
const stubFind = (rows) => {
  findSpy = jest.spyOn(Valuation409A, 'find').mockImplementation(async (query, options) => {
    lastOptions = options;
    return rows;
  });
};

describe('#2075 findCurrentValuation must order effectiveDate chronologically, not lexicographically', () => {
  it('returns the chronologically newest valuation when a verbose date sorts above an ISO one', async () => {
    // THE DEFECT. 'March ...' begins with 'M' (0x4D), above every ISO date's
    // '2' (0x32), so a string sort puts the OLDER row first. Both rows are
    // approved and unexpired, so the expiry filter cannot be what decides.
    const verboseOlder = approvedRow('val-verbose-older', 'March 15, 2026', 0.25);
    const isoNewer = approvedRow('val-iso-newer', isoDaysAgo(20), 3.0);

    // Deliberately fed verbose-first, i.e. in the order the broken
    // lexicographic sort would have produced.
    stubFind([verboseOlder, isoNewer]);

    const current = await Valuation409A.findCurrentValuation(COMPANY);

    expect(current).not.toBeNull();
    expect(current.valuationId).toBe('val-iso-newer');
    expect(current.fairMarketValue).toBe(3.0);
  });

  it('still returns the newest when the rows arrive in the opposite order', async () => {
    // The mirror of the case above. A method that simply took `rows[0]` would
    // pass one of these two and fail the other, so the pair together rule out
    // "it happened to work because the fixture was already in order".
    const verboseOlder = approvedRow('val-verbose-older', 'March 15, 2026', 0.25);
    const isoNewer = approvedRow('val-iso-newer', isoDaysAgo(20), 3.0);

    stubFind([isoNewer, verboseOlder]);

    const current = await Valuation409A.findCurrentValuation(COMPANY);

    expect(current.valuationId).toBe('val-iso-newer');
  });

  it('orders two ISO dates correctly, so the fix does not regress the ordinary case', async () => {
    // Lexicographic and chronological agree for well-formed ISO dates, which
    // is why this defect stayed invisible. Pinned so a future edit cannot
    // break the common path while fixing the exotic one.
    const older = approvedRow('val-older', isoDaysAgo(300), 1.0);
    const newer = approvedRow('val-newer', isoDaysAgo(10), 4.0);

    stubFind([older, newer]);

    const current = await Valuation409A.findCurrentValuation(COMPANY);

    expect(current.valuationId).toBe('val-newer');
  });

  it('does not delegate effectiveDate ordering to the storage layer', async () => {
    // The mechanism, not just the outcome. Passing
    // `{ sort: { effectiveDate: -1 } }` hands ordering to ZeroDB remotely and
    // to `_localQuery`'s bare `<`/`>` locally — both string comparisons. If a
    // later edit reintroduces that option the behavioural cases above might
    // still pass against a conveniently-ordered fixture; this one cannot.
    stubFind([approvedRow('val-a', isoDaysAgo(5), 1.0)]);

    await Valuation409A.findCurrentValuation(COMPANY);

    const sort = lastOptions && lastOptions.sort;
    expect(sort === undefined || sort.effectiveDate === undefined).toBe(true);
  });

  it('sorts a valuation with an unparseable effectiveDate LAST, never as the latest', async () => {
    // A row whose date cannot be read must not be able to capture the
    // headline price. #2064 chose an explicit -Infinity sentinel rather than
    // letting NaN into the comparator; same reasoning applies here, and this
    // is the case that distinguishes the two.
    const unparseable = approvedRow('val-garbage', isoDaysAgo(5), 0.01);
    unparseable.effectiveDate = 'not a date at all';
    // approvedRow would have derived an Invalid Date expiration from that, so
    // give it a real one — the point is the SORT, not the expiry filter.
    unparseable.expirationDate = new Date(Date.now() + YEAR).toISOString();

    const good = approvedRow('val-good', isoDaysAgo(100), 2.0);

    stubFind([unparseable, good]);

    const current = await Valuation409A.findCurrentValuation(COMPANY);

    expect(current.valuationId).toBe('val-good');
    expect(current.fairMarketValue).toBe(2.0);
  });

  it('sorts a valuation with NO effectiveDate last, rather than treating absence as newest', async () => {
    const noDate = approvedRow('val-undated', isoDaysAgo(5), 0.02);
    delete noDate.effectiveDate;
    noDate.expirationDate = new Date(Date.now() + YEAR).toISOString();

    const good = approvedRow('val-good', isoDaysAgo(100), 2.0);

    stubFind([noDate, good]);

    const current = await Valuation409A.findCurrentValuation(COMPANY);

    expect(current.valuationId).toBe('val-good');
  });

  it('still honours the expiry filter: an expired newer valuation does not win', async () => {
    // The ordering change must not swallow the method's other rule. A row
    // that is newest but already expired is not "current".
    const expiredNewest = approvedRow('val-expired-newest', isoDaysAgo(400), 9.0);
    const liveOlder = approvedRow('val-live-older', isoDaysAgo(100), 2.0);

    // Sanity: the fixture really does describe expired vs live.
    expect(new Date(expiredNewest.expirationDate) < new Date()).toBe(true);
    expect(new Date(liveOlder.expirationDate) > new Date()).toBe(true);

    stubFind([expiredNewest, liveOlder]);

    const current = await Valuation409A.findCurrentValuation(COMPANY);

    expect(current.valuationId).toBe('val-live-older');
  });

  it('returns null when every approved valuation has expired', async () => {
    const expired = approvedRow('val-expired', isoDaysAgo(500), 1.0);
    stubFind([expired]);

    const current = await Valuation409A.findCurrentValuation(COMPANY);

    expect(current).toBeNull();
  });

  it('returns null for a company with no approved valuations', async () => {
    stubFind([]);

    const current = await Valuation409A.findCurrentValuation(COMPANY);

    expect(current).toBeNull();
  });

  it('still filters to the requested company and to approved status', async () => {
    // The sort change must not disturb the query. Asserted because moving the
    // ordering out of the options object means touching that call.
    stubFind([]);

    await Valuation409A.findCurrentValuation(COMPANY);

    expect(findSpy).toHaveBeenCalledTimes(1);
    const query = findSpy.mock.calls[0][0];
    expect(query.companyId).toBe(COMPANY);
    expect(query.status).toBe('approved');
  });
});

describe('#2075 the premise: the storage layer really does compare these dates as strings', () => {
  it('ANTI-VACUITY: a lexicographic sort of the fixture picks the WRONG row', () => {
    // If this ever stops holding — because 'March 15, 2026' no longer sorts
    // above an ISO date, say — the cases above would pass against the bug and
    // prove nothing. This is the guard on the guard, mirroring the
    // anti-vacuity case in tests/security/spvNestedNumericFields.test.js.
    //
    // Replicates zerodbService._localQuery's comparator (zerodbService.js:2629)
    // rather than describing it.
    const rows = [
      approvedRow('val-iso-newer', isoDaysAgo(20), 3.0),
      approvedRow('val-verbose-older', 'March 15, 2026', 0.25)
    ];

    const lexicographic = [...rows].sort((a, b) => {
      const av = a.effectiveDate;
      const bv = b.effectiveDate;
      if (av < bv) return 1; // dir === -1
      if (av > bv) return -1;
      return 0;
    });

    expect(lexicographic[0].valuationId).toBe('val-verbose-older');

    // And the verbose row is genuinely OLDER, so picking it is wrong rather
    // than a different-but-defensible answer.
    const verboseTime = new Date('March 15, 2026').getTime();
    const isoTime = new Date(isoDaysAgo(20)).getTime();
    expect(Number.isFinite(verboseTime)).toBe(true);
    expect(verboseTime).toBeLessThan(isoTime);
  });
});
