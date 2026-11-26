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
  it('rejects ?type=investor rather than returning the whole library', async () => {
    // THE BUG. Pre-fix this returned 200 with all five documents — every one of
    // them internal corporate governance material, rendered by the caller as
    // "documents shared with you".
    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'investor' }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(statusesOf(res)).not.toContain(200);
  });

  it('names the offending parameter and the supported alternative', async () => {
    // A 400 that does not say what to do instead just moves the confusion. The
    // caller needs to learn that `category` is the real field.
    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'investor' }), res);

    const payload = JSON.stringify(bodyOf(res));
    expect(payload).toMatch(/type/);
    expect(payload).toMatch(/category/);
  });

  it('issues no query at all when the request is rejected', async () => {
    // The refusal must precede the read, not filter after it.
    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'investor' }), res);

    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });

  it('rejects any unknown param, not just the one literal `type`', async () => {
    // Hard-coding a rejection of `type` would leave the next typo'd or
    // invented filter silently ignored in exactly the same way. The property
    // is "unrecognised filter", not "this one string".
    for (const bogus of [{ documentType: 'investor' }, { kind: 'k1' }, { filter: 'lp' }]) {
      const res = makeRes();
      await documentController.getDocuments(makeReq(bogus), res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
  });

  it('lists every rejected param when several are supplied at once', async () => {
    const res = makeRes();
    await documentController.getDocuments(makeReq({ type: 'investor', kind: 'k1' }), res);

    const payload = JSON.stringify(bodyOf(res));
    expect(payload).toMatch(/type/);
    expect(payload).toMatch(/kind/);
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
