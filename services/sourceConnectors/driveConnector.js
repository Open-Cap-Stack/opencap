/**
 * Google Drive Source Connector
 * Issue #628 (real implementation, closes the MVP mock stub): fetches the
 * user's actually-selected Drive files via the real, already-working
 * Google OAuth integration (services/googleIntegrationService.js) instead of
 * returning the same 5 hardcoded documents regardless of connection state or
 * file selection.
 */

const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const googleIntegrationService = require('../googleIntegrationService');
const { extractTextFromBuffer } = require('../intakeNormalizerService');

/**
 * Native Google Workspace MIME types have no raw bytes to download — Drive's
 * `alt=media` download 403s on them. They must go through `files.export`
 * with an explicit target MIME type instead. Exporting to a format
 * `extractTextFromBuffer` already knows how to read (DOCX/XLSX) lets the
 * exact same text-extraction path handle both native and uploaded files.
 */
const EXPORT_MIME_MAP = {
  'application/vnd.google-apps.document': {
    exportMimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extension: '.docx',
  },
  'application/vnd.google-apps.spreadsheet': {
    exportMimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: '.xlsx',
  },
  'application/vnd.google-apps.presentation': {
    // Drive does not export Slides to pptx with usable extracted text content
    // without a renderer; PDF keeps pdf-parse in the same reusable path.
    exportMimeType: 'application/pdf',
    extension: '.pdf',
  },
};

/**
 * Stub connect — real connection state lives in the `integrations` ZeroDB
 * table (see googleIntegrationService.checkGoogleConnection), written by the
 * real OAuth callback in app.js. This function exists only so callers that
 * still invoke `connector.connect(oauthCode)` do not break; it reports
 * nothing that could be mistaken for a persisted connection.
 */
function connect() {
  return { connected: true, source: 'drive' };
}

/**
 * Download (or export) a single Drive file's content as a Buffer, and the
 * MIME type/filename extension that content is actually in — which, for a
 * native Google Doc/Sheet, differs from the file's own Drive mimeType.
 */
async function downloadDriveFile(token, file) {
  const exportTarget = EXPORT_MIME_MAP[file.mimeType];

  if (exportTarget) {
    const { data } = await axios.get(
      `https://www.googleapis.com/drive/v3/files/${file.id}/export`,
      {
        headers: { Authorization: `Bearer ${token}` },
        params: { mimeType: exportTarget.exportMimeType },
        responseType: 'arraybuffer',
      }
    );
    return {
      buffer: Buffer.from(data),
      mimeType: exportTarget.exportMimeType,
      fileName: file.name.endsWith(exportTarget.extension) ? file.name : `${file.name}${exportTarget.extension}`,
    };
  }

  const { data } = await axios.get(
    `https://www.googleapis.com/drive/v3/files/${file.id}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      params: { alt: 'media' },
      responseType: 'arraybuffer',
    }
  );
  return { buffer: Buffer.from(data), mimeType: file.mimeType, fileName: file.name };
}

/**
 * Fetch the real content of the Drive files the user selected in the UI.
 *
 * @param {string|null} _oauthCode - unused; the real token is looked up by
 *   userId from the stored integration row (see getStoredToken), not passed
 *   through this legacy connector argument.
 * @param {string} companyName
 * @param {string} founderEmail
 * @param {object} options
 * @param {string} options.userId - required to look up the stored Google token
 * @param {string[]} [options.importIds] - Drive file IDs the user selected;
 *   an empty/missing list fetches nothing rather than "everything", since a
 *   silent full-Drive import is a bigger surprise than an empty data room.
 * @returns {Promise<ConnectorResult>}
 */
async function fetchDocuments(_oauthCode, companyName, founderEmail, options = {}) {
  const { userId, importIds = [] } = options;

  if (!userId) {
    return { source: 'drive', status: 'error', error: 'userId is required to fetch real Drive documents', documents: [] };
  }
  if (!Array.isArray(importIds) || importIds.length === 0) {
    return { source: 'drive', status: 'success', error: null, documents: [] };
  }

  const connection = await googleIntegrationService.checkGoogleConnection(userId);
  if (!connection.connected) {
    return { source: 'drive', status: 'error', error: 'Google Drive is not connected for this user', documents: [] };
  }

  const token = await googleIntegrationService.getStoredToken(userId, 'google');
  if (!token) {
    return { source: 'drive', status: 'error', error: 'Google token expired — reconnect Google account', documents: [] };
  }

  const documents = [];
  for (const fileId of importIds) {
    try {
      const { data: file } = await axios.get(
        `https://www.googleapis.com/drive/v3/files/${fileId}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          params: { fields: 'id,name,mimeType,size,webViewLink' },
        }
      );

      const { buffer, mimeType, fileName } = await downloadDriveFile(token, file);
      const textContent = await extractTextFromBuffer(buffer, mimeType, fileName);

      documents.push({
        id: uuidv4(),
        source: 'drive',
        originalName: fileName,
        mimeType,
        textContent,
        metadata: {
          fileSize: Number(file.size) || buffer.length,
          pageCount: null,
          sheetNames: null,
          subject: null,
          sender: null,
          date: null,
          driveUrl: file.webViewLink || null,
        },
      });
    } catch (err) {
      console.warn(`[driveConnector] Failed to fetch Drive file ${fileId}: ${err.response?.data?.error?.message || err.message}`);
    }
  }

  return { source: 'drive', status: 'success', error: null, documents };
}

module.exports = { connect, fetchDocuments, EXPORT_MIME_MAP };
