'use strict';

/**
 * Issue #1540 — webhook idempotency lived in a process-local `Set`.
 *
 *     const processedEvents = new Set();
 *     ...
 *     if (processedEvents.has(eventId)) return res.status(200).json({ duplicate: true });
 *     processedEvents.add(eventId);
 *
 * Nothing persisted it, so it did not survive a restart and was per-instance
 * under scale-out. Clerky retries on any non-2xx or timeout, so a redeploy
 * between the original delivery and the retry meant the event was reprocessed
 * as new.
 *
 * WHY REPROCESSING MATTERS HERE
 *
 * `handleDocumentSigned` is not idempotent. It calls `findOrCreateDataRoom`
 * and queues parsed records for review, so a duplicate produces a second data
 * room or a second set of review items for one real signature — on a path that
 * also sends an email to the company admin. This is not a counter that
 * self-corrects.
 *
 * WHAT THE FIX IS, AND WHAT IT DELIBERATELY IS NOT
 *
 * A durable mark in `clerky_processed_events`, with the in-memory Set KEPT in
 * front of it as a first-level cache. The Set is not redundant: it absorbs the
 * common same-process burst without a network round-trip, and it is the only
 * guard still working if the dedup table is unreachable.
 *
 * It is **not** an atomic guarantee. ZeroDB exposes no unique index and no
 * atomic upsert — the same constraint #1304 hit for this shape — so this
 * remains check-then-act, and two genuinely simultaneous deliveries of one
 * eventId on two instances can both pass. The improvement is narrowing the
 * window from "every restart and every replica" to "a sub-second overlap on
 * the same id". The tests below assert that honestly rather than pretending
 * otherwise.
 *
 * TWO DELIBERATE DEFAULTS, both inverted from the usual convention in this
 * codebase, both pinned by test because they would otherwise look like bugs:
 *
 *   - the idempotency LOOKUP fails OPEN. A webhook that cannot verify its own
 *     idempotency is still processed, because dropping a real
 *     document-signed event loses customer data while processing a possible
 *     duplicate creates a reviewable extra record. Different blast radius from
 *     a tenancy check, so a different default.
 *   - the mark is written BEFORE the handler runs, so a crash mid-handler
 *     loses the event rather than reprocessing it. For side effects that
 *     create data rooms, a dropped event is the better failure — but it is a
 *     real trade-off.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.CLERKY_WEBHOOK_SECRET = 'test-clerky-secret';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(async () => ({ data: [] })),
  insertRow: jest.fn(async () => ({})),
  insertRows: jest.fn(async () => ({})),
  updateRows: jest.fn(async () => ({})),
  createTable: jest.fn(async () => ({})),
}));
jest.mock('../../services/emailService', () => ({
  sendClerkyDocumentNotification: jest.fn(async () => ({})),
}));
jest.mock('../../services/clerkyDocumentParser', () => ({
  parseAndQueueForReview: jest.fn(async () => ({ recordsQueued: 2 })),
}), { virtual: true });

const crypto = require('crypto');
const zerodbService = require('../../services/zerodbService');

const TABLE = 'clerky_processed_events';

/** A signed request shaped the way the real route delivers it. */
const signedReq = (payload) => {
  const raw = JSON.stringify(payload);
  const signature = crypto
    .createHmac('sha256', process.env.CLERKY_WEBHOOK_SECRET)
    .update(raw)
    .digest('hex');
  return {
    rawBody: raw,
    body: payload,
    headers: { 'x-clerky-signature': signature },
    params: {},
    query: {},
  };
};

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

/**
 * Issue #1718: `orgId` is now REQUIRED and must match the `clerkyOrgId` on the
 * company's `clerky_connections` row, or the event is rejected 403 before any
 * idempotency work happens.
 *
 * Added here so these #1540 cases keep testing what they are about. Without
 * it every delivery below 403s on tenancy and the idempotency assertions go
 * vacuous — green for the wrong reason, which is the shape #1650 keeps
 * finding (fixtures that cannot fail).
 */
const ORG_ID = 'clerky_org_ainative';

const CONNECTION_ROW = {
  row_id: 'conn_1',
  row_data: { companyId: 'ainative-studio', clerkyOrgId: ORG_ID, status: 'active' },
};

/**
 * Answer the CONNECTION table with a valid binding, and delegate every other
 * table to the per-test behaviour.
 *
 * #1718 added a second `queryTable` consumer to this handler, so the previous
 * blanket `mockResolvedValue({ data: [] })` now means "no Clerky connection"
 * as well as "no dedup mark". The two reads have to be told apart or the
 * tenancy guard rejects everything.
 */
const withConnection = (rest) => async (table, opts) => {
  if (table === 'clerky_connections') return { data: [CONNECTION_ROW] };
  return typeof rest === 'function' ? rest(table, opts) : rest;
};

const EVENT = {
  eventId: 'evt_clerky_1',
  eventType: 'document.signed',
  companyId: 'ainative-studio',
  orgId: ORG_ID,
  documentType: 'yc_safe',
  documentName: 'SAFE - Investor A',
  documentText: 'text',
  signedAt: '2026-11-27T00:00:00.000Z',
};

/**
 * Fresh module instance, so the in-memory Set starts empty each test — that
 * empty-Set state IS the post-restart condition this issue is about.
 *
 * `jest.resetModules()` gives the controller a new module registry, so the
 * `zerodbService` IT sees is a different object from the one this file
 * required at the top. Both have to be re-read from the same registry or the
 * assertions inspect a mock the controller never called.
 */
let svc;
let parserMock;
const freshController = () => {
  jest.resetModules();
  const controller = require('../../controllers/clerkyWebhookController');
  svc = require('../../services/zerodbService');
  // The controller lazily `require`s the parser inside handleDocumentSigned,
  // so it resolves from the SAME post-reset registry — read it from there, not
  // from this file's top-level require.
  parserMock = require('../../services/clerkyDocumentParser');
  svc.queryTable.mockImplementation(withConnection({ data: [] }));
  svc.insertRow.mockResolvedValue({});
  parserMock.parseAndQueueForReview.mockResolvedValue({ recordsQueued: 2 });
  return controller;
};

const deliver = async (controller, payload = EVENT) => {
  const res = mkRes();
  await controller.handleWebhook(signedReq(payload), res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.queryTable.mockImplementation(withConnection({ data: [] }));
});

// ---------------------------------------------------------------------------
// The durable mark
// ---------------------------------------------------------------------------

describe('#1540 a processed event is recorded durably', () => {
  test('the first delivery writes a mark to the dedup table', async () => {
    const controller = freshController();

    const res = await deliver(controller);

    expect(res.statusCode).toBe(200);
    const markWrites = svc.insertRow.mock.calls.filter(([t]) => t === TABLE);
    expect(markWrites).toHaveLength(1);
    expect(markWrites[0][1].eventId).toBe('evt_clerky_1');
    expect(markWrites[0][1].processedAt).toBeTruthy();
  });

  test('a retry AFTER a restart is recognised as a duplicate', async () => {
    /**
     * The headline case. A fresh module = a fresh process with an empty Set,
     * which is exactly the post-redeploy state. The only thing that can catch
     * the retry is the durable table.
     */
    const controller = freshController();            // "restarted" process
    svc.queryTable.mockImplementation(withConnection({   // table remembers it
      data: [{ row_id: 'r1', row_data: { eventId: 'evt_clerky_1' } }],
    }));

    const res = await deliver(controller);

    expect(res.body).toEqual({ received: true, duplicate: true, eventId: 'evt_clerky_1' });
    // And critically: no side effects. Previously this created a second data
    // room and queued a second set of review records.
    expect(parserMock.parseAndQueueForReview).not.toHaveBeenCalled();
  });

  test('a duplicate on a DIFFERENT instance is recognised', async () => {
    // Instance A processed it; instance B has never seen it in memory. Same
    // mechanism as the restart case, which is the point — one fix covers both.
    const instanceB = freshController();
    svc.queryTable.mockImplementation(withConnection({
      data: [{ row_id: 'r1', row_data: { eventId: 'evt_clerky_1' } }],
    }));

    const res = await deliver(instanceB);

    expect(res.body.duplicate).toBe(true);
  });

  test('a same-process repeat is caught WITHOUT a second table read', async () => {
    // The in-memory Set earns its place: the common burst case costs no
    // network round-trip.
    const controller = freshController();

    await deliver(controller);
    const readsAfterFirst = svc.queryTable.mock.calls
      .filter(([t]) => t === TABLE).length;

    const second = await deliver(controller);

    expect(second.body.duplicate).toBe(true);
    const readsAfterSecond = svc.queryTable.mock.calls
      .filter(([t]) => t === TABLE).length;
    expect(readsAfterSecond).toBe(readsAfterFirst);
  });

  test('a different eventId is still processed', async () => {
    // The fix must not turn the dedup into a blanket refusal.
    const controller = freshController();

    await deliver(controller);
    jest.clearAllMocks();
    svc.queryTable.mockImplementation(withConnection({ data: [] }));
    svc.insertRow.mockResolvedValue({});

    const res = await deliver(controller, { ...EVENT, eventId: 'evt_clerky_2' });

    expect(res.body.duplicate).toBeUndefined();
    expect(res.statusCode).toBe(200);
  });

  test('an unrelated row in the table does not count as a match', async () => {
    // ZeroDB substring-matches string fields (#979), so the returned rows are
    // re-checked for an exact eventId rather than trusted.
    const controller = freshController();
    svc.queryTable.mockImplementation(withConnection({
      data: [{ row_id: 'r1', row_data: { eventId: 'evt_clerky_10' } }],
    }));

    const res = await deliver(controller, { ...EVENT, eventId: 'evt_clerky_1' });

    expect(res.body.duplicate).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The two inverted defaults
// ---------------------------------------------------------------------------

describe('#1540 the lookup fails OPEN, deliberately', () => {
  test('an unreachable dedup table does not drop the event', async () => {
    /**
     * Opposite of the tenancy-check convention, and intentionally so. A
     * document-signed webhook that cannot verify its own idempotency should
     * still be processed: dropping it loses customer data, while processing a
     * possible duplicate creates a reviewable extra record.
     *
     * Failing closed here would mean a brief dedup-table outage silently
     * discarded real signature events, with Clerky believing they were
     * accepted (the handler answers 200).
     */
    const controller = freshController();
    // Reject ONLY the dedup-table read. `findOrCreateDataRoom` uses queryTable
    // too, so rejecting every call would make the handler throw downstream and
    // test the catch block instead of the fail-open.
    svc.queryTable.mockImplementation(withConnection(async (table) => {
      if (table === TABLE) throw new Error('dedup table unreachable');
      return { data: [{ row_id: 'dr1', row_data: { dataRoomId: 'dr_1', companyId: 'ainative-studio' } }] };
    }));

    const res = await deliver(controller);

    expect(res.statusCode).toBe(200);
    expect(res.body.duplicate).toBeUndefined();
    // The event was PROCESSED rather than dropped — that is the fail-open.
    expect(parserMock.parseAndQueueForReview).toHaveBeenCalled();
  });

  test('a failed mark WRITE does not break the response', async () => {
    const controller = freshController();
    svc.insertRow.mockRejectedValue(new Error('insert failed'));

    const res = await deliver(controller);

    expect(res.statusCode).toBe(200);
  });

  test('a failed mark write still dedups within the process', async () => {
    // The in-memory mark is set before the durable write is attempted, so a
    // persist failure degrades to the old behaviour rather than to none.
    const controller = freshController();
    svc.insertRow.mockRejectedValue(new Error('insert failed'));

    await deliver(controller);
    const res = await deliver(controller);

    expect(res.body.duplicate).toBe(true);
  });
});

describe('#1540 the mark is written before the handler runs', () => {
  test('a handler that throws does not leave the event unmarked', async () => {
    /**
     * Pins the trade-off rather than asserting it is ideal: a crash mid-handler
     * loses the event instead of reprocessing it.
     *
     * For side effects that create a data room and queue documents, a dropped
     * event is the better failure than a duplicated one. But it IS a
     * trade-off, and anyone changing the ordering should see this test and
     * understand what they are choosing.
     */
    const controller = freshController();
    parserMock.parseAndQueueForReview.mockRejectedValue(new Error('parser exploded'));

    const res = await deliver(controller);

    // Still 200, so Clerky does not retry — the existing deliberate behaviour.
    expect(res.statusCode).toBe(200);
    // And the mark was already written, so a retry would be a no-op.
    const markWrites = svc.insertRow.mock.calls.filter(([t]) => t === TABLE);
    expect(markWrites).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Signature verification and the table registration
// ---------------------------------------------------------------------------

describe('#1540 the surrounding guards are unchanged', () => {
  test('a bad signature is still rejected before any dedup work', async () => {
    const controller = freshController();
    const res = mkRes();

    await controller.handleWebhook({
      rawBody: JSON.stringify(EVENT),
      body: EVENT,
      headers: { 'x-clerky-signature': 'deadbeef' },
      params: {}, query: {},
    }, res);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    // No mark written for a request that never authenticated.
    expect(svc.insertRow.mock.calls.filter(([t]) => t === TABLE)).toHaveLength(0);
  });

  test('the dedup table is registered for bootstrap creation', () => {
    /**
     * The controller's insert is best-effort — it logs and continues — so a
     * missing table would degrade silently back to in-memory-only behaviour,
     * i.e. straight back to this bug with no error anywhere. Registering it in
     * app.js's bootstrap list is what prevents that, so it is asserted.
     */
    const fs = require('fs');
    const path = require('path');
    const appSrc = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');

    expect(appSrc).toMatch(/clerky_processed_events/);
    const block = appSrc.slice(appSrc.indexOf('const newTables'));
    expect(block.slice(0, 400)).toMatch(/clerky_processed_events/);
  });
});
