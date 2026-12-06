/**
 * Document Access Controller - ZeroDB Migration
 *
 * Migrated from MongoDB/Mongoose to ZeroDB for Issue #19
 * Enhanced with comprehensive validation for Issue #249
 *
 * Provides CRUD operations for document access control with:
 * - Input validation and sanitization
 * - Security against injection attacks
 * - Clear error messages
 * - Proper error handling
 */

const zerodbService = require('../services/zerodbService');
const { v4: uuidv4 } = require('uuid');

const { resolveTargetCompanyId, assertCompanyOwnership,
  PLATFORM_ROLES,
} = require('../middleware/companyScope');
const TABLE_NAME = 'document_access';

/**
 * Flatten a single ZeroDB row to the shape the rest of the app expects.
 *
 * Issue #2230: ZeroDB stores rows as `{ row_id, row_data: {...} }` and returns
 * them that way, so the real fields (User, AccessLevel, documentName,
 * RelatedDocument, companyId, accessId) live NESTED under `row_data`. Every
 * consumer — the frontend Access Control table, the companyId tenant check, the
 * exact-id match in resolveOwnedAccess — reads those fields at the TOP level.
 * Lift them up (preserving the internal row_id) so a read returns the same flat
 * shape the create response already does (unwrapInserted, issue #2227). A row
 * that is already flat (the `{ rows: [...] }` mock shape) is returned unchanged.
 *
 * @param {Object} row - a raw row, either flat or `{ row_id, row_data }`
 * @returns {Object} the flattened row
 */
function unwrapRow(row) {
    if (row && typeof row === 'object' && row.row_data && typeof row.row_data === 'object') {
        return { ...row.row_data, row_id: row.row_id };
    }
    return row;
}

/**
 * Normalise the varied shapes zerodbService.queryTable can return into a bare
 * array of raw rows. The live response is `{ total, data: [...] }`; older/mocked
 * paths return `{ rows: [...] }` or a bare array. Reading `result.rows || result`
 * alone left the whole `{ total, data }` object in hand (not an array), which is
 * how the #2230 list read skipped its array post-filter and returned raw rows.
 *
 * @param {*} result - a zerodbService.queryTable result
 * @returns {Array} the rows (possibly still `{ row_data }`-wrapped), never null
 */
function toRowArray(result) {
    if (Array.isArray(result)) return result;
    if (result && Array.isArray(result.rows)) return result.rows;
    if (result && Array.isArray(result.data)) return result.data;
    return [];
}

// Roles with legitimate platform-wide access. Matches the set
// assertCompanyOwnership() and resolveTargetCompanyId() use.
// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const ADMIN_ROLES = PLATFORM_ROLES;

/**
 * Resolve the access grant named by :id and confirm it belongs to the caller's
 * company before any read or mutation (issue #955).
 *
 * This controller manages document access-control grants themselves, so a
 * cross-tenant write here reconfigures another company's document permissions
 * rather than merely leaking a row.
 *
 * Two separate defects are addressed by resolving through this one helper:
 *
 *   1. No ownership check. Every route is gated by
 *      hasRole(['super_admin','admin','founder','manager','service_provider']),
 *      which only proves the caller holds one of those roles at SOME company;
 *      nothing compared the grant's companyId to the caller's.
 *
 *   2. The lookup key never existed. createDocumentAccess writes `accessId`
 *      (`access_<uuid>`), but every read/update/delete filtered on `id`, a
 *      field nothing ever writes — so these operations matched zero rows for
 *      every caller. Same class as #961/#963/#964. Both `accessId` and the
 *      ZeroDB-internal `row_id` are now accepted, since a client may legitimately
 *      hold either.
 *
 * Returns the grant when access is allowed, or null once a 404/403 has been
 * sent — callers must bail out immediately on null.
 *
 * @param {Object} req - Express request (reads req.params.id)
 * @param {Object} res - Express response
 * @returns {Promise<Object|null>} The authorized grant, or null if refused
 */
const resolveOwnedAccess = async (req, res) => {
    const { id } = req.params;

    // A falsy id must never reach a ZeroDB filter: an undefined filter value is
    // treated as "match everything", which is how #818 became a data-loss
    // incident. Refuse before querying.
    if (!id) {
        res.status(400).json({ success: false, error: 'Document access id is required' });
        return null;
    }

    let access = null;
    for (const field of ['accessId', 'row_id']) {
        const result = await zerodbService.queryTable(TABLE_NAME, {
            filter: { [field]: id },
            limit: 1
        });
        // Tolerate a missing or non-array payload rather than throwing a 500 —
        // ZeroDB answers an unknown table with [] and a dropped response with
        // undefined, and neither means "server error".
        //
        // Issue #2230: flatten the candidate before inspecting it. The live row
        // is `{ row_id, row_data: {...} }`, so `accessId` is nested and the
        // internal `row_id` is at the top level; the exact-id match below and
        // the downstream companyId ownership check both read these fields at the
        // top level, and would otherwise miss the match (404) on the real shape.
        const candidate = unwrapRow(toRowArray(result)[0]) || null;
        // ZeroDB substring-matches string fields, so require exact equality
        // before trusting the hit — a prefix of a real id must not resolve a
        // different grant, which on the delete path would destroy the wrong row.
        if (candidate && candidate[field] === id) {
            access = candidate;
            break;
        }
    }

    if (!access) {
        res.status(404).json({ success: false, error: 'Document access not found' });
        return null;
    }

    if (!assertCompanyOwnership(req, res, access)) {
        return null;
    }

    return access;
};

/**
 * Create a new document access entry
 *
 * Validation is handled by middleware: validateDocumentAccessCreation
 * This ensures User, RelatedDocument, and AccessLevel are valid before reaching this controller
 */
exports.createDocumentAccess = async (req, res) => {
    try {
        // Generate unique accessId if not provided
        const accessId = req.body.accessId || `access_${uuidv4()}`;

        // The JWT already won over req.body.companyId, but a caller with no
        // company scope of their own could still inject one and create an
        // access grant under another tenant. resolveTargetCompanyId honours a
        // body override only for admin/super_admin (issue #955, #795 shape).
        req.body.companyId = resolveTargetCompanyId(req);
        const accessData = {
            ...req.body,
            accessId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        // Insert into ZeroDB.
        //
        // Issue #2226: this controller writes through zerodbService.insertRow
        // directly instead of a ZeroDBModel, so it never inherited the model's
        // ensure-table-and-retry recovery (models/base/ZeroDBModel.js create()).
        // On a project where the `document_access` table has not been created,
        // the raw row POST returns a 404, which is exactly what production hit:
        // POST /api/v1/document-access -> "Request failed with status code 404".
        // Create the table and retry once, mirroring the model's behaviour, so
        // the first write to a fresh project self-heals instead of failing.
        const result = await insertWithTableEnsure(accessData);
        const savedAccess = unwrapInserted(result);

        res.status(201).json({
            success: true,
            data: savedAccess,
            message: 'Document access created successfully'
        });
    } catch (error) {
        // Log the full error, including any upstream HTTP status/body, so the
        // real cause is visible to operators rather than hidden behind a
        // generic client-facing message (issue #2226).
        console.error('Error creating document access:', {
            message: error.message,
            status: error.response?.status,
            data: error.response?.data
        });

        // A unique-constraint violation IS a client problem — the grant already
        // exists — so keep the specific 409 mapping.
        if (error.message && error.message.includes('unique')) {
            return res.status(409).json({
                success: false,
                error: 'Document access already exists for this user and document'
            });
        }

        // Issue #2226: anything else reaching here is an unexpected store-side
        // failure (a ZeroDB 404/500, a timeout, a dropped connection). It is NOT
        // a 400 Bad Request — the request already passed validation middleware.
        // Returning the raw axios "Request failed with status code 404" as a 400
        // both mislabels the failure and leaks an opaque message. Surface a 500
        // so clients can retry and monitoring is alerted; the underlying error
        // is in the server log above, not echoed to the client.
        res.status(500).json({
            success: false,
            error: 'Failed to create document access'
        });
    }
};

/**
 * Insert an access grant, creating the backing table and retrying once if the
 * store reports the table does not exist (issue #2226).
 *
 * This is the same recovery models/base/ZeroDBModel.js performs in its create()
 * method; it is reproduced here because this controller intentionally writes
 * through zerodbService directly rather than through a model. A 404 (table
 * missing) or 500 from the first insert triggers createTable + one retry; any
 * error from the retry (or a non-table error) propagates to the caller's catch.
 *
 * @param {Object} accessData - The row to insert
 * @returns {Promise<Object>} The raw zerodbService.insertRow result
 */
async function insertWithTableEnsure(accessData) {
    try {
        return await zerodbService.insertRow(TABLE_NAME, accessData);
    } catch (error) {
        const status = error.response?.status;
        const tableMissing = status === 404 || status === 500
            || (error.message && (error.message.includes('404')
                || error.message.includes('not found')));
        if (!tableMissing) {
            throw error;
        }
        // Table does not exist yet — create it and retry the insert once.
        await zerodbService.createTable(TABLE_NAME, { fields: {} });
        return zerodbService.insertRow(TABLE_NAME, accessData);
    }
}

/**
 * Normalise the varied shapes zerodbService.insertRow can return
 * ({ rows: [...] }, { data: [...] }, or a bare row) into the saved access row.
 * @param {Object} result - zerodbService.insertRow result
 * @returns {Object} The inserted access grant
 */
function unwrapInserted(result) {
    if (!result) return result;
    if (Array.isArray(result.rows)) return result.rows[0];
    if (Array.isArray(result.data)) {
        // ZeroDB rows are { row_id, row_data }; expose the stored fields.
        return unwrapRow(result.data[0]);
    }
    return result;
}

/**
 * Get all document access entries
 */
exports.getDocumentAccesses = async (req, res) => {
    try {
        const companyId = resolveTargetCompanyId(req);

        // Issue #955: `if (companyId) filter.companyId = ...` left the filter
        // as {} whenever the company could not be resolved, which is an
        // unconstrained read of every tenant's access grants — the #834 /
        // #845 / #875 falsy-fallback shape. A falsy company must mean "return
        // nothing", never "return everything". Admins are exempt:
        // resolveTargetCompanyId returns null for an admin with no company and
        // platform-wide access is legitimate for them.
        const isAdmin = ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());
        if (!companyId && !isAdmin) {
            return res.status(200).json([]);
        }

        const filter = {};
        if (companyId) filter.companyId = companyId;

        const result = await zerodbService.queryTable(TABLE_NAME, { filter });

        // Issue #2230: the live response is `{ total, data: [...] }` and each row
        // is `{ row_id, row_data: {...} }`. Normalise to an array first, then
        // flatten every row so its fields (User, AccessLevel, documentName,
        // RelatedDocument, companyId) sit at the top level — the shape the
        // frontend Access Control table reads, and the shape the tenant filter
        // below needs. Previously `result.rows || result` left the whole
        // `{ total, data }` object in hand, so the array branch was skipped and
        // raw, nested rows were returned (every column rendered "—").
        const rows = toRowArray(result).map(unwrapRow);

        // ZeroDB substring-matches string fields, so a company whose id is a
        // prefix of another's could pull in the neighbour's rows. Pin to exact
        // matches after the query on the now-flattened companyId (the #897
        // post-filter lesson).
        const accesses = companyId
            ? rows.filter((r) => r && r.companyId === companyId)
            : rows;

        res.status(200).json(accesses);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};

/**
 * Get document access by ID
 */
exports.getDocumentAccessById = async (req, res) => {
    try {
        const access = await resolveOwnedAccess(req, res);
        if (!access) return;

        res.status(200).json(access);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};

/**
 * Update document access by ID
 *
 * Validation is handled by middleware: validateDocumentAccessUpdate
 * This ensures only valid fields are updated and immutable fields are protected
 */
exports.updateDocumentAccess = async (req, res) => {
    try {
        // Issue #955: authorize BEFORE the write. The previous code updated
        // first and only then looked for the row, so a cross-tenant write had
        // already landed by the time anything was checked — and because the
        // filter used a field that is never written, the write silently matched
        // nothing while the handler still answered 200.
        const existing = await resolveOwnedAccess(req, res);
        if (!existing) return;

        const updateData = {
            ...req.body,
            updatedAt: new Date().toISOString()
        };
        // Neither the tenant nor the record's own identity is client-assignable:
        // allowing companyId through would let a caller move a grant into or
        // out of their own company.
        delete updateData.companyId;
        delete updateData.accessId;

        // Filter on the field the row actually carries, pinned to the grant
        // just authorized rather than to raw user input.
        await zerodbService.updateRows(TABLE_NAME, {
            filter: { accessId: existing.accessId },
            update: { $set: updateData }
        });

        // Fetch the updated document access
        const result = await zerodbService.queryTable(TABLE_NAME, {
            filter: { accessId: existing.accessId },
            limit: 1
        });

        // Issue #2230: normalise the live `{ total, data: [...] }` response and
        // flatten each `{ row_id, row_data }` row, so the match below reads the
        // top-level accessId and the response returns flat fields (the same
        // shape the frontend and the create response use). The previous
        // `result.rows || result` left a non-array object here, so the re-fetch
        // matched nothing and a successful update answered 404.
        const accesses = toRowArray(result).map(unwrapRow);
        const access = accesses.find(
            (r) => r && r.accessId === existing.accessId
        );

        if (!access) {
            return res.status(404).json({
                success: false,
                error: 'Document access not found'
            });
        }

        res.status(200).json({
            success: true,
            data: access,
            message: 'Document access updated successfully'
        });
    } catch (error) {
        console.error('Error updating document access:', error);

        res.status(400).json({
            success: false,
            error: error.message || 'Failed to update document access'
        });
    }
};

/**
 * Delete document access by ID
 */
exports.deleteDocumentAccess = async (req, res) => {
    try {
        // Issue #955: resolve and authorize first. Revoking another company's
        // document access grant is a denial-of-access attack on that tenant,
        // not just a data leak.
        const existing = await resolveOwnedAccess(req, res);
        if (!existing) return;

        // Delete by the field the row actually carries, pinned to the grant
        // just authorized.
        await zerodbService.deleteRows(TABLE_NAME, {
            filter: { accessId: existing.accessId }
        });

        res.status(200).json({ message: 'Document access deleted' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};
