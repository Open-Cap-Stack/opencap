/**
 * Export Controller — Unit Tests
 *
 * Tests CSV/XLSX export endpoints for cap table, stakeholders, and documents.
 */

const databaseAdapter = require('../../../services/databaseAdapter');

// Mock databaseAdapter before requiring the controller
jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn(),
}));

const {
  exportCapTable,
  exportStakeholders,
  exportDocuments,
} = require('../../../controllers/exportController');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockRes() {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    setHeader: jest.fn(),
  };
  return res;
}

function mockReq(overrides = {}) {
  return {
    user: { companyId: 'comp-1' },
    query: {},
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// exportCapTable
// ---------------------------------------------------------------------------

describe('exportCapTable', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns a CSV file with correct headers and content-disposition', async () => {
    // Issue #1875: this fixture previously keyed its share classes on `_id`
    // and gave stakeholders a `shareClassId` of their own. Neither shape is
    // reachable in production — a ZeroDB row has no `_id` (#1661), and
    // `models/Stakeholder.js` declares no `shareClassId`. Updated to the real
    // shapes: ShareClass carries its business id `shareClassId`, and the
    // stakeholder-to-class relationship lives on SecurityIssuance.
    //
    // `sharesHeld` is deliberately LEFT on the stakeholders, so this test keeps
    // proving the legacy-alias fallback works for a row that genuinely carries
    // it. Declared-name coverage is in tests/security/exportDeclaredFieldNames.
    databaseAdapter.find
      .mockResolvedValueOnce([
        { stakeholderId: 'sh-1', name: 'Alice', email: 'alice@example.com', role: 'founder', type: 'individual', sharesHeld: 6000 },
        { stakeholderId: 'sh-2', name: 'Bob', email: 'bob@example.com', role: 'investor', type: 'entity', sharesHeld: 4000 },
      ])
      .mockResolvedValueOnce([
        { row_id: 'row-sc-1', shareClassId: 'sc-1', name: 'Common' },
        { row_id: 'row-sc-2', shareClassId: 'sc-2', name: 'Series A' },
      ])
      .mockResolvedValueOnce([
        { stakeholderId: 'sh-1', shareClassId: 'sc-1', numberOfShares: 6000 },
        { stakeholderId: 'sh-2', shareClassId: 'sc-2', numberOfShares: 4000 },
      ]);

    const req = mockReq({ query: { format: 'csv' } });
    const res = mockRes();

    await exportCapTable(req, res);

    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/csv');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="cap-table.csv"');
    expect(res.status).toHaveBeenCalledWith(200);

    const csv = res.send.mock.calls[0][0];
    expect(csv).toContain('Stakeholder,Email,Role,Type,Share Class,Shares Held,Ownership %,Fully Diluted %');
    expect(csv).toContain('Alice');
    expect(csv).toContain('Common');
    expect(csv).toContain('60.00');
    expect(csv).toContain('40.00');
  });

  it('returns xlsx content-type when format=xlsx', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const req = mockReq({ query: { format: 'xlsx' } });
    const res = mockRes();

    await exportCapTable(req, res);

    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="cap-table.xlsx"');
  });

  it('defaults to csv when format is invalid', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const req = mockReq({ query: { format: 'pdf' } });
    const res = mockRes();

    await exportCapTable(req, res);

    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/csv');
  });

  it('handles zero stakeholders gracefully', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const req = mockReq();
    const res = mockRes();

    await exportCapTable(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const csv = res.send.mock.calls[0][0];
    // Should only have the header row
    const lines = csv.trim().split('\n');
    expect(lines).toHaveLength(1);
  });

  it('returns 500 when databaseAdapter throws', async () => {
    databaseAdapter.find.mockRejectedValueOnce(new Error('DB down'));

    const req = mockReq();
    const res = mockRes();

    await exportCapTable(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Failed to export cap table' })
    );
  });

  it('queries with companyId from authenticated user', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const req = mockReq({ user: { companyId: 'comp-42' } });
    const res = mockRes();

    await exportCapTable(req, res);

    expect(databaseAdapter.find).toHaveBeenCalledWith('Stakeholder', { companyId: 'comp-42' });
    expect(databaseAdapter.find).toHaveBeenCalledWith('ShareClass', { companyId: 'comp-42' });
  });

  it('escapes CSV special characters in values', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce([
        { name: 'Alice, Inc.', email: 'a@b.com', role: 'founder', type: 'entity', sharesHeld: 100 },
      ])
      .mockResolvedValueOnce([]);

    const req = mockReq();
    const res = mockRes();

    await exportCapTable(req, res);

    const csv = res.send.mock.calls[0][0];
    expect(csv).toContain('"Alice, Inc."');
  });
});

// ---------------------------------------------------------------------------
// exportStakeholders
// ---------------------------------------------------------------------------

describe('exportStakeholders', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns correct CSV columns for stakeholders', async () => {
    databaseAdapter.find.mockResolvedValueOnce([
      {
        name: 'Carol', email: 'carol@co.com', role: 'employee', type: 'individual',
        status: 'active', sharesHeld: 500, vestedShares: 300, unvestedShares: 200, equityValue: 50000,
      },
    ]);

    const req = mockReq();
    const res = mockRes();

    await exportStakeholders(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const csv = res.send.mock.calls[0][0];
    expect(csv).toContain('Name,Email,Role,Type,Status,Shares Held,Ownership %,Vested,Unvested,Equity Value');
    expect(csv).toContain('Carol');
    expect(csv).toContain('300');
    expect(csv).toContain('200');
    expect(csv).toContain('50000');
  });

  it('returns 500 on database error', async () => {
    databaseAdapter.find.mockRejectedValueOnce(new Error('timeout'));

    const req = mockReq();
    const res = mockRes();

    await exportStakeholders(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Failed to export stakeholders' })
    );
  });
});

// ---------------------------------------------------------------------------
// exportDocuments
// ---------------------------------------------------------------------------

describe('exportDocuments', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns correct CSV columns for documents', async () => {
    // Issue #1377: fixture gained `ownerCompany`; mock answers both calls.
    //
    // exportDocuments used to filter on `{ companyId }` — a field
    // models/Document.js does not declare — so in production it matched
    // nothing and this export was always empty. This test passed anyway,
    // because a mocked adapter returns whatever it is told regardless of the
    // filter, and the fixture carried no tenancy field for the old code to
    // check. Rows are now tenancy-checked in JS (both spellings are written in
    // the wild and ZeroDB has no OR), so an untenanted fixture is correctly
    // excluded by #970 deny-by-default — hence the added `ownerCompany`.
    //
    // `mockResolvedValue` rather than `...Once`: the handler issues one scoped
    // query per spelling and unions them, so a once-mock leaves the second
    // call returning undefined.
    databaseAdapter.find.mockResolvedValue([
      { title: 'SAFE Agreement', type: 'legal', category: 'investment', createdAt: '2026-01-15', size: '2MB', status: 'signed', ownerCompany: 'comp-1' },
    ]);

    const req = mockReq();
    const res = mockRes();

    await exportDocuments(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const csv = res.send.mock.calls[0][0];
    expect(csv).toContain('Title,Type,Category,Uploaded Date,Size,Status');
    expect(csv).toContain('SAFE Agreement');
    expect(csv).toContain('signed');
  });

  it('handles empty document list', async () => {
    // Issue #1377: `mockResolvedValue`, not `...Once` — exportDocuments issues
    // one scoped query per tenancy spelling, so a once-mock would answer only
    // the first and let the previous test's mock satisfy the second.
    databaseAdapter.find.mockResolvedValue([]);

    const req = mockReq();
    const res = mockRes();

    await exportDocuments(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const csv = res.send.mock.calls[0][0];
    const lines = csv.trim().split('\n');
    expect(lines).toHaveLength(1); // header only
  });

  it('returns 500 on database error', async () => {
    databaseAdapter.find.mockRejectedValueOnce(new Error('connection lost'));

    const req = mockReq();
    const res = mockRes();

    await exportDocuments(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Failed to export documents' })
    );
  });
});

// ---------------------------------------------------------------------------
// Company scoping (issue #832 — P0 cross-tenant data exfiltration)
// ---------------------------------------------------------------------------

/**
 * All three exports built their filter as `companyId ? { companyId } : {}`.
 * A caller with no company scope therefore ran an UNCONSTRAINED query and
 * received every row of every company in the database.
 *
 * This was reachable with zero privileges: POST /api/v1/agents/self-provision
 * is a deliberately public endpoint that mints tokens with `company_id: null`
 * by design, so an anonymous caller could export any company's cap table.
 * Confirmed live against production before the fix.
 */
describe('company scoping (issue #832)', () => {
  const exporters = [
    ['exportCapTable', exportCapTable, 'Stakeholder'],
    ['exportStakeholders', exportStakeholders, 'Stakeholder'],
    ['exportDocuments', exportDocuments, 'Document'],
  ];

  // A self-provisioned agent token carries company_id: null by design.
  const unscopedCallers = [
    ['agent token with companyId null', { companyId: null, type: 'agent', capabilities: ['read:cap-table'] }],
    ['user with undefined companyId', { companyId: undefined }],
    ['user with empty-string companyId', { companyId: '' }],
    ['request with no user at all', undefined],
  ];

  describe.each(exporters)('%s', (_name, handler) => {
    it.each(unscopedCallers)('refuses a %s with 403 and no data', async (_label, user) => {
      databaseAdapter.find.mockReset();

      const res = mockRes();
      await handler({ user, query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(403);
      // The critical assertion: no query was ever issued, so nothing leaked.
      expect(databaseAdapter.find).not.toHaveBeenCalled();
      expect(res.send).not.toHaveBeenCalled();
    });

    it('never issues an unfiltered query for a scoped caller', async () => {
      databaseAdapter.find.mockReset();
      databaseAdapter.find.mockResolvedValue([]);

      const res = mockRes();
      await handler(mockReq({ user: { companyId: 'comp-1' } }), res);

      expect(databaseAdapter.find).toHaveBeenCalled();
      for (const call of databaseAdapter.find.mock.calls) {
        const filter = call[1];

        // #832's guarantee, unchanged: an empty filter object is the exact
        // shape that caused the breach, so every query must be constrained...
        expect(filter).toBeTruthy();
        expect(Object.keys(filter).length).toBeGreaterThan(0);

        // ...and must be constrained TO THE CALLER'S OWN COMPANY. Every value
        // in the filter has to be the caller's companyId; nothing else may
        // appear, so this cannot be satisfied by an unrelated narrowing term.
        expect(Object.values(filter)).toEqual(['comp-1']);

        // Issue #1377 widened the accepted KEY from `companyId` alone to the
        // #970 tenancy aliases. exportDocuments must now issue one scoped
        // query per spelling (`companyId` and `ownerCompany`) and union them,
        // because models/Document.js declares only `ownerCompany` while
        // documentController writes `companyId` — and ZeroDB has no OR.
        //
        // The original assertion hard-coded the key, so the correct fix for
        // #1377 failed it. Deliberately widened rather than relaxed: the
        // "no unfiltered query" and "scoped to the caller" properties above
        // are both still enforced, which is what #832 was actually protecting.
        // The alternative — reading the table unfiltered and filtering in JS,
        // as getDocumentAnalytics does — would have required deleting this
        // test outright, and would have pulled every tenant's documents across
        // the process boundary on every scoped export.
        expect(['companyId', 'ownerCompany']).toContain(Object.keys(filter)[0]);
      }
    });
  });
});
