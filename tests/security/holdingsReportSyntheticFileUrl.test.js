'use strict';

/**
 * Issue #2067 remainder — the holdings report WRITES a synthetic `fileUrl`, so
 * `downloadReport`'s honest-answer gate can never fire.
 *
 * #2067's earlier fix added a gate to `downloadReport`
 * (`services/stakeholderReportService.js:1350`):
 *
 *     const hasStoredFile = typeof report.fileUrl === 'string' && report.fileUrl.trim() !== '';
 *     if (hasStoredFile) { return { ..., fileUrl: report.fileUrl, ... }; }
 *     // otherwise: fileUrl null, downloadAvailable false, reason given
 *
 * That gate is correct, and its reasoning is explicit: pass through a real
 * stored URL untouched so a working download is never regressed, and label the
 * absence instead of handing back a dead link.
 *
 * But `generateHoldingsReport` (`:931`) writes one unconditionally:
 *
 *     fileUrl: `/files/reports/${reportId}.${format}`
 *
 * So `hasStoredFile` is ALWAYS true for a holdings report, the honest branch is
 * unreachable, and `downloadReport` keeps returning a guaranteed 404 — the
 * exact behaviour the gate was added to stop. The gate is not wrong; this
 * upstream writer defeats it.
 *
 * WHY THE URL IS A GUARANTEED 404, from #2067's measurement:
 *
 *   - `/files` is not served by this app. `grep -c "'/files'" app.js` is 0,
 *     there is no static mount, and `public/` has no `reports/` directory.
 *   - no PDF is generated on this path: `format` claims `'pdf'` while `data`
 *     holds JSON.
 *
 * So the field was never a reference to anything. Removing the write is not a
 * feature decision — it is deleting a value that was synthesised from a
 * template string and pointed at an unmounted route. Whether to BUILD the
 * artifact remains #2067's open product question, and the gate already handles
 * the day it is built: a genuine stored `fileUrl` still passes through.
 *
 * `fileUrl` stays DECLARED on `models/StakeholderReport` for exactly that
 * reason — this removes a fabricated write, not the capability.
 */

const service = require('../../services/stakeholderReportService');
const Stakeholder = require('../../models/Stakeholder');
const EquityGrant = require('../../models/EquityGrant');
const StakeholderReport = require('../../models/StakeholderReport');

jest.mock('../../models/Stakeholder');
jest.mock('../../models/EquityGrant');
jest.mock('../../models/StakeholderReport');
jest.mock('../../models/Valuation409A', () => ({ find: jest.fn().mockResolvedValue([]) }));
// `generate*Report` calls `ensureTables`, which issues a real `createTable` and
// 401s without a credential (#1409).
jest.mock('../../services/zerodbService', () => ({
  createTable: jest.fn().mockResolvedValue({}),
  queryTable: jest.fn().mockResolvedValue({ data: [] }),
  insertRow: jest.fn().mockResolvedValue({}),
  initialized: true
}));
jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn().mockResolvedValue(null),
  create: jest.fn().mockResolvedValue({})
}));

const CO = 'COMP-1';
const STK = 'STK-1';

describe('#2067 remainder — the holdings report writes no synthetic fileUrl', () => {
  let persisted;

  beforeEach(() => {
    jest.clearAllMocks();
    persisted = undefined;
    Stakeholder.findOne = jest.fn().mockResolvedValue({
      stakeholderId: STK, companyId: CO, name: 'Test Holder'
    });
    EquityGrant.find = jest.fn().mockResolvedValue([
      { employeeId: STK, companyId: CO, numberOfShares: '75000' }
    ]);
    // Capture AND echo: the service returns what it persisted, so a mock that
    // swallows the record leaves the assertions reading `undefined`.
    StakeholderReport.create = jest.fn(async (r) => { persisted = r; return r; });
    StakeholderReport.getStakeholderReports = jest.fn().mockResolvedValue([]);
  });

  describe('the write side', () => {
    it('does not persist a fabricated /files URL', async () => {
      await service.generateHoldingsReport(STK, CO);

      expect(persisted).toBeDefined();
      // The specific fabricated shape, named so a regression is unmistakable.
      //
      // Asserted via String() rather than `.not.toMatch()` directly: Jest's
      // toMatch THROWS on a non-string receiver, so once the field is correctly
      // absent the negated matcher fails on `undefined` instead of passing.
      // That would have been a test which only passes while the bug exists.
      expect(String(persisted.fileUrl)).not.toMatch(/^\/files\/reports\//);
    });

    it('persists no fileUrl at all, rather than an empty string', async () => {
      // An empty string would also defeat the gate's `.trim() !== ''` check in
      // the right direction, but it would be a stored value that means nothing.
      // Absent is the honest representation of "no artifact exists".
      await service.generateHoldingsReport(STK, CO);

      expect(persisted.fileUrl).toBeUndefined();
    });

    it('still persists the rest of the report record unchanged', async () => {
      // Must-not-regress: this removes one fabricated field, not the record.
      await service.generateHoldingsReport(STK, CO);

      expect(persisted.reportId).toBeDefined();
      expect(persisted.stakeholderId).toBe(STK);
      expect(persisted.companyId).toBe(CO);
      expect(persisted.reportType).toBe('holdings');
      expect(persisted.status).toBe('completed');
      expect(persisted.data).toBeDefined();
      // `fileName` and `format` are untouched: they describe what an artifact
      // WOULD be called, which is not the same claim as "it exists at this URL".
      expect(persisted.fileName).toMatch(/^holdings_Report_/);
      expect(persisted.format).toBeDefined();
    });
  });

  describe('the gate it was defeating now fires', () => {
    const storedReport = (overrides = {}) => ({
      reportId: 'RPT-1',
      stakeholderId: STK,
      companyId: CO,
      status: 'completed',
      format: 'pdf',
      generatedAt: '2026-11-27T00:00:00.000Z',
      ...overrides
    });

    it('downloadReport reports downloadAvailable:false for a holdings report', async () => {
      // The end-to-end point of this change: before it, `hasStoredFile` was
      // always true for a holdings report and this branch was unreachable.
      StakeholderReport.findByReportId = jest.fn().mockResolvedValue(storedReport());

      const r = await service.downloadReport('RPT-1');

      expect(r.fileUrl).toBeNull();
      expect(r.downloadAvailable).toBe(false);
      expect(r.downloadUnavailableReason).toMatch(/nothing to download/i);
    });

    it('STILL passes through a genuine stored fileUrl untouched', async () => {
      // The gate's own stated requirement, and the reason this fix cannot
      // regress a working download if the artifact is ever built.
      StakeholderReport.findByReportId = jest.fn().mockResolvedValue(
        storedReport({ fileUrl: 'https://cdn.example.com/reports/RPT-1.pdf' })
      );

      const r = await service.downloadReport('RPT-1');

      expect(r.fileUrl).toBe('https://cdn.example.com/reports/RPT-1.pdf');
      expect(r.downloadAvailable).toBeUndefined();
    });

    it('treats a whitespace-only stored fileUrl as absent', async () => {
      StakeholderReport.findByReportId = jest.fn().mockResolvedValue(
        storedReport({ fileUrl: '   ' })
      );

      const r = await service.downloadReport('RPT-1');

      expect(r.fileUrl).toBeNull();
      expect(r.downloadAvailable).toBe(false);
    });
  });

  it('leaves fileUrl DECLARED on the model', () => {
    // This removes a fabricated write, not the capability. Dropping the field
    // would make building the artifact later a schema change as well as a
    // feature, and #2067's product question is still open.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'models', 'StakeholderReport.js'), 'utf8'
    );

    expect(src).toMatch(/fileUrl/);
  });
});
