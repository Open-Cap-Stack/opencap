/**
 * Document Controller - ZeroDB Migration
 *
 * Migrated from MongoDB/Mongoose to ZeroDB for Issue #19
 * Provides CRUD operations for documents with vector search capabilities
 */

const zerodbService = require('../services/zerodbService');
const vectorService = require('../services/vectorService');
const websocketService = require('../services/websocketService');
const fileStorageService = require('../services/fileStorageService');
const eventStreamingService = require('../services/eventStreamingService');
const documentGeneratorService = require('../services/documentGeneratorService');
const DocumentFolder = require('../models/DocumentFolder');
// Issue #2298: generated documents carry the company's uploaded logo in the
// letterhead slot the design system (#2297) reserves. The logo's fileId lives
// in Settings.branding.logo; generateDocument resolves it and passes the image
// bytes to the generator.
const Settings = require('../models/Settings');
const { errorResponse } = require('../middleware/errorResponse');
const {
    assertCompanyOwnership,
    resolveTargetCompanyId,
    isPlatformRole,
    resourceCompanyId,
    stripTenancyFields,
    // Issue #914: the DECISION without the 403, so the folder handlers can
    // answer 404 for anti-enumeration while still sharing one definition of
    // "belongs to this company" — the split #984 added this export for.
    isCompanyScopeSatisfied
} = require('../middleware/companyScope');
// Issue #1352: `fileName` below is whatever the uploader called their file, and
// it is interpolated into a Content-Disposition header. A `"` would close the
// quoted-string early and forge a second filename= directive.
const { safeHeaderFilename } = require('../utils/safeHeaderFilename');

const crypto = require('crypto');

const { unwrapRows } = require('../services/zerodbRowUnwrap');
// Issue #2122: `size` is declared `type: 'number'` but ZeroDB returns it as a
// STRING (#1220), and `+` concatenates — so the storage total was a digit
// stream. `controllers/exportController.js:14-17` already documented this exact
// hazard and used this helper; this controller had no import for it at all.
const { numericField } = require('../utils/numericField');
// Issue #2229: emit audit-trail activity records on mutations. Never throws.
const { logActivityFromReq } = require('../services/activityLogService');
const TABLE_NAME = 'documents';

/**
 * Issue #896: the query params `getDocuments` actually implements.
 *
 * THE BUG THIS GUARDS. The `/portfolio` page's "LP Documents" section — copy:
 * "Subscription agreements, K-1s, and quarterly reports shared with you" —
 * called `GET /api/v1/documents?type=investor`. `getDocuments` never read
 * `req.query.type`, so the parameter did nothing: the handler returned the
 * company's ENTIRE document library and the caller rendered it under that
 * narrower, more sensitive-sounding header. #896's live capture shows founder
 * vesting agreements, bylaws, board consents and a full cap-table summary
 * presented as "documents shared with you".
 *
 * A SILENTLY-IGNORED FILTER IS THE DANGEROUS SHAPE, which is why this is an
 * allowlist and not a special case for one param name. The caller believes it
 * narrowed the result set, so it labels and displays the response as if it had.
 * Dropping an unrecognised narrowing param converts "I asked for a subset" into
 * "here is everything" with no error anywhere — and hard-coding a rejection of
 * one name would leave the next invented or misspelled filter (`kind`,
 * `docType`) failing in precisely the same way.
 *
 * CORRECTION TO #896's OWN REASONING, found while scoping #1393. The #896 fix
 * shipped with the claim that "there is no `type` field on the Document model",
 * which was read from models/Document.js alone (that file does carry `category`
 * and not `type`). It is true of the SCHEMA and false of the ROWS:
 * `createDocument` in this file writes BOTH
 *
 *     type:         req.body.type || req.body.documentType || req.body.category
 *     documentType: req.body.documentType || req.body.category || req.body.type
 *
 * and real values are in use across the codebase — 'safe', 'option_grant',
 * 'agreement', 'bank_statement'. So `type` and `documentType` are legitimate
 * things to filter on, and rejecting them outright turned a query that should
 * work into a 400. Both are supported now, and filtered in memory because a
 * row may carry the value under either key.
 *
 * `?type=investor` specifically was still always meaningless — 'investor' is
 * not a value any write path produces — so #896's 400 was right in effect for
 * that one call and wrong in its stated reason. An unknown VALUE now yields an
 * empty list, which is the correct answer to a well-formed filter that matches
 * nothing; an unknown PARAM still 400s.
 *
 * Deliberately NOT a fix for #896's other half. That issue also suggests adding
 * `investor` to the `/documents` routes; that would not work and is not done
 * here. This handler is company-scoped through `resolveTargetCompanyId`, and an
 * LP is by definition at a different company from the SPV's sponsor — or, since
 * #851, at no company at all — so an investor reaching it would get an empty
 * list rather than their documents. The LP document path already exists and is
 * the correct one: `GET /spv/:id/documents`, authorised by LP membership and
 * narrowed to `LP_READABLE_CATEGORIES` (controllers/SPVDocument.js). #1393
 * tracks the distinct direct-stakeholder case.
 */
const SUPPORTED_DOCUMENT_QUERY_PARAMS = new Set([
    'search',
    'category',
    // #1393: real stored fields, written by createDocument in this file. See
    // the correction note above for why #896 wrongly rejected these.
    'type',
    'documentType',
    'tags',
    'accessLevel',
    'companyId',
    'folderId',
    'page',
    'limit',
    'sortBy',
    'sortOrder',
]);

/**
 * Params that are not filters and so cannot silently narrow anything: cache
 * busters and similar client-appended noise. Tolerated rather than rejected —
 * 400ing a real client over `?_=1730000000` would be a self-inflicted outage
 * for no benefit, since ignoring them cannot mislead anyone about the result.
 */
const IGNORED_DOCUMENT_QUERY_PARAMS = new Set(['_', 't', '__cb', 'cb', 'ts', '_t']);

/**
 * Helper to unwrap ZeroDB response data
 * ZeroDB returns { data: [{ row_data: {...}, row_id: ... }] }
 * This function extracts row_data and adds row_id as id/_id
 */
/**
 * Issue #1451: delegates to the shared helper so #1082's non-enumerable
 * `queryFailed` marker survives the transformation. The hand-rolled `.map(...)`
 * this replaces built a NEW array, which dropped the marker — so a missing or
 * misnamed table read as "no rows" instead of as a failed query.
 *
 * `idFields: ['id', '_id']` with the DEFAULT (row_id-first) preference, which
 * reproduces the original chain exactly:
 *     id:  row_id || row_data.id
 *     _id: row_id || row_data._id || row_data.id
 * The `_id` fallback ending at `row_data.id` is load-bearing — a row with no
 * row_id and only an `id` must still get an `_id`. That is the exact case a
 * first attempt at #1326 got wrong, so it is pinned by an equivalence test.
 */
function unwrapZeroDBResponse(result) {
    return unwrapRows(result, 'documents', { idFields: ['id', '_id'] });
}

/**
 * Resolve a document's embedded file bytes, whichever field they live in.
 *
 * Upload and generate paths write `fileContentBase64`. Other records on
 * production carry the payload in `content`. `content` is also used for
 * plain-text and description payloads, so it only counts as file bytes when
 * it is a plausible base64 string of real size — otherwise a short text note
 * would be served as a corrupt file.
 *
 * @param {Object} document
 * @returns {string|null} base64 string, or null when there are no bytes here
 */
function resolveBase64Content(document) {
    if (!document) return null;
    if (typeof document.fileContentBase64 === 'string' && document.fileContentBase64.length > 0) {
        return document.fileContentBase64;
    }
    const candidate = document.content;
    if (typeof candidate !== 'string' || candidate.length < 100) return null;
    // Base64 alphabet only (allowing whitespace), and a length that decodes cleanly.
    const stripped = candidate.replace(/\s/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) return null;
    if (stripped.length % 4 !== 0) return null;
    return stripped;
}

/**
 * Generate a UUID v4
 */
function generateUUID() {
    return crypto.randomUUID();
}

/**
 * Create a new document with vector indexing
 */
exports.createDocument = async (req, res) => {
    try {
        const now = new Date().toISOString();
        // Generate ID upfront so it's stored in row_data and can be queried
        const documentId = generateUUID();

        // Validate folder exists if folderId is provided
        if (req.body.folderId) {
            const folder = await DocumentFolder.findByFolderId(req.body.folderId);
            if (!folder) {
                return errorResponse(res, 400, 'Folder not found');
            }
            console.log('Document will be saved to folder:', { folderId: folder.folderId, folderName: folder.name });
        }

        // Extract file metadata from multer upload (req.file)
        const file = req.file;
        let fileMetadata = {};
        let persistentFileId = null;

        if (file) {
            fileMetadata = {
                fileName: file.originalname,
                name: file.originalname,
                title: req.body.name || req.body.title || file.originalname,
                originalFilename: file.originalname,
                size: file.size,
                fileSize: file.size,
                contentType: file.mimetype,
                mimeType: file.mimetype,
                storagePath: file.path,
                filePath: file.path
            };
            console.log('File uploaded locally:', { name: file.originalname, size: file.size, type: file.mimetype });

            // Embed file content as base64 directly in the document record (ZeroDB-native storage)
            // This avoids a separate storage API call and works reliably on Railway
            try {
                const fsSync = require('fs');
                const fileBuffer = fsSync.readFileSync(file.path);
                fileMetadata.fileContentBase64 = fileBuffer.toString('base64');
                persistentFileId = documentId; // document record IS the storage
                fileMetadata.fileId = persistentFileId;
                console.log('File content embedded in document record:', { size: fileBuffer.length });

                // Clean up local temp file
                fsSync.unlink(file.path, (err) => {
                    if (err) console.warn('Failed to clean up temp file:', err.message);
                });
                delete fileMetadata.storagePath;
                delete fileMetadata.filePath;
            } catch (uploadError) {
                console.error('Failed to read file for embedding:', uploadError.message);
                // Keep local path as fallback
            }
        }

        const documentData = {
            ...req.body,
            ...fileMetadata,
            id: documentId,
            _id: documentId,
            fileId: persistentFileId,
            companyId: resolveTargetCompanyId(req),
            uploadedBy: req.user?.userId,
            uploadedAt: now,
            createdAt: now,
            updatedAt: now,
            status: req.body.status || 'active',
            type: req.body.type || req.body.documentType || req.body.category || null,
            documentType: req.body.documentType || req.body.category || req.body.type || null,
            folderId: req.body.folderId || null
        };

        // Insert into ZeroDB
        const result = await zerodbService.insertRow(TABLE_NAME, documentData);

        // Extract the saved document from ZeroDB response
        // ZeroDB returns { data: [{ row_id, row_data, ... }] }
        const insertedRow = result.data?.[0] || result.rows?.[0] || result;
        // Report the same id the read paths expose. unwrapZeroDBResponse — and
        // therefore every list and get response — resolves `id` to ZeroDB's
        // row_id, but this returned the pre-generated documentData.id instead.
        // A client that deleted or fetched by the id it was just handed got a
        // 404, because no record carries that value as its resolvable id
        // (#806's delete half).
        //
        // Falls back to the generated id only when row_id is absent, so a
        // storage path that doesn't supply one still returns something usable.
        // The generated id is preserved as documentId rather than dropped.
        const resolvedId = insertedRow.row_id || documentData.id;
        const savedDocument = {
            ...documentData,
            ...insertedRow.row_data,
            id: resolvedId,
            _id: resolvedId,
            documentId: documentData.id,
            row_id: insertedRow.row_id
        };

        // Index document for vector search if content is provided
        if (savedDocument.content || savedDocument.description) {
            try {
                await vectorService.indexDocument({
                    id: savedDocument.id || savedDocument._id,
                    title: savedDocument.title,
                    content: savedDocument.content || savedDocument.description,
                    category: savedDocument.category,
                    tags: savedDocument.tags || [],
                    metadata: {
                        uploadedBy: savedDocument.uploadedBy,
                        companyId: savedDocument.companyId,
                        accessLevel: savedDocument.accessLevel
                    }
                });
            } catch (vectorError) {
                console.warn('Vector indexing failed:', vectorError.message);
                // Don't fail document creation if vector indexing fails
            }
        }

        // Broadcast document creation event
        websocketService.broadcastDocumentEvent('created', savedDocument);

        // Send notification to relevant users
        websocketService.broadcastNotification({
            type: 'document_created',
            title: 'New Document Created',
            message: `${savedDocument.title} has been created`,
            data: { documentId: savedDocument.id || savedDocument._id }
        });

        // Issue #2229: record the upload on the activity audit trail.
        const docName = savedDocument.title || savedDocument.name || savedDocument.fileName || resolvedId;
        await logActivityFromReq(req, {
            activityType: 'DocumentUpload',
            changesMade: `Uploaded document ${docName}`,
            relatedObjects: [resolvedId].filter(Boolean),
        });

        res.status(201).json({ success: true, data: savedDocument });
    } catch (error) {
        errorResponse(res, 400, error.message, error);
    }
};

/**
 * Get all documents with search and filtering
 * Simplified for ZeroDB compatibility (no MongoDB operators)
 */
exports.getDocuments = async (req, res) => {
    try {
        const {
            search,
            category,
            tags,
            accessLevel,
            companyId,
            folderId,
            page = 1,
            limit = 10,
            sortBy = 'uploadedAt',
            sortOrder = 'desc',
            // #1393: real stored fields — see SUPPORTED_DOCUMENT_QUERY_PARAMS.
            type,
            documentType
        } = req.query;

        // Issue #896: refuse an unrecognised filter param BEFORE the read,
        // rather than dropping it and answering with the unnarrowed library.
        // See SUPPORTED_DOCUMENT_QUERY_PARAMS for why this is an allowlist.
        const unsupported = Object.keys(req.query || {}).filter(
            (key) => !SUPPORTED_DOCUMENT_QUERY_PARAMS.has(key)
                && !IGNORED_DOCUMENT_QUERY_PARAMS.has(key)
        );
        if (unsupported.length > 0) {
            return res.status(400).json({
                success: false,
                // Names the offending params and the ones that do work — a 400
                // that does not say what to use instead just relocates the
                // confusion.
                message: `Unsupported query parameter(s): ${unsupported.join(', ')}. `
                    + `Supported: ${[...SUPPORTED_DOCUMENT_QUERY_PARAMS].join(', ')}.`,
                unsupportedParams: unsupported,
                supportedParams: [...SUPPORTED_DOCUMENT_QUERY_PARAMS],
            });
        }

        // Build simple filter object (ZeroDB only supports basic equality)
        let filter = {};

        // Scope by companyId. resolveTargetCompanyId honours a `companyId`
        // override only for admin/super_admin; every other caller is pinned to
        // their JWT companyId so the query param can't be used to read another
        // tenant's documents.
        // If no scope resolves, return empty to prevent cross-company data leakage.
        const resolvedCompanyId = resolveTargetCompanyId(req);
        if (!resolvedCompanyId) {
            return res.status(200).json({ data: { documents: [], pagination: { total: 0, page: 1, limit: 10, totalPages: 0 } } });
        }
        filter.companyId = resolvedCompanyId;

        // Add category filter
        if (category) {
            filter.category = category;
        }

        // Add access level filter
        if (accessLevel) {
            filter.accessLevel = accessLevel;
        }

        // Get all documents with basic filter
        const result = await zerodbService.queryTable(TABLE_NAME, {
            filter,
            limit: 1000 // Get more documents for JS filtering
        });

        let documents = unwrapZeroDBResponse(result);

        // Filter out deleted documents in JS
        documents = documents.filter(doc => doc.status !== 'deleted');

        // Apply folder filter if provided
        if (folderId !== undefined) {
            if (folderId === '' || folderId === 'null' || folderId === 'root') {
                // Get documents in root (no folder)
                documents = documents.filter(doc => !doc.folderId);
            } else {
                // Get documents in specific folder
                documents = documents.filter(doc => doc.folderId === folderId);
            }
        }

        // Apply user-level access control filtering for non-admin users.
        // Documents without an accessLevel are treated as accessible (no-restriction default).
        //
        // Issue #1087: these roles bypass the PER-DOCUMENT filter, which is
        // safe here and was NOT safe in checkDocumentAccess, for one reason —
        // this query is already pinned to `resolvedCompanyId` above, and
        // refuses outright when no company resolves. So the bypass operates
        // strictly inside the caller's own tenant.
        //
        // checkDocumentAccess had no such precondition, which is why the same
        // role list was a cross-tenant hole there and is merely a
        // within-company ACL exemption here. The comment formerly said this
        // list "matches checkDocumentAccess() below"; they now deliberately
        // differ, because the two sit at different points relative to the
        // company filter. Same rule in two places with different preconditions
        // is how the divergence arose.
        const ADMIN_DOC_ROLES = ['admin', 'super_admin', 'founder'];
        if (!ADMIN_DOC_ROLES.includes(req.user?.role)) {
            documents = documents.filter(doc => {
                // No accessLevel set — treat as accessible
                if (!doc.accessLevel) return true;
                // Public documents are visible to everyone
                if (doc.accessLevel === 'public') return true;
                // Document owner has access
                if (doc.uploadedBy === req.user?.userId) return true;
                // Users in sharedWith array have access
                if (doc.sharedWith && doc.sharedWith.includes(req.user?.userId)) return true;
                // Company-level documents are accessible to users in same company
                if (doc.accessLevel === 'company' && doc.companyId === req.user?.companyId) return true;
                // Private: only owner has access (already checked above)
                return false;
            });
        }

        // Apply search filter in JS if provided
        if (search) {
            const searchLower = search.toLowerCase();
            documents = documents.filter(doc =>
                (doc.name && doc.name.toLowerCase().includes(searchLower)) ||
                (doc.title && doc.title.toLowerCase().includes(searchLower)) ||
                (doc.description && doc.description.toLowerCase().includes(searchLower)) ||
                (doc.category && doc.category.toLowerCase().includes(searchLower)) ||
                (doc.tags && doc.tags.some(tag => tag.toLowerCase().includes(searchLower)))
            );
        }

        // Apply tags filter in JS
        if (tags) {
            const tagArray = Array.isArray(tags) ? tags : tags.split(',');
            documents = documents.filter(doc =>
                doc.tags && doc.tags.some(tag => tagArray.includes(tag))
            );
        }

        // Issue #1393: `type` / `documentType` filtering, which #896 wrongly
        // rejected as non-existent fields. Both ARE written by createDocument,
        // from the same three-way fallback, so a row may carry the caller's
        // value under either key — matching both is what makes the filter
        // behave the same for a row written before and after that fallback was
        // introduced.
        //
        // Filtered in memory rather than in the ZeroDB filter because the
        // either-key match cannot be expressed as a single equality predicate,
        // and because ZeroDB substring-matches string fields on reads (#979):
        // a server-side `type=safe` would also return 'safe_note'.
        const typeFilter = type ?? documentType;
        if (typeFilter) {
            const wanted = String(typeFilter).toLowerCase();
            documents = documents.filter((doc) => {
                const a = String(doc?.type ?? '').toLowerCase();
                const b = String(doc?.documentType ?? '').toLowerCase();
                const c = String(doc?.category ?? '').toLowerCase();
                // `category` is included because createDocument's fallback
                // derives type FROM category, so a row written with only a
                // category is legitimately of that type.
                return a === wanted || b === wanted || c === wanted;
            });
        }

        // Sort documents
        const sortMultiplier = sortOrder === 'desc' ? -1 : 1;
        documents.sort((a, b) => {
            const aVal = a[sortBy] || '';
            const bVal = b[sortBy] || '';
            if (aVal < bVal) return -1 * sortMultiplier;
            if (aVal > bVal) return 1 * sortMultiplier;
            return 0;
        });

        // Apply pagination
        const total = documents.length;
        const skip = (parseInt(page) - 1) * parseInt(limit);
        documents = documents.slice(skip, skip + parseInt(limit));

        res.status(200).json({
            success: true,
            data: {
                documents,
                pagination: {
                    total,
                    page: parseInt(page),
                    limit: parseInt(limit),
                    totalPages: Math.ceil(total / parseInt(limit))
                },
                searchPerformed: !!search
            }
        });
    } catch (error) {
        console.error('Error getting documents:', error.message);
        errorResponse(res, 500, error.message, error);
    }
};

/**
 * Rows read per page by findDocumentById's row_id scan.
 *
 * Issue #2183: this scan used to be a single `{ limit: 1000 }` read with no
 * paging, which silently stopped resolving ids once the table outgrew that
 * one read. The constant is named so the page SIZE stays a tuning decision
 * and cannot be mistaken for a bound on how many rows are searched.
 */
const DOCUMENT_SCAN_PAGE_SIZE = 1000;

/**
 * Upper bound on pages walked, purely so a remote that keeps answering with
 * full pages cannot spin forever. At 1000 rows per page this covers 500k
 * documents, far past any real table here, so it is a backstop and not a
 * limit anyone should reach.
 */
const DOCUMENT_SCAN_MAX_PAGES = 500;

/**
 * Helper to find document by ID (handles both stored id and row_id)
 *
 * Issue #2183: the row_id fallback read only the FIRST 1000 ROWS and never
 * paged, so every document past that window was unresolvable — download
 * answered 404 'Document not found' for it, permanently and 100% of the time,
 * which is the failure QA reported. (That report read the apex host in the
 * network panel as a frontend URL-base bug; the apex is correct — the
 * frontend's next.config.js proxies /api/:path* to the real API, and both
 * origins were verified reaching this handler and answering 401 identically
 * when unauthenticated.)
 *
 * The fallback is not an edge case, which is what made the cap so damaging:
 * `unwrapZeroDBResponse` resolves `id` to `row_id` first, so every list and
 * get response hands the client a row_id, and createDocument deliberately
 * returns `insertedRow.row_id` (#806) for that same reason. The filtered fast
 * path below cannot match such an id, because `row_data.id` holds a different
 * value — so for most documents resolution depends entirely on the scan.
 *
 * `queryTable` already accepted `skip` and forwarded it; this just uses it.
 */
async function findDocumentById(documentId) {
    // First try to find by stored id field
    let result = await zerodbService.queryTable(TABLE_NAME, {
        filter: { id: documentId },
        limit: 1
    });

    let documents = unwrapZeroDBResponse(result);
    if (documents.length > 0) {
        return documents[0];
    }

    // Not found by stored id — page through the table matching on row_id.
    // Paged rather than read with a bigger limit: raising the cap only moves
    // the cliff, and the whole defect was a cliff nobody could see from the
    // outside.
    for (let page = 0; page < DOCUMENT_SCAN_MAX_PAGES; page += 1) {
        const skip = page * DOCUMENT_SCAN_PAGE_SIZE;
        const allResult = await zerodbService.queryTable(TABLE_NAME, {
            skip,
            limit: DOCUMENT_SCAN_PAGE_SIZE
        });
        const rawData = allResult.data || allResult.rows || allResult || [];

        if (!Array.isArray(rawData) || rawData.length === 0) {
            break;
        }

        const matchingRow = rawData.find(item => item.row_id === documentId);
        if (matchingRow) {
            return {
                ...matchingRow.row_data,
                id: matchingRow.row_id,
                _id: matchingRow.row_id,
                row_id: matchingRow.row_id
            };
        }

        // A short page is the last page — stop rather than issuing a read
        // that is guaranteed to come back empty.
        if (rawData.length < DOCUMENT_SCAN_PAGE_SIZE) {
            break;
        }
    }

    return null;
}

/**
 * Get a document by ID
 */
exports.getDocumentById = async (req, res) => {
    try {
        const document = await findDocumentById(req.params.id);

        if (!document) {
            return errorResponse(res, 404, 'Document not found');
        }
        if (!assertCompanyOwnership(req, res, document)) return;

        res.status(200).json(document);
    } catch (error) {
        errorResponse(res, 500, error.message, error);
    }
};

/**
 * Update a document by ID with vector re-indexing
 */
exports.updateDocumentById = async (req, res) => {
    try {
        // Verify ownership before mutating
        const existing = await findDocumentById(req.params.id);
        if (!existing) {
            return errorResponse(res, 404, 'Document not found');
        }
        if (!assertCompanyOwnership(req, res, existing)) return;

        // Issue #1174: the ownership check above answers "may this caller edit
        // this document?" — it does not answer "may this caller change which
        // company owns it?". Spreading req.body let a legitimate owner retenant
        // the row, and a document's tenancy is what decides whose data-room and
        // access-control rules apply to it, so the move both hijacks the
        // document and detaches it from its real owner's governance.
        const updateData = {
            ...stripTenancyFields(req.body, req.user),
            updatedAt: new Date().toISOString()
        };

        // Write to the row the ownership check resolved. Clients address a
        // document by its row_id, which is not the stored `id` field, so
        // filtering on `id` alone matched nothing and answered 404.
        await zerodbService.updateRows(TABLE_NAME, {
            filter: existing.row_id ? { row_id: existing.row_id } : { id: req.params.id },
            update: updateData
        });

        // Fetch the updated document
        const document = await findDocumentById(req.params.id);

        if (!document) {
            return errorResponse(res, 404, 'Document not found');
        }

        // Re-index document for vector search if content changed
        if (req.body.content || req.body.description || req.body.title) {
            try {
                await vectorService.indexDocument({
                    id: document.id || document._id,
                    title: document.title,
                    content: document.content || document.description,
                    category: document.category,
                    tags: document.tags || [],
                    metadata: {
                        uploadedBy: document.uploadedBy,
                        companyId: document.companyId,
                        accessLevel: document.accessLevel
                    }
                });
            } catch (vectorError) {
                console.warn('Vector re-indexing failed:', vectorError.message);
            }
        }

        // Broadcast document update event
        websocketService.broadcastDocumentEvent('updated', document);

        // Send notification to relevant users
        websocketService.broadcastNotification({
            type: 'document_updated',
            title: 'Document Updated',
            message: `${document.title} has been updated`,
            data: { documentId: document.id || document._id }
        });

        // Issue #2229: record the update on the activity audit trail.
        const docName = document.title || document.name || document.fileName || req.params.id;
        await logActivityFromReq(req, {
            activityType: 'DocumentUpload',
            changesMade: `Updated document ${docName}`,
            relatedObjects: [document.id || document._id || req.params.id].filter(Boolean),
        });

        res.status(200).json(document);
    } catch (error) {
        errorResponse(res, 400, error.message, error);
    }
};

/**
 * Delete a document by ID
 */
exports.deleteDocumentById = async (req, res) => {
    try {
        // Find the document first (also validates ownership)
        const document = await findDocumentById(req.params.id);

        if (!document) {
            return errorResponse(res, 404, 'Document not found');
        }
        if (!assertCompanyOwnership(req, res, document)) return;

        // Delete from ZeroDB - use row_id if available for direct deletion
        if (document.row_id) {
            // Direct delete by row_id (most reliable)
            await zerodbService.deleteRowById(TABLE_NAME, document.row_id);
        } else {
            // Fallback to filter-based delete
            await zerodbService.deleteRows(TABLE_NAME, { filter: { id: req.params.id } });
        }

        // Remove from vector index
        try {
            await vectorService.deleteDocument(req.params.id);
        } catch (vectorError) {
            console.warn('Vector deletion failed:', vectorError.message);
        }

        // Broadcast document deletion event
        websocketService.broadcastDocumentEvent('deleted', document);

        // Send notification to relevant users
        websocketService.broadcastNotification({
            type: 'document_deleted',
            title: 'Document Deleted',
            message: `${document.title} has been deleted`,
            data: { documentId: document.id || document._id }
        });

        // Issue #2229: record the deletion on the activity audit trail.
        await logActivityFromReq(req, {
            activityType: 'DocumentDeleted',
            changesMade: `Deleted document ${req.params.id}`,
            relatedObjects: [document.id || document._id || req.params.id].filter(Boolean),
        });

        res.status(200).json({ message: 'Document deleted' });
    } catch (error) {
        errorResponse(res, 500, error.message, error);
    }
};

/**
 * Semantic search for documents
 */
exports.searchDocuments = async (req, res) => {
    try {
        const { query, limit = 10, threshold = 0.3, namespace = 'documents' } = req.body;

        if (!query) {
            return errorResponse(res, 400, 'Search query is required');
        }

        // Perform vector search
        const searchResults = await vectorService.searchSimilarDocuments(query, {
            limit: parseInt(limit),
            threshold: parseFloat(threshold),
            namespace
        });

        // Get full document details for results
        const documentIds = searchResults.map(result => result.metadata.id);

        if (documentIds.length === 0) {
            return res.status(200).json({
                results: [],
                count: 0,
                query
            });
        }

        // Get all documents from ZeroDB (no complex filters)
        const result = await zerodbService.queryTable(TABLE_NAME, { filter: {}, limit: 1000 });
        let documents = unwrapZeroDBResponse(result);

        // Filter to only include documents from search results
        documents = documents.filter(doc => {
            const docId = doc.id || doc._id;
            return documentIds.includes(docId);
        });

        // Issue #1167: these two filters used to be hand-rolled here, and both
        // were skipped whole when `role === 'admin'` — the same bypass #1087
        // fixed in checkDocumentAccess, missed here because #1087's reasoning
        // only covered that function's call sites. `admin` is company-scoped as
        // of #1007/#1008, so any company's own admin could search every other
        // company's documents. The company filter ALSO silently skipped itself
        // when req.user.companyId was falsy (#1033), returning every tenant's
        // rows to a scopeless caller.
        //
        // Both are now the shared checkDocumentAccess, which applies tenancy as
        // a precondition and only lets platform roles cross companies. Reusing
        // it instead of re-correcting the copies is the #984 lesson: a fourth
        // inline copy of this rule is a fourth place for the next fix to miss.
        documents = documents.filter(doc => checkDocumentAccess(doc, req.user));

        // Combine documents with relevance scores
        const results = documents.map(doc => {
            const docId = doc.id || doc._id;
            const searchResult = searchResults.find(r => r.metadata.id === docId);
            return {
                document: doc,
                relevanceScore: searchResult?.score || 0,
                matchedContent: searchResult?.metadata?.excerpt || ''
            };
        });

        // Sort by relevance score
        results.sort((a, b) => b.relevanceScore - a.relevanceScore);

        res.status(200).json({
            results,
            count: results.length,
            query,
            searchPerformed: true
        });
    } catch (error) {
        console.error('Document search error:', error.message);
        errorResponse(res, 500, 'Search failed', error);
    }
};

/**
 * Find similar documents to a given document
 */
exports.findSimilarDocuments = async (req, res) => {
    try {
        const { id } = req.params;
        const { limit = 5, threshold = 0.5 } = req.query;

        // Get the reference document from ZeroDB
        const result = await zerodbService.queryTable(TABLE_NAME, {
            filter: { id },
            limit: 1
        });

        const documents = unwrapZeroDBResponse(result);
        const referenceDoc = documents[0];

        if (!referenceDoc) {
            return errorResponse(res, 404, 'Reference document not found');
        }

        // Issue #1167: this check had no company term at all — it accepted any
        // tenant's document whose accessLevel was 'public' (which means "open
        // within the company", not "open to the internet" — see #1087), and it
        // was skipped entirely for `role === 'admin'`, which is company-scoped
        // as of #1007/#1008. Either path let a caller use another company's
        // document as the similarity seed and read its title/category back in
        // the response. checkDocumentAccess establishes tenancy first.
        if (!checkDocumentAccess(referenceDoc, req.user)) {
            return errorResponse(res, 403, 'Access denied to reference document');
        }

        // Issue #2023: this object was being passed to a POSITIONAL `limit`
        // parameter, so it bound to `limit` and `limit + 1` reached
        // `searchVectors` as the string "[object Object]1". The service now
        // takes an options object, and REQUIRES a companyId so the vector read
        // lands in #1982's per-tenant namespace rather than the bare one the
        // writer no longer populates.
        //
        // The tenant key comes from the REFERENCE DOCUMENT, not from a
        // client-supplied value. `checkDocumentAccess(referenceDoc, req.user)`
        // immediately above has already established that this caller may read
        // this document, so its companyId is an AUTHORISED value rather than
        // an asserted one (#1167, and #1596's rule that a companyId on a read
        // should be server-derived). The seed document's tenant is also by
        // definition the namespace its vector was written to, so any other
        // source could only disagree with where the data actually is.
        const similarDocs = await vectorService.findSimilarDocuments(id, {
            companyId: referenceDoc.companyId ?? req.user?.companyId,
            limit: parseInt(limit),
            threshold: parseFloat(threshold),
            excludeIds: [id]
        });

        // Get full document details. `similarDocs` is an ARRAY as of #2023; it
        // previously returned an object, so this `.map` threw on every call.
        const documentIds = similarDocs.map(result => result.metadata.id);

        if (documentIds.length === 0) {
            return res.status(200).json({
                referenceDocument: referenceDoc,
                similarDocuments: [],
                count: 0
            });
        }

        // Get all documents from ZeroDB (no complex filters)
        const docsResult = await zerodbService.queryTable(TABLE_NAME, { filter: {}, limit: 1000 });
        let docsData = unwrapZeroDBResponse(docsResult);

        // Filter to only include documents from similar results
        docsData = docsData.filter(doc => {
            const docId = doc.id || doc._id;
            return documentIds.includes(docId);
        });

        // Issue #1167: same pair of hand-rolled filters as searchDocuments, with
        // the same `role === 'admin'` bypass and the same falsy-companyId
        // skip (#1033). Replaced with the shared gate.
        docsData = docsData.filter(doc => checkDocumentAccess(doc, req.user));

        // Combine with similarity scores
        const results = docsData.map(doc => {
            const docId = doc.id || doc._id;
            const simResult = similarDocs.find(r => r.metadata.id === docId);
            return {
                document: doc,
                similarityScore: simResult?.score || 0
            };
        });

        results.sort((a, b) => b.similarityScore - a.similarityScore);

        res.status(200).json({
            referenceDocument: referenceDoc,
            similarDocuments: results,
            count: results.length
        });
    } catch (error) {
        console.error('Similar documents error:', error.message);
        errorResponse(res, 500, 'Failed to find similar documents', error);
    }
};

/**
 * Get document analytics and insights
 */
exports.getDocumentAnalytics = async (req, res) => {
    try {
        const { id } = req.params;

        // Get document from ZeroDB
        const result = await zerodbService.queryTable(TABLE_NAME, {
            filter: { id },
            limit: 1
        });

        const documents = unwrapZeroDBResponse(result);
        const document = documents[0];

        if (!document) {
            return errorResponse(res, 404, 'Document not found');
        }

        // Issue #1167: third copy of the same permissive check — no company term,
        // and bypassed for `role === 'admin'`. Replaced with the shared gate.
        if (!checkDocumentAccess(document, req.user)) {
            return errorResponse(res, 403, 'Access denied');
        }

        // Issue #2056: this passed `id` into a parameter that was a vector
        // NAMESPACE, so the document id became the namespace. No writer ever
        // populates a namespace named after a document, so every document
        // reported total_documents: 0 — a confident all-zero analytics object
        // sitting right beside the correct title and category below, which is
        // what made it read as equally authoritative (#1873/#1902).
        //
        // The tenant comes from the document whose access was just checked
        // above, exactly as #2023 does for findSimilarDocuments in this same
        // controller. That keeps it server-derived rather than caller-supplied
        // (#1596), and the document's own tenant is by definition the
        // namespace its vector was written to (#1982) — any other source
        // could only disagree with where the data actually is.
        //
        // resourceCompanyId, not `document.companyId`: this controller writes
        // document tenancy as `companyId` on the create/generate paths and as
        // `ownerCompany` on the upload path (see getGeneralAnalytics below),
        // and reading one spelling would fail closed on documents written by
        // the other — turning #2056's wrong answer into a 500 for a subset of
        // real documents.
        const analytics = await vectorService.getDocumentAnalytics({
            documentId: id,
            companyId: resourceCompanyId(document) ?? req.user?.companyId
        });

        res.status(200).json({
            document: {
                id: document.id || document._id,
                title: document.title,
                category: document.category
            },
            analytics
        });
    } catch (error) {
        console.error('Document analytics error:', error.message);
        errorResponse(res, 500, 'Failed to get document analytics', error);
    }
};

/**
 * Get general document analytics (not specific to a document)
 */
exports.getGeneralAnalytics = async (req, res) => {
    try {
        // Issue #1152: this trusted `req.query.companyId` outright, and when
        // the param was OMITTED the filter stayed empty — so the handler
        // returned analytics over every company's documents on the platform.
        // The omission case was the more serious one and needed no guessing of
        // another company's id at all.
        //
        // resolveTargetCompanyId honours a named company for platform roles
        // only and pins everyone else to their JWT company; a caller with no
        // company scope is refused rather than treated as a wildcard
        // (#970/#1033).
        const companyId = resolveTargetCompanyId(req);
        if (!companyId) {
            return errorResponse(res, 403, 'Access denied: no company scope');
        }

        // Tenancy CANNOT go in the ZeroDB filter here. This controller writes
        // document tenancy to `companyId` on some paths (createDocument,
        // generateDocument) and to `ownerCompany` on others (the upload path
        // around line 1463), and ZeroDB only supports basic equality — no OR.
        // So a filter on either single field undercounts the caller's own
        // documents and reports analytics that are quietly wrong. Scope is
        // applied below instead, via the alias-aware shared gate.
        const filter = {};

        // Get all documents
        const result = await zerodbService.queryTable(TABLE_NAME, { filter, limit: 1000 });
        let docs = unwrapZeroDBResponse(result);

        // Filter out deleted documents in JavaScript
        docs = docs.filter(d => d.status !== 'deleted');

        // Issue #1152 + #1167: a FOURTH hand-rolled copy of the document access
        // rule lived here, with the same `role === 'admin'` bypass #1087 fixed
        // in checkDocumentAccess and #1167 fixed in searchDocuments,
        // findSimilarDocuments and getDocumentAnalytics. It was missed by both
        // because this handler was filed as a separate issue about the query
        // param, so nobody reading either issue had reason to look at its
        // filter. `admin` is company-scoped (#1007/#1008), so any company's own
        // admin got analytics over every other company's documents.
        //
        // Note this copy also accepted `accessLevel === 'public'` with no
        // company term — "public" means open WITHIN the company here (#1087) —
        // so even a non-admin saw other tenants' public documents in the totals.
        //
        // Now the shared gate, which applies tenancy as a precondition, reads
        // every #970 alias (so it catches both spellings this controller
        // writes), and lets only platform roles cross companies.
        docs = docs.filter(doc => checkDocumentAccess(doc, req.user));

        // Calculate analytics
        const totalDocuments = docs.length;
        const pendingSignatures = docs.filter(d => d.status === 'pending_signature').length;
        const sharedDocuments = docs.filter(d => d.accessControl?.isPublic || d.accessLevel === 'public').length;

        /**
         * Issue #2122: sum the sizes, don't concatenate them.
         *
         * This was `sum + (d.size || 0)`. `models/Document.js:42` declares
         * `size: { type: 'number', required: true, min: 0 }`, but the ZeroDB
         * base model enforces neither declared types nor `required` (#1189) and
         * real rows return numerics as STRINGS (#1220). The accumulator starts
         * as a numeric 0, so the first iteration was `0 + "524288"` ->
         * `"0524288"` and every `+` after it concatenated.
         *
         * `|| 0` did not help: it guards ABSENCE, not type. A 0 mixed into a
         * concatenating chain just injects a literal "0" digit.
         *
         * MEASURED — three 512 KB documents:
         *
         *     totalStorageBytes  "0524288524288524288"
         *     total_storage_gb   488281738.3 GB
         *     correct            1572864 bytes = 0.0015 GB
         *     overstated         3.33e+11x
         *
         * So a company with three half-megabyte files was told it was using 488
         * million terabytes. Beyond being visibly absurd, it silently inverts
         * any storage-quota or billing decision built on the figure.
         *
         * The hazard was already documented one file over:
         * `controllers/exportController.js:14-17` names it explicitly and routes
         * every numeric read through `numericField`. This controller did not
         * import the helper at all, which is the #984/#1148 drift shape — so it
         * is imported here rather than coerced inline with a fourth local copy
         * of the rule.
         *
         * `numericField(d.size, 0)` and not `Number(d.size) || 0`: the helper
         * rejects the trailing garbage `parseFloat` would silently accept, and
         * collapses a non-numeric value to the fallback instead of letting NaN
         * poison the whole total. The `0` is NOT the #1973 trap — a document
         * with no recorded size genuinely contributes nothing to a storage
         * total, so 0 is the right answer rather than a stand-in for a missing
         * one.
         *
         * PRECISION, and why the response now carries BYTES as well.
         *
         * Once the sum is correct, `.toFixed(1)` becomes the visible problem:
         * any real library under ~50 MB renders as `0.0`, which `parseFloat`
         * turns into exactly 0 — indistinguishable from "no documents at all",
         * the same confident-absence shape as #1873/#2008. 0.0015 GB is a small
         * number, not an absent one.
         *
         * Widening to `toFixed(4)` improves that but cannot fix it, because any
         * fixed number of decimal places in GB is lossy for small libraries —
         * 1572864 bytes is 0.00146484375 GB, which rounds to 0.0015 and no
         * longer round-trips. So `total_storage_bytes` is added as the exact
         * figure and `total_storage_gb` is kept, at 4 places, as the
         * human-readable one. The existing key keeps its name and meaning, so
         * this is additive for every current consumer.
         */
        const totalStorageBytes = docs.reduce((sum, d) => sum + numericField(d.size, 0), 0);
        const totalStorageGB = (totalStorageBytes / (1024 * 1024 * 1024)).toFixed(4);

        // Document types breakdown
        const documentTypes = {};
        docs.forEach(d => {
            const type = d.category || d.documentType || 'Other';
            documentTypes[type] = (documentTypes[type] || 0) + 1;
        });

        res.status(200).json({
            total_documents: totalDocuments,
            pending_signatures: pendingSignatures,
            shared_documents: sharedDocuments,
            total_storage_gb: parseFloat(totalStorageGB),
            // Issue #2122: the exact figure, because any fixed decimal count in
            // GB is lossy for a small library and rounds a real total toward a
            // value indistinguishable from zero.
            total_storage_bytes: totalStorageBytes,
            document_types: documentTypes
        });
    } catch (error) {
        console.error('General analytics error:', error.message);
        errorResponse(res, 500, 'Failed to get document analytics', error);
    }
};

/**
 * Bulk index documents for vector search
 */
exports.bulkIndexDocuments = async (req, res) => {
    try {
        // Issue #1206: two independent defects in four lines.
        //
        // 1. `req.user?.role !== 'admin'` is a bare string comparison, and
        //    post-#1007/#1008 `admin` is COMPANY-scoped — only super_admin is
        //    platform-wide. The route gate is
        //    ['super_admin','admin','founder','manager','service_provider']
        //    (routes/v1/documentRoutes.js:78), so this line was the only thing
        //    narrowing it, and it narrowed to the wrong set: it ADMITTED every
        //    tenant's own admin and REFUSED super_admin, the one role that
        //    legitimately crosses tenants.
        //
        // 2. `{ filter: {} }` fetched up to 1000 documents platform-wide and
        //    handed each one's CONTENT to the embedding service. Not a read
        //    leak into a response body — a company-scoped admin's job
        //    processed, and a backing vector service received, text belonging
        //    to tenants they have no relationship with.
        //
        // The fix was already present in this file four lines from the top:
        // isPlatformRole and resolveTargetCompanyId are imported at line 18
        // and used correctly in three other handlers. Having the right helper
        // available is not the same as adopting it.
        //
        // resolveTargetCompanyId returns null for a platform caller, which is
        // the deliberate platform-wide reindex; an ordinary role gets its own
        // company and nothing else.
        const scopedCompanyId = resolveTargetCompanyId(req);
        if (!isPlatformRole(req.user?.role) && !scopedCompanyId) {
            // #970: tenancy that cannot be established is denied, not assumed.
            return errorResponse(res, 403, 'Access denied: no company scope');
        }

        const { force = 'false' } = req.query;
        const forceIndex = force === 'true';

        // Constrain the QUERY, not the result set. Filtering after the fetch
        // would still pull other tenants' document content into this process,
        // which is most of the harm.
        const indexFilter = scopedCompanyId ? { companyId: scopedCompanyId } : {};
        const result = await zerodbService.queryTable(TABLE_NAME, {
            filter: indexFilter,
            limit: 1000
        });
        let documents = unwrapZeroDBResponse(result);

        // Filter out deleted documents in JavaScript
        documents = documents.filter(doc => doc.status !== 'deleted');

        // ZeroDB substring-matches string fields (#875), so `ainative-studio`
        // also matches `ainative-studio-team`. Exact equality is re-checked
        // here or a scoped reindex would still reach a neighbouring tenant.
        if (scopedCompanyId) {
            documents = documents.filter(
                doc => String(resourceCompanyId(doc) ?? '') === String(scopedCompanyId)
            );
        }

        // If not forcing, only index documents that haven't been indexed yet
        if (!forceIndex) {
            documents = documents.filter(doc => doc.vectorIndexed !== true);
        }

        let indexed = 0;
        let failed = 0;
        const errors = [];

        for (const doc of documents) {
            try {
                if (doc.content || doc.description) {
                    await vectorService.indexDocument({
                        id: doc.id || doc._id,
                        title: doc.title,
                        content: doc.content || doc.description,
                        category: doc.category,
                        tags: doc.tags || [],
                        metadata: {
                            uploadedBy: doc.uploadedBy,
                            companyId: doc.companyId,
                            accessLevel: doc.accessLevel
                        }
                    });

                    // Mark as indexed
                    await zerodbService.updateRows(TABLE_NAME, {
                        filter: { id: doc.id || doc._id },
                        update: { vectorIndexed: true }
                    });
                    indexed++;
                }
            } catch (error) {
                failed++;
                errors.push({
                    documentId: doc.id || doc._id,
                    error: error.message
                });
            }
        }

        res.status(200).json({
            message: 'Bulk indexing completed',
            summary: {
                total: documents.length,
                indexed,
                failed,
                errors: errors.slice(0, 10) // Limit error details
            }
        });
    } catch (error) {
        console.error('Bulk indexing error:', error.message);
        errorResponse(res, 500, 'Bulk indexing failed', error);
    }
};

/**
 * Helper function to check document access permissions
 * @param {Object} document - The document to check access for
 * @param {Object} user - The requesting user
 * @returns {boolean} - Whether the user has access
 */
const checkDocumentAccess = (document, user) => {
    // Issue #1087: this file has TWO access gates with different rules.
    // getDocumentById/updateDocumentById/deleteDocumentById use the shared
    // assertCompanyOwnership (correct); downloadDocument, getDocumentPreview,
    // getDocumentAccess and logDocumentAccess use this one, which was
    // materially more permissive. Three independent ways it crossed tenants:
    //
    //   1. `role === 'founder'` (and 'admin') returned true unconditionally.
    //      founder is an ordinary per-company role, and admin is company-scoped
    //      as of #1007/#1008 — so a founder at any company could DOWNLOAD any
    //      document belonging to any other company.
    //   2. `accessLevel === 'public'` returned true with no company term at
    //      all. "Public" here means "open within the company", not "open to
    //      the internet", so a document marked public was readable by every
    //      tenant.
    //   3. The owner and sharedWith branches compared only user ids. Those are
    //      per-document grants, meaningful WITHIN a tenant; with no company
    //      term they could carry a document out of its company.
    //
    // Company scope is now a PRECONDITION rather than one branch among
    // several: establish the tenant first, then apply the per-document rules
    // inside it. Only platform roles cross companies.
    //
    // Keeping the two gates separate is deliberate — this one answers a richer
    // question than assertCompanyOwnership (access levels, ownership, share
    // lists), so collapsing them would lose real behaviour. What they must
    // agree on is TENANCY, and the regression suite asserts exactly that.
    if (isPlatformRole(user?.role)) {
        return true;
    }

    // Tenancy that cannot be established is denied, not assumed (#970), and
    // equality is asserted rather than trusted (#875). resourceCompanyId reads
    // the alias field names real rows use.
    const callerCompanyId = user?.companyId;
    const documentCompanyId = resourceCompanyId(document);
    if (!callerCompanyId || !documentCompanyId) {
        return false;
    }
    if (String(documentCompanyId) !== String(callerCompanyId)) {
        return false;
    }

    // ── Within the caller's own company, the per-document rules apply ──

    // Company-wide and public documents are open to the whole company.
    if (document.accessLevel === 'public' || document.accessLevel === 'company') {
        return true;
    }

    // Document owner has access.
    if (document.uploadedBy === user?.userId) {
        return true;
    }

    // Explicitly shared users have access.
    if (document.sharedWith && document.sharedWith.includes(user?.userId)) {
        return true;
    }

    // A founder or admin OF THIS COMPANY keeps broad access to its own
    // documents. This preserves the #1007 lesson that narrowing a role out of
    // the platform tier must not remove the company-tier access it
    // legitimately had (the taxDocumentController and SPV.js regressions). The
    // difference from before is that the company comparison above now gates it.
    const role = String(user?.role || '').toLowerCase();
    if (role === 'founder' || role === 'admin') {
        return true;
    }

    return false;
};

/**
 * Get preview type based on content type
 * @param {string} contentType - MIME type of the file
 * @returns {Object} - Preview info with type and availability
 */
const getPreviewInfo = (contentType) => {
    // PDF files
    if (contentType === 'application/pdf') {
        return { previewAvailable: true, previewType: 'pdf' };
    }

    // Image files
    if (contentType && contentType.startsWith('image/')) {
        return { previewAvailable: true, previewType: 'image' };
    }

    // Word documents
    if (contentType === 'application/msword' ||
        contentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
        return { previewAvailable: true, previewType: 'document' };
    }

    // Excel spreadsheets
    if (contentType === 'application/vnd.ms-excel' ||
        contentType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
        return { previewAvailable: true, previewType: 'spreadsheet' };
    }

    // Text files
    if (contentType === 'text/plain' || contentType === 'text/csv') {
        return { previewAvailable: true, previewType: 'text' };
    }

    // Unsupported types
    return { previewAvailable: false, previewType: null };
};

/**
 * Authenticate a download request via query-string token.
 * Iframe src URLs cannot set Authorization headers, so the frontend may pass
 * ?token=<jwt> instead. This helper validates the token and populates req.user
 * exactly like the normal authenticateToken middleware would.
 *
 * Returns true if authentication succeeded (or was already present), false on failure.
 */
async function authenticateDownloadToken(req, res) {
    // If req.user is already populated by the normal auth middleware, nothing to do
    if (req.user) return true;

    const token = req.query.token;
    if (!token) {
        errorResponse(res, 401, 'Authentication required. Provide Authorization header or ?token query param.');
        return false;
    }

    try {
        const jwt = require('jsonwebtoken');
        if (!process.env.JWT_SECRET) {
            throw new Error('JWT_SECRET environment variable is required');
        }
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const tokenUserId = decoded.userId || decoded.sub;
        req.user = {
            userId: tokenUserId,
            _id: tokenUserId,
            email: decoded.email,
            role: decoded.role || 'employee',
            permissions: decoded.permissions || [],
            companyId: decoded.companyId || null
        };
        return true;
    } catch (err) {
        console.warn('Download token authentication failed:', err.message);
        errorResponse(res, 401, 'Invalid or expired token');
        return false;
    }
}

/**
 * Download a document file
 * Issue #122: Document download endpoint
 * Issue #235: Fixed ephemeral storage issue on Railway
 *
 * Query params:
 *   ?disposition=inline|attachment  (default: attachment) - controls Content-Disposition
 *   ?attachment=true|false          (legacy alias, kept for backward compat)
 *   ?token=<jwt>                    (auth token for iframe/src URLs that cannot set headers)
 */
exports.downloadDocument = async (req, res) => {
    try {
        const { id } = req.params;

        // Support token-based auth for iframe src URLs
        const authenticated = await authenticateDownloadToken(req, res);
        if (!authenticated) return; // response already sent

        // Resolve disposition: prefer explicit ?disposition= param, fall back to legacy ?attachment= param
        let disposition;
        if (req.query.disposition) {
            disposition = req.query.disposition === 'inline' ? 'inline' : 'attachment';
        } else {
            const attachment = req.query.attachment !== undefined ? req.query.attachment : 'true';
            disposition = attachment === 'true' ? 'attachment' : 'inline';
        }

        // Allow same-origin framing for inline document viewing (overrides helmet's deny)
        if (disposition === 'inline') {
            res.setHeader('X-Frame-Options', 'SAMEORIGIN');
            res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
        }

        // Get document from ZeroDB using findDocumentById helper
        const document = await findDocumentById(id);

        if (!document) {
            console.warn(`Document not found: ${id}`);
            return errorResponse(res, 404, 'Document not found');
        }

        // Check access permissions
        if (!checkDocumentAccess(document, req.user)) {
            return errorResponse(res, 403, 'Access denied');
        }

        // Resolve embedded base64 content (ZeroDB-native storage).
        //
        // Not every document stores it under the same key. Documents created
        // through upload/generate use `fileContentBase64`, but real records on
        // production also carry their payload in `content` — those were
        // unreachable here and 404'd as "File not available" despite having
        // their bytes present (#806). Accept either, rather than requiring a
        // data migration to make existing documents downloadable.
        //
        // `content` is also used for plain-text/description payloads
        // elsewhere, so only treat it as file bytes when it actually looks
        // like base64 of meaningful size.
        const base64Content = resolveBase64Content(document);
        const hasBase64Content = !!base64Content;

        // Check if document has a file attached (local path or fileId)
        const localFilePath = document.storagePath || document.filePath;
        const hasLocalFile = localFilePath && require('fs').existsSync(localFilePath);
        const hasRemoteFile = document.fileId;

        // Log file location details for debugging
        console.log(`Download request for document ${id}:`, {
            hasBase64Content,
            hasLocalFile,
            localFilePath: localFilePath || 'none',
            hasRemoteFile: !!hasRemoteFile,
            fileId: document.fileId || 'none'
        });

        if (!hasBase64Content && !hasLocalFile && !hasRemoteFile) {
            console.error(`No file attached to document ${id}. Local path: ${localFilePath}, FileId: ${document.fileId}`);
            return errorResponse(res, 404, 'File not available. The file may have been deleted or failed to upload.');
        }

        const contentType = document.contentType || document.mimeType || 'application/octet-stream';
        // Issue #1352: sanitised HERE, at the single point of derivation, rather
        // than at the three `setHeader` call sites below. All three serve the
        // same `fileName`, and fixing them individually is what let this class
        // of bug reach five sites in the first place — a fourth download path
        // added later would otherwise have to remember to sanitise again.
        const fileName = safeHeaderFilename(
            document.fileName || document.originalFilename || document.name,
            'document'
        );

        // Helper: log the download event in the audit trail (non-blocking)
        const logDownloadAudit = async () => {
            try {
                await eventStreamingService.publishEvent({
                    topic: 'document.downloaded',
                    payload: {
                        documentId: document.id || document._id,
                        fileName: fileName,
                        userId: req.user?.userId,
                        // Issue #1121: event reads are now company-scoped, so
                        // an event published without attribution is invisible
                        // to the very tenant it belongs to. Prefer the
                        // document's own company; fall back to the actor's.
                        companyId: document.companyId || req.user?.companyId || null,
                        timestamp: new Date().toISOString()
                    },
                    metadata: {
                        actorId: req.user?.userId,
                        action: 'download'
                    }
                });
            } catch (auditError) {
                console.warn('Audit logging failed:', auditError.message);
            }
        };

        // --- Serve from embedded base64 content (preferred for ZeroDB-native docs) ---
        if (hasBase64Content) {
            const fileBuffer = Buffer.from(base64Content, 'base64');

            res.setHeader('Content-Type', contentType);
            res.setHeader('Content-Disposition', `${disposition}; filename="${fileName}"`);
            res.setHeader('Content-Length', fileBuffer.length);

            await logDownloadAudit();
            return res.status(200).send(fileBuffer);
        }

        // --- Serve from local filesystem (multer uploads) ---
        if (hasLocalFile) {
            const fs = require('fs');
            const stat = fs.statSync(localFilePath);

            res.setHeader('Content-Type', contentType);
            res.setHeader('Content-Disposition', `${disposition}; filename="${fileName}"`);
            res.setHeader('Content-Length', stat.size);

            await logDownloadAudit();

            const fileStream = fs.createReadStream(localFilePath);
            return fileStream.pipe(res);
        }

        // --- Download from persistent storage service (ZeroDB file storage) ---
        let fileData;
        try {
            console.log(`Downloading file from storage: ${document.fileId}`);
            fileData = await fileStorageService.downloadFile(document.fileId, {
                includeMetadata: true
            });
        } catch (fileError) {
            console.error(`File download error for fileId ${document.fileId}:`, fileError.message);
            // Check if it's a "not found" error
            if (fileError.message.includes('not found') || fileError.message.includes('404')) {
                return errorResponse(res, 404, 'File not found in storage. It may have been deleted.');
            }
            return errorResponse(res, 500, 'Failed to download file from storage', fileError);
        }

        // Set response headers
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `${disposition}; filename="${fileName}"`);

        if (fileData.size) {
            res.setHeader('Content-Length', fileData.size);
        }

        await logDownloadAudit();

        // Send the file data
        res.status(200).send(fileData.data);
    } catch (error) {
        console.error('Document download error:', error.message);
        errorResponse(res, 500, 'Failed to download document', error);
    }
};

/**
 * Get document preview metadata
 * Issue #122: Document preview endpoint
 */
exports.getDocumentPreview = async (req, res) => {
    try {
        const { id } = req.params;

        // Get document from ZeroDB using findDocumentById helper
        const document = await findDocumentById(id);

        if (!document) {
            return errorResponse(res, 404, 'Document not found');
        }

        // Check access permissions
        if (!checkDocumentAccess(document, req.user)) {
            return errorResponse(res, 403, 'Access denied');
        }

        // Check if document has a file attached (local path or fileId)
        const localFilePath = document.storagePath || document.filePath;
        const hasLocalFile = localFilePath && require('fs').existsSync(localFilePath);
        const hasRemoteFile = document.fileId;

        if (!hasLocalFile && !hasRemoteFile) {
            return errorResponse(res, 404, 'No file attached to document');
        }

        let contentType = document.contentType || document.mimeType;
        let fileSize = document.fileSize || document.size;
        let fileName = document.fileName || document.originalFilename || document.name;

        // If file is stored locally, get metadata from the file
        if (hasLocalFile) {
            const fs = require('fs');
            const stat = fs.statSync(localFilePath);
            fileSize = fileSize || stat.size;
        } else if (hasRemoteFile) {
            // Get file metadata from storage service
            try {
                const fileMetadata = await fileStorageService.getFileMetadata(document.fileId);
                contentType = contentType || fileMetadata.contentType;
                fileSize = fileSize || fileMetadata.size;
                fileName = fileName || fileMetadata.fileName;
            } catch (metadataError) {
                console.error('File metadata error:', metadataError.message);
                // Continue with document metadata only
            }
        }

        const previewInfo = getPreviewInfo(contentType);

        // Build response
        const response = {
            documentId: document.id || document._id,
            fileName: fileName || 'document',
            contentType: contentType || 'application/octet-stream',
            fileSize: fileSize || 0,
            ...previewInfo
        };

        // Add message for unsupported types
        if (!previewInfo.previewAvailable) {
            response.message = 'Preview not available for this file type';
        }

        res.status(200).json(response);
    } catch (error) {
        console.error('Document preview error:', error.message);
        errorResponse(res, 500, 'Failed to get document preview', error);
    }
};

/**
 * Get document access permissions
 * Issue #122: Document access endpoint
 */
exports.getDocumentAccess = async (req, res) => {
    try {
        const { id } = req.params;

        // Get document from ZeroDB using findDocumentById helper
        const document = await findDocumentById(id);

        if (!document) {
            return errorResponse(res, 404, 'Document not found');
        }

        // Check if user has any access to view access info
        // For private documents, only owner, shared users, admins, or same company users can see access info
        const hasBasicAccess = checkDocumentAccess(document, req.user);

        if (!hasBasicAccess) {
            return errorResponse(res, 403, 'Access denied');
        }

        // Determine current user's permissions
        const isAdmin = req.user?.role === 'admin';
        const isOwner = document.uploadedBy === req.user?.userId;

        // Calculate permissions
        const currentUserPermissions = {
            canView: true, // If they got this far, they can view
            canDownload: true, // View implies download for most cases
            canEdit: isAdmin || isOwner,
            canDelete: isAdmin || isOwner,
            canShare: isAdmin || isOwner
        };

        // Build response
        const response = {
            documentId: document.id || document._id,
            accessLevel: document.accessLevel,
            owner: document.uploadedBy,
            sharedWith: document.sharedWith || [],
            currentUserPermissions
        };

        // Add permissions object if it exists on the document
        if (document.permissions) {
            response.permissions = document.permissions;
        }

        res.status(200).json(response);
    } catch (error) {
        console.error('Document access error:', error.message);
        errorResponse(res, 500, 'Failed to get document access info', error);
    }
};

/**
 * Log document access (view, download, edit)
 * Issue #122: Document access logging endpoint
 */
exports.logDocumentAccess = async (req, res) => {
    try {
        const { id } = req.params;
        const { accessType, accessedAt } = req.body;

        // Validate access type
        const validAccessTypes = ['view', 'download', 'edit'];
        if (!accessType || !validAccessTypes.includes(accessType)) {
            return errorResponse(res, 400, 'Invalid access type. Must be one of: view, download, edit');
        }

        // Get document from ZeroDB using findDocumentById helper
        const document = await findDocumentById(id);

        if (!document) {
            return errorResponse(res, 404, 'Document not found');
        }

        // Check if user has access to the document
        if (!checkDocumentAccess(document, req.user)) {
            return errorResponse(res, 403, 'Access denied');
        }

        // Create access log entry
        const accessLogId = generateUUID();
        const accessLog = {
            id: accessLogId,
            _id: accessLogId,
            documentId: document.id || document._id,
            userId: req.user?.userId,
            accessType: accessType,
            accessedAt: accessedAt || new Date().toISOString(),
            ipAddress: req.ip || req.connection?.remoteAddress,
            userAgent: req.get('User-Agent')
        };

        // Store access log in a separate table (or append to document)
        try {
            await zerodbService.insertRow('document_access_logs', accessLog);
        } catch (logError) {
            console.warn('Failed to store access log:', logError.message);
            // Don't fail the request if logging fails
        }

        // Publish access event
        try {
            await eventStreamingService.publishEvent({
                topic: `document.${accessType}`,
                payload: {
                    documentId: document.id || document._id,
                    fileName: document.fileName || document.name,
                    userId: req.user?.userId,
                    accessType: accessType,
                    // Issue #1121: see the download-audit site above — an
                    // unattributed event is hidden from its own tenant.
                    companyId: document.companyId || req.user?.companyId || null,
                    timestamp: accessLog.accessedAt
                },
                metadata: {
                    actorId: req.user?.userId,
                    action: accessType
                }
            });
        } catch (eventError) {
            console.warn('Failed to publish access event:', eventError.message);
        }

        res.status(201).json(accessLog);
    } catch (error) {
        console.error('Log document access error:', error.message);
        errorResponse(res, 500, 'Failed to log document access', error);
    }
};

/**
 * Folder Management Endpoints
 * Issue #188: Add Document Folder Management Endpoints
 */

/**
 * Issue #914: resolve a folder by its business id and decide tenancy in one
 * step, so no folder handler can resolve a record without deciding whether the
 * caller may have it.
 *
 * WHY THE CHECK LIVES IN THE CONTROLLER AND NOT THE MODEL FILTER
 *
 * The obvious fix is to thread `ownerCompany` into the model's query filter,
 * the way `findRootFolders(ownerCompany)` already does. That is wrong for
 * `findByFolderId` specifically, because the model calls it on itself for
 * non-authorisation purposes: `getBreadcrumbs` walks `parentId` upward,
 * `validateHierarchy` walks it upward to detect cycles, and `update` uses it to
 * resolve a prospective new parent. Scoping the shared lookup would make a
 * cycle check silently stop at the first row it could not see and return
 * "valid" — turning a read fix into a data-integrity bug. So the lookup stays
 * unscoped and every REQUEST ENTRY POINT decides tenancy, which is also where
 * `req.user` actually lives.
 *
 * 404 rather than 403 on a cross-tenant hit: folder ids are uuidv4, so a
 * distinguishable 403 would confirm which random ids are real folders
 * somewhere on the platform. `assertCompanyOwnership` answers 403, which is
 * right for resources whose existence is already known to the caller; here it
 * is not. So this uses the shared DECISION (`isCompanyScopeSatisfied`) with
 * this handler's own response shape — exactly the split #984 created the
 * export for, rather than re-deriving the comparison locally.
 *
 * @param {string} folderId - the client-supplied folder id
 * @param {Object} user - req.user
 * @returns {Promise<Object|null>} the folder, or null when absent OR not the
 *   caller's — the two are deliberately indistinguishable to the caller.
 */
const resolveOwnedFolder = async (folderId, user) => {
    const folder = await DocumentFolder.findByFolderId(folderId);
    if (!folder) return null;
    // Folders carry tenancy as `ownerCompany`, which resourceCompanyId already
    // reads (it is in COMPANY_ID_ALIASES precisely because data_rooms and
    // folders spell it this way) — so this needs no folder-specific field name.
    return isCompanyScopeSatisfied(folder, user) ? folder : null;
};

/**
 * Create a new folder
 */
exports.createFolder = async (req, res) => {
    try {
        const folderData = {
            name: req.body.name,
            parentId: req.body.parentId || null,
            description: req.body.description || '',
            metadata: req.body.metadata || {},
            ownerCompany: req.user?.companyId,
            createdBy: req.user?.userId
        };

        // Issue #914: a parentId the caller does not own is a cross-tenant
        // WRITE, not a read leak — the new folder lands inside the victim's
        // tree, inherits its `path` prefix (DocumentFolder.generatePath walks
        // the parent) and appears in the victim's own getFolderContents
        // listing. `ownerCompany` above is correctly pinned from the JWT, which
        // is what makes this easy to miss: the row is honestly labelled and
        // still ends up in someone else's folder hierarchy.
        if (folderData.parentId) {
            const parent = await resolveOwnedFolder(folderData.parentId, req.user);
            if (!parent) {
                // Same wording the model raises for a genuinely absent parent,
                // so a cross-tenant parent id is indistinguishable from a
                // nonexistent one.
                return errorResponse(res, 400, 'Parent folder not found');
            }
        }

        const folder = await DocumentFolder.create(folderData);

        res.status(201).json(folder);
    } catch (error) {
        console.error('Create folder error:', error.message);
        errorResponse(res, 400, error.message, error);
    }
};

/**
 * Get all folders for company (optionally filtered by parent)
 */
exports.getFolders = async (req, res) => {
    try {
        const { parentId } = req.query;

        let folders;
        if (parentId) {
            // Issue #914: `findByParentId` filters on parentId ALONE. So the
            // ?parentId= branch bypassed the company scoping that the else
            // branch gets from findRootFolders(companyId) — one query param
            // turned a scoped list endpoint into an unscoped one. Resolving
            // the parent through the ownership gate first is what restores
            // parity between the two branches.
            const parent = await resolveOwnedFolder(parentId, req.user);
            if (!parent) {
                return errorResponse(res, 404, 'Folder not found');
            }
            folders = await DocumentFolder.findByParentId(parentId);
        } else {
            // Get root folders for company
            folders = await DocumentFolder.findRootFolders(req.user?.companyId);
        }

        res.status(200).json({ folders });
    } catch (error) {
        console.error('Get folders error:', error.message);
        errorResponse(res, 500, error.message, error);
    }
};

/**
 * Get folder by ID with breadcrumbs
 */
exports.getFolderById = async (req, res) => {
    try {
        const { id } = req.params;

        // Issue #914: was findByFolderId with no ownership check at all.
        const folder = await resolveOwnedFolder(id, req.user);

        if (!folder) {
            return errorResponse(res, 404, 'Folder not found');
        }

        // Get breadcrumbs for navigation
        const breadcrumbs = await DocumentFolder.getBreadcrumbs(folder);

        res.status(200).json({
            ...folder,
            breadcrumbs
        });
    } catch (error) {
        console.error('Get folder error:', error.message);
        errorResponse(res, 500, error.message, error);
    }
};

/**
 * Update folder by ID
 */
exports.updateFolderById = async (req, res) => {
    try {
        const { id } = req.params;

        // Issue #914: write-side IDOR. `DocumentFolder.update` resolves via the
        // same unscoped findByFolderId and then calls updateRows
        // unconditionally, so this renamed and MOVED another company's folder.
        const existing = await resolveOwnedFolder(id, req.user);
        if (!existing) {
            return errorResponse(res, 404, 'Folder not found');
        }

        const updateData = {
            name: req.body.name,
            parentId: req.body.parentId,
            description: req.body.description,
            metadata: req.body.metadata
        };

        // Remove undefined fields
        Object.keys(updateData).forEach(key =>
            updateData[key] === undefined && delete updateData[key]
        );

        // Issue #914: reparenting is a second, independent tenancy decision.
        // Owning the folder being moved says nothing about owning its
        // destination, and the model only checks the new parent EXISTS. Without
        // this, a caller who legitimately owns folder X could move X under
        // another tenant's folder — grafting their own subtree into the
        // victim's hierarchy, where it then shows up in the victim's contents
        // listing. Note `null` must still be allowed through: that is "move to
        // root", not a parent id.
        if (updateData.parentId) {
            const newParent = await resolveOwnedFolder(updateData.parentId, req.user);
            if (!newParent) {
                return errorResponse(res, 400, 'New parent folder not found');
            }
        }

        // Issue #914/#1161: strip tenancy fields from the payload. updateData
        // is assembled field-by-field above and so cannot currently carry
        // `ownerCompany`, which makes this look redundant — it is here because
        // the allowlist is one `...req.body` away from not being one, and that
        // is the exact edit (#1021/#1102/#1140/#1145/#1161/#1162/#1168/#1170/
        // #1174) that keeps reintroducing reassignment. Reassignment is worse
        // than a read leak and self-legitimising: after the move, every later
        // ownership comparison agrees the new owner is correct.
        const safeUpdate = stripTenancyFields(updateData, req.user);

        const updatedFolder = await DocumentFolder.update(id, safeUpdate);

        res.status(200).json(updatedFolder);
    } catch (error) {
        console.error('Update folder error:', error.message);
        errorResponse(res, 400, error.message, error);
    }
};

/**
 * Delete folder by ID
 */
exports.deleteFolderById = async (req, res) => {
    try {
        const { id } = req.params;

        // Issue #914: delete-side IDOR. `DocumentFolder.delete` ran
        // validateDelete (subfolders/documents present?) and then
        // deleteRows({ folderId }) with no tenancy constraint — so another
        // company's empty folder was deletable by id alone.
        const existing = await resolveOwnedFolder(id, req.user);
        if (!existing) {
            return errorResponse(res, 404, 'Folder not found');
        }

        await DocumentFolder.delete(id);

        res.status(200).json({ message: 'Folder deleted successfully' });
    } catch (error) {
        console.error('Delete folder error:', error.message);
        errorResponse(res, 400, error.message, error);
    }
};

/**
 * Get folder contents (child folders and documents)
 */
exports.getFolderContents = async (req, res) => {
    try {
        const { id } = req.params;

        // Issue #914: the worst read of the set. `getContents` returns the
        // folder, its child folders AND every row in the `documents` table
        // matching { folderId } — filenames, metadata, the lot — for any
        // folder id, cross-tenant.
        const folder = await resolveOwnedFolder(id, req.user);
        if (!folder) {
            return errorResponse(res, 404, 'Folder not found');
        }

        const contents = await DocumentFolder.getContents(id);

        res.status(200).json(contents);
    } catch (error) {
        console.error('Get folder contents error:', error.message);
        if (error.message === 'Folder not found') {
            errorResponse(res, 404, error.message);
        } else {
            errorResponse(res, 500, error.message, error);
        }
    }
};

/**
 * Resolve the company's uploaded logo to image BYTES the PDF generator can draw
 * (issues #2298, #2301), or `null` to fall back to the neutral monogram.
 *
 * Issue #2301: the logo is now stored INLINE as a base64 `data:` URI directly on
 * Settings.branding.logo (the same ZeroDB-native pattern documents use with
 * `fileContentBase64`), because ZeroDB file storage is broken platform-wide —
 * uploads 201 but the bucket objects never materialise, so downloads 404. The
 * old #2298 shape stored a file-storage fileId there; a bare UUID left over from
 * that path is DEAD (the bucket cannot serve it), so it resolves to the monogram.
 *
 * Returns null — never throws — for every path that is not a drawable raster
 * image, so a missing, broken, or SVG logo degrades to the #2297 monogram
 * fallback rather than failing document generation:
 *   - no companyId, no settings, or no stored logo         -> null
 *   - stored value is an old-shape fileId (dead bucket)    -> null
 *   - stored logo is an SVG (PDFKit's doc.image cannot rasterise SVG) -> null
 *   - malformed / undecodable data URI                     -> null
 *
 * PNG and JPEG are returned as a Buffer, which renderLetterhead draws via
 * doc.image(buffer, ...). Any other raster type is passed through as a Buffer
 * too; PDFKit will reject an unsupported one and the generator's own try/catch
 * then falls back — so an unexpected type still cannot break generation.
 *
 * @param {string} companyId
 * @returns {Promise<Buffer|null>}
 */
async function resolveCompanyLogo(companyId) {
    if (!companyId) {
        return null;
    }

    try {
        const settings = await Settings.getCompanySettings(companyId);
        const stored = settings && settings.branding && settings.branding.logo;
        if (!stored || typeof stored !== 'string') {
            return null;
        }

        // Only an inline base64 data URI is renderable. A bare fileId (old #2298
        // shape) points at the dead ZeroDB bucket, so treat it as "no logo".
        if (!stored.startsWith('data:')) {
            return null;
        }

        // Parse a data URI of the form: data:<contentType>;base64,<payload>.
        const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(stored);
        if (!match || !match[3]) {
            return null;
        }
        const contentType = String(match[1] || '').toLowerCase();
        const isBase64 = !!match[2];
        const payload = match[3];

        const buffer = isBase64
            ? Buffer.from(payload, 'base64')
            : Buffer.from(decodeURIComponent(payload), 'utf8');
        if (!buffer || buffer.length === 0) {
            return null;
        }

        // SVG cannot be drawn by PDFKit's doc.image — fall back to the monogram.
        // Detect via the data-URI content type AND a sniff of the decoded bytes
        // (a drag-dropped .svg can arrive typed as application/octet-stream).
        const head = buffer.slice(0, 256).toString('utf8').toLowerCase();
        if (contentType.includes('svg') || head.includes('<svg') || head.includes('<?xml')) {
            return null;
        }

        return buffer;
    } catch (error) {
        // Branding is best-effort: a logo that cannot be resolved must never
        // block the document. Log and fall back.
        console.warn(`Could not resolve company logo for ${companyId}: ${error.message}`);
        return null;
    }
}

/**
 * Generate a legal document PDF (RSPA, Stock Certificate, or 83(b) Election)
 * and store it as a document record in ZeroDB.
 *
 * Issue #666
 *
 * POST /api/v1/documents/generate
 * Body: { templateType: 'rspa' | 'stock_certificate' | '83b_election', params: { ... } }
 */
exports.generateDocument = async (req, res) => {
    try {
        const { templateType, params } = req.body;

        if (!templateType || !params) {
            return errorResponse(res, 400, 'templateType and params are required');
        }

        // Map template types to generators and required-field lists
        const generators = {
            rspa: {
                fn: documentGeneratorService.generateRSPA,
                required: documentGeneratorService.REQUIRED_RSPA_FIELDS,
                title: 'Restricted Stock Purchase Agreement',
            },
            stock_certificate: {
                fn: documentGeneratorService.generateStockCertificate,
                required: documentGeneratorService.REQUIRED_CERT_FIELDS,
                title: 'Stock Certificate',
            },
            '83b_election': {
                fn: documentGeneratorService.generate83bElection,
                required: documentGeneratorService.REQUIRED_83B_FIELDS,
                title: 'Section 83(b) Election',
            },
        };

        const generator = generators[templateType];
        if (!generator) {
            return errorResponse(
                res,
                400,
                `Invalid templateType "${templateType}". Must be one of: ${Object.keys(generators).join(', ')}`
            );
        }

        // Validate required fields
        const missing = documentGeneratorService.validateRequired(generator.required, params);
        if (missing.length > 0) {
            return errorResponse(res, 400, `Missing required fields: ${missing.join(', ')}`);
        }

        // Issue #2298: resolve the company's uploaded logo and hand its bytes to
        // the generator, which draws it in the letterhead slot (#2297). A caller
        // may still override with an explicit `params.logo`; otherwise the
        // stored company logo is used, and when none resolves the generator
        // renders the neutral monogram fallback. resolveCompanyLogo never throws.
        const targetCompanyId = resolveTargetCompanyId(req);
        const resolvedLogo =
            params.logo !== undefined ? params.logo : await resolveCompanyLogo(targetCompanyId);
        const generatorParams = { ...params, logo: resolvedLogo };

        // Generate the PDF
        const pdfBuffer = await generator.fn(generatorParams);

        // Build a document record and persist to ZeroDB
        const now = new Date().toISOString();
        const documentId = generateUUID();

        const documentData = {
            id: documentId,
            _id: documentId,
            title: `${generator.title} - ${params.companyName || params.taxpayerName || ''}`.trim(),
            name: `${templateType}_${documentId}.pdf`,
            category: 'legal',
            templateType,
            contentType: 'application/pdf',
            mimeType: 'application/pdf',
            fileContentBase64: pdfBuffer.toString('base64'),
            fileSize: pdfBuffer.length,
            size: pdfBuffer.length,
            generatedParams: params,
            companyId: resolveTargetCompanyId(req),
            uploadedBy: req.user?.userId,
            uploadedAt: now,
            createdAt: now,
            updatedAt: now,
            status: 'active',
        };

        const result = await zerodbService.insertRow(TABLE_NAME, documentData);

        const insertedRow = result.data?.[0] || result.rows?.[0] || result;
        const savedDocument = {
            ...documentData,
            ...insertedRow.row_data,
            id: documentData.id,
            _id: documentData.id,
            row_id: insertedRow.row_id,
        };

        // Strip the potentially large base64 payload from the response to keep it lean
        const responseDoc = { ...savedDocument };
        delete responseDoc.fileContentBase64;

        res.status(201).json({ success: true, data: responseDoc });
    } catch (error) {
        console.error('Document generation error:', error.message);
        errorResponse(res, 500, 'Failed to generate document', error);
    }
};
