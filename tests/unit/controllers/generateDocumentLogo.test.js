'use strict';

/**
 * generateDocument logo resolution tests (issues #2298, #2301).
 *
 * generateDocument resolves the company's stored logo (Settings.branding.logo),
 * which issue #2301 now stores INLINE as a base64 `data:` URI (file storage is
 * dead), decodes the bytes, and passes them to the generator — with a graceful
 * fallback (logo = null) for no-logo, old-fileId, malformed, and SVG cases so
 * the #2297 monogram fallback stays intact and generation never fails.
 */

const zerodbService = require('../../../services/zerodbService');
const Settings = require('../../../models/Settings');
const fileStorageService = require('../../../services/fileStorageService');
const documentGeneratorService = require('../../../services/documentGeneratorService');

jest.mock('../../../services/zerodbService');
jest.mock('../../../services/vectorService');
jest.mock('../../../services/websocketService');
jest.mock('../../../models/Settings');
jest.mock('../../../services/fileStorageService');
jest.mock('../../../services/documentGeneratorService');

const documentController = require('../../../controllers/documentController');

// 1x1 transparent PNG — a valid raster image stand-in for an uploaded logo.
const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
// Issue #2301: logos are stored as an inline base64 data URI on the settings row.
const pngDataUri = `data:image/png;base64,${tinyPng.toString('base64')}`;

const rspaParams = {
  companyName: 'Acme Corp',
  companyState: 'Delaware',
  purchaserName: 'Jane Doe',
  shares: 1000,
};

describe('generateDocument — company logo resolution (#2298)', () => {
  let req;
  let res;
  let json;
  let status;

  beforeEach(() => {
    jest.clearAllMocks();

    json = jest.fn();
    status = jest.fn().mockReturnValue({ json });
    res = { status, json };

    req = {
      body: { templateType: 'rspa', params: { ...rspaParams } },
      params: {},
      query: {},
      user: { userId: 'user-1', companyId: 'company-1', role: 'founder' },
    };

    // Generator plumbing — a valid-looking PDF buffer is enough.
    documentGeneratorService.REQUIRED_RSPA_FIELDS = ['companyName'];
    documentGeneratorService.REQUIRED_CERT_FIELDS = ['companyName'];
    documentGeneratorService.REQUIRED_83B_FIELDS = ['companyName'];
    documentGeneratorService.validateRequired = jest.fn().mockReturnValue([]);
    documentGeneratorService.generateRSPA = jest
      .fn()
      .mockResolvedValue(Buffer.from('%PDF-1.7 fake'));

    zerodbService.insertRow = jest.fn().mockResolvedValue({ rows: [{ row_id: 'r1', row_data: {} }] });
  });

  it('decodes the inline PNG data URI and passes the bytes to the generator (#2301)', async () => {
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: pngDataUri },
    });

    await documentController.generateDocument(req, res);

    // #2301: no file-storage fetch — the bytes come from the inline data URI.
    expect(fileStorageService.downloadFile).not.toHaveBeenCalled();
    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(Buffer.isBuffer(passed.logo)).toBe(true);
    expect(passed.logo.equals(tinyPng)).toBe(true);
    expect(status).toHaveBeenCalledWith(201);
  });

  it('passes logo=null when the company has no logo (monogram fallback)', async () => {
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: null },
    });

    await documentController.generateDocument(req, res);

    expect(fileStorageService.downloadFile).not.toHaveBeenCalled();
    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
    expect(status).toHaveBeenCalledWith(201);
  });

  it('falls back to null for an old-shape fileId (dead bucket, #2301)', async () => {
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: '550e8400-e29b-41d4-a716-446655440000' },
    });

    await documentController.generateDocument(req, res);

    // A bare fileId is not a data URI, so it is never fetched and resolves to null.
    expect(fileStorageService.downloadFile).not.toHaveBeenCalled();
    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
    expect(status).toHaveBeenCalledWith(201);
  });

  it('falls back to null (no throw) when settings lookup fails', async () => {
    Settings.getCompanySettings.mockRejectedValue(new Error('db down'));

    await documentController.generateDocument(req, res);

    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
    expect(status).toHaveBeenCalledWith(201);
  });

  it('falls back to null when the stored logo is an SVG data URI (PDFKit cannot draw it)', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: `data:image/svg+xml;base64,${svg.toString('base64')}` },
    });

    await documentController.generateDocument(req, res);

    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
    expect(status).toHaveBeenCalledWith(201);
  });

  it('detects SVG by content sniffing even when the data URI type is octet-stream', async () => {
    const svg = Buffer.from('<?xml version="1.0"?><svg></svg>');
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: `data:application/octet-stream;base64,${svg.toString('base64')}` },
    });

    await documentController.generateDocument(req, res);

    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
  });

  it('passes logo=null when the caller has no resolvable company', async () => {
    req.user = { userId: 'user-1', role: 'employee' }; // no companyId
    Settings.getCompanySettings.mockResolvedValue({ branding: { logo: pngDataUri } });

    await documentController.generateDocument(req, res);

    expect(Settings.getCompanySettings).not.toHaveBeenCalled();
    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
  });

  it('falls back to null when the data URI has an empty payload', async () => {
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: 'data:image/png;base64,' },
    });

    await documentController.generateDocument(req, res);

    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
  });

  it('falls back to null when a non-empty payload decodes to zero bytes', async () => {
    // "=" is a truthy payload that base64-decodes to an empty Buffer, exercising
    // the length-0 guard after decoding (distinct from the empty-payload guard).
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: 'data:image/png;base64,=' },
    });

    await documentController.generateDocument(req, res);

    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
  });

  it('honours an explicit params.logo override without fetching stored branding', async () => {
    req.body.params.logo = tinyPng;

    await documentController.generateDocument(req, res);

    expect(Settings.getCompanySettings).not.toHaveBeenCalled();
    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo.equals(tinyPng)).toBe(true);
  });
});
