/**
 * Carta Source Connector
 * Issue #628: OAuth connector stub for Carta — returns mock documents in MVP
 * Issue #641: Browser automation mode with mock fallback
 *
 * In production this would exchange an OAuth code for tokens and
 * pull real cap table / 409A data via Carta's API. In MVP it returns curated mock data.
 * When options.automationMode === 'browser', delegates to browserAutomationService.
 */

const { v4: uuidv4 } = require('uuid');
const { automateCartaFetch } = require('../browserAutomationService');

const MOCK_DOCUMENTS = [
  {
    originalName: 'Cap Table - Carta Export.json',
    mimeType: 'application/json',
    textContent: 'Shareholders: Founders 50% (2,500,000 shares common), Sequoia Capital 30% (1,500,000 Series A preferred), Kleiner Perkins 15% (750,000 Series A preferred), Angel investors 5% (250,000 common). Last 409A valuation: $25,000,000 post-money Series A, dated 6 months ago.',
    metadata: {
      fileSize: 87400,
      pageCount: null,
      sheetNames: null,
      subject: null,
      sender: null,
      date: '2024-03-01',
      driveUrl: null
    }
  },
  {
    originalName: 'Stock Option Grants - Active.csv',
    mimeType: 'text/csv',
    textContent: 'Active option grants: 847,000 options granted, 423,000 vested, 424,000 unvested. Exercise price: $2.50 (last 409A FMV). 4-year vesting, 1-year cliff.',
    metadata: {
      fileSize: 24100,
      pageCount: null,
      sheetNames: null,
      subject: null,
      sender: null,
      date: '2024-03-01',
      driveUrl: null
    }
  },
  {
    originalName: 'Valuations History.json',
    mimeType: 'application/json',
    textContent: 'Valuation history: Seed $3M (2022), Series A $25M (2024). Current 409A FMV per share: $2.50. Preferred liquidation preference: 1x non-participating.',
    metadata: {
      fileSize: 18900,
      pageCount: null,
      sheetNames: null,
      subject: null,
      sender: null,
      date: '2024-03-01',
      driveUrl: null
    }
  }
];

/**
 * Stub connect — exchanges OAuth code for tokens.
 *
 * @param {string} oauthCode
 * @returns {{ connected: boolean, source: string }}
 */
function connect(oauthCode) {
  return { connected: true, source: 'carta' };
}

/**
 * Fetch Carta documents for the given company.
 * When options.automationMode === 'browser' and options.jobId is present
 * (set only when the user actually supplied real Carta credentials — see
 * dataRoomReconstructController.js's startJob), attempts real
 * Playwright-based extraction.
 *
 * Issue #2352: a failed/empty automation attempt, OR no credentials having
 * been supplied at all, used to fall through to MOCK_DOCUMENTS under
 * `status: 'success'` with no way for the caller to tell it apart from a
 * real result — a fictional cap table (a fabricated "Sequoia Capital"/
 * "Kleiner Perkins" 409A) silently merged into a real, investor-facing data
 * room. Both fallback paths now return `isMockData: true` and a real
 * `error` describing why, so the pipeline (dataRoomReconstructorService.js)
 * can warn the user instead of presenting fabricated data as real.
 *
 * @param {string|null} token
 * @param {string} companyName
 * @param {string} founderEmail
 * @param {{ jobId?: string, automationMode?: string }} [options]
 * @returns {Promise<ConnectorResult>}
 */
async function fetchDocuments(token, companyName, founderEmail, options = {}) {
  const { jobId, automationMode } = options;
  let automationError = null;

  if (automationMode === 'browser' && jobId) {
    try {
      const result = await automateCartaFetch(jobId, companyName);
      if (Array.isArray(result) && result.length > 0) {
        return {
          source: 'carta',
          status: 'success',
          error: null,
          isMockData: false,
          documents: result
        };
      }
      automationError = 'Carta browser automation returned no documents (session may have expired or the page layout changed).';
    } catch (err) {
      automationError = `Carta browser automation failed: ${err.message}`;
    }
  } else {
    automationError = 'No Carta credentials were provided — nothing real to connect to.';
  }

  const documents = MOCK_DOCUMENTS.map(doc => ({
    id: uuidv4(),
    source: 'carta',
    originalName: doc.originalName,
    mimeType: doc.mimeType,
    textContent: doc.textContent,
    metadata: { ...doc.metadata }
  }));

  return {
    source: 'carta',
    status: 'success',
    error: automationError,
    isMockData: true,
    documents
  };
}

module.exports = { connect, fetchDocuments };
