'use strict';

/**
 * Issue #2095 — `Valuation409A.getCompanyValuationHistory` still delegated its
 * `effectiveDate` ordering to the storage layer, which compares that value as
 * a STRING.
 *
 * `models/Valuation409A.js:833`:
 *
 *     const valuations = await this.find({ companyId }, { sort: { effectiveDate: -1 } });
 *
 * The sibling of this in the SAME FILE, `findCurrentValuation`, was fixed by
 * #2075/#2081. That fix was scoped to the one method — the same way #2064 was
 * scoped to `stakeholderReportService.js` and left this file for #2075 — so
 * this call site survived with the identical root cause.
 *
 * WHY THE ORDERING IS WRONG. Both query paths compare the raw value:
 *
 *   remote — `ZeroDBModel.find` forwards `sort` to `zerodbService.queryTable`,
 *            which puts it on the wire for ZeroDB to order.
 *   local  — `zerodbService._localQuery` sorts with bare `<` / `>` on
 *            `row_data[key]` (zerodbService.js:2631-2638).
 *
 * and `effectiveDate` genuinely can hold a non-ISO string: it is declared
 * `{ type: 'date' }` (Valuation409A.js:141), but a declared type is not
 * enforced at the ZeroDB layer (#1189), and `receiveDraft` (:546) stores the
 * caller's value verbatim from `req.body` (valuation409AController.js:678). So
 * 'March 15, 2026' reaches the column, and 'M' (0x4D) sorts above every ISO
 * date's leading '2' (0x32) regardless of actual chronology.
 *
 * SEVERITY, deliberately not inflated. This method feeds the /valuations
 * page's history / audit-trail list (#1216), i.e. the DISPLAY ORDER of a list.
 * It does not select a single authoritative figure, so unlike
 * #2062/#2015/#2075 it does not misprice a strike price or a dollar amount.
 * Low/moderate: a UI ordering defect with a financial-correctness root cause,
 * fixed because the cause is identical and sat unfixed next to the method just
 * repaired for it.
 *
 * ALSO COVERED HERE: the one OTHER sort in this file, `findByCompany`'s
 * `{ sort: { createdAt: -1 } }` at :686, is CORRECT and must stay. `createdAt`
 * is written only by `ZeroDBModel._addTimestamps`, which always uses
 * `new Date().toISOString()`, and this model never accepts a caller-supplied
 * `createdAt` — so lexicographic ordering of those values IS chronological.
 * Pinned below so a later sweep for this pattern does not "fix" a correct line
 * into an in-process sort it does not need.
 *
 * ASSERTION STYLE. The method runs for real with only `find` stubbed, and the
 * stub deliberately does NOT sort: it returns rows in a fixed order and the
 * assertions are on what the method produces, so no case can pass by having
 * the fixture pre-ordered the way the assertion wants.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const Valuation409A = require('../../models/Valuation409A');

const COMPANY = 'COMP-2095';

const valuationRow = (valuationId, effectiveDate, fairMarketValue, status = 'approved') => ({
  valuationId,
  companyId: COMPANY,
  status,
  effectiveDate,
  expirationDate: '2027-01-01T00:00:00.000Z',
  fairMarketValue,
  createdAt: '2026-01-01T00:00:00.000Z',
});

let findSpy;
let lastOptions;

afterEach(() => {
  if (findSpy) findSpy.mockRestore();
  findSpy = undefined;
});

/** Stub the data access only; rows come back in the given order, unsorted. */
const stubFind = (rows) => {
  lastOptions = undefined;
  findSpy = jest.spyOn(Valuation409A, 'find').mockImplementation(async (query, options) => {
    lastOptions = options;
    return rows;
  });
};

describe('#2095 getCompanyValuationHistory must order effectiveDate chronologically', () => {
  it('puts the chronologically newest first when a verbose date sorts above an ISO one', async () => {
    // THE DEFECT. 'March 15, 2026' begins with 'M', above every ISO date's
    // '2', so a string sort puts the OLDER row first.
    const verboseOlder = valuationRow('val-verbose-older', 'March 15, 2026', 0.25);
    const isoNewer = valuationRow('val-iso-newer', '2026-11-01', 3.0);

    // Fed verbose-first, i.e. in the order the broken sort produced.
    stubFind([verboseOlder, isoNewer]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history.map((h) => h.valuationId)).toEqual([
      'val-iso-newer',
      'val-verbose-older',
    ]);
  });

  it('produces the same order when the rows arrive reversed', async () => {
    // The mirror case. A method that simply preserved input order would pass
    // one of this pair and fail the other, so together they rule out "it
    // happened to work because the fixture was already in order".
    const verboseOlder = valuationRow('val-verbose-older', 'March 15, 2026', 0.25);
    const isoNewer = valuationRow('val-iso-newer', '2026-11-01', 3.0);

    stubFind([isoNewer, verboseOlder]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history.map((h) => h.valuationId)).toEqual([
      'val-iso-newer',
      'val-verbose-older',
    ]);
  });

  it('orders plain ISO dates correctly, so the ordinary case does not regress', async () => {
    // Lexicographic and chronological agree for well-formed ISO dates, which
    // is why this defect stayed invisible. Pinned so a fix for the exotic case
    // cannot break the common one.
    stubFind([
      valuationRow('val-oldest', '2024-01-15', 0.5),
      valuationRow('val-newest', '2026-06-01', 4.0),
      valuationRow('val-middle', '2025-03-10', 2.0),
    ]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history.map((h) => h.valuationId)).toEqual([
      'val-newest',
      'val-middle',
      'val-oldest',
    ]);
  });

  it('does not delegate effectiveDate ordering to the storage layer', async () => {
    // The mechanism, not just the outcome. This is the assertion that caught
    // the equivalent regression on #2081: once the in-process sort exists it
    // corrects the storage order anyway, so reinstating the delegated sort
    // passes every behavioural case and only this one fails.
    stubFind([valuationRow('val-a', '2026-01-01', 1.0)]);

    await Valuation409A.getCompanyValuationHistory(COMPANY);

    const sort = lastOptions && lastOptions.sort;
    expect(sort === undefined || sort.effectiveDate === undefined).toBe(true);
  });

  it('sorts an unparseable effectiveDate LAST, never as the newest', async () => {
    // A row whose date cannot be read must not head an audit trail. #2081
    // chose an explicit -Infinity sentinel rather than letting NaN into the
    // comparator, since NaN comparisons are all false and make the comparator
    // non-transitive; same reasoning, and this is the case that distinguishes
    // the two.
    const garbage = valuationRow('val-garbage', 'not a date at all', 0.01);
    const good = valuationRow('val-good', '2025-05-05', 2.0);

    stubFind([garbage, good]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history.map((h) => h.valuationId)).toEqual(['val-good', 'val-garbage']);
  });

  it('sorts a row with NO effectiveDate last, rather than treating absence as newest', async () => {
    const undated = valuationRow('val-undated', undefined, 0.02);
    delete undated.effectiveDate;
    const good = valuationRow('val-good', '2025-05-05', 2.0);

    stubFind([undated, good]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history.map((h) => h.valuationId)).toEqual(['val-good', 'val-undated']);
  });

  it('still returns every row, including undated and unvalued ones', async () => {
    // #1216's explicit contract, which this change must not quietly narrow:
    // "such rows are still returned rather than filtered out — this endpoint
    // is also the audit trail of valuations over time, so dropping them would
    // hide the requested/draft records the /valuations page legitimately
    // lists." Sorting must reorder, never filter.
    const undated = valuationRow('val-undated', undefined, undefined, 'requested');
    delete undated.effectiveDate;

    stubFind([
      valuationRow('val-approved', '2026-02-02', 3.0),
      undated,
      valuationRow('val-draft', '2025-01-01', undefined, 'draft'),
    ]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history).toHaveLength(3);
    expect(history.map((h) => h.valuationId).sort()).toEqual([
      'val-approved', 'val-draft', 'val-undated',
    ]);
  });

  it('keeps the projection #1216 and #1394 built, unchanged', async () => {
    // The sort change touches the same statement as the projection, so the
    // projected shape is pinned: a reordering fix that dropped `fmvStatus` or
    // stopped recovering a stored FMV would reopen #1216/#1394.
    stubFind([valuationRow('val-a', '2026-01-01', 1.25)]);

    const [entry] = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(Object.keys(entry).sort()).toEqual([
      'createdAt', 'effectiveDate', 'expirationDate', 'fairMarketValue',
      'fmvStatus', 'reason', 'status', 'valuationId',
    ]);
    expect(entry.fairMarketValue).toBe(1.25);
    expect(entry.fmvStatus).toBeDefined();
  });

  it('returns an empty list for a company with no valuations', async () => {
    stubFind([]);
    await expect(Valuation409A.getCompanyValuationHistory(COMPANY)).resolves.toEqual([]);
  });

  it('still filters to the requested company', async () => {
    // Moving the ordering out of the options object means touching that call,
    // so the query itself is asserted.
    stubFind([]);
    await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(findSpy.mock.calls[0][0]).toEqual({ companyId: COMPANY });
  });
});

describe('#2095 the premise, and the sort that is deliberately left alone', () => {
  it('ANTI-VACUITY: a lexicographic sort of the fixture really picks the wrong row', () => {
    // If 'March 15, 2026' ever stops sorting above an ISO date, every case
    // above would pass against the bug and prove nothing. Replicates
    // zerodbService._localQuery's comparator rather than describing it.
    const rows = [
      valuationRow('val-iso-newer', '2026-11-01', 3.0),
      valuationRow('val-verbose-older', 'March 15, 2026', 0.25),
    ];

    const lexicographic = [...rows].sort((a, b) => {
      const av = a.effectiveDate;
      const bv = b.effectiveDate;
      if (av < bv) return 1; // dir === -1, newest-first
      if (av > bv) return -1;
      return 0;
    });

    expect(lexicographic[0].valuationId).toBe('val-verbose-older');
    // And it really is the OLDER row, so picking it is wrong rather than
    // merely different.
    expect(new Date('March 15, 2026').getTime())
      .toBeLessThan(new Date('2026-11-01').getTime());
  });

  it('findByCompany may keep its createdAt sort — that one is chronological', () => {
    // models/Valuation409A.js:686 sorts `{ createdAt: -1 }` and is CORRECT.
    // `createdAt` is written only by ZeroDBModel._addTimestamps, which always
    // uses `new Date().toISOString()`, and this model never accepts a
    // caller-supplied value for it. For ISO-8601 UTC strings of equal length,
    // lexicographic order IS chronological order.
    //
    // Asserted so a later sweep for the #2075/#2095 pattern does not convert a
    // correct line into an in-process sort it does not need — the
    // "changing correct code to look more correct" regression #1817's own
    // comment warns about.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../../models/Valuation409A.js'), 'utf8'
    );
    // Comment lines are stripped before scanning: the docblocks on both fixed
    // methods deliberately QUOTE the removed `{ sort: { effectiveDate: -1 } }`
    // to explain the defect, and a scanner that reads its own explanation as a
    // violation makes the fix undocumentable. (Hit for real writing this
    // test, and on #2033's equivalent backstop.)
    const code = src
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');

    expect(code).toContain('sort: { createdAt: -1 }');
    // And no effectiveDate sort is delegated anywhere in the file any more.
    expect(code).not.toMatch(/sort:\s*\{\s*effectiveDate/);

    const isoA = new Date('2026-01-01T00:00:00.000Z').toISOString();
    const isoB = new Date('2026-06-01T00:00:00.000Z').toISOString();
    expect(isoA < isoB).toBe(true);
    expect(new Date(isoA).getTime() < new Date(isoB).getTime()).toBe(true);
  });
});
