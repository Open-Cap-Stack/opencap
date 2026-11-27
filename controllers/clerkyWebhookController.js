'use strict';

/**
 * Clerky Webhook Controller
 * Issue #664: Real-time webhook receiver for Clerky document signing events
 *
 * Receives Clerky webhook events, verifies HMAC-SHA256 signatures,
 * and routes events to appropriate handlers for document processing.
 *
 * Signature verification: X-Clerky-Signature header, SHA-256 HMAC of raw body
 * using CLERKY_WEBHOOK_SECRET env var.
 */

const crypto = require('crypto');
const zerodbService = require('../services/zerodbService');
const emailService = require('../services/emailService');

const { unwrapRows } = require('../services/zerodbRowUnwrap');

/**
 * Issue #1540: webhook idempotency, recorded DURABLY rather than in a
 * process-local Set.
 *
 * This was `const processedEvents = new Set()`, which did not survive a
 * restart and was per-instance under scale-out. Clerky retries on any non-2xx
 * or timeout, so a redeploy between the original delivery and the retry meant
 * the event was reprocessed as new — and `handleDocumentSigned` is not
 * idempotent: it creates a data room and queues records for review.
 *
 * The in-memory Set is KEPT as a first-level check in front of the table. It
 * is not redundant: it absorbs the common same-process burst without a network
 * round-trip, and it is the only guard that still works if the dedup table is
 * unreachable. The durable check is what makes it correct across restarts and
 * replicas; the Set is what keeps it cheap.
 *
 * WHAT THIS DOES NOT CLAIM TO BE
 *
 * ZeroDB exposes no unique index and no atomic upsert — the constraint #1304
 * ran into for the same shape. So this is still check-then-act, and two
 * genuinely simultaneous deliveries of one eventId on two instances can both
 * pass the check. Narrowing that window from "every restart and every replica"
 * to "a sub-second overlap on the same id" is the available improvement, not a
 * guarantee; claiming otherwise would be the kind of fix that reads as
 * complete and is not.
 *
 * The mark is written BEFORE the handler runs, preserving the existing
 * ordering. That is deliberate and it is a trade: a crash mid-handler loses the
 * event rather than reprocessing it. For a handler whose side effects are
 * creating a data room and queueing documents, a silently dropped event is the
 * better failure than a duplicated one — but it is a real trade-off and worth
 * naming rather than leaving implicit.
 */
const PROCESSED_EVENTS_TABLE = 'clerky_processed_events';

// First-level, same-process cache in front of the durable table.
const processedEvents = new Set();

// Max size for the in-memory cache, to prevent a memory leak. The durable
// table is the system of record, so evicting here loses only speed.
const MAX_PROCESSED_EVENTS = 10000;

/**
 * Has this eventId already been processed, according to durable state?
 *
 * Fails OPEN on a lookup error — deliberately, and the opposite of the
 * tenancy-check convention elsewhere in this codebase. A webhook that cannot
 * verify its own idempotency should still be processed: dropping a real
 * document-signed event because a dedup table was briefly unreachable loses
 * customer data, whereas processing a possible duplicate creates a reviewable
 * extra record. Different blast radius, different default.
 */
async function alreadyProcessed(eventId) {
  if (!eventId) return false;
  if (processedEvents.has(eventId)) return true;

  try {
    const result = await zerodbService.queryTable(PROCESSED_EVENTS_TABLE, {
      filter: { eventId },
      limit: 1,
    });
    const rows = unwrapRows(result);
    return Array.isArray(rows) && rows.some((r) => String(r?.eventId) === String(eventId));
  } catch (err) {
    console.warn(
      `[#1540] Clerky idempotency lookup failed for ${eventId}; processing anyway: ${err.message}`
    );
    return false;
  }
}

/**
 * Record an eventId as processed, in memory and durably.
 *
 * The durable write is awaited rather than fire-and-forget: the whole point is
 * that it outlives this process, so a response sent before it lands would
 * reintroduce the bug on a crash between the two.
 */
async function markProcessed(eventId) {
  if (!eventId) return;

  if (processedEvents.size >= MAX_PROCESSED_EVENTS) {
    const first = processedEvents.values().next().value;
    processedEvents.delete(first);
  }
  processedEvents.add(eventId);

  try {
    await zerodbService.insertRow(PROCESSED_EVENTS_TABLE, {
      eventId,
      processedAt: new Date().toISOString(),
    });
  } catch (err) {
    // The in-memory mark still stands, so same-process dedup is unaffected.
    console.warn(`[#1540] Could not persist Clerky idempotency mark for ${eventId}: ${err.message}`);
  }
}

/**
 * Unwrap ZeroDB query results into a flat array of records.
 */
/**
 * Issue #1451: delegates to the shared helper so #1082's non-enumerable
 * `queryFailed` marker survives the transformation. The hand-rolled `.map(...)`
 * this replaces built a NEW array, which dropped the marker — so a missing or
 * misnamed table read as "no rows" instead of as a failed query.
 *
 * `idFields: ['id']` with the DEFAULT (row_id-first) preference, matching the
 * original `row_id || row_data.id`. NOTE this is the OPPOSITE preference to the
 * sibling clerkIntegration/clerkyIntegration pair's shape and to
 * agentOnboardingRoutes — the four look interchangeable and are not, so both
 * conventions are pinned by equivalence tests.
 *
 * One intentional, additive difference: the helper also sets `row_id`, which
 * the original did not. A new field cannot break a reader that never looked
 * for it, and it is asserted explicitly rather than left as a surprise.
 */
function unwrap(result) {
  return unwrapRows(result, 'clerky_webhooks', { idFields: ['id'] });
}

/**
 * Verify HMAC-SHA256 signature from X-Clerky-Signature header.
 * Returns true if valid, throws on failure.
 */
function verifyClerkySignature(req) {
  const secret = process.env.CLERKY_WEBHOOK_SECRET;
  if (!secret) {
    throw new Error('CLERKY_WEBHOOK_SECRET not configured');
  }

  const signature = req.headers['x-clerky-signature'];
  if (!signature) {
    throw new Error('Missing X-Clerky-Signature header');
  }

  const body = req.rawBody || (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : JSON.stringify(req.body));
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');

  const isValid = crypto.timingSafeEqual(
    Buffer.from(expected, 'hex'),
    Buffer.from(signature, 'hex')
  );

  if (!isValid) {
    throw new Error('Invalid webhook signature');
  }

  return true;
}

/**
 * Issue #1718: bind the payload's tenant claim to stored state.
 *
 * THE PROBLEM. Every handler below took `companyId` straight from the webhook
 * BODY and acted on it — creating data rooms, reading a company's admin email,
 * queueing extraction records, and flipping `pending_extractions` rows to
 * `rejected`. The only thing between tenants was `CLERKY_WEBHOOK_SECRET`, a
 * single platform-wide env var. A platform-wide secret is not a tenant
 * boundary: anyone holding it could write into, and destructively reject
 * extractions from, ANY company on the platform. `document.voided` was the
 * sharpest, because BOTH of its filter values (`sourceDocument`, `companyId`)
 * came from the caller's payload.
 *
 * THE FIX. `clerky_connections` already stores a per-company `clerkyOrgId`
 * (clerkyIntegrationController sets it on connect and requires it to be a
 * non-empty string), and already uses it to build storage paths. It was simply
 * never consulted here. Requiring `connection.clerkyOrgId === payload.orgId`
 * turns the payload's tenancy claim into something CHECKED against stored
 * state rather than trusted. No schema change.
 *
 * FAILS CLOSED, deliberately, and contrary to `alreadyProcessed` above — which
 * fails OPEN on purpose and explains why. The two defaults differ because the
 * blast radii differ: processing a possible duplicate creates a reviewable
 * extra record, whereas accepting an unverifiable tenant claim IS the
 * cross-tenant write this exists to stop. #947/#1062/#1336 are the same lesson
 * three times over in this repo — a webhook guard that passes when its backing
 * state is missing is not a guard.
 *
 * So: no connection row, no `clerkyOrgId` on it, no `orgId` in the payload, or
 * a mismatch are ALL rejections. That is safe to do unconditionally because
 * `clerkyOrgId` is required at connect time, so every real connection row
 * carries one — verified before choosing this branch rather than assumed.
 *
 * A lookup ERROR is also a rejection, reported separately from a mismatch so
 * an outage is not silently indistinguishable from a forged event.
 *
 * @returns {{ok: true, connection: Object} | {ok: false, reason: string}}
 */
/**
 * Event types whose handlers READ OR WRITE a company's data, and therefore
 * require a verified tenant binding (#1718).
 *
 * All four reach `handleDocumentSigned` or `handleDocumentVoided`, both of
 * which take `companyId` from the payload. `safe.executed` and `grant.issued`
 * are listed explicitly rather than inferred: they route into
 * `handleDocumentSigned` with a pre-set `documentType`, so a guard that
 * matched only the literal string 'document.signed' would leave two live
 * aliases ungated.
 */
const TENANT_SCOPED_EVENTS = new Set([
  'document.signed',
  'document.voided',
  'safe.executed',
  'grant.issued',
]);

async function verifyTenantBinding(payload) {
  const companyId = payload?.companyId;
  const orgId = payload?.orgId;

  if (typeof companyId !== 'string' || !companyId.trim()) {
    return { ok: false, reason: 'missing companyId' };
  }
  if (typeof orgId !== 'string' || !orgId.trim()) {
    return { ok: false, reason: 'missing orgId' };
  }

  let rows;
  try {
    const result = await zerodbService.queryTable('clerky_connections', {
      filter: { companyId, status: 'active' },
      limit: 50,
    });
    rows = unwrapRows(result);
  } catch (err) {
    // Distinguished from a mismatch on purpose: an unreachable store must not
    // read as a forged event, and a forged event must not read as an outage.
    console.error(`[#1718] Clerky connection lookup failed for ${companyId}: ${err.message}`);
    return { ok: false, reason: 'connection lookup failed' };
  }

  // #979: ZeroDB substring-matches string fields on reads, so a filter of
  // `ainative-studio` also returns `ainative-studio-team`'s row — and both are
  // real tenants here. Matching on the returned row without this re-check
  // would let a neighbouring tenant's connection authorise a write, which is
  // the very boundary this function exists to draw.
  const connection = (Array.isArray(rows) ? rows : [])
    .find((r) => String(r?.companyId ?? '') === String(companyId));

  if (!connection) {
    return { ok: false, reason: 'no active Clerky connection for this company' };
  }

  const storedOrgId = connection.clerkyOrgId;
  if (typeof storedOrgId !== 'string' || !storedOrgId.trim()) {
    return { ok: false, reason: 'connection has no clerkyOrgId' };
  }

  // Exact comparison. Neither value is a secret — an orgId is an identifier,
  // not a credential, and the HMAC check above is what resists forgery — so a
  // constant-time compare would add nothing here.
  if (String(storedOrgId) !== String(orgId)) {
    return { ok: false, reason: "orgId does not match this company's connection" };
  }

  return { ok: true, connection };
}

/**
 * Find or create a Clerky data room for a company.
 */
async function findOrCreateDataRoom(companyId) {
  const existing = unwrap(
    await zerodbService.queryTable('data_rooms', {
      filter: { companyId, name: 'Clerky Documents' },
    })
  );

  if (existing.length > 0) {
    return existing[0];
  }

  const dataRoomId = `dr_clerky_${companyId}_${Date.now()}`;
  const now = new Date().toISOString();
  await zerodbService.insertRow('data_rooms', {
    dataRoomId,
    companyId,
    name: 'Clerky Documents',
    description: 'Auto-created data room for documents synced from Clerky',
    createdAt: now,
    updatedAt: now,
  });

  return { dataRoomId, companyId, name: 'Clerky Documents' };
}

/**
 * Find company admin email for notifications.
 */
async function findCompanyAdminEmail(companyId) {
  const users = unwrap(
    await zerodbService.queryTable('users', {
      filter: { companyId },
    })
  );

  // Prefer admin, then founder
  const admin = users.find((u) => u.role === 'admin') || users.find((u) => u.role === 'founder');
  return admin ? admin.email : null;
}

/**
 * Handle document.signed event.
 * Finds or creates a data room, queues extraction, sends notification.
 */
async function handleDocumentSigned(payload) {
  const { companyId, documentName, documentText, signedAt } = payload;

  const dataRoom = await findOrCreateDataRoom(companyId);

  // Queue the signed document for extraction review (issue #663).
  //
  // Issue #1996: this block called `parseAndQueueForReview` with a single
  // OBJECT, but the function takes FOUR POSITIONAL parameters
  // (documentText, documentName, companyId, dataRoomId). So the object landed
  // in `documentText`, and `detectDocumentType(documentText)` died on
  // `TypeError: documentText.toLowerCase is not a function` — meaning no
  // signed Clerky document was ever parsed, and no PendingExtraction row was
  // ever created from one.
  //
  // Three things kept that invisible, all fixed here:
  //
  //  1. The catch logged the TypeError as "clerkyDocumentParser not
  //     available", which is the one explanation that was NOT true: the
  //     parser is present, it threw. That misattribution sent readers to
  //     "#663 is unimplemented" instead of to this call.
  //  2. It logged at console.LOG, so a total feature outage was indentured to
  //     the same level as routine chatter.
  //  3. The `typeof parser.parseAndQueueForReview === 'function'` guard. The
  //     method exists; a guard over it buys nothing and actively hides the
  //     next signature change, which is how this survived. Removed — if the
  //     module stops exporting it, that should be a loud failure, and the
  //     catch below still keeps the webhook answering 200.
  //
  // `documentType` from the payload is deliberately NOT passed: the parser
  // derives its own via `detectDocumentType(documentText)` and ignores any
  // supplied value, and content-derived is the right precedence here — the
  // payload's `documentType` arrives on a webhook body and is attacker-
  // adjacent, while the derived one is a property of the document itself.
  // Passing it would imply it were authoritative when it is not.
  let recordsQueued = 0;
  try {
    const parser = require('../services/clerkyDocumentParser');
    const queued = await parser.parseAndQueueForReview(
      documentText,
      documentName,
      companyId,
      dataRoom.dataRoomId
    );
    // #1996 second half: the parser returns an ARRAY of created records
    // (`[pendingRecord]`). This read `result?.recordsQueued`, which is
    // undefined on an array, so `|| 0` reported 0 even once parsing worked —
    // both halves had to be fixed together or the fix looks like a no-op.
    recordsQueued = Array.isArray(queued) ? queued.length : 0;
  } catch (err) {
    // Extraction is best-effort: a parse failure must not fail the webhook,
    // or Clerky retries a document that will never parse. But it is reported
    // at ERROR and says what actually happened.
    console.error(
      `clerkyDocumentParser threw while extracting "${documentName}" `
      + `for company ${companyId}: ${err.message}`
    );
  }

  // Send email notification (fire-and-forget)
  try {
    const adminEmail = await findCompanyAdminEmail(companyId);
    if (adminEmail) {
      await emailService.sendClerkyDocumentNotification({
        to: adminEmail,
        companyId,
        documentName,
        recordsQueued,
      });
    }
  } catch (err) {
    console.error('Failed to send Clerky notification email:', err.message);
    // Do not let email failure block the webhook response
  }

  return { recordsQueued };
}

/**
 * Handle document.voided event.
 * Marks matching PendingExtraction records as rejected.
 */
async function handleDocumentVoided(payload) {
  const { companyId, documentName } = payload;

  await zerodbService.updateRows('pending_extractions', {
    filter: { sourceDocument: documentName, companyId, status: 'pending' },
    update: {
      status: 'rejected',
      rejectionReason: 'Document voided in Clerky',
      updatedAt: new Date().toISOString(),
    },
  });
}

/**
 * POST /api/v1/webhooks/clerky
 * Main webhook handler. Verifies signature, checks idempotency, routes events.
 */
exports.handleWebhook = async (req, res) => {
  // 1. Verify HMAC signature
  try {
    verifyClerkySignature(req);
  } catch (err) {
    console.error('Clerky webhook signature error:', err.message);
    return res.status(401).json({ message: err.message });
  }

  // Parse body
  let payload;
  try {
    const body = req.rawBody || (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body);
    payload = typeof body === 'string' ? JSON.parse(body) : body;
  } catch {
    return res.status(400).json({ message: 'Invalid JSON body' });
  }

  const { eventId, eventType } = payload;

  // 2. Tenant binding (#1718) — BEFORE the idempotency mark, and before any
  //    handler runs.
  //
  //    Order matters in both directions. Before the HANDLERS, obviously: the
  //    whole point is that an unverified tenant claim never reaches a write.
  //    But also before `markProcessed`, because marking a REJECTED event as
  //    processed would mean a later legitimate redelivery of that same eventId
  //    is silently swallowed as a duplicate — turning a rejected forgery into
  //    a denial-of-service against the real tenant's event.
  //
  //    403, not 401: the signature was valid (we are past `verifyClerkySignature`),
  //    so this is an authenticated caller asking for something it may not have.
  //    Conflating the two would tell an attacker their secret was wrong when it
  //    was not, and would mislead an operator debugging a real misconfiguration.
  //
  //    Scoped to the event types that actually TOUCH tenant data. The
  //    `default:` branch below only logs and acknowledges — it reads and
  //    writes nothing — so requiring a tenant binding there would make an
  //    unrecognised Clerky event type retry forever instead of being
  //    acknowledged, buying no security for a real availability cost.
  //
  //    An explicit allowlist rather than `eventType !== default`: adding a
  //    fifth handler that touches company data now requires adding its name
  //    here, which is a visible decision. The inverse (gate everything except
  //    a deny-list) fails open for exactly the case that matters — a new
  //    handler someone forgot to list.
  const binding = TENANT_SCOPED_EVENTS.has(eventType)
    ? await verifyTenantBinding(payload)
    : { ok: true, connection: null };
  if (!binding.ok) {
    console.error(
      `[#1718] Clerky webhook REJECTED (${binding.reason}): `
      + `eventType=${eventType} eventId=${eventId} claimedCompanyId=${payload?.companyId}`
    );
    return res.status(403).json({ message: 'Webhook tenant verification failed' });
  }

  // 3. Idempotency check — durable, not process-local (#1540)
  if (await alreadyProcessed(eventId)) {
    return res.status(200).json({ received: true, duplicate: true, eventId });
  }

  // Issue #1718: a delivery with no `eventId` bypasses BOTH the in-memory Set
  // and the durable table (`alreadyProcessed` and `markProcessed` each return
  // early on a falsy id), so every retry re-runs `handleDocumentSigned` and
  // creates duplicate data rooms and extraction records. That silently reverts
  // #1540's guarantee with nothing logged.
  //
  // Not changed to a rejection here: Clerky's delivery format is not ours to
  // dictate, and refusing un-idd events could drop real customer documents —
  // the same asymmetry `alreadyProcessed` reasons about. But it is now VISIBLE
  // rather than silent, which is the difference between a known gap and an
  // invisible one.
  if (!eventId) {
    console.warn(
      `[#1718] Clerky webhook has no eventId — idempotency is SKIPPED for this `
      + `delivery and a retry will reprocess it (eventType=${eventType}, `
      + `companyId=${payload?.companyId})`
    );
  }

  await markProcessed(eventId);

  console.log(`Clerky webhook received: ${eventType} (${eventId})`);

  // 4. Route by event type
  try {
    switch (eventType) {
      case 'document.signed':
        await handleDocumentSigned(payload);
        break;

      case 'document.voided':
        await handleDocumentVoided(payload);
        break;

      case 'safe.executed':
        // Same flow as document.signed but with yc_safe type pre-set
        await handleDocumentSigned({ ...payload, documentType: 'yc_safe' });
        break;

      case 'grant.issued':
        // Same flow as document.signed but with option_grant type pre-set
        await handleDocumentSigned({ ...payload, documentType: 'option_grant' });
        break;

      default:
        console.log(`Clerky webhook: unhandled event type "${eventType}" — acknowledged`);
    }

    return res.status(200).json({ received: true, eventType, eventId });
  } catch (err) {
    console.error(`Clerky webhook handler error (${eventType}):`, err.message);
    // Return 200 so Clerky doesn't retry — log for manual investigation
    return res.status(200).json({ received: true, eventType, warning: 'Handler error — logged' });
  }
};
