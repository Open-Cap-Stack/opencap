/**
 * Issue #1302: investorCommunicationService.segmentInvestors never filters by
 * company — and, found while fixing it, never reaches the right table either.
 *
 * ================================ DEFECT 1 ================================
 * The reported bug. `services/investorCommunicationService.js:20-26`:
 *
 *     async segmentInvestors(criteria) {
 *       const query = {};
 *       // Filter by company (via fundraising round)
 *       if (criteria.companyId) {
 *         query.relatedFundraisingRound = { $exists: true };
 *       }
 *
 * The comment claims a company filter. The code tests only that a field
 * EXISTS. `criteria.companyId` is read, found truthy, and discarded — its only
 * effect is to switch on a predicate satisfied by every investor attached to
 * any fundraising round at any company. This is the #1002 shape: a comment
 * asserting a scope the adjacent code does not implement, which is worse than
 * no comment because it tells the next reader the question is settled.
 *
 * The send path is the serious half. It is not a read leak but MIS-DELIVERY:
 * a company sending its own quarterly update could address another company's
 * investors, and `filterByPreferences` does not rescue it — it looks
 * preferences up under the SENDER's companyId, so a foreign investor has no
 * preference row there and falls through the opt-out checks as if they had
 * consented.
 *
 * ================================ DEFECT 2 ================================
 * NOT IN THE ISSUE, and it inverts the severity. The issue asks (sub-question
 * 1) whether `Investor` carries a direct company field or is only reachable
 * via `relatedFundraisingRound`. Answered from the model rather than assumed:
 *
 *   models/Investor.js:39   companyId: { type: 'string', required: true }
 *   models/Investor.js:106  createModel('stakeholders', investorSchema)
 *   models/Investor.js:233  findByCompany(companyId) -> { companyId, _type: 'investor' }
 *
 * So tenancy IS a direct required field, and the round indirection the comment
 * imagined was never needed. But the model writes to the `stakeholders` table
 * behind a `_type: 'investor'` discriminator, while
 * `databaseAdapter._modelToTableName('Investor')` is NOT in the mapping table
 * and falls through to the pluraliser, which yields the singular `investor`:
 *
 *   $ databaseAdapter._modelToTableName('Investor')    -> 'investor'
 *   $ databaseAdapter._modelToTableName('Stakeholder') -> 'stakeholders'
 *
 * That is #1023's class, and `Investor` is NOT in #1023's list. So
 * `segmentInvestors` reads an empty/non-existent table and returns NOTHING
 * today — the cross-tenant leak is LATENT, not live, and would have become
 * live the moment the mapping was corrected. Fixing only the company filter
 * would have left segmentation returning zero investors; fixing only the
 * mapping would have shipped the leak.
 *
 * Corroboration that `stakeholders` is the intended target:
 * `services/fundraisingAnalyticsService.js:199` already passes BOTH
 * `companyId` and `_type: 'investor'` to the same adapter call — the
 * stakeholders-table shape — and therefore returns zero, which is the direct
 * cause of open issue #1080 ("totalRaised: 0 despite real SAFE investments").
 */

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
  _modelToTableName: jest.requireActual('../../services/databaseAdapter')._modelToTableName,
}));

const databaseAdapter = require('../../services/databaseAdapter');
const service = require('../../services/investorCommunicationService');

const OWN = 'ainative-studio';
const OTHER = 'spacetime-industries';

/**
 * Two companies' investors in one result set. The issue explicitly warns that
 * a test asserting only "find was called with SOME company predicate" would
 * pass against the `$exists` bug — so these assert on the OUTPUT rows.
 */
const ROWS = [
  { _id: 'i1', investorId: 'INV-1', companyId: OWN, name: 'Own Angel', email: 'a@own.example', investorType: 'angel', investmentAmount: 50000, relatedFundraisingRound: 'R1', _type: 'investor' },
  { _id: 'i2', investorId: 'INV-2', companyId: OWN, name: 'Own VC', email: 'b@own.example', investorType: 'vc', investmentAmount: 500000, relatedFundraisingRound: 'R1', _type: 'investor' },
  { _id: 'i3', investorId: 'INV-3', companyId: OTHER, name: 'Rival Angel', email: 'x@rival.example', investorType: 'angel', investmentAmount: 75000, relatedFundraisingRound: 'R9', _type: 'investor' },
  { _id: 'i4', investorId: 'INV-4', companyId: OTHER, name: 'Rival VC', email: 'y@rival.example', investorType: 'vc', investmentAmount: 900000, relatedFundraisingRound: 'R9', _type: 'investor' },
];

const names = (rows) => (rows || []).map((r) => r.name).sort();

beforeEach(() => {
  jest.clearAllMocks();
  // The store is deliberately NOT emulating a company filter. Whatever scoping
  // exists has to be the service's own doing, or these tests cannot detect it.
  databaseAdapter.find.mockResolvedValue(ROWS.map((r) => ({ ...r })));
});

describe('#1302 segmentInvestors must return only the named company\'s investors', () => {
  it('excludes another company\'s investors from the result', async () => {
    const out = await service.segmentInvestors({ companyId: OWN });

    expect(names(out)).toEqual(['Own Angel', 'Own VC']);
    expect(names(out)).not.toContain('Rival Angel');
    expect(names(out)).not.toContain('Rival VC');
  });

  it('does not leak a rival\'s investor emails', async () => {
    const out = await service.segmentInvestors({ companyId: OWN });
    const serialised = JSON.stringify(out);

    expect(serialised).not.toContain('rival.example');
    expect(serialised).not.toContain(OTHER);
  });

  it('puts a real company term in the query, not just an $exists probe', async () => {
    await service.segmentInvestors({ companyId: OWN });

    expect(databaseAdapter.find).toHaveBeenCalled();
    const [, query] = databaseAdapter.find.mock.calls[0];
    const serialised = JSON.stringify(query);
    // The bug's signature: a bare existence predicate standing in for a scope.
    expect(serialised).not.toMatch(/relatedFundraisingRound.*\$exists/);
    expect(serialised).toContain(OWN);
  });

  it('refuses rather than returning the platform when no company is given', async () => {
    // "No scope means no rows, never all rows" — the rule
    // investorController:214 already applies. An unscoped segmentation is how
    // the whole platform's investor base becomes one caller's segment.
    await expect(service.segmentInvestors({})).rejects.toThrow(/compan/i);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('still applies the other criteria within the company', async () => {
    const out = await service.segmentInvestors({ companyId: OWN, investorTypes: ['vc'] });

    expect(names(out)).toEqual(['Own VC']);
  });

  it('does not let an investorIds criterion reach outside the company', async () => {
    // Naming a rival's investor id explicitly must not override tenancy — the
    // id is caller-supplied and is not a scope.
    const out = await service.segmentInvestors({ companyId: OWN, investorIds: ['i3', 'i4'] });

    expect(names(out)).toEqual([]);
  });

  it('tolerates a nullish result from the store', async () => {
    databaseAdapter.find.mockResolvedValue(null);
    await expect(service.segmentInvestors({ companyId: OWN })).resolves.toEqual([]);
  });

  it('drops a row carrying no resolvable company rather than treating it as ownerless (#970)', async () => {
    databaseAdapter.find.mockResolvedValue([
      { _id: 'n1', name: 'No Tenancy', investorType: 'angel', _type: 'investor' },
      { _id: 'i1', name: 'Own Angel', companyId: OWN, investorType: 'angel', _type: 'investor' },
    ]);

    const out = await service.segmentInvestors({ companyId: OWN });
    expect(names(out)).toEqual(['Own Angel']);
  });
});

describe('#1302 the send path must not address another company\'s investors', () => {
  // The mis-delivery half. filterByPreferences looks preferences up under the
  // SENDER's companyId, so a foreign investor has no row there and passes the
  // opt-out checks as though they had consented — which is why the company
  // filter has to happen before preferences, not instead of them.
  beforeEach(() => {
    databaseAdapter.findOne.mockResolvedValue(null); // no preference rows at all
  });

  it('excludes foreign investors even with respectPreferences on', async () => {
    const out = await service.segmentInvestors({
      companyId: OWN,
      respectPreferences: true,
      communicationType: 'quarterly_update',
    });

    expect(names(out)).not.toContain('Rival Angel');
    expect(names(out)).not.toContain('Rival VC');
  });

  it('never consults preferences for a foreign investor', async () => {
    // If a rival's row reached filterByPreferences at all, the scope fix is in
    // the wrong place — the foreign row would be being filtered on consent
    // rather than on tenancy.
    await service.segmentInvestors({
      companyId: OWN,
      respectPreferences: true,
      communicationType: 'quarterly_update',
    });

    const looked = JSON.stringify(databaseAdapter.findOne.mock.calls);
    expect(looked).not.toContain('i3');
    expect(looked).not.toContain('i4');
  });
});

describe('#1302 defect 2 — the adapter must reach the table the model writes', () => {
  // models/Investor.js:106 is createModel('stakeholders', ...), and every
  // accessor on it carries `_type: 'investor'`. If the adapter resolves
  // 'Investor' to a different table, segmentation reads nothing at all and the
  // company filter above is untestable in production.
  const actualAdapter = jest.requireActual('../../services/databaseAdapter');

  it('resolves the Investor model to the stakeholders table', () => {
    expect(actualAdapter._modelToTableName('Investor')).toBe('stakeholders');
  });

  it('resolves it to the same table as Stakeholder, since they share one', () => {
    expect(actualAdapter._modelToTableName('Investor'))
      .toBe(actualAdapter._modelToTableName('Stakeholder'));
  });

  it('segmentInvestors carries the _type discriminator', async () => {
    // The stakeholders table holds founders, employees and investors. Without
    // the discriminator, an "investor segment" would include every employee —
    // and a quarterly investor update would be delivered to staff.
    await service.segmentInvestors({ companyId: OWN });

    const [, query] = databaseAdapter.find.mock.calls[0];
    expect(query._type).toBe('investor');
  });

  it('drops a non-investor stakeholder the store returns anyway', async () => {
    // Belt and braces: ZeroDB substring-matches JSON fields on reads (#979),
    // so the discriminator in the filter is not a guarantee on its own.
    databaseAdapter.find.mockResolvedValue([
      { _id: 's1', name: 'An Employee', companyId: OWN, _type: 'employee' },
      { _id: 'i1', name: 'Own Angel', companyId: OWN, investorType: 'angel', _type: 'investor' },
    ]);

    const out = await service.segmentInvestors({ companyId: OWN });
    expect(names(out)).toEqual(['Own Angel']);
  });
});

describe('#1302 the exact-match guard — a sibling tenant prefix must not match', () => {
  // 'ainative-studio' and 'ainative-studio-team' are both real tenants here.
  // ZeroDB substring-matches JSON string fields on reads, so a filter for the
  // former can return rows belonging to the latter (#979/#1071). An in-memory
  // exact comparison is what actually enforces the boundary.
  it('does not return ainative-studio-team rows for an ainative-studio segment', async () => {
    databaseAdapter.find.mockResolvedValue([
      { _id: 'a', name: 'Studio Angel', companyId: 'ainative-studio', investorType: 'angel', _type: 'investor' },
      { _id: 'b', name: 'Team Angel', companyId: 'ainative-studio-team', investorType: 'angel', _type: 'investor' },
    ]);

    const out = await service.segmentInvestors({ companyId: 'ainative-studio' });
    expect(names(out)).toEqual(['Studio Angel']);
  });
});
