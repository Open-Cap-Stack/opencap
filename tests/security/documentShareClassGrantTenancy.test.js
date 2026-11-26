'use strict';

/**
 * Issues #1168 + #1170 + #1174 (write-side reassignment) and #1167 (read-side
 * admin bypass) — two halves of the same file-level mistake.
 *
 * ── #1168/#1170/#1174: ownership checked, update payload unchecked ───────────
 *
 * All three handlers already had a correct ownership check immediately above
 * the write:
 *
 *     if (existing && !assertCompanyOwnership(req, res, existing)) return;
 *     await databaseAdapter.findByIdAndUpdate('EquityGrant', id, req.body, ...);
 *     //                                                      ^^^^^^^^ raw
 *
 * "May this caller touch this record?" was answered. "May this caller change
 * which company owns it?" was not — and the check above is exactly what made
 * each handler read as complete, so the payload never got a second look. Fifth,
 * sixth and seventh instances of the shape after #1021/#1102/#1140/#894/#1145/
 * #1161/#1162.
 *
 * Reassignment is worse than a read leak and self-legitimising: after the move
 * every subsequent ownership comparison agrees the new owner owns it, so the
 * check turns true rather than false and there is no later refusal to notice.
 * These are real instruments — a share class carries voting rights, liquidation
 * preference and conversion terms; a grant carries share counts and vesting; a
 * document's companyId decides whose data-room rules apply to it.
 *
 * These tests assert the PAYLOAD actually handed to the write, not the status
 * code. A 200 with companyId still present has already moved the record, so a
 * status assertion would pass against the vulnerable code — the gap that let
 * #934/#898 ship with green suites.
 *
 * ── #1167: three inline access checks bypassed for role === 'admin' ─────────
 *
 * searchDocuments, findSimilarDocuments and getDocumentAnalytics each carried
 * their own hand-rolled copy of the document access rule, and each skipped the
 * copy whole when `role === 'admin'`. `admin` is company-scoped as of
 * #1007/#1008, so any company's own admin saw every other company's documents.
 * Two of the three had no company term at ALL for non-admins either: a document
 * marked accessLevel 'public' (which means "open within the company", not "open
 * to the internet" — #1087) was readable cross-tenant by anyone. And the
 * company filter in the other two skipped itself when req.user.companyId was
 * falsy (#1033), handing a scopeless caller every tenant's rows.
 *
 * #1087 fixed the same bypass in the shared checkDocumentAccess in this very
 * file but only reasoned about that function's 4 call sites. These three copies
 * are now that same shared gate.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  updateRows: jest.fn(),
}));
jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../../services/vectorService', () => ({
  searchSimilarDocuments: jest.fn(),
  findSimilarDocuments: jest.fn(),
  getDocumentAnalytics: jest.fn(),
  indexDocument: jest.fn(),
}));
jest.mock('../../services/equityGrantService', () => ({ generateGrantId: jest.fn() }));
jest.mock('../../services/documentTemplateService', () => ({}));

const zerodbService = require('../../services/zerodbService');
const databaseAdapter = require('../../services/databaseAdapter');
const vectorService = require('../../services/vectorService');

const documentController = require('../../controllers/documentController');
const shareClassController = require('../../controllers/shareClassController');
const equityGrantController = require('../../controllers/equityGrantController');

const OWNER_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

// Every caller below OWNS the record they act on, so the ownership check passes
// and the only question left is what the payload / filter is allowed to do.
const FOUNDER = { _id: 'u1', userId: 'u1', role: 'founder', companyId: OWNER_CO };
const ADMIN = { _id: 'u2', userId: 'u2', role: 'admin', companyId: OWNER_CO };
const PLATFORM = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: OWNER_CO };
const SCOPELESS = { _id: 'u3', userId: 'u3', role: 'admin', companyId: undefined };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { params = {}, body = {}, query = {} } = {}) => {
  const res = mkRes();
  await handler({ params, body, query, user, ip: '127.0.0.1', get: () => 'UA' }, res);
  return res;
};

// Every tenancy spelling resourceCompanyId reads. Writing ANY of them is enough
// to retenant a row, so stripping only `companyId` would leave the hole open
// under a different key (#970/#982's alias list).
const TENANCY_ALIASES = [
  'companyId', 'company_id', 'ownerCompany', 'ownerCompanyId',
  'ParentCompanyID', 'parentCompanyId',
];

beforeEach(() => {
  jest.resetAllMocks();
});

// ───────────────────────── #1174 documentController ──────────────────────────

describe('#1174 updateDocumentById must not let the body reassign the document', () => {
  const OWNED_DOC = {
    id: 'doc-1', title: 'Cap Table', companyId: OWNER_CO,
    accessLevel: 'company', uploadedBy: 'u1',
  };

  const armDocument = () => {
    // findDocumentById's first queryTable hit, then the post-update re-read.
    zerodbService.queryTable.mockResolvedValue({ data: [OWNED_DOC] });
    zerodbService.updateRows.mockResolvedValue({ updated: 1 });
  };

  test.each(TENANCY_ALIASES)('strips %s from the update payload', async (field) => {
    armDocument();

    const res = await call(documentController.updateDocumentById, FOUNDER, {
      params: { id: 'doc-1' },
      body: { title: 'Renamed', [field]: VICTIM_CO },
    });

    expect(zerodbService.updateRows).toHaveBeenCalled();
    const { update } = zerodbService.updateRows.mock.calls[0][1];
    expect(update[field]).toBeUndefined();
    // The legitimate edit still lands — this is a strip, not a refusal.
    expect(update.title).toBe('Renamed');
    expect(res.statusCode).toBe(200);
  });

  test('a platform role may still move a document between tenants', async () => {
    armDocument();

    await call(documentController.updateDocumentById, PLATFORM, {
      params: { id: 'doc-1' },
      body: { companyId: VICTIM_CO },
    });

    const { update } = zerodbService.updateRows.mock.calls[0][1];
    expect(update.companyId).toBe(VICTIM_CO);
  });

  test('does not mutate req.body for a platform role', async () => {
    armDocument();
    // stripTenancyFields returns a fresh object for EVERY role, so the
    // updatedAt the handler adds cannot leak back into the request for one role
    // tier only.
    const body = { title: 'X', companyId: VICTIM_CO };

    await call(documentController.updateDocumentById, PLATFORM, {
      params: { id: 'doc-1' }, body,
    });

    expect(Object.keys(body).sort()).toEqual(['companyId', 'title']);
    expect(body.updatedAt).toBeUndefined();
  });
});

// ───────────────────────── #1170 shareClassController ────────────────────────

describe('#1170 updateShareClassById must not let the body reassign the share class', () => {
  const OWNED_SC = {
    shareClassId: 'SC-1', row_id: 'row-sc-1', name: 'Series A',
    companyId: OWNER_CO, classType: 'preferred',
  };

  const armShareClass = () => {
    databaseAdapter.find.mockResolvedValue([OWNED_SC]);
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ ...OWNED_SC, name: 'Series A-1' });
  };

  test.each(TENANCY_ALIASES)('strips %s from the update payload', async (field) => {
    armShareClass();

    const res = await call(shareClassController.updateShareClassById, FOUNDER, {
      params: { id: 'SC-1' },
      body: { name: 'Series A-1', [field]: VICTIM_CO },
    });

    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
    const [, lookupId, payload] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(payload[field]).toBeUndefined();
    expect(payload.name).toBe('Series A-1');
    // The #818 lesson: the write must still target the resolved row, never an
    // undefined id that the post-filter reads as "every row".
    expect(lookupId).toBe('row-sc-1');
    expect(res.statusCode).toBe(200);
  });

  test('a platform role may still move a share class between tenants', async () => {
    armShareClass();

    await call(shareClassController.updateShareClassById, PLATFORM, {
      params: { id: 'SC-1' },
      body: { companyId: VICTIM_CO },
    });

    const [, , payload] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(payload.companyId).toBe(VICTIM_CO);
  });

  test('the type/classType alias normalisation does not write back into req.body', async () => {
    armShareClass();
    const body = { type: 'common' };

    await call(shareClassController.updateShareClassById, PLATFORM, {
      params: { id: 'SC-1' }, body,
    });

    // Handler-local normalisation must land on its own copy; a platform caller
    // getting req.body mutated where a founder does not is a role-dependent
    // aliasing bug nobody reproduces as a non-admin.
    expect(body.classType).toBeUndefined();
    const [, , payload] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(payload.classType).toBe('common');
  });

  test('a cross-tenant share class is still refused outright', async () => {
    databaseAdapter.find.mockResolvedValue([{ ...OWNED_SC, companyId: VICTIM_CO }]);
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);

    const res = await call(shareClassController.updateShareClassById, FOUNDER, {
      params: { id: 'SC-1' }, body: { name: 'hijacked' },
    });

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

// ──────────────────────── #1168 equityGrantController ────────────────────────

describe('#1168 updateEquityGrant must not let the body reassign the grant', () => {
  const OWNED_GRANT = {
    _id: 'g-1', grantId: 'GRANT-1', companyId: OWNER_CO,
    sharesGranted: 10000, employeeId: 'emp-1',
  };

  const armGrant = () => {
    databaseAdapter.findById.mockResolvedValue(OWNED_GRANT);
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ ...OWNED_GRANT, sharesGranted: 20000 });
  };

  test.each(TENANCY_ALIASES)('strips %s from the update payload', async (field) => {
    armGrant();

    const res = await call(equityGrantController.updateEquityGrant, FOUNDER, {
      params: { id: 'g-1' },
      body: { sharesGranted: 20000, [field]: VICTIM_CO },
    });

    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
    const [, , payload] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(payload[field]).toBeUndefined();
    expect(payload.sharesGranted).toBe(20000);
    expect(res.statusCode).toBe(200);
  });

  test('a platform role may still move a grant between tenants', async () => {
    armGrant();

    await call(equityGrantController.updateEquityGrant, PLATFORM, {
      params: { id: 'g-1' },
      body: { companyId: VICTIM_CO },
    });

    const [, , payload] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(payload.companyId).toBe(VICTIM_CO);
  });

  test('a cross-tenant grant is still refused outright', async () => {
    databaseAdapter.findById.mockResolvedValue({ ...OWNED_GRANT, companyId: VICTIM_CO });

    const res = await call(equityGrantController.updateEquityGrant, FOUNDER, {
      params: { id: 'g-1' }, body: { sharesGranted: 1 },
    });

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

// ───────── #1167 the three inline access checks in documentController ────────

describe('#1167 searchDocuments must apply company scope to every role below platform', () => {
  const OURS = {
    id: 'ours', title: 'Our Term Sheet', companyId: OWNER_CO,
    accessLevel: 'company', uploadedBy: 'u1',
  };
  // Marked 'public', which in this product means "open within the company".
  // Pre-fix this row was returned to every tenant, admin or not.
  const THEIRS_PUBLIC = {
    id: 'theirs-pub', title: 'Their Board Deck', companyId: VICTIM_CO,
    accessLevel: 'public', uploadedBy: 'other',
  };
  const THEIRS_PRIVATE = {
    id: 'theirs-priv', title: 'Their Cap Table', companyId: VICTIM_CO,
    accessLevel: 'private', uploadedBy: 'other',
  };

  const armSearch = () => {
    vectorService.searchSimilarDocuments.mockResolvedValue(
      [OURS, THEIRS_PUBLIC, THEIRS_PRIVATE].map((d) => ({ metadata: { id: d.id }, score: 0.9 }))
    );
    zerodbService.queryTable.mockResolvedValue({ data: [OURS, THEIRS_PUBLIC, THEIRS_PRIVATE] });
  };

  const titlesFrom = (res) => res.body.results.map((r) => r.document.id).sort();

  test('a company-scoped admin sees only its own company\'s documents', async () => {
    armSearch();

    const res = await call(documentController.searchDocuments, ADMIN, {
      body: { query: 'cap table' },
    });

    expect(res.statusCode).toBe(200);
    expect(titlesFrom(res)).toEqual(['ours']);
  });

  test('a founder does not get the other tenant\'s "public" document', async () => {
    armSearch();

    const res = await call(documentController.searchDocuments, FOUNDER, {
      body: { query: 'cap table' },
    });

    expect(titlesFrom(res)).toEqual(['ours']);
  });

  test('a caller with no company scope gets nothing, not everything (#1033)', async () => {
    armSearch();

    const res = await call(documentController.searchDocuments, SCOPELESS, {
      body: { query: 'cap table' },
    });

    expect(res.body.results).toEqual([]);
  });

  test('a platform role still sees across tenants', async () => {
    armSearch();

    const res = await call(documentController.searchDocuments, PLATFORM, {
      body: { query: 'cap table' },
    });

    expect(titlesFrom(res)).toEqual(['ours', 'theirs-priv', 'theirs-pub']);
  });
});

describe('#1167 findSimilarDocuments must scope both the seed and the results', () => {
  const OURS = {
    id: 'ours', title: 'Ours', companyId: OWNER_CO, accessLevel: 'company', uploadedBy: 'u1',
  };
  const THEIRS = {
    id: 'theirs', title: 'Theirs', companyId: VICTIM_CO, accessLevel: 'public', uploadedBy: 'other',
  };

  test('refuses another tenant\'s document as the similarity seed, even for admin', async () => {
    zerodbService.queryTable.mockResolvedValue({ data: [THEIRS] });

    const res = await call(documentController.findSimilarDocuments, ADMIN, {
      params: { id: 'theirs' },
    });

    expect(res.statusCode).toBe(403);
    // No seed means no vector lookup and no title echoed back in the response.
    expect(vectorService.findSimilarDocuments).not.toHaveBeenCalled();
  });

  test('filters the other tenant\'s documents out of the similar results for admin', async () => {
    // Seed is ours (passes); the neighbour set contains a cross-tenant row.
    zerodbService.queryTable
      .mockResolvedValueOnce({ data: [OURS] })
      .mockResolvedValue({ data: [OURS, THEIRS] });
    vectorService.findSimilarDocuments.mockResolvedValue([
      { metadata: { id: 'theirs' }, score: 0.95 },
    ]);

    const res = await call(documentController.findSimilarDocuments, ADMIN, {
      params: { id: 'ours' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.similarDocuments).toEqual([]);
  });
});

describe('#1167 getDocumentAnalytics must not serve another tenant\'s document', () => {
  test('refuses for a company-scoped admin', async () => {
    zerodbService.queryTable.mockResolvedValue({
      data: [{
        id: 'theirs', title: 'Their Financials', companyId: VICTIM_CO,
        accessLevel: 'public', uploadedBy: 'other',
      }],
    });

    const res = await call(documentController.getDocumentAnalytics, ADMIN, {
      params: { id: 'theirs' },
    });

    expect(res.statusCode).toBe(403);
    expect(vectorService.getDocumentAnalytics).not.toHaveBeenCalled();
  });

  test('still serves the caller\'s own document', async () => {
    zerodbService.queryTable.mockResolvedValue({
      data: [{
        id: 'ours', title: 'Ours', companyId: OWNER_CO,
        accessLevel: 'company', uploadedBy: 'u1',
      }],
    });
    vectorService.getDocumentAnalytics.mockResolvedValue({ views: 3 });

    const res = await call(documentController.getDocumentAnalytics, ADMIN, {
      params: { id: 'ours' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.analytics).toEqual({ views: 3 });
  });
});
