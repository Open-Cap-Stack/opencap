/**
 * EmailTracking Controller
 *
 * Issue #87: Implement Email Delivery Tracking
 *
 * Controller for email tracking API endpoints including:
 * - CRUD operations for email tracking records
 * - Pixel and click tracking endpoints
 * - Webhook handlers for email providers
 * - Analytics and reporting endpoints
 * - Suppression list management
 */

const emailTrackingService = require('../services/emailTrackingService');


// Issues #988 / #989: companyId arrived from the client and was never compared
// against req.user.companyId. The route gate only proves the caller holds a
// privileged role at SOME company. resolveTargetCompanyId honours an override
// only for admin/super_admin; everyone else is pinned to their JWT company,
// and a non-admin with no resolvable company gets nothing rather than
// everything (the #834 falsy-fallback shape).
const { resolveTargetCompanyId,
  // Issue #1078: the DECISION without the response. Both by-ID handlers must
  // answer 404 rather than 403 (see scopedRecordOr404 below), so
  // assertCompanyOwnership's 403 is the wrong wrapper — this is the export #984
  // split out for exactly that case, rather than another inline copy of the
  // comparison. It already encodes #970's deny-on-indeterminable rule, which
  // matters here because models/EmailTracking.js declares
  // `companyId: { type: 'string', default: null }`, so an untenanted row is
  // genuinely producible rather than hypothetical.
  isCompanyScopeSatisfied,
  // Issue #1182: strips every tenancy ALIAS, not just `companyId`. An inline
  // `delete` would leave `ownerCompanyId`/`ParentCompanyID` writable, and those
  // win the precedence order in requestedCompanyId.
  stripTenancyFields,
  PLATFORM_ROLES,
  // Issue #1348: the shared casing-normalising predicate, preferred over a
  // bare PLATFORM_ROLES.has(). Roles read from a DB user record do not
  // guarantee casing (#1252), and on removeSuppression a casing miss would
  // lock a real operator out of the ONLY path that can edit the shared
  // suppression list — failing closed in a direction that breaks deliverability
  // recovery.
  isPlatformRole,
} = require('../middleware/companyScope');
// Issue #1007/#1008: this file used to define its own
// `SCOPE_ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const SCOPE_ADMIN_ROLES = PLATFORM_ROLES;
const isScopeAdmin = (req) =>
  SCOPE_ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Issue #1078: prove the caller's company owns a fetched tracking record, and
 * answer 404 — never 403 — when it does not.
 *
 * Why 404: anti-enumeration. Both lookup keys reaching these handlers are
 * guessable to some degree, and `/message/:messageId` uses the PROVIDER's
 * message id, which appears in email headers — so anyone who has ever received
 * a message from a tenant holds a valid lookup key for that tenant's record. A
 * distinguishable 403 would confirm which ids name real records somewhere on
 * the platform, so absent and not-yours are deliberately indistinguishable.
 *
 * What was leaking: an EmailTracking row is recipient address, sender, subject,
 * template id, send/delivery timestamps and open/click counts — the record of
 * who a company has been emailing and whether they engaged.
 *
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @param {Object|null} record - The fetched tracking record
 * @returns {boolean} true when the handler may return the record
 */
const scopedRecordOr404 = (req, res, record) => {
  if (!record || !isCompanyScopeSatisfied(record, req.user)) {
    res.status(404).json({ error: 'Email tracking record not found' });
    return false;
  }
  return true;
};

// Transparent 1x1 GIF pixel for open tracking
const TRACKING_PIXEL = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
);

/**
 * Create a new email tracking record
 * POST /api/v1/email-tracking
 */
exports.createEmailTracking = async (req, res) => {
  try {
    // Issue #1078 (not named in the issue, same file): this passed req.body
    // straight through, and emailTrackingService.createEmailRecord reads
    // companyId off that payload — so a caller could declare the owner and
    // mint a tracking row into another tenant's records. Birth-time assignment
    // is the hardest of these to spot afterwards, because the row then looks
    // legitimately owned (the #1021/#1102/#1140/#1145/#1161 class).
    //
    // Refusing a scopeless caller is the write-side counterpart of the #970
    // deny above: an untenanted row is precisely what the by-ID handlers now
    // have to refuse on read, so creating one is the same leak inverted.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    const record = await emailTrackingService.createEmailRecord({
      ...stripTenancyFields(req.body, req.user),
      companyId: scopedCompanyId,
    });
    res.status(201).json(record);
  } catch (error) {
    console.error('Error creating email tracking record:', error);
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get email tracking record by ID
 * GET /api/v1/email-tracking/:id
 */
exports.getEmailTracking = async (req, res) => {
  try {
    // Issue #1078: #988/#989 fixed listEmailTracking in this file and stopped
    // at the function boundary; #1029, #1028 and #1150 each did the same for
    // their own handler. This one was never covered by any of them — there was
    // nothing at all between the route param and the service call.
    const record = await emailTrackingService.getEmailRecord(req.params.id);
    if (!scopedRecordOr404(req, res, record)) return;

    res.status(200).json(record);
  } catch (error) {
    console.error('Error fetching email tracking record:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get email tracking record by message ID
 * GET /api/v1/email-tracking/message/:messageId
 */
exports.getEmailTrackingByMessageId = async (req, res) => {
  try {
    // Issue #1078: the same gap as getEmailTracking, and the more exposed of
    // the two — messageId is the provider's id, visible in email headers, so
    // the lookup key is not even opaque.
    const record = await emailTrackingService.getEmailRecordByMessageId(req.params.messageId);
    if (!scopedRecordOr404(req, res, record)) return;

    res.status(200).json(record);
  } catch (error) {
    console.error('Error fetching email tracking by message ID:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * List email tracking records with filtering
 * GET /api/v1/email-tracking
 */
exports.listEmailTracking = async (req, res) => {
  try {
    // Issues #988/#989: pin the company server-side.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId && !isScopeAdmin(req)) {
      return res.status(200).json({ records: [], total: 0, page: 1, limit: 0 });
    }

    const filter = {
      companyId: scopedCompanyId,
      status: req.query.status,
      templateId: req.query.templateId,
      recipientEmail: req.query.recipientEmail,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
      page: req.query.page,
      limit: req.query.limit
    };

    const result = await emailTrackingService.listEmailRecords(filter);
    res.status(200).json(result);
  } catch (error) {
    console.error('Error listing email tracking records:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Handle pixel tracking (open tracking)
 * GET /api/v1/email-tracking/pixel/:trackingId
 */
exports.handlePixelTracking = async (req, res) => {
  // Always return the pixel, even if tracking fails
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  try {
    const { trackingId } = req.params;
    const openData = {
      ipAddress: req.ip || req.connection?.remoteAddress,
      userAgent: req.get('User-Agent'),
      timestamp: new Date()
    };

    // Record open asynchronously (don't wait)
    emailTrackingService.recordOpen(trackingId, openData)
      .catch(err => console.error('Error recording email open:', err));

  } catch (error) {
    console.error('Error in pixel tracking:', error);
  }

  // Always return pixel
  res.status(200).send(TRACKING_PIXEL);
};

/**
 * Handle click tracking
 * GET /api/v1/email-tracking/click/:trackingId
 */
exports.handleClickTracking = async (req, res) => {
  const { trackingId } = req.params;
  const { url } = req.query;

  if (!url) {
    return res.status(400).json({ error: 'URL parameter is required' });
  }

  try {
    const clickData = {
      url: decodeURIComponent(url),
      ipAddress: req.ip || req.connection?.remoteAddress,
      userAgent: req.get('User-Agent'),
      timestamp: new Date()
    };

    // Record click asynchronously
    emailTrackingService.recordClick(trackingId, clickData)
      .catch(err => console.error('Error recording email click:', err));

  } catch (error) {
    console.error('Error in click tracking:', error);
  }

  // Always redirect to original URL
  res.redirect(302, decodeURIComponent(url));
};

/**
 * Handle webhooks from email providers
 * POST /api/v1/email-tracking/webhook/:provider
 */
exports.handleWebhook = async (req, res) => {
  const { provider } = req.params;
  const supportedProviders = ['sendgrid', 'mailgun', 'ses', 'postmark', 'sparkpost'];

  if (!supportedProviders.includes(provider)) {
    return res.status(400).json({ error: `Unsupported provider: ${provider}` });
  }

  try {
    // Parse webhook payload based on provider
    const events = parseWebhookPayload(provider, req.body);

    // Process each event
    //
    // Issue #1925: processWebhook resolved a tracking row by this payload's
    // `messageId` with NO company term and then wrote to it. `messageId` is
    // the PROVIDER's external id, written from the request body at
    // createEmailRecord — not an internal row id — so a tenant holding another
    // tenant's value reached their record, and every branch wrote: a
    // platform-global email suppression (and #1348 made removal operator-only,
    // so the victim's own admins could not undo it), a caller-chosen
    // bounceType, forged opens/clicks on their analytics, or an arbitrary
    // status transition.
    //
    // The caller's identity is appended AFTER the spread, and that order is
    // load-bearing: `event` comes from `req.body`, so a payload carrying its
    // own `callerCompanyId` would otherwise overwrite the real one and reopen
    // the bug this closes — the #1126/#1182 shape where a caller declares the
    // owner. (parseWebhookPayload builds fresh objects with a fixed key set,
    // so injection is not reachable today; the ordering is what keeps that
    // true if a provider branch is ever changed to pass a payload through.)
    const results = await Promise.all(
      events.map(event => emailTrackingService.processWebhook({
        provider,
        ...event,
        callerCompanyId: req.user?.companyId ?? null,
        callerRole: req.user?.role ?? null,
      }))
    );

    res.status(200).json({
      success: true,
      processed: results.filter(r => r.processed).length,
      total: results.length
    });
  } catch (error) {
    console.error(`Error processing ${provider} webhook:`, error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get email analytics
 * GET /api/v1/email-tracking/analytics
 */
exports.getAnalytics = async (req, res) => {
  try {
    const { startDate, endDate, groupBy } = req.query;

    // Issue #1029: companyId came raw from the query and reached a service that
    // builds `if (companyId) query.companyId = companyId` — so supplying
    // another tenant's id read their analytics, and OMITTING the parameter read
    // every tenant's. My #988 fix guarded listEmailTracking in this file and
    // missed this handler, which is the same class one function away.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId && !isScopeAdmin(req)) {
      return res.status(200).json({});
    }

    const dateRange = {};
    if (startDate) dateRange.startDate = startDate;
    if (endDate) dateRange.endDate = endDate;

    const options = {};
    if (groupBy) options.groupBy = groupBy;

    const analytics = await emailTrackingService.getAnalytics(companyId, dateRange, options);
    res.status(200).json(analytics);
  } catch (error) {
    console.error('Error fetching email analytics:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get engagement report
 * GET /api/v1/email-tracking/engagement
 */
exports.getEngagementReport = async (req, res) => {
  try {
    // Issue #1028: the sibling of getAnalytics above, missed by #1030's fix the
    // same way getAnalytics was missed by #988 — one function away.
    //
    // This one fails differently and is worth spelling out, because the service
    // has no `if (companyId)` guard to notice. getEngagementReport passes
    // `{ companyId }` straight to databaseAdapter.find
    // (emailTrackingService.js:595), so an undefined value is SERIALISED AWAY:
    // JSON.stringify({ companyId: undefined }) === '{}'. The query reaching
    // ZeroDB has no filter at all and matches every tenant's rows — so
    // omitting ?companyId returned per-recipient open and click counts across
    // the whole platform.
    //
    // Same three-state handling as getAnalytics: non-admins pinned to their own
    // company, admins may go platform-wide deliberately, and a scopeless
    // non-admin gets nothing rather than everything.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId && !isScopeAdmin(req)) {
      return res.status(200).json({});
    }

    const report = await emailTrackingService.getEngagementReport(companyId);
    res.status(200).json(report);
  } catch (error) {
    console.error('Error fetching engagement report:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get bounced emails
 * GET /api/v1/email-tracking/bounced
 */
exports.getBouncedEmails = async (req, res) => {
  try {
    // Issue #1150: this read `req.query.companyId` with no comparison to the
    // caller's own company and no fallback. Two failures in one line:
    //
    //   1. a named companyId was honoured outright, so any of the five roles
    //      the route admits could read another company's bounces;
    //   2. OMITTING it was worse — the service builds
    //      `{ companyId, status: 'bounced' }`, and an undefined value
    //      serialises away (#1033), leaving an unconstrained query across
    //      every tenant.
    //
    // Bounced and suppressed lists are recipient email addresses, so this
    // leaked who each company has been contacting.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }
    const bounced = await emailTrackingService.getBouncedEmails(companyId);
    res.status(200).json(bounced);
  } catch (error) {
    console.error('Error fetching bounced emails:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get suppressed emails
 * GET /api/v1/email-tracking/suppressed
 */
exports.getSuppressedEmails = async (req, res) => {
  try {
    // Issue #1150: same pair of failures as getBouncedEmails above.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }
    const suppressed = await emailTrackingService.getSuppressedEmails(companyId);
    res.status(200).json(suppressed);
  } catch (error) {
    console.error('Error fetching suppressed emails:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Check if email is suppressed
 * GET /api/v1/email-tracking/suppression/:email
 */
exports.checkEmailSuppression = async (req, res) => {
  try {
    const { email } = req.params;
    const suppressed = await emailTrackingService.isEmailSuppressed(email);
    res.status(200).json({ email, suppressed });
  } catch (error) {
    console.error('Error checking email suppression:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Remove email from suppression list
 * DELETE /api/v1/email-tracking/suppression/:email
 */
exports.removeSuppression = async (req, res) => {
  try {
    // Issue #1348: this had no scope check of any kind, and the route admits
    // founder, manager and service_provider alongside the platform role — so
    // any caller at any company could un-suppress any address on the platform.
    //
    // The suppression list is deliberately GLOBAL: EmailSuppression rows carry
    // no companyId, and that is correct, since a hard-bounced or
    // spam-reporting address should not be re-emailed by anyone here. But that
    // is precisely why REMOVAL has to be privileged — there is no owner to
    // compare a caller against, so "scope it to the tenant" is not available
    // as a fix, and global-by-design makes the write more consequential rather
    // than less.
    //
    // Two cross-tenant consequences, both real:
    //   - Un-suppressing an address another tenant hard-bounced returns it to
    //     the send pool. Repeated sends to known-bad addresses damage the
    //     SHARED sending domain's reputation, so one tenant imposes the cost
    //     on every tenant and on the platform's IP.
    //   - processWebhook auto-suppresses on `unsubscribe` and `spam_report`,
    //     so that row IS the enforcement of a recipient's opt-out. Deleting it
    //     re-enables mail to someone who explicitly opted out — a CAN-SPAM /
    //     GDPR exposure, not just a hygiene regression.
    //
    // Platform-role-only is option 1 of the two #1348 sets out, and it matches
    // the data model as it stands. Option 2 — give EmailSuppression an owner
    // and scope removal to it — is the better end state IF tenant-managed
    // suppression is a requirement, but it is a schema change plus a backfill
    // AND it must keep the platform-global entries (hard bounces, spam
    // reports) un-removable by tenants, or it reinstates the deliverability
    // half of this bug. That is a product decision and is deliberately not
    // made here; #1348 stays the record for it.
    //
    // The check precedes the service call so the existing 404 for an unlisted
    // address cannot survive as a way for a non-operator to probe whether a
    // given address is suppressed.
    if (!isPlatformRole(req.user?.role)) {
      return res.status(403).json({
        error: 'Removing an email suppression requires a platform role',
        details:
          'The suppression list is platform-global and has no per-company ' +
          'owner, so it is edited by operators only (issue #1348). Removing ' +
          'an entry can re-enable mail to an address that hard-bounced or ' +
          'opted out, which affects every tenant on the shared sending domain.',
      });
    }

    const { email } = req.params;
    const result = await emailTrackingService.removeSuppression(email);

    if (!result) {
      return res.status(404).json({ error: 'Email not found in suppression list' });
    }

    res.status(200).json(result);
  } catch (error) {
    console.error('Error removing email suppression:', error);
    res.status(500).json({ error: error.message });
  }
};

/**
 * Parse webhook payload based on provider
 * @param {string} provider - Email provider
 * @param {Object} payload - Raw webhook payload
 * @returns {Array} Normalized events
 */
function parseWebhookPayload(provider, payload) {
  switch (provider) {
    case 'sendgrid':
      // SendGrid sends an array of events
      return (Array.isArray(payload) ? payload : [payload]).map(event => ({
        event: event.event,
        messageId: event.sg_message_id?.split('.')[0] || event.sg_message_id,
        timestamp: event.timestamp,
        ip: event.ip,
        userAgent: event.useragent,
        url: event.url,
        bounceType: event.type === 'bounce' ? (event.bounce_classification?.includes('Invalid') ? 'hard' : 'soft') : null,
        reason: event.reason
      }));

    case 'mailgun':
      // Mailgun sends event-data object
      const eventData = payload['event-data'] || payload;
      return [{
        event: eventData.event,
        messageId: eventData.message?.headers?.['message-id'],
        timestamp: Math.floor(eventData.timestamp),
        ip: eventData['client-info']?.['client-ip'],
        userAgent: eventData['client-info']?.['user-agent'],
        url: eventData.url,
        bounceType: eventData.severity === 'permanent' ? 'hard' : 'soft',
        reason: eventData['delivery-status']?.description
      }];

    case 'ses':
      // AWS SES notification format
      const notification = payload.Type === 'Notification' ? JSON.parse(payload.Message) : payload;
      const eventType = notification.notificationType || notification.eventType;
      return [{
        event: eventType?.toLowerCase(),
        messageId: notification.mail?.messageId,
        timestamp: new Date(notification.mail?.timestamp).getTime() / 1000,
        bounceType: notification.bounce?.bounceType === 'Permanent' ? 'hard' : 'soft',
        reason: notification.bounce?.bouncedRecipients?.[0]?.diagnosticCode
      }];

    case 'postmark':
      return [{
        event: payload.RecordType?.toLowerCase(),
        messageId: payload.MessageID,
        timestamp: new Date(payload.DeliveredAt || payload.BouncedAt).getTime() / 1000,
        bounceType: payload.Type === 'HardBounce' ? 'hard' : 'soft',
        reason: payload.Description
      }];

    case 'sparkpost':
      return (payload.results || [payload]).map(result => ({
        event: result.type,
        messageId: result.transmission_id,
        timestamp: new Date(result.timestamp).getTime() / 1000,
        bounceType: result.bounce_class >= 10 && result.bounce_class <= 29 ? 'hard' : 'soft',
        reason: result.reason
      }));

    default:
      return [payload];
  }
}
