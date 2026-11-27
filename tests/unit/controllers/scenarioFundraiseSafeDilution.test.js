'use strict';

/**
 * Issue #2032 — the SAFE/note branch of POST /api/v1/scenario/fundraise passed
 * `currentSharePrice` to a function that destructures `pricePerShare`.
 *
 * `currentSharePrice` appears NOWHERE in `services/safeDilutionService.js`
 * (grepped: zero occurrences), so the price was `undefined` on every call
 * through this endpoint, and the arithmetic collapsed silently rather than
 * erroring:
 *
 *   discountedPrice = undefined * (1 - 20/100)   -> NaN
 *   conversionPrice = Math.min(capPrice, NaN)    -> NaN   (NaN propagates)
 *   safeShares      = NaN > 0 ? ... : 0          -> 0
 *
 * The `> 0` guard then reads as "no conversion happened" rather than as a bad
 * input, so every SAFE and note scenario reported zero dilution and zero
 * SAFE-holder ownership however large the raise — and misreported the
 * conversion method as `discount` when the cap should have won.
 *
 * WHY THIS FILE EXISTS RATHER THAN CASES IN scenarioFundraiseEndpoint.test.js
 *
 * That suite does `jest.mock('../../../services/safeDilutionService')` at the
 * top and then, in its one SAFE case, replaces `calculateSAFEDilution` with a
 * `jest.fn().mockResolvedValue({...})` and asserts only `status(200)`. A fully
 * mocked service CANNOT see a wrong parameter name: the mock accepts any object
 * and returns its fixture, so the call looks identical whether the key is
 * `pricePerShare`, `currentSharePrice` or `banana`. The suite would have stayed
 * green through any renaming of any parameter, in either direction.
 *
 * So these cases drive the REAL `safeDilutionService` and assert the numbers
 * that come back. That is the only arrangement in which the defect is visible,
 * and it is the same lesson #1983 and #1963 recorded: a mock interposed at the
 * boundary under test turns the test into a tautology about the mock.
 *
 * `dilutionCalculationService` stays mocked — it is the OTHER branch
 * (`instrument: 'priced'`) and reaches ZeroDB. Only the service under test is
 * real.
 */

jest.mock('../../../services/dilutionCalculationService');

// `middleware/companyScope` resolves the target company from the request. Only
// `resolveTargetCompanyId` is overridden; everything else is the REAL module.
//
// A first draft replaced the whole module with three stubs and the suite failed
// to load: `services/databaseAdapter.js:26` spreads `COMPANY_ID_ALIASES` from
// it, so a stub without that export threw "COMPANY_ID_ALIASES is not iterable"
// before any case ran. Worth recording — a module-wide mock silently drops
// every export the mock's author did not think of, and the failure surfaces in
// an unrelated file.
jest.mock('../../../middleware/companyScope', () => {
  const actual = jest.requireActual('../../../middleware/companyScope');
  return { ...actual, resolveTargetCompanyId: jest.fn(() => 'co-1') };
});

const SAFEDilutionService = require('../../../services/safeDilutionService');
const scenarioFundraiseController = require('../../../controllers/scenarioFundraiseController');

/**
 * A scenario with round numbers, so the expected answer is checkable by hand:
 *
 *   existingShares  10,000,000
 *   preMoney        $20,000,000   -> sharePrice            $2.00
 *   valuationCap    $10,000,000   -> capPrice              $1.00
 *   discountRate    20            -> discountedPrice       $1.60
 *   conversionPrice min(1.00, 1.60)                        $1.00  (cap wins)
 *   safeShares      $2,000,000 / $1.00                     2,000,000
 *   dilution        2,000,000 / 12,000,000                  16.666...%
 */
function makeReq(overrides = {}) {
  // `body` is merged, then `rest` is spread — NOT the whole `overrides`. A first
  // draft spread `...overrides` after the merged `body` and so re-overwrote it
  // with the caller's partial, dropping `instrument` and sending the request
  // down the priced branch. Five cases then read `calculationDetails` as
  // undefined, which looks exactly like the controller returning 500 and sent
  // me reading the controller instead of the helper. Recording it because the
  // merge order is the whole bug and it is invisible at the call sites.
  const { body: bodyOverrides, ...rest } = overrides;
  return {
    body: {
      preMoney: 20000000,
      raiseAmount: 2000000,
      instrument: 'safe',
      valuationCap: 10000000,
      discountRate: 20,
      existingShares: 10000000,
      stakeholders: [
        { stakeholderId: 'sh-1', name: 'Alice', sharesOwned: 6000000 },
        { stakeholderId: 'sh-2', name: 'Bob', sharesOwned: 4000000 },
      ],
      ...(bodyOverrides || {}),
    },
    params: {},
    query: {},
    user: { userId: 'user-1', companyId: 'co-1', role: 'founder' },
    ...rest,
  };
}

function makeRes() {
  const res = {
    statusCode: null,
    body: null,
    status: jest.fn(function (code) {
      this.statusCode = code;
      return this;
    }),
    json: jest.fn(function (payload) {
      this.body = payload;
      return this;
    }),
  };
  return res;
}

describe('#2032 the SAFE branch reaches the real service with a usable price', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reports real dilution for a SAFE, not zero', async () => {
    const req = makeReq();
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    expect(res.statusCode).toBe(200);
    const details = res.body.calculationDetails;

    // The assertion the mocked suite could not make. Before the fix every one
    // of these was 0.
    expect(details.safeShares).toBe(2000000);
    expect(details.dilutionPercentage).toBeCloseTo(16.6667, 3);
    expect(details.safeOwnership).toBeCloseTo(16.6667, 3);
  });

  it('produces a finite conversion price rather than NaN', async () => {
    // The root symptom, asserted directly. `NaN` is what made every downstream
    // figure 0 while nothing threw, so pinning finiteness is what stops the
    // whole family rather than one of its outputs.
    const req = makeReq();
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    const details = res.body.calculationDetails;
    expect(Number.isFinite(details.conversionPrice)).toBe(true);
    expect(details.conversionPrice).toBe(1);
    expect(Number.isFinite(details.pricePerShare)).toBe(true);
    expect(details.pricePerShare).toBe(2);
  });

  it('selects the valuation cap when the cap price is lower', async () => {
    // `conversionMethod` was ALSO wrong, not just the share count: with a NaN
    // discounted price, `capPrice < discountedPrice` is false, so it reported
    // 'discount' — naming the method that lost. A reader checking "did the cap
    // apply?" got the wrong answer with no number out of range to flag it.
    const req = makeReq();
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    expect(res.body.calculationDetails.conversionMethod).toBe('valuation_cap');
  });

  it('selects the discount when the discounted price is lower', async () => {
    // The other side of the same branch, so the method is not pinned by a
    // single scenario that happens to favour the cap. capPrice $10.00 here
    // (cap $100M / 10M shares) against a discounted $1.60, so the discount
    // wins.
    const req = makeReq({ body: { valuationCap: 100000000 } });
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    const details = res.body.calculationDetails;
    expect(details.conversionMethod).toBe('discount');
    expect(details.conversionPrice).toBeCloseTo(1.6, 6);
  });

  it('treats a note the same as a SAFE, since both take this branch', async () => {
    const req = makeReq({ body: { instrument: 'note' } });
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.calculationDetails.safeShares).toBe(2000000);
  });

  it('scales with the raise amount, so the figure is not a fixed constant', async () => {
    // A guard against the fix being "right" for one input. Before the fix the
    // answer was 0 for EVERY raise; a test on one scenario cannot distinguish
    // a correct calculation from a different constant.
    const small = makeRes();
    const large = makeRes();

    await scenarioFundraiseController.fundraise(makeReq({ body: { raiseAmount: 1000000 } }), small);
    await scenarioFundraiseController.fundraise(makeReq({ body: { raiseAmount: 4000000 } }), large);

    expect(small.body.calculationDetails.safeShares).toBe(1000000);
    expect(large.body.calculationDetails.safeShares).toBe(4000000);
    expect(large.body.calculationDetails.dilutionPercentage)
      .toBeGreaterThan(small.body.calculationDetails.dilutionPercentage);
  });

  it('responds to the discount rate, which the NaN path ignored entirely', async () => {
    // With a cap high enough that the discount decides, a bigger discount must
    // mean a lower conversion price and more shares. Before the fix the
    // discount rate had no effect on anything, because it was multiplied into
    // `undefined`.
    const mild = makeRes();
    const steep = makeRes();

    await scenarioFundraiseController.fundraise(
      makeReq({ body: { valuationCap: 100000000, discountRate: 10 } }), mild);
    await scenarioFundraiseController.fundraise(
      makeReq({ body: { valuationCap: 100000000, discountRate: 50 } }), steep);

    expect(mild.body.calculationDetails.conversionPrice).toBeCloseTo(1.8, 6);
    expect(steep.body.calculationDetails.conversionPrice).toBeCloseTo(1.0, 6);
    expect(steep.body.calculationDetails.safeShares)
      .toBeGreaterThan(mild.body.calculationDetails.safeShares);
  });

  it('passes the price under the name the service reads', async () => {
    // Asserted on the real call, as a direct guard on the defect: a future
    // rename on either side fails here rather than silently reproducing a
    // `undefined * x` collapse. Spied on the real module so the arithmetic
    // still executes.
    const spy = jest.spyOn(SAFEDilutionService, 'calculateSAFEDilution');

    await scenarioFundraiseController.fundraise(makeReq(), makeRes());

    const [params] = spy.mock.calls[0];
    expect(params.pricePerShare).toBe(2);
    expect(params).not.toHaveProperty('currentSharePrice');

    spy.mockRestore();
  });

  it('derives the price from preMoney and the effective share base', async () => {
    // `sharePrice` is `preMoney / effectiveExistingShares`, and #1859 fixed the
    // share-base summation feeding it. Pinned so a change there cannot
    // reintroduce a non-finite price by a different route.
    const res = makeRes();
    await scenarioFundraiseController.fundraise(
      makeReq({ body: { preMoney: 50000000, existingShares: 10000000 } }), res);

    expect(res.body.calculationDetails.pricePerShare).toBe(5);
  });

  it('still falls back to the summed stakeholder share base (#1859)', async () => {
    // With `existingShares` absent, the base is summed from stakeholders —
    // 6,000,000 + 4,000,000 — so the price is $20M/10M = $2.00 as before. This
    // asserts the SAFE branch benefits from that fix too, which it could not
    // while the price was discarded.
    const res = makeRes();
    const req = makeReq();
    delete req.body.existingShares;

    await scenarioFundraiseController.fundraise(req, res);

    expect(res.body.calculationDetails.pricePerShare).toBe(2);
    expect(res.body.calculationDetails.existingShares).toBe(10000000);
  });
});

describe('#2032 the service itself, as the contract the controller must meet', () => {
  /**
   * The wrong-key behaviour, pinned at the service boundary. These are the
   * measurements from the issue, kept as executable cases so "undefined price
   * yields 0, not an error" cannot quietly change into something that throws —
   * or, worse, into something that returns a plausible non-zero number.
   */
  const BASE = {
    safeAmount: 2000000,
    valuationCap: 10000000,
    discountRate: 20,
    existingShares: 10000000,
    stakeholders: [],
  };

  it('collapses to zero when the price arrives under the wrong name', async () => {
    const result = await SAFEDilutionService.calculateSAFEDilution({
      ...BASE,
      currentSharePrice: 2,
    });

    expect(Number.isNaN(result.conversionPrice)).toBe(true);
    expect(result.safeShares).toBe(0);
    expect(result.dilutionPercentage).toBe(0);
    // And the method is misreported, which is the part a reviewer would not
    // look for: 'discount' names the branch that did NOT win.
    expect(result.conversionMethod).toBe('discount');
  });

  it('computes correctly when the price arrives under the name it reads', async () => {
    const result = await SAFEDilutionService.calculateSAFEDilution({
      ...BASE,
      pricePerShare: 2,
    });

    expect(result.conversionPrice).toBe(1);
    expect(result.safeShares).toBe(2000000);
    expect(result.dilutionPercentage).toBeCloseTo(16.6667, 3);
    expect(result.conversionMethod).toBe('valuation_cap');
  });

  it('reads pricePerShare and never currentSharePrice', () => {
    // A source-level guard, because the two names are a rename apart and this
    // defect is exactly what one costs. If the service ever starts accepting
    // `currentSharePrice` as an alias, this fails and the decision gets made
    // deliberately rather than by drift.
    const src = require('fs').readFileSync(
      require('path').resolve(__dirname, '../../../services/safeDilutionService.js'),
      'utf8'
    );
    expect(src).not.toContain('currentSharePrice');
    expect(src).toContain('pricePerShare');
  });
});
