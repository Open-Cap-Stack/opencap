/**
 * Issue #1216 (Issue 2) — the "Valuation history" panel renders
 * "No valuation history to display" while the lists beside it show two real,
 * successfully-fetched valuations.
 *
 * ## The backend half of that
 *
 * The panel plots valuations that have a usable fair market value. The history
 * endpoint (`GET /valuations/company/:companyId/history` ->
 * `Valuation409A.getCompanyValuationHistory`) projects each record down to a
 * fixed set of fields and reads the FMV from `v.fairMarketValue` alone.
 *
 * Per #1108 that field is frequently ABSENT: `createValuationRequest` writes it
 * only when the caller supplies one, so for a manually-created valuation the
 * key does not exist. Every history row then carries
 * `fairMarketValue: undefined`, the panel finds nothing plottable, and reports
 * no history — while the list endpoint, which returns whole records and does
 * not care about FMV, happily renders the same two valuations. One dataset, two
 * answers about whether it exists.
 *
 * #1108's fix stops NEW records reaching a signed/released state without an
 * FMV, but it deliberately does not invent figures for records that already
 * exist. This closes the other half: where a real computed FMV IS already on
 * the record under a different key, the history projection should find it
 * rather than report a blank.
 *
 * `aiReconciliation.finalFmvPerShare` is that key. The AI agent persists the
 * whole reconciliation object alongside the valuation
 * (`valuation409AAgentService` writes `aiReconciliation: reconciled` in the
 * same `$set` as `fairMarketValue`), so for an AI-generated valuation the
 * figure is recoverable from stored data. This is recovery of a persisted
 * number, NOT a derivation or an estimate — nothing here computes an FMV.
 *
 * What these tests also pin: the projection must keep carrying enough fields
 * for a detail view and a chart, and must not start reporting a number for a
 * record that genuinely has none.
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

/** Drive the model's own find() from a fixed row set. */
const serveRows = (rows) => {
  jest.spyOn(Valuation409A, 'find').mockResolvedValue(rows);
};

describe('Issue #1216: valuation history must surface an FMV that is already stored', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('recovers the FMV from aiReconciliation when fairMarketValue is absent', async () => {
    // The production shape from #1108: no `fairMarketValue` KEY at all, but the
    // AI reconciliation that produced the number is still on the record.
    serveRows([
      {
        valuationId: 'val_353464ca',
        companyId: COMPANY,
        status: 'released',
        effectiveDate: '2026-05-16',
        reason: 'annual_update',
        createdAt: '2026-05-01',
        aiReconciliation: { finalFmvPerShare: 4.2516, weightedEquityValue: 8503200 }
      }
    ]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history).toHaveLength(1);
    expect(history[0].fairMarketValue).toBe(4.2516);
  });

  it('prefers the record\'s own fairMarketValue over the reconciliation', async () => {
    // If both exist, the first-class field wins — it is the one an accountant
    // signed off on and the one a later correction would have been written to.
    serveRows([
      {
        valuationId: 'val_both',
        companyId: COMPANY,
        status: 'released',
        fairMarketValue: 5.0,
        aiReconciliation: { finalFmvPerShare: 4.2516 }
      }
    ]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history[0].fairMarketValue).toBe(5.0);
  });

  it('honours a zero fairMarketValue rather than falling through to the reconciliation', async () => {
    // The falsy-zero trap. A stored 0 is a real (if undesirable) value and must
    // not be silently replaced by a different number — `||` would do exactly
    // that, which is how this bug class survives its own fix.
    serveRows([
      {
        valuationId: 'val_zero',
        companyId: COMPANY,
        status: 'released',
        fairMarketValue: 0,
        aiReconciliation: { finalFmvPerShare: 4.2516 }
      }
    ]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history[0].fairMarketValue).toBe(0);
  });

  it('reports null, not a guess, when no FMV exists anywhere on the record', async () => {
    // A requested/draft valuation genuinely has no FMV yet. The fix must not
    // invent one — the panel correctly showing nothing for this record is the
    // right behaviour, and #1108 is what stops it reaching `released`.
    serveRows([
      {
        valuationId: 'val_requested',
        companyId: COMPANY,
        status: 'requested',
        effectiveDate: '2026-11-01',
        createdAt: '2026-11-01'
      }
    ]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history).toHaveLength(1);
    expect(history[0].fairMarketValue).toBeNull();
  });

  it('ignores a non-numeric reconciliation figure', async () => {
    serveRows([
      {
        valuationId: 'val_bad',
        companyId: COMPANY,
        status: 'released',
        aiReconciliation: { finalFmvPerShare: 'not a number' }
      }
    ]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history[0].fairMarketValue).toBeNull();
  });

  it('still returns every valuation, plottable or not', async () => {
    // The history endpoint is also the audit trail of valuations over time;
    // dropping the ones with no FMV would hide the requested/draft records the
    // /valuations page legitimately lists.
    serveRows([
      { valuationId: 'v1', companyId: COMPANY, status: 'released', fairMarketValue: 4.25 },
      { valuationId: 'v2', companyId: COMPANY, status: 'requested' },
      {
        valuationId: 'v3',
        companyId: COMPANY,
        status: 'released',
        aiReconciliation: { finalFmvPerShare: 3.1 }
      }
    ]);

    const history = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(history).toHaveLength(3);
    expect(history.map(h => h.fairMarketValue)).toEqual([4.25, null, 3.1]);
  });

  it('keeps carrying the fields a detail view and a chart need', async () => {
    // Regression guard on the projection's shape: the panel needs a date and a
    // status, and #1216's missing detail view needs an id to link to.
    serveRows([
      {
        valuationId: 'val_shape',
        companyId: COMPANY,
        status: 'released',
        fairMarketValue: 4.25,
        effectiveDate: '2026-05-16',
        expirationDate: '2027-05-16',
        reason: 'annual_update',
        createdAt: '2026-05-01'
      }
    ]);

    const [row] = await Valuation409A.getCompanyValuationHistory(COMPANY);

    expect(row.valuationId).toBe('val_shape');
    expect(row.status).toBe('released');
    expect(row.effectiveDate).toBe('2026-05-16');
    expect(row.expirationDate).toBe('2027-05-16');
    expect(row.reason).toBe('annual_update');
    expect(row.createdAt).toBe('2026-05-01');
  });

  it('still scopes the query to the requested company', async () => {
    const findSpy = jest.spyOn(Valuation409A, 'find').mockResolvedValue([]);

    await Valuation409A.getCompanyValuationHistory(COMPANY);

    // Tenancy must survive any change to this projection.
    //
    // Issue #2095: asserted on the QUERY only. The trailing
    // `expect.anything()` required `find` to receive an options argument,
    // which held only while this method delegated its `effectiveDate`
    // ordering to the storage layer — a lexicographic string sort on a field
    // that can hold 'March 15, 2026'. #2095 moved that sort in-process, so
    // there is no options argument any more. Matching on the argument COUNT
    // pinned the implementation rather than the tenancy this case exists for,
    // and fixing the sort should not have to touch it.
    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(findSpy.mock.calls[0][0]).toEqual(
      expect.objectContaining({ companyId: COMPANY })
    );
  });
});
