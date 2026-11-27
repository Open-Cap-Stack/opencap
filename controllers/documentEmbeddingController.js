/**
 * Document Processing Pipeline Controller - ZeroDB Migration
 *
 * [Feature] OCAE-404: Advanced Document Processing
 * Implements document text extraction, OCR, classification, and summarization
 * with AI-powered analysis and automated processing workflows
 *
 * Migrated from MongoDB/Mongoose to ZeroDB for Issue #19
 */

const zerodbService = require('../services/zerodbService');
const vectorService = require('../services/vectorService');
const streamingService = require('../services/streamingService');
const memoryService = require('../services/memoryService');
const multer = require('multer');
const path = require('path');
const fs = require('fs').promises;
const { PDFExtract } = require('pdf.js-extract');
const tesseract = require('tesseract.js');
const sharp = require('sharp');
const mammoth = require('mammoth');
const { OpenAI } = require('openai');

const { resolveTargetCompanyId, isPlatformRole } = require('../middleware/companyScope');
const DOCUMENTS_TABLE = 'documents';
const EMBEDDINGS_TABLE = 'document_embeddings';

/**
 * Issue #2016: the five processing handlers in this file fetched a `documents`
 * row by BARE `id` and returned its full extracted text — and
 * `classifyDocument` additionally mutates the `documents` row itself
 * (`documentType`, `tags`). None of them carried any tenancy.
 *
 * #1138 hardened this SAME controller and only its routed handlers. Measured:
 * before this change every `companyId` reference in the file sat between lines
 * 895 and 978 — the five routed CRUD handlers — and the five processing
 * handlers above them had none.
 *
 * STILL UNROUTED, DELIBERATELY. `routes/v1/documentEmbeddingRoutes.js` declares
 * five routes and all five point at the CRUD handlers; nothing in `routes/` or
 * `app.js` reaches these. So this was a landmine rather than a live IDOR
 * (`models/Company.js:673`: "an unscoped handler sitting in a controller is a
 * landmine that detonates the day someone wires a route to it"), and the
 * landmine is that the hole activates on a ONE-LINE change: add a route and a
 * cross-tenant document reader is live for `manager` and `service_provider`,
 * with no further review, in a controller that LOOKS hardened because eleven
 * `companyId` references sit a few hundred lines below.
 *
 * NO ROUTE IS ADDED HERE, and a test asserts that, so wiring these up stays a
 * deliberate separate decision — they drive PDF/Word/OCR extraction against
 * `document.filePath`, and whether that pipeline should be tenant-facing is a
 * product question. Nothing is deleted either, for the reason
 * `graphAnalyticsController.js:395-401` gives about its own dormant endpoint:
 * whether a feature is abandoned or merely paused is a product decision.
 *
 * A near-miss worth recording for the next person: grepping for
 * `classifyDocument` in `routes/` DOES return a hit —
 * `routes/v1/aiDocumentRoutes.js:141` — but that is
 * `documentClassificationController.classifyDocument`, a DIFFERENT controller
 * that happens to share the function name. The name alone suggests these are
 * routed. They are not.
 */
const SCOPE_DENIED = { error: 'Access denied: no company scope for this request' };

/**
 * The company a caller is confined to, or `null` for a platform role meaning
 * "no company filter" — deliberately cross-tenant, the platform tier (#1007).
 *
 * Returns `undefined` when the caller has no usable scope, which every handler
 * refuses: `null` already means "unfiltered" below, so letting a scopeless
 * caller through would reinstate the exact hole. Same three-way shape as
 * `graphAnalyticsController.graphScopeFor`, for the same reason.
 */
const documentScopeFor = (req) => {
  if (isPlatformRole(req.user?.role)) return null;
  return resolveTargetCompanyId(req) || undefined;
};

/**
 * Issue #2016: does `row` belong to `scopeCompanyId`?
 *
 * EXACT string comparison, not a filter term. ZeroDB substring-matches JSON
 * string fields on reads (#979), so a filter for 'ainative-studio' also
 * returns 'ainative-studio-team' rows and both are live tenants here — the
 * in-memory comparison is what actually enforces the boundary.
 *
 * `null` scope is the platform tier and matches anything. A row whose own
 * tenancy cannot be determined is REFUSED rather than allowed (#970) — the
 * line the eight inline copies of this check got wrong.
 *
 * Exported so it is reachable from a test. #1930 recorded a correct helper
 * that nothing called, which passed 28/28 against the bug fully restored; a
 * guard that cannot be exercised directly is not a guard that has been tested.
 */
const isDocumentInScope = (row, scopeCompanyId) => {
  if (!row || typeof row !== 'object') return false;
  if (scopeCompanyId === null) return true;
  if (scopeCompanyId === undefined) return false;
  const owner = row.companyId;
  if (owner === undefined || owner === null || owner === '') return false;
  return String(owner) === String(scopeCompanyId);
};

// Configure OpenAI for text processing (updated for openai v4+)
// Allow instantiation without API key for test environments
let openai = null;
try {
  openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY || 'test-key-for-loading',
  });
} catch (error) {
  console.warn('OpenAI client initialization skipped:', error.message);
}

// Configure multer for file uploads (use /tmp for Railway compatibility)
const upload = multer({
  dest: process.env.RAILWAY_ENVIRONMENT ? '/tmp/uploads/processing/' : 'uploads/processing/',
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB limit
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/msword',
      'text/plain',
      'image/jpeg',
      'image/png',
      'image/tiff'
    ];

    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file type'), false);
    }
  }
});

/**
 * Document Text Extraction
 * Extracts text from various document formats including PDFs, Word docs, and images
 */
const extractDocumentText = async (req, res) => {
  try {
    const { documentId } = req.params;
    const { ocrLanguage = 'eng' } = req.body;

    // Issue #2016: this returned the ENTIRE text of any document by id, with
    // no tenancy. Documents here are cap tables, board minutes, SAFEs and 409A
    // reports.
    const scopeCompanyId = documentScopeFor(req);
    if (scopeCompanyId === undefined) {
      return res.status(403).json(SCOPE_DENIED);
    }

    // Get document from ZeroDB
    const docResult = await zerodbService.queryTable(DOCUMENTS_TABLE, {
      filter: { id: documentId },
      limit: 1
    });
    const documents = docResult.rows || docResult;
    const document = documents[0];

    if (!document) {
      return res.status(404).json({ error: 'Document not found' });
    }

    // 404 rather than 403: a cross-company id must be indistinguishable from a
    // nonexistent one, or the response itself enumerates other tenants'
    // document ids. `middleware/companyScope.js:290` documents this as the
    // reason the predicate is exported separately from `assertCompanyOwnership`.
    if (!isDocumentInScope(document, scopeCompanyId)) {
      return res.status(404).json({ error: 'Document not found' });
    }

    // Check if document already has extracted text
    const embResult = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
      filter: { documentId },
      limit: 1
    });
    const embeddings = embResult.rows || embResult;
    const existingExtraction = embeddings[0];

    if (existingExtraction && existingExtraction.extractedText) {
      return res.status(200).json({
        documentId,
        extractedText: existingExtraction.extractedText,
        extractionMethod: existingExtraction.extractionMethod,
        cached: true
      });
    }

    let extractedText = '';
    let extractionMethod = 'unknown';

    // Determine extraction method based on file type
    const fileExtension = path.extname(document.filename || document.name || '').toLowerCase();

    switch (fileExtension) {
      case '.pdf':
        extractedText = await extractPDFText(document.filePath || document.path);
        extractionMethod = 'pdf_extraction';
        break;
      case '.docx':
      case '.doc':
        extractedText = await extractWordText(document.filePath || document.path);
        extractionMethod = 'word_extraction';
        break;
      case '.txt':
        extractedText = await extractPlainText(document.filePath || document.path);
        extractionMethod = 'plain_text';
        break;
      case '.jpg':
      case '.jpeg':
      case '.png':
      case '.tiff':
        extractedText = await extractImageText(document.filePath || document.path, ocrLanguage);
        extractionMethod = 'ocr';
        break;
      default:
        return res.status(400).json({ error: 'Unsupported file type for text extraction' });
    }

    const now = new Date().toISOString();
    const wordCount = extractedText.split(/\s+/).length;
    const characterCount = extractedText.length;

    // Store extracted text using upsert logic
    let embedding;
    if (existingExtraction) {
      await zerodbService.updateRows(EMBEDDINGS_TABLE, {
        filter: { documentId },
        update: {
          $set: {
            extractedText,
            extractionMethod,
            extractionDate: now,
            wordCount,
            characterCount,
            updatedAt: now
          }
        }
      });
      const updated = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
        filter: { documentId },
        limit: 1
      });
      embedding = (updated.rows || updated)[0];
    } else {
      const insertResult = await zerodbService.insertRow(EMBEDDINGS_TABLE, {
        documentId,
        extractedText,
        extractionMethod,
        extractionDate: now,
        wordCount,
        characterCount,
        createdAt: now,
        updatedAt: now
      });
      embedding = insertResult.rows ? insertResult.rows[0] : insertResult;
    }

    // Publish text extraction event
    await streamingService.publishEvent('document.text.extracted', {
      documentId,
      extractionMethod,
      wordCount: embedding.wordCount,
      timestamp: new Date()
    });

    res.status(200).json({
      documentId,
      extractedText,
      extractionMethod,
      wordCount: embedding.wordCount,
      characterCount: embedding.characterCount,
      extractionDate: embedding.extractionDate
    });

  } catch (error) {
    console.error('Text extraction error:', error);
    res.status(500).json({
      error: 'Failed to extract text from document',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * OCR Processing
 * Performs OCR on image files and scanned documents
 */
const performOCR = async (req, res) => {
  try {
    const { documentId } = req.params;
    const { language = 'eng', preprocessImage = true } = req.body;

    // Issue #2016: unscoped read of any document plus a write to
    // `document_embeddings` against it.
    const scopeCompanyId = documentScopeFor(req);
    if (scopeCompanyId === undefined) {
      return res.status(403).json(SCOPE_DENIED);
    }

    // Get document from ZeroDB
    const docResult = await zerodbService.queryTable(DOCUMENTS_TABLE, {
      filter: { id: documentId },
      limit: 1
    });
    const documents = docResult.rows || docResult;
    const document = documents[0];

    if (!document) {
      return res.status(404).json({ error: 'Document not found' });
    }

    // 404, not 403 — see extractDocumentText above.
    if (!isDocumentInScope(document, scopeCompanyId)) {
      return res.status(404).json({ error: 'Document not found' });
    }

    // Check if file is an image
    const imageExtensions = ['.jpg', '.jpeg', '.png', '.tiff', '.bmp'];
    const fileExtension = path.extname(document.filename || document.name || '').toLowerCase();

    if (!imageExtensions.includes(fileExtension)) {
      return res.status(400).json({ error: 'OCR is only supported for image files' });
    }

    let imagePath = document.filePath || document.path;

    // Preprocess image if requested
    if (preprocessImage) {
      imagePath = await preprocessImageForOCR(imagePath);
    }

    // Perform OCR
    const { data: { text, confidence } } = await tesseract.recognize(imagePath, language, {
      logger: m => console.log(`OCR Progress: ${m.progress}%`)
    });

    const now = new Date().toISOString();
    const wordCount = text.split(/\s+/).length;
    const characterCount = text.length;

    // Check for existing embedding
    const embResult = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
      filter: { documentId },
      limit: 1
    });
    const existingEmbedding = (embResult.rows || embResult)[0];

    let embedding;
    if (existingEmbedding) {
      await zerodbService.updateRows(EMBEDDINGS_TABLE, {
        filter: { documentId },
        update: {
          $set: {
            extractedText: text,
            extractionMethod: 'ocr',
            ocrConfidence: confidence,
            ocrLanguage: language,
            extractionDate: now,
            wordCount,
            characterCount,
            updatedAt: now
          }
        }
      });
      const updated = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
        filter: { documentId },
        limit: 1
      });
      embedding = (updated.rows || updated)[0];
    } else {
      const insertResult = await zerodbService.insertRow(EMBEDDINGS_TABLE, {
        documentId,
        extractedText: text,
        extractionMethod: 'ocr',
        ocrConfidence: confidence,
        ocrLanguage: language,
        extractionDate: now,
        wordCount,
        characterCount,
        createdAt: now,
        updatedAt: now
      });
      embedding = insertResult.rows ? insertResult.rows[0] : insertResult;
    }

    // Clean up preprocessed image if created
    if (preprocessImage && imagePath !== (document.filePath || document.path)) {
      await fs.unlink(imagePath).catch(console.error);
    }

    // Publish OCR completion event
    await streamingService.publishEvent('document.ocr.completed', {
      documentId,
      confidence,
      language,
      wordCount: embedding.wordCount,
      timestamp: new Date()
    });

    res.status(200).json({
      documentId,
      extractedText: text,
      confidence,
      language,
      wordCount: embedding.wordCount,
      characterCount: embedding.characterCount,
      extractionDate: embedding.extractionDate
    });

  } catch (error) {
    console.error('OCR processing error:', error);
    res.status(500).json({
      error: 'Failed to perform OCR on document',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Automated Document Classification
 * Classifies documents using AI-powered analysis
 */
const classifyDocument = async (req, res) => {
  try {
    const { documentId } = req.params;
    const { reclassify = false } = req.body;

    // Issue #2016: this is the WRITE of the five. Below it updates
    // `document_embeddings` AND the `documents` row itself (`documentType`,
    // `tags`), so unscoped it was a cross-tenant mutation of another
    // company's document record, not only a read of it. The guard goes here,
    // before either write, rather than once per write — #1202 is this repo's
    // case for a mutation whose only protection sits somewhere above it, and
    // #1997's M4 measured that guarding one of two writes leaves the worse one
    // reachable while a combined test assertion still passes.
    const scopeCompanyId = documentScopeFor(req);
    if (scopeCompanyId === undefined) {
      return res.status(403).json(SCOPE_DENIED);
    }

    // Get document from ZeroDB
    const docResult = await zerodbService.queryTable(DOCUMENTS_TABLE, {
      filter: { id: documentId },
      limit: 1
    });
    const documents = docResult.rows || docResult;
    const document = documents[0];

    if (!document) {
      return res.status(404).json({ error: 'Document not found' });
    }

    // 404, not 403 — see extractDocumentText above.
    if (!isDocumentInScope(document, scopeCompanyId)) {
      return res.status(404).json({ error: 'Document not found' });
    }

    // Get or extract text first
    const embResult = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
      filter: { documentId },
      limit: 1
    });
    let embedding = (embResult.rows || embResult)[0];

    if (!embedding || !embedding.extractedText) {
      return res.status(400).json({
        error: 'Document text must be extracted before classification'
      });
    }

    // Skip if already classified (unless reclassify is true)
    if (embedding.classification && !reclassify) {
      return res.status(200).json({
        documentId,
        classification: embedding.classification,
        confidence: embedding.classificationConfidence,
        cached: true
      });
    }

    // Classify document using AI
    const classification = await classifyDocumentText(embedding.extractedText, document.title);

    const now = new Date().toISOString();

    // Update embedding with classification
    await zerodbService.updateRows(EMBEDDINGS_TABLE, {
      filter: { documentId },
      update: {
        $set: {
          classification: classification.category,
          classificationConfidence: classification.confidence,
          classificationTags: classification.tags,
          classificationDate: now,
          updatedAt: now
        }
      }
    });

    const updated = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
      filter: { documentId },
      limit: 1
    });
    embedding = (updated.rows || updated)[0];

    // Update document with classification
    await zerodbService.updateRows(DOCUMENTS_TABLE, {
      filter: { id: documentId },
      update: {
        $set: {
          documentType: classification.category,
          tags: classification.tags,
          updatedAt: now
        }
      }
    });

    // Publish classification event
    await streamingService.publishEvent('document.classified', {
      documentId,
      classification: classification.category,
      confidence: classification.confidence,
      tags: classification.tags,
      timestamp: new Date()
    });

    res.status(200).json({
      documentId,
      classification: classification.category,
      confidence: classification.confidence,
      tags: classification.tags,
      classificationDate: embedding.classificationDate
    });

  } catch (error) {
    console.error('Document classification error:', error);
    res.status(500).json({
      error: 'Failed to classify document',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Document Summarization
 * Generates AI-powered summaries of document content
 */
const generateDocumentSummary = async (req, res) => {
  try {
    const { documentId } = req.params;
    const { summaryType = 'extractive', maxLength = 200 } = req.body;

    // Issue #2016: an AI summary of any document's contents, unscoped — a
    // summary of a rival's board minutes is a leak of the minutes.
    const scopeCompanyId = documentScopeFor(req);
    if (scopeCompanyId === undefined) {
      return res.status(403).json(SCOPE_DENIED);
    }

    // Get document from ZeroDB
    const docResult = await zerodbService.queryTable(DOCUMENTS_TABLE, {
      filter: { id: documentId },
      limit: 1
    });
    const documents = docResult.rows || docResult;
    const document = documents[0];

    if (!document) {
      return res.status(404).json({ error: 'Document not found' });
    }

    // 404, not 403 — see extractDocumentText above.
    if (!isDocumentInScope(document, scopeCompanyId)) {
      return res.status(404).json({ error: 'Document not found' });
    }

    // Get extracted text
    const embResult = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
      filter: { documentId },
      limit: 1
    });
    const embedding = (embResult.rows || embResult)[0];

    if (!embedding || !embedding.extractedText) {
      return res.status(400).json({
        error: 'Document text must be extracted before summarization'
      });
    }

    // Skip if already summarized
    if (embedding.summary && embedding.summaryType === summaryType) {
      return res.status(200).json({
        documentId,
        summary: embedding.summary,
        summaryType: embedding.summaryType,
        cached: true
      });
    }

    // Generate summary using AI
    const summary = await generateAISummary(embedding.extractedText, summaryType, maxLength);

    const now = new Date().toISOString();

    // Update embedding with summary
    await zerodbService.updateRows(EMBEDDINGS_TABLE, {
      filter: { documentId },
      update: {
        $set: {
          summary,
          summaryType,
          summaryDate: now,
          updatedAt: now
        }
      }
    });

    // Publish summarization event
    await streamingService.publishEvent('document.summarized', {
      documentId,
      summaryType,
      summaryLength: summary.length,
      timestamp: new Date()
    });

    res.status(200).json({
      documentId,
      summary,
      summaryType,
      summaryDate: new Date()
    });

  } catch (error) {
    console.error('Document summarization error:', error);
    res.status(500).json({
      error: 'Failed to generate document summary',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Batch Document Processing
 * Processes multiple documents in a batch operation
 */
const batchProcessDocuments = async (req, res) => {
  try {
    const { documentIds, operations = ['extract', 'classify', 'summarize'] } = req.body;

    if (!Array.isArray(documentIds) || documentIds.length === 0) {
      return res.status(400).json({ error: 'Document IDs array is required' });
    }

    // Issue #2016: THIS is the worst of the five, and it is why the three
    // `*Internal` helpers had to change signature rather than being guarded
    // at this level alone.
    //
    // It takes a client-supplied ARRAY of arbitrary document ids and routes
    // each through helpers that receive only a `documentId` — no `req`, no
    // company — so there was no scope available at the point of the fetch. A
    // single request could name any number of other tenants' documents and
    // get their extracted text, classifications and summaries back in one
    // response, with per-id errors neatly separated so the caller learns
    // exactly which ids exist.
    //
    // The scope is threaded INTO the helpers rather than filtered out of their
    // results: `classifyDocumentInternal` and
    // `generateDocumentSummaryInternal` WRITE before they return, so a
    // post-hoc filter here would discard the response after the mutation had
    // already landed on another tenant's row — the #1202 shape again.
    const scopeCompanyId = documentScopeFor(req);
    if (scopeCompanyId === undefined) {
      return res.status(403).json(SCOPE_DENIED);
    }

    const results = [];
    const errors = [];

    for (const documentId of documentIds) {
      try {
        const result = { documentId, operations: {} };

        // Extract text
        if (operations.includes('extract')) {
          const extractResult = await extractDocumentTextInternal(documentId, scopeCompanyId);
          result.operations.extract = extractResult;
        }

        // Classify document
        if (operations.includes('classify')) {
          const classifyResult = await classifyDocumentInternal(documentId, scopeCompanyId);
          result.operations.classify = classifyResult;
        }

        // Generate summary
        if (operations.includes('summarize')) {
          const summaryResult = await generateDocumentSummaryInternal(documentId, scopeCompanyId);
          result.operations.summarize = summaryResult;
        }

        results.push(result);

      } catch (error) {
        errors.push({ documentId, error: error.message });
      }
    }

    // Publish batch processing event
    await streamingService.publishEvent('document.batch.processed', {
      totalDocuments: documentIds.length,
      successCount: results.length,
      errorCount: errors.length,
      operations,
      timestamp: new Date()
    });

    res.status(200).json({
      totalDocuments: documentIds.length,
      successCount: results.length,
      errorCount: errors.length,
      results,
      errors
    });

  } catch (error) {
    console.error('Batch processing error:', error);
    res.status(500).json({
      error: 'Failed to process documents in batch',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Helper Functions

/**
 * Extract text from PDF files
 */
async function extractPDFText(filePath) {
  const pdfExtract = new PDFExtract();
  const options = {};

  return new Promise((resolve, reject) => {
    pdfExtract.extract(filePath, options, (err, data) => {
      if (err) {
        reject(err);
        return;
      }

      const text = data.pages
        .map(page => page.content.map(item => item.str).join(' '))
        .join('\n');

      resolve(text);
    });
  });
}

/**
 * Extract text from Word documents
 */
async function extractWordText(filePath) {
  const result = await mammoth.extractRawText({ path: filePath });
  return result.value;
}

/**
 * Extract text from plain text files
 */
async function extractPlainText(filePath) {
  const content = await fs.readFile(filePath, 'utf8');
  return content;
}

/**
 * Extract text from images using OCR
 */
async function extractImageText(filePath, language = 'eng') {
  const { data: { text } } = await tesseract.recognize(filePath, language);
  return text;
}

/**
 * Preprocess image for better OCR results
 */
async function preprocessImageForOCR(originalPath) {
  const preprocessedPath = originalPath.replace(/\.(jpg|jpeg|png|tiff)$/i, '_preprocessed.png');

  await sharp(originalPath)
    .grayscale()
    .normalize()
    .sharpen()
    .png()
    .toFile(preprocessedPath);

  return preprocessedPath;
}

/**
 * Classify document text using AI
 */
async function classifyDocumentText(text, title) {
  const prompt = `Classify this document based on its content and title.

Title: ${title}
Content: ${text.substring(0, 2000)}...

Classify into one of these categories:
- Financial Report
- Legal Document
- Contract
- Compliance Document
- Technical Document
- Meeting Notes
- Email
- Invoice
- Other

Return a JSON object with:
- category: the main category
- confidence: confidence score (0-1)
- tags: array of relevant tags

JSON:`;

  try {
    const response = await openai.createCompletion({
      model: 'gpt-3.5-turbo-instruct',
      prompt,
      max_tokens: 200,
      temperature: 0.3
    });

    const result = JSON.parse(response.data.choices[0].text.trim());
    return result;
  } catch (error) {
    console.error('AI classification error:', error);
    // Fallback to rule-based classification
    return classifyDocumentRuleBased(text, title);
  }
}

/**
 * Generate AI-powered summary
 */
async function generateAISummary(text, summaryType, maxLength) {
  const prompt = `Summarize this document in ${maxLength} words or less:

${text.substring(0, 3000)}...

Summary:`;

  try {
    const response = await openai.createCompletion({
      model: 'gpt-3.5-turbo-instruct',
      prompt,
      max_tokens: Math.min(maxLength * 2, 500),
      temperature: 0.3
    });

    return response.data.choices[0].text.trim();
  } catch (error) {
    console.error('AI summarization error:', error);
    // Fallback to extractive summary
    return generateExtractiveSummary(text, maxLength);
  }
}

/**
 * Rule-based classification fallback
 */
function classifyDocumentRuleBased(text, title) {
  const lowerText = text.toLowerCase();

  if (lowerText.includes('financial') || lowerText.includes('revenue') || lowerText.includes('profit')) {
    return { category: 'Financial Report', confidence: 0.7, tags: ['financial', 'report'] };
  }

  if (lowerText.includes('contract') || lowerText.includes('agreement') || lowerText.includes('terms')) {
    return { category: 'Contract', confidence: 0.7, tags: ['contract', 'legal'] };
  }

  if (lowerText.includes('compliance') || lowerText.includes('audit') || lowerText.includes('regulation')) {
    return { category: 'Compliance Document', confidence: 0.7, tags: ['compliance', 'audit'] };
  }

  return { category: 'Other', confidence: 0.5, tags: ['uncategorized'] };
}

/**
 * Generate extractive summary
 */
function generateExtractiveSummary(text, maxLength) {
  const sentences = text.split(/[.!?]+/).filter(s => s.trim().length > 10);

  // Simple ranking by sentence length and position
  const rankedSentences = sentences
    .map((sentence, index) => ({
      text: sentence.trim(),
      score: sentence.length * (sentences.length - index) / sentences.length
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(s => s.text);

  return rankedSentences.join('. ') + '.';
}

// Internal processing functions for batch operations

/**
 * Issue #2016: `scopeCompanyId` is a REQUIRED second parameter, not an
 * optional one.
 *
 * An optional scope defaulting to "no filter" is how this hole would come
 * back: a future caller that forgot to pass it would silently get the
 * unscoped behaviour, and the signature would read as safe. So an omitted
 * argument throws rather than defaulting, and `undefined` — the "caller has no
 * usable scope" value from `documentScopeFor` — is refused by
 * `isDocumentInScope`. Only an explicit `null` means platform-wide.
 *
 * Checked with `arguments.length` for the reason #1779 added the same check to
 * `numericField`: `=== undefined` cannot distinguish "not passed" from
 * "passed as undefined", and those must behave differently here.
 */
function requireScope(args, fnName) {
  if (args.length < 2) {
    throw new Error(
      `${fnName} requires an explicit scopeCompanyId (issue #2016) — `
      + 'pass null only for a platform role'
    );
  }
}

async function extractDocumentTextInternal(documentId, scopeCompanyId) {
  requireScope(arguments, 'extractDocumentTextInternal');

  const docResult = await zerodbService.queryTable(DOCUMENTS_TABLE, {
    filter: { id: documentId },
    limit: 1
  });
  const documents = docResult.rows || docResult;
  const document = documents[0];

  if (!document) throw new Error('Document not found');

  // Same message as the not-found case, deliberately: a cross-company id must
  // be indistinguishable from a nonexistent one, and batchProcessDocuments
  // reports these per-id to the caller, so a distinct message would enumerate
  // other tenants' document ids one request at a time.
  if (!isDocumentInScope(document, scopeCompanyId)) throw new Error('Document not found');

  const fileExtension = path.extname(document.filename || document.name || '').toLowerCase();
  let extractedText = '';
  const filePath = document.filePath || document.path;

  switch (fileExtension) {
    case '.pdf':
      extractedText = await extractPDFText(filePath);
      break;
    case '.docx':
    case '.doc':
      extractedText = await extractWordText(filePath);
      break;
    case '.txt':
      extractedText = await extractPlainText(filePath);
      break;
    default:
      throw new Error('Unsupported file type');
  }

  const now = new Date().toISOString();

  // Check for existing embedding
  const embResult = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
    filter: { documentId },
    limit: 1
  });
  const existingEmbedding = (embResult.rows || embResult)[0];

  if (existingEmbedding) {
    await zerodbService.updateRows(EMBEDDINGS_TABLE, {
      filter: { documentId },
      update: {
        $set: {
          extractedText,
          extractionMethod: 'auto',
          extractionDate: now,
          updatedAt: now
        }
      }
    });
  } else {
    await zerodbService.insertRow(EMBEDDINGS_TABLE, {
      documentId,
      extractedText,
      extractionMethod: 'auto',
      extractionDate: now,
      createdAt: now,
      updatedAt: now
    });
  }

  return { success: true, wordCount: extractedText.split(/\s+/).length };
}

async function classifyDocumentInternal(documentId, scopeCompanyId) {
  requireScope(arguments, 'classifyDocumentInternal');

  // Issue #2016: the DOCUMENT is fetched and scope-checked FIRST, before the
  // embedding's text is read or anything is written.
  //
  // The original order read the embedding, then the document, and used the
  // document only for `?.title`. That ordering matters for tenancy: the
  // authoritative `companyId` lives on the `documents` row, and
  // `document_embeddings` rows are keyed only by `documentId` — nothing writes
  // a companyId onto the ones THESE helpers create (see
  // extractDocumentTextInternal's insert, which carries documentId,
  // extractedText and timestamps only). So the embedding cannot establish its
  // own tenancy and the document must be consulted to establish it.
  //
  // Checking the document also makes the scope independent of whether an
  // embedding happens to exist, which is caller-influenced state.
  const docResult = await zerodbService.queryTable(DOCUMENTS_TABLE, {
    filter: { id: documentId },
    limit: 1
  });
  const document = (docResult.rows || docResult)[0];

  if (!document) throw new Error('Document not found');
  if (!isDocumentInScope(document, scopeCompanyId)) throw new Error('Document not found');

  const embResult = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
    filter: { documentId },
    limit: 1
  });
  const embedding = (embResult.rows || embResult)[0];

  if (!embedding || !embedding.extractedText) {
    throw new Error('Text extraction required first');
  }

  const classification = await classifyDocumentText(embedding.extractedText, document?.title || '');

  const now = new Date().toISOString();

  await zerodbService.updateRows(EMBEDDINGS_TABLE, {
    filter: { documentId },
    update: {
      $set: {
        classification: classification.category,
        classificationConfidence: classification.confidence,
        classificationTags: classification.tags,
        classificationDate: now,
        updatedAt: now
      }
    }
  });

  return { success: true, classification: classification.category };
}

async function generateDocumentSummaryInternal(documentId, scopeCompanyId) {
  requireScope(arguments, 'generateDocumentSummaryInternal');

  // Issue #2016: this helper never read the `documents` row at all — it worked
  // purely from the embedding — so a document fetch is ADDED here solely to
  // establish tenancy. `document_embeddings` rows are keyed by `documentId`
  // and carry no companyId of their own on the ones these helpers create, so
  // there was nothing on the row to check against.
  //
  // Added rather than inferred: deriving tenancy from the embedding would mean
  // trusting a row whose tenancy is itself unestablished, which is #970's
  // "indeterminable tenancy is denied" read backwards.
  const docResult = await zerodbService.queryTable(DOCUMENTS_TABLE, {
    filter: { id: documentId },
    limit: 1
  });
  const document = (docResult.rows || docResult)[0];

  if (!document) throw new Error('Document not found');
  if (!isDocumentInScope(document, scopeCompanyId)) throw new Error('Document not found');

  const embResult = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
    filter: { documentId },
    limit: 1
  });
  const embedding = (embResult.rows || embResult)[0];

  if (!embedding || !embedding.extractedText) {
    throw new Error('Text extraction required first');
  }

  const summary = await generateAISummary(embedding.extractedText, 'extractive', 200);

  const now = new Date().toISOString();

  await zerodbService.updateRows(EMBEDDINGS_TABLE, {
    filter: { documentId },
    update: {
      $set: {
        summary,
        summaryType: 'extractive',
        summaryDate: now,
        updatedAt: now
      }
    }
  });

  return { success: true, summaryLength: summary.length };
}

// Legacy functions migrated to ZeroDB
const createDocumentEmbedding = async (req, res) => {
  try {
    // Issue #1138: this read `req.user?.companyId || req.body.companyId`,
    // which pins the company for a normal caller but FALLS BACK to the client
    // value for one with no company of their own — so a scopeless token could
    // create an embedding inside any company it named. Found by auditing every
    // handler rather than the one the issue listed.
    const resolvedCompanyId = resolveTargetCompanyId(req);
    if (!resolvedCompanyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    // The company is applied AFTER the spread so it wins. Resolving and then
    // spreading the request over it is how #1041 went wrong — worse than not
    // resolving, because the handler then reads as fixed.
    const embeddingData = {
      ...req.body,
      companyId: resolvedCompanyId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const result = await zerodbService.insertRow(EMBEDDINGS_TABLE, embeddingData);
    const savedEmbedding = result.rows ? result.rows[0] : result;

    res.status(201).json(savedEmbedding);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

const getDocumentEmbeddings = async (req, res) => {
  try {
    // Issue #1138: `if (companyId) filter.companyId = companyId` meant a
    // scopeless caller built an unconstrained `{}` — which in ZeroDB matches
    // EVERY tenant (#1033). A falsy company must mean "return nothing".
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(200).json([]);
    }
    const filter = { companyId };

    const result = await zerodbService.queryTable(EMBEDDINGS_TABLE, { filter });
    const rows = result.rows || result;

    // ZeroDB substring-matches string fields, so the filter alone is not a
    // guarantee of an exact match (#875). Assert equality on the way out.
    const embeddings = (rows || []).filter(
      (e) => e && String(e.companyId) === String(companyId)
    );

    res.status(200).json(embeddings);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const getDocumentEmbeddingById = async (req, res) => {
  try {
    // Issue #1138: this looked the embedding up by id with no company term,
    // while the list handler above was scoped — the list-fixed/by-ID-missed
    // asymmetry for the tenth time in this sweep. Embeddings carry document
    // text, so this returned another tenant's document content.
    //
    // A falsy company is refused outright rather than compared against
    // undefined (#1030): pinning the company and refusing a falsy company are
    // two separate requirements.
    const companyId = resolveTargetCompanyId(req);
    const isPlatform = isPlatformRole(req.user?.role);
    if (!companyId && !isPlatform) {
      return res.status(404).json({ message: 'Document embedding not found' });
    }

    const result = await zerodbService.queryTable(EMBEDDINGS_TABLE, {
      filter: isPlatform ? { id: req.params.id } : { id: req.params.id, companyId },
      limit: 1
    });

    const embeddings = result.rows || result;
    const embedding = embeddings[0];

    // Equality asserted rather than trusted from the filter (#875), and
    // tenancy that cannot be established is denied rather than assumed (#970).
    const visible = embedding && (
      isPlatform ||
      (embedding.companyId && String(embedding.companyId) === String(companyId))
    );

    if (!visible) {
      // 404, identical to the genuinely-missing case, so embedding ids cannot
      // be enumerated across tenants.
      return res.status(404).json({ message: 'Document embedding not found' });
    }

    res.status(200).json(embedding);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Stub functions for routes that aren't implemented yet
const updateDocumentEmbedding = async (req, res) => {
  res.status(501).json({ error: 'Update document embedding not implemented yet' });
};

const deleteDocumentEmbedding = async (req, res) => {
  res.status(501).json({ error: 'Delete document embedding not implemented yet' });
};

// Export all functions
module.exports = {
  // Legacy functions
  createDocumentEmbedding,
  getDocumentEmbeddings,
  getDocumentEmbeddingById,
  updateDocumentEmbedding,
  deleteDocumentEmbedding,

  // New advanced functions
  extractDocumentText,
  performOCR,
  classifyDocument,
  generateDocumentSummary,
  batchProcessDocuments,

  // File upload middleware
  upload,

  // Issue #2016: exported so the tenancy predicate is reachable from a test
  // directly, not only through five handlers. #1930 recorded a correct helper
  // that nothing called, which passed 28/28 against the bug fully restored —
  // so the helper gets its own assertions AND each call site is mutated
  // separately.
  documentScopeFor,
  isDocumentInScope
};
