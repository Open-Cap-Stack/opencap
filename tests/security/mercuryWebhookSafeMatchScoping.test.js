/**
 * Issue #947 (part 2): the Mercury webhook's SAFE-matching had no company scoping.
 *
 * `transaction.created` matched an incoming credit against EVERY SAFE in the
 * platform — `queryRows('safes', {}, { limit: 100 })` with an empty filter —
 * and selected a match on dollar amount (within $1) and status alone. A credit
 * landing in one company's Mercury account could therefore be attributed
 * (`matchedSafeId`) to a different company's pending SAFE whenever the amounts
 * happened to coincide. Round-number raises ($250k, $500k, $1M) make that
 * collision likely rather than exotic.
 *
 * The webhook is unauthenticated by design (Mercury posts to it directly), so
 * there is no `req.user` to scope against. The receiving company is resolved
 * from the Mercury connection that owns the account the money arrived in, and
 * when it cannot be resolved the event is still recorded for the audit trail
 * but NO SAFE is matched — an unattributed event is recoverable, a
 * cross-tenant misattribution of a funding event is not.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  createTable: jest.fn(),
  insertRow: jest.fn(),
  queryRows: jest.fn(),
}));

jest.mock('../../models/User', () => ({
  findByUserId: jest.fn(),
}));

const httpMocks = require('node-mocks-http');
const zerodbService = require('../../services/zerodbService');
const User = require('../../models/User');
const controller = require('../../controllers/mercuryWebhookController');

const OWNER_USER_ID = 'user-owner-1';
const OWNER_COMPANY = 'company-owner';
const OTHER_COMPANY = 'company-other';

/** The SAFE that belongs to the company whose account received the money. */
const ownSafe = {
  safeId: 'safe_own',
  companyId: OWNER_COMPANY,
  investmentAmount: 250000,
  status: 'fully_signed',
};

/** A same-amount SAFE in a DIFFERENT tenant — the misattribution target. */
const foreignSafe = {
  safeId: 'safe_foreign',
  companyId: OTHER_COMPANY,
  investmentAmount: 250000,
  status: 'fully_signed',
};

// #1336: Mercury's real delivery envelope. A credit is a positive changed
// `amount` in `mergePatch`; there is no `direction` field on the wire.
const creditEvent = {
  id: 'evt_credit',
  resourceType: 'transaction',
  resourceId: 'txn_1',
  operationType: 'created',
  occurredAt: '2026-12-05T00:00:00Z',
  mergePatch: { amount: 250000, status: 'sent' },
};

/** The row_data envelope ZeroDB returns. */
const asRows = (records) => ({ data: records.map((row_data) => ({ row_data })) });

function insertedEvent() {
  const call = zerodbService.insertRow.mock.calls.find((c) => c[0] === 'mercury_events');
  expect(call).toBeDefined();
  return call[1];
}

describe('Mercury webhook SAFE-matching is company-scoped (#947)', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    zerodbService.insertRow.mockResolvedValue({ row_id: 'evt-row-1' });

    // Production's real configuration: the shared Mercury key bound to an owner.
    process.env.MERCURY_API_KEY = 'test-mercury-key';
    process.env.MERCURY_OWNER_USER_ID = OWNER_USER_ID;
    delete process.env.MERCURY_WEBHOOK_SECRET;

    User.findByUserId.mockResolvedValue({ userId: OWNER_USER_ID, companyId: OWNER_COMPANY });
  });

  afterEach(() => {
    delete process.env.MERCURY_API_KEY;
    delete process.env.MERCURY_OWNER_USER_ID;
  });

  it('does not query SAFEs with an unscoped (empty) filter', async () => {
    req.body = creditEvent;
    zerodbService.queryRows.mockResolvedValue(asRows([ownSafe]));

    await controller.handleWebhook(req, res);

    const safeQueries = zerodbService.queryRows.mock.calls.filter((c) => c[0] === 'safes');
    expect(safeQueries.length).toBeGreaterThan(0);
    for (const [, filter] of safeQueries) {
      // An empty/absent filter is the bug: it reaches every tenant's SAFEs.
      expect(filter).toBeTruthy();
      expect(filter.companyId).toBe(OWNER_COMPANY);
    }
  });

  it('matches a SAFE belonging to the receiving company', async () => {
    req.body = creditEvent;
    zerodbService.queryRows.mockResolvedValue(asRows([ownSafe]));

    await controller.handleWebhook(req, res);

    expect(res.statusCode).toBe(200);
    expect(insertedEvent().matchedSafeId).toBe('safe_own');
  });

  it('never attributes a credit to another company\'s same-amount SAFE', async () => {
    req.body = creditEvent;
    // Simulate a backend that ignores the filter (or a stale unscoped read):
    // the foreign SAFE is returned anyway and must still be rejected.
    zerodbService.queryRows.mockResolvedValue(asRows([foreignSafe]));

    await controller.handleWebhook(req, res);

    // The event is still recorded — only the attribution is withheld.
    expect(res.statusCode).toBe(200);
    expect(insertedEvent().matchedSafeId).toBeNull();
  });

  it('picks the receiving company\'s SAFE when a foreign SAFE sorts first', async () => {
    req.body = creditEvent;
    // Foreign SAFE first in the result set: an amount-only `.find()` would take it.
    zerodbService.queryRows.mockResolvedValue(asRows([foreignSafe, ownSafe]));

    await controller.handleWebhook(req, res);

    expect(insertedEvent().matchedSafeId).toBe('safe_own');
  });

  it('skips matching entirely when the receiving company cannot be resolved', async () => {
    req.body = creditEvent;
    // Mercury connection owner has no company on their user record.
    User.findByUserId.mockResolvedValue({ userId: OWNER_USER_ID, companyId: null });
    zerodbService.queryRows.mockResolvedValue(asRows([ownSafe, foreignSafe]));

    await controller.handleWebhook(req, res);

    expect(res.statusCode).toBe(200);
    expect(insertedEvent().matchedSafeId).toBeNull();
    // With no company to scope by, no SAFE read should be attempted at all.
    expect(zerodbService.queryRows.mock.calls.filter((c) => c[0] === 'safes')).toHaveLength(0);
  });

  it('skips matching when the shared Mercury key is not bound to an owner', async () => {
    req.body = creditEvent;
    delete process.env.MERCURY_OWNER_USER_ID;
    zerodbService.queryRows.mockResolvedValue(asRows([ownSafe, foreignSafe]));

    await controller.handleWebhook(req, res);

    expect(res.statusCode).toBe(200);
    expect(insertedEvent().matchedSafeId).toBeNull();
  });

  it('records the company it scoped to on the event row', async () => {
    req.body = creditEvent;
    zerodbService.queryRows.mockResolvedValue(asRows([ownSafe]));

    await controller.handleWebhook(req, res);

    expect(insertedEvent().companyId).toBe(OWNER_COMPANY);
  });

  it('still records non-credit events without touching SAFEs', async () => {
    // A debit/outgoing is a NEGATIVE changed amount — not a positive credit —
    // so it must not trigger a SAFE lookup.
    req.body = {
      id: 'evt_dbt',
      resourceType: 'transaction',
      resourceId: 'txn_d',
      operationType: 'created',
      occurredAt: '2026-12-05T00:00:00Z',
      mergePatch: { amount: -500, status: 'sent' },
    };

    await controller.handleWebhook(req, res);

    expect(res.statusCode).toBe(200);
    expect(insertedEvent().matchedSafeId).toBeNull();
    expect(zerodbService.queryRows.mock.calls.filter((c) => c[0] === 'safes')).toHaveLength(0);
  });

  it('tolerates a failed company lookup without failing the webhook', async () => {
    req.body = creditEvent;
    User.findByUserId.mockRejectedValue(new Error('ZeroDB unavailable'));
    zerodbService.queryRows.mockResolvedValue(asRows([ownSafe, foreignSafe]));

    await controller.handleWebhook(req, res);

    // Mercury must get a 200 so it does not retry forever, but nothing is attributed.
    expect(res.statusCode).toBe(200);
    expect(insertedEvent().matchedSafeId).toBeNull();
  });
});
