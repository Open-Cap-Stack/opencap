/**
 * SPVInvestor.findBySPV / SPVDocument.findBySPV pagination (#2325).
 *
 * ROOT CAUSE
 *
 * ZeroDBModel.find is a two-argument call, find(query, options), where
 * options.limit/options.skip are the real pagination parameters (see
 * models/base/ZeroDBModel.js:723). Both findBySPV implementations instead
 * merged their ENTIRE second argument into the single query object:
 *
 *   async findBySPV(spvId, filter = {}) {
 *     return baseModel.find.call(baseModel, { spvId, ...filter });
 *   }
 *
 * So a future caller passing `{ limit: 50 }` would ask ZeroDB to match rows
 * whose `limit` FIELD equals 50 — no real row has one — silently returning
 * zero rows instead of a page. Same bug and same fix as #2315's
 * AccountingTransaction.findByCompany.
 *
 * Confirmed latent, not yet firing in production: every current real caller
 * (controllers/SPVInvestor.js:144, controllers/SPVWire.js:206,
 * controllers/SPVDocument.js:123) only ever passes {}, { status: ... }, or a
 * companyId-derived filter — never limit/skip. SPVTimeline.findBySPV already
 * uses the correct two-argument split, and middleware/spvAccessMiddleware.js
 * documents exactly why (it "cannot [push filter into the query]... because
 * it passes { limit } instead") — the fix below closes the same landmine in
 * its two sibling models before a caller trips over it.
 *
 * WHY THIS CANNOT PASS VACUOUSLY
 *
 * Each pagination case asserts limit/skip land in `opts.limit`/`opts.skip`
 * directly (matching ZeroDBModel.find's real destructure), AND that
 * `opts.filter` does NOT carry a `limit`/`skip` key — a fix that merely
 * added `options.limit` without removing it from the merged filter would
 * still produce the original bug (ZeroDB would filter on a `limit` field
 * that also happens to carry a legitimately-passed value), and would fail
 * the `opts.filter.limit` assertion here.
 */

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const zerodbService = require('../../../services/zerodbService');

jest.mock('../../../services/zerodbService');

const SPVInvestor = require('../../../models/SPVInvestor');
const SPVDocument = require('../../../models/SPVDocument');

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.queryTable = jest.fn(async () => ({ data: [] }));
});

describe('SPVInvestor.findBySPV pagination (#2325)', () => {
  it('forwards limit as a query OPTION, not a filter field', async () => {
    await SPVInvestor.findBySPV('spv_1', { limit: 50 });

    const [, opts] = zerodbService.queryTable.mock.calls[0];
    expect(opts.filter).toEqual({ spvId: 'spv_1' });
    expect(opts.filter.limit).toBeUndefined();
    expect(opts.limit).toBe(50);
  });

  it('forwards skip as a query OPTION, not a filter field, alongside a real filter', async () => {
    await SPVInvestor.findBySPV('spv_1', { skip: 20, status: 'committed' });

    const [, opts] = zerodbService.queryTable.mock.calls[0];
    expect(opts.filter).toEqual({ spvId: 'spv_1', status: 'committed' });
    expect(opts.filter.skip).toBeUndefined();
    expect(opts.skip).toBe(20);
  });

  it('still works with the current real usage — a plain status filter, no pagination', async () => {
    await SPVInvestor.findBySPV('spv_1', { status: 'committed' });

    const [, opts] = zerodbService.queryTable.mock.calls[0];
    expect(opts.filter).toEqual({ spvId: 'spv_1', status: 'committed' });
  });

  it('still works with no filter at all', async () => {
    await SPVInvestor.findBySPV('spv_1');

    const [, opts] = zerodbService.queryTable.mock.calls[0];
    expect(opts.filter).toEqual({ spvId: 'spv_1' });
  });

  it('combines skip, limit and a real filter correctly, still scoped by spvId', async () => {
    await SPVInvestor.findBySPV('spv_1', { skip: 10, limit: 25, status: 'wired' });

    const [, opts] = zerodbService.queryTable.mock.calls[0];
    expect(opts.filter).toEqual({ spvId: 'spv_1', status: 'wired' });
    expect(opts.skip).toBe(10);
    expect(opts.limit).toBe(25);
  });
});

describe('SPVDocument.findBySPV pagination (#2325)', () => {
  it('forwards limit as a query OPTION, not a filter field', async () => {
    await SPVDocument.findBySPV('spv_1', { limit: 50 });

    const [, opts] = zerodbService.queryTable.mock.calls[0];
    expect(opts.filter).toEqual({ spvId: 'spv_1' });
    expect(opts.filter.limit).toBeUndefined();
    expect(opts.limit).toBe(50);
  });

  it('forwards skip as a query OPTION, not a filter field, alongside a real filter', async () => {
    await SPVDocument.findBySPV('spv_1', { skip: 5, category: 'Deal documents' });

    const [, opts] = zerodbService.queryTable.mock.calls[0];
    expect(opts.filter).toEqual({ spvId: 'spv_1', category: 'Deal documents' });
    expect(opts.filter.skip).toBeUndefined();
    expect(opts.skip).toBe(5);
  });

  it('still works with no filter at all', async () => {
    await SPVDocument.findBySPV('spv_1');

    const [, opts] = zerodbService.queryTable.mock.calls[0];
    expect(opts.filter).toEqual({ spvId: 'spv_1' });
  });
});
