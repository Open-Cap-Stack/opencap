/**
 * Issue #1487 — the `new Model()` Mongoose pattern against ZeroDB models,
 * which are plain objects from `createModel(...)` with a `.create()` method
 * and no [[Construct]].
 *
 * The two import sites the issue named (`importTransactions`,
 * `importFinancialReports`) were fixed by PR #1499 while I was working on this,
 * and that fix is better than the one I had written — it also refuses an import
 * with no resolvable companyId, which mine did not. I discarded mine rather
 * than contest it.
 *
 * This covers the THIRD site, which #1487 did not name and #1499 did not touch:
 *
 *     services/taxWithholdingService.js  createWithholdingRecord
 *         const withholding = new TaxWithholding({ ... });
 *         await withholding.save();
 *
 * Verified non-constructable the same way: `new TaxWithholding({})` throws
 * "TaxWithholding is not a constructor".
 *
 * DEAD TODAY, stated plainly: `createWithholdingRecord` has no callers. The
 * reachable paths through exerciseController and exerciseService use the pure
 * `calculate*` / `getWithholdingEstimate` functions, which do not persist.
 * Fixed anyway because it is the only write path on an otherwise live service,
 * so the first caller to wire it up inherits a function that cannot persist
 * anything — and unlike the import paths, where a per-row catch converted the
 * throw into a silent all-rows-failed, here it would surface as an unhandled
 * 500.
 *
 * ## Why these tests do NOT jest.mock the model
 *
 * Found by reverting a fix and watching the suite still pass. A module factory
 * like `{ create: jest.fn() }` is a plain object literal, which IS newable — so
 * `new TaxWithholding(...)` succeeds against the mock while throwing in
 * production, and the mock hides the exact defect under test. The real
 * `createModel(...)` output is not newable even under jest (verified), so
 * leaving the module real is what makes a regression fail here.
 */
process.env.SKIP_DB_SETUP = 'true';

const TaxWithholding = require('../../../models/TaxWithholding');
const TaxWithholdingService = require('../../../services/taxWithholdingService');

// The real signature: the calculator inputs are NESTED under
// `calculationParams`, and calculateNSOExerciseWithholding destructures
// exercisePrice / fmvAtExercise / sharesExercised / employeeProfile from it.
// A flat payload throws "Cannot destructure property 'exercisePrice' of
// 'params' as it is undefined" before reaching the write.
const params = () => ({
  companyId: 'COMP-1487',
  employeeId: 'EMP-1',
  eventType: 'nso_exercise',
  sourceType: 'exercise',
  sourceId: 'ex-1',
  taxYear: 2026,
  eventDate: '2026-11-26',
  userId: 'user-1',
  calculationParams: {
    exercisePrice: 1,
    fmvAtExercise: 5,
    sharesExercised: 1000,
    employeeProfile: { filingStatus: 'single', state: 'CA' },
    ytdWages: 100000
  }
});

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(TaxWithholding, 'create').mockImplementation(async (d) => ({ ...d, _id: 'tw-1' }));
});

afterEach(() => jest.restoreAllMocks());

describe('Issue #1487: the model is not a constructor', () => {
  // Pins the premise for all three sites. If these models are ever converted to
  // real classes, this fails and tells the next person the `new Model()`
  // pattern became valid — rather than leaving the fixes looking arbitrary.
  it('TaxWithholding exposes create() and is not newable', () => {
    expect(typeof TaxWithholding.create).toBe('function');
    expect(() => new TaxWithholding({})).toThrow(/not a constructor/);
  });

  it('Transaction exposes create() and is not newable', () => {
    const T = require('../../../models/Transaction');
    expect(typeof T.create).toBe('function');
    expect(() => new T({})).toThrow(/not a constructor/);
  });

  it('FinancialReport exposes create() and is not newable', () => {
    // Lowercase filename, which is what every caller requires. Mocking the
    // capitalised spelling resolves on a case-insensitive filesystem but is a
    // different jest module key, so such a mock silently never applies.
    const F = require('../../../models/financialReport');
    expect(typeof F.create).toBe('function');
    expect(() => new F({})).toThrow(/not a constructor/);
  });
});

describe('Issue #1487: createWithholdingRecord persists through the real API', () => {
  it('writes a record instead of throwing "not a constructor"', async () => {
    const result = await TaxWithholdingService.createWithholdingRecord(params());

    expect(TaxWithholding.create).toHaveBeenCalledTimes(1);
    expect(result).toBeTruthy();
    expect(result._id).toBe('tw-1');
  });

  it('carries the tenancy and the event identity onto the row', async () => {
    await TaxWithholdingService.createWithholdingRecord(params());

    const [written] = TaxWithholding.create.mock.calls[0];
    expect(written.companyId).toBe('COMP-1487');
    expect(written.employeeId).toBe('EMP-1');
    expect(written.taxYear).toBe(2026);
    expect(written.sourceId).toBe('ex-1');
  });

  it('records the computed withholding, not just the inputs', async () => {
    await TaxWithholdingService.createWithholdingRecord(params());

    const [written] = TaxWithholding.create.mock.calls[0];
    // The point of the record is the computed figures; a row with only the
    // request echoed back would be useless for Form 941 reconciliation.
    expect(written.income).toBeDefined();
    expect(written.withholdings).toBeDefined();
    expect(written.summary).toBeDefined();
    expect(written.method).toBe('supplemental');
  });

  it('attributes the record to the acting user', async () => {
    await TaxWithholdingService.createWithholdingRecord(params());

    expect(TaxWithholding.create.mock.calls[0][0].createdBy).toBe('user-1');
  });

  it('propagates a genuine persistence failure rather than swallowing it', async () => {
    // Unlike the import paths, this has no per-row catch — a failure here must
    // reach the caller rather than being reported as a successful write.
    TaxWithholding.create.mockImplementation(async () => {
      throw new Error('taxYear is required');
    });

    await expect(TaxWithholdingService.createWithholdingRecord(params()))
      .rejects.toThrow(/taxYear/);
  });
});
