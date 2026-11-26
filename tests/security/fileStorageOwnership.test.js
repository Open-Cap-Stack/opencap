'use strict';

/**
 * Issue #1074 — file storage had no company scoping on any by-ID handler
 *
 * A grep for every ownership primitive in controllers/fileStorageController.js
 * returned ZERO. Eight handlers resolved a file by `:id` alone:
 * downloadFile (raw bytes), getPresignedUrl, getFileMetadata,
 * updateFileMetadata, deleteFile, createVersion, getVersionHistory,
 * restoreVersion.
 *
 * TWO CASES DESERVE SEPARATE TREATMENT
 *
 * getPresignedUrl returns a SIGNED URL. A successful cross-tenant call minted
 * a credential that kept working after the request ended and outside the scope
 * of any later fix — so unlike the others it leaks durably, not just at
 * request time. Its assertion therefore checks the URL was never minted.
 *
 * searchFiles (not in the issue title, found by enumerating exports) took
 * arbitrary `criteria` from the body with no company scoping at all — a bulk
 * cross-tenant metadata search needing no id guessing, which is broader than
 * the by-ID gaps the issue was filed for.
 *
 * WHERE TENANCY LIVES — AND WHY THE OBVIOUS FIX WOULD DENY EVERYTHING
 *
 * uploadFile persists `{ ...metadata, companyId, uploadedBy, ... }` as
 * `file_metadata`, and getFileMetadata surfaces that blob as `metadata`. So the
 * company is `metadata.companyId` — NESTED. Passing the raw metadata object to
 * isCompanyScopeSatisfied would find no tenancy under any #970 alias and
 * correctly deny EVERY file to EVERYONE: the right default with the wrong
 * outcome, and the taxDocumentController/SPV.js trap from #1007.
 *
 * The fixtures below therefore use nested metadata deliberately, and a case
 * asserts the owner still reaches their own file — which is what would break
 * if someone "simplified" the lift away.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/fileStorageService', () => ({
  getFileMetadata: jest.fn(),
  downloadFile: jest.fn(),
  getPresignedUrl: jest.fn(),
  updateFileMetadata: jest.fn(),
  deleteFile: jest.fn(),
  createVersion: jest.fn(),
  getVersionHistory: jest.fn(),
  restoreVersion: jest.fn(),
  searchFilesByMetadata: jest.fn(),
  listFiles: jest.fn(),
}));

const fileStorageService = require('../../services/fileStorageService');
const controller = require('../../controllers/fileStorageController');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

// Nested companyId — the real shape uploadFile produces.
const VICTIM_FILE = {
  id: 'file-victim',
  fileName: 'cap-table-2026.xlsx',
  contentType: 'application/vnd.ms-excel',
  size: 4096,
  metadata: { companyId: VICTIM_CO, uploadedBy: 'victim-user', marker: 'VICTIM_FILE_MARKER' },
};

const ATTACKER = { userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const OWNER = { userId: 'own', role: 'founder', companyId: VICTIM_CO };
const SCOPELESS = { userId: 'nil', role: 'founder', companyId: null };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: null };

const mkRes = () => {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  res.setHeader = jest.fn((k, v) => { res.headers[k] = v; });
  return res;
};

const call = async (handler, user, { params = {}, query = {}, body = {}, file } = {}) => {
  const res = mkRes();
  await controller[handler]({ params, query, body, user, file }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  fileStorageService.getFileMetadata.mockResolvedValue(VICTIM_FILE);
  fileStorageService.downloadFile.mockResolvedValue({
    data: Buffer.from('SECRET_FILE_BYTES'), size: 17, contentType: 'application/octet-stream',
  });
  fileStorageService.getPresignedUrl.mockResolvedValue({ url: 'https://signed.example/LEAKED_URL' });
  fileStorageService.deleteFile.mockResolvedValue({ deleted: true });
  fileStorageService.updateFileMetadata.mockResolvedValue({ ...VICTIM_FILE });
  fileStorageService.createVersion.mockResolvedValue({ version: 2 });
  fileStorageService.getVersionHistory.mockResolvedValue([{ version: 1 }]);
  fileStorageService.restoreVersion.mockResolvedValue({ restored: true });
  fileStorageService.searchFilesByMetadata.mockResolvedValue({ files: [VICTIM_FILE], total: 1 });
});

describe('Issue #1074 — file storage company ownership', () => {
  describe('downloadFile: the bytes must not be served', () => {
    it('refuses a cross-company caller and streams nothing', async () => {
      const res = await call('downloadFile', ATTACKER, { params: { id: 'file-victim' } });

      // 404 not 403: file ids must not be enumerable.
      expect(res.statusCode).toBe(404);
      expect(fileStorageService.downloadFile).not.toHaveBeenCalled();
      expect(String(res.body)).not.toContain('SECRET_FILE_BYTES');
    });

    it('still serves the owning company its own file', async () => {
      const res = await call('downloadFile', OWNER, { params: { id: 'file-victim' } });

      expect(res.statusCode).toBe(200);
      expect(fileStorageService.downloadFile).toHaveBeenCalled();
    });
  });

  describe('getPresignedUrl: the credential outlives the request', () => {
    it('never mints a URL for another company\'s file', async () => {
      const res = await call('getPresignedUrl', ATTACKER, { params: { id: 'file-victim' } });

      expect(res.statusCode).toBe(404);
      // The decisive assertion for this handler. A refusal AFTER minting would
      // have already issued a working credential that no later fix can revoke.
      expect(fileStorageService.getPresignedUrl).not.toHaveBeenCalled();
      expect(JSON.stringify(res.body)).not.toContain('LEAKED_URL');
    });
  });

  describe('destructive and mutating handlers change nothing when refused', () => {
    it.each([
      ['deleteFile', 'deleteFile', {}],
      ['updateFileMetadata', 'updateFileMetadata', { metadata: { tampered: true } }],
      ['restoreVersion', 'restoreVersion', { version: 1 }],
    ])('%s does not touch another company\'s file', async (handler, serviceFn, body) => {
      const res = await call(handler, ATTACKER, { params: { id: 'file-victim' }, body });

      expect(res.statusCode).toBe(404);
      expect(fileStorageService[serviceFn]).not.toHaveBeenCalled();
    });

    it('createVersion does not add a version to another company\'s file', async () => {
      const res = await call('createVersion', ATTACKER, {
        params: { id: 'file-victim' },
        file: { buffer: Buffer.from('x'), originalname: 'x.pdf' },
      });

      expect(res.statusCode).toBe(404);
      expect(fileStorageService.createVersion).not.toHaveBeenCalled();
    });
  });

  describe('metadata and history reads', () => {
    it.each(['getFileMetadata', 'getVersionHistory'])('%s discloses nothing', async (handler) => {
      const res = await call(handler, ATTACKER, { params: { id: 'file-victim' } });

      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('VICTIM_FILE_MARKER');
      expect(JSON.stringify(res.body)).not.toContain('cap-table-2026');
    });
  });

  describe('searchFiles: a bulk leak needing no id', () => {
    it('pins the caller\'s company over any client-supplied value', async () => {
      await call('searchFiles', ATTACKER, {
        body: { criteria: { companyId: VICTIM_CO, category: 'legal' } },
      });

      const [criteria] = fileStorageService.searchFilesByMetadata.mock.calls[0];
      // Assigned AFTER the spread, so the client value cannot redirect it.
      expect(criteria.companyId).toBe(ATTACKER_CO);
      expect(criteria.companyId).not.toBe(VICTIM_CO);
      expect(criteria.category).toBe('legal');
    });

    it('returns nothing for a scopeless non-platform caller', async () => {
      const res = await call('searchFiles', SCOPELESS, { body: { criteria: { category: 'legal' } } });

      expect(res.body).toEqual({ files: [], total: 0 });
      expect(fileStorageService.searchFilesByMetadata).not.toHaveBeenCalled();
    });

    it('lets a platform operator search across companies deliberately', async () => {
      await call('searchFiles', PLATFORM, { body: { criteria: { category: 'legal' } } });

      const [criteria] = fileStorageService.searchFilesByMetadata.mock.calls[0];
      expect(criteria.companyId).toBeUndefined();
    });
  });

  describe('nested tenancy is actually resolved (#970 / #1007 trap)', () => {
    it('a file with no companyId anywhere is refused, not served', async () => {
      fileStorageService.getFileMetadata.mockResolvedValue({
        id: 'file-orphan', fileName: 'orphan.pdf', metadata: { marker: 'ORPHAN_MARKER' },
      });

      const res = await call('getFileMetadata', OWNER, { params: { id: 'file-orphan' } });

      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('ORPHAN_MARKER');
    });

    it('the owner reaches their own file despite the company being NESTED', async () => {
      // Anti-vacuity, and the regression test for the lift. If someone passes
      // the raw metadata object to isCompanyScopeSatisfied instead of lifting
      // metadata.companyId, this fails — every file would be denied.
      const res = await call('getFileMetadata', OWNER, { params: { id: 'file-victim' } });

      expect(res.statusCode).toBe(200);
      expect(JSON.stringify(res.body)).toContain('VICTIM_FILE_MARKER');
    });

    it('a platform operator reaches another company\'s file', async () => {
      const res = await call('getFileMetadata', PLATFORM, { params: { id: 'file-victim' } });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('unchanged behaviour', () => {
    it('a genuinely missing file is still 404', async () => {
      fileStorageService.getFileMetadata.mockRejectedValue(new Error('File not found'));

      const res = await call('getFileMetadata', OWNER, { params: { id: 'nope' } });

      expect(res.statusCode).toBe(404);
    });
  });
});
