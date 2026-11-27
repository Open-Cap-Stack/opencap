'use strict';

/**
 * Issue #1718 — the Clerky webhook took its target tenant from the PAYLOAD.
 *
 *     async function handleDocumentSigned(payload) {
 *       const { companyId, ... } = payload;
 *       const dataRoom = await findOrCreateDataRoom(companyId);
 *
 *     async function handleDocumentVoided(payload) {
 *       const { companyId, documentName } = payload;
 *       await zerodbService.updateRows('pending_extractions', {
 *         filter: { sourceDocument: documentName, companyId, status: 'pending' },
 *         update: { status: 'rejected', ... },
 *       });
 *
 * The only thing between tenants was `CLERKY_WEBHOOK_SECRET` — ONE
 * platform-wide env var. A platform-wide secret is not a tenant boundary, so
 * anyone holding it could write documents into, and destructively reject
 * pending extractions from, any company on the platform.
 *
 * `document.voided` is the sharpest case and is pinned first below: both of
 * its filter values (`sourceDocument` and `companyId`) came from the caller,
 * making it a cross-tenant DESTRUCTIVE write rather than a mis-route.
 *
 * THE FIX. `clerky_connections` already stored a per-company `clerkyOrgId` and
 * already used it to build storage paths — it was simply never consulted here.
 * The handler now requires `connection.clerkyOrgId === payload.orgId`.
 *
 * WHAT THESE TESTS ASSERT, AND WHY IT IS THE SIDE EFFECT AND NOT THE STATUS
 *
 * A status-code assertion is nearly worthless against this bug: the handler
 * answers 200 on almost everything (it deliberately swallows handler errors so
 * Clerky does not retry). So every rejection case below asserts that the WRITE
 * DID NOT HAPPEN — `updateRows` not called, no data room created, no parser
 * invoked — not merely that some status came back. That is the #1550/#1603
 * lesson: assert the effect, because the response passes against the bug.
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

const CONNECTIONS = 'clerky_connections';
const DEDUP = 'clerky_processed_events';
const EXTRACTIONS = 'pending_extractions';

// Two REAL tenants on this platform, one a strict prefix of the other. This is
// the #979 case, not a hypothetical one.
const VICTIM = 'ainative-studio';
const SIBLING = 'ainative-studio-team';

const VICTIM_ORG = 'clerky_org_victim';
const ATTACKER_ORG = 'clerky_org_attacker';

const signedReq = (payload) => {
  const raw = JSON.stringify(payload);
  // A VALID signature. The attacker in this model HAS the platform-wide
  // secret — that is the whole premise, and why the HMAC cannot be the
  // boundary.
  const signature = crypto
    .createHmac('sha256', process.env.CLERKY_WEBHOOK_SECRET)
    .update(raw)
    .digest('hex');
  return { rawBody: raw, body: payload, headers: { 'x-clerky-signature': signature }, params: {}, query: {} };
};

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const connRow = (companyId, clerkyOrgId) => ({
  row_id: `conn_${companyId}`,
  row_data: { companyId, clerkyOrgId, status: 'active' },
});

let svc;
let parser;
let controller;

/**
 * Fresh module registry per test so the in-memory dedup Set starts empty —
 * otherwise a repeated eventId short-circuits as a duplicate and the tenancy
 * assertion never runs.
 */
const fresh = (connectionsFor = () => [connRow(VICTIM, VICTIM_ORG)]) => {
  jest.resetModules();
  controller = require('../../controllers/clerkyWebhookController');
  svc = require('../../services/zerodbService');
  parser = require('../../services/clerkyDocumentParser');

  svc.queryTable.mockImplementation(async (table, opts) => {
    if (table === CONNECTIONS) {
      return { data: connectionsFor(opts) };
    }
    if (table === DEDUP) return { data: [] };
    // data_rooms / users reads inside the handlers
    return { data: [] };
  });
  svc.insertRow.mockResolvedValue({});
  svc.updateRows.mockResolvedValue({});
  parser.parseAndQueueForReview.mockResolvedValue({ recordsQueued: 2 });
  return controller;
};

const deliver = async (ctrl, payload) => {
  const res = mkRes();
  await ctrl.handleWebhook(signedReq(payload), res);
  return res;
};

const signedEvent = (over = {}) => ({
  eventId: `evt_${Math.random().toString(36).slice(2)}`,
  eventType: 'document.signed',
  companyId: VICTIM,
  orgId: VICTIM_ORG,
  documentType: 'yc_safe',
  documentName: 'SAFE - Investor A',
  documentText: 'text',
  signedAt: '2026-11-27T00:00:00.000Z',
  ...over,
});

const voidedEvent = (over = {}) => ({
  eventId: `evt_${Math.random().toString(36).slice(2)}`,
  eventType: 'document.voided',
  companyId: VICTIM,
  orgId: VICTIM_ORG,
  documentName: 'SAFE - Investor A',
  ...over,
});

/** Writes that are NOT the idempotency bookkeeping. */
const businessWrites = () => svc.insertRow.mock.calls.filter(([t]) => t !== DEDUP);
const extractionRejects = () => svc.updateRows.mock.calls.filter(([t]) => t === EXTRACTIONS);

beforeEach(() => jest.clearAllMocks());

// ---------------------------------------------------------------------------
// The destructive case, first
// ---------------------------------------------------------------------------

describe('#1718 document.voided is a cross-tenant DESTRUCTIVE write', () => {
  test('a valid signature with a foreign orgId cannot reject the victim\'s extractions', async () => {
    // The attacker holds the platform secret and names the victim's company.
    // Before the fix this flipped the victim's pending_extractions rows to
    // `rejected` — both filter values attacker-chosen.
    const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);

    const res = await deliver(ctrl, voidedEvent({ orgId: ATTACKER_ORG }));

    // THE assertion. Not the status — the absence of the write.
    expect(extractionRejects()).toHaveLength(0);
    expect(res.statusCode).toBe(403);
  });

  test('the legitimate tenant CAN still void its own document', async () => {
    // The guard must not be a blanket refusal — that would be a different bug.
    const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);

    const res = await deliver(ctrl, voidedEvent());

    expect(res.statusCode).toBe(200);
    const rejects = extractionRejects();
    expect(rejects).toHaveLength(1);
    expect(rejects[0][1].filter).toMatchObject({ companyId: VICTIM, status: 'pending' });
  });
});

// ---------------------------------------------------------------------------
// document.signed and its three aliases
// ---------------------------------------------------------------------------

describe('#1718 document.signed cannot be aimed at another tenant', () => {
  test('a foreign orgId creates no data room and queues no extraction', async () => {
    const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);

    const res = await deliver(ctrl, signedEvent({ orgId: ATTACKER_ORG }));

    expect(res.statusCode).toBe(403);
    expect(businessWrites()).toHaveLength(0);
    expect(parser.parseAndQueueForReview).not.toHaveBeenCalled();
  });

  test('the legitimate tenant is still processed end to end', async () => {
    const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);

    const res = await deliver(ctrl, signedEvent());

    expect(res.statusCode).toBe(200);
    expect(parser.parseAndQueueForReview).toHaveBeenCalledTimes(1);

    // Issue #1996: this read `mock.calls[0][0].companyId`, i.e. a key on the
    // OBJECT the handler used to pass — against a parser whose signature is
    // four POSITIONAL parameters (documentText, documentName, companyId,
    // dataRoomId). The company is argument [2], not a key on argument [0].
    //
    // That spelling is also why this suite could not notice extraction was
    // totally broken: on the real path `detectDocumentType` threw on the
    // object and nothing was ever parsed, while here the mock echoed the
    // object back so `.companyId` resolved and the assertion passed. Reading
    // the positional slot keeps this positive control load-bearing and still
    // pins the company binding the suite exists to prove.
    const args = parser.parseAndQueueForReview.mock.calls[0];
    expect(args[2]).toBe(VICTIM);
    // And the first argument must be the document TEXT. A reversion to the
    // object shape makes args[2] undefined (failing above) and args[0] an
    // object (failing here), so neither direction passes silently.
    expect(typeof args[0]).toBe('string');
  });

  test('the safe.executed and grant.issued aliases are gated too', async () => {
    // Both route into handleDocumentSigned with a pre-set documentType, so a
    // guard placed inside that function (rather than before the switch) could
    // cover one spelling and miss these.
    for (const eventType of ['safe.executed', 'grant.issued']) {
      const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);
      jest.clearAllMocks();

      // eslint-disable-next-line no-await-in-loop
      const res = await deliver(ctrl, signedEvent({ eventType, orgId: ATTACKER_ORG }));

      expect(res.statusCode).toBe(403);
      expect(parser.parseAndQueueForReview).not.toHaveBeenCalled();
    }
  });
});

// ---------------------------------------------------------------------------
// Fails closed — the #947/#1062/#1336 lesson
// ---------------------------------------------------------------------------

describe('#1718 the guard fails CLOSED when its backing state is missing', () => {
  test('no connection row at all is a rejection, not a pass', async () => {
    // A webhook guard that passes when its backing state is absent is not a
    // guard. This is the exact shape #947/#1062/#1336 each got wrong.
    const ctrl = fresh(() => []);

    const res = await deliver(ctrl, signedEvent());

    expect(res.statusCode).toBe(403);
    expect(parser.parseAndQueueForReview).not.toHaveBeenCalled();
  });

  test('a connection row with no clerkyOrgId is a rejection', async () => {
    const ctrl = fresh(() => [connRow(VICTIM, undefined)]);

    const res = await deliver(ctrl, signedEvent());

    expect(res.statusCode).toBe(403);
    expect(parser.parseAndQueueForReview).not.toHaveBeenCalled();
  });

  test('a payload with no orgId at all is a rejection', async () => {
    // The pre-fix payload shape. Every existing caller omitted orgId, so
    // treating "absent" as "fine" would leave the hole exactly as it was.
    const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);
    const ev = signedEvent();
    delete ev.orgId;

    const res = await deliver(ctrl, ev);

    expect(res.statusCode).toBe(403);
    expect(parser.parseAndQueueForReview).not.toHaveBeenCalled();
  });

  test('a payload with no companyId is a rejection', async () => {
    const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);
    const ev = signedEvent();
    delete ev.companyId;

    const res = await deliver(ctrl, ev);

    expect(res.statusCode).toBe(403);
    expect(parser.parseAndQueueForReview).not.toHaveBeenCalled();
  });

  test('an unreachable connections table is a rejection, not a pass', async () => {
    // Deliberately the OPPOSITE default from the idempotency lookup directly
    // above it in the controller, which fails open on purpose. Different blast
    // radius: a possible duplicate is a reviewable extra record, an
    // unverifiable tenant claim is the cross-tenant write itself.
    jest.resetModules();
    const ctrl = require('../../controllers/clerkyWebhookController');
    svc = require('../../services/zerodbService');
    parser = require('../../services/clerkyDocumentParser');
    svc.queryTable.mockImplementation(async (table) => {
      if (table === CONNECTIONS) throw new Error('connections table unreachable');
      return { data: [] };
    });

    const res = await deliver(ctrl, signedEvent());

    expect(res.statusCode).toBe(403);
    expect(parser.parseAndQueueForReview).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #979 — the store's company filter is not the boundary
// ---------------------------------------------------------------------------

describe('#1718 a sibling tenant\'s connection cannot authorise a write', () => {
  test('a prefix-matching neighbour row is not accepted as this company\'s connection', async () => {
    // What ZeroDB really returns for filter companyId='ainative-studio':
    // BOTH tenants' rows, because it substring-matches string fields.
    // Without the exact re-check, the sibling's connection would authorise a
    // write into the victim — re-opening the boundary this whole fix draws.
    const ctrl = fresh(() => [connRow(SIBLING, ATTACKER_ORG)]);

    const res = await deliver(ctrl, signedEvent({ orgId: ATTACKER_ORG }));

    expect(res.statusCode).toBe(403);
    expect(parser.parseAndQueueForReview).not.toHaveBeenCalled();
  });

  test('the victim\'s own row is still found when returned alongside the sibling\'s', async () => {
    // The re-check must SELECT the right row, not just reject when more than
    // one comes back — otherwise the fix breaks every company whose id is a
    // prefix of another's.
    const ctrl = fresh(() => [connRow(SIBLING, ATTACKER_ORG), connRow(VICTIM, VICTIM_ORG)]);

    const res = await deliver(ctrl, signedEvent());

    expect(res.statusCode).toBe(200);
    expect(parser.parseAndQueueForReview).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Ordering, which is load-bearing
// ---------------------------------------------------------------------------

describe('#1718 the check runs before the idempotency mark', () => {
  test('a rejected event is NOT marked processed', async () => {
    /**
     * If a rejected forgery were marked as processed, a later LEGITIMATE
     * redelivery of that same eventId would be swallowed as a duplicate —
     * turning a blocked attack into a denial of service against the real
     * tenant. So the tenancy check has to come first.
     */
    const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);

    await deliver(ctrl, signedEvent({ eventId: 'evt_shared', orgId: ATTACKER_ORG }));

    expect(svc.insertRow.mock.calls.filter(([t]) => t === DEDUP)).toHaveLength(0);
  });

  test('the real tenant can still deliver an eventId a forgery used', async () => {
    // The consequence of the above, asserted end to end rather than inferred.
    const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);

    await deliver(ctrl, signedEvent({ eventId: 'evt_shared', orgId: ATTACKER_ORG }));
    const res = await deliver(ctrl, signedEvent({ eventId: 'evt_shared' }));

    expect(res.statusCode).toBe(200);
    expect(res.body.duplicate).toBeUndefined();
    expect(parser.parseAndQueueForReview).toHaveBeenCalledTimes(1);
  });

  test('a bad signature is still rejected before any connection lookup', async () => {
    // The HMAC remains the first gate; this fix adds a second one, it does not
    // replace it. 401 (bad secret) stays distinct from 403 (valid secret,
    // wrong tenant) so an operator can tell a misconfiguration from an attack.
    const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);
    const res = mkRes();
    const req = signedReq(signedEvent());
    req.headers['x-clerky-signature'] = crypto.randomBytes(32).toString('hex');

    await ctrl.handleWebhook(req, res);

    expect(res.statusCode).toBe(401);
    expect(svc.queryTable.mock.calls.filter(([t]) => t === CONNECTIONS)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Scope of the check
// ---------------------------------------------------------------------------

describe('#1718 the check is scoped to events that touch tenant data', () => {
  test('an unrecognised event type is still acknowledged, not 403d', async () => {
    /**
     * The `default:` branch only logs — it reads and writes nothing. Gating it
     * would make an unknown Clerky event type retry forever (Clerky retries on
     * any non-2xx) for no security benefit, since there is no tenant data to
     * protect on that path.
     */
    const ctrl = fresh(() => []);   // no connection row at all

    const res = await deliver(ctrl, {
      eventId: 'evt_future',
      eventType: 'some.future.event',
      data: {},
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ received: true });
    // And it did not even look for a connection.
    expect(svc.queryTable.mock.calls.filter(([t]) => t === CONNECTIONS)).toHaveLength(0);
  });

  test('every handler that touches tenant data IS in the gated set', async () => {
    /**
     * The ratchet. If a fifth event type is added that reaches
     * handleDocumentSigned/Voided without being listed in
     * TENANT_SCOPED_EVENTS, it is ungated — the exact shape of the original
     * bug. Asserting the four known ones reject a foreign orgId is what makes
     * forgetting the fifth visible, because the author has to come here.
     */
    for (const eventType of ['document.signed', 'document.voided', 'safe.executed', 'grant.issued']) {
      const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);
      jest.clearAllMocks();

      // eslint-disable-next-line no-await-in-loop
      const res = await deliver(ctrl, {
        ...signedEvent({ eventType, orgId: ATTACKER_ORG }),
        documentName: 'x',
      });

      expect([eventType, res.statusCode]).toEqual([eventType, 403]);
      expect(parser.parseAndQueueForReview).not.toHaveBeenCalled();
      expect(extractionRejects()).toHaveLength(0);
    }
  });
});

// ---------------------------------------------------------------------------
// The idempotency hole this issue also names
// ---------------------------------------------------------------------------

describe('#1718 a delivery with no eventId is at least visible', () => {
  test('the skipped-idempotency case is warned about rather than silent', async () => {
    /**
     * `alreadyProcessed` and `markProcessed` both return early on a falsy id,
     * so a delivery with no eventId bypasses BOTH the in-memory Set and the
     * durable table and every retry re-runs handleDocumentSigned — silently
     * reverting #1540.
     *
     * Not converted to a rejection: Clerky's delivery format is not ours to
     * dictate and refusing un-idd events could drop real customer documents.
     * But it is now detectable, which is the difference between a known gap
     * and an invisible one.
     */
    const ctrl = fresh(() => [connRow(VICTIM, VICTIM_ORG)]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const ev = signedEvent();
    delete ev.eventId;
    const res = await deliver(ctrl, ev);

    expect(res.statusCode).toBe(200);
    expect(warn.mock.calls.some(([m]) => String(m).includes('#1718') && /eventId/.test(String(m))))
      .toBe(true);
    warn.mockRestore();
  });
});
