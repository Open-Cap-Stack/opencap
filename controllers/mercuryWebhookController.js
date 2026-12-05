'use strict';

/**
 * Mercury Webhook Controller
 * Issue #678: Handle incoming Mercury webhook events
 *
 * Mercury DELIVERY bodies carry a resource-change envelope (id, resourceType,
 * resourceId, operationType, occurredAt, changedPaths, mergePatch,
 * previousValues) — NOT a `type` string or a `data` object. The event is routed
 * on the COMBINATION `${resourceType}.${operationType}` (#1336).
 *
 * Combinations acted on:
 * - transaction.created  — new transaction; a positive credit may fund a SAFE
 * - transaction.updated  — transaction change (e.g. status); logged
 * Every other combination, and the typeless verification probe, is accepted
 * (200) and logged as unhandled — unhandled is normal, not an error. The only
 * 4xx this endpoint returns is a 401 for a bad signature.
 */

const crypto = require('crypto');
const zerodbService = require('../services/zerodbService');
const User = require('../models/User');

const MERCURY_EVENTS_TABLE = 'mercury_events';

/** SAFE statuses that an incoming credit is allowed to be attributed to. */
const FUNDABLE_SAFE_STATUSES = ['fully_signed', 'pending', 'awaiting_funding'];

/** Dollar tolerance when matching a credit amount to a SAFE's investment amount. */
const AMOUNT_TOLERANCE = 1;

/**
 * Resolve the company whose Mercury connection received this event.
 *
 * The webhook is unauthenticated by design — Mercury posts to it directly — so
 * there is no `req.user` to scope against. The receiving tenant has to come
 * from the Mercury connection itself.
 *
 * Today the only Mercury connection in production is the shared API key, which
 * #853 bound to a single owning user via MERCURY_OWNER_USER_ID; that user's
 * company is the tenant that owns the account the money landed in. An unbound
 * key (no MERCURY_OWNER_USER_ID) is deliberately not resolvable here, exactly
 * as `mercuryService._getToken` refuses to use it: credentials that cannot be
 * attributed to anyone must not be used to attribute anything.
 *
 * Returns null when the company cannot be established. Callers must then skip
 * attribution rather than guess — see `findMatchingSafe`.
 *
 * @returns {Promise<string|null>} companyId, or null if unresolvable
 */
async function resolveReceivingCompanyId() {
  const ownerUserId = process.env.MERCURY_OWNER_USER_ID;
  if (!ownerUserId) {
    return null;
  }

  const owner = await User.findByUserId(ownerUserId);
  return owner?.companyId || null;
}

/**
 * Find a SAFE in `companyId` that this credit plausibly funds.
 *
 * Issue #947: this previously read `queryRows('safes', {}, { limit: 100 })` —
 * an empty filter, so every tenant's SAFEs — and matched on amount and status
 * alone. A $250k credit into one company's account was therefore attributed to
 * whichever company's $250k SAFE happened to sort first in that platform-wide
 * page, and round-number raises make that collision routine rather than exotic.
 * The result was a cross-tenant financial misattribution written to the audit
 * trail, which the affected company would have no reason to go looking for.
 *
 * The query is now filtered by companyId, and every candidate is re-checked
 * against that companyId in memory as well. The second check is not redundant:
 * ZeroDB filters are substring-style rather than exact (#979), so a filtered
 * read can still return neighbouring tenants' rows, and an exact-match
 * post-filter is what actually enforces the boundary.
 *
 * @param {string} companyId - the company whose account received the credit
 * @param {number} amount - absolute credit amount
 * @returns {Promise<Object|null>} the matching SAFE, or null
 */
async function findMatchingSafe(companyId, amount) {
  if (!companyId) {
    return null;
  }

  const safeResults = await zerodbService.queryRows('safes', { companyId }, { limit: 100 });
  const safes = (safeResults?.data || []).map((r) => r.row_data || r);

  return (
    safes.find((s) => {
      // Exact-match post-filter: a SAFE from any other tenant is never a match,
      // however it ended up in the result set.
      if (String(s.companyId || '') !== String(companyId)) {
        return false;
      }
      const safeAmount = s.investmentAmount || s.amount || 0;
      return (
        Math.abs(safeAmount - amount) <= AMOUNT_TOLERANCE &&
        FUNDABLE_SAFE_STATUSES.includes(s.status)
      );
    }) || null
  );
}

/**
 * Ensure the mercury_events table exists in ZeroDB.
 */
async function ensureMercuryEventsTable() {
  try {
    await zerodbService.createTable(MERCURY_EVENTS_TABLE, {
      fields: {
        eventId: { type: 'string' },
        eventType: { type: 'string' },
        resourceType: { type: 'string' },
        resourceId: { type: 'string' },
        operationType: { type: 'string' },
        occurredAt: { type: 'string' },
        payload: { type: 'string' },
        amount: { type: 'number' },
        transactionId: { type: 'string' },
        companyId: { type: 'string' },
        matchedSafeId: { type: 'string' },
        processedAt: { type: 'string' },
      },
    });
  } catch (err) {
    const detail = err.response?.data?.detail || '';
    const alreadyExists =
      err.response?.status === 409 ||
      err.message?.includes('already exist') ||
      detail.includes('UniqueViolation') ||
      detail.includes('already exists');

    if (!alreadyExists) {
      console.warn(`Could not pre-create table "${MERCURY_EVENTS_TABLE}": ${err.message}`);
    }
  }
}

/**
 * POST /api/v1/webhooks/mercury
 * Handle incoming Mercury webhook events.
 * No auth required — Mercury sends webhooks directly.
 */
async function handleWebhook(req, res) {
  try {
    const webhookSecret = process.env.MERCURY_WEBHOOK_SECRET;
    if (webhookSecret) {
      // Issue #1336 (point 2): verify the delivery against Mercury's ACTUAL
      // signing spec (docs.mercury.com, hookdeck.com/webhooks/mercury/verify).
      //
      // Header name:    `Mercury-Signature` (Express lowercases it).
      // Header format:  `t=<unix_seconds>,v1=<hex_signature>` — a comma-
      //                 separated list of fields, NOT a bare signature.
      // Signed message: `${t}.${rawBody}` — the timestamp, a literal dot, then
      //                 the exact raw request bytes.
      // Algorithm:      HMAC-SHA256, hex digest, keyed directly on the secret.
      //
      // The earlier implementation read `x-mercury-signature`, treated the
      // whole header value as the signature, and HMAC'd `rawBody` alone — none
      // of which is what Mercury sends, so a real delivery could never have
      // verified. Replay protection (reject a `t` older than five minutes) was
      // also absent and is added here.
      const signatureHeader = req.headers['mercury-signature'];
      if (!signatureHeader) {
        return res.status(401).json({ success: false, error: 'Missing Mercury-Signature header' });
      }

      // Parse `t=...,v1=...`. Order-independent; unknown fields are ignored so
      // Mercury can introduce e.g. a `v2=` scheme later without breaking this.
      let timestampStr = null;
      let providedSig = null;
      for (const part of String(signatureHeader).split(',')) {
        const eq = part.indexOf('=');
        if (eq === -1) continue;
        const key = part.slice(0, eq).trim();
        const value = part.slice(eq + 1).trim();
        if (key === 't') timestampStr = value;
        else if (key === 'v1') providedSig = value;
      }

      if (!timestampStr || !providedSig) {
        return res.status(401).json({ success: false, error: 'Malformed Mercury-Signature header' });
      }

      // Replay protection: reject deliveries whose timestamp is outside a
      // 5-minute window (Mercury-recommended). A small forward skew is allowed
      // for clock drift; anything further in the future is equally rejected.
      const TOLERANCE_SECONDS = 300;
      const timestamp = Number(timestampStr);
      const nowSeconds = Math.floor(Date.now() / 1000);
      if (!Number.isFinite(timestamp) || Math.abs(nowSeconds - timestamp) > TOLERANCE_SECONDS) {
        return res.status(401).json({ success: false, error: 'Mercury-Signature timestamp outside tolerance' });
      }

      // The signed bytes must be the ones that arrived. `req.rawBody` is
      // populated by the express.raw() mount in app.js (the Clerk/Clerky
      // pattern). Deliberately NO JSON.stringify fallback: re-serialising a
      // parsed object does not reproduce the wire bytes (key order, whitespace,
      // number formatting), and an absent rawBody means the route was
      // re-mounted after express.json() — a regression to surface, not paper
      // over.
      const rawBody = typeof req.rawBody === 'string'
        ? req.rawBody
        : (typeof req.body === 'string' ? req.body : null);

      if (rawBody === null) {
        console.error('[Mercury Webhook] No raw body available for signature verification — ' +
          'is the route still mounted before express.json()?');
        return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
      }

      // Mercury signs `${t}.${rawBody}` — the timestamp field verbatim, a dot,
      // then the raw bytes.
      const expected = crypto
        .createHmac('sha256', webhookSecret)
        .update(`${timestampStr}.${rawBody}`)
        .digest('hex');
      const sigBuf = Buffer.from(String(providedSig), 'utf8');
      const expBuf = Buffer.from(expected, 'utf8');

      // crypto.timingSafeEqual THROWS on unequal buffer lengths, so a short or
      // malformed signature would produce a 500 rather than a clean 401.
      // Compare lengths first; that comparison leaks only the length, which is
      // already public in the request itself.
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
      }
    }

    // Issue #1336 (payload-shape half): parse Mercury's ACTUAL delivery envelope.
    //
    // A Mercury webhook DELIVERY body (docs.mercury.com + hookdeck.com/webhooks/
    // mercury, verified 2026-12) carries TOP-LEVEL envelope fields —
    //
    //   id, resourceType, resourceId, operationType, resourceVersion,
    //   occurredAt, changedPaths, mergePatch, previousValues
    //
    // and does NOT carry a single `type` string or a `data` object. The old
    // handler required `event.type`, read `event.data`, and switched on
    // `transaction.created` / `payment.completed` — none of which Mercury
    // sends. So every real delivery 400'd (missing `type`) or fell through to
    // "unhandled", and the worst case: Mercury's setup/verification probe (a
    // bare, possibly empty body) got a 400, and Mercury ABANDONS webhook
    // creation on any non-2xx. That non-2xx is why the live webhook could never
    // be created.
    //
    // So: accept any well-formed JSON body. Never 400 a malformed or typeless
    // body — log it and 200 it. The ONLY 4xx this endpoint returns is the 401
    // for a bad SIGNATURE, handled in the block above; that is deliberate and
    // preserved.
    const event = (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body))
      ? req.body
      : {};

    // The event type to route on is the COMBINATION resourceType.operationType
    // (Mercury: "route on those"), derived into one canonical string for the
    // switch, logs and storage. When the body is a verification probe with
    // neither field, there is nothing to route — that is normal, not an error.
    const resourceType = typeof event.resourceType === 'string' ? event.resourceType : null;
    const operationType = typeof event.operationType === 'string' ? event.operationType : null;
    const eventType = (resourceType && operationType)
      ? `${resourceType}.${operationType}`
      : null;

    // The changed fields live in `mergePatch` (a JSON merge-patch) for updates,
    // and may contain only the CHANGED subset — so a field (e.g. amount) can be
    // absent on a status-only update and MUST be guarded, never assumed.
    const mergePatch = (event.mergePatch && typeof event.mergePatch === 'object')
      ? event.mergePatch
      : {};

    // Mercury transaction amounts arrive on `mergePatch.amount`; fall back to a
    // top-level `amount` if a future shape puts it there. Absent → null.
    const rawAmount = (typeof mergePatch.amount === 'number')
      ? mergePatch.amount
      : (typeof event.amount === 'number' ? event.amount : null);

    console.log(`[Mercury Webhook] Received event: ${eventType || '(no resourceType/operationType)'}`, {
      id: event.id || 'unknown',
      resourceType,
      resourceId: event.resourceId || null,
      operationType,
    });

    // Resolve the tenant that owns the Mercury account this event came from, so
    // the event row is attributable and SAFE-matching has a boundary to respect.
    // A failure here must not fail the webhook — Mercury would retry a non-2xx
    // indefinitely — so it degrades to "company unknown, attribute nothing".
    let receivingCompanyId = null;
    try {
      receivingCompanyId = await resolveReceivingCompanyId();
    } catch (companyErr) {
      console.error(
        '[Mercury Webhook] Could not resolve receiving company:',
        companyErr.message
      );
    }

    // Store event in ZeroDB for audit trail, keyed on the REAL envelope fields.
    // `eventId` is Mercury's own event id and is what dedup/idempotency keys on
    // (every delivery of the same event carries the same id). `amount` is the
    // absolute value of the changed amount when one was present, else null —
    // never NaN, because Math.abs(null) would be 0 and a status-only update has
    // no amount to report.
    const eventRecord = {
      eventId: event.id || `evt_${Date.now()}`,
      eventType, // `${resourceType}.${operationType}` or null for a probe
      resourceType,
      resourceId: event.resourceId || null,
      operationType,
      occurredAt: event.occurredAt || null,
      payload: JSON.stringify(event),
      amount: (typeof rawAmount === 'number') ? Math.abs(rawAmount) : null,
      transactionId: (resourceType === 'transaction') ? (event.resourceId || null) : null,
      companyId: receivingCompanyId,
      matchedSafeId: null,
      processedAt: new Date().toISOString(),
    };

    // Route on the COMBINED resourceType.operationType. An unhandled combination
    // (or a typeless probe) is NORMAL, not an error — it is logged and 200'd.
    switch (eventType) {
      case 'transaction.created': {
        // An incoming credit might fund a pending SAFE. Mercury does not send a
        // `direction` field on the envelope; a credit is a positive amount, so
        // a positive changed `amount` is the signal. `amount` may be absent on
        // a non-amount change — guard it rather than assume it.
        if (typeof rawAmount === 'number' && rawAmount > 0) {
          const amount = Math.abs(rawAmount);
          console.log(`[Mercury Webhook] Incoming credit: $${amount} — checking SAFE matches`);

          if (!receivingCompanyId) {
            // No tenant to scope the search to. Leaving the event unattributed
            // is recoverable by hand; attributing a real funding event to the
            // wrong company's SAFE is not, so this path stays unmatched.
            console.warn(
              '[Mercury Webhook] Receiving company unresolved — skipping SAFE match ' +
                'rather than searching across tenants'
            );
          } else {
            try {
              // Search this company's SAFEs only (#947).
              const matchingSafe = await findMatchingSafe(receivingCompanyId, amount);

              if (matchingSafe) {
                // ZeroDB rows carry row_id, not _id (#1178) — the SAFE's own
                // business key is safeId, which is what consumers read.
                eventRecord.matchedSafeId = matchingSafe.safeId || null;
                console.log(`[Mercury Webhook] Matched SAFE: ${eventRecord.matchedSafeId}`);
              }
            } catch (safeErr) {
              console.error('[Mercury Webhook] SAFE lookup failed:', safeErr.message);
            }
          }
        }
        break;
      }

      case 'transaction.updated': {
        console.log(
          `[Mercury Webhook] Transaction updated: ${event.resourceId} ` +
            `status=${mergePatch.status || '(unchanged)'}`
        );
        break;
      }

      default: {
        // Unhandled combination, or a verification probe with no event type at
        // all. This is expected traffic — log and accept.
        console.log(
          `[Mercury Webhook] Unhandled event: ${eventType || '(verification probe / no event type)'}`
        );
      }
    }

    // Persist the event record
    try {
      await zerodbService.insertRow(MERCURY_EVENTS_TABLE, eventRecord);
    } catch (dbErr) {
      console.error('[Mercury Webhook] Failed to store event:', dbErr.message);
    }

    return res.status(200).json({ success: true, received: eventType || null });
  } catch (err) {
    console.error('[Mercury Webhook] Error processing webhook:', err.message);
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
}

module.exports = {
  handleWebhook,
  ensureMercuryEventsTable,
};
