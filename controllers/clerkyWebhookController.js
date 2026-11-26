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
  const { companyId, documentType, documentName, documentText, signedAt } = payload;

  const dataRoom = await findOrCreateDataRoom(companyId);

  // Attempt to call clerkyDocumentParser if available (issue #663)
  let recordsQueued = 0;
  try {
    const parser = require('../services/clerkyDocumentParser');
    if (parser && typeof parser.parseAndQueueForReview === 'function') {
      const result = await parser.parseAndQueueForReview({
        dataRoomId: dataRoom.dataRoomId,
        companyId,
        documentType,
        documentName,
        documentText,
        signedAt,
      });
      recordsQueued = result?.recordsQueued || 0;
    }
  } catch (err) {
    // Parser not yet implemented (issue #663) — log and continue
    console.log('clerkyDocumentParser not available — skipping extraction:', err.message);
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

  // 2. Idempotency check — durable, not process-local (#1540)
  if (await alreadyProcessed(eventId)) {
    return res.status(200).json({ received: true, duplicate: true, eventId });
  }

  await markProcessed(eventId);

  console.log(`Clerky webhook received: ${eventType} (${eventId})`);

  // 3. Route by event type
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
