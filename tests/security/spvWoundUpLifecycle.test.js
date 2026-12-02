'use strict';

/**
 * Issue #2066 — a seventh SPV lifecycle status, `wound_up`.
 *
 * Before this, `VALID_STATUSES` had no member meaning "this fund ran its course
 * and was wound down": `wired` is the raise completing and `canceled` is the
 * deal falling through. `closeSPV` therefore wrote `wired`
 * (`LEGACY_STATUS_MAP.closed`), which made a closed SPV indistinguishable from
 * one that had merely finished raising — so a second close could not be
 * refused, and "has this SPV been closed?" was not answerable from `Status`.
 *
 * Decided on the issue:
 *   - new member `wound_up` (NOT `closed`: `closed` is a legacy spelling that
 *     already maps to `wired`, and that mapping is left as it is);
 *   - `wired -> [wound_up, canceled]`, and `wound_up` is terminal — it has no
 *     outgoing edge, including the "any -> canceled" shortcut, because
 *     `canceled` tells LPs their money is coming back;
 *   - `closeSPV` writes `wound_up` and refuses a second close with a 409.
 *
 * The model half runs against the REAL models/SPV. The controller half mocks
 * only the model's I/O methods and keeps its real enums and validator, for the
 * reason tests/security/spvNestedStatusVocabulary.test.js gives: incomplete
 * mocking is how the controller drifted from its model in #2033.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const RealSPV = jest.requireActual('../../models/SPV');

jest.mock('../../models/SPV', () => {
  const actual = jest.requireActual('../../models/SPV');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    LEGACY_STATUS_MAP: actual.LEGACY_STATUS_MAP,
    TRANSITION_RULES: actual.TRANSITION_RULES,
    WOUND_UP_STATUS: actual.WOUND_UP_STATUS,
    validateTransition: actual.validateTransition,
    normalizeStatus: actual.normalizeStatus,
    findById: jest.fn(),
    findOne: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    transitionTo: jest.fn(),
  };
});

jest.mock('../../models/SPVAssetModel', () => {
  const actual = jest.requireActual('../../models/SPVAssetModel');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    validators: actual.validators,
    find: jest.fn(),
    updateMany: jest.fn(),
  };
});

jest.mock('../../models/SPVInvestment', () => ({ find: jest.fn() }));

const httpMocks = require('node-mocks-http');
const SPV = require('../../models/SPV');
const SPVAsset = require('../../models/SPVAssetModel');
const SPVInvestment = require('../../models/SPVInvestment');
const controller = require('../../controllers/SPVNested');

const COMPANY = 'COMP-2066';
const SPVID = 'SPV-2066';

const spvRow = (overrides = {}) => ({
  _id: 'spv-row-2066',
  SPVID,
  Name: 'Wind-down SPV',
  Purpose: 'Investment vehicle',
  ParentCompanyID: COMPANY,
  ComplianceStatus: 'Compliant',
  Status: 'wired',
  ...overrides,
});

describe('#2066 model — wound_up is a declared, terminal lifecycle state', () => {
  it('declares wound_up as a status, between wired and canceled', () => {
    expect(RealSPV.VALID_STATUSES).toEqual(
      ['draft', 'in_review', 'raising', 'closing', 'wired', 'wound_up', 'canceled']
    );
    expect(RealSPV.WOUND_UP_STATUS).toBe('wound_up');
    expect(RealSPV.schema.Status.enum).toContain('wound_up');
    expect(RealSPV.validators.isValidStatus('wound_up')).toBe(true);
    expect(RealSPV.getValidStatuses()).toContain('wound_up');
  });

  it('wired may move to wound_up or canceled, and nothing else', () => {
    expect(RealSPV.TRANSITION_RULES.wired).toEqual(['wound_up', 'canceled']);
    expect(RealSPV.validateTransition('wired', 'wound_up')).toEqual({ valid: true });
    expect(RealSPV.validateTransition('wired', 'canceled')).toEqual({ valid: true });
  });

  it('wound_up has no outgoing edge', () => {
    expect(RealSPV.TRANSITION_RULES.wound_up).toEqual([]);
  });

  it('refuses EVERY transition out of wound_up, including the any -> canceled shortcut', () => {
    // The shortcut is the dangerous one: `canceled` is the status whose LP
    // email says "any funds you sent will be returned", so a wound-up fund
    // moving to canceled would mail a refund notice after a wind-down.
    for (const to of RealSPV.VALID_STATUSES) {
      const result = RealSPV.validateTransition('wound_up', to);
      expect(result.valid).toBe(false);
      expect(result.reason).toMatch(/wound_up/);
    }
  });

  it('only wired can reach wound_up', () => {
    for (const from of ['draft', 'in_review', 'raising', 'closing', 'canceled']) {
      expect(RealSPV.validateTransition(from, 'wound_up').valid).toBe(false);
    }
  });

  it('leaves the any -> canceled shortcut intact for every non-terminal state', () => {
    for (const from of ['draft', 'in_review', 'raising', 'closing', 'wired']) {
      expect(RealSPV.validateTransition(from, 'canceled')).toEqual({ valid: true });
    }
  });

  it('keeps the legacy closed -> wired mapping (migrating those rows is #2066 item 4)', () => {
    expect(RealSPV.LEGACY_STATUS_MAP.closed).toBe('wired');
    expect(RealSPV.normalizeStatus('wound_up')).toBe('wound_up');
    expect(RealSPV.normalizeStatus('Wound_Up')).toBe('wound_up');
  });
});

let req;
let res;

beforeEach(() => {
  jest.resetAllMocks();
  SPV.findById.mockResolvedValue(null);
  SPV.findOne.mockResolvedValue(null);
  SPV.findByIdAndUpdate.mockResolvedValue(null);
  // Faithful stand-in for the real version-asserted helper: re-read the row,
  // evaluate the caller's precondition against THAT row, then apply.
  SPV.transitionTo.mockImplementation(async (spvId, nextStatus, precondition, fields = {}) => {
    const fresh = await SPV.findOne({ SPVID: spvId });
    if (!fresh) throw new Error('SPV not found');
    if (typeof precondition === 'function') {
      const refusal = precondition(fresh);
      if (refusal) throw new Error(refusal);
    }
    return { ...fresh, ...fields, Status: nextStatus };
  });
  SPVAsset.find.mockResolvedValue([]);
  SPVAsset.updateMany.mockResolvedValue({ modifiedCount: 0 });
  SPVInvestment.find.mockResolvedValue([]);

  req = httpMocks.createRequest();
  req.user = { userId: 'u-2066', role: 'founder', companyId: COMPANY };
  req.params = { id: SPVID };
  res = httpMocks.createResponse();
});

describe('#2066 closeSPV writes wound_up', () => {
  it('moves a wired SPV to wound_up through the version-asserted transition', async () => {
    req.body = { reason: 'All assets distributed' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wired' }));

    await controller.closeSPV(req, res);

    expect(res.statusCode).toBe(200);
    expect(SPV.transitionTo).toHaveBeenCalledTimes(1);
    const [spvId, nextStatus, , fields] = SPV.transitionTo.mock.calls[0];
    expect(spvId).toBe(SPVID);
    expect(nextStatus).toBe('wound_up');
    expect(fields.closureReason).toBe('All assets distributed');
    expect(res._getJSONData().spv.Status).toBe('wound_up');
    // Not `wired` any more: that is what made a closed SPV indistinguishable
    // from one that had only finished raising.
    expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('still refuses to close while active assets remain, before writing anything', async () => {
    req.body = { reason: 'premature' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wired' }));
    SPVAsset.find.mockResolvedValue([{ _id: 'a1', status: 'active' }]);

    await controller.closeSPV(req, res);

    expect(res.statusCode).toBe(400);
    expect(SPV.transitionTo).not.toHaveBeenCalled();
  });
});

describe('#2066 closeSPV refuses a second close', () => {
  it('answers 409 SPV_ALREADY_WOUND_UP for an SPV that is already wound up, and writes nothing', async () => {
    req.body = { reason: 'again' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wound_up' }));

    await controller.closeSPV(req, res);

    expect(res.statusCode).toBe(409);
    const body = res._getJSONData();
    expect(body.error).toBe('SPV_ALREADY_WOUND_UP');
    expect(body.message).toMatch(/already been wound up/i);
    expect(body.SPVID).toBe(SPVID);
    expect(SPV.transitionTo).not.toHaveBeenCalled();
    expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('two sequential closes: the first succeeds, the second is refused', async () => {
    let stored = spvRow({ Status: 'wired' });
    SPV.findOne.mockImplementation(async () => ({ ...stored }));
    SPV.transitionTo.mockImplementation(async (_id, nextStatus, precondition, fields = {}) => {
      const refusal = precondition({ ...stored });
      if (refusal) throw new Error(refusal);
      stored = { ...stored, ...fields, Status: nextStatus };
      return { ...stored };
    });

    req.body = { reason: 'first' };
    await controller.closeSPV(req, res);
    expect(res.statusCode).toBe(200);

    const res2 = httpMocks.createResponse();
    await controller.closeSPV(req, res2);
    expect(res2.statusCode).toBe(409);
    expect(res2._getJSONData().error).toBe('SPV_ALREADY_WOUND_UP');
    expect(stored.closureReason).toBe('first');
  });

  it('refuses when the row became wound_up between the read and the write (precondition on the fresh row)', async () => {
    // The caller's snapshot says wired; the row transitionTo re-reads says
    // wound_up — another close landed in between. Must be the same 409, not a
    // 200 that silently re-closes, and not a 500.
    req.body = { reason: 'racing' };
    SPV.findOne
      .mockResolvedValueOnce(spvRow({ Status: 'wired' }))
      .mockResolvedValue(spvRow({ Status: 'wound_up' }));

    await controller.closeSPV(req, res);

    expect(res.statusCode).toBe(409);
    expect(res._getJSONData().error).toBe('SPV_ALREADY_WOUND_UP');
  });

  it('maps a version conflict from the guarded write to 409 rather than 500', async () => {
    req.body = { reason: 'conflict' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wired' }));
    SPV.transitionTo.mockImplementation(async () => {
      const err = new Error('version moved');
      err.code = 'TRANSITION_CONFLICT';
      throw err;
    });

    await controller.closeSPV(req, res);

    expect(res.statusCode).toBe(409);
    expect(res._getJSONData().error).toBe('SPV_CLOSE_CONFLICT');
  });
});

describe('#2066 closeSPV only winds up a wired SPV', () => {
  for (const status of ['draft', 'in_review', 'raising', 'closing']) {
    it(`refuses a '${status}' SPV with 409 and writes nothing`, async () => {
      // wired -> wound_up is the only edge into the new state. Closing a
      // fund that never finished raising is a cancellation, not a wind-down,
      // and previously this path also skipped the admin-only closing -> wired
      // guard by writing `wired` directly.
      req.body = { reason: 'not yet' };
      SPV.findOne.mockResolvedValue(spvRow({ Status: status }));

      await controller.closeSPV(req, res);

      expect(res.statusCode).toBe(409);
      const body = res._getJSONData();
      expect(body.error).toBe('SPV_CLOSE_NOT_ALLOWED');
      expect(body.currentStatus).toBe(status);
      expect(SPV.transitionTo).not.toHaveBeenCalled();
    });
  }

  it('keeps the existing 400 for a canceled SPV', async () => {
    req.body = { reason: 'after cancel' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'canceled' }));

    await controller.closeSPV(req, res);

    expect(res.statusCode).toBe(400);
    expect(SPV.transitionTo).not.toHaveBeenCalled();
  });
});

describe('#2066 liquidateSPV refuses a wound-up SPV', () => {
  it('answers 400 and never marks assets or runs the distribution', async () => {
    req.body = { distributionMethod: 'proportional' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wound_up' }));
    // Liquidatable assets present, so the terminal state is the only reason
    // to refuse.
    SPVAsset.find.mockResolvedValue([{
      _id: 'asset-1', spvId: 'spv-row-2066', status: 'sold',
      acquisitionCost: '100', currentValue: '200',
    }]);
    SPVInvestment.find.mockResolvedValue([{
      _id: 'inv-1', spvId: 'spv-row-2066', investorId: 'I1',
      investmentAmount: '100', equityPercentage: '100',
    }]);

    await controller.liquidateSPV(req, res);

    expect(res.statusCode).toBe(400);
    expect(SPVAsset.updateMany).not.toHaveBeenCalled();
    expect(SPV.transitionTo).not.toHaveBeenCalled();
  });
});
