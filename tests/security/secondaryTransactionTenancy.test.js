'use strict';

/**
 * Issue #1179 — secondaryTransactionService has no company-ownership check in
 * any of its nine by-ID methods.
 *
 * WIRING STATUS, VERIFIED RATHER THAN ASSUMED
 *
 * No controller and no route file references this service. Confirmed by
 * grepping controllers/, routes/, app.js and services/ — only the service
 * itself, its two models, and their tests match. So this is NOT exploitable
 * today: it is dead code, and the fix is pre-emptive.
 *
 * WHY IT IS STILL WORTH FIXING NOW, AND WHY THE DEFAULT MATTERS MOST
 *
 * The models DO carry tenancy — `companyId: { type: 'string', required: true }`
 * on both SecondaryMarketListing and SecondaryTransaction — so unlike #1073,
 * #1044 and #1159 (where the column itself was absent and the issue was
 * therefore unfixable as scoping work), there is something real to compare
 * against. This is a #1188 "the check is missing" case, not a
 * "nothing to check against" case.
 *
 * The trap in fixing a service with no callers is the DEFAULT. Threading an
 * optional `companyId` that confines only when supplied reproduces the exact
 * landmine the issue warns about: whoever wires up a controller later gets
 * unscoped behaviour by omission, and their tests pass. So the contract here
 * is explicit three-state, and the test that matters most is the one asserting
 * that OMITTING the company is refused rather than treated as "all companies".
 *
 * Three-state, matching #916 and the #1121 fix:
 *   concrete id -> confine to that company
 *   PLATFORM    -> the explicit sentinel for a deliberate cross-company read
 *   undefined   -> REFUSED (this is the anti-landmine case)
 *
 * `undefined` being refused rather than permissive is the whole point. It is
 * the inverse of the #1146 shape, where an absent filter value matched
 * everything instead of nothing.
 *
 * Severity if wired up as-is: these rows carry seller identity, pricing, and
 * the full interestedBuyers list, and the mutating methods withdraw, complete,
 * cancel and approve secondary-market transactions — real money movement on a
 * cap table.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  count: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const service = require('../../services/secondaryTransactionService');

const OWN = 'ainative-studio';
const VICTIM = 'spacetime-industries';

const victimListing = (over = {}) => ({
  _id: 'listing-victim',
  companyId: VICTIM,
  sellerId: 'VICTIM_SELLER',
  shareClassId: 'sc-1',
  numberOfShares: 1000,
  askingPrice: 50000,
  status: 'active',
  interestedBuyers: [{ buyerId: 'VICTIM_BUYER', buyerName: 'VICTIM_BUYER_NAME' }],
  ...over,
});

const victimTransaction = (over = {}) => ({
  _id: 'txn-victim',
  companyId: VICTIM,
  sellerId: 'VICTIM_SELLER',
  buyerId: 'VICTIM_BUYER',
  status: 'pending',
  numberOfShares: 500,
  pricePerShare: 50,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.findByIdAndUpdate.mockImplementation(async (_t, _id, update) => ({ ...update }));
});

describe('Issue #1179 — listing reads and writes are confined by company', () => {
  beforeEach(() => {
    databaseAdapter.findById.mockResolvedValue(victimListing());
  });

  it('getListingById refuses another company\'s listing', async () => {
    const result = await service.getListingById('listing-victim', OWN);

    // Null rather than throwing, matching the method's existing contract of
    // returning null for a missing listing — so a caller cannot distinguish
    // "does not exist" from "not yours" and enumerate ids.
    expect(result).toBeNull();
  });

  it('getListingById does not leak the seller or buyer list', async () => {
    // The row carries sellerId, pricing and the full interestedBuyers list, so
    // asserting on the returned payload is the real check.
    const result = await service.getListingById('listing-victim', OWN);

    expect(JSON.stringify(result)).not.toContain('VICTIM_SELLER');
    expect(JSON.stringify(result)).not.toContain('VICTIM_BUYER_NAME');
  });

  it('updateListing refuses to mutate another company\'s listing', async () => {
    const result = await service.updateListing('listing-victim', { askingPrice: 1 }, OWN);

    expect(result).toBeNull();
    // A refusal that arrives after the write has run has already mutated
    // another company's listing.
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('withdrawListing refuses another company\'s listing', async () => {
    await expect(service.withdrawListing('listing-victim', 'user-1', OWN))
      .rejects.toThrow('Listing not found');

    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('expressInterest refuses another company\'s listing', async () => {
    // Without this, a buyer at any company could both write into another
    // tenant's interestedBuyers array AND read the whole listing back out of
    // the response.
    await expect(service.expressInterest({
      listingId: 'listing-victim', buyerId: 'b1', buyerName: 'B', companyId: OWN,
    })).rejects.toThrow('Listing not found');

    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

describe('Issue #1179 — transaction reads and writes are confined by company', () => {
  beforeEach(() => {
    databaseAdapter.findById.mockResolvedValue(victimTransaction());
  });

  it('getTransactionById refuses another company\'s transaction', async () => {
    const result = await service.getTransactionById('txn-victim', OWN);

    expect(result).toBeNull();
  });

  it.each([
    ['completeTransaction', (co) => service.completeTransaction('txn-victim', {}, co)],
    ['cancelTransaction', (co) => service.cancelTransaction('txn-victim', 'why', 'u1', co)],
    ['approveTransaction', (co) => service.approveTransaction('txn-victim', { status: 'approved' }, co)],
  ])('%s refuses another company\'s transaction and writes nothing', async (_name, invoke) => {
    await expect(invoke(OWN)).rejects.toThrow('Transaction not found');

    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('generateTransactionReport refuses another company\'s transaction', async () => {
    // Not named in the issue, but it is a by-ID read of the same row and
    // discloses the same seller/buyer/pricing detail in report form.
    await expect(service.generateTransactionReport('txn-victim', OWN))
      .rejects.toThrow('Transaction not found');
  });
});

describe('Issue #1179 — the anti-landmine case: omitting the company is REFUSED', () => {
  // This is the most important group in the file. The service has no callers,
  // so whoever wires up a controller later will reach for these methods. If an
  // omitted companyId meant "any company", their code would be unscoped by
  // default and their tests would pass — which is precisely the landmine the
  // issue was filed to prevent, reintroduced by the fix itself.
  beforeEach(() => {
    databaseAdapter.findById.mockResolvedValue(victimListing());
  });

  it.each([
    ['getListingById', () => service.getListingById('listing-victim')],
    ['updateListing', () => service.updateListing('listing-victim', { askingPrice: 1 })],
  ])('%s with no company argument does not return or mutate the row', async (_name, invoke) => {
    const result = await invoke();

    expect(result).toBeNull();
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['withdrawListing', () => service.withdrawListing('listing-victim', 'u1')],
    ['expressInterest', () => service.expressInterest({ listingId: 'listing-victim', buyerId: 'b' })],
  ])('%s with no company argument throws rather than proceeding', async (_name, invoke) => {
    await expect(invoke()).rejects.toThrow();

    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('transaction methods with no company argument are refused too', async () => {
    databaseAdapter.findById.mockResolvedValue(victimTransaction());

    expect(await service.getTransactionById('txn-victim')).toBeNull();
    await expect(service.completeTransaction('txn-victim')).rejects.toThrow();
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

describe('Issue #1179 — a deliberate cross-company read needs an explicit sentinel', () => {
  it('PLATFORM reads another company\'s listing', async () => {
    // Platform support operations stay possible, but only by naming the
    // intent. An exported sentinel means a future caller has to write
    // something deliberate rather than omit an argument.
    databaseAdapter.findById.mockResolvedValue(victimListing());

    const result = await service.getListingById('listing-victim', service.PLATFORM);

    expect(result).not.toBeNull();
    expect(result.companyId).toBe(VICTIM);
  });

  it('PLATFORM is exported and is not a plausible companyId', async () => {
    // If PLATFORM were a bare string like 'platform', a company that happened
    // to be named that would silently gain cross-tenant access.
    expect(service.PLATFORM).toBeDefined();
    expect(typeof service.PLATFORM).toBe('symbol');
  });
});

describe('Issue #1179 — own-company access still works (anti-vacuity)', () => {
  it('getListingById returns the caller\'s own listing', async () => {
    databaseAdapter.findById.mockResolvedValue(victimListing({ companyId: OWN }));

    const result = await service.getListingById('listing-own', OWN);

    expect(result).not.toBeNull();
    expect(result.companyId).toBe(OWN);
  });

  it('updateListing mutates the caller\'s own listing', async () => {
    databaseAdapter.findById.mockResolvedValue(victimListing({ companyId: OWN }));

    await service.updateListing('listing-own', { askingPrice: 60000 }, OWN);

    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
    const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(update.askingPrice).toBe(60000);
  });

  it('withdrawListing withdraws the caller\'s own listing', async () => {
    databaseAdapter.findById.mockResolvedValue(victimListing({ companyId: OWN }));

    await service.withdrawListing('listing-own', 'u1', OWN);

    const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(update.status).toBe('withdrawn');
  });

  it('completeTransaction completes the caller\'s own transaction', async () => {
    databaseAdapter.findById.mockResolvedValue(victimTransaction({ companyId: OWN }));

    await service.completeTransaction('txn-own', {}, OWN);

    const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(update.status).toBe('completed');
  });

  it('a missing row is still "not found", not "not yours"', async () => {
    // The refusal and the genuine-absence paths must stay indistinguishable,
    // otherwise the error message becomes an id oracle.
    databaseAdapter.findById.mockResolvedValue(null);

    expect(await service.getListingById('nope', OWN)).toBeNull();
    await expect(service.completeTransaction('nope', {}, OWN))
      .rejects.toThrow('Transaction not found');
  });
});

describe('Issue #1179 — untenanted rows are refused (#970)', () => {
  it('a listing with no companyId is not returned to a tenant', async () => {
    // companyId is required:true on both models, so this should not occur —
    // but if a row predates the constraint, indeterminable tenancy is denied
    // rather than shared.
    databaseAdapter.findById.mockResolvedValue({ _id: 'orphan', status: 'active', sellerId: 'X' });

    expect(await service.getListingById('orphan', OWN)).toBeNull();
  });
});

describe('Issue #1179 — list methods keep their existing filter behaviour', () => {
  it('getListings still filters by the companyId it is given', async () => {
    databaseAdapter.find.mockResolvedValue([]);

    await service.getListings({ companyId: OWN });

    const [, query] = databaseAdapter.find.mock.calls[0];
    expect(query.companyId).toBe(OWN);
  });
});
