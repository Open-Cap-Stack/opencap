/**
 * Issue #903, bug 1: the admin Employee Equity list shows a raw UUID instead of
 * the employee's name for some grants.
 *
 * ROOT CAUSE — not the join #687 fixed, and not inconsistent data
 *
 * #903 reasonably guesses this is #687's stakeholder-vs-userId linkage bug
 * resurfacing in the admin list. It is simpler and more total than that:
 * `getEquityGrants` performs NO name resolution at all. It is
 *
 *     const grants = await databaseAdapter.find('EquityGrant', query);
 *     res.status(200).json(grants);
 *
 * and `createEquityGrant` never denormalises a name onto the row either. So the
 * response carries `employeeId` and nothing else identifying a person, for
 * EVERY row.
 *
 * That explains the "it's inconsistent" observation, which is the part of #903
 * that made it look like a data problem. A freshly-created grant rendered as
 * "Karsten Wade" because the browser still had the name from the Grant Equity
 * dropdown it had just submitted. Reload the page and that row would show a
 * UUID too — there is no name in the payload for any of them. The 4 "broken"
 * rows are not broken rows; they are the normal case, and the 2 that looked
 * fine were the anomaly.
 *
 * So this is a backend gap (the list cannot render a name because the API never
 * sends one), not a frontend mapping bug and not a per-row data defect.
 *
 * THE RESOLUTION PATH, taken from #687's own fix rather than invented
 *
 * `employeeId` on a grant holds a STAKEHOLDER id — that is exactly what #687
 * established ("Karsten Wade's own equity grant used employeeId=f321a619, his
 * stakeholder id, not his userId"). So names come from `Stakeholder`, looked up
 * by `stakeholderId`, which is also what createEquityGrant already does at
 * line 38 for its own purposes.
 *
 * Deliberately NOT a denormalised `employeeName` column on the grant: a name
 * copied at grant time goes stale the moment someone is renamed, and an equity
 * grant is a record people keep for a decade. Resolved on read.
 */

jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  count: jest.fn().mockResolvedValue(0),
}));

jest.mock('../../../services/equityGrantService', () => ({
  calculateVestedShares: jest.fn(() => ({})),
  getGrantSummary: jest.fn(),
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const controller = require('../../../controllers/equityGrantController');

const COMPANY = 'ainative-studio';
const OTHER = 'spacetime-industries';

const USER = { userId: 'u_admin', id: 'u_admin', role: 'admin', companyId: COMPANY, email: 'a@b.c' };

/** Grants carry a STAKEHOLDER id in `employeeId` — #687's finding. */
const GRANTS = [
  { grantId: 'g1', companyId: COMPANY, employeeId: 'f321a619-de90-42c3-8457-444e741c323d', shares: 1000 },
  { grantId: 'g2', companyId: COMPANY, employeeId: 'a2c22778-c4e7-4030-93e7-d004268f7bdc', shares: 2000 },
  // An id with no matching stakeholder — a real possibility, and the row must
  // still be returned rather than dropped.
  { grantId: 'g3', companyId: COMPANY, employeeId: 'orphan-id', shares: 500 },
];

const STAKEHOLDERS = [
  { stakeholderId: 'f321a619-de90-42c3-8457-444e741c323d', companyId: COMPANY, name: 'Karsten Wade', email: 'karsten@example.com' },
  { stakeholderId: 'a2c22778-c4e7-4030-93e7-d004268f7bdc', companyId: COMPANY, name: 'Second Employee', email: 'second@example.com' },
  // Another company's stakeholder whose id PREFIXES one of ours — the #979
  // substring-matching case.
  { stakeholderId: 'orphan-id-extra', companyId: OTHER, name: 'Rival Employee', email: 'rival@other.example' },
];

function mockReqRes(user = USER, query = {}) {
  return {
    req: { params: {}, body: {}, query, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const rowsOf = (res) => {
  const b = res.json.mock.calls[0][0];
  return Array.isArray(b) ? b : (b.data || b.grants || []);
};
const byId = (res, id) => rowsOf(res).find((g) => g.grantId === id);

beforeEach(() => {
  jest.clearAllMocks();
  // Honours one equality key, as ZeroDB does.
  databaseAdapter.find.mockImplementation(async (model, query) => {
    if (model === 'EquityGrant') {
      return GRANTS.filter((g) => !query?.companyId || g.companyId === query.companyId);
    }
    if (model === 'Stakeholder') {
      return STAKEHOLDERS.filter((s) => !query?.companyId || s.companyId === query.companyId);
    }
    return [];
  });
});

describe('#903 the grants list must identify the employee by name', () => {
  it('resolves a name for a grant whose employeeId is a stakeholder id', async () => {
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    expect(byId(res, 'g1').employeeName).toBe('Karsten Wade');
  });

  it('resolves names for ALL rows, not just a recently-created one', async () => {
    // The crux of #903's "it's inconsistent" observation: there was never a
    // name in the payload for any row, so every row should now carry one.
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    expect(byId(res, 'g1').employeeName).toBe('Karsten Wade');
    expect(byId(res, 'g2').employeeName).toBe('Second Employee');
  });

  it('keeps a grant whose employee cannot be resolved, rather than dropping it', async () => {
    // Dropping it would make an equity grant disappear from the cap table to
    // fix a display problem — a far worse outcome than showing an id.
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    const orphan = byId(res, 'g3');
    expect(orphan).toBeDefined();
    expect(orphan.shares).toBe(500);
  });

  it('leaves employeeName absent rather than inventing one for an orphan', async () => {
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    expect(byId(res, 'g3').employeeName).toBeUndefined();
  });

  it('still returns every original grant field', async () => {
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    const g = byId(res, 'g1');
    expect(g.grantId).toBe('g1');
    expect(g.shares).toBe(1000);
    expect(g.employeeId).toBe('f321a619-de90-42c3-8457-444e741c323d');
  });

  it('issues ONE stakeholder read, not one per grant', async () => {
    // N+1 on a cap-table list is how a page that works at 6 rows times out at
    // 600. Resolved with a single scoped read and an in-memory index.
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    const stakeholderReads = databaseAdapter.find.mock.calls.filter((c) => c[0] === 'Stakeholder');
    expect(stakeholderReads.length).toBe(1);
  });
});

describe('#903 name resolution must not cross a company boundary', () => {
  it('scopes the stakeholder read to the caller\'s company', async () => {
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    const [, filter] = databaseAdapter.find.mock.calls.find((c) => c[0] === 'Stakeholder');
    expect(filter.companyId).toBe(COMPANY);
  });

  it('does not resolve a name from another company\'s stakeholder', async () => {
    // 'orphan-id' must NOT be satisfied by 'orphan-id-extra' at another
    // company. ZeroDB substring-matches string fields on reads (#979), so the
    // match has to be exact in memory — otherwise this feature leaks a rival's
    // employee names into our cap table.
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    const serialised = JSON.stringify(rowsOf(res));
    expect(serialised).not.toContain('Rival Employee');
    expect(serialised).not.toContain('rival@other.example');
  });

  it('does not leak an email address into the list', async () => {
    // A name is what the list renders. An email is extra PII the page does not
    // display, so it is not added to a payload that did not carry it before.
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    expect(JSON.stringify(rowsOf(res))).not.toContain('karsten@example.com');
  });

  it('still returns [] for a caller with no company scope', async () => {
    const { req, res } = mockReqRes({ userId: 'u_x', role: 'manager' });
    await controller.getEquityGrants(req, res);

    expect(rowsOf(res)).toEqual([]);
    // And must not have gone looking for stakeholders either.
    expect(databaseAdapter.find.mock.calls.filter((c) => c[0] === 'Stakeholder')).toHaveLength(0);
  });
});

describe('#1064 a grant whose employeeId is a stakeholder ROW_ID must still resolve', () => {
  // Production fact (GRANT-MQ0ERXAR-4ABE6A70): the grant's employeeId holds
  // Ayori Selassie's ZeroDB `row_id` — 87c8e6e8-… — which is NOT equal to her
  // `stakeholderId` (stakeholder_5003b910-…) nor her `_id` (189ac208-…). She
  // is a real, present stakeholder, reachable by row_id. #903's index keyed
  // ONLY on stakeholderId, so her grant rendered as "Unknown Grantee" — live
  // 25,000-share equity with no visible owner.
  //
  // `databaseAdapter.find('Stakeholder', …)` returns each row as
  // `{ ...row_data, row_id }`, so a stakeholder object carries all three id
  // shapes. This is the recurring row_id-vs-_id family (#1784): the join must
  // resolve a reference that matches ANY of stakeholderId / _id / row_id,
  // which is exactly the three shapes the frontend already checks.
  const AYORI_ROW_ID = '87c8e6e8-2a06-4435-82a2-6c0f3e1ee980';
  const AYORI_UNDERSCORE_ID = '189ac208-50c7-4d78-92f0-4c8a90cb5e13';
  const AYORI_STAKEHOLDER_ID = 'stakeholder_5003b910-c1d1-4027-a19b-e2289062ed67';

  // A second stakeholder whose grant references them by `_id`.
  const BOB_ROW_ID = 'rrrr-bob';
  const BOB_UNDERSCORE_ID = '0000-bob-underscore';

  const ROWID_GRANTS = [
    { grantId: 'GRANT-MQ0ERXAR-4ABE6A70', companyId: COMPANY, employeeId: AYORI_ROW_ID, shares: 25000 },
    { grantId: 'g-by-underscore', companyId: COMPANY, employeeId: BOB_UNDERSCORE_ID, shares: 1000 },
    { grantId: 'g-by-stakeholderid', companyId: COMPANY, employeeId: AYORI_STAKEHOLDER_ID, shares: 500 },
  ];

  // Shape as returned by databaseAdapter.find: row_data spread flat with
  // row_id attached, and `_id` present inside row_data.
  const ROWID_STAKEHOLDERS = [
    {
      stakeholderId: AYORI_STAKEHOLDER_ID,
      _id: AYORI_UNDERSCORE_ID,
      row_id: AYORI_ROW_ID,
      companyId: COMPANY,
      name: 'Ayori Selassie',
      email: 'iayori@gmail.com',
    },
    {
      stakeholderId: 'stakeholder_bob',
      _id: BOB_UNDERSCORE_ID,
      row_id: BOB_ROW_ID,
      companyId: COMPANY,
      name: 'Bob Builder',
      email: 'bob@example.com',
    },
  ];

  beforeEach(() => {
    databaseAdapter.find.mockImplementation(async (model, query) => {
      if (model === 'EquityGrant') {
        return ROWID_GRANTS.filter((g) => !query?.companyId || g.companyId === query.companyId);
      }
      if (model === 'Stakeholder') {
        return ROWID_STAKEHOLDERS.filter((s) => !query?.companyId || s.companyId === query.companyId);
      }
      return [];
    });
  });

  it('resolves the name when employeeId matches the stakeholder row_id (the #1064 grant)', async () => {
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    const grant = byId(res, 'GRANT-MQ0ERXAR-4ABE6A70');
    expect(grant).toBeDefined();
    expect(grant.employeeName).toBe('Ayori Selassie');
  });

  it('resolves the name when employeeId matches the stakeholder _id', async () => {
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    expect(byId(res, 'g-by-underscore').employeeName).toBe('Bob Builder');
  });

  it('still resolves the name when employeeId matches the stakeholderId (unbroken path)', async () => {
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    expect(byId(res, 'g-by-stakeholderid').employeeName).toBe('Ayori Selassie');
  });

  it('issues ONE stakeholder read regardless of which id shape each grant uses', async () => {
    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    const stakeholderReads = databaseAdapter.find.mock.calls.filter((c) => c[0] === 'Stakeholder');
    expect(stakeholderReads.length).toBe(1);
  });
});

describe('#1064 row_id/_id resolution must not cross a company boundary', () => {
  const SHARED_ROW_ID = 'shared-row-id';

  it('does not resolve a name from another company via row_id', async () => {
    // The added row_id/_id matching must carry the SAME exact-company guard as
    // the stakeholderId path (#979): a grant at our company must never pick up
    // a rival company's stakeholder name just because an opaque id collides.
    databaseAdapter.find.mockImplementation(async (model, query) => {
      if (model === 'EquityGrant') {
        return [{ grantId: 'g-collide', companyId: COMPANY, employeeId: SHARED_ROW_ID, shares: 10 }]
          .filter((g) => g.companyId === query?.companyId);
      }
      if (model === 'Stakeholder') {
        // The remote (#979 substring match) could hand back a rival row; the
        // in-memory guard must drop it.
        return [
          { stakeholderId: 'stakeholder_rival', _id: 'id_rival', row_id: SHARED_ROW_ID, companyId: OTHER, name: 'Rival Person', email: 'rival@other.example' },
        ].filter((s) => !query?.companyId || true); // simulate the remote leaking cross-company
      }
      return [];
    });

    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    const serialised = JSON.stringify(rowsOf(res));
    expect(serialised).not.toContain('Rival Person');
    // The grant must still be returned, just without a (wrong) name.
    expect(byId(res, 'g-collide')).toBeDefined();
    expect(byId(res, 'g-collide').employeeName).toBeUndefined();
  });
});

describe('#903 a failed stakeholder read must not break the list', () => {
  it('still returns the grants when name resolution fails', async () => {
    // The grants ARE the data; names are an enrichment. Failing the whole
    // request because a secondary lookup failed would take the cap table
    // offline to protect a display nicety.
    databaseAdapter.find.mockImplementation(async (model, query) => {
      if (model === 'EquityGrant') return GRANTS.filter((g) => g.companyId === query.companyId);
      throw new Error('zerodb down');
    });

    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(rowsOf(res)).toHaveLength(3);
  });

  it('returns no names rather than wrong names on a failed read', async () => {
    databaseAdapter.find.mockImplementation(async (model, query) => {
      if (model === 'EquityGrant') return GRANTS.filter((g) => g.companyId === query.companyId);
      throw new Error('zerodb down');
    });

    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    rowsOf(res).forEach((g) => expect(g.employeeName).toBeUndefined());
  });

  it('tolerates a stakeholder row with no name', async () => {
    databaseAdapter.find.mockImplementation(async (model, query) => {
      if (model === 'EquityGrant') return [GRANTS[0]];
      if (model === 'Stakeholder') {
        return [{ stakeholderId: GRANTS[0].employeeId, companyId: COMPANY }];
      }
      return [];
    });

    const { req, res } = mockReqRes();
    await controller.getEquityGrants(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(rowsOf(res)[0].employeeName).toBeUndefined();
  });
});
