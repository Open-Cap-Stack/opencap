'use strict';

/**
 * Issues #1073 + #1146 — one root cause, two issues that could not be fixed
 * apart: tax calculation rows never carried a company at all.
 *
 * #1146 — THE GUARD THAT DID THE OPPOSITE OF WHAT IT READ AS
 *
 *     const companyId = resolveTargetCompanyId(req);
 *     if (companyId) query.companyId = companyId;
 *     const taxCalculations = await TaxCalculator.find(query);
 *
 * No row had a `companyId` — the model's schema declared eleven fields and
 * none of them was it, and `calculateTax` never wrote one. So:
 *
 *   - a legitimate user got `{ companyId: 'theirs' }` applied and an EMPTY list;
 *   - a caller with no company scope got the `if` skipped and EVERY company's
 *     tax calculations.
 *
 * Exactly inverted. And `grep` for ownership primitives in that file returned a
 * hit, so an audit reading for coverage would tick it off.
 *
 * #1073 — AN OWNERSHIP CHECK THAT COULD NOT BE WRITTEN
 *
 * `getTaxCalculationById`, `updateTaxCalculation` and `deleteTaxCalculation`
 * had no tenancy check of any kind: read, overwrite or delete another company's
 * record by id, as any of super_admin/admin/founder/accountant. But the fix the
 * issue asked for — add `assertCompanyOwnership` — was not implementable as
 * written: with no tenancy field on the row, `isCompanyScopeSatisfied` denies a
 * resource whose company cannot be established (#970), so every single row
 * would have 403'd. The field had to exist first.
 *
 * WHAT THESE TESTS ASSERT
 *
 * That the two failure directions are now both closed, and that the legacy
 * untenanted row fails CLOSED rather than open — which is what makes this
 * shippable without the backfill that #1082 currently blocks.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/TaxCalculator', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

const TaxCalculator = require('../../models/TaxCalculator');
const controller = require('../../controllers/TaxCalculator');

const MY_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

// The route gate is hasRole(['super_admin','admin','founder','accountant']),
// so `accountant` is the lowest-privilege caller that reaches these handlers.
const ACCOUNTANT = { userId: 'u1', role: 'accountant', companyId: MY_CO };
// A caller the route admits but who has no company. #1146's unsafe direction.
const SCOPELESS = { userId: 'u2', role: 'accountant', companyId: undefined };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: MY_CO };

const MINE = {
  _id: 'calc-mine', companyId: MY_CO, calculationId: 'TAX-1',
  SaleAmount: 100000, TaxRate: 0.25, CalculatedTax: 25000,
};
const THEIRS = {
  _id: 'calc-theirs', companyId: VICTIM_CO, calculationId: 'TAX-2',
  SaleAmount: 900000, TaxRate: 0.3, CalculatedTax: 270000,
};
// A row written before #1146 added the field. Tenancy indeterminable.
const LEGACY_UNTENANTED = {
  _id: 'calc-legacy', calculationId: 'TAX-OLD', SaleAmount: 50000, TaxRate: 0.2,
};

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { id, body = {}, query = {} } = {}) => {
  const res = mkRes();
  await handler({ params: id === undefined ? {} : { id }, body, query, user }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
});

// ───────────────────────────── #1146 the list ────────────────────────────────

describe('#1146 the list filter must not be inverted', () => {
  test('a scopeless caller gets nothing, not every company\'s calculations', async () => {
    TaxCalculator.find.mockResolvedValue([MINE, THEIRS]);

    const res = await call(controller.getTaxCalculations, SCOPELESS);

    expect(res.statusCode).toBe(403);
    // The refusal must precede the query — an unfiltered find() that is then
    // discarded still pulls every tenant's rows into the process.
    expect(TaxCalculator.find).not.toHaveBeenCalled();
  });

  test('a legitimate caller\'s own calculations come back, scoped in the query', async () => {
    TaxCalculator.find.mockResolvedValue([MINE]);

    const res = await call(controller.getTaxCalculations, ACCOUNTANT);

    expect(res.statusCode).toBe(200);
    expect(res.body.taxCalculations).toEqual([MINE]);
    // Pre-#1146 this filter was applied to rows that had no such field, so it
    // returned nothing. Assert the filter is actually passed.
    expect(TaxCalculator.find).toHaveBeenCalledWith({ companyId: MY_CO });
  });
});

// ──────────────────────── #1146 create must persist it ───────────────────────

describe('#1146 calculateTax must persist the company', () => {
  const VALID_BODY = {
    calculationId: 'TAX-NEW',
    SaleScenario: { kind: 'IPO' },
    ShareClassInvolved: 'Common',
    SaleAmount: 100000,
    TaxRate: 0.25,
    TaxImplication: { kind: 'capital_gains' },
    TaxDueDate: '2027-04-15',
  };

  test('the created row carries the caller\'s company', async () => {
    TaxCalculator.create.mockResolvedValue({ _id: 'new', ...VALID_BODY, companyId: MY_CO });

    const res = await call(controller.calculateTax, ACCOUNTANT, { body: { ...VALID_BODY } });

    expect(res.statusCode).toBe(201);
    expect(TaxCalculator.create.mock.calls[0][0].companyId).toBe(MY_CO);
  });

  test('a scopeless caller cannot write another untenanted row', async () => {
    // Writing one would recreate the exact condition both issues are about: a
    // record nobody can be shown to own.
    const res = await call(controller.calculateTax, SCOPELESS, { body: { ...VALID_BODY } });

    expect(res.statusCode).toBe(403);
    expect(TaxCalculator.create).not.toHaveBeenCalled();
  });
});

// ──────────────────────────── #1073 the by-ID paths ──────────────────────────

describe('#1073 the by-ID handlers must refuse another company\'s record', () => {
  test('getTaxCalculationById refuses a cross-company read', async () => {
    TaxCalculator.findById.mockResolvedValue(THEIRS);

    const res = await call(controller.getTaxCalculationById, ACCOUNTANT, { id: 'calc-theirs' });

    expect(res.statusCode).toBe(403);
  });

  test('updateTaxCalculation refuses before writing', async () => {
    TaxCalculator.findById.mockResolvedValue(THEIRS);

    const res = await call(controller.updateTaxCalculation, ACCOUNTANT, {
      id: 'calc-theirs', body: { SaleAmount: 1 },
    });

    expect(res.statusCode).toBe(403);
    expect(TaxCalculator.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('updateTaxCalculation refuses even when CalculatedTax is supplied directly', async () => {
    // The old handler only fetched the record on the recalculation branch, so
    // supplying CalculatedTax skipped the fetch entirely. Authorization is now
    // up front and unconditional, independent of which branch the body takes.
    TaxCalculator.findById.mockResolvedValue(THEIRS);

    const res = await call(controller.updateTaxCalculation, ACCOUNTANT, {
      id: 'calc-theirs', body: { CalculatedTax: 0 },
    });

    expect(res.statusCode).toBe(403);
    expect(TaxCalculator.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('deleteTaxCalculation refuses before the irreversible delete', async () => {
    TaxCalculator.findById.mockResolvedValue(THEIRS);

    const res = await call(controller.deleteTaxCalculation, ACCOUNTANT, { id: 'calc-theirs' });

    expect(res.statusCode).toBe(403);
    expect(TaxCalculator.findByIdAndDelete).not.toHaveBeenCalled();
  });

  test('a platform role still reaches another company\'s record', async () => {
    TaxCalculator.findById.mockResolvedValue(THEIRS);

    const res = await call(controller.getTaxCalculationById, PLATFORM, { id: 'calc-theirs' });

    expect(res.statusCode).toBe(200);
  });
});

// ─────────── Legacy rows: the reason this ships without a backfill ───────────

describe('#1146 a legacy untenanted row fails closed, not open', () => {
  test('a per-company caller is denied a row whose tenancy cannot be established', async () => {
    // #970's rule. This is what makes the change safe to ship while the
    // backfill is blocked on #1082: pre-existing rows become unreachable to
    // per-company roles rather than readable by all of them.
    TaxCalculator.findById.mockResolvedValue(LEGACY_UNTENANTED);

    const res = await call(controller.getTaxCalculationById, ACCOUNTANT, { id: 'calc-legacy' });

    expect(res.statusCode).toBe(403);
  });

  test('a legacy row cannot be deleted by a per-company caller either', async () => {
    TaxCalculator.findById.mockResolvedValue(LEGACY_UNTENANTED);

    const res = await call(controller.deleteTaxCalculation, ACCOUNTANT, { id: 'calc-legacy' });

    expect(res.statusCode).toBe(403);
    expect(TaxCalculator.findByIdAndDelete).not.toHaveBeenCalled();
  });

  test('a platform role can still reach a legacy row, so it is recoverable', async () => {
    // Matters operationally: if nobody could read these, the backfill #1082
    // unblocks would have nothing to work from.
    TaxCalculator.findById.mockResolvedValue(LEGACY_UNTENANTED);

    const res = await call(controller.getTaxCalculationById, PLATFORM, { id: 'calc-legacy' });

    expect(res.statusCode).toBe(200);
  });
});

// ───────────────── The reassignment shape on this handler too ────────────────

describe('#1073 updateTaxCalculation must not let the body reassign the record', () => {
  test.each([
    'companyId', 'company_id', 'ownerCompany', 'ownerCompanyId',
    'ParentCompanyID', 'parentCompanyId',
  ])('strips %s from the update payload', async (field) => {
    TaxCalculator.findById.mockResolvedValue(MINE);
    TaxCalculator.findByIdAndUpdate.mockResolvedValue({ ...MINE });

    const res = await call(controller.updateTaxCalculation, ACCOUNTANT, {
      id: 'calc-mine', body: { SaleScenario: { kind: 'M&A' }, [field]: VICTIM_CO },
    });

    expect(res.statusCode).toBe(200);
    const [, payload] = TaxCalculator.findByIdAndUpdate.mock.calls[0];
    expect(payload[field]).toBeUndefined();
    // The legitimate edit still lands.
    expect(payload.SaleScenario).toEqual({ kind: 'M&A' });
  });

  test('the owner\'s own legitimate update still recalculates correctly', async () => {
    TaxCalculator.findById.mockResolvedValue(MINE);
    TaxCalculator.findByIdAndUpdate.mockResolvedValue({ ...MINE, SaleAmount: 200000 });

    const res = await call(controller.updateTaxCalculation, ACCOUNTANT, {
      id: 'calc-mine', body: { SaleAmount: 200000 },
    });

    expect(res.statusCode).toBe(200);
    const [, payload] = TaxCalculator.findByIdAndUpdate.mock.calls[0];
    // 200000 x the existing 0.25 rate.
    expect(payload.CalculatedTax).toBe(50000);
  });
});
