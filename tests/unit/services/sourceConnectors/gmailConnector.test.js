/**
 * Gmail Connector Tests
 * Issue #628 (real implementation): fetches the user's actually-selected
 * Gmail attachments via the real Google OAuth integration instead of
 * returning hardcoded mock documents regardless of connection state or
 * attachment selection.
 */

jest.mock('axios');
// Factory mock — see driveConnector.test.js for why a bare jest.mock(...)
// here would still load the real googleIntegrationService and crash on its
// transitive zerodbService require under an auto-mocked axios.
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
const { connect, fetchDocuments } = require('../../../../services/sourceConnectors/gmailConnector');

describe('gmailConnector', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    extractTextFromBuffer.mockResolvedValue('extracted text');
  });

  describe('connect()', () => {
    it('returns connected: true and source: gmail', () => {
      expect(connect('mock-oauth-code')).toEqual({ connected: true, source: 'gmail' });
    });
  });

  describe('fetchDocuments()', () => {
    it('errors without a userId', async () => {
      const result = await fetchDocuments(null, 'Co', 'f@co.com', { importIds: ['msg1:att1'] });
      expect(result.status).toBe('error');
      expect(result.documents).toEqual([]);
    });

    it('returns an empty, successful result when nothing was selected', async () => {
      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: [] });
      expect(result).toEqual({ source: 'gmail', status: 'success', error: null, documents: [] });
      expect(googleIntegrationService.checkGoogleConnection).not.toHaveBeenCalled();
    });

    it('errors when Gmail is not connected', async () => {
      googleIntegrationService.checkGoogleConnection.mockResolvedValue({ connected: false });
      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: ['msg1:att1'] });
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/not connected/i);
    });

    it('errors when the stored token is missing', async () => {
      googleIntegrationService.checkGoogleConnection.mockResolvedValue({ connected: true });
      googleIntegrationService.getStoredToken.mockResolvedValue(null);
      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: ['msg1:att1'] });
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/token expired/i);
    });

    it('skips a key with no parseable messageId:attachmentId separator', async () => {
      googleIntegrationService.checkGoogleConnection.mockResolvedValue({ connected: true });
      googleIntegrationService.getStoredToken.mockResolvedValue('tok');
      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: ['just-a-filename.pdf'] });
      expect(result.status).toBe('success');
      expect(result.documents).toEqual([]);
      expect(axios.get).not.toHaveBeenCalled();
    });

    it('fetches the real attachment bytes and message metadata for a selected attachment', async () => {
      googleIntegrationService.checkGoogleConnection.mockResolvedValue({ connected: true });
      googleIntegrationService.getStoredToken.mockResolvedValue('tok_123');
      axios.get.mockImplementation((url) => {
        if (url.endsWith('/messages/msg1')) {
          return Promise.resolve({
            data: {
              payload: {
                headers: [
                  { name: 'Subject', value: 'Invoice' },
                  { name: 'From', value: 'billing@vendor.com' },
                  { name: 'Date', value: '2026-01-01' },
                ],
                parts: [{ filename: 'invoice.pdf', mimeType: 'application/pdf', body: { attachmentId: 'att1' } }],
              },
            },
          });
        }
        if (url.endsWith('/messages/msg1/attachments/att1')) {
          return Promise.resolve({ data: { data: Buffer.from('pdf bytes').toString('base64url'), size: 9 } });
        }
        throw new Error(`unexpected request: ${url}`);
      });

      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: ['msg1:att1'] });

      expect(result.status).toBe('success');
      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        source: 'gmail',
        originalName: 'invoice.pdf',
        mimeType: 'application/pdf',
        textContent: 'extracted text',
        metadata: expect.objectContaining({ subject: 'Invoice', sender: 'billing@vendor.com', date: '2026-01-01' }),
      });
      expect(extractTextFromBuffer).toHaveBeenCalledWith(Buffer.from('pdf bytes'), 'application/pdf', 'invoice.pdf');
    });

    it('skips an attachment that fails to fetch rather than failing the whole batch', async () => {
      googleIntegrationService.checkGoogleConnection.mockResolvedValue({ connected: true });
      googleIntegrationService.getStoredToken.mockResolvedValue('tok');
      axios.get.mockRejectedValue(new Error('404'));

      const result = await fetchDocuments(null, 'Co', 'f@co.com', { userId: 'u1', importIds: ['msg1:att1'] });

      expect(result.status).toBe('success');
      expect(result.documents).toEqual([]);
    });
  });
});
