/**
 * Issue #1863 — residuals of #1861's `assertDocumentInValuationCompany`.
 *
 * #1861's guard is correct on the security property and these tests re-assert
 * that, because the change here touches the same function and an over-denying
 * or under-denying regression is the real risk.
 *
 * WHAT CHANGED: three responses that used to collapse into one 404 are now
 * distinguished. None of them changed an allow/deny OUTCOME — all three were
 * already fail-closed. What was wrong was the REASON given, and for the
 * unreachable-table case that is the exact conflation #1082 exists to prevent.
 *
 * HARNESS NOTE, and it is load-bearing. `zerodbService.queryTable` is mocked
 * at the TRANSPORT boundary only — `models/Document` and
 * `models/base/ZeroDBModel` are the real code. The mock also reproduces the
 * property that makes this whole area subtle: real ZeroDB CANNOT filter inside
 * `row_data`, so a server-side filter on a row_data key matches nothing and
 * only `findOne`'s client-side `_scanPagesFor` fallback resolves it. A mock
 * that honoured such filters would make every allow case vacuous and would
 * have hidden the regression pinned at the bottom of this file.
 */

jest.mock('../../models/Valuation409A', () => ({
  findOne: jest.fn(),
  addDocument: jest.fn()
}));

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  initialize: jest.fn().mockResolvedValue(true),
  createTable: jest.fn().mockResolvedValue(true),
  listTables: jest.fn().mockResolvedValue({ tables: [{ name: 'documents' }] })
}));

const Valuation409A = require('../../models/Valuation409A');
const zerodbService = require('../../services/zerodbService');
const Document = require('../../models/Document');
const controller = require('../../controllers/valuation409AController');
const { markRowsFailed, queryDidFail } = require('../../services/zerodbRowUnwrap');

const VAL_ID = 'val_1';
const MY_COMPANY = 'comp_mine';
const OTHER_COMPANY = 'comp_theirs';

const OWNER = { _id: 'u1', userId: 'u1', role: 'founder', companyId: MY_COMPANY };

/** A `documents` row exactly as `createDocument` stores it: the generated uuid
 *  under `id`/`_id` inside row_data, and ZeroDB's own row_id alongside. */
const MY_DOC = {
  row_id: 'rid_mine',
  row_data: { id: 'sid_mine', _id: 'sid_mine', companyId: MY_COMPANY, name: 'ours.pdf' }
};
const THEIR_DOC = {
  row_id: 'rid_theirs',
  row_data: { id: 'sid_theirs', _id: 'sid_theirs', companyId: OTHER_COMPANY }
};

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

/** Behave like ZeroDB: no filtering inside row_data. */
const seed = (rows) => {
  zerodbService.queryTable.mockImplementation((table, opts = {}) => {
    const filter = opts.filter || {};
    if (Object.keys(filter).length > 0) return Promise.resolve({ data: [] });
    return Promise.resolve({ data: rows });
  });
};

const addDocument = async (documentId, user = OWNER) => {
  const res = mkRes();
  await controller.addDocument({
    user,
    params: { valuationId: VAL_ID },
    body: { documentId, type: 'valuation_report', name: 'n' }
  }, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  Valuation409A.findOne.mockResolvedValue({ valuationId: VAL_ID, companyId: MY_COMPANY });
  Valuation409A.addDocument.mockResolvedValue({ valuationId: VAL_ID });
});

describe('#1863: a FAILED document lookup is not reported as an absent document', () => {
  it('answers 503, not 404, when the documents table is unreachable', async () => {
    // queryTable resolves a MARKED empty array for a missing table or a
    // transport failure. `.length` is 0 either way, which is why testing only
    // `if (!document)` could not tell the two apart.
    zerodbService.queryTable.mockResolvedValue(
      markRowsFailed([], 'TABLE_NOT_FOUND', 'documents'));

    const res = await addDocument('rid_mine');

    expect(res.statusCode).toBe(503);
    expect(res.body.error).not.toMatch(/not found/i);
    expect(Valuation409A.addDocument).not.toHaveBeenCalled();
  });

  it('answers 503 when the transport THROWS', async () => {
    zerodbService.queryTable.mockRejectedValue(new Error('socket hang up'));

    const res = await addDocument('rid_mine');

    expect(res.statusCode).toBe(503);
    expect(Valuation409A.addDocument).not.toHaveBeenCalled();
  });

  it('still answers 404 for a table that is reachable and simply has no such row', async () => {
    // The control. Without this, a guard that answered 503 unconditionally
    // would pass the two tests above.
    seed([MY_DOC]);

    const res = await addDocument('no-such-document');

    expect(res.statusCode).toBe(404);
    expect(res.body.error).toBe('Document not found');
    expect(Valuation409A.addDocument).not.toHaveBeenCalled();
  });

  it('writes nothing in EITHER failure mode — the deny is unchanged', async () => {
    zerodbService.queryTable.mockResolvedValue(
      markRowsFailed([], 'TABLE_NOT_FOUND', 'documents'));
    await addDocument('rid_mine');
    zerodbService.queryTable.mockRejectedValue(new Error('down'));
    await addDocument('rid_mine');
    seed([]);
    await addDocument('rid_mine');

    expect(Valuation409A.addDocument).not.toHaveBeenCalled();
  });
});

describe('#1863: a missing documentId names the field it is missing', () => {
  it('answers 400 documentId is required, not 404 Document not found', async () => {
    seed([MY_DOC]);
    const res = await addDocument(undefined);

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('documentId is required');
    expect(Valuation409A.addDocument).not.toHaveBeenCalled();
  });

  it('short-circuits BEFORE any query, so no falsy id reaches a ZeroDB filter', async () => {
    // `{ id: undefined }` serialises away and matches every row (#1033), and a
    // falsy id reaching a ZeroDB filter was a real data-loss incident (#818).
    // The 400 is cosmetic; this assertion is the safety property.
    seed([MY_DOC]);
    for (const empty of [undefined, null, '']) {
      zerodbService.queryTable.mockClear();
      // eslint-disable-next-line no-await-in-loop
      const res = await addDocument(empty);
      expect(res.statusCode).toBe(400);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    }
  });
});

describe('#1863: #1861\'s security property and BOTH accepted id spellings, re-asserted', () => {
  it('refuses a document that really exists at another company, and writes nothing', async () => {
    seed([MY_DOC, THEIR_DOC]);
    const res = await addDocument('rid_theirs');

    expect(res.statusCode).toBe(404);
    expect(Valuation409A.addDocument).not.toHaveBeenCalled();
  });

  it('refuses a foreign document addressed by its stored id too', async () => {
    seed([MY_DOC, THEIR_DOC]);
    const res = await addDocument('sid_theirs');

    expect(res.statusCode).toBe(404);
    expect(Valuation409A.addDocument).not.toHaveBeenCalled();
  });

  it('is not an enumeration oracle: foreign and nonexistent are byte-identical', async () => {
    seed([MY_DOC, THEIR_DOC]);
    const foreign = await addDocument('rid_theirs');
    const absent = await addDocument('definitely-not-a-document');

    expect(foreign.statusCode).toBe(absent.statusCode);
    expect(JSON.stringify(foreign.body)).toBe(JSON.stringify(absent.body));
  });

  it('ACCEPTS a same-company document addressed by its ROW_ID', async () => {
    seed([MY_DOC, THEIR_DOC]);
    const res = await addDocument('rid_mine');

    expect(res.statusCode).toBe(200);
    expect(Valuation409A.addDocument).toHaveBeenCalledWith(
      VAL_ID, { documentId: 'rid_mine', type: 'valuation_report', name: 'n' }, 'u1');
  });

  it('ACCEPTS a same-company document addressed by its STORED id', async () => {
    // This is the spelling the regression below would have deleted.
    seed([MY_DOC, THEIR_DOC]);
    const res = await addDocument('sid_mine');

    expect(res.statusCode).toBe(200);
    expect(Valuation409A.addDocument).toHaveBeenCalled();
  });
});

/**
 * The regression this change nearly shipped, pinned as an executable fact.
 *
 * The reachability probe needs `find`, because `find` keeps #1082's marker and
 * `findOne` drops it. The tempting next step is to reuse the probe's rows as
 * the `{ id }` lookup and save a query. It silently deletes that spelling from
 * the guard, and only the "ACCEPTS ... STORED id" test above would have caught
 * it — so these two tests state WHY, at the layer where it is true, rather
 * than leaving the next reader to rediscover it.
 */
describe('#1863: why the probe is additive and its rows are discarded', () => {
  it('find({id}) cannot resolve a row_data id that findOne({id}) resolves', async () => {
    seed([MY_DOC]);

    const viaFind = await Document.find({ id: 'sid_mine' }, { limit: 1 });
    const viaFindOne = await Document.findOne({ id: 'sid_mine' });

    expect(viaFind).toHaveLength(0);
    expect(viaFindOne).not.toBeNull();
    expect(viaFindOne.row_id).toBe('rid_mine');
  });

  it('and conversely, only find() carries the failed-query marker', async () => {
    zerodbService.queryTable.mockResolvedValue(
      markRowsFailed([], 'TABLE_NOT_FOUND', 'documents'));

    const rows = await Document.find({ id: 'x' }, { limit: 1 });
    const one = await Document.findOne({ id: 'x' });

    expect(queryDidFail(rows)).toBe(true);
    // findOne returns a row or null, so the marker — which lives on the array
    // find returns — is discarded. Hence the probe cannot be a findOne.
    expect(one).toBeNull();
    expect(queryDidFail(one)).toBe(false);
  });
});
