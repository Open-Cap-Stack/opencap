'use strict';

/**
 * Mercury Webhook Controller
 * Issue #678: Handle incoming Mercury webhook events
 *
 * Events handled:
 * - transaction.created  — new transaction; check for SAFE funding matches on credits
 * - transaction.updated  — transaction status change
 * - payment.completed    — outgoing payment succeeded
 * - payment.failed       — outgoing payment failed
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
        payload: { type: 'string' },
        direction: { type: 'string' },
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
      const signature = req.headers['x-mercury-signature'];
      if (!signature) {
        return res.status(401).json({ success: false, error: 'Missing X-Mercury-Signature header' });
      }
      // Issue #1336 (point 2): verify over the RAW REQUEST BYTES.
      //
      // This previously fell back to `JSON.stringify(req.body)` — an HMAC over
      // a re-serialised copy of an already-parsed object, which is not the
      // string Mercury signed. Key order, whitespace, unicode escaping and
      // number formatting are all free to differ from the wire format, so a
      // genuinely valid signature can fail to verify, and the bytes being
      // authenticated are not the bytes that arrived. `req.rawBody` is now
      // populated by the express.raw() mount in app.js, matching the pattern
      // the Clerk and Clerky webhooks already use.
      //
      // Deliberately NO JSON.stringify fallback: silently authenticating the
      // wrong bytes is worse than refusing, and an absent rawBody means the
      // route was re-mounted after express.json() — a regression worth
      // surfacing rather than papering over.
      const rawBody = typeof req.rawBody === 'string'
        ? req.rawBody
        : (typeof req.body === 'string' ? req.body : null);

      if (rawBody === null) {
        console.error('[Mercury Webhook] No raw body available for signature verification — ' +
          'is the route still mounted before express.json()?');
        return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
      }

      const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
      const sigBuf = Buffer.from(String(signature), 'utf8');
      const expBuf = Buffer.from(expected, 'utf8');

      // crypto.timingSafeEqual THROWS on unequal buffer lengths, so a short or
      // malformed signature produced a 500 rather than a clean 401. Compare
      // lengths first; that comparison leaks only the length, which is already
      // public in the request itself.
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
      }
    }

    const event = req.body;

    if (!event || !event.type) {
      return res.status(400).json({ success: false, error: 'Invalid webhook payload: missing type' });
    }

    const eventType = event.type;
    const data = event.data || {};

    console.log(`[Mercury Webhook] Received event: ${eventType}`, {
      id: event.id || 'unknown',
      transactionId: data.id || data.transactionId || null,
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

    // Store event in ZeroDB for audit trail
    const eventRecord = {
      eventId: event.id || `evt_${Date.now()}`,
      eventType,
      payload: JSON.stringify(event),
      direction: data.direction || null,
      amount: data.amount ? Math.abs(data.amount) : null,
      transactionId: data.id || data.transactionId || null,
      companyId: receivingCompanyId,
      matchedSafeId: null,
      processedAt: new Date().toISOString(),
    };

    // Handle specific event types
    switch (eventType) {
      case 'transaction.created': {
        // Check if incoming credit might match a pending SAFE funding
        if (data.direction === 'credit' || (data.amount && data.amount > 0)) {
          const amount = Math.abs(data.amount);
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
        console.log(`[Mercury Webhook] Transaction updated: ${data.id} status=${data.status}`);
        break;
      }

      case 'payment.completed': {
        console.log(`[Mercury Webhook] Payment completed: ${data.id} amount=$${data.amount}`);
        break;
      }

      case 'payment.failed': {
        console.error(`[Mercury Webhook] Payment FAILED: ${data.id} reason=${data.failureReason || 'unknown'}`);
        break;
      }

      default: {
        console.log(`[Mercury Webhook] Unhandled event type: ${eventType}`);
      }
    }

    // Persist the event record
    try {
      await zerodbService.insertRow(MERCURY_EVENTS_TABLE, eventRecord);
    } catch (dbErr) {
      console.error('[Mercury Webhook] Failed to store event:', dbErr.message);
    }

    return res.status(200).json({ success: true, received: eventType });
  } catch (err) {
    console.error('[Mercury Webhook] Error processing webhook:', err.message);
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
}

module.exports = {
  handleWebhook,
  ensureMercuryEventsTable,
};
