/**
 * DataRoom Controller
 * Issue #194: Build Data Room Backend Infrastructure
 */

const DataRoom = require('../models/DataRoom');
const zerodbService = require('../services/zerodbService');
const {
  resolveTargetCompanyId,
  PLATFORM_ROLES,
  isPlatformRole,
  isCompanyScopeSatisfied,
  // Issue #1876: reads a row's tenancy under the full #970 alias list. Needed
  // because data_rooms store theirs as `ownerCompany` while documents rows
  // write `companyId`, so the hydration below compares two tables that spell
  // the same thing differently.
  resourceCompanyId,
} = require('../middleware/companyScope');
// Issue #2229: emit audit-trail activity records on mutations. Never throws.
const { logActivityFromReq } = require('../services/activityLogService');

exports.createDataRoom = async (req, res) => {
  try {
    const { name, description, accessSettings, metadata, settings } = req.body;
    if (!name) return res.status(400).json({ message: 'Data room name is required' });
    // Support both frontend (companyId, settings) and backend (ownerCompany, accessSettings) formats
    // Issue #1126: companyId came from the BODY and was consulted first, then
    // persisted as `ownerCompany` — so a caller could create a data room owned
    // by another company. A plant vector, not a read leak, and ownerCompany is
    // the #970 alias that left 19 real spacetime-industries rooms exposed, so a
    // planted room inherits that company's member access rules.
    const targetCompanyId = resolveTargetCompanyId(req);
    if (!targetCompanyId) {
      return res.status(403).json({ message: 'Access denied: no company scope' });
    }
    const roomAccessSettings = accessSettings || {
      downloadEnabled: settings?.allowDownload !== false,
      watermarkEnabled: settings?.watermarkDocuments || false,
      requireNDA: settings?.requireAuthentication || false
    };

    const createData = {
      name,
      description: description || '',
      ownerCompany: targetCompanyId,
      createdBy: req.user?.userId,
      accessSettings: roomAccessSettings,
      metadata: metadata || {}
    };

    console.log('Creating data room with data:', JSON.stringify(createData, null, 2));

    const dataRoom = await DataRoom.create(createData);

    console.log('Data room created:', JSON.stringify(dataRoom, null, 2));

    // Ensure dataRoomId is present
    if (!dataRoom || !dataRoom.dataRoomId) {
      console.error('Data room created but missing dataRoomId:', dataRoom);
      // Try to use the _id or row_id as fallback
      if (dataRoom && (dataRoom._id || dataRoom.row_id)) {
        dataRoom.dataRoomId = dataRoom._id || dataRoom.row_id;
      }
    }

    try { await DataRoom.logActivity(dataRoom.dataRoomId, { action: 'data_room_created', userId: req.user?.userId, details: { name } }); } catch (e) {
      console.error('Failed to log activity:', e.message);
    }
    // Issue #2229: also record on the global activity audit trail.
    await logActivityFromReq(req, {
      activityType: 'DataRoomUpdate',
      changesMade: `Created data room ${name}`,
      relatedObjects: dataRoom.dataRoomId ? [dataRoom.dataRoomId] : [],
    });
    res.status(201).json(transformDataRoom(dataRoom));
  } catch (error) {
    console.error('Failed to create data room:', error);
    res.status(500).json({ message: error.message });
  }
};

exports.getDataRooms = async (req, res) => {
  try {
    const { page = 1, limit = 100, status, search } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    // Honour a `companyId` query override only for admin/super_admin; all other
    // callers are pinned to their JWT companyId so the param can't be used to
    // list another tenant's data rooms.
    const targetCompanyId = resolveTargetCompanyId(req);
    // A caller with no company scope must match nothing. Passing null through
    // became `find({ ownerCompany: null })`, which matched every data room
    // whose own ownerCompany was also unset — real customer rooms, returned to
    // any self-registered account with no company (#848).
    if (!targetCompanyId) return res.status(200).json([]);
    let dataRooms = await DataRoom.findByCompany(targetCompanyId, { skip, limit: parseInt(limit), sort: { createdAt: -1 } });
    // Filter by status if provided, otherwise exclude soft-deleted data rooms
    if (status) dataRooms = dataRooms.filter(dr => dr.status === status);
    else dataRooms = dataRooms.filter(dr => dr.status !== 'deleted');
    if (search) { const searchLower = search.toLowerCase(); dataRooms = dataRooms.filter(dr => dr.name.toLowerCase().includes(searchLower) || dr.description?.toLowerCase().includes(searchLower)); }
    // Transform to frontend format
    const transformedRooms = dataRooms.map(transformDataRoom);
    res.status(200).json(transformedRooms);
  } catch (error) { res.status(500).json({ message: error.message }); }
};

/**
 * Issue #2008: shape a STORED document reference without inventing the fields
 * it does not carry.
 *
 * This read used to be:
 *
 *   documentType: doc.documentType || 'unknown',
 *   fileSize:     doc.fileSize     || 0,
 *   contentType:  doc.contentType  || 'application/octet-stream',
 *   accessCount:  doc.accessCount  || 0,
 *
 * while the ONLY writer — `models/DataRoom.addDocument` — stores three keys:
 *
 *   { documentId, addedBy, addedAt: new Date().toISOString() }
 *
 * `removeDocument` only filters; nothing else ever touches the array. So six of
 * the nine keys this shaper read were never written, and the `||` defaults
 * turned "no such field" into a confident wrong answer on every document in
 * every data room: 0 bytes, type "unknown", application/octet-stream,
 * 0 accesses.
 *
 * `fileSize: 0` and `accessCount: 0` are the damaging two, because 0 is a
 * LEGITIMATE value — a user reading "0 accesses" cannot tell it from a document
 * nobody has opened, and a room showing every file at 0 bytes reads as a broken
 * upload rather than as absent metadata. That is the #1873/#1869/#1906 class: a
 * field no schema declares, which `|| 0` renders as a confident zero.
 *
 * `accessCount`/`lastAccessedAt` are the sharpest case. Grep across
 * controllers/ services/ models/ routes/ utils/ middleware/ finds ONE
 * occurrence of each — this read. Nothing in this repo records data-room
 * document access at all, so they were not unfilled fields but fields that do
 * not exist, and no amount of hydration could supply them.
 *
 * Presence, not truthiness. `'fileSize' in doc` rather than `doc.fileSize ||`,
 * so a genuinely empty file still reports `fileSize: 0`. Using truthiness here
 * would omit a real zero, which is the mirror image of the bug being fixed.
 *
 * NOT done here, deliberately: hydrating these from the `documents` table. The
 * sibling `getDataRoomDocuments` already does that correctly INCLUDING #1876's
 * per-row tenancy scoping (`isCompanyScopeSatisfied`, deny on undeterminable),
 * and reusing that one implementation rather than writing a second is #984's
 * rule. But `getDataRooms` is a LIST endpoint, so hydration there is an N+1
 * unless the lookup is shared across the page — a contract question about what
 * a data-room list should cost, filed as #2008's option 2. Omitting is correct
 * and honest either way, and this shaper passes through any value that IS
 * present, so hydration can land later without touching it.
 */
const shapeDocumentRef = (doc) => {
  const shaped = {
    _id: doc.documentId,
    documentId: doc.documentId,
    // The id is a truthful stand-in for a name we never stored — unlike a
    // fabricated size — so this fallback stays.
    documentName: doc.documentName || doc.documentId,
    uploadedBy: doc.addedBy,
    uploadedAt: doc.addedAt
  };

  for (const field of ['documentType', 'fileSize', 'contentType', 'accessCount', 'lastAccessedAt']) {
    if (field in doc && doc[field] !== undefined && doc[field] !== null) {
      shaped[field] = doc[field];
    }
  }

  return shaped;
};

// Helper to transform backend data room to frontend format
function transformDataRoom(room) {
  return {
    _id: room.dataRoomId,
    dataRoomId: room.dataRoomId,
    name: room.name,
    description: room.description || '',
    companyId: room.ownerCompany,
    createdBy: room.createdBy,
    status: room.status,
    documents: (room.documents || []).map(doc => shapeDocumentRef(doc)),
    members: (room.permissions || []).map(perm => ({
      userId: perm.userId,
      email: perm.email || '',
      role: perm.level === 'admin' ? 'admin' : perm.level === 'upload' ? 'contributor' : 'viewer',
      permissions: {
        canView: ['view', 'download', 'upload', 'admin'].includes(perm.level),
        canDownload: ['download', 'upload', 'admin'].includes(perm.level),
        canUpload: ['upload', 'admin'].includes(perm.level),
        canDelete: perm.level === 'admin',
        canShare: perm.level === 'admin'
      },
      addedAt: perm.grantedAt,
      addedBy: perm.grantedBy
    })),
    settings: {
      allowDownload: room.accessSettings?.downloadEnabled !== false,
      watermarkDocuments: room.accessSettings?.watermarkEnabled || false,
      requireAuthentication: room.accessSettings?.requireNDA || false,
      expiresAt: room.accessSettings?.externalAccess?.expiresAt,
      maxDownloads: room.accessSettings?.externalAccess?.maxViews
    },
    externalLink: room.accessSettings?.externalAccess?.enabled ? {
      url: room.accessSettings.externalAccess.accessUrl,
      token: room.accessSettings.externalAccess.accessToken,
      expiresAt: room.accessSettings.externalAccess.expiresAt,
      requirePassword: false
    } : undefined,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt
  };
}

exports.getDataRoomStats = async (req, res) => {
  try {
    // Honour a `companyId` query override only for admin/super_admin; all other
    // callers are pinned to their JWT companyId so the param can't be used to
    // read another tenant's data room stats.
    const targetCompanyId = resolveTargetCompanyId(req);
    // No company scope means no stats — a null here matched every data room
    // with an unset ownerCompany (#848).
    if (!targetCompanyId) {
      return res.status(200).json({
        totalRooms: 0, activeRooms: 0, archivedRooms: 0,
        totalDocuments: 0, totalMembers: 0, recentActivity: []
      });
    }

    // Get all data rooms for this company
    const allRooms = await DataRoom.findByCompany(targetCompanyId, { limit: 1000 });

    // Calculate stats
    const activeRooms = allRooms.filter(r => r.status === 'active');
    const archivedRooms = allRooms.filter(r => r.status === 'archived');

    // Count total documents across all rooms
    const totalDocuments = allRooms.reduce((sum, room) => sum + (room.documents?.length || 0), 0);

    // Count unique members (permissions) across all rooms
    const allMemberIds = new Set();
    allRooms.forEach(room => {
      (room.permissions || []).forEach(perm => {
        if (perm.userId) allMemberIds.add(perm.userId);
      });
    });

    // Count recent activity (last 7 days)
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    let recentActivity = 0;
    allRooms.forEach(room => {
      (room.activityLog || []).forEach(activity => {
        if (new Date(activity.timestamp) > sevenDaysAgo) {
          recentActivity++;
        }
      });
    });

    res.status(200).json({
      totalRooms: allRooms.length,
      activeRooms: activeRooms.length,
      archivedRooms: archivedRooms.length,
      totalDocuments,
      totalMembers: allMemberIds.size,
      recentActivity
    });
  } catch (error) {
    console.error('Failed to get data room stats:', error);
    res.status(500).json({ message: error.message });
  }
};

// Shared view-access rule for a single data room: an explicit 'view'
// permission, membership of the owning company, or a PLATFORM role.
//
// Issue #1007/#1008: the last clause was
// `role === 'admin' || role === 'super_admin'`, which let a plain admin at any
// company view any data room. `admin` is a per-company role in this product —
// rbacMiddleware reserves `platform:manage_tenants` to super_admin — so only
// platform roles may cross company boundaries.
//
// Note the company comparison above reads `ownerCompany`, not `companyId`.
// That is the field #970 had to add to the alias list: data_rooms carry their
// tenancy under it, and 19 real spacetime-industries rooms were readable by
// everyone because the old rule did not know that.
// Issue #1130: exported so the inline POST /:id/chat route in
// routes/v1/dataRoomRoutes.js can apply the SAME rule rather than growing a
// second copy. Three handlers in this file already use it; a chat endpoint that
// re-implemented "may this caller see this room" would be two rules over one
// resource, which is the bug class that produced ten of this sweep's findings.
//
// Note this is deliberately richer than a bare company comparison: it honours
// per-room ACLs via DataRoom.hasPermission, which is how an external
// counterparty legitimately reaches a room they do not own. The other agent
// kept that ACL/platform-role distinction separate in #1081 for the same
// reason, and collapsing it into isCompanyScopeSatisfied would silently revoke
// every invited reviewer's access.
const canViewDataRoom = (dataRoom, user) => {
  if (DataRoom.hasPermission(dataRoom, user?.userId, 'view')) return true;
  if (dataRoom.ownerCompany === user?.companyId) return true;
  return PLATFORM_ROLES.has(String(user?.role || '').toLowerCase());
};

exports.canViewDataRoom = canViewDataRoom;

exports.getDataRoomById = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    if (!canViewDataRoom(dataRoom, req.user)) return res.status(403).json({ message: 'Access denied' });
    res.status(200).json(transformDataRoom(dataRoom));
  } catch (error) { res.status(500).json({ message: error.message }); }
};

/**
 * Issue #1876: fields that must never leave a documents row through a LIST
 * projection, even for the caller's own document.
 *
 * `fileContentBase64` is the file itself. `controllers/documentController.js`
 * writes it at `:212` (`fileMetadata.fileContentBase64 = fileBuffer.toString('base64')`)
 * — on this product a document record IS the storage — and that controller
 * already strips it from its own single-document response at `:1991`
 * (`delete responseDoc.fileContentBase64;`). So stripping is the established
 * house rule and this hydration path was the exception, not the precedent.
 *
 * Defence in depth, deliberately independent of the tenancy fix below. A list
 * endpoint has no business returning file bytes at all, so this holds even if
 * the scoping is later refactored or regressed. #1764 flagged the same field
 * being broadcast over websockets; that one was filed as a landmine only
 * because the websocket server never starts. This route is live and mounted.
 */
const DOCUMENT_CONTENT_FIELDS = Object.freeze([
  'fileContentBase64',
  'content',
  'fileBuffer',
  'fileData',
]);

const stripDocumentContent = (doc) => {
  const safe = { ...doc };
  for (const field of DOCUMENT_CONTENT_FIELDS) delete safe[field];
  return safe;
};

/**
 * GET /data-rooms/:id/documents
 * Returns the room's documents as a bare array (the shape the data rooms UI
 * consumes). The room record stores only documentId references, so each one is
 * hydrated from the documents table to get the name/type the UI displays.
 * A reference whose document no longer exists is returned in its stored form
 * rather than dropped, so the room still accounts for it.
 *
 * ## Issue #1876: this hydration was a live cross-tenant file-content leak
 *
 * Reproduced end to end. The room was authorized; the DOCUMENTS it hydrated
 * were not, and the query that fetched them was unscoped:
 *
 *     queryTable('documents', { limit: 1000 })   // the WHOLE table
 *     ...
 *     byId.get(ref.documentId)                   // trusted because the ROOM passed
 *     return { ...doc, ... }                     // spread the whole row
 *
 * So a `documentId` stored on the room — and `addDocument` validated none, see
 * the #1876 note there — hydrated to another tenant's row and published its
 * filename, its `companyId`, and its `fileContentBase64`.
 *
 * WHY THREE SEPARATE FIXES, not one. The leak needs all three faults, so any
 * one of them left in place is sufficient to reopen it, and each can mask the
 * others in testing:
 *
 *   1. the query was unscoped, so foreign rows entered the map at all;
 *   2. nothing checked the hydrated row's tenancy, only the room's;
 *   3. the projection spread the entire row, content fields included.
 *
 * WHY THE COMPOSITION HID FROM BOTH SWEEPS THAT SHOULD HAVE FOUND IT. Each
 * half is defensible alone — storing a reference the user named is fine IF it
 * is validated, and one query instead of N is fine IF it is scoped. #1852's
 * detector looks for unguarded body ids on WRITE handlers and would not read
 * this; a scope sweep on this handler sees `canViewDataRoom` directly above
 * the hydration and calls it guarded. This controller had already been
 * hardened three times (#1081/#1090, #1126/#1135, #1130/#1186) and all three
 * were about authorizing the ROOM.
 *
 * THE OVER-DENIAL RISK IS THE REAL HAZARD OF THIS FIX, and it is larger than
 * the bug. If the tenancy comparison is wrong in the strict direction, every
 * data room in the product renders as a list of raw uuids — #1688's own first
 * revision shipped that class of mistake, and #1764 is a standing example of a
 * fail-closed resolver that denied everyone. So a foreign or unresolvable
 * reference falls through to the SAME "stored form" branch that already
 * existed for dangling references: the room keeps accounting for it, and the
 * caller cannot tell "not yours" from "no longer exists" — which is also what
 * stops this being an oracle for which documentIds exist elsewhere.
 */
exports.getDataRoomDocuments = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    if (!canViewDataRoom(dataRoom, req.user)) return res.status(403).json({ message: 'Access denied' });

    const refs = dataRoom.documents || [];
    if (refs.length === 0) return res.status(200).json([]);

    // Issue #1876 fix 1+2: the room's OWN company is what a hydrated document
    // must belong to — not the caller's. `canViewDataRoom` above admits a
    // platform role and an explicitly-permissioned external user, neither of
    // whose `companyId` is the room's, so comparing against the caller would
    // both over-deny those and under-deny a platform caller. Read through
    // `resourceCompanyId` so the `ownerCompany` spelling this table actually
    // uses is resolved via the #970 alias list rather than assumed — the same
    // assumption that left 19 real spacetime-industries rooms readable at
    // `:460`.
    const roomCompanyId = resourceCompanyId(dataRoom);

    // One query, then match in JS. ZeroDB has no $in operator, and this avoids
    // N round trips per room expansion.
    //
    // The filter is passed but NOT relied on: ZeroDB cannot filter inside
    // `row_data`, so a server-side `companyId` filter matches nothing and
    // would silently return an empty map (measured on this codebase in
    // #1863). Hence the per-row check below is the actual boundary, and the
    // filter is left off rather than pretending to be the guard.
    const byId = new Map();
    try {
      const result = await zerodbService.queryTable('documents', { limit: 1000 });
      for (const row of (result?.data || result?.rows || [])) {
        const data = row.row_data || row;
        const rowId = row.row_id;
        // Issue #1876: a row from another tenant never enters the map, so no
        // later lookup can resolve it however the reference was obtained.
        // Undeterminable tenancy is excluded too (#970's deny rule): a row
        // with no company under any alias cannot be shown to belong here.
        if (!roomCompanyId || !isCompanyScopeSatisfied(data, { companyId: roomCompanyId })) continue;
        const safe = stripDocumentContent(data);
        // A document is addressable by its stored id or by its ZeroDB row_id.
        if (data.id) byId.set(data.id, { ...safe, id: data.id, _id: data.id, row_id: rowId });
        if (rowId) byId.set(rowId, { ...safe, id: rowId, _id: rowId, row_id: rowId });
      }
    } catch (e) {
      // Hydration is best-effort — fall back to the stored references below.
      console.error('Failed to hydrate data room documents:', e.message);
    }

    const documents = refs.map((ref) => {
      const base = {
        id: ref.documentId,
        _id: ref.documentId,
        documentId: ref.documentId,
        addedBy: ref.addedBy,
        addedAt: ref.addedAt
      };
      const doc = byId.get(ref.documentId);
      // A reference that no longer resolves — or that resolves to another
      // company and so never entered the map (#1876) — is still returned in
      // its stored form, so the room accounts for it instead of silently
      // dropping it, and the two cases are indistinguishable to the caller.
      if (!doc) return { ...base, name: ref.documentName || ref.documentId };
      // Document rows are not uniform: generated documents carry `title` +
      // `fileName` and no `name` at all, while uploads carry `name`. Fall
      // through every real label before giving up and showing the raw id.
      //
      // Issue #1876 fix 3: stripped again here rather than trusting the map.
      // The spread is what published the bytes, and a future edit that adds
      // another source into this object should not be able to reintroduce
      // them.
      return stripDocumentContent({
        ...doc,
        ...base,
        name: doc.name || doc.title || doc.documentName || doc.fileName
          || doc.originalFilename || ref.documentName || ref.documentId
      });
    });

    res.status(200).json(documents);
  } catch (error) { res.status(500).json({ message: error.message }); }
};

/**
 * GET /data-rooms/:id/investors
 * Returns the room's invited investors as a bare array. These are stored as the
 * room's permission entries; the UI reads `email` and `accessLevel`.
 */
exports.getDataRoomInvestors = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    if (!canViewDataRoom(dataRoom, req.user)) return res.status(403).json({ message: 'Access denied' });

    const investors = (dataRoom.permissions || []).map((perm) => ({
      id: perm.userId || perm.email,
      userId: perm.userId,
      email: perm.email || '',
      accessLevel: perm.level || 'view',
      invitedAt: perm.grantedAt,
      invitedBy: perm.grantedBy,
      expiresAt: perm.expiresAt
    }));

    res.status(200).json(investors);
  } catch (error) { res.status(500).json({ message: error.message }); }
};

/**
 * POST /data-rooms/:id/invite
 * Invites an investor to the room by granting them a permission entry.
 * Returns the created investor in the same shape getDataRoomInvestors uses, so
 * the UI can append the response directly to its list.
 */
exports.inviteInvestor = async (req, res) => {
  try {
    const { email, accessLevel = 'view' } = req.body;
    if (!email) return res.status(400).json({ message: 'email is required' });
    if (!DataRoom.permissionLevels.includes(accessLevel)) {
      return res.status(400).json({ message: `Invalid access level. Use: ${DataRoom.permissionLevels.join(', ')}` });
    }

    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    // Issue #1007/#1008: a plain admin at any company could previously claim
    // data-room admin permission here. Only platform roles may cross.
    const isAdminRole = PLATFORM_ROLES.has(String(req.user?.role || '').toLowerCase());
    if (!DataRoom.hasPermission(dataRoom, req.user?.userId, 'admin') && !isAdminRole) {
      return res.status(403).json({ message: 'Admin permission required' });
    }

    await DataRoom.addPermission(req.params.id, { email, level: accessLevel }, req.user?.userId);
    try {
      await DataRoom.logActivity(req.params.id, { action: 'investor_invited', userId: req.user?.userId, details: { email, accessLevel } });
    } catch (e) { /* activity logging is best-effort */ }

    res.status(201).json({ id: email, email, accessLevel, invitedBy: req.user?.userId });
  } catch (error) { res.status(500).json({ message: error.message }); }
};

exports.updateDataRoom = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    if (!DataRoom.hasPermission(dataRoom, req.user?.userId, 'admin') && !isPlatformRole(req.user?.role)) return res.status(403).json({ message: 'Admin permission required' });
    const updateData = {};
    if (req.body.name !== undefined) updateData.name = req.body.name;
    if (req.body.description !== undefined) updateData.description = req.body.description;
    if (req.body.accessSettings !== undefined) updateData.accessSettings = { ...dataRoom.accessSettings, ...req.body.accessSettings };
    if (req.body.settings !== undefined) {
      // Handle frontend settings format
      updateData.accessSettings = {
        ...dataRoom.accessSettings,
        downloadEnabled: req.body.settings.allowDownload !== false,
        watermarkEnabled: req.body.settings.watermarkDocuments || false,
        requireNDA: req.body.settings.requireAuthentication || false
      };
    }
    if (req.body.metadata !== undefined) updateData.metadata = { ...dataRoom.metadata, ...req.body.metadata };
    if (req.body.status !== undefined && DataRoom.dataRoomStatuses.includes(req.body.status)) updateData.status = req.body.status;
    await DataRoom.updateOne({ dataRoomId: req.params.id }, { $set: updateData });
    try { await DataRoom.logActivity(req.params.id, { action: 'data_room_updated', userId: req.user?.userId, details: { updatedFields: Object.keys(updateData) } }); } catch (e) {}
    const updatedRoom = await DataRoom.findByDataRoomId(req.params.id);
    // Issue #2229: record on the global activity audit trail.
    await logActivityFromReq(req, {
      activityType: 'DataRoomUpdate',
      changesMade: `Updated data room ${updatedRoom?.name || dataRoom.name || req.params.id}`,
      relatedObjects: [req.params.id],
    });
    res.status(200).json(transformDataRoom(updatedRoom));
  } catch (error) { res.status(500).json({ message: error.message }); }
};

exports.deleteDataRoom = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    if (!DataRoom.hasPermission(dataRoom, req.user?.userId, 'admin') && !isPlatformRole(req.user?.role)) return res.status(403).json({ message: 'Admin permission required' });
    await DataRoom.softDelete(req.params.id);
    // Issue #2229: record on the global activity audit trail.
    await logActivityFromReq(req, {
      activityType: 'DataRoomUpdate',
      changesMade: `Deleted data room ${dataRoom.name || req.params.id}`,
      relatedObjects: [req.params.id],
    });
    res.status(200).json({ message: 'Data room deleted successfully' });
  } catch (error) { res.status(500).json({ message: error.message }); }
};

/**
 * Issue #1876 — resolve the caller-supplied `documentId` and require it to
 * belong to the ROOM's company before it is stored as one of the room's
 * documents.
 *
 * This is the WRITE half of #1876. It is not what closed the disclosure — the
 * hydration fix in `getDataRoomDocuments` did that, and a scoped reader is
 * safe even against references already stored. This stops new unreconcilable
 * references accumulating, which is #1852's actual finding: a compliance or
 * sharing record citing a document that may not exist or may belong to someone
 * else, with nothing reconciling it (#1026/#1533/#1064 are three live examples
 * of the class). Fixing only the reader would be the #1763/#1748 shape.
 *
 * RESOLUTION, NOT `findByDocumentId`. The live documents API writes the
 * generated id under `id`/`_id` and never under a `documentId` key
 * (`documentController.js:229-243`), and hands clients `id = row_id ||
 * row_data.id`. So `Document.findByDocumentId` matches nothing a real upload
 * created, and a guard built on it would refuse every legitimate request
 * fail-closed — which reads as a working control. Same resolution order as
 * #1861/#1798 therefore: `id`, `row_id`, `_id`, with the legacy
 * `documentId` lookup LAST rather than dropped so a row that does carry one
 * still resolves.
 *
 * Compared against the ROOM's company, not the caller's, matching the
 * hydration above: `hasPermission` admits an explicitly-permissioned external
 * user and `isPlatformRole` admits a platform caller, neither of whose
 * companyId is the room's. Called with only a companyId and no role, so
 * `isCompanyScopeSatisfied` does not short-circuit on a platform role — a
 * super_admin adding a document still needs it to belong to the room's
 * company, or the room is simply inconsistent. Consistency check, not an
 * access check.
 *
 * 404 with the same body for "no such document" and "another company's", so
 * this is not an oracle for which documentIds exist elsewhere.
 *
 * A failed or throwing lookup REFUSES. "Could not disprove ownership, so
 * allow" would turn an outage in the documents table into an unvalidated
 * reference on a sharing record.
 *
 * @returns {Promise<boolean>} true if allowed; false once a response was sent
 */
const assertDocumentInRoomCompany = async (req, res, documentId, dataRoom) => {
  // Required lazily (#1821): a new guard on ONE handler should not oblige
  // every suite that loads this controller for an unrelated handler to satisfy
  // a model it never calls.
  // eslint-disable-next-line global-require
  const Document = require('../models/Document');

  const notFound = () => {
    res.status(404).json({ message: 'Document not found' });
    return false;
  };

  const roomCompanyId = resourceCompanyId(dataRoom);
  if (!roomCompanyId) return notFound();

  let threw = false;
  const tryFind = async (filter) => Promise.resolve(Document.findOne(filter))
    .catch(() => { threw = true; return null; });

  const document = await tryFind({ id: documentId })
    || await tryFind({ row_id: documentId })
    || await tryFind({ _id: documentId })
    || (typeof Document.findByDocumentId === 'function'
      ? await Promise.resolve(Document.findByDocumentId(documentId))
        .catch(() => { threw = true; return null; })
      : null);

  if (threw) {
    res.status(503).json({ message: 'Could not verify the document; please try again' });
    return false;
  }

  if (!document || !isCompanyScopeSatisfied(document, { companyId: roomCompanyId })) {
    return notFound();
  }

  return true;
};

exports.addDocument = async (req, res) => {
  try {
    const { documentId } = req.body;
    if (!documentId) return res.status(400).json({ message: 'documentId is required' });
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    if (!DataRoom.hasPermission(dataRoom, req.user?.userId, 'upload') && !isPlatformRole(req.user?.role)) return res.status(403).json({ message: 'Upload permission required' });
    // Issue #1876: ...and then the OTHER caller-supplied id. Ordered after the
    // room's permission check so a caller with no access to the room learns
    // nothing about which documents exist, and before the write so no
    // unvalidated reference is ever persisted.
    if (!await assertDocumentInRoomCompany(req, res, documentId, dataRoom)) return undefined;
    await DataRoom.addDocument(req.params.id, documentId, req.user?.userId);
    try { await DataRoom.logActivity(req.params.id, { action: 'document_added', userId: req.user?.userId, details: { documentId } }); } catch (e) {}
    // Issue #2229: record on the global activity audit trail.
    await logActivityFromReq(req, {
      activityType: 'DataRoomUpdate',
      changesMade: `Added document to data room ${dataRoom.name || req.params.id}`,
      relatedObjects: [req.params.id, documentId].filter(Boolean),
    });
    res.status(201).json({ message: 'Document added successfully', documentId });
  } catch (error) {
    if (error.message === 'Document already in data room') return res.status(400).json({ message: error.message });
    res.status(500).json({ message: error.message });
  }
};

exports.removeDocument = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    if (!DataRoom.hasPermission(dataRoom, req.user?.userId, 'admin') && !isPlatformRole(req.user?.role)) return res.status(403).json({ message: 'Admin permission required' });
    await DataRoom.removeDocument(req.params.id, req.params.docId);
    try { await DataRoom.logActivity(req.params.id, { action: 'document_removed', userId: req.user?.userId, details: { documentId: req.params.docId } }); } catch (e) {}
    res.status(200).json({ message: 'Document removed successfully' });
  } catch (error) { res.status(500).json({ message: error.message }); }
};

exports.managePermissions = async (req, res) => {
  try {
    const { action, userId, email, level, expiresAt } = req.body;
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    if (!DataRoom.hasPermission(dataRoom, req.user?.userId, 'admin') && !isPlatformRole(req.user?.role)) return res.status(403).json({ message: 'Admin permission required' });
    if (!['add', 'remove', 'update'].includes(action)) return res.status(400).json({ message: 'Invalid action. Use add, remove, or update' });
    if ((action === 'add' || action === 'update') && (!level || !DataRoom.permissionLevels.includes(level))) return res.status(400).json({ message: `Invalid permission level. Use: ${DataRoom.permissionLevels.join(', ')}` });
    if (action === 'add' || action === 'update') { const permission = { userId, email, level }; if (expiresAt) permission.expiresAt = expiresAt; await DataRoom.addPermission(req.params.id, permission, req.user?.userId); }
    else if (action === 'remove') { if (!userId) return res.status(400).json({ message: 'userId is required for removing permission' }); await DataRoom.removePermission(req.params.id, userId); }
    try { await DataRoom.logActivity(req.params.id, { action: `permission_${action}`, userId: req.user?.userId, details: { targetUser: userId || email, level } }); } catch (e) {}
    const updated = await DataRoom.findByDataRoomId(req.params.id);
    res.status(200).json({ message: `Permission ${action} successful`, permissions: updated.permissions });
  } catch (error) { res.status(500).json({ message: error.message }); }
};

exports.getActivityLog = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    const hasAccess = DataRoom.hasPermission(dataRoom, req.user?.userId, 'view');
    // Issue #1081: was `!hasAccess && dataRoom.ownerCompany !== req.user?.companyId
    // && req.user?.role !== 'admin'`. The middle clause IS the tenancy check; the
    // trailing `role !== 'admin'` meant a plain admin at ANY company made the
    // whole condition falsy and read this log regardless of ownership. #1007
    // narrowed the platform tier but missed these, because my grep matched
    // role-SET usage and these are a bare negated string literal.
    //
    // isCompanyScopeSatisfied also resolves the `ownerCompany` alias (#970) —
    // data_rooms are the exact table where assuming `companyId` left 19 real
    // spacetime-industries rooms readable by everyone.
    if (!hasAccess && !isCompanyScopeSatisfied(dataRoom, req.user)) return res.status(403).json({ message: 'Access denied' });
    const { page = 1, limit = 50 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    const activities = await DataRoom.getActivityLog(req.params.id, { skip, limit: parseInt(limit) });
    res.status(200).json({ activities, pagination: { page: parseInt(page), limit: parseInt(limit), total: activities.length } });
  } catch (error) { res.status(500).json({ message: error.message }); }
};

exports.exportAsZip = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    if (!DataRoom.hasPermission(dataRoom, req.user?.userId, 'download') && !isPlatformRole(req.user?.role)) return res.status(403).json({ message: 'Download permission required' });
    try { await DataRoom.logActivity(req.params.id, { action: 'zip_export_initiated', userId: req.user?.userId, details: { documentCount: dataRoom.documents.length } }); } catch (e) {}
    res.status(200).json({ message: 'ZIP export initiated', dataRoomId: req.params.id, dataRoomName: dataRoom.name, documentCount: dataRoom.documents.length, status: 'processing', downloadUrl: `/api/v1/data-rooms/${req.params.id}/download` });
  } catch (error) { res.status(500).json({ message: error.message }); }
};

exports.generateExternalLink = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    if (!DataRoom.hasPermission(dataRoom, req.user?.userId, 'admin') && !isPlatformRole(req.user?.role)) return res.status(403).json({ message: 'Admin permission required' });
    const { expiresInHours = 24, maxViews, password } = req.body;
    const accessLink = await DataRoom.generateAccessLink(req.params.id, expiresInHours, { createdBy: req.user?.userId, maxViews });
    // Issue #657: Store password hash if password protection requested
    const passwordProtected = Boolean(password);
    if (passwordProtected && accessLink.accessToken) {
      const crypto = require('crypto');
      const passwordHash = crypto.createHash('sha256').update(password).digest('hex');
      try { await DataRoom.updateOne({ dataRoomId: req.params.id }, { $set: { [`accessLinks.${accessLink.accessToken}.passwordHash`]: passwordHash } }); } catch (e) {}
    }
    try { await DataRoom.logActivity(req.params.id, { action: 'external_link_generated', userId: req.user?.userId, details: { expiresInHours, maxViews, passwordProtected } }); } catch (e) {}
    const baseUrl = process.env.APP_URL || 'http://localhost:3000';
    res.status(200).json({ ...accessLink, passwordProtected, accessUrl: `${baseUrl}/data-room/${req.params.id}/external?token=${accessLink.accessToken}` });
  } catch (error) { res.status(500).json({ message: error.message }); }
};

exports.validateExternalAccess = async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) return res.status(400).json({ message: 'Access token is required' });
    const isValid = await DataRoom.validateAccessToken(req.params.id, token);
    if (!isValid) return res.status(403).json({ message: 'Invalid or expired access token' });
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    res.status(200).json({ dataRoomId: dataRoom.dataRoomId, name: dataRoom.name, description: dataRoom.description, documentCount: dataRoom.documents.length });
  } catch (error) { res.status(500).json({ message: error.message }); }
};

/**
 * GET /api/v1/data-rooms/:id/diff
 * Issue #655: Aggregate document-level changes across an entire data room
 * between two timestamps.
 * Query params: from (ISO date), to (ISO date)
 * Returns: { added: [], removed: [], modified: [], summary: string }
 */
exports.getDiff = async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: 'Both "from" and "to" query parameters are required (ISO date strings)' });
    }

    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });

    // Issue #1878: this handler had NO ownership check of any kind. Every
    // other by-id handler in this file has one (:242, :259, :317 via
    // canViewDataRoom; :460, :595 via isCompanyScopeSatisfied) — getDiff was
    // the one that resolved a room by id and returned its contents. The route
    // gate is only `hasRole([... 'admin', 'founder', ...])`, which proves the
    // caller holds a privileged role at SOME company; `admin` is per-company
    // in this product (#1007/#1008). And no middleware closes it:
    // verifyCompanyAccess cannot see `req.params` at a global `app.use` mount
    // (#1050/#1051), and this GET carries no companyId for it to compare.
    //
    // The response is every document's id, name and add/remove/modify
    // timestamp — with a wide enough window, the room's whole inventory and
    // change history, which is the fundraising-readiness disclosure #1048
    // named.
    //
    // canViewDataRoom rather than isCompanyScopeSatisfied, deliberately: a
    // diff is a document-level read an INVITED external reviewer legitimately
    // reaches through a per-room ACL, and collapsing this into a bare company
    // comparison is what that helper's own comment (:224-229) warns would
    // silently revoke their access.
    //
    // Placed after the date-parameter validation above so a missing `from`/`to`
    // still answers 400 — turning that into a 403 would make a client bug look
    // like a permissions problem.
    if (!canViewDataRoom(dataRoom, req.user)) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const fromDate = new Date(from);
    const toDate = new Date(to);

    if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
      return res.status(400).json({ message: 'Invalid date format. Use ISO 8601 (e.g. 2024-01-01T00:00:00.000Z)' });
    }

    const documents = dataRoom.documents || [];

    const added = [];
    const removed = [];
    const modified = [];

    for (const doc of documents) {
      const addedAt = doc.addedAt ? new Date(doc.addedAt) : null;
      const modifiedAt = doc.modifiedAt ? new Date(doc.modifiedAt) : null;
      const removedAt = doc.removedAt ? new Date(doc.removedAt) : null;

      // Document added within range
      if (addedAt && addedAt >= fromDate && addedAt <= toDate) {
        added.push({ documentId: doc.documentId, name: doc.name, addedAt: doc.addedAt });
      }

      // Document removed within range
      if (removedAt && removedAt >= fromDate && removedAt <= toDate) {
        removed.push({ documentId: doc.documentId, name: doc.name, removedAt: doc.removedAt });
      }

      // Document modified within range (but not added in this range)
      if (
        modifiedAt && modifiedAt >= fromDate && modifiedAt <= toDate &&
        !(addedAt && addedAt >= fromDate && addedAt <= toDate)
      ) {
        modified.push({ documentId: doc.documentId, name: doc.name, modifiedAt: doc.modifiedAt });
      }
    }

    const totalChanges = added.length + removed.length + modified.length;
    const summary = totalChanges === 0
      ? `No changes between ${from} and ${to}`
      : `${added.length} added, ${removed.length} removed, ${modified.length} modified between ${from} and ${to}`;

    res.status(200).json({ added, removed, modified, summary });
  } catch (error) {
    console.error('Data room diff failed:', error);
    res.status(500).json({ message: error.message });
  }
};

/**
 * GET /api/v1/data-rooms/:id/access-log
 * Issue #657: Return audit log of external link accesses (who opened link, docs viewed, timestamp)
 */
exports.getAccessLog = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });
    const hasAccess = DataRoom.hasPermission(dataRoom, req.user?.userId, 'admin');
    // Issue #1081: was `!hasAccess && dataRoom.ownerCompany !== req.user?.companyId
    // && req.user?.role !== 'admin'`. The middle clause IS the tenancy check; the
    // trailing `role !== 'admin'` meant a plain admin at ANY company made the
    // whole condition falsy and read this log regardless of ownership. #1007
    // narrowed the platform tier but missed these, because my grep matched
    // role-SET usage and these are a bare negated string literal.
    //
    // isCompanyScopeSatisfied also resolves the `ownerCompany` alias (#970) —
    // data_rooms are the exact table where assuming `companyId` left 19 real
    // spacetime-industries rooms readable by everyone.
    if (!hasAccess && !isCompanyScopeSatisfied(dataRoom, req.user)) {
      return res.status(403).json({ message: 'Admin permission required to view access log' });
    }
    const accessLog = dataRoom.accessLog || [];
    const { page = 1, limit = 50 } = req.query;
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;
    const paginatedLog = accessLog.slice(skip, skip + limitNum);
    res.status(200).json({
      accessLog: paginatedLog,
      pagination: { page: pageNum, limit: limitNum, total: accessLog.length }
    });
  } catch (error) {
    console.error('Failed to get access log:', error);
    res.status(500).json({ message: error.message });
  }
};

/**
 * POST /api/v1/data-rooms/:id/log-access
 * Issue #657: Track external link access — called when a link recipient opens the data room
 * Body: { token, documentsViewed: [], ipAddress }
 */
exports.logLinkAccess = async (req, res) => {
  try {
    const dataRoom = await DataRoom.findByDataRoomId(req.params.id);
    if (!dataRoom) return res.status(404).json({ message: 'Data room not found' });

    const { token, documentsViewed = [], ipAddress } = req.body;

    // Issue #1878: this handler had NO ownership check, and never validated
    // the `token` whose value it then recorded as authoritative.
    //
    // THE ASYMMETRY THAT LET IT SURVIVE A SWEEP OF THIS FILE. getAccessLog
    // (:~610) READS this same `accessLog` array and carries the full #1081
    // guard — so the product's own judgement is already that this array is
    // admin-sensitive. The handler that APPENDS to it, added by the same issue
    // (#657) and sitting one route below it in dataRoomRoutes.js, had nothing.
    // #1081 was a sweep of this exact file and came back clean here, because
    // it checked the read.
    //
    // The harm is EVIDENCE, not confidentiality, which is why the write
    // mattered more than the read:
    //   FORGERY      `documentsViewed` and `ipAddress` are fully caller-chosen
    //                and the entry is unshifted to the FRONT, so it reads as
    //                the most recent access. A company examining "who opened
    //                our diligence link and what did they read" in a dispute —
    //                #657's stated purpose — saw fabricated rows
    //                indistinguishable from real ones.
    //   DESTRUCTION  the whole array is rewritten with `$set`: no cap, no
    //                dedup, last-write-wins. A loop grew one row without bound
    //                and raced legitimate appends away.
    //
    // WHY NOT isCompanyScopeSatisfied ALONE. #657 built this endpoint for an
    // external LINK RECIPIENT, who by design is not a member of the owning
    // company. Requiring company scope outright would delete the feature
    // rather than secure it. So the rule is: a VALID access token for THIS
    // room, OR the same authority getAccessLog requires on the read side.
    //
    // The token path is not a new rule — DataRoom.validateAccessToken already
    // existed and validateExternalAccess, two handlers up in this file,
    // already used it. What is gone is accepting an absent or forged token and
    // then storing it as the answer to "which share link was this access
    // through?".
    //
    // The token is checked against `req.params.id` specifically: a token
    // minted for the caller's OWN room is not authority over this one (#979 —
    // an id you hold is not an entitlement).
    const hasRoomAdmin = DataRoom.hasPermission(dataRoom, req.user?.userId, 'admin');
    let authorised = hasRoomAdmin || isCompanyScopeSatisfied(dataRoom, req.user);
    if (!authorised && token) {
      authorised = await DataRoom.validateAccessToken(req.params.id, token);
    }
    if (!authorised) {
      return res.status(403).json({ message: 'A valid access token or admin permission is required to log access' });
    }

    const { v4: uuidv4 } = require('uuid');

    const accessEntry = {
      accessId: `al_${uuidv4()}`,
      token: token || null,
      accessedAt: new Date().toISOString(),
      ipAddress: ipAddress || req.ip || null,
      documentsViewed
    };

    const existingLog = dataRoom.accessLog || [];
    const updatedLog = [accessEntry, ...existingLog];

    try {
      await DataRoom.updateOne({ dataRoomId: req.params.id }, { $set: { accessLog: updatedLog } });
    } catch (e) {
      console.error('Failed to persist access log entry:', e.message);
    }

    res.status(200).json({ message: 'Access logged', accessId: accessEntry.accessId });
  } catch (error) {
    console.error('Failed to log link access:', error);
    res.status(500).json({ message: error.message });
  }
};
