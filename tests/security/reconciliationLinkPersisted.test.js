'use strict';

/**
 * Issue #2084: `POST /api/v1/capital-reconciliation/:id/link` marked a row
 * RECONCILED but never persisted the link it was called to create.
 *
 * `recordDecision` destructured `{ status, matchedBy, notes }` while the
 * controller passed five fields, so `capitalRecordType` and `capitalRecordId`
 * were dropped. The row went to RECONCILED — counted by `getSummary` as capital
 * confirmed against an OpenCap record — while pointing at no record at all, and
 * `/confirm` then 400'd with "Use /link to attach one", which is the endpoint
 * that had just silently failed.
 *
 * WHY THIS SUITE EXISTS ALONGSIDE reconciliationActionsApi.test.js.
 *
 * That suite mocks the model out (`recordDecision: jest.fn()`) and asserts on
 * `recordDecision.mock.calls[0]` — the ARGUMENTS the controller passed. The
 * controller was never the broken half, so the assertion was green throughout.
 * Two details made it actively misleading:
 *
 *   - its mock is `async (id, c, u) => ({ ...row(), ...u })`, which spreads
 *     whatever the controller sent and so manufactures exactly the field the
 *     real model dropped;
 *   - its `row()` fixture already carries `capitalRecordId: 'safe_1'`, so the
 *     assertion would pass even if the controller passed nothing.
 *
 * So this suite mocks only the TRANSPORT (`zerodbService`) and asserts on the
 * `row_data` that actually reaches the wire. A mock that stands in for the code
 * under test cannot test that code — the whole point of #2084.
 */

jest.mock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');
const CapitalReconciliation = require('../../models/CapitalReconciliation');
const SAFE = require('../../models/SAFE');
const controller = require('../../controllers/capitalReconciliationController');

const COMPANY = 'ainative-studio';

/**
 * The row a user manually links: the engine found nothing, so there is no
 * suggestion to confirm and `/link` is the only route to a reconciled state.
 * Deliberately carries NO capitalRecordId — a fixture that already had one
 * would hide exactly this bug, which is how it shipped.
 */
function storedRow(overrides = {}) {
  return {
    reconciliationId: 'rec_1',
    companyId: COMPANY,
    accountingTransactionId: 'acctx_1',
    status: 'REVIEW_REQUIRED',
    confidenceScore: 0,
    ...overrides,
  };
}

/** Capture every `row_data` PUT to the store. */
function installTransport(row) {
  const puts = [];
  zerodbService.queryTable = jest.fn().mockResolvedValue({
    data: [{ row_id: 'r1', row_data: row }],
  });
  zerodbService._withRetry = jest.fn((fn) => fn());
  zerodbService.projectId = 'proj';
  zerodbService.useLocalFallback = false;
  zerodbService.client = {
    put: jest.fn(async (url, body) => {
      puts.push(body?.row_data);
      return { data: {} };
    }),
    get: jest.fn(async () => ({ data: {} })),
  };
  return puts;
}

describe('#2084 recordDecision persists the capital record link', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('writes capitalRecordId and capitalRecordType to the store', async () => {
    const puts = installTransport(storedRow());

    await CapitalReconciliation.recordDecision('rec_1', COMPANY, {
      status: 'RECONCILED',
      matchedBy: 'u_f',
      capitalRecordType: 'safe',
      capitalRecordId: 'safe_1',
      notes: 'Manually linked by user',
    });

    expect(puts).toHaveLength(1);
    // The assertion that was missing: on the WRITE, not on the call arguments.
    expect(puts[0]).toMatchObject({
      status: 'RECONCILED',
      matchedBy: 'u_f',
      capitalRecordType: 'safe',
      capitalRecordId: 'safe_1',
    });
  });

  it('never writes an id without its type, so the link stays resolvable', async () => {
    // `create` already refuses this shape (models/CapitalReconciliation.js:152):
    // a row naming a capital record must say which table to resolve it in, or
    // the link is unusable. The update path must not be the hole in that rule.
    const puts = installTransport(storedRow());

    await expect(
      CapitalReconciliation.recordDecision('rec_1', COMPANY, {
        status: 'RECONCILED',
        capitalRecordId: 'safe_1',
      })
    ).rejects.toThrow(/capitalRecordType is required/i);

    expect(puts).toHaveLength(0);
  });

  it('refuses an unknown capitalRecordType rather than writing it', async () => {
    const puts = installTransport(storedRow());

    await expect(
      CapitalReconciliation.recordDecision('rec_1', COMPANY, {
        status: 'RECONCILED',
        capitalRecordType: 'not_a_type',
        capitalRecordId: 'x_1',
      })
    ).rejects.toThrow(/Invalid capitalRecordType/i);

    expect(puts).toHaveLength(0);
  });

  it('leaves an existing link untouched when a decision names no record', async () => {
    // `/ignore` and `/reject` pass no link fields. Absent must mean "do not
    // change it", not "clear it" — the engine's suggestion is what a later
    // reviewer reads to understand why the row was flagged.
    const puts = installTransport(
      storedRow({ status: 'MATCHED', capitalRecordType: 'safe', capitalRecordId: 'safe_9' })
    );

    await CapitalReconciliation.recordDecision('rec_1', COMPANY, {
      status: 'IGNORED',
      matchedBy: 'u_f',
    });

    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      status: 'IGNORED',
      capitalRecordType: 'safe',
      capitalRecordId: 'safe_9',
    });
  });
});

describe('#2084 the link endpoint reconciles against a resolvable record', () => {
  /**
   * End to end through the controller with the REAL model underneath, which is
   * the seam reconciliationActionsApi.test.js mocks away. Only the transport
   * and the capital-record lookup are stubbed.
   *
   * Deliberately NOT `jest.resetModules()`: re-requiring the controller would
   * hand it a fresh model bound to a different `zerodbService` mock instance
   * than the one `installTransport` configures, and `loadOwnedRow` would then
   * 404 on a row that is right there. Costing an hour of this fix.
   */
  let safeFindOne;

  beforeEach(() => {
    jest.clearAllMocks();
    safeFindOne = jest
      .spyOn(SAFE, 'findOne')
      .mockResolvedValue({ safeId: 'safe_1', companyId: COMPANY, investmentAmount: 50000 });
  });

  afterEach(() => {
    if (safeFindOne) safeFindOne.mockRestore();
  });

  it('a linked row carries the id that /confirm and getSummary both need', async () => {
    const puts = installTransport(storedRow());

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await controller.linkMatch(
      {
        params: { id: 'rec_1' },
        body: { capitalRecordType: 'safe', capitalRecordId: 'safe_1' },
        query: {},
        user: { userId: 'u_f', id: 'u_f', role: 'founder', companyId: COMPANY },
      },
      res
    );

    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: true });

    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      status: 'RECONCILED',
      capitalRecordType: 'safe',
      capitalRecordId: 'safe_1',
    });

    // The specific downstream consequence #2084 describes: `/confirm` guards on
    // these two fields, so a row missing them is unconfirmable AND already out
    // of the review queue. Asserting the guard's own precondition here pins the
    // reason this matters, not just the field's presence.
    expect(puts[0].capitalRecordId).toBeTruthy();
    expect(puts[0].capitalRecordType).toBeTruthy();
  });
});
