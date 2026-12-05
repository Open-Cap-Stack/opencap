'use strict';

/**
 * Issue #2183 — document download 404s for any document past the first 1000 rows
 *
 * WHAT QA SAW, AND WHY THE REPORTED CAUSE IS NOT THE CAUSE
 *
 * #2183 reports that clicking download on /documents always fails, and reads
 * the network panel's `GET https://opencapstack.com/api/v1/documents/<id>/
 * download` as a frontend URL-base bug, because every other call in the same
 * session showed `api.opencapstack.com`. That host is correct and deliberate:
 * the frontend's next.config.js rewrites `/api/:path*` to
 * `${API_BASE_URL}/api/:path*`, so a same-origin request is proxied server-side
 * to the real API. Checked live on 2026-12-04:
 *
 *   GET https://opencapstack.com/api/v1/health                      -> 200
 *   GET https://opencapstack.com/api/v1/documents/<id>/download     -> 401
 *   GET https://api.opencapstack.com/api/v1/documents/<id>/download -> 401
 *
 * Both origins reach the same handler and both answer 401 unauthenticated, so
 * the proxy is intact and the route exists. The frontend had also already been
 * moved off the broken `api.get(..., {responseType:'blob'})` call the issue
 * quotes — that landed 2026-11-25, nine days before this report. So the 404
 * is the BACKEND's own, from inside downloadDocument, and the question is only
 * which of its 404 branches fired.
 *
 * THE ACTUAL CAUSE
 *
 * `findDocumentById` resolves an id in two steps:
 *
 *   1. `queryTable('documents', { filter: { id }, limit: 1 })`
 *   2. on no match, `queryTable('documents', { limit: 1000 })` and a linear
 *      `rawData.find(item => item.row_id === documentId)`
 *
 * Step 2 exists because a document's resolvable id is frequently ZeroDB's
 * `row_id`, not the `id` inside `row_data`. That is not an edge case — it is
 * the normal case, by this file's own design: `unwrapZeroDBResponse` resolves
 * `id` to `row_id` first, so every list and get response hands the client a
 * row_id, and createDocument was fixed in #806 to return `insertedRow.row_id`
 * for exactly that reason ("A client that deleted or fetched by the id it was
 * just handed got a 404"). Step 1's filter cannot match such an id, because
 * `row_data.id` holds a different value — the pre-generated UUID.
 *
 * So for most documents, resolution depends entirely on step 2 — and step 2
 * reads only the FIRST 1000 ROWS and never pages. Once the documents table
 * exceeds 1000 rows, every document outside that window becomes permanently
 * undownloadable: `findDocumentById` returns null and the handler answers
 * 404 'Document not found'. This is precisely QA's symptom, it is permanent
 * rather than flaky, and it reproduces "100% of the time" for an affected
 * document exactly as the report says, while upload and delete keep working
 * (upload does not resolve an id at all; delete resolves it through a
 * different path).
 *
 * `queryTable` already accepts `skip` — it destructures
 * `{ filter, skip = 0, limit, sort, projection }` and forwards it — so paging
 * needs no new capability, only use of the one that is there. That is the fix:
 * page through the table instead of truncating at an arbitrary 1000.
 *
 * WHY THE TESTS ARE SHAPED THIS WAY
 *
 * The bug is invisible to any fixture smaller than the cap, which is why it
 * survived this long: a test with ten documents passes against the broken
 * code. So the fixture here is deliberately larger than one page and puts the
 * target BEYOND the first page — the one arrangement that distinguishes a
 * paging read from a truncating one. The assertions are on the resolved
 * document and on the paging actually happening (a second page requested with
 * a non-zero skip), not on call counts alone, so an implementation that pages
 * once and gives up still fails.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService');
jest.mock('../../services/fileStorageService', () => ({
  downloadFile: jest.fn(),
}));
jest.mock('../../services/eventStreamingService', () => ({
  publishEvent: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../services/vectorService', () => ({
  indexDocument: jest.fn().mockResolvedValue({}),
  deleteDocument: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../services/websocketService', () => ({
  broadcastDocumentEvent: jest.fn(),
  broadcastNotification: jest.fn(),
}));

const zerodbService = require('../../services/zerodbService');
const documentController = require('../../controllers/documentController');

const PAGE = 1000;
const COMPANY = 'ainative-studio';

const ADMIN = {
  userId: 'admin-1',
  role: 'admin',
  companyId: COMPANY,
  permissions: ['read:documents'],
};

/** Bytes long enough to satisfy resolveBase64Content's 100-char floor. */
const FILE_BYTES = Buffer.from('x'.repeat(600)).toString('base64');

/**
 * A ZeroDB row as the remote actually returns it: the resolvable id lives in
 * `row_id`, and `row_data.id` holds a DIFFERENT value (the pre-generated
 * UUID). That divergence is the whole reason the row_id scan exists.
 */
const row = (n, { withBytes = true } = {}) => ({
  row_id: `rowid-${n}`,
  row_data: {
    id: `uuid-${n}`,
    _id: `uuid-${n}`,
    title: `Document ${n}`,
    fileName: `document-${n}.pdf`,
    contentType: 'application/pdf',
    companyId: COMPANY,
    accessLevel: 'company',
    ...(withBytes ? { fileContentBase64: FILE_BYTES } : {}),
  },
});

const mkRes = () => {
  const res = { statusCode: 200, body: null, headers: {}, sent: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn((b) => { res.sent = b; return res; });
  res.setHeader = jest.fn((k, v) => { res.headers[k] = v; });
  return res;
};

const download = async (id, user = ADMIN) => {
  const res = mkRes();
  await documentController.downloadDocument(
    { params: { id }, query: {}, body: {}, headers: {}, user, ip: '127.0.0.1', get: () => 'ua' },
    res
  );
  return res;
};

/**
 * Stand in for the documents table, served the way ZeroDB serves it: the
 * `{ filter: { id } }` lookup matches only `row_data.id`, and an unfiltered
 * read honours `skip`/`limit`. Records every unfiltered read so the test can
 * assert that paging actually happened.
 */
const serveTable = (rows) => {
  const scans = [];
  zerodbService.queryTable.mockImplementation(async (table, options = {}) => {
    const { filter = {}, skip = 0, limit = 100 } = options;

    if (filter && filter.id) {
      const hit = rows.find((r) => r.row_data.id === filter.id);
      return { data: hit ? [hit] : [], total: hit ? 1 : 0 };
    }

    scans.push({ skip, limit });
    return { data: rows.slice(skip, skip + limit), total: rows.length };
  });
  return scans;
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#2183 a document past the first page is still downloadable', () => {
  it('resolves a row_id beyond 1000 rows instead of 404ing', async () => {
    // 1500 documents; the target sits at index 1200, outside the single
    // unpaginated read the old code performed.
    const rows = Array.from({ length: 1500 }, (_, i) => row(i));
    serveTable(rows);

    const res = await download('rowid-1200');

    // The assertion that matters: not a 404. Before the fix this was
    // 404 'Document not found' for every document past row 1000.
    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Disposition']).toContain('document-1200.pdf');
  });

  it('actually pages, rather than widening the single read', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => row(i));
    const scans = serveTable(rows);

    await download('rowid-1200');

    // A fix that merely raised the cap to 2000 would satisfy the test above
    // and fail here — and would break again at 2001 rows. Requiring a
    // non-zero skip pins paging as the mechanism.
    expect(scans.length).toBeGreaterThan(1);
    expect(scans.some((s) => s.skip > 0)).toBe(true);
  });

  it('still resolves a document inside the first page', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => row(i));
    serveTable(rows);

    const res = await download('rowid-3');

    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Disposition']).toContain('document-3.pdf');
  });

  it('still resolves by row_data.id on the filtered fast path', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => row(i));
    const scans = serveTable(rows);

    const res = await download('uuid-1200');

    expect(res.statusCode).toBe(200);
    // The fast path answered, so no table scan was needed at all — the fix
    // must not turn every download into a full-table walk.
    expect(scans).toHaveLength(0);
  });

  it('stops paging and 404s for an id that genuinely does not exist', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => row(i));
    const scans = serveTable(rows);

    const res = await download('rowid-does-not-exist');

    expect(res.statusCode).toBe(404);
    expect(res.body.error.message).toMatch(/not found/i);
    // Terminates at the end of the data rather than looping forever on a
    // short final page.
    expect(scans.length).toBeLessThan(10);
  });

  it('404s with the distinguishable message when the row exists but has no bytes', async () => {
    // The other 404 branch. Worth pinning alongside, because the toast the
    // frontend shows is identical for both ("Download failed"), so these two
    // very different failures were indistinguishable from the outside — the
    // reason #2183 could not pin the mechanism from the UI.
    const rows = Array.from({ length: 1500 }, (_, i) => row(i, { withBytes: i !== 1200 }));
    serveTable(rows);

    const res = await download('rowid-1200');

    expect(res.statusCode).toBe(404);
    expect(res.body.error.message).toMatch(/File not available/i);
  });
});
