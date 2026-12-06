/**
 * Activity logging — fundraise + board group (Issue #2229, wave-2 wiring)
 *
 * Verifies the entity-mutation handlers emit an activity-log record on the
 * SUCCESS path via logActivityFromReq, with the correct activityType, and that
 * a failed mutation (write rejects / 4xx guard) does NOT log.
 *
 * logActivityFromReq is mocked so these are pure unit tests: no ZeroDB, no
 * Activity model. The foundation (services/activityLogService.js, merged in
 * #2237) is contract-tested in its own suite; here we only assert the wiring.
 *
 * Coverage approach:
 *   - fundraisingRoundController: create / update / delete are exported
 *     controller functions, invoked directly with node-mocks-http.
 *   - board PUT/DELETE: makeBoardUpdateHandler / makeBoardDeleteHandler return
 *     plain (req,res) handlers, invoked directly.
 *   - board POST handlers are inline router closures (not separately exported),
 *     so they are not unit-invoked here — they share the identical
 *     logActivityFromReq call shape proven by the fundraise + factory cases, and
 *     are covered by the route/integration suites. See PR notes.
 */

const httpMocks = require('node-mocks-http');

// --- mocks -----------------------------------------------------------------
jest.mock('../../../services/activityLogService', () => ({
  logActivityFromReq: jest.fn().mockResolvedValue({ activityId: 'act-1' }),
}));
jest.mock('../../../services/databaseAdapter');

// companyScope: let ownership checks pass and resolve a scope, so handlers
// reach their write + log path. Only the pieces the handlers touch are mocked.
jest.mock('../../../middleware/companyScope', () => ({
  resolveTargetCompanyId: jest.fn(() => 'company-1'),
  assertCompanyOwnership: jest.fn(() => true),
  stripTenancyFields: jest.fn((body) => ({ ...body })),
  COMPANY_ID_ALIASES: ['companyId'],
}));

const { logActivityFromReq } = require('../../../services/activityLogService');
const databaseAdapter = require('../../../services/databaseAdapter');
const fundraisingRoundController = require('../../../controllers/fundraisingRoundController');
const {
  makeBoardUpdateHandler,
  makeBoardDeleteHandler,
} = require('../../../middleware/boardRouteGuards');

const makeReqRes = (overrides = {}) => {
  const req = httpMocks.createRequest({
    user: { userId: 'u-1', role: 'admin', companyId: 'company-1' },
    ...overrides,
  });
  const res = httpMocks.createResponse();
  return { req, res };
};

beforeEach(() => {
  jest.clearAllMocks();
  logActivityFromReq.mockResolvedValue({ activityId: 'act-1' });
});

describe('Issue #2229 — fundraise controller activity logging', () => {
  it('createFundraisingRound logs FundraisingRoundUpdate on success', async () => {
    const { req, res } = makeReqRes();
    req.body = { RoundName: 'Series A', TargetAmount: 1000000 };
    databaseAdapter.create.mockResolvedValue({
      _id: 'fr-1',
      companyId: 'company-1',
      RoundName: 'Series A',
    });

    await fundraisingRoundController.createFundraisingRound(req, res);

    expect(res.statusCode).toBe(201);
    expect(logActivityFromReq).toHaveBeenCalledTimes(1);
    const [reqArg, payload] = logActivityFromReq.mock.calls[0];
    expect(reqArg).toBe(req);
    expect(payload.activityType).toBe('FundraisingRoundUpdate');
    expect(payload.changesMade).toBe('Created fundraising round Series A');
    expect(payload.relatedObjects).toEqual(['fr-1']);
  });

  it('updateFundraisingRound logs FundraisingRoundUpdate on success', async () => {
    const { req, res } = makeReqRes();
    req.params = { id: 'fr-1' };
    req.body = { RoundName: 'Series A (updated)' };
    // resolveOwnedRound -> findById; then findByIdAndUpdate.
    databaseAdapter.findById.mockResolvedValue({ _id: 'fr-1', companyId: 'company-1', RoundName: 'Series A' });
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ _id: 'fr-1', companyId: 'company-1', RoundName: 'Series A (updated)' });

    await fundraisingRoundController.updateFundraisingRound(req, res);

    expect(res.statusCode).toBe(200);
    expect(logActivityFromReq).toHaveBeenCalledTimes(1);
    expect(logActivityFromReq.mock.calls[0][1].activityType).toBe('FundraisingRoundUpdate');
    expect(logActivityFromReq.mock.calls[0][1].changesMade).toBe('Updated fundraising round Series A (updated)');
  });

  it('deleteFundraisingRound logs FundraisingRoundUpdate on success', async () => {
    const { req, res } = makeReqRes();
    req.params = { id: 'fr-1' };
    databaseAdapter.findById.mockResolvedValue({ _id: 'fr-1', companyId: 'company-1', RoundName: 'Series A' });
    databaseAdapter.findByIdAndDelete.mockResolvedValue({ _id: 'fr-1' });

    await fundraisingRoundController.deleteFundraisingRound(req, res);

    expect(res.statusCode).toBe(200);
    expect(logActivityFromReq).toHaveBeenCalledTimes(1);
    expect(logActivityFromReq.mock.calls[0][1].activityType).toBe('FundraisingRoundUpdate');
    expect(logActivityFromReq.mock.calls[0][1].changesMade).toBe('Deleted fundraising round Series A');
  });

  it('does NOT log when the create write fails', async () => {
    const { req, res } = makeReqRes();
    req.body = { RoundName: 'Series A' };
    databaseAdapter.create.mockRejectedValue(new Error('zerodb down'));

    await fundraisingRoundController.createFundraisingRound(req, res);

    expect(res.statusCode).toBe(400);
    expect(logActivityFromReq).not.toHaveBeenCalled();
  });

  it('does NOT log when access is denied (no company scope, 403)', async () => {
    const companyScope = require('../../../middleware/companyScope');
    companyScope.resolveTargetCompanyId.mockReturnValueOnce(null);
    const { req, res } = makeReqRes({ user: { userId: 'u-1', role: 'admin' } });
    req.body = { RoundName: 'Series A' };

    await fundraisingRoundController.createFundraisingRound(req, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
    expect(logActivityFromReq).not.toHaveBeenCalled();
  });
});

describe('Issue #2229 — board PUT/DELETE factory activity logging', () => {
  it('makeBoardUpdateHandler logs the configured activityType on success', async () => {
    const handler = makeBoardUpdateHandler('BoardMeeting', 'Board meeting', {
      type: 'BoardMeetingUpdate',
      updatedVerb: 'Updated',
    });
    const { req, res } = makeReqRes();
    req.params = { id: 'bm-1' };
    req.body = { title: 'Q4 Board Meeting' };
    databaseAdapter.findById.mockResolvedValue({ _id: 'bm-1', companyId: 'company-1', title: 'Q4 Board Meeting' });
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ _id: 'bm-1', companyId: 'company-1', title: 'Q4 Board Meeting' });

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(logActivityFromReq).toHaveBeenCalledTimes(1);
    const payload = logActivityFromReq.mock.calls[0][1];
    expect(payload.activityType).toBe('BoardMeetingUpdate');
    expect(payload.changesMade).toBe('Updated board meeting Q4 Board Meeting');
    expect(payload.relatedObjects).toEqual(['bm-1']);
  });

  it('makeBoardDeleteHandler logs the configured activityType on success', async () => {
    const handler = makeBoardDeleteHandler('BoardMember', 'Board member', 'removed', {
      type: 'BoardMemberUpdate',
      deletedVerb: 'Removed',
    });
    const { req, res } = makeReqRes();
    req.params = { id: 'bmem-1' };
    databaseAdapter.findById.mockResolvedValue({ _id: 'bmem-1', companyId: 'company-1', name: 'Jane Doe' });
    databaseAdapter.findByIdAndDelete.mockResolvedValue({ _id: 'bmem-1' });

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(logActivityFromReq).toHaveBeenCalledTimes(1);
    const payload = logActivityFromReq.mock.calls[0][1];
    expect(payload.activityType).toBe('BoardMemberUpdate');
    expect(payload.changesMade).toBe('Removed board member Jane Doe');
  });

  it('board factory does NOT log when the record is not owned (403/404)', async () => {
    const companyScope = require('../../../middleware/companyScope');
    companyScope.assertCompanyOwnership.mockReturnValueOnce(false);
    const handler = makeBoardUpdateHandler('BoardMeeting', 'Board meeting', {
      type: 'BoardMeetingUpdate',
      updatedVerb: 'Updated',
    });
    const { req, res } = makeReqRes();
    req.params = { id: 'bm-1' };
    req.body = { title: 'x' };
    databaseAdapter.findById.mockResolvedValue({ _id: 'bm-1', companyId: 'other-company', title: 'x' });

    await handler(req, res);

    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(logActivityFromReq).not.toHaveBeenCalled();
  });

  it('board factory without an activity option does not log (back-compat)', async () => {
    const handler = makeBoardUpdateHandler('BoardMeeting', 'Board meeting');
    const { req, res } = makeReqRes();
    req.params = { id: 'bm-1' };
    req.body = { title: 'x' };
    databaseAdapter.findById.mockResolvedValue({ _id: 'bm-1', companyId: 'company-1', title: 'x' });
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ _id: 'bm-1', companyId: 'company-1', title: 'x' });

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(logActivityFromReq).not.toHaveBeenCalled();
  });
});
