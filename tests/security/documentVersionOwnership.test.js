/**
 * Issue #899 — document versions had no company scoping anywhere
 *
 * controllers/documentVersionController.js and
 * services/documentVersionService.js contained ZERO companyId references
 * between them, across all 13 handlers. The route gates only establish a role,
 * so any caller who knew or guessed a documentId or versionId could read,
 * restore, publish, archive, update or delete another company's document
 * versions — and downloadVersion streams the raw stored file bytes.
 *
 * DocumentVersion rows carry a documentId but no companyId, so ownership
 * resolves through the parent document. Verified against production: every one
 * of 50 sampled `documents` rows carries a companyId, while
 * `document_versions` is currently empty — so there is no live data to leak
 * today, but the gap would expose the moment versioning is used.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/documentVersionService', () => ({
  createVersion: jest.fn(),
  getVersionHistory: jest.fn(),
  getVersionById: jest.fn(),
  getLatestVersion: jest.fn(),
  getVersionByNumber: jest.fn(),
  compareVersions: jest.fn(),
  restoreVersion: jest.fn(),
  archiveVersion: jest.fn(),
  archiveOldVersions: jest.fn(),
  deleteVersion: jest.fn(),
  publishVersion: jest.fn(),
  updateVersionMetadata: jest.fn(),
  downloadVersionContent: jest.fn()
}));

jest.mock('../../models/Document', () => ({
  findOne: jest.fn(),
  findById: jest.fn()
}));

const httpMocks = require('node-mocks-http');
const controller = require('../../controllers/documentVersionController');
const service = require('../../services/documentVersionService');
const Document = require('../../models/Document');

const OWNER_CO = 'owner-company';
const ATTACKER_CO = 'attacker-company';

const victimDoc = { documentId: 'doc-victim', companyId: OWNER_CO, name: 'Board Minutes Q4' };
const victimVersion = { versionId: 'ver-victim', documentId: 'doc-victim', versionNumber: 3 };

const ATTACKER = { _id: 'atk', userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const SCOPELESS = { _id: 'nil', userId: 'nil', role: 'founder', companyId: null };
const OWNER = { _id: 'own', userId: 'own', role: 'founder', companyId: OWNER_CO };
const SUPERADMIN = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const call = async (fn, user, { params = {}, body = {}, query = {} } = {}) => {
  const req = httpMocks.createRequest({ params, body, query });
  req.user = user;
  const res = httpMocks.createResponse();
  await controller[fn](req, res);
  return res;
};

describe('Issue #899 — document version company ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // The victim's document and version exist and belong to OWNER_CO.
    Document.findOne.mockResolvedValue(victimDoc);
    service.getVersionById.mockResolvedValue(victimVersion);
    service.getVersionHistory.mockResolvedValue([victimVersion]);
    service.getLatestVersion.mockResolvedValue(victimVersion);
    service.getVersionByNumber.mockResolvedValue(victimVersion);
    service.compareVersions.mockResolvedValue({ diff: 'secret' });
    service.restoreVersion.mockResolvedValue(victimVersion);
    service.archiveVersion.mockResolvedValue(victimVersion);
    service.deleteVersion.mockResolvedValue(true);
    service.publishVersion.mockResolvedValue(victimVersion);
    service.updateVersionMetadata.mockResolvedValue(victimVersion);
    service.createVersion.mockResolvedValue(victimVersion);
    service.downloadVersionContent.mockResolvedValue({
      data: Buffer.from('CONFIDENTIAL BOARD MINUTES'),
      contentType: 'application/pdf',
      fileName: 'minutes.pdf',
      fileSize: 26
    });
  });

  // ── the raw file download: the worst instance ────────────────────────────
  describe('downloadVersion', () => {
    it('denies a founder at another company and streams NO bytes', async () => {
      const res = await call('downloadVersion', ATTACKER, { params: { versionId: 'ver-victim' } });

      expect(res.statusCode).toBe(404);
      expect(service.downloadVersionContent).not.toHaveBeenCalled();
      // No download headers may have been set.
      expect(res.getHeader('Content-Disposition')).toBeUndefined();
    });

    it('denies a scopeless caller', async () => {
      const res = await call('downloadVersion', SCOPELESS, { params: { versionId: 'ver-victim' } });

      expect(res.statusCode).toBe(403);
      expect(service.downloadVersionContent).not.toHaveBeenCalled();
    });

    it('allows the owning company', async () => {
      const res = await call('downloadVersion', OWNER, { params: { versionId: 'ver-victim' } });

      expect(res.statusCode).toBe(200);
      expect(service.downloadVersionContent).toHaveBeenCalledWith('ver-victim');
    });

    it('allows super_admin platform-wide', async () => {
      const res = await call('downloadVersion', SUPERADMIN, { params: { versionId: 'ver-victim' } });
      expect(res.statusCode).toBe(200);
    });
  });

  // ── versionId-keyed reads ────────────────────────────────────────────────
  describe('versionId-keyed reads', () => {
    it('getVersionById denies another company', async () => {
      const res = await call('getVersionById', ATTACKER, { params: { versionId: 'ver-victim' } });
      expect(res.statusCode).toBe(404);
    });

    it('getVersionById allows the owning company', async () => {
      const res = await call('getVersionById', OWNER, { params: { versionId: 'ver-victim' } });
      expect(res.statusCode).toBe(200);
    });

    // Both sides of a comparison must be authorized, or a caller could diff
    // their own version against a foreign one and read it out of the result.
    it('compareVersions authorizes BOTH versions', async () => {
      const res = await call('compareVersions', ATTACKER, {
        params: { versionId1: 'ver-victim', versionId2: 'ver-victim' }
      });

      expect(res.statusCode).toBe(404);
      expect(service.compareVersions).not.toHaveBeenCalled();
    });

    it('compareVersions denies when only the SECOND side is foreign', async () => {
      // First resolves to the attacker's own document, second to the victim's.
      Document.findOne
        .mockResolvedValueOnce({ documentId: 'doc-mine', companyId: ATTACKER_CO })
        .mockResolvedValueOnce(victimDoc);

      const res = await call('compareVersions', ATTACKER, {
        params: { versionId1: 'ver-mine', versionId2: 'ver-victim' }
      });

      expect(res.statusCode).toBe(404);
      expect(service.compareVersions).not.toHaveBeenCalled();
    });
  });

  // ── versionId-keyed writes ───────────────────────────────────────────────
  describe('versionId-keyed writes', () => {
    it.each([
      ['restoreVersion', 'restoreVersion'],
      ['archiveVersion', 'archiveVersion'],
      ['deleteVersion', 'deleteVersion'],
      ['publishVersion', 'publishVersion'],
      ['updateVersionMetadata', 'updateVersionMetadata']
    ])('%s denies another company and performs NO write', async (_l, fn) => {
      const res = await call(fn, ATTACKER, {
        params: { versionId: 'ver-victim' },
        body: { metadata: {}, author: 'atk' }
      });

      expect(res.statusCode).toBe(404);
      expect(service[fn]).not.toHaveBeenCalled();
    });

    it('deleteVersion allows the owning company', async () => {
      const res = await call('deleteVersion', OWNER, { params: { versionId: 'ver-victim' } });
      expect(service.deleteVersion).toHaveBeenCalled();
      expect(res.statusCode).not.toBe(404);
    });
  });

  // ── documentId-keyed handlers ────────────────────────────────────────────
  describe('documentId-keyed handlers', () => {
    it.each([
      ['getVersionHistory', 'getVersionHistory'],
      ['getLatestVersion', 'getLatestVersion']
    ])('%s denies another company', async (_l, fn) => {
      const res = await call(fn, ATTACKER, { params: { documentId: 'doc-victim' } });

      expect(res.statusCode).toBe(404);
      expect(service[fn]).not.toHaveBeenCalled();
    });

    it('getVersionByNumber denies another company', async () => {
      const res = await call('getVersionByNumber', ATTACKER, {
        params: { documentId: 'doc-victim', versionNumber: '2' }
      });

      expect(res.statusCode).toBe(404);
      expect(service.getVersionByNumber).not.toHaveBeenCalled();
    });

    it('getVersionHistory allows the owning company', async () => {
      const res = await call('getVersionHistory', OWNER, { params: { documentId: 'doc-victim' } });
      expect(res.statusCode).toBe(200);
    });

    it('404s when the parent document does not exist', async () => {
      Document.findOne.mockResolvedValue(null);
      const res = await call('getVersionHistory', OWNER, { params: { documentId: 'nope' } });

      expect(res.statusCode).toBe(404);
      expect(service.getVersionHistory).not.toHaveBeenCalled();
    });

    // Issue #984: previously asserted that a document with no companyId was
    // readable by any caller. That was the #970 bug — and documents are the
    // table where downloadVersion streams raw file bytes, so an untenanted row
    // meant another company's file contents.
    it('REFUSES a document whose tenancy cannot be determined', async () => {
      Document.findOne.mockResolvedValue({ documentId: 'doc-legacy' });
      const res = await call('getVersionHistory', OWNER, { params: { documentId: 'doc-legacy' } });

      expect(res.statusCode).toBe(404);
    });
  });

  // ── createVersion: documentId comes from the BODY ────────────────────────
  describe('createVersion', () => {
    const withFile = (user, documentId) => {
      const req = httpMocks.createRequest({ body: { documentId, changeSummary: 's', author: 'a' } });
      req.user = user;
      req.file = { buffer: Buffer.from('x'), originalname: 'f.pdf', mimetype: 'application/pdf' };
      const res = httpMocks.createResponse();
      return controller.createVersion(req, res).then(() => res);
    };

    it('denies attaching a version to another company document, and writes NOTHING', async () => {
      const res = await withFile(ATTACKER, 'doc-victim');

      expect(res.statusCode).toBe(404);
      expect(service.createVersion).not.toHaveBeenCalled();
    });

    it('denies a scopeless caller', async () => {
      const res = await withFile(SCOPELESS, 'doc-victim');

      expect(res.statusCode).toBe(403);
      expect(service.createVersion).not.toHaveBeenCalled();
    });

    it('allows the owning company', async () => {
      const res = await withFile(OWNER, 'doc-victim');

      expect(res.statusCode).toBe(201);
      expect(service.createVersion).toHaveBeenCalled();
    });

    it('still requires a documentId', async () => {
      const req = httpMocks.createRequest({ body: {} });
      req.user = OWNER;
      req.file = { buffer: Buffer.from('x'), originalname: 'f.pdf', mimetype: 'application/pdf' };
      const res = httpMocks.createResponse();
      await controller.createVersion(req, res);

      expect(res.statusCode).toBe(400);
    });
  });

  // No denied response may carry the victim's document name or file content.
  describe('no leakage in denied responses', () => {
    it.each([
      ['getVersionById', { versionId: 'ver-victim' }],
      ['getVersionHistory', { documentId: 'doc-victim' }],
      ['downloadVersion', { versionId: 'ver-victim' }]
    ])('%s leaks nothing when denied', async (fn, params) => {
      const res = await call(fn, ATTACKER, { params });
      const raw = res._getData();
      const serialized = typeof raw === 'string' ? raw : JSON.stringify(raw);

      expect(serialized).not.toContain('Board Minutes Q4');
      expect(serialized).not.toContain('CONFIDENTIAL');
    });
  });
});
