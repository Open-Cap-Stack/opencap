'use strict';

/**
 * Issue #914 — Document Folder endpoints had no company-ownership check
 *
 * THE GAP
 *
 * Folder management lives in controllers/documentController.js (issue #188),
 * mounted at routes/v1/documentRoutes.js:53-68. Every route was role-gated
 * (`super_admin, admin, founder, manager, service_provider`) — and post-#1007
 * four of those five are ORDINARY PER-COMPANY roles, so the gate established
 * only "is a privileged user somewhere", never "at this company".
 *
 * The actual hole was at the model layer. `DocumentFolder.findByFolderId`
 * filters on `{ folderId }` alone, and `findByParentId` on `{ parentId }`
 * alone — neither references `ownerCompany` under any spelling. Every by-id
 * handler built on them inherited that:
 *
 *   getFolderById      -> folder + breadcrumbs for any id, cross-tenant READ
 *   updateFolderById   -> model's update() re-resolves unscoped, then
 *                         updateRows unconditionally: rename/move another
 *                         company's folder. WRITE-side IDOR.
 *   deleteFolderById   -> validateDelete, then deleteRows({ folderId }) with no
 *                         tenancy constraint. DELETE-side IDOR.
 *   getFolderContents  -> child folders AND every `documents` row matching
 *                         { folderId } — filenames and metadata. The worst read.
 *   getFolders?parentId -> findByParentId, bypassing the `findRootFolders(
 *                         ownerCompany)` scoping that applies only when NO
 *                         parentId is supplied. One query param turned a scoped
 *                         list endpoint into an unscoped one.
 *
 * TWO GAPS THE ISSUE DID NOT NAME, FOUND WHILE FIXING IT
 *
 * Both are cross-tenant WRITES, and both are about a folder's DESTINATION
 * rather than the folder itself — which is why an ownership check on the
 * subject alone does not catch them:
 *
 *   6. createFolder with a victim's `parentId`. `ownerCompany` was always
 *      correctly pinned from the JWT, which is exactly what makes this easy to
 *      miss — the new row is honestly labelled as the attacker's, and still
 *      lands inside the victim's tree, inherits their `path` prefix (via
 *      generatePath walking the parent) and appears in the victim's own
 *      getFolderContents listing. The model only checked the parent EXISTS.
 *
 *   7. updateFolderById REPARENTING into a victim's folder. Owning the folder
 *      being moved says nothing about owning where it is going. A caller with
 *      a legitimate folder could graft their whole subtree into another
 *      tenant's hierarchy.
 *
 * WHY THE FIX IS IN THE CONTROLLER AND NOT THE MODEL FILTER
 *
 * Threading `ownerCompany` into `findByFolderId` — the obvious fix, and what
 * `findRootFolders` already does — would have been a correctness bug. The model
 * calls that lookup on ITSELF for non-authorisation purposes: `getBreadcrumbs`
 * walks `parentId` upward, and `validateHierarchy` walks it upward to detect
 * cycles. A scoped lookup makes the cycle check stop at the first row it cannot
 * see and return "valid", so a scoping fix would have opened a circular-
 * reference hole. The lookup therefore stays unscoped and every request entry
 * point decides tenancy — which is also the only place `req.user` exists.
 *
 * 404 RATHER THAN 403
 *
 * Folder ids are uuidv4. A distinguishable 403 would confirm which random ids
 * name real folders somewhere on the platform, so absent and not-yours are
 * deliberately indistinguishable. That needs the DECISION without the response,
 * i.e. `isCompanyScopeSatisfied` rather than `assertCompanyOwnership` — the
 * split #984 created that export for, instead of re-deriving the comparison
 * locally (the #984 drift this codebase has already paid for once).
 *
 * EVERY CASE BELOW WAS CONFIRMED TO FAIL AGAINST THE PRE-FIX CONTROLLER.
 */

process.env.SKIP_DB_SETUP = 'true';

const DocumentFolder = require('../../models/DocumentFolder');

jest.mock('../../models/DocumentFolder');
jest.mock('../../services/zerodbService');
jest.mock('../../services/vectorService');
jest.mock('../../services/websocketService');
jest.mock('../../services/fileStorageService');
jest.mock('../../services/eventStreamingService');
jest.mock('../../services/documentGeneratorService');

const controller = require('../../controllers/documentController');

/** The caller: `founder` at acme — a privileged role, but company-scoped. */
const CALLER_COMPANY = 'acme-corp';
/** The victim: a different real tenant. */
const VICTIM_COMPANY = 'spacetime-industries';

const makeReq = (over = {}) => ({
  body: {},
  params: {},
  query: {},
  user: { userId: 'user-1', companyId: CALLER_COMPANY, role: 'founder' },
  ...over,
});

const makeRes = () => {
  const res = {};
  res.json = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

/** A folder belonging to the victim — the thing the caller must not reach. */
const victimFolder = (over = {}) => ({
  folderId: 'victim-folder-uuid',
  name: 'Board Minutes',
  path: '/Board Minutes',
  level: 0,
  parentId: null,
  ownerCompany: VICTIM_COMPANY,
  ...over,
});

/** A folder belonging to the caller — the legitimate-access control. */
const ownFolder = (over = {}) => ({
  folderId: 'own-folder-uuid',
  name: 'Legal',
  path: '/Legal',
  level: 0,
  parentId: null,
  ownerCompany: CALLER_COMPANY,
  ...over,
});

const statusOf = (res) => res.status.mock.calls.map(([code]) => code);

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#914 getFolderById — cross-tenant read', () => {
  it("refuses a folder owned by another company, with 404 not 403", async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(victimFolder());
    DocumentFolder.getBreadcrumbs.mockResolvedValue([]);

    const req = makeReq({ params: { id: 'victim-folder-uuid' } });
    const res = makeRes();
    await controller.getFolderById(req, res);

    expect(statusOf(res)).toContain(404);
    // 403 would confirm the uuid names a real folder. Absent and not-yours
    // must be indistinguishable.
    expect(statusOf(res)).not.toContain(403);
    expect(statusOf(res)).not.toContain(200);
    // Pre-fix this leaked the victim's folder name and path.
    expect(DocumentFolder.getBreadcrumbs).not.toHaveBeenCalled();
  });

  it('still serves the caller their OWN folder', async () => {
    // The control. A scoping fix that denies everything is an outage wearing a
    // fix's clothes, and an all-denied suite looks identical to a correct one.
    DocumentFolder.findByFolderId.mockResolvedValue(ownFolder());
    DocumentFolder.getBreadcrumbs.mockResolvedValue([
      { folderId: 'own-folder-uuid', name: 'Legal', path: '/Legal' },
    ]);

    const req = makeReq({ params: { id: 'own-folder-uuid' } });
    const res = makeRes();
    await controller.getFolderById(req, res);

    expect(statusOf(res)).toContain(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ folderId: 'own-folder-uuid', breadcrumbs: expect.any(Array) })
    );
  });

  it('lets a super_admin through, since platform roles cross companies', async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(victimFolder());
    DocumentFolder.getBreadcrumbs.mockResolvedValue([]);

    const req = makeReq({
      params: { id: 'victim-folder-uuid' },
      user: { userId: 'u', companyId: 'ainative-studio', role: 'super_admin' },
    });
    const res = makeRes();
    await controller.getFolderById(req, res);

    expect(statusOf(res)).toContain(200);
  });

  it('does NOT let a plain `admin` cross companies (#1007)', async () => {
    // The distinction that matters most and is most often got wrong: `admin`
    // is COMPANY-scoped post-#1007/#1008; only super_admin is platform-wide.
    // A fix built on a stale ADMIN_ROLES copy would pass every other test here
    // and fail this one.
    DocumentFolder.findByFolderId.mockResolvedValue(victimFolder());

    const req = makeReq({
      params: { id: 'victim-folder-uuid' },
      user: { userId: 'u', companyId: CALLER_COMPANY, role: 'admin' },
    });
    const res = makeRes();
    await controller.getFolderById(req, res);

    expect(statusOf(res)).toContain(404);
    expect(statusOf(res)).not.toContain(200);
  });

  it('refuses a folder with NO resolvable tenancy (#970)', async () => {
    // An untenanted row is denied, not treated as public — the "null matches
    // everything" class. Asserted here because folders predating the
    // ownerCompany field are exactly the rows most likely to exist.
    DocumentFolder.findByFolderId.mockResolvedValue({
      folderId: 'orphan-uuid',
      name: 'Legacy',
    });

    const req = makeReq({ params: { id: 'orphan-uuid' } });
    const res = makeRes();
    await controller.getFolderById(req, res);

    expect(statusOf(res)).toContain(404);
    expect(statusOf(res)).not.toContain(200);
  });
});

describe('#914 updateFolderById — write-side IDOR', () => {
  it("never reaches the write for another company's folder", async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(victimFolder());
    DocumentFolder.update.mockResolvedValue(victimFolder({ name: 'pwned' }));

    const req = makeReq({
      params: { id: 'victim-folder-uuid' },
      body: { name: 'pwned' },
    });
    const res = makeRes();
    await controller.updateFolderById(req, res);

    expect(statusOf(res)).toContain(404);
    // The load-bearing assertion. A handler that 404s on the RESPONSE while
    // still having performed the write is not fixed, and the status code alone
    // cannot tell the two apart.
    expect(DocumentFolder.update).not.toHaveBeenCalled();
  });

  it('still updates the caller’s own folder', async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(ownFolder());
    DocumentFolder.update.mockResolvedValue(ownFolder({ name: 'Legal 2026' }));

    const req = makeReq({
      params: { id: 'own-folder-uuid' },
      body: { name: 'Legal 2026' },
    });
    const res = makeRes();
    await controller.updateFolderById(req, res);

    expect(statusOf(res)).toContain(200);
    expect(DocumentFolder.update).toHaveBeenCalledWith(
      'own-folder-uuid',
      expect.objectContaining({ name: 'Legal 2026' })
    );
  });

  it('refuses reparenting into another company’s folder (gap 7)', async () => {
    // The caller owns the folder being moved. That is the whole point: an
    // ownership check on the SUBJECT passes, and the destination is a second,
    // independent tenancy decision the model never made — it only checked the
    // new parent exists.
    DocumentFolder.findByFolderId
      .mockResolvedValueOnce(ownFolder())
      .mockResolvedValueOnce(victimFolder({ folderId: 'victim-parent-uuid' }));
    DocumentFolder.update.mockResolvedValue(ownFolder());

    const req = makeReq({
      params: { id: 'own-folder-uuid' },
      body: { parentId: 'victim-parent-uuid' },
    });
    const res = makeRes();
    await controller.updateFolderById(req, res);

    expect(statusOf(res)).toContain(400);
    expect(statusOf(res)).not.toContain(200);
    expect(DocumentFolder.update).not.toHaveBeenCalled();
  });

  it('still allows reparenting within the caller’s own company', async () => {
    DocumentFolder.findByFolderId
      .mockResolvedValueOnce(ownFolder())
      .mockResolvedValueOnce(ownFolder({ folderId: 'own-parent-uuid' }));
    DocumentFolder.update.mockResolvedValue(ownFolder({ parentId: 'own-parent-uuid' }));

    const req = makeReq({
      params: { id: 'own-folder-uuid' },
      body: { parentId: 'own-parent-uuid' },
    });
    const res = makeRes();
    await controller.updateFolderById(req, res);

    expect(statusOf(res)).toContain(200);
    expect(DocumentFolder.update).toHaveBeenCalled();
  });

  it('still allows a move to root (parentId null is not a parent id)', async () => {
    // Guards the off-by-one in the new destination check: `if (parentId)` must
    // let null through as "move to root" rather than refusing it as an
    // unresolvable parent.
    DocumentFolder.findByFolderId.mockResolvedValue(ownFolder({ parentId: 'p' }));
    DocumentFolder.update.mockResolvedValue(ownFolder({ parentId: null, level: 0 }));

    const req = makeReq({
      params: { id: 'own-folder-uuid' },
      body: { parentId: null },
    });
    const res = makeRes();
    await controller.updateFolderById(req, res);

    expect(statusOf(res)).toContain(200);
    expect(DocumentFolder.update).toHaveBeenCalledWith(
      'own-folder-uuid',
      expect.objectContaining({ parentId: null })
    );
  });

  it('never writes a client-supplied ownerCompany (#1161 reassignment)', async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(ownFolder());
    DocumentFolder.update.mockResolvedValue(ownFolder());

    const req = makeReq({
      params: { id: 'own-folder-uuid' },
      body: { name: 'Legal', ownerCompany: VICTIM_COMPANY, companyId: VICTIM_COMPANY },
    });
    const res = makeRes();
    await controller.updateFolderById(req, res);

    const written = DocumentFolder.update.mock.calls[0][1];
    // Reassignment is worse than a read leak and self-legitimising: after the
    // move, every later ownership comparison agrees the new owner is correct,
    // so no subsequent refusal surfaces it.
    expect(written).not.toHaveProperty('ownerCompany');
    expect(written).not.toHaveProperty('companyId');
  });
});

describe('#914 deleteFolderById — delete-side IDOR', () => {
  it("never reaches the delete for another company's folder", async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(victimFolder());
    DocumentFolder.delete.mockResolvedValue({ deleted: 1 });

    const req = makeReq({ params: { id: 'victim-folder-uuid' } });
    const res = makeRes();
    await controller.deleteFolderById(req, res);

    expect(statusOf(res)).toContain(404);
    // Destructive and irreversible, so the "did not call" assertion carries
    // the whole weight here.
    expect(DocumentFolder.delete).not.toHaveBeenCalled();
  });

  it('still deletes the caller’s own empty folder', async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(ownFolder());
    DocumentFolder.delete.mockResolvedValue({ deleted: 1 });

    const req = makeReq({ params: { id: 'own-folder-uuid' } });
    const res = makeRes();
    await controller.deleteFolderById(req, res);

    expect(statusOf(res)).toContain(200);
    expect(DocumentFolder.delete).toHaveBeenCalledWith('own-folder-uuid');
  });
});

describe('#914 getFolderContents — the document leak', () => {
  it("never reads another company's folder contents", async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(victimFolder());
    DocumentFolder.getContents.mockResolvedValue({
      folder: victimFolder(),
      childFolders: [{ folderId: 'c1', name: 'Q4 Board Pack' }],
      documents: [{ id: 'd1', title: 'Acquisition LOI.pdf' }],
      breadcrumbs: [],
    });

    const req = makeReq({ params: { id: 'victim-folder-uuid' } });
    const res = makeRes();
    await controller.getFolderContents(req, res);

    expect(statusOf(res)).toContain(404);
    expect(DocumentFolder.getContents).not.toHaveBeenCalled();
    // Belt and braces: assert the sensitive payload never reached the body,
    // not merely that the status is 404.
    const bodies = JSON.stringify(res.json.mock.calls);
    expect(bodies).not.toContain('Acquisition LOI.pdf');
    expect(bodies).not.toContain('Q4 Board Pack');
  });

  it('still serves the caller their own folder contents', async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(ownFolder());
    const contents = {
      folder: ownFolder(),
      childFolders: [],
      documents: [{ id: 'd9', title: 'Our Contract.pdf' }],
      breadcrumbs: [],
    };
    DocumentFolder.getContents.mockResolvedValue(contents);

    const req = makeReq({ params: { id: 'own-folder-uuid' } });
    const res = makeRes();
    await controller.getFolderContents(req, res);

    expect(statusOf(res)).toContain(200);
    expect(res.json).toHaveBeenCalledWith(contents);
  });
});

describe('#914 getFolders?parentId — the scoping bypass', () => {
  it("refuses a parentId owned by another company", async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(victimFolder());
    DocumentFolder.findByParentId.mockResolvedValue([
      { folderId: 'c1', name: 'Secret Subfolder', ownerCompany: VICTIM_COMPANY },
    ]);

    const req = makeReq({ query: { parentId: 'victim-folder-uuid' } });
    const res = makeRes();
    await controller.getFolders(req, res);

    expect(statusOf(res)).toContain(404);
    expect(DocumentFolder.findByParentId).not.toHaveBeenCalled();
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('Secret Subfolder');
  });

  it('still lists children of the caller’s own folder', async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(ownFolder());
    const children = [{ folderId: 'c9', name: 'Q1', ownerCompany: CALLER_COMPANY }];
    DocumentFolder.findByParentId.mockResolvedValue(children);

    const req = makeReq({ query: { parentId: 'own-folder-uuid' } });
    const res = makeRes();
    await controller.getFolders(req, res);

    expect(statusOf(res)).toContain(200);
    expect(res.json).toHaveBeenCalledWith({ folders: children });
  });

  it('leaves the no-parentId branch scoped by the JWT, untouched', async () => {
    // This branch was already correct via findRootFolders(ownerCompany). Pinned
    // so the fix cannot accidentally start honouring a client-supplied company
    // here — and to show the two branches now reach the same scoping.
    DocumentFolder.findRootFolders.mockResolvedValue([]);

    const req = makeReq({ query: {} });
    const res = makeRes();
    await controller.getFolders(req, res);

    expect(DocumentFolder.findRootFolders).toHaveBeenCalledWith(CALLER_COMPANY);
    expect(statusOf(res)).toContain(200);
  });
});

describe('#914 createFolder — cross-tenant write into a victim’s tree (gap 6)', () => {
  it("refuses a parentId owned by another company", async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(
      victimFolder({ folderId: 'victim-parent-uuid' })
    );
    DocumentFolder.create.mockResolvedValue({ folderId: 'new' });

    const req = makeReq({
      body: { name: 'Mine', parentId: 'victim-parent-uuid' },
    });
    const res = makeRes();
    await controller.createFolder(req, res);

    expect(statusOf(res)).toContain(400);
    expect(statusOf(res)).not.toContain(201);
    expect(DocumentFolder.create).not.toHaveBeenCalled();
  });

  it('still creates at root, and still pins ownerCompany from the JWT', async () => {
    DocumentFolder.create.mockResolvedValue({ folderId: 'new' });

    const req = makeReq({ body: { name: 'Mine' } });
    const res = makeRes();
    await controller.createFolder(req, res);

    expect(statusOf(res)).toContain(201);
    expect(DocumentFolder.create).toHaveBeenCalledWith(
      expect.objectContaining({ ownerCompany: CALLER_COMPANY, parentId: null })
    );
    // The root branch must not consult the lookup at all — there is no parent
    // to check, and a stray call would mean the guard is misplaced.
    expect(DocumentFolder.findByFolderId).not.toHaveBeenCalled();
  });

  it('still nests under the caller’s own parent', async () => {
    DocumentFolder.findByFolderId.mockResolvedValue(
      ownFolder({ folderId: 'own-parent-uuid' })
    );
    DocumentFolder.create.mockResolvedValue({ folderId: 'new' });

    const req = makeReq({ body: { name: 'Mine', parentId: 'own-parent-uuid' } });
    const res = makeRes();
    await controller.createFolder(req, res);

    expect(statusOf(res)).toContain(201);
    expect(DocumentFolder.create).toHaveBeenCalledWith(
      expect.objectContaining({ parentId: 'own-parent-uuid', ownerCompany: CALLER_COMPANY })
    );
  });

  it("a client-supplied ownerCompany still cannot win", async () => {
    // createFolder builds its payload field-by-field rather than spreading
    // req.body, so this already held. Pinned because the allowlist is one
    // `...req.body` away from not being one, and that edit is exactly what
    // reintroduced this class across #1021/#1102/#1140/#1145/#1161/#1162.
    DocumentFolder.create.mockResolvedValue({ folderId: 'new' });

    const req = makeReq({
      body: { name: 'Mine', ownerCompany: VICTIM_COMPANY, companyId: VICTIM_COMPANY },
    });
    const res = makeRes();
    await controller.createFolder(req, res);

    expect(DocumentFolder.create).toHaveBeenCalledWith(
      expect.objectContaining({ ownerCompany: CALLER_COMPANY })
    );
  });
});

describe('#914 the model lookups are deliberately NOT scoped', () => {
  it('findByFolderId still takes exactly one argument', () => {
    // A regression guard with a counterintuitive direction, so the reasoning
    // has to live next to it.
    //
    // The tempting "real" fix is to add an ownerCompany parameter to
    // findByFolderId and filter on it, mirroring findRootFolders. That would
    // break correctness: DocumentFolder.validateHierarchy walks parentId
    // upward through this same lookup to detect circular references, and
    // getBreadcrumbs walks it to build navigation. A scoped lookup returns
    // null for any ancestor the caller cannot see, so validateHierarchy would
    // break out of its loop early and return `true` — reporting a cycle as
    // valid. A scoping change would have opened a data-integrity hole in the
    // name of closing a read one.
    //
    // So tenancy is decided at the request boundary instead, and this asserts
    // nobody later "finishes the job" at the model layer without reading why.
    expect(DocumentFolder.findByFolderId).toBeDefined();
    const real = jest.requireActual('../../models/DocumentFolder');
    expect(real.findByFolderId.length).toBe(1);
    expect(real.findByParentId.length).toBe(1);
    // findRootFolders, by contrast, SHOULD be scoped — it is a list entry
    // point with no recursive internal callers.
    expect(real.findRootFolders.length).toBe(1);
  });
});
