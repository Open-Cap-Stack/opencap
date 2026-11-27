'use strict';

/**
 * Issue #2092: `PUT /api/v1/users/settings` and `PUT /api/v1/companies/:id/settings`
 * returned the settings as they were BEFORE the update.
 *
 * `models/Settings.js` called `findOneAndUpdate` with no options, and
 * `ZeroDBModel.findOneAndUpdate` defaults `returnNew = false` — it snapshots the
 * row at :1416, writes at :1441, and returns the snapshot at :1448. Both
 * controllers send that straight to the client (`settingsController.js:161`,
 * `:282`), so the write landed and the response contradicted it.
 *
 * A LOCAL SLIP, NOT A REPO-WIDE TRAP. 35 of the 80 `findOneAndUpdate` call
 * sites across controllers/ services/ models/ already pass `new: true`
 * (`CapitalReconciliation.js:226`, `SPVWire.js:183`, …). The convention is
 * established; Settings omitted it. So the fix follows the existing pattern
 * rather than changing a default that 45 other call sites depend on.
 *
 * WHY THIS SUITE EXISTS ALONGSIDE THE FOUR GREEN ONES.
 *
 * `tests/unit/models/Settings.test.js:248,257,335`,
 * `tests/unit/controllers/settingsController.test.js:125,137` and
 * `tests/integration/settingsEndpoints.test.js:136` all mock
 * `findOneAndUpdate` to resolve the MERGED object and then assert the result
 * equals it. That assertion can only ever pass — it tests the mock, not the
 * return contract. 55/55 green throughout.
 *
 * So this suite mocks only the TRANSPORT and asserts on what the real model
 * actually hands back, next to what it actually stored. The two must agree.
 */

jest.mock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');
const Settings = require('../../models/Settings');

/**
 * A transport whose stored row really changes, so "what came back" and "what is
 * in the table" are independently observable. A stub that always replayed the
 * initial row would make the stale return look correct, which is the shape of
 * the four suites that missed this.
 */
function installTransport(initial) {
  const puts = [];
  let row = { ...initial };

  zerodbService.queryTable = jest.fn(async () => ({
    data: [{ row_id: 'r1', row_data: { ...row } }],
  }));
  zerodbService._withRetry = jest.fn((fn) => fn());
  zerodbService.projectId = 'proj';
  zerodbService.useLocalFallback = false;
  zerodbService.client = {
    put: jest.fn(async (url, body) => {
      puts.push({ ...body.row_data });
      row = { ...body.row_data };
      return { data: {} };
    }),
    get: jest.fn(async () => ({ data: {} })),
  };

  return { puts, stored: () => ({ ...row }) };
}

describe('#2092 updateUserSettings returns the row it just wrote', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns the NEW theme, not the one it replaced', async () => {
    const { puts } = installTransport({
      userId: 'u1',
      theme: 'light',
      timezone: 'UTC',
      notifications: {},
    });

    const returned = await Settings.updateUserSettings('u1', { theme: 'dark' });

    // The write was never in doubt — assert it anyway, so a regression that
    // breaks the write instead of the return is not mistaken for this bug.
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ theme: 'dark' });

    // The assertion that was missing everywhere: on the RETURN.
    expect(returned).toMatchObject({ theme: 'dark' });
  });

  it('the returned object and the stored row agree on every updated key', async () => {
    const { stored } = installTransport({
      userId: 'u1',
      theme: 'light',
      timezone: 'UTC',
      language: 'en',
      notifications: {},
    });

    const returned = await Settings.updateUserSettings('u1', {
      theme: 'dark',
      timezone: 'America/New_York',
    });

    const row = stored();
    for (const key of ['theme', 'timezone']) {
      expect(returned[key]).toBe(row[key]);
    }
    // Untouched keys survive the merge — this is a partial-update endpoint.
    expect(returned.language).toBe('en');
  });
});

describe('#2092 updateCompanySettings returns the row it just wrote', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns the NEW value, not the one it replaced', async () => {
    const { puts } = installTransport({
      companyId: 'ainative-studio',
      fiscalYearEnd: '12-31',
      currency: 'USD',
    });

    const returned = await Settings.updateCompanySettings('ainative-studio', {
      currency: 'EUR',
    });

    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ currency: 'EUR' });
    expect(returned).toMatchObject({ currency: 'EUR' });
  });
});

describe('#2092 the endpoints hand the client the updated settings', () => {
  /**
   * End to end through the controller with the REAL model underneath — the seam
   * settingsController.test.js mocks away. `jest.resetModules()` is deliberately
   * NOT used: re-requiring the controller would bind it to a different
   * zerodbService mock instance than installTransport configures.
   */
  const controller = require('../../controllers/settingsController');

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('PUT /users/settings responds with the new theme', async () => {
    installTransport({ userId: 'u1', theme: 'light', timezone: 'UTC', notifications: {} });

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await controller.updateUserSettings(
      { params: {}, body: { theme: 'dark' }, query: {}, user: { userId: 'u1', id: 'u1', role: 'founder' } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    // The body is what a client renders. Before the fix it said 'light' while
    // the table said 'dark' — a UI that trusts its own PUT response shows the
    // user their change was ignored.
    expect(res.json.mock.calls[0][0]).toMatchObject({ theme: 'dark' });
  });
});
