'use strict';

/**
 * generateDocument logo resolution tests (issue #2298).
 *
 * generateDocument resolves the company's stored logo (Settings.branding.logo),
 * fetches the bytes via fileStorageService, and passes them to the generator —
 * with a graceful fallback (logo = null) for no-logo, unfetchable, and SVG
 * cases so the #2297 monogram fallback stays intact and generation never fails.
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

  it('passes the fetched PNG logo bytes to the generator', async () => {
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: 'file_logo' },
    });
    fileStorageService.downloadFile.mockResolvedValue({
      data: tinyPng,
      contentType: 'image/png',
    });

    await documentController.generateDocument(req, res);

    expect(fileStorageService.downloadFile).toHaveBeenCalledWith(
      'file_logo',
      expect.objectContaining({ includeMetadata: true })
    );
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

  it('falls back to null (no throw) when the logo download fails', async () => {
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: 'file_gone' },
    });
    fileStorageService.downloadFile.mockRejectedValue(new Error('File not found'));

    await documentController.generateDocument(req, res);

    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
    expect(status).toHaveBeenCalledWith(201);
  });

  it('falls back to null when the stored logo is an SVG (PDFKit cannot draw it)', async () => {
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: 'file_svg' },
    });
    fileStorageService.downloadFile.mockResolvedValue({
      data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      contentType: 'image/svg+xml',
    });

    await documentController.generateDocument(req, res);

    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
    expect(status).toHaveBeenCalledWith(201);
  });

  it('detects SVG by content sniffing even when the stored type is octet-stream', async () => {
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: 'file_svg2' },
    });
    fileStorageService.downloadFile.mockResolvedValue({
      data: Buffer.from('<?xml version="1.0"?><svg></svg>'),
      contentType: 'application/octet-stream',
    });

    await documentController.generateDocument(req, res);

    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
  });

  it('passes logo=null when the caller has no resolvable company', async () => {
    req.user = { userId: 'user-1', role: 'employee' }; // no companyId
    Settings.getCompanySettings.mockResolvedValue({ branding: { logo: 'x' } });

    await documentController.generateDocument(req, res);

    expect(Settings.getCompanySettings).not.toHaveBeenCalled();
    const passed = documentGeneratorService.generateRSPA.mock.calls[0][0];
    expect(passed.logo).toBeNull();
  });

  it('falls back to null when the downloaded file has no data', async () => {
    Settings.getCompanySettings.mockResolvedValue({
      companyId: 'company-1',
      branding: { logo: 'file_empty' },
    });
    fileStorageService.downloadFile.mockResolvedValue({ data: null, contentType: 'image/png' });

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
