'use strict';

/**
 * Data Room Extraction Controller
 * Issue #616: POST /api/v1/data-rooms/:id/extract
 *
 * Provides structured extraction from data room PDFs into draft OpenCap records,
 * held in a pending review queue before committing to main tables.
 */

const { v4: uuidv4 } = require('uuid');
const { ainativeChatWithRetry } = require('../services/ainativeAgentService');
const DataRoom = require('../models/DataRoom');
const PendingExtraction = require('../models/PendingExtraction');
const Stakeholder = require('../models/Stakeholder');
const ShareClass = require('../models/ShareClass');
const EquityGrant = require('../models/EquityGrant');
const SAFE = require('../models/SAFE');
const { isCompanyScopeSatisfied } = require('../middleware/companyScope');
const {
  NON_COMMITTING_RECORD_TYPES,
  normaliseExtractedData,
} = require('../services/extractionVocabulary');

/**
 * Issue #1048: this controller had NO company-ownership check anywhere — a grep
 * for every ownership primitive returned zero across all four handlers. The
 * route gate established a role and nothing established a company.
 *
 * The severe part is not the read leak. `extractRecords` built each pending row
 * with
 *
 *     companyId: companyId || dataRoom.ownerCompany,
 *
 * where `companyId` is `req.user?.companyId` (:50). So a caller extracting from
 * ANOTHER company's data room got the AI-extracted records stamped with THEIR
 * OWN company — the `|| dataRoom.ownerCompany` fallback only applied to a
 * scopeless caller, which made the common case the wrong one.
 *
 * `approveExtraction` then resolved a pending row by id with no ownership check
 * and `commitRecord` wrote it into the REAL cap-table tables — Stakeholder,
 * ShareClass, EquityGrant, SAFE — under that companyId. So the sequence was:
 *
 *   1. extract from company B's data room  -> rows created with companyId = A
 *   2. approve (unguarded)                 -> commitRecord writes them
 *   3. B's confidential cap-table data now lives in A's tables
 *
 * That is a durable cross-tenant WRITE, not a response-time leak: the rows then
 * look like A's own data to every downstream reader (reports, 409A exports,
 * dilution math), and reversing it means telling them apart from legitimate
 * records after the fact.
 *
 * Data rooms carry tenancy under `ownerCompany`, NOT `companyId` — one of the
 * aliases #970 had to add after 19 real spacetime-industries rooms proved to be
 * universally readable. So ownership goes through isCompanyScopeSatisfied,
 * which resolves aliases, rather than a hand-written `=== companyId` compare.
 * Assuming the field name is the exact mistake #970 exists to prevent.
 */

/**
 * Issue #1048: data-room resolution is shared with dataRoomAnalyzeController,
 * which had the identical gap. It lives in controllers/helpers/dataRoomAccess
 * rather than being written twice — duplicating a tenancy comparison is the
 * #984 drift pattern, where eight copies each failed to inherit #970's fix.
 */
const { resolveOwnedDataRoom, dataRoomCompanyId } = require('./helpers/dataRoomAccess');

/**
 * Resolve a pending extraction and authorize it. Returns the extraction, or
 * null after sending the response.
 *
 * Authorizes through the extraction's own companyId. Note this is only sound
 * BECAUSE extractRecords now stamps rows with the DATA ROOM's company rather
 * than the caller's — otherwise a mis-attributed row would authorize against
 * the attacker's own company and pass.
 */
const resolveOwnedExtraction = async (req, res, extractionId) => {
  const extraction = await PendingExtraction.findOne({ extractionId });

  if (!extraction) {
    res.status(404).json({ message: 'Extraction not found' });
    return null;
  }

  if (!isCompanyScopeSatisfied(extraction, req.user)) {
    res.status(404).json({ message: 'Extraction not found' });
    return null;
  }

  return extraction;
};

// Map record types to their target models
const MODEL_MAP = {
  stakeholder: Stakeholder,
  shareClass: ShareClass,
  equityGrant: EquityGrant,
  safe: SAFE,
};

// System prompt for structured extraction
const EXTRACTION_SYSTEM_PROMPT = `You are a financial document analysis assistant for cap table management.
Extract structured records from the provided document metadata.

Return a JSON object with the following arrays (each may be empty):
{
  "stakeholders": [{ "name": string, "email": string, "role": string, "ownershipPercentage": number, "confidence": number(0-1) }],
  "shareClasses": [{ "name": string, "type": string, "authorizedShares": number, "pricePerShare": number, "confidence": number(0-1) }],
  "equityGrants": [{ "grantee": string, "shares": number, "grantDate": string, "vestingSchedule": string, "grantType": string, "strikePrice": number, "confidence": number(0-1) }],
  "safes": [{ "investor": string, "amount": number, "valuationCap": number, "discount": number, "safeType": string, "confidence": number(0-1) }]
}

Only include records you can identify with reasonable confidence. Set confidence to a value between 0 and 1.
Respond with valid JSON only.`;

/**
 * POST /api/v1/data-rooms/:id/extract
 * Extract structured records from data room documents using AI
 */
exports.extractRecords = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.userId;

    // Issue #1048: load AND authorize the data room before extracting from it.
    const dataRoom = await resolveOwnedDataRoom(req, res, id);
    if (!dataRoom) return undefined;

    // Issue #1048: the extraction belongs to the company whose documents
    // produced it — NEVER to whoever happened to run it. This used to be
    // `req.user?.companyId`, with the data room's company only as a fallback,
    // which is what turned a cross-company read into a cross-company write.
    const companyId = dataRoomCompanyId(dataRoom);
    if (!companyId) {
      // A data room with no determinable tenancy must not have its extracted
      // records attributed to the caller by default (#970).
      return res.status(409).json({
        message: 'Data room has no company attribution; cannot extract records'
      });
    }

    // Validate data room has documents
    if (!dataRoom.documents || dataRoom.documents.length === 0) {
      return res.status(400).json({ message: 'Data room has no documents to extract from' });
    }

    // Build document summary for AI extraction
    const documentSummary = dataRoom.documents.map((doc) => ({
      documentId: doc.documentId,
      addedAt: doc.addedAt,
    }));

    // Call AI service for extraction
    let extractionResult;
    try {
      const response = await ainativeChatWithRetry(
        [
          {
            role: 'user',
            content: `Extract structured cap table records from the following data room documents.\n\nData room: "${dataRoom.name}"\nCompany: ${companyId || 'unknown'}\nDocuments: ${JSON.stringify(documentSummary)}`,
          },
        ],
        { system: EXTRACTION_SYSTEM_PROMPT, temperature: 0.2 }
      );
      extractionResult = response.parsed;
    } catch (aiErr) {
      console.error('AI extraction failed:', aiErr.message);
      return res.status(500).json({ message: 'Document extraction failed. Please try again.' });
    }

    // Convert extraction results into pending records
    const pendingRecords = [];

    const recordCategories = [
      { key: 'stakeholders', type: 'stakeholder' },
      { key: 'shareClasses', type: 'shareClass' },
      { key: 'equityGrants', type: 'equityGrant' },
      { key: 'safes', type: 'safe' },
    ];

    for (const { key, type } of recordCategories) {
      const items = extractionResult[key] || [];
      for (const item of items) {
        const confidence = typeof item.confidence === 'number' ? item.confidence : 0.5;
        // Remove confidence from extractedData to keep it clean
        const { confidence: _, ...extractedData } = item;

        const pending = await PendingExtraction.create({
          extractionId: `ext_${uuidv4()}`,
          dataRoomId: id,
          // Issue #1048: `companyId` is now the DATA ROOM's company, resolved
          // and validated above — not req.user's. The old
          // `companyId || dataRoom.ownerCompany` preferred the caller, so
          // extracting from another company's room stamped the rows with the
          // caller's company and commitRecord later wrote them into the
          // caller's real cap table.
          companyId,
          recordType: type,
          extractedData,
          sourceDocument: documentSummary[0]?.documentId || null,
          confidence,
          status: 'pending',
          createdAt: new Date().toISOString(),
        });
        pendingRecords.push(pending);
      }
    }

    return res.status(200).json({
      dataRoomId: id,
      totalExtracted: pendingRecords.length,
      extractions: pendingRecords,
    });
  } catch (err) {
    console.error('extractRecords error:', err.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * POST /api/v1/data-rooms/:id/extract/:extractionId/approve
 * Approve a pending extraction and commit the record to its target model
 */
exports.approveExtraction = async (req, res) => {
  try {
    const { extractionId } = req.params;
    const userId = req.user?.userId;

    // Issue #1048: resolve AND authorize before the state change. approve in
    // particular commits the record into the real cap-table tables, so an
    // unguarded resolve here was a cross-tenant write primitive.
    const extraction = await resolveOwnedExtraction(req, res, extractionId);
    if (!extraction) return undefined;

    // Guard against double-approval or approving rejected records
    if (extraction.status !== 'pending') {
      return res.status(400).json({
        message: `Extraction has already been ${extraction.status}. Cannot approve.`,
      });
    }

    // Commit the record to the appropriate model
    const committedRecord = await commitRecord(
      extraction.recordType,
      extraction.extractedData,
      extraction.companyId,
      userId
    );

    // Mark extraction as approved
    await PendingExtraction.updateOne(
      { extractionId },
      {
        $set: {
          status: 'approved',
          reviewedBy: userId,
          reviewedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      }
    );

    // Issue #2050: say so when approval wrote no cap-table row. A board
    // consent or generic document is reviewable but has no record to create,
    // and reporting a bare `committedRecord: null` under `status: 'approved'`
    // would read as a failed write rather than an intended one — the
    // confident-silence shape of #1873/#1902.
    return res.status(200).json({
      extractionId,
      status: 'approved',
      recordType: extraction.recordType,
      committedRecord,
      ...(committedRecord === null
        ? {
          committed: false,
          message:
              `A ${extraction.recordType} extraction is reviewable but creates no `
              + 'cap-table record; the review has been recorded.',
        }
        : { committed: true }),
    });
  } catch (err) {
    console.error('approveExtraction error:', err.message);
    return res.status(500).json({ message: 'Failed to approve extraction' });
  }
};

/**
 * POST /api/v1/data-rooms/:id/extract/:extractionId/reject
 * Reject a pending extraction
 */
exports.rejectExtraction = async (req, res) => {
  try {
    const { extractionId } = req.params;
    const userId = req.user?.userId;
    const { reason } = req.body || {};

    // Issue #1048: resolve AND authorize before the state change. approve in
    // particular commits the record into the real cap-table tables, so an
    // unguarded resolve here was a cross-tenant write primitive.
    const extraction = await resolveOwnedExtraction(req, res, extractionId);
    if (!extraction) return undefined;

    // Guard against rejecting already-reviewed records
    if (extraction.status !== 'pending') {
      return res.status(400).json({
        message: `Extraction has already been ${extraction.status}. Cannot reject.`,
      });
    }

    const updateFields = {
      status: 'rejected',
      reviewedBy: userId,
      reviewedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    if (reason) {
      updateFields.rejectionReason = reason;
    }

    await PendingExtraction.updateOne(
      { extractionId },
      { $set: updateFields }
    );

    return res.status(200).json({
      extractionId,
      status: 'rejected',
      reason: reason || null,
    });
  } catch (err) {
    console.error('rejectExtraction error:', err.message);
    return res.status(500).json({ message: 'Failed to reject extraction' });
  }
};

/**
 * GET /api/v1/data-rooms/:id/extract
 * List all pending extractions for a data room, optionally filtered by status
 */
exports.listExtractions = async (req, res) => {
  try {
    const { id } = req.params;
    const statusFilter = req.query?.status;

    // Issue #1048: this only verified the data room EXISTED. The query was
    // scoped by dataRoomId alone, so naming another company's data room
    // returned its full pending-extraction queue — AI-extracted stakeholders,
    // share classes, grants and SAFEs, in bulk and with no id guessing.
    const dataRoom = await resolveOwnedDataRoom(req, res, id);
    if (!dataRoom) return undefined;

    const query = { dataRoomId: id };
    if (statusFilter) {
      query.status = statusFilter;
    }

    const extractions = await PendingExtraction.find(query);

    return res.status(200).json({
      dataRoomId: id,
      total: extractions.length,
      extractions,
    });
  } catch (err) {
    console.error('listExtractions error:', err.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

// ── Internal helpers ──────────────────────────────────────────────────────────

/**
 * Commit an extracted record to its target model.
 *
 * Issue #2050: this spread the parsed payload straight into `Model.create`,
 * and the parser's field names and units are not the models'. So:
 *
 *   - an approved option grant resolved `numberOfShares` to 0 (the parser says
 *     `sharesGranted`) and `EquityGrant.create` threw `Number of shares must
 *     be positive` — approval failed with an opaque error;
 *   - an approved SAFE stored `discountRate` as the percentage 20 against a
 *     field declared `{ min: 0, max: 1 }`, and `SAFEConversion:444` reads it
 *     as a fraction — `seriesPrice * (1 - 20)` is a NEGATIVE conversion price.
 *     Nothing rejected it, because schema enforcement is opt-in and SAFE does
 *     not opt in, so this one persisted silently;
 *   - `boardConsent` and `generic` fell through to `default:` and threw.
 *
 * `normaliseExtractedData` owns the name and unit translation in one place
 * (see services/extractionVocabulary.js for why a table beats renaming the
 * prompt fields). It is defensive: a payload already using the models' own
 * names passes through untouched, which matters because this function is
 * shared with `extractRecords`, the non-Clerky path that emits model
 * spellings directly.
 *
 * @param {string} recordType - stakeholder | shareClass | equityGrant | safe |
 *   boardConsent | generic
 * @param {Object} rawData - Extracted data, in the producer's own vocabulary
 * @param {string} companyId - Company ID
 * @param {string} userId - User performing the approval
 * @returns {Object|null} Created record, or null for a non-committing type
 */
async function commitRecord(recordType, rawData, companyId, userId) {
  // A board consent or a generic document is a DOCUMENT, not a cap-table
  // record: there is no row to create from it. Returning null is the honest
  // answer; the alternative considered was inventing a Stakeholder or
  // ShareClass to satisfy the switch, which would write fabricated cap-table
  // data from a document that asserts none.
  if (NON_COMMITTING_RECORD_TYPES.includes(recordType)) {
    return null;
  }

  const data = normaliseExtractedData(recordType, rawData);

  switch (recordType) {
    case 'stakeholder':
      return Stakeholder.create({
        ...data,
        companyId,
        role: data.role || 'employee',
      });

    case 'shareClass':
      return ShareClass.create({
        ...data,
        companyId,
        classType: data.type || data.classType || 'common',
        description: data.description || `${data.name || 'Share Class'} (extracted)`,
        dilutedShares: data.authorizedShares || 0,
        amountRaised: 0,
        ownershipPercentage: 0,
      });

    case 'equityGrant':
      return EquityGrant.create({
        ...data,
        companyId,
        grantType: data.grantType || 'ISO',
        numberOfShares: data.shares || data.numberOfShares || 0,
        strikePrice: data.strikePrice || 0,
        grantDate: data.grantDate || new Date().toISOString(),
        employeeId: data.grantee || data.employeeId || 'unknown',
      });

    case 'safe':
      return SAFE.create({
        ...data,
        companyId,
        investorName: data.investor || data.investorName || 'Unknown',
        investorId: data.investorId || `investor_${uuidv4()}`,
        investmentAmount: data.amount || data.investmentAmount || 0,
        valuationCap: data.valuationCap || 0,
        discountRate: data.discount || data.discountRate || 0,
        safeType: data.safeType || 'post-money',
        createdBy: userId,
      });

    default:
      throw new Error(`Unknown record type: ${recordType}`);
  }
}
