/**
 * OptionPoolCalculatorService.getCompanyOptionPoolSummary Tests
 * Issue #1869: grant.quantity/vestedQuantity/exercisedQuantity are not real
 * fields on EquityGrant (models/EquityGrant.js declares numberOfShares /
 * exercisedShares only), so every read off those names was undefined -> 0.
 * Every company's option pool summary reported 0 granted, 0 vested, 0
 * exercised and 100% available regardless of real usage.
 *
 * Also covers the ZeroDB string-numeric coercion (#1220/#1859 family) now
 * that the field names are correct — sharesReserved/numberOfShares/
 * exercisedShares all come back as strings for real rows.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn()
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const OptionPoolCalculatorService = require('../../../services/optionPoolCalculatorService');

describe('OptionPoolCalculatorService.getCompanyOptionPoolSummary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reads the real grant field names (numberOfShares/exercisedShares), not quantity/vestedQuantity/exercisedQuantity', async () => {
    const plans = [{ sharesReserved: 1000000 }];
    const grants = [
      { numberOfShares: 400000, exercisedShares: 100000 },
      { numberOfShares: 200000, exercisedShares: 0 }
    ];

    databaseAdapter.find
      .mockResolvedValueOnce(plans)
      .mockResolvedValueOnce(grants);

    const summary = await OptionPoolCalculatorService.getCompanyOptionPoolSummary('COMP-001');

    // Bug-detecting: with the old `grant.quantity || 0` read these would all
    // be 0 and `available` would equal `totalReserved` (pool looks entirely
    // unused). This must NOT be true once real usage is granted.
    expect(summary.totalGranted).toBe(600000);
    expect(summary.totalExercised).toBe(100000);
    expect(summary.totalReserved).toBe(1000000);
    expect(summary.available).toBe(400000);
    expect(summary.utilizationRate).toBeCloseTo(60, 5);
  });

  it('coerces ZeroDB string-typed numeric fields instead of concatenating or treating them as 0', async () => {
    // #1220/#1859: ZeroDB returns numeric fields as strings for real rows.
    const plans = [{ sharesReserved: '1500000' }, { sharesReserved: '1000000' }];
    const grants = [
      { numberOfShares: '400000', exercisedShares: '100000' },
      { numberOfShares: '300000', exercisedShares: '50000' }
    ];

    databaseAdapter.find
      .mockResolvedValueOnce(plans)
      .mockResolvedValueOnce(grants);

    const summary = await OptionPoolCalculatorService.getCompanyOptionPoolSummary('COMP-002');

    // A naive `+=` on these strings would concatenate
    // ("1500000" + "1000000" -> "15000001000000") rather than sum to 2500000.
    expect(summary.totalReserved).toBe(2500000);
    expect(summary.totalGranted).toBe(700000);
    expect(summary.totalExercised).toBe(150000);
    expect(summary.available).toBe(1800000);
  });

  it('computes totalVested from the grant (numberOfShares + vestingSchedule) rather than reading a nonexistent vestedQuantity field', async () => {
    const plans = [{ sharesReserved: 1000000 }];
    const now = new Date();
    const fullyVestedStart = new Date(now.getFullYear() - 5, now.getMonth(), now.getDate());
    const partiallyVestedStart = new Date(now.getFullYear(), now.getMonth() - 24, now.getDate());
    const grants = [
      {
        // Started vesting 5 years ago on a 4-year schedule -> fully vested.
        numberOfShares: 100000,
        exercisedShares: 0,
        vestingSchedule: {
          vestingStartDate: fullyVestedStart.toISOString(),
          vestingPeriodMonths: 48,
          cliffMonths: 12,
          vestingFrequency: 'monthly'
        }
      },
      {
        // 24 of 48 months elapsed, past the 12-month cliff -> ~50% vested.
        numberOfShares: 80000,
        exercisedShares: 0,
        vestingSchedule: {
          vestingStartDate: partiallyVestedStart.toISOString(),
          vestingPeriodMonths: 48,
          cliffMonths: 12,
          vestingFrequency: 'monthly'
        }
      },
      // No vestingSchedule at all: this codebase's convention (see
      // equityGrantService.calculateVestedShares) is that an unscheduled
      // grant is treated as fully vested, not 0.
      { numberOfShares: 50000, exercisedShares: 0 }
    ];

    databaseAdapter.find
      .mockResolvedValueOnce(plans)
      .mockResolvedValueOnce(grants);

    const summary = await OptionPoolCalculatorService.getCompanyOptionPoolSummary('COMP-003');

    // 100000 (fully vested) + ~40000 (50% of 80000) + 50000 (no schedule ->
    // fully vested) = ~190000. Allow the +/-1 month rounding in
    // _monthsBetween rather than asserting an exact figure.
    expect(summary.totalVested).toBeGreaterThanOrEqual(185000);
    expect(summary.totalVested).toBeLessThanOrEqual(195000);
    expect(summary.unvested).toBe(summary.totalGranted - summary.totalVested);
  });

  it('does not let one grant with a malformed vestingSchedule fail the whole summary or poison totalVested with NaN', async () => {
    const plans = [{ sharesReserved: 1000000 }];
    const grants = [
      {
        numberOfShares: 100000,
        exercisedShares: 0,
        vestingSchedule: { vestingPeriodMonths: 'not-a-number', cliffMonths: 12, vestingStartDate: '2020-01-01' }
      }
    ];

    databaseAdapter.find
      .mockResolvedValueOnce(plans)
      .mockResolvedValueOnce(grants);

    const summary = await OptionPoolCalculatorService.getCompanyOptionPoolSummary('COMP-004');

    expect(summary.totalGranted).toBe(100000);
    // NaN must not propagate into the totals or the response as a whole.
    expect(Number.isFinite(summary.totalVested)).toBe(true);
    expect(Number.isFinite(summary.unvested)).toBe(true);
  });

  it('reports zero usage, not a crash, when a company has no plans or grants', async () => {
    databaseAdapter.find.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const summary = await OptionPoolCalculatorService.getCompanyOptionPoolSummary('COMP-EMPTY');

    expect(summary).toEqual({
      totalReserved: 0,
      totalGranted: 0,
      totalVested: 0,
      totalExercised: 0,
      available: 0,
      unvested: 0,
      utilizationRate: 0,
      planCount: 0,
      grantCount: 0
    });
  });
});
