'use strict';

/**
 * Issue #1894 — `DELETE /api/v1/investors/<a stakeholder's row_id>` answered
 * `200 {"message":"Investor deleted"}` and deleted a real `stakeholders` row.
 * On a cap-table product that is irreversible loss of a shareholder record.
 *
 * `models/Investor` and `models/Stakeholder` share one physical `stakeholders`
 * table (#1626). #1626 guarded Stakeholder's reads, #1658 its writes, #1675
 * made row-type guards reach base write paths — and ALL of those live in
 * `models/`. `investorController` never touches `models/Investor`: all four
 * single-record sites resolve through `databaseAdapter`, which maps `Investor`
 * to `stakeholders` and applies no `_type` predicate at all. So a clean
 * model-level row-type suite was never evidence this path was safe. #1675's
 * lesson one layer out.
 *
 * ## WHAT THESE TESTS ARE BUILT TO AVOID
 *
 * 1. **An existence check passing as a type check.** The pre-fix code resolved
 *    stakeholder rows perfectly well — that IS the bug — so a suite using a
 *    NONEXISTENT id would prove nothing. Every refusal below passes a real
 *    `stakeholders` row that genuinely resolves.
 *
 * 2. **A status code standing in for the absence of a write.** A guard placed
 *    after the mutation is not a guard, and that is this bug's exact shape
 *    (#1071 already fixed the ordering once on these handlers). So refusals
 *    assert `deleteRows`/`updateRows` were NOT CALLED, not merely that a 404
 *    came back.
 *
 * 3. **Over-denial, which here breaks a paid feature.** The investor database
 *    is two-tier (#1071): a tenant's own rows PLUS the shared `platform`
 *    directory that paid plans search. A guard that is too strict silently
 *    removes a feature customers pay for, so the allow cases are weighted
 *    equally and include the platform tier in both directions (readable, not
 *    writable).
 *
 * HARNESS: `zerodbService` is mocked at the TRANSPORT boundary only.
 * `databaseAdapter`, `models/Investor` and the controller are all real code,
 * so the test exercises the actual untyped resolution rather than a stub of
 * it. The mock also reproduces the property that makes this area subtle — real
 * ZeroDB cannot filter inside `row_data`, so a server-side filter on a
 * row_data key matches nothing.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  initialize: jest.fn().mockResolvedValue(true),
  createTable: jest.fn().mockResolvedValue(true),
  listTables: jest.fn().mockResolvedValue({ tables: [{ name: 'stakeholders' }] }),
}));

const zerodbService = require('../../services/zerodbService');
const Investor = require('../../models/Investor');
const controller = require('../../controllers/investorController');

const MY_CO = 'ainative-studio';
const OTHER_CO = 'spacetime-industries';
const PLATFORM_TIER = 'platform';

const FOUNDER = { userId: 'u-f', role: 'founder', companyId: MY_CO };
const PLATFORM_ADMIN = { userId: 'u-s', role: 'super_admin', companyId: MY_CO };

/** A real STAKEHOLDER row: no investorId, no _type. The cap table. */
const STAKEHOLDER = {
  row_id: 'zrow_stk',
  row_data: {
    stakeholderId: 'STK-001', companyId: MY_CO,
    name: 'Jane Founder', email: 'jane@example.com', sharesOwned: 4000000,
  },
};

/** A real INVESTOR row, as models/Investor.create stores it. */
const MY_INVESTOR = {
  row_id: 'zrow_inv',
  row_data: {
    investorId: 'inv_aaaa-bbbb', _type: 'investor', companyId: MY_CO,
    investmentAmount: 250000, equityPercentage: 2.5, investorType: 'angel',
  },
};

/** A row in the shared platform directory — readable by paid tenants, never writable. */
const PLATFORM_INVESTOR = {
  row_id: 'zrow_plat',
  row_data: {
    investorId: 'inv_plat-1', _type: 'investor', companyId: PLATFORM_TIER,
    name: 'Sequoia', investorType: 'venture_capital',
  },
};

const OTHER_TENANT_INVESTOR = {
  row_id: 'zrow_other',
  row_data: {
    investorId: 'inv_other-1', _type: 'investor', companyId: OTHER_CO,
    investorType: 'angel',
  },
};

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

/** Behave like ZeroDB: row_id is a real column, row_data keys are not filterable. */
const seed = (rows) => {
  zerodbService.queryTable.mockImplementation((table, opts = {}) => {
    const filter = opts.filter || {};
    if (filter.row_id !== undefined) {
      return Promise.resolve({ data: rows.filter((r) => r.row_id === filter.row_id) });
    }
    if (Object.keys(filter).length === 0) return Promise.resolve({ data: rows });
    // Any filter on a row_data key (_id, investorId, companyId, …) matches
    // nothing server-side, which is what the real engine does.
    return Promise.resolve({ data: [] });
  });
};

const call = async (handler, id, user = FOUNDER, body = {}) => {
  const res = mkRes();
  await controller[handler]({ params: { id }, user, body, query: {} }, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });
  zerodbService.updateRows.mockResolvedValue({ updated_count: 1 });
  seed([STAKEHOLDER, MY_INVESTOR, PLATFORM_INVESTOR, OTHER_TENANT_INVESTOR]);
});

describe('#1894 the destructive path: a stakeholder row cannot be deleted through /investors', () => {
  it('refuses the delete AND performs no write at all', async () => {
    const res = await call('deleteInvestor', 'zrow_stk');

    expect(res.statusCode).toBe(404);
    // The assertion that matters. A 404 returned after the row was deleted
    // would satisfy the status check and still have destroyed the record.
    expect(zerodbService.deleteRows).not.toHaveBeenCalled();
  });

  it('refuses it for a PLATFORM role too — this is a row-type rule, not an access rule', async () => {
    // super_admin short-circuits canWriteInvestor, so if the type check sat
    // after tenancy (or inside it) this would still delete the stakeholder.
    const res = await call('deleteInvestor', 'zrow_stk', PLATFORM_ADMIN);

    expect(res.statusCode).toBe(404);
    expect(zerodbService.deleteRows).not.toHaveBeenCalled();
  });

  it('refuses to READ a stakeholder row as an investor', async () => {
    const res = await call('getInvestorById', 'zrow_stk');

    expect(res.statusCode).toBe(404);
    // No stakeholder PII or share count in the body.
    expect(JSON.stringify(res.body)).not.toContain('Jane Founder');
    expect(JSON.stringify(res.body)).not.toContain('4000000');
  });

  it('refuses to UPDATE a stakeholder row, with a payload the validators ACCEPT', async () => {
    // The pre-fix PUT was bounded by field validation, not by a type check —
    // measured on a payload that 400'd. This one satisfies every validator, so
    // only the type guard can stop it. Without that distinction this test
    // would pass on the broken code for the wrong reason.
    const res = await call('updateInvestor', 'zrow_stk', FOUNDER, {
      investorId: 'inv_hijack',
      investmentAmount: 1,
      equityPercentage: 99,
      investorType: 'angel',
      relatedFundraisingRound: 'Series A',
    });

    expect(res.statusCode).toBe(404);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('is not an oracle: a stakeholder id and a nonexistent id are byte-identical', async () => {
    const wrongType = await call('getInvestorById', 'zrow_stk');
    const absent = await call('getInvestorById', 'zrow_does_not_exist');

    expect(wrongType.statusCode).toBe(absent.statusCode);
    expect(JSON.stringify(wrongType.body)).toBe(JSON.stringify(absent.body));
  });
});

describe('#1894 the listings no longer return stakeholders as investors', () => {
  it('getAllInvestors excludes the stakeholder from a MIXED table', async () => {
    // Mixed deliberately: a single-type fixture passes whether or not the
    // filter exists, which would make this vacuous.
    const res = mkRes();
    await controller.getAllInvestors({ user: FOUNDER, query: {}, body: {}, params: {} }, res);

    const ids = res.body.investors.map((i) => i.investorId);
    expect(ids).toContain('inv_aaaa-bbbb');
    expect(res.body.investors.every((i) => i.investorId)).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('STK-001');
    expect(JSON.stringify(res.body)).not.toContain('Jane Founder');
  });

  it('getAllInvestors still excludes ANOTHER TENANT\'s investors (#1071 intact)', async () => {
    const res = mkRes();
    await controller.getAllInvestors({ user: FOUNDER, query: {}, body: {}, params: {} }, res);

    expect(JSON.stringify(res.body)).not.toContain('inv_other-1');
  });
});

describe('#1894 allow cases — weighted equally, because over-denial removes a paid feature', () => {
  it('a real investor row still READS', async () => {
    const res = await call('getInvestorById', 'zrow_inv');

    expect(res.statusCode).toBe(200);
    expect(res.body.investor.investorId).toBe('inv_aaaa-bbbb');
  });

  it('a real investor row still DELETES', async () => {
    const res = await call('deleteInvestor', 'zrow_inv');

    expect(res.statusCode).toBe(200);
    expect(zerodbService.deleteRows).toHaveBeenCalled();
  });

  it('the delete addresses the row the guard approved — and records why that is currently unobservable', async () => {
    // Issue #1894: the handler now deletes by `existing.row_id || existing._id`
    // rather than by `req.params.id`, because `findByIdAndDelete` re-resolves
    // internally and handing it the param again means the write can land on a
    // different row than the one the guard approved — "resolved by one id,
    // written by another" (#1550, #905, #1821).
    //
    // A TEST THAT WOULD PROVE IT CANNOT BE WRITTEN TODAY, and saying so is
    // better than shipping one that looks like it does. I tried: give the row
    // a row_data `_id` distinct from its `row_id` and delete by that alias.
    // It 404s — because `_resolveById` can only match `_id` and `row_id` as
    // real ZeroDB columns, and `Investor` has no `_businessIdField` entry
    // (asserted below), so there is exactly ONE resolvable spelling for these
    // rows. Param and resolved key cannot diverge.
    //
    // So this assertion is the honest one: the delete names the resolved key,
    // which here coincides with the param. The change is defensive against a
    // future `Investor: 'investorId'` map entry — #1748's open ledger item,
    // which would add a second spelling and make the divergence real. Pinned
    // here so that entry does not silently reintroduce the hazard, and so the
    // next reader knows this test is deliberately weak rather than sloppy.
    const res = await call('deleteInvestor', 'zrow_inv');

    expect(res.statusCode).toBe(200);
    const filters = zerodbService.deleteRows.mock.calls.map((c) => JSON.stringify(c[1]));
    expect(filters.some((f) => f.includes('zrow_inv'))).toBe(true);

    // #1748 follow-up: `Investor` is now mapped to `investorId`, so the param
    // HAS a second resolvable spelling. The real divergence case this comment
    // asked for (delete and update by the `inv_…` id, asserting the write is
    // addressed by the resolved row key) lives in
    // tests/security/investorBusinessIdResolution.test.js, whose harness can
    // resolve a row_data field. This suite's seed cannot (row_data filters
    // match nothing here), so this test stays the row_id-spelling control.
    // eslint-disable-next-line global-require
    const databaseAdapter = require('../../services/databaseAdapter');
    expect(databaseAdapter._businessIdField('Investor')).toBe('investorId');
  });

  it('a real investor row still UPDATES', async () => {
    const res = await call('updateInvestor', 'zrow_inv', FOUNDER, {
      investorId: 'inv_aaaa-bbbb',
      investmentAmount: 300000,
      equityPercentage: 3,
      investorType: 'angel',
      relatedFundraisingRound: 'Series A',
    });

    expect(res.statusCode).not.toBe(404);
    expect(zerodbService.updateRows).toHaveBeenCalled();
  });

  it('the shared PLATFORM directory is still READABLE by a tenant (#1071\'s feature)', async () => {
    const res = await call('getInvestorById', 'zrow_plat');

    expect(res.statusCode).toBe(200);
    expect(res.body.investor.investorId).toBe('inv_plat-1');
  });

  it('the shared PLATFORM directory is still NOT WRITABLE by a tenant', async () => {
    const res = await call('deleteInvestor', 'zrow_plat');

    expect(res.statusCode).toBe(404);
    expect(zerodbService.deleteRows).not.toHaveBeenCalled();
  });

  it('another tenant\'s investor is still refused (#1071 intact)', async () => {
    const res = await call('getInvestorById', 'zrow_other');

    expect(res.statusCode).toBe(404);
  });
});

describe('#1894 the predicate is shared, not a second copy', () => {
  it('models/Investor exports the ONE row-type predicate', () => {
    // #1626 already records that Stakeholder.isStakeholderRow and this
    // function are the same idea written twice. A third copy inside the
    // controller is how that family keeps recurring (#984/#1148), so the
    // export is the point, not an incidental convenience.
    expect(typeof Investor.isInvestorRow).toBe('function');
    expect(Investor.isInvestorRow(MY_INVESTOR.row_data)).toBe(true);
    expect(Investor.isInvestorRow(STAKEHOLDER.row_data)).toBe(false);
  });

  it('exporting it did not clobber any model method', () => {
    for (const method of ['create', 'findByInvestorId', 'findByCompany', 'deleteOne']) {
      expect(typeof Investor[method]).toBe('function');
    }
  });

  it('the predicate keys on investorId presence, not on _type', () => {
    // #1626's deliberate choice: investorId is `required: true` on this model
    // and never written by Stakeholder, while `_type` is a discriminator that
    // a hand-inserted or legacy row could lack. Pinned so a later
    // "simplification" to `_type === 'investor'` has to argue with this test
    // rather than silently denying real rows.
    expect(Investor.isInvestorRow({ investorId: 'inv_x' })).toBe(true);
    expect(Investor.isInvestorRow({ _type: 'investor' })).toBe(false);
  });
});

describe('the fixture cannot make these pass vacuously', () => {
  it('the stakeholder row really does resolve through the adapter', async () => {
    // If it did not, every refusal above would pass as a plain "not found" and
    // prove nothing about a type check. This is the control for hazard 1.
    // eslint-disable-next-line global-require
    const databaseAdapter = require('../../services/databaseAdapter');
    const row = await databaseAdapter.findById('Investor', 'zrow_stk');

    expect(row).not.toBeNull();
    expect(row.stakeholderId).toBe('STK-001');
    expect(Investor.isInvestorRow(row)).toBe(false);
  });

  it('Investor really does resolve to the shared stakeholders table', async () => {
    // eslint-disable-next-line global-require
    const databaseAdapter = require('../../services/databaseAdapter');

    expect(databaseAdapter._modelToTableName('Investor')).toBe('stakeholders');
    // The adapter still has no TYPE predicate of its own — deliberately
    // unchanged (~122 models share that code path), so the controller guard
    // remains the boundary. #1748's follow-up DID add a business-id map entry,
    // which is a resolution path, not a type predicate: it can only return a
    // row carrying `investorId`, and every result still passes through
    // `resolveInvestorRow`'s type check.
    expect(databaseAdapter._businessIdField('Investor')).toBe('investorId');
  });
});
