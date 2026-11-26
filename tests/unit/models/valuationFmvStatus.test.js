/**
 * Issue #1394 — #1108's FMV guard is forward-only, so a valuation already in
 * `released` with no fair market value stays unplottable and unexplained.
 *
 * ## What the production record actually looks like
 *
 * Audited `val_353464ca-1630-4e9b-a8ec-227d836b5f40` (ainative-studio, status
 * `released`) read-only against production. Confirming and extending the
 * issue's findings:
 *
 *   - `fairMarketValue`, `postMoneyValuation`, `amount` — all ABSENT.
 *   - `aiReconciliation`, `aiReport`, `aiDCFResult`, `aiOPMResult`,
 *     `aiSelectedComparables`, `financialInputs` — ALL ABSENT.
 *   - `documents` — empty array.
 *   - `statusHistory` — contains ONLY the `requested` entry, while `status`
 *     reads `released`.
 *
 * So the AI pipeline never ran on this record and the intermediate workflow
 * transitions were never recorded: it was advanced by direct writes
 * (`accountantSignatureRecord.userAgent` is `curl/8.7.1`). That rules out the
 * issue's option 1 — there is no stored figure to recover, and the #1216
 * recovery path (`aiReconciliation.finalFmvPerShare`) finds nothing either.
 * Inventing a number for a signed 409A is not an option.
 *
 * ## What this implements: the issue's option 2
 *
 * Make the absence EXPLICIT rather than silent. The history projection now
 * reports an `fmvStatus` alongside `fairMarketValue`, so a consumer can say
 * "FMV not recorded" for a released record instead of contributing nothing to a
 * chart and leaving the UI to contradict the list beside it — which is what
 * made #1216 look like a filter bug.
 *
 * Deliberately NOT done here, per the issue's own out-of-scope note: the chart
 * filter is not relaxed to accept null or zero. Plotting $0.00/share for a
 * released 409A is worse than an honest empty state, and #1108 rejects zero for
 * exactly that reason.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn(),
  isInitialized: jest.fn().mockReturnValue(true),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn(), get: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const Valuation409A = require('../../../models/Valuation409A');

const COMPANY = 'ainative-studio';

const serveRows = (rows) => {
  jest.spyOn(Valuation409A, 'find').mockResolvedValue(rows);
};

/** The real production record's shape, as audited. */
const releasedWithNoFmv = () => ({
  valuationId: 'val_353464ca-1630-4e9b-a8ec-227d836b5f40',
  companyId: COMPANY,
  status: 'released',
  effectiveDate: '2026-05-17',
  reason: 'other',
  createdAt: '2026-05-18T09:34:33.670Z',
  accountantSignedAt: '2026-06-03T06:12:18.446Z',
  releasedToCompanyAt: '2026-06-03T06:12:30.000Z'
  // No fairMarketValue, no aiReconciliation, no aiReport. Nothing to recover.
});

describe('Issue #1394: a released valuation with no FMV must say so', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('flags a released record with no recoverable FMV as not_recorded', async () => {
    serveRows([releasedWithNoFmv()]);

    const [row] = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(row.fairMarketValue).toBeNull();
    // The point of the issue: the absence is now explicit and attributable,
    // rather than an unexplained gap a chart silently drops.
    expect(row.fmvStatus).toBe('not_recorded');
  });

  it('distinguishes "not recorded" from "not yet valued"', async () => {
    // A `requested` valuation legitimately has no FMV yet — that is the
    // workflow working. A `released` one with none is a defect in the record.
    // Collapsing both to "no data" is what made #1216 unreadable.
    serveRows([
      releasedWithNoFmv(),
      {
        valuationId: 'val_18b2cc9d-ae62-43a4-8e6b-8f6b662f8d55',
        companyId: COMPANY,
        status: 'requested',
        effectiveDate: '2026-10-10',
        createdAt: '2026-10-10T00:00:00.000Z'
      }
    ]);

    const rows = await Valuation409A.getCompanyValuationHistory(COMPANY);
    const byStatus = Object.fromEntries(rows.map(r => [r.status, r]));

    // The released record: signed off with no FMV ever persisted — a defect.
    expect(byStatus.released.fmvStatus).toBe('not_recorded');
    // The requested one: legitimately not valued yet — the workflow working.
    expect(byStatus.requested.fmvStatus).toBe('pending');
  });

  it('reports recorded when the record carries a real FMV', async () => {
    serveRows([{ ...releasedWithNoFmv(), fairMarketValue: 4.25 }]);

    const [row] = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(row.fairMarketValue).toBe(4.25);
    expect(row.fmvStatus).toBe('recorded');
  });

  it('reports recorded when the FMV is recovered from aiReconciliation (#1216)', async () => {
    // The #1216 recovery path still counts as recorded — the figure is real and
    // was persisted, just under a different key.
    serveRows([{
      ...releasedWithNoFmv(),
      aiReconciliation: { finalFmvPerShare: 4.2516 }
    }]);

    const [row] = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(row.fairMarketValue).toBe(4.2516);
    expect(row.fmvStatus).toBe('recorded');
  });

  it('treats every post-approval status with no FMV as not_recorded', async () => {
    // `accountant_approved` is already past the point where #1108 requires an
    // FMV, so a record sitting there without one is the same defect.
    for (const status of ['released', 'accountant_approved', 'completed']) {
      serveRows([{ ...releasedWithNoFmv(), status }]);
      // eslint-disable-next-line no-await-in-loop
      const [row] = await Valuation409A.getCompanyValuationHistory(COMPANY);
      expect(row.fmvStatus).toBe('not_recorded');
      jest.restoreAllMocks();
    }
  });

  it('treats pre-approval statuses with no FMV as pending', async () => {
    for (const status of ['requested', 'in_progress', 'accountant_review', 'draft']) {
      serveRows([{ ...releasedWithNoFmv(), status }]);
      // eslint-disable-next-line no-await-in-loop
      const [row] = await Valuation409A.getCompanyValuationHistory(COMPANY);
      expect(row.fmvStatus).toBe('pending');
      jest.restoreAllMocks();
    }
  });

  it('still returns every valuation, plottable or not', async () => {
    // Regression guard from #1216: this endpoint doubles as the audit trail, so
    // unplottable records must not be filtered out.
    serveRows([
      releasedWithNoFmv(),
      { ...releasedWithNoFmv(), valuationId: 'val_ok', fairMarketValue: 4.25 }
    ]);

    const rows = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(rows).toHaveLength(2);
    expect(rows.map(r => r.fmvStatus).sort()).toEqual(['not_recorded', 'recorded']);
  });

  it('does not invent or default a value for the unrecorded record', async () => {
    // The whole compliance point: no number appears where none was reviewed.
    serveRows([releasedWithNoFmv()]);

    const [row] = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(row.fairMarketValue).toBeNull();
    expect(row.fairMarketValue).not.toBe(0);
  });

  it('keeps the fields a detail view and chart already relied on', async () => {
    serveRows([{ ...releasedWithNoFmv(), expirationDate: '2027-05-17' }]);

    const [row] = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(row.valuationId).toBe('val_353464ca-1630-4e9b-a8ec-227d836b5f40');
    expect(row.status).toBe('released');
    expect(row.effectiveDate).toBe('2026-05-17');
    expect(row.expirationDate).toBe('2027-05-17');
    expect(row.reason).toBe('other');
    expect(row.createdAt).toBeTruthy();
  });
});
