/**
 * Gmail Source Connector
 * Issue #628 (real implementation, closes the MVP mock stub): fetches the
 * user's actually-selected Gmail attachments via the real, already-working
 * Google OAuth integration (services/googleIntegrationService.js) instead of
 * returning the same 4 hardcoded documents regardless of connection state or
 * attachment selection.
 */

const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const googleIntegrationService = require('../googleIntegrationService');
const { extractTextFromBuffer } = require('../intakeNormalizerService');

/** See googleIntegrationService.searchGmailAttachments's `id` field. */
function parseAttachmentKey(key) {
  const sepIndex = key.indexOf(':');
  if (sepIndex === -1) return null;
  return { messageId: key.slice(0, sepIndex), attachmentId: key.slice(sepIndex + 1) };
}

/**
 * Stub connect — real connection state lives in the `integrations` ZeroDB
 * table, written by the real OAuth callback in app.js. Kept so callers that
 * still invoke `connector.connect(oauthCode)` do not break.
 */
function connect() {
  return { connected: true, source: 'gmail' };
}

/**
 * Fetch the real content of the Gmail attachments the user selected in the UI.
 *
 * @param {string|null} _oauthCode - unused; see driveConnector's identical note.
 * @param {string} companyName
 * @param {string} founderEmail
 * @param {object} options
 * @param {string} options.userId - required to look up the stored Google token
 * @param {string[]} [options.importIds] - `messageId:attachmentId` keys the
 *   user selected (see googleIntegrationService.searchGmailAttachments's
 *   `id` field); an empty/missing list fetches nothing.
 * @returns {Promise<ConnectorResult>}
 */
async function fetchDocuments(_oauthCode, companyName, founderEmail, options = {}) {
  const { userId, importIds = [] } = options;

  if (!userId) {
    return { source: 'gmail', status: 'error', error: 'userId is required to fetch real Gmail documents', documents: [] };
  }
  if (!Array.isArray(importIds) || importIds.length === 0) {
    return { source: 'gmail', status: 'success', error: null, documents: [] };
  }

  const connection = await googleIntegrationService.checkGoogleConnection(userId);
  if (!connection.connected) {
    return { source: 'gmail', status: 'error', error: 'Gmail is not connected for this user', documents: [] };
  }

  const token = await googleIntegrationService.getStoredToken(userId, 'google') || await googleIntegrationService.getStoredToken(userId, 'gmail');
  if (!token) {
    return { source: 'gmail', status: 'error', error: 'Google token expired — reconnect Google account', documents: [] };
  }

  const documents = [];
  for (const key of importIds) {
    const parsed = parseAttachmentKey(key);
    if (!parsed) {
      console.warn(`[gmailConnector] Skipping unparseable attachment key: ${key}`);
      continue;
    }
    const { messageId, attachmentId } = parsed;

    try {
      const [{ data: message }, { data: attachment }] = await Promise.all([
        axios.get(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}`, {
          headers: { Authorization: `Bearer ${token}` },
          params: { format: 'metadata', metadataHeaders: ['Subject', 'From', 'Date'] },
        }),
        axios.get(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}/attachments/${attachmentId}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      ]);

      const subject = message.payload?.headers?.find(h => h.name === 'Subject')?.value || 'No subject';
      const from = message.payload?.headers?.find(h => h.name === 'From')?.value || '';
      const date = message.payload?.headers?.find(h => h.name === 'Date')?.value || '';
      const part = message.payload?.parts?.find(p => p.body?.attachmentId === attachmentId);
      const fileName = part?.filename || `attachment-${attachmentId}`;
      const mimeType = part?.mimeType || 'application/octet-stream';

      // Gmail attachment bodies are base64url, not standard base64.
      const buffer = Buffer.from(attachment.data, 'base64url');
      const textContent = await extractTextFromBuffer(buffer, mimeType, fileName);

      documents.push({
        id: uuidv4(),
        source: 'gmail',
        originalName: fileName,
        mimeType,
        textContent,
        metadata: {
          fileSize: attachment.size || buffer.length,
          pageCount: null,
          sheetNames: null,
          subject,
          sender: from,
          date,
          driveUrl: null,
        },
      });
    } catch (err) {
      console.warn(`[gmailConnector] Failed to fetch Gmail attachment ${key}: ${err.response?.data?.error?.message || err.message}`);
    }
  }

  return { source: 'gmail', status: 'success', error: null, documents };
}

module.exports = { connect, fetchDocuments };
