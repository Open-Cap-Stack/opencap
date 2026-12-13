'use strict';

/**
 * Issue #2109 — document version ordering is LEXICOGRAPHIC, so a document with
 * ten or more versions archives its two NEWEST versions and serves a stale one
 * as current.
 *
 * `models/DocumentVersion.js:27` declares
 * `versionNumber: { type: 'number', required: true, default: 1 }`, but a
 * declared type is not enforced at the ZeroDB layer (#1189) and real rows come
 * back as STRINGS (#1220, measured against live production data). Both query
 * paths then compare the raw value:
 *
 *   remote — `databaseAdapter.find` forwards `sort` to
 *            `zerodbService.queryTable:750`, which puts it on the wire body for
 *            ZeroDB to order over JSON text.
 *   local  — `zerodbService._localQuery` sorts with bare `<` / `>` on
 *            `row_data[key]` (zerodbService.js:2637-2638).
 *
 * THIS IS THE THIRD FAILURE MODE #1892 NAMED AND LEFT OPEN, verbatim from
 * `services/documentVersionService.js:87-88`:
 *
 *     //   '11' > '9'  false  and a genuine v11 ranks below a genuine v9 —
 *     //                      #1220's comparison bug, present independently
 *
 * #1892 fixed the WRITE side (a bare `+ 1` that corrupted '3' -> '31'). That
 * stops new corruption and does nothing about the ordering of legitimate
 * values. So unlike #1892, this needs NO corrupted row: it reproduces on
 * entirely clean data, at v10.
 *
 * MEASURED — 11 clean versions, `keepLatest = 5`:
 *
 *     lexicographic  9, 8, 7, 6, 5, 4, 3, 2, 11, 10, 1
 *     numeric       11, 10, 9, 8, 7, 6, 5, 4,  3,  2, 1
 *
 *     RETAINED (first 5):  9, 8, 7, 6, 5
 *     ARCHIVED (the rest): 4, 3, 2, 11, 10, 1     <- v11 and v10 archived
 *
 * Five sort sites, three distinct harms:
 *
 *   :454  archiveOldVersions  archives the NEWEST versions — data loss
 *   :218  getLatestVersion    newest content invisible; v9 served as current
 *   :73   createVersion       allocates `latest + 1` from the WRONG latest, so
 *                             it mints a SECOND v10 — a new corruption of the
 *                             sequence, on clean data, after #1892 closed the
 *                             old one
 *   :344  restoreVersion      branches a restore from a stale version
 *   :184  getVersionHistory   history displayed out of order
 *
 * THE FIX SHAPE follows #2075/#2062's precedent in this repo: order in-process
 * by a coerced value rather than delegating to the storage layer, because the
 * remote sort happens inside ZeroDB where neither the type nor the comparison
 * can be corrected from here. `_localQuery`'s comparator is fixed too, so the
 * local/dev path and this suite agree with production rather than masking it.
 */

// The local comparator under test lives in the real service, not the global mock.
jest.unmock('../../services/zerodbService');

const path = require('path');
const fs = require('fs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

describe('#2109 document version ordering is numeric, not lexicographic', () => {
  describe('the local comparator (zerodbService._localQuery)', () => {
    const zerodbService = require('../../services/zerodbService');

    /** Seed the local store with versions whose numbers are STRINGS, as ZeroDB returns them. */
    const seedVersions = (numbers) => {
      zerodbService._localStore = zerodbService._localStore || {};
      zerodbService._localStore.document_versions = numbers.map((n) => ({
        row_id: `row_v${n}`,
        row_data: { documentId: 'DOC-1', versionNumber: String(n), status: 'active' }
      }));
    };

    const orderOf = (result) => {
      const rows = Array.isArray(result) ? result : (result?.data || []);
      return rows.map((r) => r.row_data.versionNumber);
    };

    afterEach(() => {
      if (zerodbService._localStore) delete zerodbService._localStore.document_versions;
    });

    it('orders 11 string version numbers numerically descending', () => {
      seedVersions([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

      const result = zerodbService._localQuery('document_versions', {
        filter: { documentId: 'DOC-1' },
        sort: { versionNumber: -1 },
        limit: 100
      });

      // Lexicographically this was 9,8,7,6,5,4,3,2,11,10,1 — v11 and v10 near
      // the END of a "newest first" ordering.
      expect(orderOf(result)).toEqual(
        ['11', '10', '9', '8', '7', '6', '5', '4', '3', '2', '1']
      );
    });

    it('orders string version numbers numerically ascending', () => {
      seedVersions([1, 2, 9, 10, 11]);

      const result = zerodbService._localQuery('document_versions', {
        filter: { documentId: 'DOC-1' },
        sort: { versionNumber: 1 },
        limit: 100
      });

      expect(orderOf(result)).toEqual(['1', '2', '9', '10', '11']);
    });

    it('still compares genuine strings lexicographically', () => {
      // Load-bearing: this comparator is shared by EVERY sorted read in the
      // application. Names, statuses and ISO dates must keep string ordering —
      // coercing them would be a far wider regression than the bug being fixed.
      zerodbService._localStore = zerodbService._localStore || {};
      zerodbService._localStore.document_versions = [
        { row_id: 'r1', row_data: { documentId: 'DOC-1', title: 'Charter' } },
        { row_id: 'r2', row_data: { documentId: 'DOC-1', title: 'Amendment' } },
        { row_id: 'r3', row_data: { documentId: 'DOC-1', title: 'Bylaws' } }
      ];

      const result = zerodbService._localQuery('document_versions', {
        filter: { documentId: 'DOC-1' },
        sort: { title: 1 },
        limit: 100
      });

      const rows = Array.isArray(result) ? result : (result?.data || []);
      expect(rows.map((r) => r.row_data.title)).toEqual(['Amendment', 'Bylaws', 'Charter']);
    });

    it('still orders ISO date strings correctly', () => {
      zerodbService._localStore = zerodbService._localStore || {};
      zerodbService._localStore.document_versions = [
        { row_id: 'r1', row_data: { documentId: 'DOC-1', createdAt: '2026-03-01T00:00:00.000Z' } },
        { row_id: 'r2', row_data: { documentId: 'DOC-1', createdAt: '2026-11-01T00:00:00.000Z' } },
        { row_id: 'r3', row_data: { documentId: 'DOC-1', createdAt: '2026-07-01T00:00:00.000Z' } }
      ];

      const result = zerodbService._localQuery('document_versions', {
        filter: { documentId: 'DOC-1' },
        sort: { createdAt: -1 },
        limit: 100
      });

      const rows = Array.isArray(result) ? result : (result?.data || []);
      expect(rows.map((r) => r.row_data.createdAt.slice(0, 7)))
        .toEqual(['2026-11', '2026-07', '2026-03']);
    });

    it('keeps #1676 missing-key-sorts-last in both directions', () => {
      // #1676 made this a TOTAL comparator and deliberately put missing keys
      // LAST regardless of direction: "no version" is not "version zero", and a
      // -1 sort meaning "newest first" must not surface unnumbered rows on top.
      zerodbService._localStore = zerodbService._localStore || {};
      zerodbService._localStore.document_versions = [
        { row_id: 'r1', row_data: { documentId: 'DOC-1', versionNumber: '2' } },
        { row_id: 'r2', row_data: { documentId: 'DOC-1' } },
        { row_id: 'r3', row_data: { documentId: 'DOC-1', versionNumber: '10' } }
      ];

      for (const dir of [-1, 1]) {
        const result = zerodbService._localQuery('document_versions', {
          filter: { documentId: 'DOC-1' },
          sort: { versionNumber: dir },
          limit: 100
        });
        const rows = Array.isArray(result) ? result : (result?.data || []);
        const last = rows[rows.length - 1];
        expect(last.row_data.versionNumber).toBeUndefined();
      }
    });

    it('does not coerce a numeric-looking string against a non-numeric one', () => {
      // A mixed column must not reorder its genuine strings. Coercion applies
      // only when BOTH operands are numeric-looking; otherwise the existing
      // string comparison stands.
      zerodbService._localStore = zerodbService._localStore || {};
      zerodbService._localStore.document_versions = [
        { row_id: 'r1', row_data: { documentId: 'DOC-1', label: 'draft' } },
        { row_id: 'r2', row_data: { documentId: 'DOC-1', label: '10' } },
        { row_id: 'r3', row_data: { documentId: 'DOC-1', label: 'approved' } }
      ];

      const result = zerodbService._localQuery('document_versions', {
        filter: { documentId: 'DOC-1' },
        sort: { label: 1 },
        limit: 100
      });

      const rows = Array.isArray(result) ? result : (result?.data || []);
      // '10' < 'approved' < 'draft' by code point; unchanged from before.
      expect(rows.map((r) => r.row_data.label)).toEqual(['10', 'approved', 'draft']);
    });

    /**
     * `Number('')` and `Number('   ')` are both 0 and both finite, so a naive
     * numeric-looking test (`typeof v === 'string' && Number.isFinite(...)`)
     * would classify blank strings as the number zero. `numericLike` excludes
     * them explicitly.
     *
     * Finding a case that PROVES the exclusion took mutation testing: against
     * only non-negative values the two rules agree exactly, because a blank
     * string sorts first under string ordering AND lowest under numeric
     * ordering (0 <= everything). The rules diverge only once a NEGATIVE value
     * is present — '' is numerically above '-5' but string-wise below it. A
     * test written with [5, '', 10] passes under both rules and proves nothing;
     * the mutant survived exactly that test before this comment was written.
     */
    it('does not treat an empty string as the number zero', () => {
      zerodbService._localStore = zerodbService._localStore || {};
      zerodbService._localStore.document_versions = [
        { row_id: 'r1', row_data: { documentId: 'DOC-1', note: '5' } },
        { row_id: 'r2', row_data: { documentId: 'DOC-1', note: '' } },
        { row_id: 'r3', row_data: { documentId: 'DOC-1', note: '-5' } }
      ];

      const result = zerodbService._localQuery('document_versions', {
        filter: { documentId: 'DOC-1' },
        sort: { note: 1 },
        limit: 100
      });

      const rows = Array.isArray(result) ? result : (result?.data || []);
      // '' is not numeric, so every pair involving it compares as STRINGS, and
      // '' sorts first by code point. '-5' vs '5' is both-numeric and compares
      // numerically. Treating '' as 0 would instead give '-5', '', '5'.
      expect(rows.map((r) => r.row_data.note)).toEqual(['', '-5', '5']);
    });

    it('does not treat whitespace as the number zero either', () => {
      zerodbService._localStore = zerodbService._localStore || {};
      zerodbService._localStore.document_versions = [
        { row_id: 'r1', row_data: { documentId: 'DOC-1', note: '10' } },
        { row_id: 'r2', row_data: { documentId: 'DOC-1', note: '   ' } },
        { row_id: 'r3', row_data: { documentId: 'DOC-1', note: '-2' } }
      ];

      const result = zerodbService._localQuery('document_versions', {
        filter: { documentId: 'DOC-1' },
        sort: { note: 1 },
        limit: 100
      });

      const rows = Array.isArray(result) ? result : (result?.data || []);
      // Spaces sort below '-' (0x20 < 0x2D). Treating '   ' as 0 would give
      // '-2', '   ', '10'.
      expect(rows.map((r) => r.row_data.note)).toEqual(['   ', '-2', '10']);
    });
  });

  describe('documentVersionService orders in-process, not via the wire sort', () => {
    /**
     * The remote sort is executed inside ZeroDB over JSON text, so it cannot be
     * corrected from this repo. A correctness-critical ordering therefore must
     * not DEPEND on it — the service has to re-order what it receives. These
     * tests hand the adapter a deliberately WRONG order (lexicographic, which
     * is what production returns) and assert the service corrects it.
     */
    let databaseAdapter;
    let documentVersionService;

    const lexicographicRows = (numbers) =>
      [...numbers]
        .map((n) => ({
          row_id: `row_v${n}`,
          documentId: 'DOC-1',
          versionNumber: String(n),
          status: 'active',
          content: `body of v${n}`
        }))
        .sort((a, b) => (a.versionNumber < b.versionNumber ? 1 : a.versionNumber > b.versionNumber ? -1 : 0));

    beforeEach(() => {
      jest.resetModules();
      jest.doMock('../../services/databaseAdapter', () => ({
        find: jest.fn(),
        findOne: jest.fn(),
        findById: jest.fn(),
        findByIdAndUpdate: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
        count: jest.fn().mockResolvedValue(0)
      }));
      jest.doMock('../../services/fileStorageService', () => ({
        uploadFile: jest.fn().mockResolvedValue({ fileKey: 'opencap/documents/DOC-1/v12/charter.pdf' }),
        downloadFile: jest.fn().mockResolvedValue({ data: Buffer.from('body') })
      }));
      databaseAdapter = require('../../services/databaseAdapter');
      documentVersionService = require('../../services/documentVersionService');
    });

    afterEach(() => {
      jest.dontMock('../../services/databaseAdapter');
      jest.dontMock('../../services/fileStorageService');
      jest.resetModules();
    });

    it('getLatestVersion returns v11, not v9', async () => {
      databaseAdapter.find.mockResolvedValue(
        lexicographicRows([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
      );

      const latest = await documentVersionService.getLatestVersion('DOC-1');

      // Lexicographically the first row is v9, and the service used to return
      // `versions[0]` unexamined.
      expect(String(latest.versionNumber)).toBe('11');
    });

    it('archiveOldVersions never archives the newest versions', async () => {
      databaseAdapter.find.mockResolvedValue(
        lexicographicRows([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
      );

      const result = await documentVersionService.archiveOldVersions('DOC-1', { keepLatest: 5 });

      const archived = databaseAdapter.findByIdAndUpdate.mock.calls.map((c) => c[1]);
      // v11..v7 are the five newest and must survive; v6..v1 are archived.
      expect(archived).not.toContain('row_v11');
      expect(archived).not.toContain('row_v10');
      expect(archived).not.toContain('row_v9');
      expect(archived.sort()).toEqual(
        ['row_v1', 'row_v2', 'row_v3', 'row_v4', 'row_v5', 'row_v6'].sort()
      );
      expect(result.archivedCount).toBe(6);
    });

    it('getVersionHistory returns versions in numeric order', async () => {
      databaseAdapter.find.mockResolvedValue(lexicographicRows([1, 9, 10, 11]));

      const history = await documentVersionService.getVersionHistory('DOC-1');
      const rows = Array.isArray(history) ? history : (history?.versions || []);

      expect(rows.map((v) => String(v.versionNumber))).toEqual(['11', '10', '9', '1']);
    });

    it('createVersion numbers the next version 12, not a second 10', async () => {
      // The sharpest consequence: with v9 mis-read as latest, `latest + 1` mints
      // a SECOND v10 alongside the existing one, so getVersionByNumber(10)
      // becomes ambiguous and the sequence is permanently corrupted. That is a
      // NEW corruption on clean data, after #1892 closed the old one.
      databaseAdapter.find.mockResolvedValue(
        lexicographicRows([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
      );
      databaseAdapter.create.mockImplementation((_m, payload) => Promise.resolve(payload));

      // createVersion(documentId, fileBuffer, versionData)
      await documentVersionService.createVersion('DOC-1', Buffer.from('new body'), {
        changeSummary: 'next revision',
        author: 'u1',
        originalFilename: 'charter.pdf',
        mimeType: 'application/pdf'
      });

      const created = databaseAdapter.create.mock.calls
        .map((c) => c[1])
        .find((p) => p && p.versionNumber !== undefined);

      expect(created).toBeDefined();
      expect(Number(created.versionNumber)).toBe(12);
    });

    it('restoreVersion numbers the restored version 12 and links it to v11', async () => {
      // The restore path mints a NEW version numbered from "latest", so a
      // lexicographic latest of v9 allocates a second v10 — the same collision
      // createVersion had, on the path a user reaches precisely when they are
      // trying to recover known-good content. It also writes
      // `previousVersion: rowKey(latestVersion)`, so the history chain would
      // link the restored version to v9 and orphan v10 and v11.
      const rows = lexicographicRows([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      databaseAdapter.find.mockResolvedValue(rows);
      databaseAdapter.findById.mockResolvedValue({
        row_id: 'row_v3',
        documentId: 'DOC-1',
        versionNumber: '3',
        originalFilename: 'charter.pdf',
        mimeType: 'application/pdf',
        storageReference: { fileKey: 'opencap/documents/DOC-1/v3/charter.pdf' },
        metadata: {}
      });
      databaseAdapter.create.mockImplementation((_m, payload) => Promise.resolve(payload));

      await documentVersionService.restoreVersion('row_v3', { author: 'u1' });

      const created = databaseAdapter.create.mock.calls
        .map((c) => c[1])
        .find((p) => p && p.versionNumber !== undefined);

      expect(created).toBeDefined();
      expect(Number(created.versionNumber)).toBe(12);
      // Chained to the genuine newest version, not to the lexicographic one.
      expect(created.previousVersion).toBe('row_v11');
    });

    it('archiveOldVersions is a no-op below the threshold, unchanged', async () => {
      databaseAdapter.find.mockResolvedValue(lexicographicRows([1, 2, 3]));

      const result = await documentVersionService.archiveOldVersions('DOC-1', { keepLatest: 5 });

      expect(result.archivedCount).toBe(0);
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('archiveOldVersions still skips already-archived and deleted rows', async () => {
      const rows = lexicographicRows([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      for (const r of rows) {
        if (r.row_id === 'row_v1') r.status = 'archived';
        if (r.row_id === 'row_v2') r.status = 'deleted';
      }
      databaseAdapter.find.mockResolvedValue(rows);

      const result = await documentVersionService.archiveOldVersions('DOC-1', { keepLatest: 5 });

      const archived = databaseAdapter.findByIdAndUpdate.mock.calls.map((c) => c[1]);
      expect(archived).not.toContain('row_v1');
      expect(archived).not.toContain('row_v2');
      expect(result.archivedCount).toBe(4);
    });
  });

  describe('the #1892 handoff comment is resolved, not left dangling', () => {
    it('no longer describes the comparison bug as unaddressed', () => {
      const src = fs.readFileSync(
        path.join(REPO_ROOT, 'services', 'documentVersionService.js'),
        'utf8'
      );
      // #1892 wrote "present independently" to flag a mode it was NOT fixing.
      // Leaving that phrase behind after fixing it would send the next reader
      // hunting for a live bug that no longer exists.
      expect(src).not.toMatch(/present independently/);
    });
  });
});
