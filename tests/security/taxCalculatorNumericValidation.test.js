'use strict';

/**
 * Issue #2029 — `POST /api/v1/tax-calculations` validated PRESENCE but not
 * TYPE, then derived money from the body:
 *
 *   if (!SaleScenario || ... || !SaleAmount || !TaxRate || ...) return 400;
 *   const CalculatedTax = SaleAmount * TaxRate;
 *
 * `*` coerces, so a non-numeric body value produced `NaN` rather than
 * throwing — and `'not-a-number'` is truthy, so the presence guard passed it.
 * `NaN` serialises to `null` over JSON, so the client saw a `201 Created` with
 * `CalculatedTax: null`: indistinguishable from a successful creation with a
 * legitimately-unset derived field. The corrupted `SaleAmount` persisted
 * verbatim alongside it.
 *
 * ## WHY THE ISSUE'S OWN SUGGESTED FIX WAS NOT ENOUGH
 *
 * #2029 proposed copying the sibling `updateTaxCalculation`'s guard —
 * `isNaN(x) || TaxRate < 0 || TaxRate > 1`. That would have closed the
 * reported `'not-a-number'` case and left worse ones open, because `isNaN`
 * COERCES before testing. Measured at a rate of 0.25:
 *
 *   SaleAmount: []        isNaN false -> CalculatedTax 0
 *   SaleAmount: [5]       isNaN false -> CalculatedTax 1.25
 *   SaleAmount: ' '       isNaN false -> CalculatedTax 0
 *   SaleAmount: true      isNaN false -> CalculatedTax 0.25
 *   SaleAmount: Infinity  isNaN false -> CalculatedTax Infinity
 *
 * Each of those is WORSE than the reported `NaN`, not better: `null` at least
 * reads as unset, whereas a tax liability of `0` or `1.25` derived from `[]`
 * or `[5]` is a confident wrong number in a money field — the failure
 * direction this codebase keeps paying for (#1973, #1220, #1772, #1779). The
 * single-element array is the one most likely to arrive for real: a form that
 * sometimes submits a repeated field sends `['5000']`, not `'5000'`.
 *
 * `Number.isFinite(Number(x))` alone is no better — it admits `[]`, `[5]`,
 * `' '` and `true` for the same coercion reason, catching only `Infinity`.
 *
 * So the fix tests the TYPE first and the value second, and is applied to BOTH
 * handlers rather than only to create. The issue's secondary finding is that
 * the two disagreed about what a valid rate is (update bounded TaxRate to
 * [0,1], create accepted anything), which let a row exist that could never
 * legally be edited. Hardening one side only would have left the same class of
 * disagreement in place, pointing the other way.
 *
 * ## WHY NOT `utils/numericField`
 *
 * That helper's own docblock rules itself out in as many words: "do not use it
 * to paper over a field that should have been validated at the boundary — it
 * is a read-side adaptation to a store that does not enforce types, not a
 * substitute for rejecting bad input." It returns a FALLBACK for a bad value,
 * which here means storing a silently-zeroed tax instead of rejecting the
 * request — the exact outcome being fixed. Read side coerces; write side
 * refuses. Pinned by a test below so a future "simplification" to
 * `numericField` has to argue with it.
 *
 * ## NON-VACUITY
 *
 * The trap is asserting only `status === 400`, which the PRESENCE guard
 * already returns for most junk. Every rejection case below uses a value that
 * is TRUTHY — so it passes the pre-existing presence check and reaches the new
 * one — and the suite asserts that truthiness explicitly before relying on it.
 * Without that, a test could pass against the old code.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/TaxCalculator');

const TaxCalculatorController = require('../../controllers/TaxCalculator');
const TaxCalculator = require('../../models/TaxCalculator');

const COMPANY = 'COMP-TAXVALID-1';

const VALID_BODY = {
  calculationId: 'CALC-1',
  SaleScenario: 'secondary_sale',
  ShareClassInvolved: 'Common',
  SaleAmount: 100000,
  TaxRate: 0.25,
  TaxImplication: 'capital_gains',
  TaxDueDate: '2027-04-15',
};

const makeReq = (overrides = {}) => ({
  user: { userId: 'user-1', role: 'admin', companyId: COMPANY },
  params: {},
  body: { ...VALID_BODY, ...overrides },
});

const makeRes = () => {
  const res = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

/** What the client actually receives: JSON, where NaN becomes null. */
const overTheWire = (res) => JSON.parse(JSON.stringify(res.body ?? null));

beforeEach(() => {
  jest.clearAllMocks();
  // Echo the written row back, as `create` does, so the assertions can inspect
  // exactly what WOULD have been persisted.
  TaxCalculator.create.mockImplementation(async (data) => ({ ...data, row_id: 'zrow_tax_1' }));
});

describe('#2029 calculateTax must reject a non-numeric SaleAmount/TaxRate', () => {
  describe('ANTI-VACUITY: these values reach the new guard', () => {
    it('every rejected value is TRUTHY, so the presence check does not catch it', () => {
      // If any of these were falsy the test below would pass against the old
      // code via the pre-existing presence guard, proving nothing.
      for (const v of ['not-a-number', [], [5], ' ', true, Infinity, {}]) {
        expect(Boolean(v)).toBe(true);
      }
    });

    it('`isNaN` — the fix the issue proposed — would have admitted most of them', () => {
      // Recording WHY the guard is not `isNaN`. These are the values that
      // would have survived the suggested fix.
      for (const v of [[], [5], ' ', true, Infinity]) {
        expect(isNaN(v)).toBe(false);
      }
      // And the arithmetic they would have produced: confident wrong numbers,
      // not NaN.
      expect([] * 0.25).toBe(0);
      expect([5] * 0.25).toBe(1.25);
      expect(true * 0.25).toBe(0.25);
      expect(Infinity * 0.25).toBe(Infinity);
    });

    it('`Number.isFinite(Number(x))` alone would also have admitted them', () => {
      // The other obvious spelling, ruled out for the same coercion reason.
      for (const v of [[], [5], ' ', true]) {
        expect(Number.isFinite(Number(v))).toBe(true);
      }
    });

    it('NaN really does serialise to null, which is why this looked like success', () => {
      expect(JSON.parse(JSON.stringify({ CalculatedTax: NaN })).CalculatedTax).toBeNull();
    });
  });

  describe('REPRODUCTION: the reported case', () => {
    it("rejects SaleAmount 'not-a-number' with 400 instead of 201/null", async () => {
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq({ SaleAmount: 'not-a-number' }), res);

      // Before the fix: 201, with CalculatedTax null over the wire.
      expect(res.statusCode).toBe(400);
      expect(res.body.message).toBe('Invalid tax calculation data');
      expect(TaxCalculator.create).not.toHaveBeenCalled();
    });

    it('never persists a row whose CalculatedTax would be NaN', async () => {
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq({ TaxRate: 'oops' }), res);
      expect(res.statusCode).toBe(400);
      expect(TaxCalculator.create).not.toHaveBeenCalled();
    });
  });

  describe('REPRODUCTION: the cases the proposed `isNaN` fix would have missed', () => {
    const coercionCases = [
      ['an empty array', []],
      ['a single-element array', [5]],
      ['a whitespace string', ' '],
      ['a boolean', true],
      ['Infinity', Infinity],
      ['an object', {}],
    ];

    it.each(coercionCases)('rejects SaleAmount: %s', async (_label, value) => {
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq({ SaleAmount: value }), res);
      expect(res.statusCode).toBe(400);
      expect(TaxCalculator.create).not.toHaveBeenCalled();
    });

    it.each(coercionCases)('rejects TaxRate: %s', async (_label, value) => {
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq({ TaxRate: value }), res);
      expect(res.statusCode).toBe(400);
      expect(TaxCalculator.create).not.toHaveBeenCalled();
    });
  });

  describe("the issue's secondary finding: TaxRate range at CREATE time", () => {
    it('rejects TaxRate 5, which update has always refused', async () => {
      // `updateTaxCalculation` bounded TaxRate to [0,1]; create accepted
      // anything. So a 500% liability could be written at creation and then
      // never legally edited — the two handlers disagreed about validity.
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq({ TaxRate: 5 }), res);
      expect(res.statusCode).toBe(400);
      expect(TaxCalculator.create).not.toHaveBeenCalled();
    });

    it('rejects a negative TaxRate', async () => {
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq({ TaxRate: -0.25 }), res);
      expect(res.statusCode).toBe(400);
    });

    it('accepts TaxRate exactly 1, the inclusive upper bound', async () => {
      // Boundary, asserted so the range check cannot drift to `>= 1`: a 100%
      // rate is unusual but legal, and update has always allowed it.
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq({ TaxRate: 1 }), res);
      expect(res.statusCode).toBe(201);
      expect(res.body.CalculatedTax).toBe(100000);
    });
  });

  describe('OVER-DENIAL CONTROLS: legitimate requests must still succeed', () => {
    it('accepts the plain numeric body', async () => {
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq(), res);
      expect(res.statusCode).toBe(201);
      expect(res.body.CalculatedTax).toBe(25000);
    });

    it('accepts the numeric STRINGS an HTML form sends', async () => {
      // THE CONTROL THAT MATTERS for over-denial. A form posts
      // `SaleAmount: "100000"`, and a type check written as
      // `typeof x !== 'number'` alone would have started 400ing every real
      // submission — an availability regression introduced by a validation fix.
      const res = makeRes();
      await TaxCalculatorController.calculateTax(
        makeReq({ SaleAmount: '100000', TaxRate: '0.25' }),
        res
      );
      expect(res.statusCode).toBe(201);
      expect(res.body.CalculatedTax).toBe(25000);
    });

    it('persists SaleAmount and TaxRate as NUMBERS, not the strings received', async () => {
      // A string left in a declared-numeric money field is what the read side
      // then has to rescue: `"1000000" + "4000000"` concatenates (#1772) and
      // `'500000' > '2000000'` is true (#1220). The boundary is where this is
      // supposed to be fixed.
      const res = makeRes();
      await TaxCalculatorController.calculateTax(
        makeReq({ SaleAmount: '100000', TaxRate: '0.25' }),
        res
      );
      const written = TaxCalculator.create.mock.calls[0][0];
      expect(typeof written.SaleAmount).toBe('number');
      expect(typeof written.TaxRate).toBe('number');
      expect(written.SaleAmount).toBe(100000);
      expect(written.TaxRate).toBe(0.25);
    });

    it('accepts a whitespace-padded numeric string', async () => {
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq({ SaleAmount: '  100000  ' }), res);
      expect(res.statusCode).toBe(201);
      expect(res.body.CalculatedTax).toBe(25000);
    });

    it('rejects a numeric string with trailing garbage', async () => {
      // `parseFloat('1e3abc')` is 1000 — it takes the number and drops the
      // rest, turning a corrupted field into a confident wrong value. The
      // validator requires the string to parse in FULL, which is why it uses
      // `Number`, not `parseFloat`.
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq({ SaleAmount: '1e3abc' }), res);
      expect(res.statusCode).toBe(400);
    });

    it('still writes the resolved companyId and derived tax on success', async () => {
      // #1146/#1073 behaviour must survive this change.
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq(), res);
      const written = TaxCalculator.create.mock.calls[0][0];
      expect(written.companyId).toBe(COMPANY);
      expect(written.CalculatedTax).toBe(25000);
    });

    it('still refuses a caller with no company scope, before validating', async () => {
      // #1146: a scopeless caller gets 403, not a validation message that
      // would tell them their payload was fine.
      const res = makeRes();
      await TaxCalculatorController.calculateTax({ user: {}, params: {}, body: { ...VALID_BODY } }, res);
      expect(res.statusCode).toBe(403);
      expect(TaxCalculator.create).not.toHaveBeenCalled();
    });

    it('CalculatedTax is never null on a 201', async () => {
      // The user-visible symptom, stated as an invariant: a successful
      // creation always carries a real derived number over the wire.
      const res = makeRes();
      await TaxCalculatorController.calculateTax(makeReq(), res);
      expect(res.statusCode).toBe(201);
      expect(overTheWire(res).CalculatedTax).not.toBeNull();
      expect(Number.isFinite(overTheWire(res).CalculatedTax)).toBe(true);
    });
  });
});

describe('#2029 updateTaxCalculation is hardened to the same standard', () => {
  const STORED = {
    row_id: 'zrow_tax_1',
    calculationId: 'CALC-1',
    companyId: COMPANY,
    SaleAmount: 100000,
    TaxRate: 0.25,
    CalculatedTax: 25000,
  };

  const makeUpdateReq = (body) => ({
    user: { userId: 'user-1', role: 'admin', companyId: COMPANY },
    params: { id: 'zrow_tax_1' },
    body,
  });

  beforeEach(() => {
    TaxCalculator.findById.mockResolvedValue({ ...STORED });
    TaxCalculator.findByIdAndUpdate.mockImplementation(async (_id, updates) => ({
      ...STORED,
      ...updates,
    }));
  });

  it('rejects the coercion cases its old `isNaN` guard admitted', async () => {
    // Raised on BOTH handlers deliberately: hardening create alone would have
    // left the same class of create/update disagreement the issue reports,
    // merely pointing the other way — update accepting an `[5]` that create
    // rejects.
    for (const value of [[], [5], ' ', true, Infinity]) {
      jest.clearAllMocks();
      TaxCalculator.findById.mockResolvedValue({ ...STORED });
      const res = makeRes();
      await TaxCalculatorController.updateTaxCalculation(makeUpdateReq({ SaleAmount: value }), res);
      expect(res.statusCode).toBe(400);
      expect(TaxCalculator.findByIdAndUpdate).not.toHaveBeenCalled();
    }
  });

  it('still recalculates on a legitimate update', async () => {
    const res = makeRes();
    await TaxCalculatorController.updateTaxCalculation(makeUpdateReq({ SaleAmount: 200000 }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.taxCalculation.CalculatedTax).toBe(50000);
  });

  it('coerces a supplied numeric string and leaves the unsent field alone', async () => {
    // Only the field the caller named is written back. Writing both would turn
    // a one-field PATCH into a two-field write — value-preserving, but it
    // touches a field the request never mentioned.
    const res = makeRes();
    await TaxCalculatorController.updateTaxCalculation(
      makeUpdateReq({ SaleAmount: '200000' }),
      res
    );
    expect(res.statusCode).toBe(200);
    const updates = TaxCalculator.findByIdAndUpdate.mock.calls[0][1];
    expect(typeof updates.SaleAmount).toBe('number');
    expect(updates.SaleAmount).toBe(200000);
    expect(updates).not.toHaveProperty('TaxRate');
    expect(updates.CalculatedTax).toBe(50000);
  });

  it('still refuses a client-supplied CalculatedTax (#1565)', async () => {
    // The integrity guard this file already had must survive.
    const res = makeRes();
    await TaxCalculatorController.updateTaxCalculation(
      makeUpdateReq({ SaleAmount: 200000, CalculatedTax: 1 }),
      res
    );
    expect(res.statusCode).toBe(200);
    expect(TaxCalculator.findByIdAndUpdate.mock.calls[0][1].CalculatedTax).toBe(50000);
  });
});
