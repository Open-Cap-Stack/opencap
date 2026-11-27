/**
 * Issue #2001: fundraisingAnalyticsService accumulated money and equity straight
 * off ZeroDB rows with a bare `+ (field || 0)` / `+=` at 16 sites across 6 of its
 * 7 public methods, every one of them a live routed endpoint.
 *
 * ZeroDB returns declared-numeric fields as STRINGS on read (#1220, measured on
 * live share_classes: `issuedShares "500000"`), and `+` with a string operand
 * CONCATENATES. `models/FundraisingRoundModel.js:333,342` already computes these
 * same two totals through `numericField` — #1946 fixed the model half and left
 * the service half, which is what actually serves the analytics page.
 *
 * WHY THIS ASSERTS DERIVED FIGURES, NOT ONLY SUMS
 *
 * A concatenated sum is conspicuous ("02000000500000"). What a founder actually
 * sees is two hops downstream, where the nonsense has been laundered into a
 * plausible-looking number:
 *
 *   founderEquityRemaining : -105   for a founder who gave up 25%
 *   averageDilutionPerRound: 102.5  against a benchmark of 20
 *
 * A test that only pinned the sums would pass on a fix that coerced the
 * accumulators but left `100 - cumulativeDilution` reading a string, so the
 * derived values are asserted directly.
 *
 * THE DATAFLOW SITE. `getDilutionHistory` reads the row into a local first
 * (`const dilution = round.equityGiven || 0; cumulativeDilution += dilution;`),
 * which is `numericAccumulationLedger`'s documented dataflow blind spot — the
 * detector cannot see it, so only a behavioural test like this one can.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const service = require('../../services/fundraisingAnalyticsService');

/**
 * DB-shaped: every declared-numeric field arrives as a STRING, which is the
 * read shape #1220 measured. Two real rounds — Seed $2,000,000 for 20%,
 * Series A $500,000 for 5%. Correct totals: $2,500,000 raised, 25% given.
 */
const ROUNDS_AS_STRINGS = [
  {
    companyId: 'c1', roundId: 'r-seed', roundName: 'Seed', RoundType: 'SEED',
    amountRaised: '2000000', equityGiven: '20', date: '2025-01-15',
    preMoneyValuation: '8000000', postMoneyValuation: '10000000',
  },
  {
    companyId: 'c1', roundId: 'r-a', roundName: 'Series A', RoundType: 'SERIES_A',
    amountRaised: '500000', equityGiven: '5', date: '2026-06-01',
    preMoneyValuation: '9500000', postMoneyValuation: '10000000',
  },
];

const INVESTORS_AS_STRINGS = [
  {
    companyId: 'c1', name: 'VC One', investorType: 'VC',
    investmentAmount: '2000000', equityPercentage: '20',
  },
  {
    companyId: 'c1', name: 'Angel', investorType: 'ANGEL',
    investmentAmount: '500000', equityPercentage: '5',
  },
];

// The same data already numeric. Used as the control: every assertion below
// must hold identically for both shapes, which is what "coerced" means.
const asNumbers = (rows) => rows.map((r) => {
  const out = { ...r };
  for (const k of ['amountRaised', 'equityGiven', 'preMoneyValuation',
    'postMoneyValuation', 'investmentAmount', 'equityPercentage']) {
    if (out[k] !== undefined) out[k] = Number(out[k]);
  }
  return out;
});

describe('Issue #2001: fundraising analytics numeric coercion', () => {
  const mount = (rounds, investors) => {
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model === 'FundraisingRound') return rounds;
      if (model === 'Investor') return investors;
      return []; // FinancialReport: absent, so runway is reported unavailable (#1940)
    });
  };

  beforeEach(() => jest.clearAllMocks());

  // Each shape must produce the same answer. The numeric case is the control:
  // if it ever fails, the expectations themselves are wrong.
  const shapes = [
    ['stored as strings (the ZeroDB read shape)', ROUNDS_AS_STRINGS, INVESTORS_AS_STRINGS],
    ['stored as numbers (control)', asNumbers(ROUNDS_AS_STRINGS), asNumbers(INVESTORS_AS_STRINGS)],
  ];

  describe.each(shapes)('%s', (_label, rounds, investors) => {
    beforeEach(() => mount(rounds, investors));

    it('getOverview totals money and equity by adding, not concatenating', async () => {
      const r = await service.getOverview('c1');

      // Pre-fix: "02000000500000" (~$2 trillion) and "0205".
      expect(r.totalRaised).toBe(2500000);
      expect(r.totalEquityGiven).toBe(25);
      expect(r.averageRoundSize).toBe(1250000);
      expect(typeof r.totalRaised).toBe('number');
      expect(typeof r.totalEquityGiven).toBe('number');
    });

    it('getOverview per-type breakdown is numeric too', async () => {
      const { roundsByType } = await service.getOverview('c1');

      expect(roundsByType.SEED).toMatchObject({
        count: 1, totalRaised: 2000000, totalEquity: 20,
      });
      expect(roundsByType.SERIES_A).toMatchObject({
        count: 1, totalRaised: 500000, totalEquity: 5,
      });
    });

    it('getKeyMetrics averages dilution over real numbers', async () => {
      const r = await service.getKeyMetrics('c1');

      expect(r.totalRaised).toBe(2500000);
      expect(r.averageDilution).toBe(12.5); // 25 / 2 rounds
      expect(Number.isFinite(r.averageDilution)).toBe(true);
    });

    it('getTimeline accumulates cumulative raised and equity', async () => {
      const { timeline } = await service.getTimeline('c1');

      expect(timeline.map((t) => t.cumulativeRaised)).toEqual([2000000, 2500000]);
      expect(timeline.map((t) => t.cumulativeEquity)).toEqual([20, 25]);
    });

    it('getInvestorBreakdown totals investment and equity', async () => {
      const r = await service.getInvestorBreakdown('c1');

      expect(r.totalInvested).toBe(2500000);
      expect(r.byType.VC).toMatchObject({ totalInvested: 2000000, totalEquity: 20 });
      expect(r.byType.ANGEL).toMatchObject({ totalInvested: 500000, totalEquity: 5 });
    });

    it('getInvestorBreakdown equity brackets are numeric', async () => {
      const { byEquity } = await service.getInvestorBreakdown('c1');

      for (const bracket of byEquity) {
        expect(typeof bracket.totalEquity).toBe('number');
      }
      const total = byEquity.reduce((s, b) => s + b.totalEquity, 0);
      expect(total).toBe(25);
    });

    /**
     * The headline. These are the numbers a founder reads, and they are two hops
     * from the accumulator — a fix that coerced only the sums would still show a
     * negative founder stake here.
     */
    it('getDilutionHistory never reports a founder owning negative equity', async () => {
      const r = await service.getDilutionHistory('c1');

      // Pre-fix: cumulativeDilution "0205", founderEquityRemaining -105.
      expect(r.cumulativeDilution).toBe(25);
      expect(r.founderEquityRemaining).toBe(75);
      expect(r.averageDilutionPerRound).toBe(12.5);

      // The invariant that makes the defect self-evident, independent of fixtures.
      expect(r.founderEquityRemaining).toBeGreaterThan(0);
      expect(r.founderEquityRemaining).toBeLessThanOrEqual(100);
      expect(r.cumulativeDilution).toBeLessThanOrEqual(100);
    });

    it('getDilutionHistory per-event figures stay numeric and monotonic', async () => {
      const { dilutionEvents } = await service.getDilutionHistory('c1');

      expect(dilutionEvents.map((e) => e.cumulativeDilution)).toEqual([20, 25]);
      // Pre-fix this was [80, -105]: a founder below zero after round two.
      expect(dilutionEvents.map((e) => e.founderEquityAfter)).toEqual([80, 75]);
      for (const e of dilutionEvents) {
        expect(typeof e.dilution).toBe('number');
        expect(e.founderEquityAfter).toBeGreaterThan(0);
      }
    });

    it('getBenchmarks compares a real dilution figure against the benchmark', async () => {
      const r = await service.getBenchmarks('c1');

      // Pre-fix: 102.5 against a benchmark of 20 — a nonsense comparison
      // rendered as advice.
      expect(r.companyMetrics.averageDilution).toBe(12.5);
      expect(r.comparison.dilution.company).toBe(12.5);
      expect(r.companyMetrics.averageDilution).toBeLessThanOrEqual(100);
    });

    /**
     * `getBenchmarks` filters its per-stage buckets on the LEGACY RoundType
     * spellings ('Seed', 'Series A') while the fixtures above use the modern
     * enum values ('SEED', 'SERIES_A'). models/FundraisingRoundModel.js:21-38
     * declares both as valid, so the modern spelling is excluded from all three
     * stage metrics and they are permanently null. That is a separate defect
     * (field value never matched on the read path) filed on its own; this suite
     * is about coercion, so the legacy spelling is used here to reach the
     * arithmetic under test rather than silently depending on the other bug.
     */
    it('getBenchmarks per-stage round sizes average numerically', async () => {
      /**
       * TWO rounds per stage, deliberately. With a single round in a bucket the
       * trailing `/ seedRounds.length` divides by 1, and `/` coerces — so
       * "02000000" / 1 is 2000000 and the concatenation is invisible. A
       * one-round-per-stage fixture passes against the unfixed code and would
       * have been a vacuous assertion.
       */
      const stage = (name, amount) => ({
        ...rounds[0], RoundType: name, amountRaised: amount, roundId: `${name}-${amount}`,
      });
      const legacy = [
        stage('Seed', rounds[0].amountRaised),      // 2,000,000
        stage('Seed', rounds[1].amountRaised),      //   500,000  -> avg 1,250,000
        stage('Series A', rounds[1].amountRaised),  //   500,000
        stage('Series A', rounds[1].amountRaised),  //   500,000  -> avg   500,000
      ];
      databaseAdapter.find.mockImplementation(async (model) =>
        (model === 'FundraisingRound' ? legacy : []));

      const { companyMetrics } = await service.getBenchmarks('c1');

      expect(companyMetrics.seedRoundSize).toBe(1250000);
      expect(companyMetrics.seriesARoundSize).toBe(500000);
      expect(companyMetrics.seriesBRoundSize).toBeNull(); // none in fixture
    });
  });

  describe('the degenerate shapes a coercion fix must not regress', () => {
    it('an absent amount contributes zero rather than NaN', async () => {
      mount([
        { companyId: 'c1', roundName: 'A', RoundType: 'SEED', equityGiven: '10', date: '2025-01-01' },
        { companyId: 'c1', roundName: 'B', RoundType: 'SEED', amountRaised: '1000', equityGiven: '5', date: '2025-02-01' },
      ], []);

      const r = await service.getOverview('c1');
      expect(r.totalRaised).toBe(1000);
      expect(r.totalEquityGiven).toBe(15);
      expect(Number.isNaN(r.totalRaised)).toBe(false);
    });

    it('a non-numeric stored value contributes zero rather than poisoning the sum', async () => {
      mount([
        { companyId: 'c1', roundName: 'A', RoundType: 'SEED', amountRaised: 'n/a', equityGiven: '10', date: '2025-01-01' },
        { companyId: 'c1', roundName: 'B', RoundType: 'SEED', amountRaised: '1000', equityGiven: '5', date: '2025-02-01' },
      ], []);

      const r = await service.getOverview('c1');
      expect(r.totalRaised).toBe(1000);
      expect(Number.isNaN(r.totalRaised)).toBe(false);
    });

    it('no rounds at all still yields zeros, not NaN', async () => {
      mount([], []);

      const overview = await service.getOverview('c1');
      expect(overview.totalRaised).toBe(0);
      expect(overview.totalEquityGiven).toBe(0);
      expect(overview.averageRoundSize).toBe(0);

      const dilution = await service.getDilutionHistory('c1');
      expect(dilution.cumulativeDilution).toBe(0);
      expect(dilution.founderEquityRemaining).toBe(100);
      expect(dilution.averageDilutionPerRound).toBe(0);
    });

    it('a zero-equity round does not divide by zero into Infinity', async () => {
      mount([
        { companyId: 'c1', roundName: 'A', RoundType: 'SEED', amountRaised: '1000', equityGiven: '0', date: '2025-01-01' },
      ], []);

      const r = await service.getDilutionHistory('c1');
      expect(r.dilutionEvents[0].impliedValuation).toBe(0);
      expect(Number.isFinite(r.cumulativeDilution)).toBe(true);
    });
  });
});
