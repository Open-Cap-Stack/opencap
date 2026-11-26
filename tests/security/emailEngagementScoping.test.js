'use strict';

/**
 * Issue #1028 — getEngagementReport leaked every tenant when ?companyId was omitted
 *
 * The sibling of getAnalytics, and missed by #1030's fix the same way
 * getAnalytics was missed by #988: one function away in the same file.
 *
 * WHY IT FAILS DIFFERENTLY FROM getAnalytics, AND WHY THAT MATTERS
 *
 * getAnalytics reaches a service that builds `if (companyId) query.companyId =
 * companyId`, so the falsy case visibly drops the filter — there is an `if` to
 * notice. getEngagementReport instead passes `{ companyId }` straight to
 * databaseAdapter.find (emailTrackingService.js:595), and an undefined value is
 * SERIALISED AWAY:
 *
 *     JSON.stringify({ companyId: undefined }) === '{}'
 *
 * So the query reaching ZeroDB has no filter at all. There is no guard clause
 * anywhere to read as suspicious — the leak is a property of JSON, which is why
 * grepping for the `if (companyId)` shape would NOT have found this one.
 *
 * The assertion that matters is therefore about what the service is CALLED
 * with, not just the status code: a handler that returns 200 having passed
 * `undefined` downstream has already leaked.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/emailTrackingService', () => ({
  getEngagementReport: jest.fn(),
  getAnalytics: jest.fn(),
}));

const emailTrackingService = require('../../services/emailTrackingService');
const controller = require('../../controllers/emailTrackingController');

const OWNER_CO = 'ainative-studio';
const OTHER_CO = 'spacetime-industries';

// service_provider is the lowest role the route admits, so it is the right probe.
const OUTSIDER = { userId: 'sp-1', role: 'service_provider', companyId: OTHER_CO };
const SCOPELESS = { userId: 'n-1', role: 'service_provider', companyId: null };
const ADMIN = { userId: 'sa', role: 'super_admin', companyId: OTHER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (user, query = {}) => {
  const res = mkRes();
  await controller.getEngagementReport({ query, body: {}, params: {}, user }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  emailTrackingService.getEngagementReport.mockResolvedValue({ recipients: {} });
});

describe('Issue #1028 — getEngagementReport company scoping', () => {
  it('confines a non-admin who supplies NO companyId', async () => {
    await call(OUTSIDER, {});

    // The decisive assertion. Passing undefined here is the leak: it
    // serialises to an empty filter and matches every tenant's rows.
    expect(emailTrackingService.getEngagementReport).toHaveBeenCalledWith(OTHER_CO);
    expect(emailTrackingService.getEngagementReport).not.toHaveBeenCalledWith(undefined);
  });

  it('ignores a cross-company companyId rather than honouring it', async () => {
    await call(OUTSIDER, { companyId: OWNER_CO });

    const [passed] = emailTrackingService.getEngagementReport.mock.calls[0];
    expect(passed).toBe(OTHER_CO);
    expect(passed).not.toBe(OWNER_CO);
  });

  it('serves a scopeless non-admin nothing rather than the platform', async () => {
    const res = await call(SCOPELESS, {});

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({});
    expect(emailTrackingService.getEngagementReport).not.toHaveBeenCalled();
  });

  it('still allows an admin a deliberate platform-wide view', async () => {
    // The three-state contract: undefined must still mean "no filter" for a
    // platform operator, or the fix would break legitimate admin reporting.
    await call(ADMIN, {});

    expect(emailTrackingService.getEngagementReport).toHaveBeenCalled();
  });

  it('lets an admin target a specific company', async () => {
    await call(ADMIN, { companyId: OWNER_CO });

    expect(emailTrackingService.getEngagementReport).toHaveBeenCalledWith(OWNER_CO);
  });

  it('is not vacuously refusing everyone', async () => {
    // If every case above passed because the handler refuses unconditionally,
    // this fails.
    const res = await call({ userId: 'f-1', role: 'founder', companyId: OWNER_CO }, {});

    expect(res.statusCode).toBe(200);
    expect(emailTrackingService.getEngagementReport).toHaveBeenCalledWith(OWNER_CO);
  });
});
