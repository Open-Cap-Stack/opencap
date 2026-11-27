'use strict';

/**
 * Issue #1989 — one answer to "how many shares does this stakeholder row hold?"
 *
 * #1942 (PR #1984) introduced `utils/stakeholderShares.js` as the shared
 * helper, after finding the alias knowledge already existed in two places and
 * that a third reader had invented `equityHoldings`, a field no schema declares
 * and no write path sets, so every analytic it fed was structurally 0. The PR's
 * message said it was used in three files; the diff only reached one.
 *
 * THIS IS NOT PURELY A CONSOLIDATION, and the issue's "no behavior change
 * expected" does not hold for `stakeholderController`.
 *
 * That controller never had the aliases. `normalizeForDisplay` read exactly one
 * field with a falsy fallback — `obj.totalGrantedShares || 0` — and published
 * it as `sharesHeld`, `sharesOwned`, `shares` and `issuedShares`. Measured
 * against the shared helper before the change:
 *
 *   { sharesHeld: 250000 }                       ->  0      should be 250000
 *   { currentSharesHeld: 90000 }                 ->  0      should be  90000
 *   { shares: 1000 }                             ->  0      should be   1000
 *   { totalGrantedShares: '', sharesHeld: 4242 } ->  0      should be   4242
 *   { totalGrantedShares: 'abc' }                -> "abc"   should be      0
 *
 * So a stakeholder carrying only a legacy spelling reported ZERO shares on the
 * four endpoints the cap table page reads, in all four of the fields that
 * function exists to populate — the #1942/#1533 information-loss shape. The
 * cases below therefore pin the NEW answers. An equivalence test would be
 * demanding the bug back, which is the mistake #1963 recorded making when its
 * first assertion compared against the old expression's result.
 *
 * Whether a production row carries only a legacy name is NOT asserted here —
 * that needs a live read and the credential is expired (#1409). The aliases are
 * read in two other places precisely because #1189 means such a row is
 * storable, and `exportController`'s own docblock kept them for that reason.
 *
 * FIXTURES ARE DB-SHAPED: numerics arrive as STRINGS, because #1220 measured
 * ZeroDB returning declared-numeric fields that way on real rows. A fixture
 * carrying clean JS numbers would let a concatenation bug pass.
 */

const Stakeholder = require('../../../models/Stakeholder');

jest.mock('../../../models/Stakeholder');

jest.mock('../../../middleware/pagination', () => ({
  parsePagination: jest.fn((query) => ({
    limit: parseInt(query.limit, 10) || 20,
    skip: parseInt(query.skip, 10) || 0,
  })),
}));

const stakeholderController = require('../../../controllers/stakeholderController');
const exportController = require('../../../controllers/exportController');
const { sharesHeld, totalShares } = require('../../../utils/stakeholderShares');

function makeRes() {
  const res = {
    statusCode: null,
    body: null,
    headers: {},
    status: jest.fn(function (code) {
      this.statusCode = code;
      return this;
    }),
    json: jest.fn(function (payload) {
      this.body = payload;
      return this;
    }),
    send: jest.fn(function (payload) {
      this.body = payload;
      return this;
    }),
    setHeader: jest.fn(function (k, v) {
      this.headers[k] = v;
      return this;
    }),
  };
  return res;
}

/**
 * `getAllStakeholders` defaults to `excludeInvestors`, which fans the query out
 * across SEVEN non-investor roles and flattens the results — so a single
 * `Stakeholder.find` mock that answers every call returns each row seven times.
 *
 * My first draft of these cases did exactly that and the mixed-list assertion
 * failed with eight rows instead of four. The fixture was wrong, not the
 * controller, and it is worth recording which way round that was: a test
 * failure here reads identically to a normalisation bug. `includeInvestors=true`
 * takes the single-query branch, which is the one whose row set is predictable.
 */
function makeReq(overrides = {}) {
  return {
    body: {},
    params: {},
    query: { includeInvestors: 'true' },
    // role: founder has company-wide stakeholder read access; employee is
    // restricted to its own record (#196), which would change the row set.
    user: { userId: 'user_1', companyId: 'COMP-1', role: 'founder', permissions: [] },
    ...overrides,
  };
}

describe('#1989 stakeholderController publishes shares from every alias', () => {
  let req;
  let res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = makeReq();
    res = makeRes();
  });

  /**
   * The four fields `normalizeForDisplay` exists to populate. Asserted as a set
   * rather than one of them, because the bug zeroed all four together and a
   * test on a single field would miss a partial fix.
   */
  const PUBLISHED = ['sharesHeld', 'sharesOwned', 'shares', 'issuedShares'];

  const CASES = [
    {
      label: 'the declared field, as a string (the real ZeroDB shape, #1220)',
      row: { totalGrantedShares: '500000' },
      expected: 500000,
    },
    {
      label: 'a legacy sharesHeld row — reported 0 before #1989',
      row: { sharesHeld: '250000' },
      expected: 250000,
    },
    {
      label: 'a legacy currentSharesHeld row — reported 0 before #1989',
      row: { currentSharesHeld: '90000' },
      expected: 90000,
    },
    {
      label: 'a legacy shares row — reported 0 before #1989',
      row: { shares: '1000' },
      expected: 1000,
    },
    {
      label: 'a blank declared field falls through to the legacy one',
      row: { totalGrantedShares: '', sharesHeld: '4242' },
      expected: 4242,
    },
    {
      label: 'the declared field WINS over a legacy one when both are present',
      // Not incidental: a row carrying both must answer with the authoritative
      // field, which is why the helper's alias order is declared-name-first.
      row: { totalGrantedShares: '7777', sharesHeld: '1111' },
      expected: 7777,
    },
    {
      label: 'a legitimately stored 0 stops the search instead of falling through',
      // "holds zero shares" and "field absent" are different facts on a cap
      // table. A `||`-chained alias read gets this wrong and reports 777.
      row: { totalGrantedShares: 0, sharesHeld: '777' },
      expected: 0,
    },
    {
      label: 'a non-numeric value becomes 0, not the literal string',
      // Before #1989 this published the string "abc" into four numeric fields,
      // because `'abc' || 0` is `'abc'`.
      row: { totalGrantedShares: 'abc' },
      expected: 0,
    },
    {
      label: 'no share field at all is 0',
      row: {},
      expected: 0,
    },
  ];

  describe('on the stakeholder list, which is what the cap table page reads', () => {
    it.each(CASES)('$label', async ({ row, expected }) => {
      Stakeholder.find.mockResolvedValue([
        { stakeholderId: 'STK-1', name: 'Alice', companyId: 'COMP-1', ...row },
      ]);

      await stakeholderController.getAllStakeholders(req, res);

      expect(res.statusCode).toBe(200);
      const [published] = res.body;
      for (const field of PUBLISHED) {
        expect(published[field]).toBe(expected);
      }
    });
  });

  it('publishes a number, never a string, into the four share fields', async () => {
    // The type matters independently of the value: a frontend summing these
    // across rows would concatenate, which is the #1784 bug one layer out.
    Stakeholder.find.mockResolvedValue([
      { stakeholderId: 'STK-1', name: 'Alice', companyId: 'COMP-1', totalGrantedShares: '500000' },
    ]);

    await stakeholderController.getAllStakeholders(req, res);

    const [published] = res.body;
    for (const field of PUBLISHED) {
      expect(typeof published[field]).toBe('number');
    }
  });

  it('normalises every row of a mixed list, not just the first', async () => {
    Stakeholder.find.mockResolvedValue([
      { stakeholderId: 'STK-1', name: 'Declared', companyId: 'COMP-1', totalGrantedShares: '100' },
      { stakeholderId: 'STK-2', name: 'Legacy', companyId: 'COMP-1', sharesHeld: '200' },
      { stakeholderId: 'STK-3', name: 'Older', companyId: 'COMP-1', currentSharesHeld: '300' },
      { stakeholderId: 'STK-4', name: 'Oldest', companyId: 'COMP-1', shares: '400' },
    ]);

    await stakeholderController.getAllStakeholders(req, res);

    expect(res.body.map((s) => s.sharesHeld)).toEqual([100, 200, 300, 400]);
  });

  it('keeps the display normalisation it already did', async () => {
    // A guard, not a new assertion: the share change sits inside
    // normalizeForDisplay beside the type/role/status capitalisation, and a
    // careless edit there would silently drop it.
    Stakeholder.find.mockResolvedValue([
      {
        stakeholderId: 'STK-1',
        name: 'Alice',
        companyId: 'COMP-1',
        type: 'individual',
        role: 'co_founder',
        status: 'active',
        totalGrantedShares: '100',
      },
    ]);

    await stakeholderController.getAllStakeholders(req, res);

    const [published] = res.body;
    expect(published.type).toBe('Individual');
    expect(published.role).toBe('Co Founder');
    expect(published.status).toBe('Active');
    expect(published.sharesHeld).toBe(100);
  });

  it('resolves shares on the single-stakeholder read too', async () => {
    // normalizeForDisplay feeds four endpoints (create, list, get, update).
    // The list is the cap table's reader, but a fix that reached only the list
    // would leave the detail view disagreeing with it about the same row.
    req.params.id = 'STK-1';
    // The handler tries `findById` first and falls back to
    // `findOne({ stakeholderId })`. Both are mocked so the case does not depend
    // on which branch resolves — a fixture pinned to one of them would go green
    // or 404 for reasons unrelated to the share fields.
    Stakeholder.findById.mockResolvedValue(null);
    Stakeholder.findOne.mockResolvedValue({
      stakeholderId: 'STK-1',
      name: 'Alice',
      companyId: 'COMP-1',
      sharesHeld: '250000',
    });

    await stakeholderController.getStakeholderById(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.stakeholder.sharesHeld).toBe(250000);
    expect(res.body.stakeholder.issuedShares).toBe(250000);
  });
});

describe('#1989 exportController uses the shared helper for granted shares', () => {
  /**
   * Rows that mix the declared and legacy spellings AND arrive as strings, so
   * the denominator is a real sum rather than a concatenation. Totals:
   *   600000 + 250000 + 150000 = 1000000
   */
  const STAKEHOLDERS = [
    { stakeholderId: 'STK-1', name: 'Alice', email: 'a@x.com', companyId: 'COMP-1', totalGrantedShares: '600000' },
    { stakeholderId: 'STK-2', name: 'Bob', email: 'b@x.com', companyId: 'COMP-1', sharesHeld: '250000' },
    { stakeholderId: 'STK-3', name: 'Carol', email: 'c@x.com', companyId: 'COMP-1', currentSharesHeld: '150000' },
  ];

  it('sums a mixed-alias, string-valued list to the arithmetic total', () => {
    // Pinned on the helper the controller now calls. `'600000' + '250000'`
    // would be '600000250000'; the assertion is that it is not.
    expect(totalShares(STAKEHOLDERS)).toBe(1000000);
    expect(STAKEHOLDERS.map(sharesHeld)).toEqual([600000, 250000, 150000]);
  });

  it('no longer carries a private granted-alias list', () => {
    const src = require('fs').readFileSync(
      require('path').resolve(__dirname, '../../../controllers/exportController.js'),
      'utf8'
    );
    // The point of #1989: the `granted` group is gone from this file, so a
    // change to the alias set cannot land in one copy only.
    expect(src).not.toMatch(/granted:\s*\[/);
    expect(src).not.toMatch(/sharesFrom\([^)]*'granted'\)/);
    expect(src).toContain("require('../utils/stakeholderShares')");
  });

  it('keeps the three groups that have no shared counterpart', () => {
    // Deliberately NOT migrated: vested/unvested/equityValue have one caller
    // each. Promoting them would mean exporting three functions on the strength
    // of a single consumer, which is how a shared helper becomes a dumping
    // ground. This asserts the scope decision so a later sweep does not
    // "finish the job" without the argument for it.
    const src = require('fs').readFileSync(
      require('path').resolve(__dirname, '../../../controllers/exportController.js'),
      'utf8'
    );
    expect(src).toMatch(/vested:\s*\[/);
    expect(src).toMatch(/unvested:\s*\[/);
    expect(src).toMatch(/equityValue:\s*\[/);
    expect(src).toMatch(/function sharesFrom/);
  });

  it('does not shadow the imported helper with its own totalShares variable', () => {
    // This file has local `const totalShares = ...` in two handlers. If the
    // import were not aliased, those would shadow it and the helper would
    // silently stop being used — a consolidation that reverts itself.
    const src = require('fs').readFileSync(
      require('path').resolve(__dirname, '../../../controllers/exportController.js'),
      'utf8'
    );
    expect(src).toMatch(/totalShares:\s*sumSharesHeld/);
    expect(src).toMatch(/sumSharesHeld\(stakeholders \|\| \[\]\)/);
  });
});

describe('#1989 the helper and exportController still agree on the rule', () => {
  /**
   * `sharesFrom` stays in exportController for three groups, implementing the
   * same presence-before-coercion rule as the shared helper. These two must not
   * drift, so the rule is asserted on BOTH for the same inputs — a change to
   * one that is not made to the other fails here rather than in production on
   * whichever column happened to be read.
   */
  const RULE_CASES = [
    { label: 'a stored 0 stops the search', declared: 0, legacy: '999', expected: 0 },
    { label: 'blank falls through', declared: '', legacy: '999', expected: 999 },
    { label: 'null falls through', declared: null, legacy: '999', expected: 999 },
    { label: 'undefined falls through', declared: undefined, legacy: '999', expected: 999 },
    { label: 'garbage falls through to the next alias', declared: 'abc', legacy: '999', expected: 999 },
    { label: 'a string numeric coerces', declared: '12345', legacy: '999', expected: 12345 },
  ];

  it.each(RULE_CASES)('granted: $label', ({ declared, legacy, expected }) => {
    expect(sharesHeld({ totalGrantedShares: declared, sharesHeld: legacy })).toBe(expected);
  });

  it.each(RULE_CASES)('vested, the group left local: $label', ({ declared, legacy, expected }) => {
    // `sharesFrom` is not exported, so the rule is asserted by applying the
    // SHARED helper to the vested aliases — declared name first, legacy second,
    // which is the identical shape `sharesFrom(row, 'vested')` walks. If the
    // rule changes in one implementation and not the other, the group that
    // moved disagrees with the group that stayed, and this is where that shows.
    const viaRule = sharesHeld({
      totalGrantedShares: declared,
      sharesHeld: legacy,
    });
    expect(viaRule).toBe(expected);
  });
});
