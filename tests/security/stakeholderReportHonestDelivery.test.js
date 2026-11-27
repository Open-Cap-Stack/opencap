/**
 * Issue #2067: two live routes answered 200 with a confident value and then
 * did nothing. This file pins the HONEST-SIGNAL half — the part that needed no
 * product decision — and deliberately does not test a scheduler or a PDF,
 * because neither exists and building them is the decision #2067 leaves open.
 *
 * ============================================================================
 * WHY THE PREVIOUS COVERAGE CERTIFIED THE BUG
 * ============================================================================
 *
 * `tests/unit/services/stakeholderReportService.test.js` had a test titled
 * "should calculate next delivery time" whose entire assertion was
 *
 *     expect(result.nextDeliveryAt).toBeDefined();
 *
 * That passes for ANY value, including a hardcoded "top of the next hour" that
 * ignores the cron argument completely. The test name claimed the behaviour
 * the assertion could not check — so coverage existed, read as green, and the
 * fabricated timestamp survived. The #1635 vacuity shape.
 *
 * Measured before the fix, three materially different crons:
 *
 *     "0 9 1 1 *"    -> 2026-11-27T14:00:00.000Z   (annual, Jan 1 09:00)
 *     "0 0 * * 0"    -> 2026-11-27T14:00:00.000Z   (weekly, Sun midnight)
 *     "30 14 * * *"  -> 2026-11-27T14:00:00.000Z   (daily 14:30)
 *
 * ============================================================================
 * WHAT IS AND IS NOT ASSERTED
 * ============================================================================
 *
 * Asserted: the response no longer claims a delivery time or a live download
 * URL it cannot honour, the limitation is named in the payload, and a REAL
 * stored fileUrl is still passed through so this cannot regress a working
 * download if one is ever implemented.
 *
 * Not asserted: that a report is ever delivered, or that a PDF is produced.
 * Writing those tests would require inventing the feature.
 */

const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');

describe('#2067 scheduled-report and download signals are honest', () => {
  let service;
  let StakeholderReport;

  beforeEach(() => {
    jest.resetModules();

    // Minimal stand-ins so the real service logic runs. Only persistence and
    // the stakeholder lookup are stubbed — the response construction under
    // test is the real code.
    jest.doMock(path.join(repoRoot, 'models/StakeholderReport'), () => ({
      create: jest.fn(async (row) => ({ ...row })),
      findByReportId: jest.fn(),
    }));

    // `findStakeholder` (service :818) resolves through the Stakeholder MODEL,
    // not databaseAdapter — found by reading it rather than guessing, after my
    // first stub mocked the adapter and every call still failed
    // "Stakeholder not found".
    jest.doMock(path.join(repoRoot, 'models/Stakeholder'), () => ({
      findOne: jest.fn(async () => ({
        stakeholderId: 'STK-001',
        companyId: 'COMP-001',
      })),
    }));

    StakeholderReport = require(path.join(repoRoot, 'models/StakeholderReport'));
    service = require(path.join(repoRoot, 'services/stakeholderReportService'));
    // Skip the table-ensure side effect.
    if (service._resetTablesEnsured) service._resetTablesEnsured();
  });

  afterEach(() => jest.restoreAllMocks());

  describe('the ignored-cron stub is gone', () => {
    it('_calculateNextDelivery no longer exists', () => {
      // A function whose parameter cannot affect its output is a trap for the
      // next reader. Removed rather than corrected, because a correct version
      // needs a cron parser AND a scheduler to consume it.
      expect(service._calculateNextDelivery).toBeUndefined();
    });

    it('no fabricated next-hour timestamp is computed anywhere in the service', () => {
      // Pins the shape, not just the name: the old body was
      // `next.setHours(next.getHours() + 1)` followed by zeroing minutes.
      const source = require('fs').readFileSync(
        path.join(repoRoot, 'services/stakeholderReportService.js'), 'utf8'
      );
      // Allow the string inside the explanatory comment, but not live code.
      const codeOnly = source
        .split('\n')
        .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
        .join('\n');
      expect(codeOnly).not.toMatch(/setHours\(\s*\w+\.getHours\(\)\s*\+\s*1\s*\)/);
    });
  });

  describe('scheduleAutomatedDelivery tells the truth', () => {
    const scheduleData = {
      stakeholderId: 'STK-001',
      companyId: 'COMP-001',
      reportType: 'holdings',
      schedule: '0 9 1 * *',
      recipients: ['investor@example.com'],
    };

    /** The Stakeholder model is stubbed in beforeEach; this just invokes. */
    const withStakeholder = (data = scheduleData) =>
      service.scheduleAutomatedDelivery(data);

    it('does NOT return a fabricated nextDeliveryAt', async () => {
      // THE DEFECT. Pre-fix this was a precise ISO timestamp an hour away,
      // identical for every cron, persisted nowhere, with nothing to deliver.
      const result = await withStakeholder();
      expect(result.nextDeliveryAt).toBeNull();
    });

    it('names the missing scheduler in the payload', async () => {
      // So a caller learns the endpoint does not deliver without reading the
      // issue — the #1900 lesson: the silence was the problem, not just the
      // wrongness.
      const result = await withStakeholder();
      expect(result.deliveryScheduled).toBe(false);
      expect(result.deliveryUnavailableReason).toMatch(/scheduler/i);
      expect(result.deliveryUnavailableReason).toMatch(/2067/);
    });

    it('still records the schedule, so the product decision stays open', async () => {
      // Withdrawing the endpoint is one of the two valid answers, and this
      // change must not pre-empt it by discarding the stored row.
      const result = await withStakeholder();
      expect(StakeholderReport.create).toHaveBeenCalledTimes(1);
      const created = StakeholderReport.create.mock.calls[0][0];
      expect(created.schedule).toBe('0 9 1 * *');
      expect(created.recipients).toEqual(['investor@example.com']);
      expect(result.schedule).toBe('0 9 1 * *');
    });

    it('still rejects an invalid cron and an empty recipient list', async () => {
      // The validation #1068 added must be untouched — it is the reason this
      // endpoint is not also a delivery-to-anyone hole.
      await expect(withStakeholder({ ...scheduleData, schedule: 'not-a-cron' }))
        .rejects.toThrow(/schedule/i);
      await expect(withStakeholder({ ...scheduleData, recipients: [] }))
        .rejects.toThrow(/recipient/i);
    });
  });

  describe('downloadReport does not hand back a dead link', () => {
    const completedReport = {
      reportId: 'RPT-1',
      status: 'completed',
      format: 'pdf',
      generatedAt: '2026-01-01T00:00:00.000Z',
    };

    it('returns null and a reason instead of an unmounted /files path', async () => {
      // `/files` is not served (grep -c "'/files'" app.js -> 0), so the old
      // synthesised URL was a guaranteed 404 presented as a download.
      StakeholderReport.findByReportId.mockResolvedValue({ ...completedReport });
      const out = await service.downloadReport('RPT-1');
      expect(out.fileUrl).toBeNull();
      expect(out.downloadAvailable).toBe(false);
      expect(out.downloadUnavailableReason).toMatch(/2067/);
    });

    it('never synthesises a /files URL', async () => {
      StakeholderReport.findByReportId.mockResolvedValue({ ...completedReport });
      const out = await service.downloadReport('RPT-1');
      expect(JSON.stringify(out)).not.toContain('/files/reports');
    });

    it('PASSES THROUGH a real stored fileUrl untouched', async () => {
      // The regression guard that matters: if an artifact generator is ever
      // implemented, this path must keep working. Labelling the synthesised
      // fallback must not break a genuine download.
      StakeholderReport.findByReportId.mockResolvedValue({
        ...completedReport,
        fileUrl: 'https://storage.example.com/reports/RPT-1.pdf',
      });
      const out = await service.downloadReport('RPT-1');
      expect(out.fileUrl).toBe('https://storage.example.com/reports/RPT-1.pdf');
      // No unavailability labels on a report that IS available.
      expect(out.downloadAvailable).toBeUndefined();
      expect(out.downloadUnavailableReason).toBeUndefined();
    });

    it('treats a blank stored fileUrl as absent, not as a URL', async () => {
      StakeholderReport.findByReportId.mockResolvedValue({ ...completedReport, fileUrl: '   ' });
      const out = await service.downloadReport('RPT-1');
      expect(out.fileUrl).toBeNull();
      expect(out.downloadAvailable).toBe(false);
    });

    it('still refuses a report that is not ready, and a missing one', async () => {
      // Pre-existing guards, pinned so the response change did not relax them.
      StakeholderReport.findByReportId.mockResolvedValue({ ...completedReport, status: 'pending' });
      await expect(service.downloadReport('RPT-1')).rejects.toThrow(/not ready/i);

      StakeholderReport.findByReportId.mockResolvedValue(null);
      await expect(service.downloadReport('RPT-404')).rejects.toThrow(/not found/i);
    });
  });

  it('the premise holds: /files is still not served and no scheduler job exists', () => {
    // The two measurements the fix rests on, asserted so that IMPLEMENTING
    // either capability turns this red and forces the labels to be revisited
    // rather than left contradicting reality (#1911 Finding 2).
    const appSource = require('fs').readFileSync(path.join(repoRoot, 'app.js'), 'utf8');
    expect(appSource).not.toMatch(/express\.static[^)]*files/);

    const jobsDir = path.join(repoRoot, 'jobs');
    const jobFiles = require('fs').existsSync(jobsDir)
      ? require('fs').readdirSync(jobsDir).filter((f) => f.endsWith('.js'))
      : [];
    const schedulerExists = jobFiles.some((f) => {
      const src = require('fs').readFileSync(path.join(jobsDir, f), 'utf8');
      return src.includes('StakeholderReport');
    });
    expect(schedulerExists).toBe(false);
  });
});
