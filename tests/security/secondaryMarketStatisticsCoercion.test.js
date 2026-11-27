'use strict';

/**
 * Issue #2125 — `getMarketStatistics` concatenated share counts and dollar
 * volume at three sites, so every figure it returned was wrong.
 *
 * `services/secondaryTransactionService.js:597-598, 611`:
 *
 *     const totalVolume = completedTransactions.reduce((sum, t) => sum + t.totalAmount, 0);
 *     const totalShares = completedTransactions.reduce((sum, t) => sum + t.numberOfShares, 0);
 *     sharesAvailableForSale: activeListings.reduce((sum, l) => sum + (l.sharesAvailable || 0), 0)
 *
 * `models/SecondaryTransaction.js:39-41` declares `numberOfShares`,
 * `pricePerShare` and `totalAmount` all `{ type: 'number', required: true }`,
 * and `models/SecondaryMarketListing.js:35` declares
 * `sharesAvailable: { type: 'number', default: null }`. Rows come straight from
 * `databaseAdapter.find` (:590-591), so per #1220 every numeric arrives as a
 * STRING and the base model enforces neither declared types nor `required`
 * (#1189).
 *
 * MEASURED — $250,000 for 100 shares and $500,000 for 50 shares:
 *
 *     totalVolume           "0250000500000"   correct  750000
 *     totalShares           "010050"          correct  150
 *     averagePricePerShare  $24,875,671.64    correct  $5,000     4,975x
 *
 * THE DERIVED AVERAGE IS THE DANGEROUS ONE. `averagePricePerShare` uses `/`,
 * which COERCES, so it returns a clean-looking dollar figure rather than
 * obvious nonsense — and `Math.round(x * 100) / 100` formats it to two decimal
 * places. So the field a reader is most likely to trust at a glance is a
 * plausibly-shaped number wrong by three orders of magnitude, sitting beside
 * two fields that are visibly digit salad. `totalVolume` is rounded the same
 * way at :608, so it too reports a number rather than showing its working.
 *
 * LATENT, NOT LIVE. `getMarketStatistics` has no callers — grep across
 * services/, controllers/, routes/ and tests/ finds only its own definition.
 * Fixed anyway on the reasoning this codebase already applies at
 * `services/safeDilutionService.js:149-153` (#1709): a dead function that is
 * silently wrong is worse than no function, because whoever wires it up will
 * assume it works. That bites hardest here, because `averagePricePerShare` is
 * exactly the figure someone would put on a dashboard without re-deriving it.
 */

const SecondaryTransactionService = require('../../services/secondaryTransactionService');
const databaseAdapter = require('../../services/databaseAdapter');

jest.mock('../../services/databaseAdapter');

describe('#2125 secondary-market statistics are summed, not concatenated', () => {
  /** Rows as ZeroDB hands them back: every numeric is a STRING. */
  const seed = ({ transactions = [], listings = [] } = {}) => {
    databaseAdapter.find = jest.fn((model) => {
      if (model === 'SecondaryTransaction') return Promise.resolve(transactions);
      if (model === 'SecondaryMarketListing') return Promise.resolve(listings);
      return Promise.resolve([]);
    });
  };

  const completed = (totalAmount, numberOfShares) => ({
    companyId: 'COMP-1', status: 'completed', totalAmount, numberOfShares
  });

  const activeListing = (sharesAvailable) => ({
    companyId: 'COMP-1', status: 'active', sharesAvailable
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('sums string dollar volume numerically', async () => {
    seed({ transactions: [completed('250000', '100'), completed('500000', '50')] });

    const stats = await SecondaryTransactionService.getMarketStatistics('COMP-1');

    // Was "0250000500000", rounded into 250000500000.
    expect(stats.totalVolume).toBe(750000);
  });

  it('sums string share counts numerically', async () => {
    seed({ transactions: [completed('250000', '100'), completed('500000', '50')] });

    const stats = await SecondaryTransactionService.getMarketStatistics('COMP-1');

    // Was "010050".
    expect(stats.totalSharesTraded).toBe(150);
    expect(typeof stats.totalSharesTraded).toBe('number');
  });

  it('reports the real average price per share', async () => {
    seed({ transactions: [completed('250000', '100'), completed('500000', '50')] });

    const stats = await SecondaryTransactionService.getMarketStatistics('COMP-1');

    // $750,000 over 150 shares. Was $24,875,671.64 — a 4,975x overstatement
    // that still LOOKS like a share price, which is what made it dangerous.
    expect(stats.averagePricePerShare).toBe(5000);
  });

  it('sums string sharesAvailable across active listings', async () => {
    seed({
      transactions: [],
      listings: [activeListing('1000'), activeListing('2500'), activeListing('500')]
    });

    const stats = await SecondaryTransactionService.getMarketStatistics('COMP-1');

    // Was "0100025000500".
    expect(stats.sharesAvailableForSale).toBe(4000);
  });

  it('treats a null sharesAvailable as zero', async () => {
    // The model declares `default: null`, so null is the DECLARED absent value
    // here rather than an anomaly — a listing with no recorded availability
    // contributes nothing. Not the #1973 trap: 0 is the right answer.
    seed({ transactions: [], listings: [activeListing('1000'), activeListing(null)] });

    const stats = await SecondaryTransactionService.getMarketStatistics('COMP-1');

    expect(stats.sharesAvailableForSale).toBe(1000);
  });

  it('ignores a non-numeric amount rather than poisoning the total with NaN', async () => {
    seed({ transactions: [completed('250000', '100'), completed('not-a-number', '50')] });

    const stats = await SecondaryTransactionService.getMarketStatistics('COMP-1');

    expect(Number.isFinite(stats.totalVolume)).toBe(true);
    expect(stats.totalVolume).toBe(250000);
  });

  it('does not half-read an amount with trailing garbage', async () => {
    // numericField rejects it; parseFloat would read 250000 out of '250000 USD'
    // and report a confident wrong total rather than discarding the row.
    seed({ transactions: [completed('250000 USD', '100'), completed('500000', '50')] });

    const stats = await SecondaryTransactionService.getMarketStatistics('COMP-1');

    expect(stats.totalVolume).toBe(500000);
  });

  it('handles numeric rows identically to string ones', async () => {
    // The fix must be a no-op for an already-numeric row — which is what every
    // pre-existing fixture uses, and the reason this was invisible to them.
    seed({ transactions: [completed(250000, 100), completed(500000, 50)] });

    const stats = await SecondaryTransactionService.getMarketStatistics('COMP-1');

    expect(stats.totalVolume).toBe(750000);
    expect(stats.totalSharesTraded).toBe(150);
    expect(stats.averagePricePerShare).toBe(5000);
  });

  it('reports zeroes, not NaN, for a company with no activity', async () => {
    seed({ transactions: [], listings: [] });

    const stats = await SecondaryTransactionService.getMarketStatistics('COMP-1');

    expect(stats.totalVolume).toBe(0);
    expect(stats.totalSharesTraded).toBe(0);
    expect(stats.averagePricePerShare).toBe(0);
    expect(stats.sharesAvailableForSale).toBe(0);
  });

  it('excludes non-completed transactions from the volume, unchanged', async () => {
    // Pinning existing behaviour the coercion must not disturb: only completed
    // transactions count toward volume, while `totalTransactions` counts all.
    seed({
      transactions: [
        completed('250000', '100'),
        { companyId: 'COMP-1', status: 'pending', totalAmount: '999999', numberOfShares: '999' }
      ]
    });

    const stats = await SecondaryTransactionService.getMarketStatistics('COMP-1');

    expect(stats.totalVolume).toBe(250000);
    expect(stats.totalSharesTraded).toBe(100);
    expect(stats.totalTransactions).toBe(2);
    expect(stats.completedTransactions).toBe(1);
    expect(stats.pendingTransactions).toBe(1);
  });
});
