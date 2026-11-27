/**
 * Issue #1565: updateTaxCalculation persisted a client-supplied CalculatedTax
 * verbatim, so the stored "calculated" figure could diverge from the inputs it
 * is defined as being derived from.
 *
 *   if ((SaleAmount !== undefined || TaxRate !== undefined) && !updates.CalculatedTax) {
 *     ...
 *     updates.CalculatedTax = updatedSaleAmount * updatedTaxRate;
 *   }
 *
 * `updates` is `stripTenancyFields(req.body, req.user)`, which removes only
 * companyId aliases — nothing else. So `!updates.CalculatedTax` let the caller
 * switch the server-side recalculation OFF simply by including the field.
 *
 * The create path is already correct and is the reference for what this field
 * means: `calculateTax` does not even destructure `CalculatedTax` from the
 * body, and always computes `SaleAmount * TaxRate` itself. A client value is
 * silently ignored at create time. Update was the one path that did not inherit
 * that guarantee, which is why the fix is "always recompute" rather than
 * "validate the client's number" — the latter would make update accept
 * something create rejects.
 *
 * NOT a tenancy bug. `resolveOwnedCalculation` authorizes before any of this
 * runs and #1073's fix is intact; `tests/security/taxCalculationTenancy.test.js`
 * already covers that, including the "even when CalculatedTax is supplied
 * directly" case. This is a within-tenant data-integrity bug: a company's own
 * legitimate user, or a client that round-trips a previously-fetched record's
 * CalculatedTax alongside edited inputs, makes the stored value a lie.
 *
 * THREE DEFECTS, not one — the second and third survive the obvious one-line
 * fix of deleting `&& !updates.CalculatedTax`:
 *
 *   A. {SaleAmount, TaxRate, CalculatedTax} together skipped recalculation.
 *   B. A body with ONLY CalculatedTax (no SaleAmount/TaxRate) does not enter
 *      the branch at all, so the divergent write still lands by a second route.
 *   C. `!updates.CalculatedTax` is a TRUTHINESS test, so `CalculatedTax: 0` was
 *      recalculated while any non-zero value was not — and `TaxRate: 0`
 *      legitimately computes to 0. Presence, not truthiness, is the correct
 *      test.
 */

jest.mock('../../models/TaxCalculator', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

const TaxCalculator = require('../../models/TaxCalculator');
const controller = require('../../controllers/TaxCalculator');

const COMPANY = 'company_123';

function existingRecord(overrides = {}) {
  return {
    _id: 'calc123',
    companyId: COMPANY,
    calculationId: 'TAX001',
    SaleAmount: 100000,
    TaxRate: 0.25,
    CalculatedTax: 25000,
    ...overrides,
  };
}

function build(body) {
  const req = {
    params: { id: 'calc123' },
    body,
    user: { _id: 'u1', userId: 'u1', companyId: COMPANY, role: 'founder' },
  };
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return { req, res };
}

/** The `updates` object actually handed to the write. */
function writtenUpdates() {
  const call = TaxCalculator.findByIdAndUpdate.mock.calls[0];
  return call ? call[1] : null;
}

beforeEach(() => {
  jest.clearAllMocks();
  TaxCalculator.findById.mockResolvedValue(existingRecord());
  TaxCalculator.findByIdAndUpdate.mockImplementation(async (id, updates) => ({
    _id: id,
    ...existingRecord(),
    ...updates,
  }));
});

describe('#1565 CalculatedTax is always computed server-side on update', () => {
  // DEFECT A — the headline case.
  it('ignores a client-supplied CalculatedTax when inputs are also changed', async () => {
    const { req, res } = build({
      SaleAmount: 200000,
      TaxRate: 0.3,
      CalculatedTax: 1, // a lie the caller wants stored
    });

    await controller.updateTaxCalculation(req, res);

    const updates = writtenUpdates();
    expect(updates).not.toBeNull();
    // 200000 * 0.3 — derived from the inputs, not taken from the body.
    expect(updates.CalculatedTax).toBe(60000);
    expect(updates.CalculatedTax).not.toBe(1);
  });

  // DEFECT B — survives the one-line fix. No SaleAmount/TaxRate in the body, so
  // the recalculation branch is never entered and the client's value rides
  // straight through to the write.
  it('ignores a client-supplied CalculatedTax even when no inputs are changed', async () => {
    const { req, res } = build({ CalculatedTax: 999999 });

    await controller.updateTaxCalculation(req, res);

    const updates = writtenUpdates();
    expect(updates).not.toBeNull();
    // Either recomputed from the record's own stored inputs (100000 * 0.25),
    // or dropped so the stored value stands. Never the caller's number.
    expect(updates.CalculatedTax).not.toBe(999999);
    if ('CalculatedTax' in updates) {
      expect(updates.CalculatedTax).toBe(25000);
    }
  });

  // DEFECT B, the field-name variant: a client round-tripping a whole fetched
  // record while editing an unrelated field. This is the accidental path, and
  // the most likely one in practice.
  it('ignores a round-tripped CalculatedTax alongside an unrelated edit', async () => {
    const { req, res } = build({
      SaleScenario: 'M&A',
      CalculatedTax: 42, // stale value from a previous GET
    });

    await controller.updateTaxCalculation(req, res);

    const updates = writtenUpdates();
    expect(updates).not.toBeNull();
    expect(updates.CalculatedTax).not.toBe(42);
    expect(updates.SaleScenario).toBe('M&A');
  });

  // DEFECT C — the truthiness boundary. `!updates.CalculatedTax` treated 0 as
  // "absent", so zero was the one client value that DID get recalculated,
  // making the old behaviour inconsistent at exactly the value most likely to
  // be a real computation result.
  it('treats CalculatedTax: 0 the same as any other client-supplied value', async () => {
    const { req, res } = build({
      SaleAmount: 200000,
      TaxRate: 0.3,
      CalculatedTax: 0,
    });

    await controller.updateTaxCalculation(req, res);

    const updates = writtenUpdates();
    expect(updates.CalculatedTax).toBe(60000);
  });

  // The legitimate zero: TaxRate 0 must compute to 0 and be stored, not be
  // mistaken for "no value supplied". Guards against fixing the truthiness bug
  // by introducing a different one.
  it('stores a legitimately computed zero when TaxRate is 0', async () => {
    const { req, res } = build({ SaleAmount: 200000, TaxRate: 0 });

    await controller.updateTaxCalculation(req, res);

    const updates = writtenUpdates();
    expect(updates.CalculatedTax).toBe(0);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  // The invariant, stated directly: whatever is written must be the product of
  // whatever inputs are in effect. Covers the partial-update case where only
  // one of the two inputs changes and the other comes from the stored record.
  describe('the stored value always equals the inputs in effect', () => {
    const cases = [
      { name: 'both inputs supplied', body: { SaleAmount: 50000, TaxRate: 0.1 }, expected: 5000 },
      { name: 'only SaleAmount supplied', body: { SaleAmount: 400000 }, expected: 100000 },
      { name: 'only TaxRate supplied', body: { TaxRate: 0.5 }, expected: 50000 },
    ];

    cases.forEach(({ name, body, expected }) => {
      it(name, async () => {
        const { req, res } = build(body);
        await controller.updateTaxCalculation(req, res);
        expect(writtenUpdates().CalculatedTax).toBe(expected);
      });
    });

    it('holds even when the caller also supplies a conflicting CalculatedTax', async () => {
      const { req, res } = build({ SaleAmount: 400000, CalculatedTax: 7 });
      await controller.updateTaxCalculation(req, res);
      // 400000 * stored 0.25
      expect(writtenUpdates().CalculatedTax).toBe(100000);
    });
  });

  // Pre-existing behaviour that must not regress.
  describe('existing behaviour preserved', () => {
    it('still rejects an out-of-range TaxRate with 400', async () => {
      const { req, res } = build({ TaxRate: 1.5 });

      await controller.updateTaxCalculation(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(TaxCalculator.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('still refuses to change calculationId', async () => {
      const { req, res } = build({ calculationId: 'TAX999', SaleScenario: 'IPO' });

      await controller.updateTaxCalculation(req, res);

      const updates = writtenUpdates();
      expect(updates.calculationId).toBeUndefined();
      expect(updates.SaleScenario).toBe('IPO');
    });

    it('still 404s when the record does not exist', async () => {
      TaxCalculator.findById.mockResolvedValue(null);
      const { req, res } = build({ SaleAmount: 1 });

      await controller.updateTaxCalculation(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(TaxCalculator.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    // #1073's tenancy guard, pinned here too so a change to this handler's
    // early-return ordering cannot silently drop it.
    it('still refuses another company\'s record before writing', async () => {
      TaxCalculator.findById.mockResolvedValue(existingRecord({ companyId: 'company_OTHER' }));
      const { req, res } = build({ SaleAmount: 1, CalculatedTax: 1 });

      await controller.updateTaxCalculation(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(TaxCalculator.findByIdAndUpdate).not.toHaveBeenCalled();
    });
  });

  // The create path is the reference implementation for this field's meaning.
  // Asserted here so "update matches create" is a tested claim, not a comment.
  describe('create path parity (already correct — the reference behaviour)', () => {
    it('calculateTax ignores a client-supplied CalculatedTax', async () => {
      TaxCalculator.create.mockImplementation(async (data) => data);
      const req = {
        params: {},
        body: {
          calculationId: 'TAX002',
          SaleScenario: 'M&A',
          ShareClassInvolved: 'Common',
          SaleAmount: 200000,
          TaxRate: 0.3,
          TaxImplication: 'Capital Gains',
          TaxDueDate: '2026-04-15',
          CalculatedTax: 1,
        },
        user: { _id: 'u1', userId: 'u1', companyId: COMPANY, role: 'founder' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

      await controller.calculateTax(req, res);

      const created = TaxCalculator.create.mock.calls[0][0];
      expect(created.CalculatedTax).toBe(60000);
      expect(created.CalculatedTax).not.toBe(1);
    });
  });
});
