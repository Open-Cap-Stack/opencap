'use strict';

/**
 * Issue #1930 item 4b: the same method-read-as-field defect as items 3 and 4,
 * but in code that does NOT crash — so unlike the rest of that issue, this one
 * has been live and user-visible the whole time.
 *
 * `controllers/valuation409AController.js:988-989`, in `getCompanySummary`:
 *
 *     daysUntilExpiration:  currentValuation.daysUntilExpiration
 *     needsRenewalReminder: currentValuation.needsRenewalReminder
 *
 * Both are STATIC METHODS on the model, not stored fields:
 *
 *     getDaysUntilExpiration  Valuation409A.js:397  arity 1  not in schema
 *     needsRenewalReminder    Valuation409A.js:409  arity 1  not in schema
 *
 * `getDaysUntilExpiration` is also a NAME mismatch, not just a shape one — the
 * field read uses `daysUntilExpiration`, which the model never exposes under
 * that spelling at all. (The only `daysUntilExpiration:` write in the repo is
 * on the unrelated ExerciseRequest model, set to null.)
 *
 * A field read of a method name is `undefined`, and `undefined` serialises away
 * in JSON — so both keys vanish from the response rather than carrying a wrong
 * value. Consequence: the UI can never warn that a 409A is about to expire,
 * and there is nothing visibly wrong on screen to prompt anyone to look.
 *
 * Route: GET /api/v1/valuations/company/:companyId/summary
 * (valuation409ARoutes.js:252), gated super_admin | admin | founder | accountant.
 *
 * Mocked at the model boundary only; the controller under test is real.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/Valuation409A');

const Valuation409A = require('../../models/Valuation409A');
const RealValuation409A = jest.requireActual('../../models/Valuation409A');
const controller = require('../../controllers/valuation409AController');

const COMPANY = 'COMP-1930B';
const DAY = 24 * 60 * 60 * 1000;
const iso = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toISOString();

/**
 * The three static helpers are delegated to the REAL implementations, so this
 * test pins the controller's use of them rather than re-stating their logic.
 * Only the data access (`find`, `findCurrentValuation`) is stubbed.
 */
const useRealHelpers = () => {
  Valuation409A.getDaysUntilExpiration = RealValuation409A.getDaysUntilExpiration;
  Valuation409A.needsRenewalReminder = RealValuation409A.needsRenewalReminder.bind(
    RealValuation409A
  );
  Valuation409A.isExpired = RealValuation409A.isExpired;
};

const callSummary = async (current, all = []) => {
  useRealHelpers();
  Valuation409A.find = jest.fn().mockResolvedValue(all);
  Valuation409A.findCurrentValuation = jest.fn().mockResolvedValue(current);

  const req = {
    params: { companyId: COMPANY },
    query: {},
    user: { role: 'super_admin', companyId: COMPANY, userId: 'u1' }
  };
  let payload;
  let status = 200;
  const res = {
    status: (c) => { status = c; return res; },
    json: (p) => { payload = p; return res; }
  };

  await controller.getCompanySummary(req, res);
  return { status, payload };
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#1930 item 4b: company 409A summary reports real expiry state', () => {
  it('reports the day count for a valuation inside the renewal window', async () => {
    const current = {
      valuationId: 'VAL-45D',
      companyId: COMPANY,
      status: 'approved',
      fairMarketValue: 2.5,
      effectiveDate: iso(-320),
      expirationDate: iso(45)
    };

    const { status, payload } = await callSummary(current, [current]);

    expect(status).toBe(200);
    const cv = payload.data.currentValuation;

    // Pre-fix both of these were undefined and serialised away entirely.
    expect(cv.daysUntilExpiration).toBeGreaterThanOrEqual(44);
    expect(cv.daysUntilExpiration).toBeLessThanOrEqual(45);
    // 45 days out, approved, inside the model's 60-day window.
    expect(cv.needsRenewalReminder).toBe(true);
  });

  it('does not raise a renewal reminder for a valuation with months left', async () => {
    const current = {
      valuationId: 'VAL-200D',
      companyId: COMPANY,
      status: 'approved',
      fairMarketValue: 3.0,
      effectiveDate: iso(-160),
      expirationDate: iso(200)
    };

    const { payload } = await callSummary(current, [current]);
    const cv = payload.data.currentValuation;

    // The false here is load-bearing: pre-fix `undefined` was ALSO falsy, so a
    // test asserting only the truthy case would have passed against the bug.
    expect(cv.needsRenewalReminder).toBe(false);
    expect(typeof cv.needsRenewalReminder).toBe('boolean');
    expect(cv.daysUntilExpiration).toBeGreaterThan(190);
  });

  it('serialises both keys rather than dropping them from the response', async () => {
    const current = {
      valuationId: 'VAL-10D',
      companyId: COMPANY,
      status: 'approved',
      fairMarketValue: 4.0,
      effectiveDate: iso(-350),
      expirationDate: iso(10)
    };

    const { payload } = await callSummary(current, [current]);
    // JSON round-trip is the actual client contract, and is where `undefined`
    // disappeared without trace pre-fix.
    const cv = JSON.parse(JSON.stringify(payload)).data.currentValuation;

    expect(Object.prototype.hasOwnProperty.call(cv, 'daysUntilExpiration')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(cv, 'needsRenewalReminder')).toBe(true);
    expect(typeof cv.daysUntilExpiration).toBe('number');
    expect(cv.needsRenewalReminder).toBe(true);
  });

  it('reports null, not zero, when a current valuation carries no expiration date', async () => {
    // A 0 would read as "expires today" — a false alarm on a compliance
    // surface. The model returns null for this case and that must survive.
    const current = {
      valuationId: 'VAL-NO-EXP',
      companyId: COMPANY,
      status: 'approved',
      fairMarketValue: 5.0,
      effectiveDate: iso(-30)
    };

    const { payload } = await callSummary(current, [current]);
    const cv = payload.data.currentValuation;

    expect(cv.daysUntilExpiration).toBeNull();
    expect(cv.needsRenewalReminder).toBe(false);
  });

  it('leaves the no-current-valuation case alone', async () => {
    const { payload } = await callSummary(null, []);

    expect(payload.data.currentValuation).toBeNull();
    expect(payload.data.hasCurrentValuation).toBe(false);
    expect(payload.data.needsNewValuation).toBe(true);
  });
});
