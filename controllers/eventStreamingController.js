/**
 * Event Streaming Controller
 *
 * Handles HTTP requests for event streaming operations.
 * Issue #28: Implement event streaming for real-time updates
 */

const eventStreamingService = require('../services/eventStreamingService');
const {
  isPlatformRole,
  stripTenancyFields,
  // Issue #1764 (item 3): reads a user row's tenancy under all six #970
  // spellings, rather than a bare `user.companyId`.
  resourceCompanyId
} = require('../middleware/companyScope');
// Issue #1764 (item 3): recipient ids in `notifyUsers` are resolved to real
// user rows so their company can be checked. See scopeNotifyUsers below.
const User = require('../models/User');

/**
 * Issue #1121 — this controller had zero tenancy references in any handler,
 * and the route gate (routes/v1/eventStreamingRoutes.js) opens the read
 * endpoints to `founder`, `manager` and `service_provider` — ordinary paying
 * customers, not platform staff.
 *
 * The global `enforceCompanyScope` on /api/v1 does run here (/events is in no
 * skip list) but was not a mitigation: it only rewrites `req.query.companyId`
 * when that key is ALREADY present, and these handlers never read it. What it
 * does provide is `req.resolvedCompanyId`, which is what these helpers consume.
 *
 * Three-state contract, per #916:
 *   concrete id -> confine to that company
 *   undefined   -> deliberately platform-wide, super_admin only
 *   null        -> refuse
 */
const readScope = (req) => {
  if (isPlatformRole(req.user?.role)) return undefined;
  return req.resolvedCompanyId || req.user?.companyId || null;
};

/**
 * The write counterpart. A tenant's events are pinned to their own company so
 * they cannot forge audit history in another tenant's stream — a write-side
 * cross-tenant injection, which is worse than the read leak #1121 reports.
 *
 * All six #970 aliases are stripped from the caller-supplied payload first,
 * otherwise `company_id` or `ParentCompanyID` would survive into the stored
 * event and be picked up by the reader's alias resolution.
 */
/**
 * Issue #1673: the six-spelling list is NOT reimplemented here.
 *
 * This file carried its own `TENANCY_ALIASES` copy of `COMPANY_ID_ALIASES`.
 * It was correct — all six spellings, same order — but a local copy does not
 * inherit a correction to the shared list, and #970 is exactly that kind of
 * correction (it ADDED `ownerCompanyId` and `ParentCompanyID`). A seventh
 * spelling would leave this file enforcing six while reading as hardened.
 *
 * `stripTenancyFields` does the strip and the platform-role exemption
 * identically, and additionally carries #1627's nested-alias warning — which
 * this local version did not, so delegating is a small strengthening rather
 * than a pure refactor.
 *
 * It does NOT collapse entirely, and the difference is deliberate:
 * `stripTenancyFields` strips without re-stamping and without a no-scope
 * refusal. Both of those are this function's actual contract — an event
 * payload must carry the caller's company and must be REFUSED outright when
 * there is no company to attribute it to (#970: tenancy that cannot be
 * established is denied, never assumed). So those two steps stay here, on top
 * of the shared strip.
 *
 * `allowNested: true` because an event payload legitimately carries arbitrary
 * client data that may contain a nested `companyId` meaning something else —
 * a published event about company X, emitted by company Y. That is the
 * judgement #1627's warning asks a caller to record explicitly rather than
 * leave to a comment.
 */
const pinPayloadToCaller = (payload, req) => {
  if (isPlatformRole(req.user?.role)) {
    // A platform operator may attribute an event to a named company.
    return { ...(payload || {}) };
  }

  const clean = stripTenancyFields(payload || {}, req.user, { allowNested: true });

  const owner = req.resolvedCompanyId || req.user?.companyId || null;
  if (!owner) return null;

  clean.companyId = owner;
  return clean;
};

const SCOPE_REQUIRED = { success: false, error: 'Company scope is required to publish events' };

/**
 * Issue #1764 (item 3) — the OTHER caller-supplied id in this same request.
 *
 * `publishEvent` destructures four things from the body, and #1121 hardened
 * one. `pinPayloadToCaller` above is thorough about `payload`: it strips all
 * six #970 aliases, re-stamps the caller's company, and refuses outright when
 * there is no company to attribute to. `notifyUsers` sat in the same
 * destructure and reached `eventStreamingService.publishEvent` verbatim, where
 * services/eventStreamingService.js:147-148 loops it into
 * `websocketService.sendToUser` — a caller-chosen cross-tenant push list.
 *
 * This is the #1729 shape: a handler that proves one caller-supplied id while a
 * second id-shaped field in the same body is never looked at. The hardened one
 * is whatever the handler's main logic revolves around; the other rides along.
 *
 * ## Latent, not live — and the containment was measured, not assumed
 *
 * `websocketService` is never initialized (`grep -n websocketService app.js`
 * returns nothing), so `sendToUser` has no connected sockets and the push goes
 * nowhere today. `notifyUsers` is also NOT persisted: `logAuditEntry` writes
 * log_id/event_id/topic/actor_id/action/company_id/metadata and the payload
 * goes through `zerodbService.publishEvent` — the recipient list appears in
 * neither, so there is no stored trace and no second delivery channel. It fires
 * the day the WebSocket server is wired up, which is #1764's premise.
 *
 * Fixed now anyway because, unlike #1764's items 1/2, this needs no product
 * decision: filtering a recipient list to the caller's own company is correct
 * whether the feature ships or is deleted.
 *
 * ## Three choices worth naming
 *
 * **Foreign ids are DROPPED, not 400'd.** A publish whose recipient list
 * happens to contain one stale or foreign id must still deliver the event and
 * notify the legitimate recipients. Refusing the whole request would turn a
 * notification-scoping fix into an availability bug, which is the regression
 * #1007/#1688 are this repo's precedents for — and it would also make the
 * endpoint an oracle for "does this userId exist at another company?", since
 * the caller could distinguish foreign from nonexistent by whether it 400s.
 * Dropping is silent to the caller for the same anti-enumeration reason.
 *
 * **An unresolvable id is dropped too.** Per #970, tenancy that cannot be
 * established under any known field is denied, never assumed. A userId with no
 * matching user row is exactly that case.
 *
 * **A platform role may notify across companies** and keeps the list as given,
 * matching `pinPayloadToCaller`'s own platform branch directly above and
 * #1007's rule. Note `admin` is company-scoped here, not platform-wide — only
 * `super_admin` is — which `isPlatformRole` already encodes; this does not
 * reimplement the role set.
 *
 * Resolution uses the `findByUserId || findById` pair the rest of the repo uses
 * (settingsController.js:198, mercuryWebhookController.js:51), and tenancy is
 * read via `resourceCompanyId` so all six #970 spellings count. Lookups are
 * per-id `findOne`s, not a table walk — deliberately unlike
 * `assertInvestorInCompany`, whose 10,000-row scan is #1752.
 */
const scopeNotifyUsers = async (notifyUsers, req) => {
  if (!Array.isArray(notifyUsers) || notifyUsers.length === 0) return notifyUsers;

  // A platform operator may deliberately notify across companies.
  if (isPlatformRole(req.user?.role)) return notifyUsers;

  const owner = req.resolvedCompanyId || req.user?.companyId || null;
  // No company to scope against: notify nobody rather than everybody. The
  // publish itself is already refused by pinPayloadToCaller in this case, so
  // this is belt-and-braces against a future caller that skips that check.
  if (!owner) return [];

  const allowed = [];
  for (const userId of notifyUsers) {
    if (!userId) continue;
    // Never deny on a lookup failure by letting the id through — a throwing
    // User model must drop the recipient, not fan out to them.
    const user = await resolveUser(userId);
    const userCompany = resourceCompanyId(user);
    if (userCompany && String(userCompany) === String(owner)) allowed.push(userId);
  }
  return allowed;
};

/** `findByUserId` then `findById`, both throw-safe. Returns null when unresolvable. */
const resolveUser = async (userId) => {
  const byUserId = typeof User.findByUserId === 'function'
    ? await Promise.resolve(User.findByUserId(userId)).catch(() => null)
    : null;
  if (byUserId) return byUserId;

  // `findById` is ZeroDBModel's id resolver (#1353) — tried second so a raw
  // row_id-addressed recipient still resolves rather than being silently
  // dropped as "nonexistent", which would be an availability bug wearing a
  // security fix's clothes.
  if (typeof User.findById !== 'function') return null;
  return Promise.resolve(User.findById(userId)).catch(() => null);
};

exports.publishEvent = async (req, res) => {
  try {
    const { topic, payload, metadata, notifyUsers } = req.body;

    if (!topic) return res.status(400).json({ success: false, error: 'topic is required' });
    if (!payload) return res.status(400).json({ success: false, error: 'payload is required' });

    const scopedPayload = pinPayloadToCaller(payload, req);
    if (!scopedPayload) return res.status(403).json(SCOPE_REQUIRED);

    // Issue #1764 (item 3): scoped BEFORE the service call, not inside it. The
    // service is also called directly by documentController and
    // triggerEngineService, which supply their own attribution — the same
    // division of responsibility #1121 chose for `payload`.
    const scopedNotifyUsers = await scopeNotifyUsers(notifyUsers, req);

    const eventMetadata = { ...metadata, actorId: req.user?.userId || 'anonymous', source: 'api' };
    const result = await eventStreamingService.publishEvent({
      topic, payload: scopedPayload, metadata: eventMetadata, notifyUsers: scopedNotifyUsers
    });

    res.status(201).json({ success: true, data: result });
  } catch (error) {
    console.error('Error publishing event:', error);
    if (error.message.includes('Invalid event')) return res.status(400).json({ success: false, error: error.message });
    res.status(500).json({ success: false, error: 'Failed to publish event', message: error.message });
  }
};

exports.getEvents = async (req, res) => {
  try {
    const { topic, startDate, endDate, limit = 100, offset = 0 } = req.query;
    let payloadFilter = {};
    if (req.query.filter) {
      try { payloadFilter = JSON.parse(req.query.filter); }
      catch (e) { return res.status(400).json({ success: false, error: 'Invalid filter format. Must be valid JSON.' }); }
    }

    const events = await eventStreamingService.filterEvents({ topic, startDate, endDate, payloadFilter, limit: parseInt(limit, 10), offset: parseInt(offset, 10), companyId: readScope(req) });
    res.status(200).json({ success: true, data: events, pagination: { limit: parseInt(limit, 10), offset: parseInt(offset, 10), count: events.length } });
  } catch (error) {
    console.error('Error getting events:', error);
    res.status(500).json({ success: false, error: 'Failed to get events', message: error.message });
  }
};

exports.publishUserEvent = async (req, res) => {
  try {
    const { action, userData } = req.body;
    if (!action) return res.status(400).json({ success: false, error: 'action is required' });
    if (!userData) return res.status(400).json({ success: false, error: 'userData is required' });

    const scopedData = pinPayloadToCaller(userData, req);
    if (!scopedData) return res.status(403).json(SCOPE_REQUIRED);

    const result = await eventStreamingService.publishUserEvent(action, scopedData);
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    console.error('Error publishing user event:', error);
    if (error.message.includes('Invalid user action')) return res.status(400).json({ success: false, error: error.message });
    res.status(500).json({ success: false, error: 'Failed to publish user event', message: error.message });
  }
};

exports.publishCompanyEvent = async (req, res) => {
  try {
    const { action, companyData } = req.body;
    if (!action) return res.status(400).json({ success: false, error: 'action is required' });
    if (!companyData) return res.status(400).json({ success: false, error: 'companyData is required' });

    const scopedData = pinPayloadToCaller(companyData, req);
    if (!scopedData) return res.status(403).json(SCOPE_REQUIRED);

    const result = await eventStreamingService.publishCompanyEvent(action, scopedData);
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    console.error('Error publishing company event:', error);
    if (error.message.includes('Invalid company action')) return res.status(400).json({ success: false, error: error.message });
    res.status(500).json({ success: false, error: 'Failed to publish company event', message: error.message });
  }
};

exports.publishTransactionEvent = async (req, res) => {
  try {
    const { action, transactionData } = req.body;
    if (!action) return res.status(400).json({ success: false, error: 'action is required' });
    if (!transactionData) return res.status(400).json({ success: false, error: 'transactionData is required' });

    const scopedData = pinPayloadToCaller(transactionData, req);
    if (!scopedData) return res.status(403).json(SCOPE_REQUIRED);

    const result = await eventStreamingService.publishTransactionEvent(action, scopedData);
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    console.error('Error publishing transaction event:', error);
    if (error.message.includes('Invalid transaction action')) return res.status(400).json({ success: false, error: error.message });
    res.status(500).json({ success: false, error: 'Failed to publish transaction event', message: error.message });
  }
};

exports.publishDocumentEvent = async (req, res) => {
  try {
    const { action, documentData } = req.body;
    if (!action) return res.status(400).json({ success: false, error: 'action is required' });
    if (!documentData) return res.status(400).json({ success: false, error: 'documentData is required' });

    const scopedData = pinPayloadToCaller(documentData, req);
    if (!scopedData) return res.status(403).json(SCOPE_REQUIRED);

    const result = await eventStreamingService.publishDocumentEvent(action, scopedData);
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    console.error('Error publishing document event:', error);
    if (error.message.includes('Invalid document action')) return res.status(400).json({ success: false, error: error.message });
    res.status(500).json({ success: false, error: 'Failed to publish document event', message: error.message });
  }
};

exports.createSubscription = async (req, res) => {
  try {
    const { topics, filters } = req.body;
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });
    if (!topics || !Array.isArray(topics)) return res.status(400).json({ success: false, error: 'topics must be an array' });

    const result = await eventStreamingService.createSubscription({ topics, filters, userId });
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    console.error('Error creating subscription:', error);
    if (error.message.includes('Invalid topic') || error.message.includes('required')) return res.status(400).json({ success: false, error: error.message });
    res.status(500).json({ success: false, error: 'Failed to create subscription', message: error.message });
  }
};

exports.getSubscriptions = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });

    const subscriptions = await eventStreamingService.getSubscriptions(userId);
    res.status(200).json({ success: true, data: subscriptions });
  } catch (error) {
    console.error('Error getting subscriptions:', error);
    res.status(500).json({ success: false, error: 'Failed to get subscriptions', message: error.message });
  }
};

exports.deleteSubscription = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });

    await eventStreamingService.deleteSubscription(id, userId);
    res.status(200).json({ success: true, message: 'Subscription deleted successfully' });
  } catch (error) {
    console.error('Error deleting subscription:', error);
    if (error.message === 'Subscription not found') return res.status(404).json({ success: false, error: error.message });
    res.status(500).json({ success: false, error: 'Failed to delete subscription', message: error.message });
  }
};

exports.registerWebhook = async (req, res) => {
  try {
    const { url, topics, secret } = req.body;
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });
    if (!url) return res.status(400).json({ success: false, error: 'url is required' });
    if (!topics || !Array.isArray(topics)) return res.status(400).json({ success: false, error: 'topics must be an array' });

    const result = await eventStreamingService.registerWebhook({ url, topics, secret, userId });
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    console.error('Error registering webhook:', error);
    if (error.message.includes('Invalid') || error.message.includes('HTTPS')) return res.status(400).json({ success: false, error: error.message });
    res.status(500).json({ success: false, error: 'Failed to register webhook', message: error.message });
  }
};

exports.getWebhooks = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });

    const webhooks = await eventStreamingService.getWebhooks(userId);
    res.status(200).json({ success: true, data: webhooks });
  } catch (error) {
    console.error('Error getting webhooks:', error);
    res.status(500).json({ success: false, error: 'Failed to get webhooks', message: error.message });
  }
};

exports.deleteWebhook = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ success: false, error: 'Authentication required' });

    await eventStreamingService.deleteWebhook(id, userId);
    res.status(200).json({ success: true, message: 'Webhook deleted successfully' });
  } catch (error) {
    console.error('Error deleting webhook:', error);
    if (error.message === 'Webhook not found') return res.status(404).json({ success: false, error: error.message });
    res.status(500).json({ success: false, error: 'Failed to delete webhook', message: error.message });
  }
};

exports.getAuditLog = async (req, res) => {
  try {
    const { actorId, topic, startDate, endDate, limit = 100, offset = 0 } = req.query;
    const auditLog = await eventStreamingService.getAuditLog({ actorId, topic, startDate, endDate, limit: parseInt(limit, 10), offset: parseInt(offset, 10), companyId: readScope(req) });
    res.status(200).json({ success: true, data: auditLog, pagination: { limit: parseInt(limit, 10), offset: parseInt(offset, 10), count: auditLog.length } });
  } catch (error) {
    console.error('Error getting audit log:', error);
    res.status(500).json({ success: false, error: 'Failed to get audit log', message: error.message });
  }
};

exports.getEventStats = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const stats = await eventStreamingService.getEventStats({ startDate, endDate, companyId: readScope(req) });
    res.status(200).json({ success: true, data: stats });
  } catch (error) {
    console.error('Error getting event stats:', error);
    res.status(500).json({ success: false, error: 'Failed to get event statistics', message: error.message });
  }
};

exports.getTopics = async (req, res) => {
  try {
    const topics = Object.entries(eventStreamingService.topics).map(([key, value]) => ({ key, topic: value, description: `Event topic for ${value.replace('.', ' ')}` }));
    res.status(200).json({ success: true, data: topics });
  } catch (error) {
    console.error('Error getting topics:', error);
    res.status(500).json({ success: false, error: 'Failed to get topics', message: error.message });
  }
};
