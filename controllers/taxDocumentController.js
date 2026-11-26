/**
 * Tax Document Controller
 * Issue #246: Implement Tax Document Download Endpoint
 *
 * Handles tax document operations including downloads, listings, and metadata retrieval
 * Integrated with ZeroDB and file storage service
 */

const fileStorageService = require('../services/fileStorageService');
const databaseAdapter = require('../services/databaseAdapter');
const path = require('path');
const { resolveTargetCompanyId, ADMIN_ROLES } = require('../middleware/companyScope');

const MODEL_NAME = 'TaxDocument';

// Roles that may read a colleague's tax document within their own company.
// Issue #944: the previous list was ['accountant','finance','cfo','ceo'] — and
// 'finance', 'cfo' and 'ceo' are NOT roles this system has. rolePermissions in
// middleware/rbacMiddleware.js defines exactly: super_admin, admin, founder,
// accountant, investor, manager, employee, service_provider, client. So the
// helper was matching three nonexistent roles while missing the two real
// privileged ones (super_admin, founder), which the routes do admit.
//
// Issue #1007/#1008: 'admin' MUST be in this list. When admin was part of the
// platform tier it got same-company access via that branch, so it was never
// listed here. Narrowing the platform tier to super_admin removed admin's
// cross-company access — correct — but as a side effect also removed its
// SAME-company access, because admin had been relying on the platform branch
// for both. A privileged company role losing access to its own company's
// records is a functional break, not a security improvement.
//
// General lesson: when narrowing a role out of a privileged set, check whether
// that set was the role's ONLY path to a legitimate, narrower permission.
const COMPANY_TAX_ROLES = new Set(['admin', 'founder', 'accountant', 'manager']);

/**
 * Sanitize filename to prevent path traversal attacks
 * Removes any directory separators and keeps only the base filename
 * @param {string} filename - Original filename
 * @returns {string} Sanitized filename
 *
 * Issue #1352 deliberately leaves this one as it is, rather than collapsing it
 * into utils/safeHeaderFilename for the sake of uniformity.
 *
 * This implementation is STRICTER than the shared helper for header purposes:
 * it allowlists `[a-zA-Z0-9._-]` and replaces everything else, so a quote can
 * never survive — it is already immune to the quote-breakout #1352 is about.
 * Swapping it for the shared helper would be a net LOOSENING (the shared
 * version preserves spaces, parentheses and apostrophes so that ordinary
 * document names survive a download intact), and it would silently change the
 * filenames tax-document downloads have been serving in production.
 *
 * The shared helper exists to fix sites that had NO sanitisation. It is not a
 * reason to rewrite a site whose own protection is tighter. Verified sole
 * consumer: this file (line ~162); the `exports.sanitizeFilename` below has no
 * importers elsewhere in the repo.
 */
const sanitizeFilename = (filename) => {
    if (!filename) return 'document.pdf';

    // Remove any path components and keep only the filename
    const basename = path.basename(filename);

    // Remove any remaining dangerous characters
    return basename.replace(/[^a-zA-Z0-9._-]/g, '_');
};

/**
 * Check if user has permission to access a tax document
 * @param {Object} user - Authenticated user
 * @param {Object} document - Tax document
 * @returns {boolean} True if user has access
 */
const hasDocumentAccess = (user, document) => {
    if (!user || !document) return false;

    const role = String(user.role || '').toLowerCase();

    // Issue #944: this was `user.role === 'admin'`, which excluded super_admin
    // — the same bug class as #881, where a bare equality check against
    // 'admin' silently denied the higher-privileged role across six guards.
    // ADMIN_ROLES is {admin, superadmin, super_admin}.
    if (ADMIN_ROLES.has(role)) {
        return true;
    }

    // The stakeholder reads their own K-1/1099 without needing a privileged
    // role. This branch is load-bearing — removing it would lock employees out
    // of their own tax forms — so it is asserted explicitly in the tests.
    if (document.stakeholderId && document.stakeholderId === user.userId) {
        return true;
    }

    // Same-company privileged access. Requires BOTH a determinable company on
    // the document and an exact match: per #970, a document with no companyId
    // is not "owned by nobody" and must not become readable by every caller.
    if (document.companyId
        && user.companyId
        && String(document.companyId) === String(user.companyId)
        && COMPANY_TAX_ROLES.has(role)) {
        return true;
    }

    return false;
};

/**
 * Resolve a tax document and authorize it, before any mutation.
 *
 * Issue #944: hasDocumentAccess existed and was correct in shape, but only two
 * of eight handlers called it — createTaxDocument, updateTaxDocument,
 * deleteTaxDocument and listTaxDocuments never did. A guard that exists and is
 * not called is worse than no guard, because the file reads as protected.
 *
 * Returns the document, or null after sending the response.
 *
 * Issue #1037: answers 404 — NOT 403 — on a cross-company document, with a
 * body byte-identical to a genuinely missing one. #944 left this as 403 and
 * raised the contract change separately rather than bundling it under a
 * security headline, which was the right call. Resolved now that #1037's open
 * question is answered.
 *
 * What #1037 said would settle it: whether anything branches on 403-vs-404 for
 * these endpoints. Nothing does. `tax-documents` has zero hits across the
 * opencap-frontend repo (app/, components/, lib/) and zero across this repo's
 * own packages/ and scripts/. The only tax-adjacent 403/404 branching in the
 * frontend is on /compliance/83b-status — a different endpoint on a different
 * router. So the coordination risk #1037 flagged is absent, and its own stated
 * default applies.
 *
 * Why 404 matters more here than for most record types: a 403 confirms the id
 * names a real tax document somewhere on the platform, and for this record type
 * that confirmation IS the disclosure — it reveals that a particular
 * stakeholder has a particular form for a particular year at a particular
 * company. Confirming someone received a K-1 discloses an equity relationship
 * with no response body required. These records also carry SSNs/TINs and
 * distribution amounts.
 *
 * The two cases must be INDISTINGUISHABLE, not merely both 404: a differing
 * message ("Access denied" vs "not found") would re-leak precisely what the
 * status change hides. Hence one shared response object below, rather than two
 * branches that happen to share a code and could drift apart later.
 *
 * Scoped deliberately to tax documents. securityIssuanceController (#876)
 * stays 403 — #1037 cites it as evidence 404 is not universal here, and a
 * security issuance is not a record whose mere existence is sensitive.
 */
const NOT_FOUND_RESPONSE = { message: 'Tax document not found' };

const resolveOwnedDocument = async (req, res, id) => {
    const document = await databaseAdapter.findById(MODEL_NAME, id);

    // Absent and not-yours are answered identically, on purpose (#1037).
    if (!document || !hasDocumentAccess(req.user, document)) {
        res.status(404).json(NOT_FOUND_RESPONSE);
        return null;
    }

    return document;
};

/**
 * Download a tax document by ID
 * GET /api/v1/tax-documents/:id/download
 */
exports.downloadTaxDocument = async (req, res) => {
    try {
        const { id } = req.params;

        // Validate document ID
        if (!id || id.trim() === '') {
            return res.status(400).json({ message: 'Invalid document ID' });
        }

        // Issue #1037: was an inline copy of resolveOwnedDocument's fetch plus a
        // two-branch 404/403 guard — the #984 drift shape, which is exactly why
        // the 403 survived here after #944 centralised the decision. Delegated,
        // so there is one definition of "may this caller see this document" and
        // one response for absent-or-not-yours.
        const document = await resolveOwnedDocument(req, res, id);
        if (!document) return;

        // Check if document has a file ID
        if (!document.fileId) {
            return res.status(404).json({
                message: 'Document file not available',
                status: document.status
            });
        }

        // Download file from storage
        const fileData = await fileStorageService.downloadFile(document.fileId);

        // Sanitize filename for download
        const safeFilename = sanitizeFilename(document.fileName || document.name);

        // Set response headers for file download
        const contentType = document.contentType || fileData.contentType || 'application/pdf';
        const contentLength = document.size || fileData.size || fileData.data.length;

        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
        res.setHeader('Content-Length', contentLength);

        // Send file data
        return res.status(200).send(fileData.data);

    } catch (error) {
        console.error('Tax document download error:', error);

        // Handle specific error types
        if (error.message && error.message.includes('not found')) {
            return res.status(404).json({
                message: error.message.includes('storage')
                    ? 'File not found in storage'
                    : 'Tax document not found'
            });
        }

        if (error.statusCode === 404) {
            return res.status(404).json({ message: 'File not found in storage' });
        }

        return res.status(500).json({
            message: 'Failed to download tax document'
        });
    }
};

/**
 * Get tax document metadata by ID
 * GET /api/v1/tax-documents/:id
 */
exports.getTaxDocument = async (req, res) => {
    try {
        const { id } = req.params;

        // Validate document ID
        if (!id || id.trim() === '') {
            return res.status(400).json({ message: 'Invalid document ID' });
        }

        // Issue #1037: see downloadTaxDocument — same inline duplicate, same
        // reason the 403 survived #944 here. Delegated to the shared helper.
        const document = await resolveOwnedDocument(req, res, id);
        if (!document) return;

        return res.status(200).json({ taxDocument: document });

    } catch (error) {
        console.error('Get tax document error:', error);
        return res.status(500).json({
            message: 'Failed to retrieve tax document'
        });
    }
};

/**
 * List tax documents for authenticated user
 * GET /api/v1/tax-documents
 * Query params: taxYear, type, status
 */
exports.listTaxDocuments = async (req, res) => {
    try {
        const { taxYear, type, status } = req.query;
        const userId = req.user.userId;
        const role = String(req.user.role || '').toLowerCase();

        // Build query based on user role
        const query = {};

        // Issue #944: this was `if (req.user.role !== 'admin')`, which did NOT
        // match 'super_admin' — so a super_admin fell through to an entirely
        // unfiltered query and received every company's tax documents. Same
        // bug class as #881, but here the bare equality check fails OPEN on a
        // bulk read rather than closed on a single record.
        //
        // Now: admin tiers may read platform-wide (deliberate, and the only
        // way to leave the query unscoped). A privileged company role is
        // confined to its own company. Everyone else sees only their own
        // documents.
        if (!ADMIN_ROLES.has(role)) {
            if (COMPANY_TAX_ROLES.has(role)) {
                const companyId = resolveTargetCompanyId(req);
                if (!companyId) {
                    // No resolvable company: return nothing rather than
                    // everything (#1030/#1033 absent-filter shape).
                    return res.status(200).json({ taxDocuments: [], count: 0 });
                }
                query.companyId = companyId;
            } else {
                query.stakeholderId = userId;
            }
        }

        // Apply filters
        if (taxYear) {
            query.taxYear = parseInt(taxYear, 10);
        }

        if (type) {
            query.type = type;
        }

        if (status) {
            query.status = status;
        }

        // Fetch documents
        const documents = await databaseAdapter.find(MODEL_NAME, query);

        return res.status(200).json({
            taxDocuments: documents,
            count: documents.length
        });

    } catch (error) {
        console.error('List tax documents error:', error);
        return res.status(500).json({
            message: 'Failed to retrieve tax documents'
        });
    }
};

/**
 * Create a new tax document (admin/system only)
 * POST /api/v1/tax-documents
 */
exports.createTaxDocument = async (req, res) => {
    try {
        const {
            name,
            fileName,
            type,
            taxYear,
            stakeholderId,
            fileId,
            contentType,
            size,
            dueDate,
            metadata
        } = req.body;

        // Issue #944: companyId was destructured from the body and written
        // verbatim, so a caller could create a tax document inside another
        // company — the plant vector from #942, on a record type that carries
        // SSNs/TINs and distribution amounts. Pin it server-side instead.
        const companyId = resolveTargetCompanyId(req);
        if (!companyId) {
            return res.status(403).json({ message: 'Access denied: no company scope' });
        }

        // Validate required fields. companyId is no longer client-supplied, so
        // it is resolved above rather than validated here.
        if (!name || !fileName || !type || !taxYear || !stakeholderId) {
            return res.status(400).json({
                message: 'Missing required fields: name, fileName, type, taxYear, stakeholderId'
            });
        }

        // Create document data
        const documentData = {
            name,
            fileName,
            type,
            taxYear: parseInt(taxYear, 10),
            stakeholderId,
            companyId,
            status: fileId ? 'Ready' : 'Pending',
            fileId,
            contentType: contentType || 'application/pdf',
            size,
            dueDate,
            metadata: metadata || {}
        };

        // Create document
        const document = await databaseAdapter.create(MODEL_NAME, documentData);

        return res.status(201).json({
            taxDocument: document,
            message: 'Tax document created successfully'
        });

    } catch (error) {
        console.error('Create tax document error:', error);

        if (error.name === 'ValidationError') {
            return res.status(400).json({
                message: 'Validation error',
                errors: error.message
            });
        }

        return res.status(500).json({
            message: 'Failed to create tax document'
        });
    }
};

/**
 * Update tax document metadata (admin/system only)
 * PUT /api/v1/tax-documents/:id
 */
exports.updateTaxDocument = async (req, res) => {
    try {
        const { id } = req.params;
        const updateData = req.body;

        // Validate document ID
        if (!id || id.trim() === '') {
            return res.status(400).json({ message: 'Invalid document ID' });
        }

        // Issue #944: resolve AND authorize before mutating. This handler
        // fetched the document and never called hasDocumentAccess.
        const existingDocument = await resolveOwnedDocument(req, res, id);
        if (!existingDocument) return undefined;

        // Remove fields that shouldn't be updated directly
        delete updateData._id;
        delete updateData.id;
        delete updateData.createdAt;

        // Issue #944: updateData is the raw body, so a caller could reassign
        // companyId or stakeholderId and move the document into another tenant
        // — or onto another person — which would defeat the ownership check
        // above. Only admin tiers may change tenancy.
        if (!ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase())) {
            delete updateData.companyId;
            delete updateData.stakeholderId;
        }

        // Add updated timestamp
        updateData.updatedAt = new Date().toISOString();

        // Update document
        const updatedDocument = await databaseAdapter.findByIdAndUpdate(
            MODEL_NAME,
            id,
            updateData,
            { new: true }
        );

        return res.status(200).json({
            taxDocument: updatedDocument,
            message: 'Tax document updated successfully'
        });

    } catch (error) {
        console.error('Update tax document error:', error);

        if (error.name === 'ValidationError') {
            return res.status(400).json({
                message: 'Validation error',
                errors: error.message
            });
        }

        return res.status(500).json({
            message: 'Failed to update tax document'
        });
    }
};

/**
 * Delete tax document (admin only)
 * DELETE /api/v1/tax-documents/:id
 */
exports.deleteTaxDocument = async (req, res) => {
    try {
        const { id } = req.params;

        // Validate document ID
        if (!id || id.trim() === '') {
            return res.status(400).json({ message: 'Invalid document ID' });
        }

        // Issue #944: resolve AND authorize before deleting. This handler
        // fetched the document and never called hasDocumentAccess, so any
        // caller who knew an id could destroy another company's tax record —
        // and the file in storage with it, below.
        const document = await resolveOwnedDocument(req, res, id);
        if (!document) return undefined;

        // Delete associated file from storage if exists
        if (document.fileId) {
            try {
                await fileStorageService.deleteFile(document.fileId);
            } catch (fileError) {
                console.warn('Failed to delete file from storage:', fileError.message);
                // Continue with document deletion even if file deletion fails
            }
        }

        // Delete document from database
        await databaseAdapter.findByIdAndDelete(MODEL_NAME, id);

        return res.status(200).json({
            message: 'Tax document deleted successfully'
        });

    } catch (error) {
        console.error('Delete tax document error:', error);
        return res.status(500).json({
            message: 'Failed to delete tax document'
        });
    }
};

// Export helper functions for testing
exports.sanitizeFilename = sanitizeFilename;
exports.hasDocumentAccess = hasDocumentAccess;
