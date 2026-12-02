/**
 * EmailTrackingService
 *
 * Issue #87: Implement Email Delivery Tracking
 *
 * Service for managing email delivery tracking, engagement analytics,
 * webhook processing, and list hygiene. Supports multiple email providers
 * (SendGrid, Mailgun, SES) with unified tracking interface.
 */

const databaseAdapter = require('./databaseAdapter');
const crypto = require('crypto');
// Issue #1889: ZeroDB returns numeric fields as STRINGS (#1220), the base
// model enforces no declared type (#1189), and `+` on strings concatenates.
// `|| 0` does NOT coerce — `'3' || 0` is the string. #1784 made this the one
// definition of the rule; do not add a local copy.
const { numericField } = require('../utils/numericField');
// Issue #1925: the ONE rule for "may this caller act on this tracking row".
// Shared rather than reimplemented per site — #984's lesson, where the same
// comparison was copied per call site and one copy missed a later correction.
const { isCompanyScopeSatisfied } = require('../middleware/companyScope');

// Configuration
const config = {
  baseUrl: process.env.API_BASE_URL || 'http://localhost:3000',
  softBounceThreshold: 3, // Suppress after this many soft bounces
  retentionDays: 90 // Days to retain tracking records
};

/**
 * EmailTrackingService class
 */
class EmailTrackingService {
  constructor() {
    this.MODEL_NAME = 'EmailTracking';
    this.SUPPRESSION_MODEL = 'EmailSuppression';
  }

  /**
   * Issue #1650: the id an EmailTracking row is addressed by.
   *
   * Eight sites in this file read `._id` on rows from
   * `databaseAdapter.find`/`findOne`/`create`. ZeroDB rows never carry `_id` —
   * the adapter's unwrap attaches only `row_id` (#1178) — so each was
   * `undefined`, and `findByIdAndUpdate`/`findByIdAndDelete` reject a falsy id
   * by design (#818's guard).
   *
   * Net effect: every open, click and bounce event failed to record. The table
   * collected rows at send time and never advanced their status, so
   * open/click analytics were permanently empty. Nothing surfaced it, because
   * `recordOpen` is driven by a tracking-pixel request whose response is a 1x1
   * image either way.
   *
   * `trackingId` is the declared business id (models/EmailTracking.js) and the
   * one `_resolveById` can look up; `row_id` is the fallback.
   *
   * @param {Object} record - an EmailTracking row
   * @returns {string|null} the addressable id, or null when none is present
   */
  _trackingKey(record) {
    return record?.trackingId
      ?? record?.row_id
      ?? record?._id
      ?? record?.id
      ?? null;
  }

  /**
   * Issue #1925: may this caller act on a row resolved by `messageId`?
   *
   * WHY A POST-FETCH CHECK AND NOT A FILTER TERM. The obvious fix was
   * `findOne(MODEL, { messageId, companyId })`, and it is the wrong one twice
   * over:
   *
   *   - `createEmailRecord` writes `companyId: emailData.companyId || null`,
   *     so a row CAN carry null — rows predating #1078/#1354 do. A scoped
   *     filter matches none of them, turning a cross-tenant leak into a silent
   *     fail-closed that refuses the legitimate owner too. That is the #1764
   *     shape, where a room-authorization "fix" refused every caller including
   *     real ones and nobody noticed, because a refusal reads as security
   *     working.
   *   - An `undefined` companyId in a filter object serialises away and
   *     matches EVERY tenant (#1033). So the filter-term version is not merely
   *     incomplete, it inverts for exactly the caller who has no scope.
   *
   * `isCompanyScopeSatisfied` instead: per #970 it DENIES a resource whose
   * tenancy cannot be determined under any known field, so an untenanted
   * legacy row is refused rather than universally matched — the same way the
   * by-ID read handlers already refuse it through
   * `emailTrackingController.scopedRecordOr404`. One rule, two layers.
   *
   * OPT-IN ON THE PRESENCE OF A CALLER, and this is load-bearing rather than
   * laxity. `processWebhook` and `updateDeliveryStatus` are reached from places
   * that are not an HTTP request with a `req.user` — a genuine provider
   * callback, a retry, a job. Making the check unconditional would fail-closed
   * every one of those; the untrusted caller is the HTTP surface, and that is
   * the surface that supplies an identity. A caller that supplies one is held
   * to it; a caller that supplies none is an internal path that already had
   * the authority.
   *
   * @param {Object|null} record - the resolved tracking row
   * @param {Object} [caller] - { companyId, role }, or undefined for internal callers
   * @returns {boolean} true when the caller may act on the row
   */
  _callerMayActOnRecord(record, caller) {
    if (!caller) return true;
    return isCompanyScopeSatisfied(record, caller);
  }

  /**
   * Issue #1650: the id an EmailSuppression row is addressed by.
   *
   * SEPARATE from _trackingKey, deliberately. There is no
   * models/EmailSuppression.js — this table is written ad hoc by this service
   * as `{ email, ... }` with no business id at all, so `row_id` is the ONLY
   * addressable key. Reusing the tracking resolver would try `trackingId`
   * first, which these rows never carry; and if one ever gained an unrelated
   * `trackingId` field it would then be addressed by it.
   *
   * Keeping them apart also records the asymmetry for whoever eventually gives
   * this table a model: the resolver is where that change lands.
   *
   * @param {Object} suppression - an EmailSuppression row
   * @returns {string|null} the addressable id, or null when none is present
   */
  _suppressionKey(suppression) {
    return suppression?.row_id
      ?? suppression?._id
      ?? suppression?.id
      ?? null;
  }

  /**
   * Create a new email tracking record
   * @param {Object} emailData - Email data
   * @returns {Object} Created tracking record
   */
  async createEmailRecord(emailData) {
    const trackingId = this.generateTrackingId();

    const record = {
      trackingId,
      messageId: emailData.messageId,
      recipientEmail: emailData.recipientEmail.toLowerCase(),
      senderEmail: emailData.senderEmail.toLowerCase(),
      subject: emailData.subject,
      templateId: emailData.templateId || null,
      companyId: emailData.companyId || null,
      userId: emailData.userId || null,
      provider: emailData.provider || 'other',
      status: 'queued',
      queuedAt: new Date(),
      trackingPixelUrl: this.generatePixelUrl(trackingId),
      tags: emailData.tags || [],
      metadata: emailData.metadata || {},
      // Issue #1676: this record stored `queuedAt` while cleanupOldRecords
      // below filters on `createdAt`, so the retention sweep matched ZERO rows
      // forever and this table grew without bound. #1676's adapter fix now
      // seeds `createdAt` on every adapter-created row, which closes it — but
      // stating it HERE too is deliberate: the two ends of a retention policy
      // should agree visibly at the source rather than relying on a default
      // three layers down, and a future caller assembling its own record must
      // not silently reopen the gap. Pinned by a test that reads the field the
      // sweep filters on and asserts the writer sets that same field, so the
      // pair cannot drift apart again.
      createdAt: emailData.createdAt || new Date().toISOString()
    };

    return await databaseAdapter.create(this.MODEL_NAME, record);
  }

  /**
   * Get email record by ID
   * @param {string} id - Record ID
   * @returns {Object} Email tracking record
   */
  async getEmailRecord(id) {
    return await databaseAdapter.findById(this.MODEL_NAME, id);
  }

  /**
   * Get email record by message ID
   * @param {string} messageId - External message ID
   * @returns {Object} Email tracking record
   */
  async getEmailRecordByMessageId(messageId) {
    return await databaseAdapter.findOne(this.MODEL_NAME, { messageId });
  }

  /**
   * List email records with filtering and pagination
   * @param {Object} filter - Filter criteria
   * @returns {Object} Paginated results
   */
  async listEmailRecords(filter) {
    const query = {};

    if (filter.companyId) query.companyId = filter.companyId;
    if (filter.status) query.status = filter.status;
    if (filter.templateId) query.templateId = filter.templateId;
    if (filter.recipientEmail) query.recipientEmail = filter.recipientEmail.toLowerCase();

    if (filter.startDate || filter.endDate) {
      query.createdAt = {};
      if (filter.startDate) query.createdAt.$gte = new Date(filter.startDate);
      if (filter.endDate) query.createdAt.$lte = new Date(filter.endDate);
    }

    const limit = Math.max(parseInt(filter.limit) || 50, 1);
    const page = Math.max(parseInt(filter.page) || 1, 1);
    const skip = (page - 1) * limit;

    const records = await databaseAdapter.find(this.MODEL_NAME, query, {
      skip,
      limit,
      sort: { createdAt: -1 }
    });

    const total = await databaseAdapter.count(this.MODEL_NAME, query);

    return {
      records,
      total,
      page,
      limit,
      hasMore: skip + records.length < total
    };
  }

  /**
   * Update delivery status
   * @param {string} messageId - Message ID
   * @param {string} status - New status
   * @param {Object} additionalData - Additional data (bounce info, etc.)
   * @returns {Object} Updated record
   */
  async updateDeliveryStatus(messageId, status, additionalData = {}, caller = undefined) {
    const record = await databaseAdapter.findOne(this.MODEL_NAME, { messageId });
    // Issue #1925: this resolver had no company term, and it is reachable
    // independently of processWebhook — so a controller-side guard would have
    // left this second door open (#1130/#1702: a guard verified at the layer
    // that has it, while another path reaches the same surface).
    //
    // The cross-tenant case raises the SAME error as a missing record, so a
    // messageId belonging to another tenant is indistinguishable from one that
    // does not exist. Without that, this is an oracle for "has company B
    // emailed this person?", which is itself the disclosure independent of the
    // write.
    if (!record || !this._callerMayActOnRecord(record, caller)) {
      throw new Error(`Email record not found for messageId: ${messageId}`);
    }

    const update = { status };
    const now = new Date();

    switch (status) {
      case 'sent':
        update.sentAt = now;
        break;
      case 'delivered':
        update.deliveredAt = now;
        break;
      case 'bounced':
        update.bouncedAt = now;
        update.bounceType = additionalData.type || 'undetermined';
        update.bounceReason = additionalData.reason || null;
        update.bounceCode = additionalData.code || null;
        break;
      case 'failed':
        update.failedAt = now;
        update.failureReason = additionalData.reason || null;
        break;
      case 'spam':
        update.spamReportedAt = now;
        update.spamReason = additionalData.reason || null;
        break;
      case 'unsubscribed':
        update.unsubscribedAt = now;
        update.unsubscribeReason = additionalData.reason || null;
        break;
    }

    if (additionalData.providerMetadata) {
      update.providerMetadata = additionalData.providerMetadata;
    }

    return await databaseAdapter.findByIdAndUpdate(
      this.MODEL_NAME,
      this._trackingKey(record),
      update,
      { new: true }
    );
  }

  /**
   * Record email open event
   * @param {string} trackingId - Tracking ID
   * @param {Object} openData - Open event data
   * @returns {Object} Updated record
   */
  async recordOpen(trackingId, openData) {
    const record = await databaseAdapter.findById(this.MODEL_NAME, trackingId);
    if (!record) {
      // Try finding by trackingId field
      const foundRecord = await databaseAdapter.findOne(this.MODEL_NAME, { trackingId });
      if (!foundRecord) {
        throw new Error(`Email record not found for trackingId: ${trackingId}`);
      }
      return this._recordOpenInternal(foundRecord, openData);
    }
    return this._recordOpenInternal(record, openData);
  }

  async _recordOpenInternal(record, openData) {
    const now = new Date();
    const openEvent = {
      timestamp: openData.timestamp || now,
      ipAddress: openData.ipAddress || null,
      userAgent: openData.userAgent || null,
      location: openData.location || null
    };

    const update = {
      $push: { opens: openEvent },
      $inc: { openCount: 1 },
      lastOpenedAt: now
    };

    // Only set firstOpenedAt if this is the first open
    if (!record.firstOpenedAt) {
      update.firstOpenedAt = now;
    }

    // Update status to opened if not already clicked
    if (record.status !== 'clicked') {
      update.status = 'opened';
    }

    return await databaseAdapter.findByIdAndUpdate(
      this.MODEL_NAME,
      this._trackingKey(record),
      update,
      { new: true }
    );
  }

  /**
   * Record click event
   * @param {string} trackingId - Tracking ID
   * @param {Object} clickData - Click event data
   * @returns {Object} Updated record
   */
  async recordClick(trackingId, clickData) {
    const record = await databaseAdapter.findById(this.MODEL_NAME, trackingId);
    if (!record) {
      const foundRecord = await databaseAdapter.findOne(this.MODEL_NAME, { trackingId });
      if (!foundRecord) {
        throw new Error(`Email record not found for trackingId: ${trackingId}`);
      }
      return this._recordClickInternal(foundRecord, clickData);
    }
    return this._recordClickInternal(record, clickData);
  }

  async _recordClickInternal(record, clickData) {
    const now = new Date();
    const clickEvent = {
      timestamp: clickData.timestamp || now,
      url: clickData.url,
      ipAddress: clickData.ipAddress || null,
      userAgent: clickData.userAgent || null,
      location: clickData.location || null
    };

    const update = {
      $push: { clicks: clickEvent },
      $inc: { clickCount: 1 },
      status: 'clicked',
      lastClickedAt: now
    };

    // Only set firstClickedAt if this is the first click
    if (!record.firstClickedAt) {
      update.firstClickedAt = now;
    }

    // Add to unique URLs if not already present
    if (!record.uniqueUrlsClicked?.includes(clickData.url)) {
      update.$addToSet = { uniqueUrlsClicked: clickData.url };
    }

    return await databaseAdapter.findByIdAndUpdate(
      this.MODEL_NAME,
      this._trackingKey(record),
      update,
      { new: true }
    );
  }

  /**
   * Process webhook from email provider
   * @param {Object} payload - Webhook payload
   * @returns {Object} Processing result
   */
  async processWebhook(payload) {
    const { provider, event, messageId, callerCompanyId, callerRole } = payload;
    // Issue #1925: `callerCompanyId`/`callerRole` are the HTTP caller's own
    // identity, supplied by the controller from `req.user` — never from the
    // request body, which is what `messageId` and every other field here are.
    // Absent for internal callers; see _callerMayActOnRecord for why that is
    // deliberate rather than a hole.
    const caller = (callerCompanyId !== undefined || callerRole !== undefined)
      ? { companyId: callerCompanyId, role: callerRole }
      : undefined;

    // Find the email record
    const record = await databaseAdapter.findOne(this.MODEL_NAME, { messageId });
    // Issue #1925: this resolver had NO company term, and `messageId` is a
    // caller-supplied PROVIDER id (written from the request body at
    // `createEmailRecord`) rather than an internal row id — so a tenant
    // holding another tenant's value reached their row and every branch below
    // then wrote to it.
    //
    // The worst of those writes is the spam/unsubscribe suppression:
    // EmailSuppression rows carry no companyId (there is no model file, and no
    // write path stamps one), so the entry is PLATFORM-GLOBAL — one tenant
    // could permanently stop every tenant from emailing another tenant's
    // recipient. And #1348 reduced suppression REMOVAL to platform roles,
    // precisely because the table has no owner to compare against — which
    // means the forged entry was not recoverable by the victim's own admins.
    // Hardening one direction made the other direction's damage permanent.
    //
    // The `unsubscribe` branch is worse in kind: it writes reason
    // 'unsubscribed', indistinguishable from a genuine opt-out, which is the
    // record relied on for CAN-SPAM/GDPR. So it could fabricate evidence of
    // consent withdrawal, not merely deny mail.
    //
    // Refused with the SAME shape as a missing record, so a cross-tenant
    // messageId cannot be told apart from a nonexistent one — otherwise this
    // is an oracle for "has company B emailed this person?".
    if (!record || !this._callerMayActOnRecord(record, caller)) {
      return { processed: false, reason: 'Record not found' };
    }

    let status;
    let additionalData = {};

    switch (event) {
      case 'delivered':
      case 'delivery':
        status = 'delivered';
        break;
      case 'open':
      case 'opened':
        await this.recordOpen(this._trackingKey(record), {
          timestamp: payload.timestamp ? new Date(payload.timestamp * 1000) : new Date(),
          ipAddress: payload.ip,
          userAgent: payload.userAgent
        });
        return { processed: true, event: 'open' };
      case 'click':
      case 'clicked':
        await this.recordClick(this._trackingKey(record), {
          url: payload.url,
          timestamp: payload.timestamp ? new Date(payload.timestamp * 1000) : new Date(),
          ipAddress: payload.ip,
          userAgent: payload.userAgent
        });
        return { processed: true, event: 'click' };
      case 'bounce':
      case 'bounced':
        status = 'bounced';
        additionalData = {
          type: payload.bounceType || 'undetermined',
          reason: payload.reason || payload.bounceReason,
          code: payload.code || payload.bounceCode
        };
        // Handle bounce for list hygiene
        if (record.recipientEmail) {
          await this.handleBounce({
            email: record.recipientEmail,
            type: additionalData.type,
            reason: additionalData.reason
          });
        }
        break;
      case 'dropped':
      case 'failed':
        status = 'failed';
        additionalData = { reason: payload.reason };
        break;
      case 'spamreport':
      case 'spam':
      case 'complaint':
        status = 'spam';
        // Auto-suppress spam reporters
        if (record.recipientEmail) {
          await this.suppressEmail(record.recipientEmail, 'spam_report');
        }
        break;
      case 'unsubscribe':
      case 'unsubscribed':
        status = 'unsubscribed';
        if (record.recipientEmail) {
          await this.suppressEmail(record.recipientEmail, 'unsubscribe');
        }
        break;
      case 'deferred':
        status = 'deferred';
        break;
      default:
        return { processed: false, reason: `Unknown event: ${event}` };
    }

    await this.updateDeliveryStatus(messageId, status, additionalData);
    return { processed: true, event, status };
  }

  /**
   * Handle bounce for list hygiene
   * @param {Object} bounceData - Bounce information
   * @returns {Object} Result
   */
  async handleBounce(bounceData) {
    const { email, type, reason } = bounceData;

    if (type === 'hard') {
      // Hard bounce: immediately suppress
      return await this.suppressEmail(email, 'hard_bounce', reason);
    }

    // Soft bounce: track count and suppress if threshold exceeded
    let suppression = await databaseAdapter.findOne(this.SUPPRESSION_MODEL, { email: email.toLowerCase() });

    if (suppression) {
      // Issue #1889: this was `(suppression.softBounceCount || 0) + 1`. The
      // stored value comes back from ZeroDB as a STRING, so the read-modify-
      // write CONCATENATED and then persisted the result — the corruption
      // compounded one digit per bounce and never recovered:
      //
      //   bounce 1 -> stored 1        (created numerically below, correct)
      //   bounce 2 -> '1'  + 1 = '11'   >= 3  -> SUPPRESSED
      //   bounce 3 -> '11' + 1 = '111'  >= 3  -> SUPPRESSED
      //
      // So the threshold below (3) fired on bounce TWO. A soft bounce is by
      // definition transient — a full mailbox, a greylist, a server hiccup —
      // and the consequence was permanent: a real stakeholder or investor
      // silently dropped off cap-table notifications after two transient
      // failures. The stored count also read 11 where the truth was 2, and it
      // is the only evidence that exists for "how many times did we actually
      // fail to reach this address".
      //
      // This is the READ-MODIFY-WRITE member of the family, which is why it
      // matters more than the read-side sums fixed in #1772/#1800/#1811/#1859:
      // those recompute from scratch each request, so the error lives in one
      // response. This one persisted.
      const newCount = numericField(suppression.softBounceCount) + 1;
      const update = { softBounceCount: newCount, lastBounceAt: new Date() };

      if (newCount >= config.softBounceThreshold) {
        update.suppressed = true;
        update.suppressedAt = new Date();
        update.suppressionReason = 'soft_bounce_threshold';
      }

      return await databaseAdapter.findByIdAndUpdate(
        this.SUPPRESSION_MODEL,
        this._suppressionKey(suppression),
        update,
        { new: true }
      );
    }

    // Create new suppression record with soft bounce count
    return await databaseAdapter.create(this.SUPPRESSION_MODEL, {
      email: email.toLowerCase(),
      softBounceCount: 1,
      lastBounceAt: new Date(),
      suppressed: false
    });
  }

  /**
   * Suppress an email address
   * @param {string} email - Email to suppress
   * @param {string} reason - Suppression reason
   * @param {string} details - Additional details
   * @returns {Object} Suppression record
   */
  async suppressEmail(email, reason, details = null) {
    if (!email) {
      throw new Error('Email is required for suppression');
    }
    const existing = await databaseAdapter.findOne(this.SUPPRESSION_MODEL, { email: email.toLowerCase() });

    if (existing) {
      return await databaseAdapter.findByIdAndUpdate(
        this.SUPPRESSION_MODEL,
        this._suppressionKey(existing),
        {
          suppressed: true,
          suppressedAt: new Date(),
          suppressionReason: reason,
          suppressionDetails: details
        },
        { new: true }
      );
    }

    return await databaseAdapter.create(this.SUPPRESSION_MODEL, {
      email: email.toLowerCase(),
      suppressed: true,
      suppressedAt: new Date(),
      suppressionReason: reason,
      suppressionDetails: details
    });
  }

  /**
   * Check if email is suppressed
   * @param {string} email - Email to check
   * @returns {boolean} Whether email is suppressed
   */
  async isEmailSuppressed(email) {
    const suppression = await databaseAdapter.findOne(this.SUPPRESSION_MODEL, {
      email: email.toLowerCase(),
      suppressed: true
    });
    return !!suppression;
  }

  /**
   * Remove email from suppression list
   * @param {string} email - Email to unsuppress
   * @returns {Object} Result
   */
  async removeSuppression(email) {
    const suppression = await databaseAdapter.findOne(this.SUPPRESSION_MODEL, { email: email.toLowerCase() });
    if (!suppression) {
      return null;
    }

    await databaseAdapter.findByIdAndDelete(this.SUPPRESSION_MODEL, this._suppressionKey(suppression));
    return { removed: true, email };
  }

  /**
   * Get suppressed emails for a company
   * @param {string} companyId - Company ID
   * @returns {Array} Suppressed emails
   */
  async getSuppressedEmails(companyId) {
    // Get all bounced/spam emails for company and extract unique emails
    const emailRecords = await databaseAdapter.find(this.MODEL_NAME, {
      companyId,
      status: { $in: ['bounced', 'spam', 'unsubscribed'] }
    });

    const emails = [...new Set(emailRecords.map(r => r.recipientEmail))];

    // Get suppression details
    const suppressions = await databaseAdapter.find(this.SUPPRESSION_MODEL, {
      email: { $in: emails },
      suppressed: true
    });

    return suppressions;
  }

  /**
   * Get bounced emails for a company
   * @param {string} companyId - Company ID
   * @returns {Array} Bounced emails
   */
  async getBouncedEmails(companyId) {
    return await databaseAdapter.find(this.MODEL_NAME, {
      companyId,
      status: 'bounced'
    }, {
      sort: { bouncedAt: -1 }
    });
  }

  /**
   * Get email analytics
   * @param {string} companyId - Company ID
   * @param {Object} dateRange - Date range filter
   * @param {Object} options - Additional options
   * @returns {Object} Analytics data
   */
  async getAnalytics(companyId, dateRange = {}, options = {}) {
    const query = {};
    if (companyId) query.companyId = companyId;

    if (dateRange.startDate || dateRange.endDate) {
      query.createdAt = {};
      if (dateRange.startDate) query.createdAt.$gte = new Date(dateRange.startDate);
      if (dateRange.endDate) query.createdAt.$lte = new Date(dateRange.endDate);
    }

    const emails = await databaseAdapter.find(this.MODEL_NAME, query);

    const totalSent = emails.length;
    if (totalSent === 0) {
      return {
        totalSent: 0,
        deliveryRate: 0,
        openRate: 0,
        clickRate: 0,
        bounceRate: 0,
        spamRate: 0
      };
    }

    const delivered = emails.filter(e =>
      ['delivered', 'opened', 'clicked'].includes(e.status)
    ).length;
    const opened = emails.filter(e =>
      e.openCount > 0 || ['opened', 'clicked'].includes(e.status)
    ).length;
    const clicked = emails.filter(e => e.clickCount > 0 || e.status === 'clicked').length;
    const bounced = emails.filter(e => e.status === 'bounced').length;
    const spam = emails.filter(e => e.status === 'spam').length;

    const analytics = {
      totalSent,
      delivered,
      opened,
      clicked,
      bounced,
      spam,
      deliveryRate: Math.round((delivered / totalSent) * 100),
      openRate: Math.round((opened / totalSent) * 100),
      clickRate: Math.round((clicked / totalSent) * 100),
      bounceRate: Math.round((bounced / totalSent) * 100),
      spamRate: Math.round((spam / totalSent) * 100)
    };

    // Group by template if requested
    if (options.groupBy === 'template') {
      const byTemplate = {};
      emails.forEach(email => {
        const templateId = email.templateId || 'unknown';
        if (!byTemplate[templateId]) {
          byTemplate[templateId] = { sent: 0, opened: 0, clicked: 0 };
        }
        byTemplate[templateId].sent++;
        if (email.openCount > 0) byTemplate[templateId].opened++;
        if (email.clickCount > 0) byTemplate[templateId].clicked++;
      });

      // Calculate rates for each template
      Object.keys(byTemplate).forEach(templateId => {
        const t = byTemplate[templateId];
        t.openRate = t.sent > 0 ? Math.round((t.opened / t.sent) * 100) : 0;
        t.clickRate = t.sent > 0 ? Math.round((t.clicked / t.sent) * 100) : 0;
      });

      analytics.byTemplate = byTemplate;
    }

    return analytics;
  }

  /**
   * Get engagement report
   * @param {string} companyId - Company ID
   * @returns {Object} Engagement metrics
   */
  async getEngagementReport(companyId) {
    const emails = await databaseAdapter.find(this.MODEL_NAME, { companyId });

    // Aggregate by recipient
    const recipientEngagement = {};
    emails.forEach(email => {
      const recipient = email.recipientEmail;
      if (!recipientEngagement[recipient]) {
        recipientEngagement[recipient] = { opens: 0, clicks: 0, emails: 0 };
      }
      recipientEngagement[recipient].emails++;
      // Issue #1889: `+= email.openCount || 0` on ZeroDB strings. These two
      // feed `engagementRate = opens / emails` below, so any recipient with a
      // single nonzero open concatenated to a value far above the 0.5 cutoff
      // and landed in highlyEngaged — the three-bucket breakdown that is the
      // whole point of this report conveyed no information.
      recipientEngagement[recipient].opens += numericField(email.openCount);
      recipientEngagement[recipient].clicks += numericField(email.clickCount);
    });

    // Categorize engagement levels
    let highlyEngaged = 0;
    let moderatelyEngaged = 0;
    let notEngaged = 0;

    Object.values(recipientEngagement).forEach(r => {
      const engagementRate = r.emails > 0 ? (r.opens / r.emails) : 0;
      if (engagementRate >= 0.5) {
        highlyEngaged++;
      } else if (engagementRate > 0) {
        moderatelyEngaged++;
      } else {
        notEngaged++;
      }
    });

    // Issue #1889, measured with 3 rows at 3/2/5 opens and 1/0/2 clicks:
    //   totalOpens        '0325'   expected 10
    //   totalClicks       '0102'   expected 3
    //   averageOpenRate   108.33   expected 3.33
    // The division below COERCES, so this never threw and never rendered NaN —
    // it rendered a confident two-decimal number claiming 108 opens per email
    // sent. That is why it survived review: nothing looked broken.
    const totalOpens = emails.reduce((sum, e) => sum + numericField(e.openCount), 0);
    const totalClicks = emails.reduce((sum, e) => sum + numericField(e.clickCount), 0);

    return {
      highlyEngaged,
      moderatelyEngaged,
      notEngaged,
      totalRecipients: Object.keys(recipientEngagement).length,
      totalEmails: emails.length,
      totalOpens,
      totalClicks,
      averageOpenRate: emails.length > 0 ? Math.round((totalOpens / emails.length) * 100) / 100 : 0,
      averageClickRate: emails.length > 0 ? Math.round((totalClicks / emails.length) * 100) / 100 : 0
    };
  }

  /**
   * Generate tracking link for a URL
   * @param {string} trackingId - Tracking ID
   * @param {string} originalUrl - Original URL
   * @returns {string} Tracked URL
   */
  generateTrackingLink(trackingId, originalUrl) {
    const encodedUrl = encodeURIComponent(originalUrl);
    return `${config.baseUrl}/api/v1/email-tracking/click/${trackingId}?url=${encodedUrl}`;
  }

  /**
   * Generate pixel tracking URL
   * @param {string} trackingId - Tracking ID
   * @returns {string} Pixel URL
   */
  generatePixelUrl(trackingId) {
    return `${config.baseUrl}/api/v1/email-tracking/pixel/${trackingId}`;
  }

  /**
   * Generate unique tracking ID
   * @returns {string} Tracking ID
   */
  generateTrackingId() {
    return `track_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
  }

  /**
   * Verify webhook signature (provider-specific)
   * @param {string} provider - Email provider
   * @param {Object} headers - Request headers
   * @param {string} body - Raw request body
   * @returns {boolean} Whether signature is valid
   */
  verifyWebhookSignature(provider, headers, body) {
    // Implementation depends on provider
    switch (provider) {
      case 'sendgrid': {
        const publicKey = process.env.SENDGRID_WEBHOOK_PUBLIC_KEY;
        if (!publicKey) return true; // Skip verification if not configured

        const signature = headers['x-twilio-email-event-webhook-signature'];
        const timestamp = headers['x-twilio-email-event-webhook-timestamp'];
        if (!signature || !timestamp) return false;

        // Implement SendGrid signature verification
        // This is a simplified version - production should use proper ECDSA verification
        return true;
      }
      case 'mailgun': {
        const signingKey = process.env.MAILGUN_SIGNING_KEY;
        if (!signingKey) return true;

        // Implement Mailgun signature verification
        return true;
      }
      default:
        return true;
    }
  }

  /**
   * Clean up old tracking records
   * @param {number} retentionDays - Days to retain records
   * @returns {Object} Deletion result
   */
  async cleanupOldRecords(retentionDays = config.retentionDays) {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

    const primary = await databaseAdapter.delete(this.MODEL_NAME, {
      createdAt: { $lt: cutoffDate }
    });

    // Issue #1676 residual: rows written before #1676 carry only `queuedAt`,
    // and an absent `createdAt` satisfies no range bound, so the pass above can
    // never match them. Sweep them in a second pass. See the method below.
    const legacyCount = await this._sweepLegacyRowsByQueuedAt(cutoffDate);
    if (!primary || typeof primary !== 'object') return primary;
    if (legacyCount === 0) return primary;

    const primaryCount = Number(primary.deleted_count) || 0;
    return {
      ...primary,
      deleted_count: primaryCount + legacyCount,
      legacy_deleted_count: legacyCount
    };
  }

  /**
   * Issue #1676 residual: delete rows that have NO `createdAt` and a `queuedAt`
   * older than the cutoff.
   *
   * Why this is a separate pass and not one filter:
   *   - `$or` is implemented by neither the local nor the remote matcher
   *     (#2017), so `{ $or: [{ createdAt: … }, { queuedAt: … }] }` cannot be
   *     relied on.
   *   - `$exists` is implemented by neither either, so "createdAt is absent"
   *     cannot be put on the wire.
   *   - A plain `deleteRows({ queuedAt: { $lt } })` would also delete a CURRENT
   *     row whose `createdAt` is inside the window but whose `queuedAt` is old.
   *     For such a row `createdAt` is the authoritative retention field.
   *
   * So the pass READS `{ queuedAt: { $lt: cutoff } }`, then decides in JS. The
   * remote read path does not verify range operators (by design, #1823: reads
   * stay permissive), so the `queuedAt < cutoff` test is re-applied here rather
   * than trusted. Each row that qualifies is deleted by its `row_id` alone.
   *
   * Candidates are collected over every page BEFORE anything is deleted, so the
   * deletes cannot shift the offsets being paged over. The page count is
   * capped; anything past the cap is picked up by the next scheduled run.
   *
   * @param {Date} cutoffDate
   * @returns {Promise<number>} rows deleted
   */
  async _sweepLegacyRowsByQueuedAt(cutoffDate) {
    const PAGE_SIZE = 100;
    const MAX_PAGES = 50;
    const cutoffMs = cutoffDate.getTime();

    const hasNoCreatedAt = (row) => row.createdAt === undefined
      || row.createdAt === null || row.createdAt === '';
    const queuedBeforeCutoff = (row) => {
      if (row.queuedAt === undefined || row.queuedAt === null || row.queuedAt === '') return false;
      const ms = new Date(row.queuedAt).getTime();
      return Number.isFinite(ms) && ms < cutoffMs;
    };

    const candidates = new Map();
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await databaseAdapter.find(
        this.MODEL_NAME,
        { queuedAt: { $lt: cutoffDate } },
        { limit: PAGE_SIZE, skip: page * PAGE_SIZE }
      );
      if (!Array.isArray(rows) || rows.length === 0) break;

      for (const row of rows) {
        if (row && row.row_id && hasNoCreatedAt(row) && queuedBeforeCutoff(row)) {
          candidates.set(String(row.row_id), row);
        }
      }
      if (rows.length < PAGE_SIZE) break;
      if (page === MAX_PAGES - 1) {
        console.warn('[EmailTracking #1676] legacy retention sweep hit its page cap; '
          + 'remaining rows will be swept on the next run', { pages: MAX_PAGES });
      }
    }

    let deleted = 0;
    for (const rowId of candidates.keys()) {
      const result = await databaseAdapter.delete(this.MODEL_NAME, { row_id: rowId });
      deleted += Number(result && result.deleted_count) || 0;
    }
    return deleted;
  }
}

module.exports = new EmailTrackingService();
