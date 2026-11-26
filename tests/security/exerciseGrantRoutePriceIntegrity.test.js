/**
 * Issue #1291 — `POST /api/v1/equity-grants/:id/exercise` trusted a
 * client-supplied `exercisePrice`.
 *
 *     const { sharesToExercise, exercisePrice, ... } = req.body;
 *     ...
 *     exercisePrice: exercisePrice || grant.strikePrice,
 *     totalCost: sharesToExercise * (exercisePrice || grant.strikePrice),
 *
 * `||` prefers the caller's figure and falls back to the grant's authoritative
 * `strikePrice` only when the caller omits one — and a caller always sends one.
 * So any founder/manager/admin could write an arbitrary price (including
 * near-zero) into the grant's permanent `exerciseHistory` and `totalCost`,
 * which is what Form 3921 and the cap table's cost basis are built from.
 *
 * ## Why this file exists even though the hole is closed
 *
 * This is the SECOND time this exact hole appeared on this path:
 *
 *   #1234 fixed `models/EquityGrant.js::recordExercise` to ignore a caller
 *         price and derive totalCost itself — but that fix lived entirely in
 *         the model, and this controller wrote directly through
 *         `databaseAdapter.findByIdAndUpdate`, never calling it. The route
 *         stayed exploitable while the issue read as fixed.
 *
 *   #1261 then made the controller delegate its ledger write to
 *         `recordExercise` (to fix a lost-update race), which incidentally
 *         closed #1291 as well — the controller no longer destructures
 *         `exercisePrice` at all.
 *
 * So the hole is shut, but it was shut as a SIDE EFFECT of a concurrency fix,
 * not by anything that states price integrity as a requirement of this route.
 * Nothing stops a future refactor from reinstating a direct write here and
 * reopening it for a third time — `tests/security/exercisePriceIntegrity.test.js`
 * covers the model and the exercise-request service, and has no case for this
 * controller.
 *
 * These tests therefore assert the property at the ROUTE, structurally and
 * behaviourally, so the guarantee survives independently of how the write
 * happens to be implemented.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  findOneAndUpdate: jest.fn(),
  aggregate: jest.fn()
}));

jest.mock('../../services/documentTemplateService', () => ({
  generateDocument: jest.fn().mockResolvedValue({ content: '', htmlContent: '' })
}));

jest.mock('../../models/EquityGrant', () => ({
  recordExercise: jest.fn()
}));

const fs = require('fs');
const path = require('path');
const controller = require('../../controllers/equityGrantController');
const databaseAdapter = require('../../services/databaseAdapter');
const EquityGrant = require('../../models/EquityGrant');

const COMPANY = 'COMP-OWN';
const STRIKE = 10;
const GRANT_ROW = 'row-grant-1291';

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const mkReq = (body) => ({
  params: { id: GRANT_ROW },
  query: {},
  body,
  user: { _id: 'u1', userId: 'u1', role: 'founder', companyId: COMPANY }
});

const grantRow = () => ({
  row_id: GRANT_ROW,
  grantId: 'GRANT-1291',
  companyId: COMPANY,
  numberOfShares: 10000,
  exercisedShares: 0,
  exerciseHistory: [],
  strikePrice: STRIKE,
  status: 'active',
  grantDate: '2020-01-01',
  vestingStartDate: '2020-01-01',
  vestingSchedule: { vestingPeriodMonths: 48, cliffMonths: 12, vestingFrequency: 'monthly' }
});

describe('Issue #1291 — the exercise ROUTE must not accept a caller price', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(grantRow());
    EquityGrant.recordExercise.mockResolvedValue({ acknowledged: true, modifiedCount: 1 });
  });

  it('does not pass a caller-supplied exercisePrice down to the ledger write', async () => {
    const res = mkRes();
    await controller.exerciseGrant(
      mkReq({ sharesToExercise: 100, exercisePrice: 0.01 }),
      res
    );

    expect(EquityGrant.recordExercise).toHaveBeenCalled();
    const [, payload] = EquityGrant.recordExercise.mock.calls[0];

    // The authoritative price lives on the grant. Nothing the caller sends may
    // reach the write — not as an override, and not as a "fallback" that a
    // caller can always trigger by supplying a value.
    expect(payload).not.toHaveProperty('exercisePrice');
    expect(payload).not.toHaveProperty('totalCost');
  });

  it('does not pass a caller-supplied totalCost either', async () => {
    // The other half of the same hole: a supplied totalCost that disagreed
    // with price x shares was accepted alongside the price.
    const res = mkRes();
    await controller.exerciseGrant(
      mkReq({ sharesToExercise: 100, exercisePrice: 0.01, totalCost: 1 }),
      res
    );

    const [, payload] = EquityGrant.recordExercise.mock.calls[0];
    expect(payload).not.toHaveProperty('totalCost');
  });

  it('ignores a zero exercisePrice rather than treating it as "not supplied"', async () => {
    // `exercisePrice || grant.strikePrice` happened to fall through on 0, so a
    // caller sending 0 got the grant's price. That accident must not be the
    // reason this is safe — 0 must be ignored because NO caller price is read,
    // not because 0 is falsy.
    const res = mkRes();
    await controller.exerciseGrant(
      mkReq({ sharesToExercise: 100, exercisePrice: 0 }),
      res
    );

    const [, payload] = EquityGrant.recordExercise.mock.calls[0];
    expect(payload).not.toHaveProperty('exercisePrice');
  });

  it('still records the exercise and answers 200', async () => {
    // The guarantee must not be delivered by refusing the request.
    databaseAdapter.findById
      .mockResolvedValueOnce(grantRow())
      .mockResolvedValueOnce({ ...grantRow(), exercisedShares: 100 });

    const res = mkRes();
    await controller.exerciseGrant(
      mkReq({ sharesToExercise: 100, exercisePrice: 0.01 }),
      res
    );

    expect(res.statusCode).toBe(200);
    expect(EquityGrant.recordExercise).toHaveBeenCalledWith(
      'GRANT-1291',
      expect.objectContaining({ sharesExercised: 100 })
    );
  });

  it('forwards only the fields a caller is allowed to choose', async () => {
    // Positive statement of the contract, so a future field added to the
    // request body cannot quietly join the write.
    const res = mkRes();
    await controller.exerciseGrant(
      mkReq({
        sharesToExercise: 100,
        paymentMethod: 'check',
        notes: 'partial',
        exercisePrice: 0.01,
        totalCost: 1,
        exercisedShares: 999999,
        status: 'exercised'
      }),
      res
    );

    const [, payload] = EquityGrant.recordExercise.mock.calls[0];
    const allowed = new Set(['sharesExercised', 'paymentMethod', 'notes', 'exerciseDate']);
    for (const key of Object.keys(payload)) {
      expect(allowed.has(key)).toBe(true);
    }
    // And the two the caller legitimately controls still arrive.
    expect(payload.sharesExercised).toBe(100);
    expect(payload.paymentMethod).toBe('check');
  });

  it('the handler does not read exercisePrice out of the request body at all', () => {
    // Structural backstop. The behavioural cases above go through
    // `recordExercise`, so they would all still pass if someone reinstated a
    // direct `databaseAdapter.findByIdAndUpdate` write alongside it that used
    // a caller price — which is exactly the shape #1234 left behind and #1291
    // was filed for. Asserting the field is never destructured or referenced
    // in this handler catches that reintroduction regardless of how the write
    // is routed.
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'equityGrantController.js'),
      'utf8'
    );

    const handler = src.slice(src.indexOf('exports.exerciseGrant'));
    const end = handler.indexOf('\nexports.');
    const body = end === -1 ? handler : handler.slice(0, end);

    // Strip comments: the explanatory notes legitimately mention the field by
    // name, and this assertion is about CODE.
    const code = body
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/.*$/gm, '');

    expect(code).not.toMatch(/\bexercisePrice\b/);
    expect(code).not.toMatch(/\btotalCost\b/);
  });

  it('the ledger write still goes through the model, not a direct adapter write', () => {
    // The property above is only durable while this handler delegates. A
    // direct write here is what made #1234's model-only fix insufficient.
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'equityGrantController.js'),
      'utf8'
    );

    const handler = src.slice(src.indexOf('exports.exerciseGrant'));
    const end = handler.indexOf('\nexports.');
    const body = end === -1 ? handler : handler.slice(0, end);
    const code = body
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/.*$/gm, '');

    expect(code).toMatch(/EquityGrant\.recordExercise\(/);
    expect(code).not.toMatch(/databaseAdapter\.findByIdAndUpdate\(/);
  });
});
