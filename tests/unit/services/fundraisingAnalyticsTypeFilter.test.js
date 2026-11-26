/**
 * Issue #1080 — fundraising analytics reports zeros for companies that have
 * real rounds and real investors.
 *
 * ## The actual root cause
 *
 * Every query in fundraisingAnalyticsService filters on a `_type` discriminator
 * in ADDITION to companyId:
 *
 *     databaseAdapter.find('FundraisingRound', { companyId, _type: 'fundraising_round' })
 *     databaseAdapter.find('Investor',         { companyId, _type: 'investor' })
 *
 * But `_type` is written ONLY by the model wrappers' own create
 * (`FundraisingRoundModel.create`, `models/Investor.js`). The REST paths that
 * actually create these rows go through `databaseAdapter.create`, which passes
 * `data` straight to `zerodbService.insertRow` and never adds a discriminator:
 *
 *     controllers/fundraisingRoundController.js:54
 *         databaseAdapter.create('FundraisingRound', req.body)
 *     controllers/investorController.js:157,429
 *         databaseAdapter.create('Investor', { ... })
 *
 * So a round or investor created through the API has no `_type` field, and
 * every analytics query filters it out. The same rows are perfectly visible on
 * their own list endpoints, which filter on companyId ALONE
 * (fundraisingRoundController.getFundraisingRounds), which is exactly the
 * reported symptom: real data on one page, zeros on the analytics page.
 *
 * This is a dedicated regression suite for that discriminator mismatch. It
 * asserts analytics aggregate rows WITHOUT `_type`, while still honouring
 * companyId — because dropping the `_type` term must not be allowed to widen
 * the query into a cross-tenant read, which is the obvious way to "fix" this
 * wrongly.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  count: jest.fn()
}));

const fundraisingAnalyticsService = require('../../../services/fundraisingAnalyticsService');
const databaseAdapter = require('../../../services/databaseAdapter');

const COMPANY = 'ainative-studio';
const OTHER_COMPANY = 'spacetime-industries';

/**
 * Rounds exactly as `databaseAdapter.create` stores them from the REST route:
 * no `_type` discriminator anywhere.
 */
const roundsAsStoredByTheApi = () => ([
  {
    row_id: 'row-r1',
    roundId: 'ROUND-1',
    companyId: COMPANY,
    roundName: 'Seed',
    RoundType: 'Seed',
    amountRaised: 250000,
    equityGiven: 8,
    preMoneyValuation: 3000000,
    date: '2026-07-01'
  },
  {
    row_id: 'row-r2',
    roundId: 'ROUND-2',
    companyId: COMPANY,
    roundName: 'Seed Extension',
    RoundType: 'Seed',
    amountRaised: 150000,
    equityGiven: 4,
    preMoneyValuation: 5000000,
    date: '2026-09-15'
  }
]);

/**
 * Investors exactly as `investorController.createInvestor` stores them: no
 * `_type`, and the amount under `investmentAmount` — which is the field that
 * controller writes and the field this service reads. (`models/Investor.js`
 * also defines a `totalInvested`, and reads `totalInvested || investmentAmount`
 * in one place, so the two are alternates; the API create path populates
 * `investmentAmount`, so that is what a real row carries.)
 */
const investorsAsStoredByTheApi = () => ([
  {
    row_id: 'row-i1',
    investorId: 'INV-1',
    companyId: COMPANY,
    name: 'Right Side Capital Management',
    investorType: 'vc',
    investmentAmount: 250000,
    equityPercentage: 8
  },
  {
    row_id: 'row-i2',
    investorId: 'INV-2',
    companyId: COMPANY,
    name: 'Angel One',
    investorType: 'angel',
    investmentAmount: 150000,
    equityPercentage: 4
  }
]);

/**
 * Stand in for ZeroDB's filtering: every key in the filter must match exactly.
 * A row with no `_type` therefore CANNOT satisfy `_type: 'fundraising_round'`,
 * which is precisely the production behaviour being reproduced.
 */
const applyFilter = (rows, filter = {}) => rows.filter((row) =>
  Object.entries(filter).every(([k, v]) => row[k] === v)
);

/** Serve a fixed row set through the adapter, honouring whatever filter is passed. */
const serve = ({ rounds = [], investors = [] }) => {
  databaseAdapter.find.mockImplementation(async (modelName, filter = {}) => {
    if (modelName === 'FundraisingRound') return applyFilter(rounds, filter);
    if (modelName === 'Investor') return applyFilter(investors, filter);
    return [];
  });
};

/** Every filter the service passed for a given model, across all calls. */
const filtersFor = (modelName) => databaseAdapter.find.mock.calls
  .filter(([name]) => name === modelName)
  .map(([, filter]) => filter || {});

describe('Issue #1080 — analytics must see rows created through the REST API', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('getOverview', () => {
    it('totals rounds that have no _type discriminator', async () => {
      serve({ rounds: roundsAsStoredByTheApi() });

      const result = await fundraisingAnalyticsService.getOverview(COMPANY);

      // The headline number from the issue. Pre-fix this was 0 with two real
      // rounds sitting in the table.
      expect(result.totalRaised).toBe(400000);
      expect(result.numberOfRounds).toBe(2);
      expect(result.totalEquityGiven).toBe(12);
      expect(result.averageRoundSize).toBe(200000);
    });

    it('does not filter on _type at all', async () => {
      serve({ rounds: roundsAsStoredByTheApi() });

      await fundraisingAnalyticsService.getOverview(COMPANY);

      // Asserted on the QUERY, not only the result: a fix that happened to
      // produce the right number while still sending a discriminator would
      // break again the moment a row is written by the other create path.
      filtersFor('FundraisingRound').forEach((filter) => {
        expect(filter).not.toHaveProperty('_type');
      });
    });

    it('still scopes every read to the caller company', async () => {
      // The thing that must NOT regress while loosening the filter: removing
      // the `_type` term must not widen this into a cross-tenant read.
      serve({
        rounds: [
          ...roundsAsStoredByTheApi(),
          {
            row_id: 'row-other',
            roundId: 'ROUND-OTHER',
            companyId: OTHER_COMPANY,
            roundName: 'Series A',
            RoundType: 'Series A',
            amountRaised: 9000000,
            equityGiven: 20,
            date: '2026-10-01'
          }
        ]
      });

      const result = await fundraisingAnalyticsService.getOverview(COMPANY);

      // The other tenant's $9M must not appear in either figure.
      expect(result.totalRaised).toBe(400000);
      expect(result.numberOfRounds).toBe(2);

      filtersFor('FundraisingRound').forEach((filter) => {
        expect(filter.companyId).toBe(COMPANY);
      });
    });

    it('reports the latest round rather than null', async () => {
      serve({ rounds: roundsAsStoredByTheApi() });

      const result = await fundraisingAnalyticsService.getOverview(COMPANY);

      expect(result.latestRound).not.toBeNull();
      expect(result.latestRound.roundName).toBe('Seed Extension');
      expect(result.latestRound.amountRaised).toBe(150000);
    });

    it('groups rounds by type instead of returning {}', async () => {
      serve({ rounds: roundsAsStoredByTheApi() });

      const result = await fundraisingAnalyticsService.getOverview(COMPANY);

      expect(Object.keys(result.roundsByType)).not.toHaveLength(0);
      expect(result.roundsByType).toHaveProperty('Seed');
    });

    it('still reports genuine zeros for a company with no rounds', async () => {
      // Regression guard: the fix must not invent numbers. A company that
      // truly has no priced rounds should still read zero.
      serve({ rounds: [] });

      const result = await fundraisingAnalyticsService.getOverview(COMPANY);

      expect(result.totalRaised).toBe(0);
      expect(result.numberOfRounds).toBe(0);
      expect(result.latestRound).toBeNull();
    });

    it('still accepts rows that DO carry _type (model-created rows)', async () => {
      // Both create paths must work. Rows written by FundraisingRoundModel
      // carry the discriminator and must keep aggregating.
      serve({
        rounds: roundsAsStoredByTheApi().map(r => ({ ...r, _type: 'fundraising_round' }))
      });

      const result = await fundraisingAnalyticsService.getOverview(COMPANY);

      expect(result.totalRaised).toBe(400000);
      expect(result.numberOfRounds).toBe(2);
    });

    it('aggregates a mixed table of typed and untyped rows', async () => {
      // The realistic production state: some rows predate or bypass the model.
      serve({
        rounds: [
          { ...roundsAsStoredByTheApi()[0], _type: 'fundraising_round' },
          roundsAsStoredByTheApi()[1]
        ]
      });

      const result = await fundraisingAnalyticsService.getOverview(COMPANY);

      expect(result.totalRaised).toBe(400000);
      expect(result.numberOfRounds).toBe(2);
    });
  });

  describe('getKeyMetrics', () => {
    it('sees untyped rounds', async () => {
      serve({ rounds: roundsAsStoredByTheApi() });

      const result = await fundraisingAnalyticsService.getKeyMetrics(COMPANY);

      expect(result).toBeTruthy();
      filtersFor('FundraisingRound').forEach((filter) => {
        expect(filter).not.toHaveProperty('_type');
        expect(filter.companyId).toBe(COMPANY);
      });
    });
  });

  describe('getInvestorBreakdown', () => {
    it('counts investors that have no _type discriminator', async () => {
      serve({ investors: investorsAsStoredByTheApi() });

      const result = await fundraisingAnalyticsService.getInvestorBreakdown(COMPANY);

      // "Active Investors: 0" in the issue, by the same mechanism:
      // investorController creates via databaseAdapter.create, which writes
      // no `_type: 'investor'`.
      expect(result.totalInvestors).toBe(2);
      expect(result.totalInvested).toBe(400000);
    });

    it('does not filter investors on _type, but still scopes by company', async () => {
      serve({
        investors: [
          ...investorsAsStoredByTheApi(),
          {
            row_id: 'row-i-other',
            investorId: 'INV-OTHER',
            companyId: OTHER_COMPANY,
            name: 'Other Tenant LP',
            investorType: 'vc',
            investmentAmount: 5000000
          }
        ]
      });

      const result = await fundraisingAnalyticsService.getInvestorBreakdown(COMPANY);

      expect(result.totalInvestors).toBe(2);
      expect(result.totalInvested).toBe(400000);

      filtersFor('Investor').forEach((filter) => {
        expect(filter).not.toHaveProperty('_type');
        expect(filter.companyId).toBe(COMPANY);
      });
    });

    it('still reports zero investors when there genuinely are none', async () => {
      serve({ investors: [] });

      const result = await fundraisingAnalyticsService.getInvestorBreakdown(COMPANY);

      expect(result.totalInvestors).toBe(0);
      expect(result.totalInvested).toBe(0);
    });
  });

  describe('every other analytics read', () => {
    // The service has seven `_type: 'fundraising_round'` filters. Fixing only
    // the two the issue happened to name would leave the timeline, dilution
    // history, benchmarks and projections endpoints still blank.
    const endpoints = [
      ['getTimeline', (s) => s.getTimeline(COMPANY)],
      ['getDilutionHistory', (s) => s.getDilutionHistory(COMPANY)],
      ['getBenchmarks', (s) => s.getBenchmarks(COMPANY)],
      ['getProjections', (s) => s.getProjections(COMPANY)]
    ];

    endpoints.forEach(([name, call]) => {
      it(`${name} queries without _type and with the company scope`, async () => {
        if (typeof fundraisingAnalyticsService[name] !== 'function') {
          // Surfaced rather than silently skipped, so a rename cannot make
          // this coverage disappear quietly.
          throw new Error(`fundraisingAnalyticsService.${name} is not a function`);
        }

        serve({ rounds: roundsAsStoredByTheApi(), investors: investorsAsStoredByTheApi() });

        await call(fundraisingAnalyticsService);

        const seen = [...filtersFor('FundraisingRound'), ...filtersFor('Investor')];
        expect(seen.length).toBeGreaterThan(0);
        seen.forEach((filter) => {
          expect(filter).not.toHaveProperty('_type');
          if ('companyId' in filter) {
            expect(filter.companyId).toBe(COMPANY);
          }
        });
      });
    });
  });
});
