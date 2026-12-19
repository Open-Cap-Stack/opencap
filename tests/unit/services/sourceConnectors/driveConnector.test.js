/**
 * Drive Connector Tests
 * Issue #628 (real implementation): fetches the user's actually-selected
 * Drive files via the real Google OAuth integration instead of returning
 * hardcoded mock documents regardless of connection state or file selection.
 */

jest.mock('axios');
// Factory mock, not a bare auto-mock: a bare `jest.mock(...)` still LOADS the
// real googleIntegrationService to derive the auto-mock's shape, which pulls
// in models/base/ZeroDBModel -> services/zerodbService — a singleton whose
// constructor calls `axios.create(...).interceptors...` at require time. Under
// the auto-mocked `axios` above that throws before a single test runs (same
// gotcha documented in tests/unit/services/quickbooksService.test.js).
jest.mock('../../../../services/googleIntegrationService', () => ({
  checkGoogleConnection: jest.fn(),
  getStoredToken: jest.fn(),
}));
jest.mock('../../../../services/intakeNormalizerService', () => ({
  extractTextFromBuffer: jest.fn(),
}));

const axios = require('axios');
const googleIntegrationService = require('../../../../services/googleIntegrationService');
const { extractTextFromBuffer } = require('../../../../services/intakeNormalizerService');
const { connect, fetchDocuments } = require('../../../../services/sourceConnectors/driveConnector');

describe('driveConnector', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    extractTextFromBuffer.mockResolvedValue('extracted text');
  });

  describe('connect()', () => {
    it('returns connected: true and source: drive', () => {
      expect(connect('code')).toEqual({ connected: true, source: 'drive' });
    });
  });

  describe('fetchDocuments()', () => {
    it('errors without a userId rather than silently returning nothing useful', async () => {
      const result = await fetchDocuments(null, 'Co', 'f@co.com', { importIds: ['file-1'] });
      expect(result.status).toBe('error');
      expect(result.documents).toEqual([]);
      expect(googleIntegrationService.checkGoogleConnection).not.toHaveBeenCalled();
    });

    it('returns an empty, successful result when no files were selected', async () => {
      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: [] });
      expect(result).toEqual({ source: 'drive', status: 'success', error: null, documents: [] });
      expect(googleIntegrationService.checkGoogleConnection).not.toHaveBeenCalled();
    });

    it('errors when Google is not connected for this user', async () => {
      googleIntegrationService.checkGoogleConnection.mockResolvedValue({ connected: false });
      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: ['file-1'] });
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/not connected/i);
    });

    it('errors when the stored token is missing/expired', async () => {
      googleIntegrationService.checkGoogleConnection.mockResolvedValue({ connected: true });
      googleIntegrationService.getStoredToken.mockResolvedValue(null);
      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: ['file-1'] });
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/token expired/i);
    });

    it('downloads a regular binary file via alt=media', async () => {
      googleIntegrationService.checkGoogleConnection.mockResolvedValue({ connected: true });
      googleIntegrationService.getStoredToken.mockResolvedValue('tok_123');
      axios.get.mockImplementation((url, config) => {
        if (url.endsWith('/files/file-1') && !config.params?.alt) {
          return Promise.resolve({ data: { id: 'file-1', name: 'Report.pdf', mimeType: 'application/pdf', size: '1024', webViewLink: 'https://drive.google.com/x' } });
        }
        if (config.params?.alt === 'media') {
          return Promise.resolve({ data: Buffer.from('pdf bytes') });
        }
        throw new Error(`unexpected request: ${url}`);
      });

      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: ['file-1'] });

      expect(result.status).toBe('success');
      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        source: 'drive',
        originalName: 'Report.pdf',
        mimeType: 'application/pdf',
        textContent: 'extracted text',
        metadata: expect.objectContaining({ fileSize: 1024, driveUrl: 'https://drive.google.com/x' }),
      });
      expect(extractTextFromBuffer).toHaveBeenCalledWith(Buffer.from('pdf bytes'), 'application/pdf', 'Report.pdf');
    });

    it('exports a native Google Doc to DOCX instead of attempting alt=media (which 403s on native files)', async () => {
      googleIntegrationService.checkGoogleConnection.mockResolvedValue({ connected: true });
      googleIntegrationService.getStoredToken.mockResolvedValue('tok_123');
      axios.get.mockImplementation((url, config) => {
        if (url.endsWith('/files/doc-1') && !url.includes('/export')) {
          return Promise.resolve({ data: { id: 'doc-1', name: 'Board Minutes', mimeType: 'application/vnd.google-apps.document', size: undefined, webViewLink: null } });
        }
        if (url.endsWith('/doc-1/export')) {
          expect(config.params.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
          return Promise.resolve({ data: Buffer.from('docx bytes') });
        }
        throw new Error(`unexpected request: ${url}`);
      });

      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: ['doc-1'] });

      expect(result.documents[0].originalName).toBe('Board Minutes.docx');
      expect(result.documents[0].mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    });

    it('skips a file that fails to download rather than failing the whole batch', async () => {
      googleIntegrationService.checkGoogleConnection.mockResolvedValue({ connected: true });
      googleIntegrationService.getStoredToken.mockResolvedValue('tok_123');
      axios.get.mockImplementation((url, config) => {
        if (url.endsWith('/files/bad-1')) return Promise.reject(new Error('404'));
        if (url.endsWith('/files/good-1') && !config?.params?.alt) {
          return Promise.resolve({ data: { id: 'good-1', name: 'Ok.pdf', mimeType: 'application/pdf', size: '10' } });
        }
        if (config?.params?.alt === 'media') return Promise.resolve({ data: Buffer.from('x') });
        throw new Error(`unexpected request: ${url}`);
      });

      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: ['bad-1', 'good-1'] });

      expect(result.status).toBe('success');
      expect(result.documents).toHaveLength(1);
      expect(result.documents[0].originalName).toBe('Ok.pdf');
    });
  });
});
