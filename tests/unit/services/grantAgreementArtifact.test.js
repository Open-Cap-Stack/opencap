/**
 * Grant Agreement Artifact Storage — Unit Tests
 * Issue #2261: store the generated grant agreement as a real ZeroDB artifact
 * (downloadable/previewable, with a size) instead of inline text only.
 *
 * The ZeroDB file API is mocked here (via fileStorageService) — these tests
 * never upload to the live project.
 */

process.env.SKIP_DB_SETUP = 'true';

// Mock the file-storage layer so nothing reaches the live ZeroDB project.
jest.mock('../../../services/fileStorageService', () => ({
  uploadFile: jest.fn()
}));

// Agreement building is exercised by its own suite; stub the DB-backed deps it
// uses so requiring the service does not try to reach ZeroDB.
jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn().mockResolvedValue([]),
  create: jest.fn()
}));
jest.mock('../../../services/documentTemplateService', () => ({
  generateDocument: jest.fn()
}));

const grantAgreementService = require('../../../services/grantAgreementService');
const fileStorageService = require('../../../services/fileStorageService');

const sampleAgreement = {
  content: [
    'Acme, Inc.',
    'Incentive Stock Option (ISO) Grant Agreement',
    '',
    'This Agreement confirms the grant of equity described below to Jane Doe.',
    '',
    'Grantee: Jane Doe',
    'Number of Shares: 10000'
  ].join('\n'),
  htmlContent: '<div class="grant-agreement"><h1>Acme, Inc.</h1></div>'
};

const sampleGrant = {
  grantId: 'GRANT-ABC-001',
  companyId: 'COMP-001',
  employeeId: 'EMP-001',
  grantType: 'ISO',
  numberOfShares: 10000
};

describe('grantAgreementService.renderAgreementPdf', () => {
  it('renders the agreement body to a valid PDF buffer', async () => {
    const buffer = await grantAgreementService.renderAgreementPdf(sampleAgreement, {
      title: 'Stock Option Agreement — Jane Doe'
    });

    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.length).toBeGreaterThan(0);
    // Every PDF starts with the %PDF- magic header.
    expect(buffer.slice(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('still renders a PDF when the agreement has no text body', async () => {
    const buffer = await grantAgreementService.renderAgreementPdf(
      { content: '', htmlContent: '' },
      {}
    );
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.slice(0, 5).toString('latin1')).toBe('%PDF-');
  });
});

describe('grantAgreementService.slugifyForFilename', () => {
  it('collapses unsafe characters so no separator or quote survives', () => {
    expect(grantAgreementService.slugifyForFilename("O'Brien, Jr./../x")).toBe('O-Brien-Jr.-..-x');
    expect(grantAgreementService.slugifyForFilename('  Jane Doe  ')).toBe('Jane-Doe');
  });

  it('returns empty string for empty/nullish input', () => {
    expect(grantAgreementService.slugifyForFilename('')).toBe('');
    expect(grantAgreementService.slugifyForFilename(null)).toBe('');
    expect(grantAgreementService.slugifyForFilename(undefined)).toBe('');
  });
});

describe('grantAgreementService.storeGrantAgreementArtifact', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('uploads a company-scoped PDF artifact and returns its reference', async () => {
    fileStorageService.uploadFile.mockResolvedValue({
      id: 'file-xyz-789',
      fileKey: 'opencap/files/123-stock-option-agreement.pdf',
      fileName: 'stock-option-agreement-Jane-Doe-GRANT-ABC-001.pdf',
      size: 4321,
      contentType: 'application/pdf'
    });

    const ref = await grantAgreementService.storeGrantAgreementArtifact(
      sampleAgreement,
      sampleGrant,
      { granteeName: 'Jane Doe', uploadedBy: 'user-1' }
    );

    // The real PDF bytes went to the storage layer, scoped to the grant's company.
    expect(fileStorageService.uploadFile).toHaveBeenCalledTimes(1);
    const [buffer, fileName, options] = fileStorageService.uploadFile.mock.calls[0];
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.slice(0, 5).toString('latin1')).toBe('%PDF-');
    expect(fileName).toBe('stock-option-agreement-Jane-Doe-GRANT-ABC-001.pdf');
    expect(options.companyId).toBe('COMP-001');
    expect(options.category).toBe('legal');
    expect(options.metadata).toMatchObject({ grantId: 'GRANT-ABC-001', documentType: 'agreement' });

    // The returned reference carries the fields the document record needs.
    expect(ref).toMatchObject({
      fileId: 'file-xyz-789',
      artifactId: 'file-xyz-789',
      size: 4321,
      mimeType: 'application/pdf',
      fileName: 'stock-option-agreement-Jane-Doe-GRANT-ABC-001.pdf'
    });
    expect(typeof ref.fileContentBase64).toBe('string');
    expect(ref.fileContentBase64.length).toBeGreaterThan(0);
    // The base64 payload is the uploaded PDF.
    expect(Buffer.from(ref.fileContentBase64, 'base64').slice(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('falls back to the buffer length when the storage layer omits a size', async () => {
    fileStorageService.uploadFile.mockResolvedValue({ id: 'file-1' });

    const ref = await grantAgreementService.storeGrantAgreementArtifact(
      sampleAgreement,
      sampleGrant,
      { granteeName: 'Jane Doe' }
    );

    expect(ref.fileId).toBe('file-1');
    expect(ref.mimeType).toBe('application/pdf');
    expect(ref.size).toBeGreaterThan(0);
  });

  it('returns null (non-fatal) when the upload fails', async () => {
    fileStorageService.uploadFile.mockRejectedValue(new Error('ZeroDB storage unavailable'));

    const ref = await grantAgreementService.storeGrantAgreementArtifact(
      sampleAgreement,
      sampleGrant,
      { granteeName: 'Jane Doe' }
    );

    expect(ref).toBeNull();
  });

  it('returns null when the storage layer returns no id', async () => {
    fileStorageService.uploadFile.mockResolvedValue({ fileName: 'x.pdf' });

    const ref = await grantAgreementService.storeGrantAgreementArtifact(
      sampleAgreement,
      sampleGrant,
      { granteeName: 'Jane Doe' }
    );

    expect(ref).toBeNull();
  });

  it('returns null and never uploads when the grant has no companyId', async () => {
    const ref = await grantAgreementService.storeGrantAgreementArtifact(
      sampleAgreement,
      { grantId: 'GRANT-NO-CO' },
      { granteeName: 'Jane Doe' }
    );

    expect(ref).toBeNull();
    expect(fileStorageService.uploadFile).not.toHaveBeenCalled();
  });

  it('uses safe fallback filename fragments when name/grantId are absent', async () => {
    fileStorageService.uploadFile.mockResolvedValue({ id: 'file-2', size: 10, contentType: 'application/pdf' });

    await grantAgreementService.storeGrantAgreementArtifact(
      sampleAgreement,
      { companyId: 'COMP-001' },
      {}
    );

    const [, fileName] = fileStorageService.uploadFile.mock.calls[0];
    expect(fileName).toBe('stock-option-agreement-grantee-grant.pdf');
  });

  it('returns null (non-fatal) and never uploads when PDF rendering fails', async () => {
    const renderSpy = jest
      .spyOn(grantAgreementService, 'renderAgreementPdf')
      .mockRejectedValue(new Error('pdfkit exploded'));

    const ref = await grantAgreementService.storeGrantAgreementArtifact(
      sampleAgreement,
      sampleGrant,
      { granteeName: 'Jane Doe' }
    );

    expect(ref).toBeNull();
    expect(fileStorageService.uploadFile).not.toHaveBeenCalled();
    renderSpy.mockRestore();
  });
});
