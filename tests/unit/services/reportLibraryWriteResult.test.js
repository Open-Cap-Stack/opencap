/**
 * Regression tests for the part of issue #961 that #964's adapter fix does not
 * reach.
 *
 * #964 (commit 5a836fa) made databaseAdapter.findById/findByIdAndUpdate/
 * findByIdAndDelete resolve a client-facing business id, which repaired the
 * TenderOffer half of #961 and all of #963. Two gaps were left in the
 * reportLibraryService half:
 *
 * 1. ReportShare was not in the adapter's business-id map, while its siblings
 *    ReportTemplate and ReportCategory were — so revokeShare's write still
 *    matched nothing. Covered by the registry test below plus #964's own guard
 *    once the entry exists.
 *
 * 2. findByIdAndUpdate returns ZeroDB's modified-count object, never the row.
 *    `{ new: true }` is accepted and ignored. updateCategory, updateTemplate
 *    and revokeShare each returned that object straight to the controller,
 *    which assigns it to `data` — so the API answered 200 with a body carrying
 *    none of the record's fields. That is the "silently no-op / data: null"
 *    symptom #961 reports, and it survives the lookup being fixed: the write
 *    now lands, but the caller still cannot see it.
 *
 * These tests assert the service returns the RECORD, and that the write is
 * addressed by the business id the API handed out.
 */

process.env.SKIP_DB_SETUP = 'true';

const ReportLibraryService = require('../../../services/reportLibraryService');

jest.mock('../../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  count: jest.fn()
}));

const databaseAdapter = require('../../../services/databaseAdapter');

// What ZeroDB actually hands back from an update: a count, not a document.
const MODIFIED_COUNT_ONLY = { modified_count: 1, matched_count: 1 };

describe('reportLibraryService returns the updated record, not a write count (#961)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(MODIFIED_COUNT_ONLY);
  });

  describe('updateCategory', () => {
    it('returns the re-read category, so the response body carries its fields', async () => {
      databaseAdapter.findOne
        .mockResolvedValueOnce({ categoryId: 'CAT-A1B2C3D4', name: 'Old Name' })
        .mockResolvedValueOnce({ categoryId: 'CAT-A1B2C3D4', name: 'New Name' });

      const result = await ReportLibraryService.updateCategory('CAT-A1B2C3D4', {
        name: 'New Name'
      });

      expect(result).toEqual(
        expect.objectContaining({ categoryId: 'CAT-A1B2C3D4', name: 'New Name' })
      );
      // The regression: never hand the caller the count object.
      expect(result).not.toHaveProperty('modified_count');
    });

    it('addresses the write by the business id the API returned', async () => {
      databaseAdapter.findOne.mockResolvedValue({ categoryId: 'CAT-A1B2C3D4' });

      await ReportLibraryService.updateCategory('CAT-A1B2C3D4', { name: 'X' });

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'ReportCategory',
        'CAT-A1B2C3D4',
        expect.objectContaining({ name: 'X' }),
        expect.anything()
      );
    });

    it('still rejects an unknown category before writing anything', async () => {
      databaseAdapter.findOne.mockResolvedValue(null);

      await expect(
        ReportLibraryService.updateCategory('CAT-NOSUCH', { name: 'X' })
      ).rejects.toThrow('Category not found');
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('updateTemplate', () => {
    it('returns the re-read template including the bumped version', async () => {
      databaseAdapter.findOne
        .mockResolvedValueOnce({ templateId: 'TPL-A1B2C3D4', version: 1 })
        .mockResolvedValueOnce({ templateId: 'TPL-A1B2C3D4', name: 'Updated', version: 2 });

      const result = await ReportLibraryService.updateTemplate('TPL-A1B2C3D4', {
        name: 'Updated'
      });

      expect(result).toEqual(
        expect.objectContaining({ name: 'Updated', version: 2 })
      );
      expect(result).not.toHaveProperty('modified_count');
    });

    it('writes the incremented version, addressed by templateId', async () => {
      databaseAdapter.findOne.mockResolvedValue({ templateId: 'TPL-A1B2C3D4', version: 4 });

      await ReportLibraryService.updateTemplate('TPL-A1B2C3D4', { name: 'X' });

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'ReportTemplate',
        'TPL-A1B2C3D4',
        expect.objectContaining({ version: 5 }),
        expect.anything()
      );
    });
  });

  describe('revokeShare', () => {
    it('returns the re-read share so the caller can confirm it is revoked', async () => {
      databaseAdapter.findOne
        .mockResolvedValueOnce({ shareId: 'SHR-A1B2C3D4', status: 'active' })
        .mockResolvedValueOnce({ shareId: 'SHR-A1B2C3D4', status: 'revoked' });

      const result = await ReportLibraryService.revokeShare('SHR-A1B2C3D4');

      // Revoking access that reports success while the share stays live is the
      // most consequential of the three, so assert the state, not just a shape.
      expect(result.status).toBe('revoked');
      expect(result).not.toHaveProperty('modified_count');
    });

    it('writes status revoked addressed by shareId', async () => {
      databaseAdapter.findOne.mockResolvedValue({ shareId: 'SHR-A1B2C3D4' });

      await ReportLibraryService.revokeShare('SHR-A1B2C3D4');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'ReportShare',
        'SHR-A1B2C3D4',
        expect.objectContaining({ status: 'revoked' }),
        expect.anything()
      );
    });

    it('still rejects an unknown share before writing anything', async () => {
      databaseAdapter.findOne.mockResolvedValue(null);

      await expect(ReportLibraryService.revokeShare('SHR-NOSUCH')).rejects.toThrow(
        'Share not found'
      );
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });
  });
});

describe('ReportShare is registered in the adapter business-id map (#961)', () => {
  // #964's own guard covers the models it registered. ReportShare was omitted
  // while its two siblings in the same service were included, which left
  // revokeShare's write unable to match a row. Assert the entry exists so the
  // omission cannot silently return.
  it('resolves ReportShare by shareId', () => {
    jest.isolateModules(() => {
      jest.unmock('../../../services/databaseAdapter');
      // eslint-disable-next-line global-require
      const adapter = require('../../../services/databaseAdapter');
      expect(adapter._businessIdField('ReportShare')).toBe('shareId');
      // Siblings, for contrast — all three writers in reportLibraryService
      // must be reachable, not just two of them.
      expect(adapter._businessIdField('ReportTemplate')).toBe('templateId');
      expect(adapter._businessIdField('ReportCategory')).toBe('categoryId');
    });
  });
});
