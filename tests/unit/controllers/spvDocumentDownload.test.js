/**
 * SPV document view/download — Issue #902
 *
 * #902 reports the frontend link as a dead href="#". The backend gap behind it
 * is larger: uploadDocument wrote the file to multer DISK storage
 * (/tmp/uploads/spv-docs on Railway) and stored that local path as the url, so
 * on an ephemeral filesystem the bytes vanish on the next deploy — there was
 * nothing for a link to point at even once one existed, and no read endpoint
 * at all. Issue #235 already fixed exactly this for regular documents by
 * storing bytes in the row; these tests pin the same behaviour for SPV docs.
 */
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = 'test-secret';

jest.mock('../../../models/SPV', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  findBySPVID: jest.fn(),
}));

jest.mock('../../../models/SPVDocument', () => ({
  create: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  findBySPV: jest.fn(),
  deleteOne: jest.fn(),
  VALID_CATEGORIES: ['Deal documents', 'Data room', 'LP documents', 'Compliance'],
  VALID_STATUSES: ['draft', 'pending', 'signed', 'executed'],
  validators: {
    isValidCategory: (c) => ['Deal documents', 'Data room', 'LP documents', 'Compliance'].includes(c),
    isValidStatus: (s) => ['draft', 'pending', 'signed', 'executed'].includes(s),
  },
}));

jest.mock('../../../models/SPVTimeline', () => ({ create: jest.fn() }));
jest.mock('../../../models/SPVInvestor', () => ({ find: jest.fn(), findOne: jest.fn() }));

const fs = require('fs');
const path = require('path');
const os = require('os');

const SPV = require('../../../models/SPV');
const SPVDocument = require('../../../models/SPVDocument');
const controller = require('../../../controllers/SPVDocument');

const SPV_ROW = {
  row_id: 'row_abc',
  SPVID: 'spv_1',
  Name: 'Alpha SPV',
  ParentCompanyID: 'comp_1',
};

const ADMIN = { userId: 'a_1', id: 'a_1', role: 'admin', companyId: 'comp_1', email: 'a@comp.com' };
const INVESTOR = { userId: 'inv_1', id: 'inv_1', role: 'investor', email: 'lp@example.com' };

function mockReqRes(overrides = {}) {
  const req = { params: {}, body: {}, query: {}, user: ADMIN, ...overrides };
  const res = {
    statusCode: null,
    headers: {},
    status: jest.fn(function (c) { this.statusCode = c; return this; }),
    json: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    setHeader: jest.fn(function (k, v) { this.headers[k] = v; return this; }),
  };
  return { req, res };
}

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findOne.mockResolvedValue(SPV_ROW);
  SPV.findById.mockResolvedValue(SPV_ROW);
  SPV.findBySPVID.mockResolvedValue(SPV_ROW);
});

// ─── Upload must persist the bytes, not a path to ephemeral disk ─────────────

describe('uploadDocument persistence', () => {
  let tmpFile;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `spv-doc-test-${Date.now()}.txt`);
    fs.writeFileSync(tmpFile, 'hello spv');
    SPVDocument.create.mockImplementation(async (d) => ({ ...d, row_id: 'doc_1' }));
  });

  afterEach(() => {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  });

  it('stores the file bytes on the row so they survive a redeploy', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { name: 'Subscription Agreement', category: 'LP documents' },
      file: { originalname: 'sub.txt', path: tmpFile, mimetype: 'text/plain', size: 9 },
    });

    await controller.uploadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    const saved = SPVDocument.create.mock.calls[0][0];
    expect(Buffer.from(saved.fileContentBase64, 'base64').toString()).toBe('hello spv');
    expect(saved.contentType).toBe('text/plain');
    expect(saved.fileSize).toBe(9);
  });

  it('exposes a download url the frontend can link to directly', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { name: 'Doc' },
      file: { originalname: 'sub.txt', path: tmpFile, mimetype: 'text/plain', size: 9 },
    });

    await controller.uploadDocument(req, res);

    // On the RESPONSE, not the create payload — the row id only exists once
    // the row is written, and a freshly uploaded document must be clickable
    // without a refetch.
    expect(res.json.mock.calls[0][0].downloadUrl)
      .toBe('/api/v1/spv/spv_1/documents/doc_1/download');
  });

  it('still accepts a metadata-only document with no file', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { name: 'Placeholder' },
    });

    await controller.uploadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    const saved = SPVDocument.create.mock.calls[0][0];
    expect(saved.fileContentBase64).toBeUndefined();
    expect(res.json.mock.calls[0][0].downloadUrl).toBeUndefined();
  });
});

// ─── GET /spv/:id/documents/:docId/download ─────────────────────────────────

describe('downloadDocument', () => {
  const DOC = {
    row_id: 'doc_1',
    spvId: 'spv_1',
    companyId: 'comp_1',
    name: 'Subscription Agreement',
    fileName: 'sub.txt',
    contentType: 'text/plain',
    category: 'LP documents',
    fileContentBase64: Buffer.from('hello spv').toString('base64'),
  };

  it('serves the stored bytes with an attachment disposition by default', async () => {
    SPVDocument.findOne.mockResolvedValue(DOC);
    const { req, res } = mockReqRes({ params: { id: 'spv_1', docId: 'doc_1' } });

    await controller.downloadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.headers['Content-Type']).toBe('text/plain');
    expect(res.headers['Content-Disposition']).toBe('attachment; filename="sub.txt"');
    expect(res.send.mock.calls[0][0].toString()).toBe('hello spv');
  });

  it('serves inline for an in-app viewer and permits same-origin framing', async () => {
    SPVDocument.findOne.mockResolvedValue(DOC);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', docId: 'doc_1' },
      query: { disposition: 'inline' },
    });

    await controller.downloadDocument(req, res);

    expect(res.headers['Content-Disposition']).toBe('inline; filename="sub.txt"');
    expect(res.headers['X-Frame-Options']).toBe('SAMEORIGIN');
  });

  it('strips quotes and newlines from the filename in the header', async () => {
    // A header value assembled from a user-supplied filename is a response
    // splitting / disposition-spoofing vector.
    SPVDocument.findOne.mockResolvedValue({ ...DOC, fileName: 'a"b\r\nX-Evil: 1.txt' });
    const { req, res } = mockReqRes({ params: { id: 'spv_1', docId: 'doc_1' } });

    await controller.downloadDocument(req, res);

    const header = res.headers['Content-Disposition'];
    // The CR/LF are what would split the header and inject one of the
    // uploader's own; the quote is what would close the quoted-string early
    // and let them forge the disposition. Both are gone. The literal text
    // "X-Evil" surviving inside the filename is harmless — with no newline
    // before it, it cannot be a header — so asserting on that substring would
    // be testing the wrong property.
    expect(header).not.toContain('\r');
    expect(header).not.toContain('\n');
    expect(header.match(/"/g)).toHaveLength(2);
    expect(header).toBe('attachment; filename="abX-Evil: 1.txt"');
  });

  it('pins the lookup to this SPV so a docId from elsewhere is not served', async () => {
    SPVDocument.findOne.mockResolvedValue(DOC);
    const { req, res } = mockReqRes({ params: { id: 'spv_1', docId: 'doc_1' } });

    await controller.downloadDocument(req, res);

    expect(SPVDocument.findOne).toHaveBeenCalledWith({ _id: 'doc_1', spvId: 'spv_1' });
  });

  it('404s for a document not on this SPV', async () => {
    SPVDocument.findOne.mockResolvedValue(null);
    const { req, res } = mockReqRes({ params: { id: 'spv_1', docId: 'other' } });

    await controller.downloadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('refuses a staff caller at another company', async () => {
    SPVDocument.findOne.mockResolvedValue(DOC);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', docId: 'doc_1' },
      user: { ...ADMIN, role: 'founder', companyId: 'other_co' },
    });

    await controller.downloadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).not.toHaveBeenCalled();
  });

  it('refuses a document whose own companyId belongs to another tenant', async () => {
    // Belt and braces: the SPV check could pass while the document row itself
    // was written under a different company.
    SPVDocument.findOne.mockResolvedValue({ ...DOC, companyId: 'other_co' });
    const { req, res } = mockReqRes({ params: { id: 'spv_1', docId: 'doc_1' } });

    await controller.downloadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).not.toHaveBeenCalled();
  });

  it('serves an LP a document in an LP-facing category', async () => {
    SPVDocument.findOne.mockResolvedValue(DOC);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', docId: 'doc_1' },
      user: INVESTOR,
      lpRecord: { row_id: 'lp_1', spvId: 'spv_1', status: 'committed' },
    });

    await controller.downloadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('refuses an LP a compliance document', async () => {
    // listDocuments returns every category today, but an LP has no claim on
    // the GP's own compliance filings — reading the bytes is a bigger step
    // than seeing a row, so the read endpoint draws the line.
    SPVDocument.findOne.mockResolvedValue({ ...DOC, category: 'Compliance' });
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', docId: 'doc_1' },
      user: INVESTOR,
      lpRecord: { row_id: 'lp_1', spvId: 'spv_1', status: 'committed' },
    });

    await controller.downloadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).not.toHaveBeenCalled();
  });

  it('404s with an explicit message for a row whose bytes were lost', async () => {
    // Every SPV document uploaded before this fix stored only an ephemeral
    // path. Those rows still exist and must give a truthful answer rather than
    // a generic 404 that reads as "no such document".
    SPVDocument.findOne.mockResolvedValue({
      ...DOC,
      fileContentBase64: undefined,
      url: '/tmp/uploads/spv-docs/1234-gone.txt',
    });
    const { req, res } = mockReqRes({ params: { id: 'spv_1', docId: 'doc_1' } });

    await controller.downloadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json.mock.calls[0][0].message).toMatch(/no longer available|re-upload/i);
  });

  it('falls back to a local file that is still on disk', async () => {
    const tmp = path.join(os.tmpdir(), `spv-legacy-${Date.now()}.txt`);
    fs.writeFileSync(tmp, 'legacy bytes');
    try {
      SPVDocument.findOne.mockResolvedValue({ ...DOC, fileContentBase64: undefined, url: tmp });
      const { req, res } = mockReqRes({ params: { id: 'spv_1', docId: 'doc_1' } });

      await controller.downloadDocument(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.send.mock.calls[0][0].toString()).toBe('legacy bytes');
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  it('accepts a ?token= query param for iframe viewers that cannot set headers', async () => {
    const jwt = require('jsonwebtoken');
    const token = jwt.sign(
      { userId: 'a_1', role: 'admin', companyId: 'comp_1' },
      process.env.JWT_SECRET
    );
    SPVDocument.findOne.mockResolvedValue(DOC);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', docId: 'doc_1' },
      query: { token },
      user: undefined,
    });

    await controller.downloadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('401s on an invalid ?token=', async () => {
    SPVDocument.findOne.mockResolvedValue(DOC);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', docId: 'doc_1' },
      query: { token: 'not-a-jwt' },
      user: undefined,
    });

    await controller.downloadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('401s when there is neither a session nor a token', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', docId: 'doc_1' },
      user: undefined,
    });

    await controller.downloadDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
  });
});

// ─── listDocuments must advertise the download url ──────────────────────────

describe('listDocuments download urls', () => {
  it('adds a downloadUrl to every row that has bytes, so no link is dead', async () => {
    SPVDocument.findBySPV.mockResolvedValue([
      { row_id: 'd1', spvId: 'spv_1', name: 'A', fileContentBase64: 'eA==' },
      { row_id: 'd2', spvId: 'spv_1', name: 'B' },
    ]);
    const { req, res } = mockReqRes({ params: { id: 'spv_1' } });

    await controller.listDocuments(req, res);

    const { documents } = res.json.mock.calls[0][0];
    expect(documents[0].downloadUrl).toBe('/api/v1/spv/spv_1/documents/d1/download');
    // A metadata-only row gets no url rather than a link that would 404.
    expect(documents[1].downloadUrl).toBeNull();
  });

  it('never returns stored file bytes in a list response', async () => {
    SPVDocument.findBySPV.mockResolvedValue([
      { row_id: 'd1', spvId: 'spv_1', name: 'A', fileContentBase64: 'eA==' },
    ]);
    const { req, res } = mockReqRes({ params: { id: 'spv_1' } });

    await controller.listDocuments(req, res);

    const { documents } = res.json.mock.calls[0][0];
    expect(documents[0].fileContentBase64).toBeUndefined();
  });
});
