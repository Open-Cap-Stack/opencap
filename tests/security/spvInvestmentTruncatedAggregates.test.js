'use strict';

/**
 * Issue #2087 — every SPVInvestment aggregation read through
 * `ZeroDBModel.find`'s default `limit = 100` with no pagination and no
 * truncation signal, so an SPV with more than 100 investment rows silently
 * under-reported its totals — and `wouldExceedEquityLimit`, computed from one
 * of those totals, INVERTED IN THE FAIL-OPEN DIRECTION.
 *
 * Residual of #1829, which fixed the CONCATENATION in these same functions and
 * whose own docblock names the stakes: "This one feeds wouldExceedEquityLimit
 * below, so a concatenated total does not merely display wrong — it inverts a
 * validation guard." The concatenation is fixed. Truncation produces the
 * identical inversion, in the direction #1829 calls the dangerous one, and was
 * untouched.
 *
 * REPRODUCED before changing anything. 150 active investments on one SPV, each
 * 0.6% / $10,000, with only the transport mocked so the real model runs:
 *
 *     queryTable opts seen:  { limit: 100, skip: 0 }
 *     rows in table: 150, rows fetched: 100
 *     true equity  90        reported  60.0000000000001
 *     true amount  1500000   reported  1000000
 *     wouldExceedEquityLimit(spv, 15) on a real 90% -> 105%:  false
 *
 * The guard PERMITTED an allocation taking the SPV past 100%. Per #1829's own
 * note that is the silent direction: "the false negative is reported as
 * nothing at all and surfaces later as an SPV whose equity does not add up —
 * unreconstructable after the fact, the #1365 shape."
 *
 * `findByDateRange` was worse, and its claimed failure mode was verified
 * separately rather than assumed: it fetches page 1 and filters IN MEMORY, so
 * a window whose rows all sit past row 100 returns a false empty, not a low
 * total. Measured with the first 100 rows dated 2023 and rows 100-149 dated
 * 2025, asking for 2025:
 *
 *     true rows in window: 50     reported: 0
 *
 * i.e. "no investments in this period" for a period with fifty of them.
 *
 * WHAT THIS CHANGE DOES — and what it deliberately leaves to the owner
 *
 * The issue sets out two options for the limit itself (a higher explicit
 * limit, or exhaustive paging) and says the choice is an owner call because
 * the repo has no precedent. It also states the non-negotiable:
 *
 *     "At minimum a total computed from a truncated page should say so, so
 *      that wouldExceedEquityLimit can fail CLOSED rather than open."
 *
 * That is what is implemented here, because it is correct under EITHER option:
 * a guard that inverts fail-open on a silent cliff is wrong whichever limit is
 * eventually chosen, and raising the limit alone only moves the cliff.
 *
 * So: truncation is detected and marked, the marker is propagated through the
 * model's own readers, the aggregates report it, and the guard REFUSES rather
 * than permits when the total it rests on is incomplete. The limit-strategy
 * decision is documented in the model for the owner, not guessed.
 *
 * MARKER MECHANICS. Follows #1082/#1326's established non-enumerable marker
 * (`services/zerodbRowUnwrap.js`), so `Array.isArray`, `.length`, spread,
 * iteration and `JSON.stringify` are unchanged for every existing caller —
 * the property that made that fix safe across ~150 sites. Its documented cost
 * is that the marker does NOT survive `.map`, `.filter` or spread, which is
 * exactly the trap `getInvestorBreakdown` (filters per type) and
 * `findByDateRange` (filters by date) would fall into, so both are covered by
 * their own cases below.
 *
 * SCOPE. `models/SPVInvestment.js` only. The three `SPVInvestment.find(...)`
 * reads in `controllers/SPVNested.js` are deliberately untouched: they overlap
 * #1622, which covers a different defect at the same lines, and the issue is
 * right that the limit question there belongs to whichever change lands
 * second.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');
const SPVInvestment = require('../../models/SPVInvestment');

const SPV = 'SPV-2087';

/**
 * A row as ZeroDB actually returns one: wrapped in `{ row_id, row_data }`, with
 * numeric fields as STRINGS (#1220, measured on live data). Strings matter here
 * — #1829 fixed the concatenation these same values caused, and a fixture of
 * real numbers would quietly stop exercising that.
 */
const row = (i, overrides = {}) => ({
  row_id: `inv-${i}`,
  row_data: {
    spvId: SPV,
    investorId: `INV-${i}`,
    investorName: `LP ${i}`,
    status: 'active',
    investmentAmount: '10000',
    equityPercentage: '0.6',
    investmentDate: '2025-06-01',
    investorType: 'individual',
    ...overrides,
  },
});

/**
 * Stub ONLY the transport, so the real model — its readers, its aggregations
 * and its guard — is what runs. Honours `limit`/`skip` the way the service
 * does, which is what lets the truncation be real rather than asserted.
 */
const installTable = (rows) => {
  const seen = [];
  zerodbService.queryTable = jest.fn(async (table, opts = {}) => {
    seen.push({ limit: opts.limit, skip: opts.skip });
    const limit = opts.limit === undefined ? 100 : opts.limit;
    const skip = opts.skip || 0;
    const matched = rows.filter((r) => Object.entries(opts.filter || {})
      .every(([k, v]) => r.row_data[k] === v));
    return { data: matched.slice(skip, skip + limit), total: matched.length };
  });
  return seen;
};

/** 150 active rows: 0.6% and $10,000 each -> a true 90% / $1,500,000. */
const oversizedTable = () => Array.from({ length: 150 }, (_, i) => row(i));

/** Comfortably under any page size, so nothing is truncated. */
const smallTable = () => Array.from({ length: 5 }, (_, i) => row(i));

beforeEach(() => {
  jest.resetAllMocks();
});

describe('#2087 the premise: the table really is bigger than one page', () => {
  it('ANTI-VACUITY: a 150-row table is served 100 rows at a time by default', async () => {
    // If a later edit made the stub return everything regardless of `limit`,
    // every case below would pass against the bug. This is the guard on the
    // guard, mirroring the anti-vacuity case in spvNestedNumericFields.
    const seen = installTable(oversizedTable());
    const page = await SPVInvestment.findBySPVId(SPV);

    expect(seen.length).toBeGreaterThan(0);
    expect(page.length).toBeLessThan(150);
    expect(page.length).toBe(100);
  });
});

describe('#2087 a truncated read is distinguishable from a complete one', () => {
  it('marks a truncated result, without changing its shape for existing callers', async () => {
    installTable(oversizedTable());
    const rows = await SPVInvestment.findActiveInvestments(SPV);

    expect(SPVInvestment.readWasTruncated(rows)).toBe(true);

    // Non-enumerable, per #1082/#1326 — the property that made that marker
    // safe across ~150 call sites. Every ordinary use of the array is
    // unchanged.
    expect(Array.isArray(rows)).toBe(true);
    expect(Object.keys(rows)).toEqual(Object.keys([...rows]));
    expect(JSON.parse(JSON.stringify(rows))).toHaveLength(rows.length);
  });

  it('does NOT mark a complete result', async () => {
    installTable(smallTable());
    const rows = await SPVInvestment.findActiveInvestments(SPV);

    expect(rows).toHaveLength(5);
    expect(SPVInvestment.readWasTruncated(rows)).toBe(false);
  });

  it('marks every reader that feeds an aggregate, not just one', async () => {
    // The readers are separate methods and a fix that marked only
    // findActiveInvestments would leave the others silently truncating.
    installTable(oversizedTable());

    for (const rows of [
      await SPVInvestment.findBySPVId(SPV),
      await SPVInvestment.findActiveInvestments(SPV),
      await SPVInvestment.findByStatus('active'),
      await SPVInvestment.findByInvestorType('individual'),
    ]) {
      expect(SPVInvestment.readWasTruncated(rows)).toBe(true);
    }
  });
});

describe('#2087 wouldExceedEquityLimit must fail CLOSED on a truncated total', () => {
  it('refuses an allocation it cannot prove is within the limit', async () => {
    // THE DEFECT. True allocated equity is 90%; a further 15% takes the SPV to
    // 105%. Truncation reported 60%, so 60 + 15 = 75 and the guard PERMITTED
    // it. Measured `false` before the fix.
    installTable(oversizedTable());

    const wouldExceed = await SPVInvestment.wouldExceedEquityLimit(SPV, 15);

    expect(wouldExceed).toBe(true);
  });

  it('refuses even a tiny allocation when the total is unknowable', async () => {
    // Failing closed means the ANSWER is unavailable, not that the arithmetic
    // is redone on bad numbers. A 0.1% request against an unknown total is
    // equally unprovable, so it is equally refused. This is the case that
    // distinguishes "fail closed" from "fail closed only when the truncated
    // total happens to be near the limit".
    installTable(oversizedTable());

    expect(await SPVInvestment.wouldExceedEquityLimit(SPV, 0.1)).toBe(true);
  });

  it('still answers normally when the read was complete', async () => {
    // Failing closed must not cost the ordinary case. A guard that always
    // refused would be worse than the bug: it would block every legitimate
    // allocation, which is #1829's false-POSITIVE direction.
    installTable(smallTable()); // 5 rows x 0.6% = 3%

    expect(await SPVInvestment.wouldExceedEquityLimit(SPV, 10)).toBe(false);
    expect(await SPVInvestment.wouldExceedEquityLimit(SPV, 98)).toBe(true);
  });

  it('keeps #1829 pinned: a string total and a string argument still compare numerically', async () => {
    // The concatenation #1829 fixed must not regress while this change edits
    // the same function. Request bodies carry '25', not 25.
    installTable(smallTable()); // a real 3%

    expect(await SPVInvestment.wouldExceedEquityLimit(SPV, '25')).toBe(false);
    expect(await SPVInvestment.wouldExceedEquityLimit(SPV, '99')).toBe(true);
  });

  it('keeps #1829 pinned: a non-numeric argument does not sneak past as NaN', async () => {
    // `NaN > 100` is false, which is the fail-OPEN direction on a limit check.
    installTable(smallTable());
    expect(await SPVInvestment.wouldExceedEquityLimit(SPV, 'abc')).toBe(false);
  });
});

describe('#2087 the aggregates report their own incompleteness', () => {
  it('keeps the plain-number return of the existing aggregates unchanged', async () => {
    // DELIBERATE CONTRACT CHOICE, pinned so it is visible as a decision.
    //
    // The marker cannot ride on these: they return a PRIMITIVE, which carries
    // no properties. A boxed `new Number(60)` would carry one, and was
    // rejected after measuring what it breaks — `typeof` becomes 'object',
    // `=== 60` is false, and `Number.isFinite` returns false, which would
    // silently alter every existing consumer and `numericField` itself.
    //
    // So the primitives stay primitives, and the truncation signal is exposed
    // through the dedicated `*Detailed` readers below. Zero blast radius on
    // existing callers, and the signal is still available to anyone whose
    // CONCLUSION depends on the figure being complete — the #1082 rule.
    installTable(oversizedTable());

    const equity = await SPVInvestment.getTotalEquityAllocated(SPV);
    const amount = await SPVInvestment.getTotalInvestment(SPV);

    expect(typeof equity).toBe('number');
    expect(typeof amount).toBe('number');
    expect(Number.isFinite(equity)).toBe(true);
  });

  it('getTotalEquityAllocatedDetailed reports both the figure and its incompleteness', async () => {
    installTable(oversizedTable());

    const { total, truncated } = await SPVInvestment.getTotalEquityAllocatedDetailed(SPV);

    expect(typeof total).toBe('number');
    expect(truncated).toBe(true);
    // The figure is the truncated one and is NOT silently corrected — a
    // guessed extrapolation would be a different, worse bug. It is reported
    // as incomplete so the caller can refuse rather than rely on it.
    expect(total).toBeCloseTo(60, 6);
  });

  it('getTotalInvestmentDetailed reports both the figure and its incompleteness', async () => {
    installTable(oversizedTable());

    const { total, truncated } = await SPVInvestment.getTotalInvestmentDetailed(SPV);

    expect(total).toBe(1000000);
    expect(truncated).toBe(true);
  });

  it('a complete total is not flagged', async () => {
    installTable(smallTable());

    const equity = await SPVInvestment.getTotalEquityAllocatedDetailed(SPV);
    const amount = await SPVInvestment.getTotalInvestmentDetailed(SPV);

    expect(equity.total).toBeCloseTo(3, 6);
    expect(amount.total).toBe(50000);
    expect(equity.truncated).toBe(false);
    expect(amount.truncated).toBe(false);
  });

  it('getInvestorBreakdown survives its own .filter and still reports truncation', async () => {
    // THE MARKER TRAP, from #1326's own docblock: a non-enumerable marker does
    // NOT survive `.map`, `.filter` or spread. getInvestorBreakdown filters
    // the rows once per investor type, so a naive fix loses the signal here
    // while appearing to work everywhere else.
    installTable(oversizedTable());

    const breakdown = await SPVInvestment.getInvestorBreakdown(SPV);

    expect(breakdown.individual.count).toBeGreaterThan(0);
    expect(SPVInvestment.breakdownWasTruncated(breakdown)).toBe(true);
  });

  it('a complete breakdown is not flagged', async () => {
    installTable(smallTable());

    const breakdown = await SPVInvestment.getInvestorBreakdown(SPV);
    expect(breakdown.individual.count).toBe(5);
    expect(SPVInvestment.breakdownWasTruncated(breakdown)).toBe(false);
  });
});

describe('#2087 findByDateRange must not report a false empty', () => {
  it('flags the window it could not see rather than answering "none"', async () => {
    // Verified failure mode, not an extrapolation: the first 100 rows are
    // dated 2023 and only rows 100-149 are 2025, so asking for 2025 returned
    // 0 of 50 — "no investments in this period" for a period with fifty.
    const rows = Array.from({ length: 150 }, (_, i) => row(i, {
      investmentDate: i < 100 ? '2023-06-01' : '2025-06-01',
    }));
    installTable(rows);

    const found = await SPVInvestment.findByDateRange(
      SPV, new Date('2025-01-01'), new Date('2025-12-31')
    );

    // The empty-looking answer must carry the marker through its own
    // `.filter`, so a caller cannot read it as a real zero.
    expect(SPVInvestment.readWasTruncated(found)).toBe(true);
  });

  it('a complete date-range read is not flagged', async () => {
    installTable(smallTable());

    const found = await SPVInvestment.findByDateRange(
      SPV, new Date('2025-01-01'), new Date('2025-12-31')
    );

    expect(found).toHaveLength(5);
    expect(SPVInvestment.readWasTruncated(found)).toBe(false);
  });

  it('a genuinely empty window on a complete read is an honest zero', async () => {
    // The distinction the whole change exists to make: nothing in range, read
    // in full, is NOT truncation and must not be flagged.
    installTable(smallTable());

    const found = await SPVInvestment.findByDateRange(
      SPV, new Date('2019-01-01'), new Date('2019-12-31')
    );

    expect(found).toHaveLength(0);
    expect(SPVInvestment.readWasTruncated(found)).toBe(false);
  });
});

describe('#2087 the limit itself is unchanged, and that is deliberate', () => {
  it('still reads one default page — the cliff is signalled, not moved', async () => {
    // The issue leaves the limit strategy (higher explicit limit vs exhaustive
    // paging) as an owner call. This change does not pre-empt it: it makes the
    // cliff detectable and the guard safe, which is correct under either. This
    // case documents that choice so a reviewer sees it was decided rather than
    // overlooked, and fails loudly if someone silently changes the strategy
    // without settling the open question.
    const seen = installTable(oversizedTable());
    await SPVInvestment.findActiveInvestments(SPV);

    expect(seen).toHaveLength(1);
    expect(seen[0].limit).toBe(100);
  });
});
