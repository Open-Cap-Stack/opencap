/**
 * Webhook Service
 * Issue #118: Build Webhook System
 *
 * Business logic for webhook management including:
 * - Webhook registration and configuration
 * - Event triggering with signature verification
 * - Retry logic with exponential backoff
 * - Delivery history tracking
 */
const crypto = require('crypto');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const databaseAdapter = require('./databaseAdapter');
const { validateWebhookUrl } = require('../utils/urlValidator');
// Issue #1531: request-time SSRF enforcement. `validateWebhookUrl` above is the
// CREATION-time check on user input; it matches the hostname string, so it
// cannot see a DNS rebind or a redirect. `safeRequest` resolves the name,
// refuses internal addresses, and pins the approved address for the
// connection, with redirects refused. Both are needed — see
// utils/safeOutboundRequest.js.
const { safeRequest } = require('../utils/safeOutboundRequest');
const { numericField } = require('../utils/numericField');

class WebhookService {
  /**
   * Issue #1642: the id a webhook or delivery row is addressed by.
   *
   * Six sites in this file read `webhook._id` / `delivery._id` on rows that
   * came from `databaseAdapter.find`/`.create`, and ZeroDB rows never carry
   * `_id` — the adapter's unwrap attaches only `row_id` (#1178):
   *
   *     return { ...item.row_data, row_id: item.row_id };
   *
   * So every one of those ids was `undefined`, and
   * `databaseAdapter.findByIdAndUpdate` throws on a falsy id by design (the
   * #818 guard, which exists because an undefined filter value previously
   * meant "match everything" and let one caller update a whole table).
   *
   * The failure was silent: `triggerWebhook`'s loop and
   * `retryFailedDeliveries`'s loop both swallow per-item errors, so the
   * endpoints still answered 200 while no delivery bookkeeping was written at
   * all. A webhook's `failureCount` never incremented, so it was never
   * auto-disabled; a retried delivery never moved off `failed`, so it stayed
   * eligible for retry forever.
   *
   * TWO resolvers, not one. `WebhookDelivery` carries BOTH `deliveryId` (its
   * own id) and `webhookId` (its parent's), so a single combined resolver with
   * `webhookId ?? deliveryId` would address a delivery row by its PARENT's id
   * — updating the wrong record, which is worse than the undefined that threw
   * loudly. Keeping them separate makes the intended target explicit at every
   * call site.
   *
   * Written as resolvers rather than six inline `row_id ?? _id` expressions,
   * following the `investorKey` precedent #1302 set and #1618 reused: one
   * definition each, so the next correction cannot reach five of six sites.
   *
   * ISSUE #1748 — THE ORDERING WAS BACKWARDS, AND THE REASON IS WORTH READING.
   *
   * #1642 put the business id FIRST, on this stated premise:
   *
   *     "Business id first — it is the value the API hands out and the one
   *      `databaseAdapter._resolveById` can look up"
   *
   * The second half of that was false. `_resolveById` can only look up a
   * business id for a model listed in `databaseAdapter._businessIdField`, and
   * neither `Webhook` nor `WebhookDelivery` was in that map. So a `WH-…` missed
   * `_id`, missed `row_id`, found no map entry, and `_resolveById` returned
   * `null` — which since #1452 is `findByIdAndUpdate`'s "matched nothing"
   * answer. Reproduced:
   *
   *     _resolveById('Webhook', 'WH-ABCD1234')   -> null
   *     findByIdAndUpdate(webhookKey(row), …)    -> null, write did not land
   *     findByIdAndUpdate(row.row_id, …)         -> ok
   *
   * That made #1642 strictly worse than what it replaced: before it, these
   * sites passed `undefined` and the #818 guard THREW, which is visible. After
   * it, they passed a well-formed id and got a silent no-op. Exactly the trap
   * #1666 called out while fixing `transferApprovalService`.
   *
   * `row_id` now comes FIRST, and that ordering is correct INDEPENDENTLY of the
   * map — which is the point. Every row reaching these resolvers came from an
   * adapter read, so it carries a `row_id` by construction. A resolver whose
   * correctness depends on a line in another file is the condition that created
   * this bug; this one cannot be re-broken by editing the map.
   *
   * The business id is kept as a fallback, not dropped: `Webhook` and
   * `WebhookDelivery` ARE in `_businessIdField` as of this change (see below),
   * so a hand-built object carrying only a `WH-…` still resolves.
   *
   * WHY THE MAP ENTRIES ARE ALSO NEEDED, AND ARE A SEPARATE FIX.
   *
   * Reordering alone fixes only the six sites that pass `webhookKey(row)` /
   * `deliveryKey(row)`. Five others — `updateWebhook`, `rotateSecret`,
   * `pauseWebhook`, `resumeWebhook`, `deleteWebhook` — take a `webhookId`
   * parameter straight from `req.params.id`, i.e. a client-supplied `WH-…` with
   * no row to resolve from. Those need the map entry and nothing else would fix
   * them. Their current failure is at least loud-ish rather than silent:
   * `_assertWebhookCompany` also calls `findById`, so it returns false first
   * and the caller gets `null` ("not found") before reaching the write.
   *
   * So the two changes cover disjoint sets of call sites. Neither alone is
   * sufficient, and the tests say which covers which.
   *
   * @param {Object} webhook - a Webhook row
   * @returns {string|null} the addressable id, or null when none is present
   */
  webhookKey(webhook) {
    return webhook?.row_id
      ?? webhook?.webhookId
      ?? webhook?._id
      ?? webhook?.id
      ?? null;
  }

  /**
   * Issue #1642: the id a WebhookDelivery row is addressed by. Deliberately
   * does NOT fall back to `webhookId` — see webhookKey above.
   *
   * Issue #1748: `row_id` first, for the reason given above.
   *
   * @param {Object} delivery - a WebhookDelivery row
   * @returns {string|null} the addressable id, or null when none is present
   */
  deliveryKey(delivery) {
    return delivery?.row_id
      ?? delivery?.deliveryId
      ?? delivery?._id
      ?? delivery?.id
      ?? null;
  }

  /**
   * Register a new webhook
   * @param {Object} webhookData - Webhook configuration data
   * @returns {Object} Created webhook with secret
   */
  async registerWebhook(webhookData) {
    // Validate URL with SSRF protection
    const validatedUrl = validateWebhookUrl(webhookData.url);
    webhookData.url = validatedUrl;

    // Validate events
    if (!webhookData.events || webhookData.events.length === 0) {
      throw new Error('At least one event type is required');
    }

    // Generate unique ID and secret
    const webhookId = `WH-${uuidv4().slice(0, 8).toUpperCase()}`;
    const secret = this._generateSecret();

    // Set default retry config if not provided
    const retryConfig = webhookData.retryConfig || {
      maxRetries: 3,
      retryDelay: 60000
    };

    const webhookPayload = {
      webhookId,
      companyId: webhookData.companyId,
      name: webhookData.name,
      description: webhookData.description || '',
      url: webhookData.url,
      secret,
      events: webhookData.events,
      status: 'active',
      retryConfig,
      headers: webhookData.headers || {},
      failureCount: 0,
      lastTriggeredAt: null,
      createdBy: webhookData.createdBy,
      metadata: webhookData.metadata
    };

    const savedWebhook = await databaseAdapter.create('Webhook', webhookPayload);

    // Return webhook with secret visible (only on creation)
    return {
      ...savedWebhook,
      secret
    };
  }

  /**
   * Trigger webhooks for a specific event
   * @param {string} eventType - Type of event being triggered
   * @param {Object} eventData - Data to send with the webhook
   * @param {string} companyId - Company ID to filter webhooks
   * @returns {Object} Trigger results
   */
  async triggerWebhook(eventType, eventData, companyId) {
    // Find all active webhooks for this company subscribed to this event
    const webhooks = await databaseAdapter.find('Webhook', {
      companyId,
      status: 'active'
    });

    const results = {
      triggered: 0,
      succeeded: 0,
      failed: 0,
      deliveries: []
    };

    for (const webhook of webhooks) {
      // Skip if webhook is not subscribed to this event
      if (!webhook.events || !webhook.events.includes(eventType)) {
        continue;
      }

      const deliveryResult = await this._sendWebhookRequest(webhook, eventType, eventData);
      results.triggered += 1;

      if (deliveryResult.success) {
        results.succeeded += 1;
      } else {
        results.failed += 1;
      }

      results.deliveries.push(deliveryResult);
    }

    return results;
  }

  /**
   * Send a webhook request and record the delivery
   * @private
   */
  async _sendWebhookRequest(webhook, eventType, eventData) {
    const deliveryId = `DEL-${uuidv4().slice(0, 8).toUpperCase()}`;
    const timestamp = new Date().toISOString();

    const payload = {
      event: eventType,
      timestamp,
      webhookId: webhook.webhookId,
      data: eventData
    };

    const payloadString = JSON.stringify(payload);
    const signature = this.generateSignature(payloadString, webhook.secret);

    // Build headers
    const headers = {
      'Content-Type': 'application/json',
      'X-Webhook-Signature': signature,
      'X-Webhook-Event': eventType,
      'X-Webhook-Timestamp': timestamp,
      'X-Webhook-Delivery-Id': deliveryId,
      ...(webhook.headers instanceof Map ? Object.fromEntries(webhook.headers) : webhook.headers || {})
    };

    const startTime = Date.now();
    let deliveryRecord;

    try {
      // #1531: via safeRequest, not axios.post directly — the resolved address
      // is checked and pinned, and a 3xx is refused rather than followed.
      const response = await safeRequest({
        method: 'post',
        url: webhook.url,
        data: payload,
        headers,
        timeout: 30000, // 30 second timeout
        validateStatus: () => true // Accept any status code
      });

      const duration = Date.now() - startTime;
      const isSuccess = response.status >= 200 && response.status < 300;

      // Create delivery record
      deliveryRecord = await databaseAdapter.create('WebhookDelivery', {
        deliveryId,
        webhookId: webhook.webhookId,
        eventType,
        payload,
        response: {
          body: typeof response.data === 'string' ? response.data : JSON.stringify(response.data),
          headers: response.headers,
          error: isSuccess ? null : `HTTP ${response.status}`
        },
        statusCode: response.status,
        status: isSuccess ? 'success' : 'failed',
        attempts: 1,
        nextRetryAt: isSuccess ? null : this._calculateNextRetry(1, webhook.retryConfig),
        requestHeaders: headers,
        requestUrl: webhook.url,
        duration,
        completedAt: isSuccess ? new Date() : null
      });

      // Update webhook
      if (isSuccess) {
        await databaseAdapter.findByIdAndUpdate(
          'Webhook',
          this.webhookKey(webhook),
          {
            lastTriggeredAt: new Date(),
            failureCount: 0
          },
          { new: true }
        );
      } else {
        await databaseAdapter.findByIdAndUpdate(
          'Webhook',
          this.webhookKey(webhook),
          {
            lastTriggeredAt: new Date(),
            $inc: { failureCount: 1 }
          },
          { new: true }
        );
      }

      return {
        deliveryId,
        webhookId: webhook.webhookId,
        success: isSuccess,
        statusCode: response.status,
        duration
      };

    } catch (error) {
      const duration = Date.now() - startTime;

      // Create failed delivery record
      deliveryRecord = await databaseAdapter.create('WebhookDelivery', {
        deliveryId,
        webhookId: webhook.webhookId,
        eventType,
        payload,
        response: {
          body: null,
          headers: null,
          error: error.message
        },
        statusCode: null,
        status: 'failed',
        attempts: 1,
        nextRetryAt: this._calculateNextRetry(1, webhook.retryConfig),
        requestHeaders: headers,
        requestUrl: webhook.url,
        duration
      });

      // Update webhook failure count
      await databaseAdapter.findByIdAndUpdate(
        'Webhook',
        this.webhookKey(webhook),
        {
          lastTriggeredAt: new Date(),
          $inc: { failureCount: 1 }
        },
        { new: true }
      );

      return {
        deliveryId,
        webhookId: webhook.webhookId,
        success: false,
        error: error.message,
        duration
      };
    }
  }

  /**
   * Generate HMAC SHA256 signature for payload
   * @param {string} payload - JSON string payload
   * @param {string} secret - Webhook secret
   * @returns {string} Hex signature
   */
  generateSignature(payload, secret) {
    return crypto
      .createHmac('sha256', secret)
      .update(payload)
      .digest('hex');
  }

  /**
   * Verify webhook signature
   * @param {string} payload - JSON string payload
   * @param {string} signature - Provided signature
   * @param {string} secret - Webhook secret
   * @returns {boolean} Whether signature is valid
   */
  verifyWebhookSignature(payload, signature, secret) {
    const expectedSignature = this.generateSignature(payload, secret);
    return crypto.timingSafeEqual(
      Buffer.from(signature),
      Buffer.from(expectedSignature)
    );
  }

  /**
   * Retry failed deliveries that are due
   * @returns {Object} Retry results
   */
  async retryFailedDeliveries(companyId) {
    // Issue #1063: this query had NO company constraint, so one call retried
    // every tenant's failed deliveries platform-wide — each retry being a real
    // outbound HTTP request to that tenant's endpoint. Omitting companyId keeps
    // the platform-wide behaviour for the scheduled/operator path, which is the
    // legitimate use.
    //
    // Scoping is done by resolving the COMPANY'S WEBHOOK IDS first and
    // filtering deliveries to those, NOT by adding `companyId` to the delivery
    // query. WebhookDelivery rows do not carry a companyId at all — the create
    // calls in _deliverWebhook record only `webhookId` — so a
    // `{ companyId }` filter would have matched zero rows and silently turned
    // retries into a no-op for every tenant. That would have looked like a
    // clean fix and quietly broken the retry feature, which is the #1023-class
    // trap: confirm a field exists on the rows before filtering on it.
    const allFailed = await databaseAdapter.find('WebhookDelivery', {
      status: 'failed',
      nextRetryAt: { $lte: new Date(), $ne: null }
    });

    let failedDeliveries = allFailed;
    if (companyId) {
      const ownWebhooks = await databaseAdapter.find('Webhook', { companyId });
      // Exact-match the companyId in memory as well: ZeroDB substring-matches
      // JSON fields on reads and queryTable has no exact-match post-filter
      // (#979), so 'ainative-studio' would also match 'ainative-studio-team'.
      const ownIds = new Set(
        (ownWebhooks || [])
          .filter(w => String(w.companyId) === String(companyId))
          .map(w => w.webhookId)
      );
      failedDeliveries = (allFailed || []).filter(d => ownIds.has(d.webhookId));
    }

    const results = {
      retried: 0,
      succeeded: 0,
      failed: 0,
      permanentlyFailed: 0
    };

    for (const delivery of failedDeliveries) {
      // Find the webhook
      const webhooks = await databaseAdapter.find('Webhook', {
        webhookId: delivery.webhookId
      });

      if (!webhooks || webhooks.length === 0) {
        continue;
      }

      const webhook = webhooks[0];

      // Skip if webhook is paused or failed
      if (webhook.status !== 'active') {
        continue;
      }

      results.retried += 1;

      // Attempt to resend
      const retryResult = await this._retryDelivery(delivery, webhook);

      if (retryResult.success) {
        results.succeeded += 1;
      } else if (retryResult.permanentlyFailed) {
        results.permanentlyFailed += 1;
      } else {
        results.failed += 1;
      }
    }

    return results;
  }

  /**
   * Retry a single delivery
   * @private
   */
  async _retryDelivery(delivery, webhook) {
    // Issue #1892: a THRESHOLD-GATED instance that fails inverted, and one the
    // sweep's own grep could not have found — `delivery.attempts + 1` has no
    // `|| 0`, so the `(x.y || 0) + 1` signature does not match it.
    //
    // `delivery` and `webhook` are both ZeroDB reads, so both operands of the
    // `newAttempts >= maxRetries` gates below (`:537`, `:566`, and again inside
    // `_calculateNextRetry`) can be strings, and `>=` then compares them
    // lexicographically. Measured for a delivery on its third attempt against
    // a stored maxRetries of 3:
    //
    //   newAttempts  "21"                     truth: 3
    //   "21" >= "3"  false                     truth: TRUE (stop retrying)
    //
    // `'2' < '3'` at the first character decides it, so `nextRetryAt` is never
    // set to null and the delivery is retried INDEFINITELY — the
    // ScheduledTrigger failure direction, in the webhook path, against a
    // customer's endpoint. The stored `attempts` compounds alongside it, and
    // the value also ships to the customer in the
    // `X-Webhook-Retry-Attempt: 21` header and feeds the `2^(attempts-1)`
    // backoff, which computed 62,914,560,000 ms (728 days) where the truth was
    // 240,000 ms — survived only by the 1-hour `maxDelay` clamp.
    const newAttempts = numericField(delivery.attempts, 0) + 1;
    const configuredMaxRetries = numericField(webhook.retryConfig?.maxRetries, 0);
    // Floored, not only passed as a numericField fallback: since #1973 an
    // absent limit would reach a fallback, but a STORED 0 still comes back as
    // 0, and a limit of 0 would make `newAttempts >= 0` true on the first
    // retry and abandon every delivery immediately.
    const maxRetries = configuredMaxRetries > 0 ? configuredMaxRetries : 3;

    const payloadString = JSON.stringify(delivery.payload);
    const signature = this.generateSignature(payloadString, webhook.secret);

    const headers = {
      'Content-Type': 'application/json',
      'X-Webhook-Signature': signature,
      'X-Webhook-Event': delivery.eventType,
      'X-Webhook-Timestamp': new Date().toISOString(),
      'X-Webhook-Delivery-Id': delivery.deliveryId,
      'X-Webhook-Retry-Attempt': newAttempts.toString(),
      ...(webhook.headers instanceof Map ? Object.fromEntries(webhook.headers) : webhook.headers || {})
    };

    const startTime = Date.now();

    try {
      // #1531: same request-time guard on the retry path. A rebind is MORE
      // likely here, not less — a retry happens minutes or hours after the URL
      // was validated, which is exactly the window a low-TTL record exploits.
      const response = await safeRequest({
        method: 'post',
        url: webhook.url,
        data: delivery.payload,
        headers,
        timeout: 30000,
        validateStatus: () => true
      });

      const duration = Date.now() - startTime;
      const isSuccess = response.status >= 200 && response.status < 300;

      if (isSuccess) {
        // Mark as successful
        await databaseAdapter.findByIdAndUpdate(
          'WebhookDelivery',
          this.deliveryKey(delivery),
          {
            status: 'success',
            statusCode: response.status,
            response: {
              body: typeof response.data === 'string' ? response.data : JSON.stringify(response.data),
              headers: response.headers,
              error: null
            },
            attempts: newAttempts,
            nextRetryAt: null,
            completedAt: new Date(),
            duration
          },
          { new: true }
        );

        return { success: true };
      } else {
        // Still failing
        const nextRetryAt = newAttempts >= maxRetries ? null : this._calculateNextRetry(newAttempts, webhook.retryConfig);

        await databaseAdapter.findByIdAndUpdate(
          'WebhookDelivery',
          this.deliveryKey(delivery),
          {
            status: 'failed',
            statusCode: response.status,
            response: {
              body: typeof response.data === 'string' ? response.data : JSON.stringify(response.data),
              headers: response.headers,
              error: `HTTP ${response.status}`
            },
            attempts: newAttempts,
            nextRetryAt,
            completedAt: nextRetryAt ? null : new Date(),
            duration
          },
          { new: true }
        );

        return {
          success: false,
          permanentlyFailed: nextRetryAt === null
        };
      }

    } catch (error) {
      const duration = Date.now() - startTime;
      const nextRetryAt = newAttempts >= maxRetries ? null : this._calculateNextRetry(newAttempts, webhook.retryConfig);

      await databaseAdapter.findByIdAndUpdate(
        'WebhookDelivery',
        this.deliveryKey(delivery),
        {
          status: 'failed',
          statusCode: null,
          response: {
            body: null,
            headers: null,
            error: error.message
          },
          attempts: newAttempts,
          nextRetryAt,
          completedAt: nextRetryAt ? null : new Date(),
          duration
        },
        { new: true }
      );

      return {
        success: false,
        permanentlyFailed: nextRetryAt === null
      };
    }
  }

  /**
   * Calculate next retry time with exponential backoff
   * @private
   */
  _calculateNextRetry(rawAttempts, retryConfig) {
    // Issue #1892: `retryConfig` comes off the stored webhook row, so both of
    // these are strings, and this method is also reachable from callers other
    // than `_retryDelivery` — so it coerces for itself rather than trusting
    // its caller. Both limits are floored rather than passed as numericField
    // fallbacks, because a STORED 0 is not absent (#1973) and must still
    // mean the default here.
    const attempts = numericField(rawAttempts, 0);
    const configuredDelay = numericField(retryConfig?.retryDelay, 0);
    const baseDelay = configuredDelay > 0 ? configuredDelay : 60000;
    const configuredMaxRetries = numericField(retryConfig?.maxRetries, 0);
    const maxRetries = configuredMaxRetries > 0 ? configuredMaxRetries : 3;

    if (attempts >= maxRetries) {
      return null;
    }

    // Exponential backoff: baseDelay * 2^(attempts-1)
    const backoffDelay = baseDelay * Math.pow(2, attempts - 1);
    const maxDelay = 3600000; // Max 1 hour
    const actualDelay = Math.min(backoffDelay, maxDelay);

    return new Date(Date.now() + actualDelay);
  }

  /**
   * Get delivery history for a webhook
   * @param {string} webhookId - Webhook ID
   * @param {Object} options - Query options
   * @returns {Array} Delivery records
   */
  async getDeliveryHistory(webhookId, options = {}) {
    const query = { webhookId };

    if (options.status) {
      query.status = options.status;
    }

    if (options.startDate || options.endDate) {
      query.createdAt = {};
      if (options.startDate) {
        query.createdAt.$gte = options.startDate;
      }
      if (options.endDate) {
        query.createdAt.$lte = options.endDate;
      }
    }

    const queryOptions = {
      sort: { createdAt: -1 },
      limit: options.limit || 50,
      skip: options.offset || 0
    };

    return await databaseAdapter.find('WebhookDelivery', query, queryOptions);
  }

  /**
   * Update webhook configuration
   * @param {string} webhookId - Webhook document ID
   * @param {Object} updates - Fields to update
   * @returns {Object} Updated webhook
   */
  async updateWebhook(webhookId, updates, expectedCompanyId) {
    // Prevent direct secret updates
    if (updates.secret) {
      throw new Error('Cannot update secret directly');
    }

    // Issue #1063: tenancy enforced here too, not only in the controller.
    if (!(await this._assertWebhookCompany(webhookId, expectedCompanyId))) {
      return null;
    }

    // Tenancy is never updatable through this path.
    if (updates && Object.prototype.hasOwnProperty.call(updates, 'companyId')) {
      delete updates.companyId;
    }

    // Validate URL if being updated (with SSRF protection)
    if (updates.url) {
      updates.url = validateWebhookUrl(updates.url);
    }

    return await databaseAdapter.findByIdAndUpdate(
      'Webhook',
      webhookId,
      updates,
      { new: true }
    );
  }

  /**
   * Issue #1063/#1060: assert a webhook belongs to the expected company before
   * mutating it.
   *
   * The controller already checks ownership, so this is the second layer the
   * #973 lesson asks for and #1060 generalised: an ownership check that lives
   * ONLY in the controller is one careless new caller away from being bypassed,
   * and these service methods are plain exported functions that anything in the
   * process can reach. #1068 is the live proof — a controller-level fix there
   * was silently bypassed because the service one frame down resolved by id
   * alone.
   *
   * `expectedCompanyId` is optional so existing internal callers keep working;
   * when supplied it is ENFORCED. Deliberately not defaulted to anything
   * permissive: an omitted value means "caller has already authorized", a
   * supplied value that does not match means refuse.
   *
   * @private
   */
  async _assertWebhookCompany(webhookId, expectedCompanyId) {
    if (expectedCompanyId === undefined || expectedCompanyId === null) {
      return true;
    }
    const existing = await databaseAdapter.findById('Webhook', webhookId);
    if (!existing) return false;
    return String(existing.companyId) === String(expectedCompanyId);
  }

  /**
   * Regenerate webhook secret
   * @param {string} webhookId - Webhook document ID
   * @returns {Object} Updated webhook with new secret
   */
  async regenerateSecret(webhookId, expectedCompanyId) {
    // Issue #1063: see _assertWebhookCompany.
    if (!(await this._assertWebhookCompany(webhookId, expectedCompanyId))) {
      return null;
    }
    const newSecret = this._generateSecret();

    const updated = await databaseAdapter.findByIdAndUpdate(
      'Webhook',
      webhookId,
      { secret: newSecret },
      { new: true }
    );

    if (updated) {
      // Return with visible secret (since it was just regenerated)
      return {
        ...updated,
        secret: newSecret
      };
    }

    return null;
  }

  /**
   * Pause a webhook
   * @param {string} webhookId - Webhook document ID
   * @returns {Object} Updated webhook
   */
  async pauseWebhook(webhookId, expectedCompanyId) {
    // Issue #1063: see _assertWebhookCompany.
    if (!(await this._assertWebhookCompany(webhookId, expectedCompanyId))) {
      return null;
    }
    return await databaseAdapter.findByIdAndUpdate(
      'Webhook',
      webhookId,
      { status: 'paused' },
      { new: true }
    );
  }

  /**
   * Resume a paused webhook
   * @param {string} webhookId - Webhook document ID
   * @returns {Object} Updated webhook
   */
  async resumeWebhook(webhookId, expectedCompanyId) {
    // Issue #1063: see _assertWebhookCompany.
    if (!(await this._assertWebhookCompany(webhookId, expectedCompanyId))) {
      return null;
    }
    return await databaseAdapter.findByIdAndUpdate(
      'Webhook',
      webhookId,
      { status: 'active', failureCount: 0 },
      { new: true }
    );
  }

  /**
   * Delete a webhook and its delivery history
   * @param {string} webhookId - Webhook document ID
   * @returns {Object} Deleted webhook
   */
  async deleteWebhook(webhookId, expectedCompanyId) {
    // Issue #1063: see _assertWebhookCompany.
    if (!(await this._assertWebhookCompany(webhookId, expectedCompanyId))) {
      return null;
    }
    const webhook = await databaseAdapter.findByIdAndDelete('Webhook', webhookId);

    if (webhook) {
      // Also delete delivery history
      await databaseAdapter.delete('WebhookDelivery', {
        webhookId: webhook.webhookId
      });
    }

    return webhook;
  }

  /**
   * Generate a secure random secret
   * @private
   */
  _generateSecret() {
    return crypto.randomBytes(32).toString('hex');
  }

}

module.exports = new WebhookService();
