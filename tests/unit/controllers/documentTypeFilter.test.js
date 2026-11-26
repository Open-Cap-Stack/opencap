/**
 * Issue #896: `GET /api/v1/documents?type=investor` silently ignores `type`.
 *
 * The `/portfolio` page's "LP Documents" section — copy: "Subscription
 * agreements, K-1s, and quarterly reports shared with you" — calls
 * `?type=investor`. `getDocuments` destructures
 * `search, category, tags, accessLevel, companyId, folderId, page, limit,
 * sortBy, sortOrder` and never reads `req.query.type`, so the parameter does
 * nothing and the handler returns the company's whole document library under a
 * header promising a narrow, LP-appropriate subset.
 *
 * There is also no `type` field on the Document model to filter BY — the schema
 * (models/Document.js) carries `category`, not `type`. So `?type=investor`
 * could never have matched anything; it was never a filter that broke, it was a
 * filter that was never implemented.
 *
 * A silently-ignored filter is the dangerous shape here. The caller believes it
 * narrowed the result and renders whatever comes back under a narrower label,
 * which is how founder vesting agreements, bylaws, board consents and a full
 * cap-table summary ended up rendered as "documents shared with you" in #896's
 * live capture. An unknown filter must therefore fail loudly rather than be
 * dropped.
 *
 * WHAT THIS FIX DOES NOT DO — see the issue thread. #896 also suggests adding
 * `investor` to the `/documents` routes. That is the wrong fix and is
 * deliberately not done here: `getDocuments` is company-scoped via
 * `resolveTargetCompanyId`, and an LP is by definition at a different company
 * from the sponsor (or, since #851, at no company at all), so an investor added
 * to that route would get an empty list or a 200-with-nothing, not their
 * documents. The LP document path already exists and is correct:
 * `GET /spv/:id/documents`, authorised by LP membership and narrowed to
 * `LP_READABLE_CATEGORIES` (controllers/SPVDocument.js). Those tests pin the
 * server half of #896 only.
 */

const documentController = require('../../../controllers/documentController');
const zerodbService = require('../../../services/zerodbService');

jest.mock('../../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));
jest.mock('../../../services/vectorService', () => ({}));
jest.mock('../../../services/websocketService', () => ({}));
jest.mock('../../../services/fileStorageService', () => ({}));
jest.mock('../../../services/eventStreamingService', () => ({}));
jest.mock('../../../services/documentGeneratorService', () => ({}));
jest.mock('../../../models/DocumentFolder', () => ({}));
jest.mock('../../../models/DataRoom', () => ({}));

const COMPANY = 'ainative-studio';

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

const makeReq = (query = {}, role = 'founder') => ({
  body: {},
  params: {},
  query,
  user: { userId: 'user-1', companyId: COMPANY, role, email: 'u@ainative.studio' },
});

// The exact library #896 captured live, standing in for "the whole company
// document set" that was being returned under an LP-documents header.
const LIBRARY = [
  { _id: 'd1', name: 'SpaceTime Founder Vesting Agreement', category: 'Equity', companyId: COMPANY, status: 'active' },
  { _id: 'd2', name: 'SpaceTime Bylaws', category: 'Bylaws', companyId: COMPANY, status: 'active' },
  { _id: 'd3', name: 'SpaceTime Board Consent (Initial)', category: 'Board Consent', companyId: COMPANY, status: 'active' },
  { _id: 'd4', name: 'SpaceTime Cap Table Summary', category: 'Financial', companyId: COMPANY, status: 'active' },
  { _id: 'd5', name: 'SpaceTime SAFE Agreement ($2M)', category: 'Fundraising', companyId: COMPANY, status: 'active' },
];

const bodyOf = (res) => res.json.mock.calls[0][0];
const statusesOf = (res) => res.status.mock.calls.map((c) => c[0]);

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.queryTable.mockResolvedValue({ data: LIBRARY });
});

describe('#896 an unknown filter param must not be silently ignored', () => {
  it('rejects an unknown param rather than returning the whole library', async () => {
    // THE BUG #896 FIXED. Pre-fix an unrecognised narrowing param was dropped
    // and the handler answered with all five documents — every one of them
    // internal corporate governance material, rendered by the caller as
    // "documents shared with you".
    const res = makeRes();
    await documentController.getDocuments(makeReq({ kind: 'investor' }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(statusesOf(res)).not.toContain(200);
  });

  it('names the offending parameter and the supported ones', async () => {
    // A 400 that does not say what to do instead just moves the confusion.
    const res = makeRes();
    await documentController.getDocuments(makeReq({ kind: 'investor' }), res);

    const payload = JSON.stringify(bodyOf(res));
    expect(payload).toMatch(/kind/);
    expect(payload).toMatch(/category/);
  });

  it('issues no query at all when the request is rejected', async () => {
    // The refusal must precede the read, not filter after it.
    const res = makeRes();
    await documentController.getDocuments(makeReq({ kind: 'investor' }), res);

    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });

  it('rejects any unknown param, not just one hard-coded name', async () => {
    // The property is "unrecognised filter", not "this one string" — otherwise
    // the next typo'd or invented filter is silently ignored all over again.
    for (const bogus of [{ kind: 'k1' }, { filter: 'lp' }, { docType: 'safe' }]) {
      const res = makeRes();
      await documentController.getDocuments(makeReq(bogus), res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
  });

  it('lists every rejected param when several are supplied at once', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({ kind: 'x', filter: 'y' }), res);

    const payload = JSON.stringify(bodyOf(res));
    expect(payload).toMatch(/kind/);
    expect(payload).toMatch(/filter/);
  });
});

describe('#1393 correcting #896 — type/documentType ARE real stored fields', () => {
  /**
   * #896 shipped with the claim that "there is no `type` field on the Document
   * model", read from models/Document.js alone. True of the SCHEMA, false of
   * the ROWS: createDocument writes BOTH `type` and `documentType` from the
   * same three-way fallback, and real values are in use ('safe',
   * 'option_grant', 'agreement'). So #896 turned a query that should work into
   * a 400. These assert the corrected behaviour, and that the guard #896 was
   * actually for still holds.
   */
  const TYPED = [
    { _id: 't1', name: 'SAFE A', type: 'safe', documentType: 'safe', category: 'Fundraising', companyId: COMPANY, status: 'active' },
    { _id: 't2', name: 'Grant A', type: 'option_grant', documentType: 'option_grant', category: 'Equity', companyId: COMPANY, status: 'active' },
    // Written before the fallback existed: only a category.
    { _id: 't3', name: 'Legacy Bylaws', category: 'Bylaws', companyId: COMPANY, status: 'active' },
    // Written with only documentType, no type.
    { _id: 't4', name: 'Statement', documentType: 'bank_statement', companyId: COMPANY, status: 'active' },
  ];

  beforeEach(() => {
    zerodbService.queryTable.mockResolvedValue({ data: TYPED });
  });

  it('accepts ?type and narrows on it', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'safe' }), res);

    expect(statusesOf(res)).not.toContain(400);
    expect(bodyOf(res).data.documents.map((d) => d.name)).toEqual(['SAFE A']);
  });

  it('accepts ?documentType and narrows on it', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({ documentType: 'option_grant' }), res);

    expect(statusesOf(res)).not.toContain(400);
    expect(bodyOf(res).data.documents.map((d) => d.name)).toEqual(['Grant A']);
  });

  it('matches a row that carries the value only under documentType', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'bank_statement' }), res);

    expect(bodyOf(res).data.documents.map((d) => d.name)).toEqual(['Statement']);
  });

  it('matches a legacy row that carries only a category', async () => {
    // createDocument derives type FROM category, so a category-only row is
    // legitimately of that type — otherwise every pre-fallback row becomes
    // invisible to a type filter, which is a silent wrong answer again.
    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'Bylaws' }), res);

    expect(bodyOf(res).data.documents.map((d) => d.name)).toEqual(['Legacy Bylaws']);
  });

  it('is case-insensitive', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'SAFE' }), res);

    expect(bodyOf(res).data.documents.map((d) => d.name)).toEqual(['SAFE A']);
  });

  it('does not substring-match a near-miss type', async () => {
    // ZeroDB substring-matches string fields on reads (#979), so a server-side
    // predicate for 'safe' would also return 'safe_note'. Exact comparison.
    zerodbService.queryTable.mockResolvedValue({
      data: [{ _id: 'n1', name: 'Safe Note', type: 'safe_note', companyId: COMPANY, status: 'active' }],
    });

    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'safe' }), res);

    expect(bodyOf(res).data.documents).toHaveLength(0);
  });

  it('returns an empty list for ?type=investor rather than an error', async () => {
    // 'investor' is not a value any write path produces, so this well-formed
    // filter correctly matches nothing. #896's 400 was right in effect for
    // this one call but wrong in its reason — and an empty list is the honest
    // answer, which is also what the /portfolio page needed to see.
    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'investor' }), res);

    expect(statusesOf(res)).not.toContain(400);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(bodyOf(res).data.documents).toHaveLength(0);
  });

  it('still returns everything when no type filter is given', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({}), res);

    expect(bodyOf(res).data.documents).toHaveLength(4);
  });

  it('still pins the query to the caller\'s own company with a type filter', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'safe', companyId: 'other-co' }, 'employee'), res);

    const [, options] = zerodbService.queryTable.mock.calls[0];
    expect(options.filter.companyId).toBe(COMPANY);
  });
});

describe('#896 every supported param must keep working', () => {
  // The risk of an allowlist is rejecting something legitimate. Each param the
  // handler actually implements is exercised so the allowlist cannot silently
  // break a working caller.
  const SUPPORTED = {
    search: 'bylaws',
    category: 'Equity',
    tags: 'legal',
    accessLevel: 'company',
    companyId: COMPANY,
    folderId: 'root',
    page: '1',
    limit: '10',
    sortBy: 'name',
    sortOrder: 'asc',
  };

  Object.entries(SUPPORTED).forEach(([key, value]) => {
    it(`accepts ?${key}`, async () => {
      const res = makeRes();
      await documentController.getDocuments(makeReq({ [key]: value }), res);

      expect(statusesOf(res)).not.toContain(400);
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  it('accepts all supported params together', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({ ...SUPPORTED }), res);

    expect(statusesOf(res)).not.toContain(400);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('accepts a request with no query params at all', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({}), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(bodyOf(res).data.documents).toHaveLength(5);
  });

  it('still narrows on category — the field `type` was mistaken for', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({ category: 'Equity' }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const [, options] = zerodbService.queryTable.mock.calls[0];
    expect(options.filter.category).toBe('Equity');
  });

  it('still pins the query to the caller\'s own company (#795 must not regress)', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({ companyId: 'other-co' }, 'employee'), res);

    const [, options] = zerodbService.queryTable.mock.calls[0];
    expect(options.filter.companyId).toBe(COMPANY);
  });
});

describe('#896 the rejection must not become a denial-of-service on real clients', () => {
  it('ignores pagination/cache-buster params a browser or client may append', async () => {
    // A strict allowlist that 400s on `_`, `t` or `__cb` would break real
    // callers for no security benefit — these are not filters and cannot
    // silently narrow anything. They are tolerated rather than rejected.
    for (const benign of [{ _: '1730000000' }, { t: 'abc' }, { __cb: '9' }]) {
      const res = makeRes();
      await documentController.getDocuments(makeReq(benign), res);
      expect(res.status).toHaveBeenCalledWith(200);
    }
  });
});
