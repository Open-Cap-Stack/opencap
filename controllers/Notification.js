/**
 * Notification Controller
 * Issue #20: Migrate to ZeroDB via DatabaseAdapter
 * Issue #124: Add Activity and Notification Filtering by Company
 *
 * Handles CRUD operations for notifications using DatabaseAdapter.
 * Supports filtering by companyId, type, unread status with pagination.
 */
const databaseAdapter = require('../services/databaseAdapter');
const { parsePagination } = require('../middleware/pagination');
const {
  isCompanyScopeSatisfied,
  isPlatformRole,
  resolveTargetCompanyId,
  ADMIN_ROLES
} = require('../middleware/companyScope');

/**
 * Build query filter from request query parameters
 *
 * Issue #875: a falsy companyId used to mean "apply no company filter", so a
 * caller with no company produced an unconstrained {} filter and received other
 * tenants' notifications (live repro: a scopeless account received an
 * ainative-studio-team row). Same shape as #845/#846/#848/#850.
 *
 * It now means "match nothing". The `companyId` query param is also no longer
 * honoured for non-admins — otherwise any caller could read another tenant's
 * notifications simply by passing its id.
 *
 * @param {Object} query - Request query parameters
 * @param {Object} user - Authenticated user
 * @returns {Object} MongoDB-style query filter
 */
/**
 * opencap-frontend#267 / #752: may this caller act on this notification row?
 *
 * Staff keep `isCompanyScopeSatisfied` exactly as before. An INVESTOR is
 * authorised by being the row's `recipient` instead, because an LP can never
 * satisfy a company comparison against the sponsor's company (#851: they may
 * have no company at all) — so `getNotificationById` and the per-id branch of
 * `markNotificationsRead` would have answered a guaranteed 404 on rows that
 * genuinely belong to them.
 *
 * Recipient identity is strictly NARROWER than company scope here, not a
 * relaxation of it: it authorises exactly one row per LP rather than every row
 * at a company.
 */
const mayActOnNotification = (notification, user) => {
  if (String(user?.role || '').toLowerCase() === 'investor') {
    const ownId = user?.userId || user?.id || user?._id;
    if (!ownId) return false;
    return String(notification?.recipient ?? '') === String(ownId);
  }
  return isCompanyScopeSatisfied(notification, user);
};

const buildNotificationFilter = (query, user) => {
  const filter = {};

  const isAdmin = ADMIN_ROLES.has((user?.role || '').toLowerCase());

  // opencap-frontend#267 / #752: an INVESTOR is scoped by RECIPIENT IDENTITY,
  // not by company.
  //
  // An LP is by definition at a different company from the SPV sponsor — or,
  // since #851 made self-registration default to `role: investor` with no
  // company, at none at all. So the company branch below handed them
  // `companyId = '__no_company_scope__'`, a filter that matches nothing, and
  // merely adding `investor` to notificationRoutes' hasRole list would have
  // shipped a permanently-empty notification centre. Same trap #896 hit on
  // /documents and #1393's `stakeholderId` dead end: a filter that cannot
  // match, returning a confident empty answer.
  //
  // `recipient` is the right axis and the model already supports it — a
  // REQUIRED field on models/Notification.js with its own findByRecipient
  // accessor. It is also strictly NARROWER than company scoping: an LP sees
  // only rows addressed to them, never a co-investor's and never the sponsor's
  // staff notifications.
  const isInvestor = String(user?.role || '').toLowerCase() === 'investor';
  if (isInvestor) {
    const ownId = user?.userId || user?.id || user?._id;
    // No resolvable identity means no rows, never all rows — the same rule the
    // company branch applies below.
    filter.recipient = ownId ? String(ownId) : '__no_recipient_scope__';
  } else {
    const companyId = isAdmin ? (query.companyId || user?.companyId) : user?.companyId;

    if (companyId) {
      filter.companyId = companyId;
    } else if (!isAdmin) {
      // No resolvable company and not an admin. Return a filter that cannot
      // match any row rather than an empty one that matches every row.
      filter.companyId = '__no_company_scope__';
    }
  }

  // Filter by notification type
  if (query.type) {
    const types = query.type.split(',').map(t => t.trim());
    if (types.length === 1) {
      filter.notificationType = types[0];
    } else {
      filter.notificationType = { $in: types };
    }
  }

  // Filter by read/unread status
  if (query.unread !== undefined) {
    const isUnread = query.unread === 'true';
    filter.isRead = !isUnread;
  }

  // Filter by recipient.
  //
  // #267: NOT honoured for an investor. Their `recipient` term above IS their
  // scope, so letting the query string replace it would turn this endpoint
  // into a reader of any other user's entire notification feed — a worse hole
  // than the empty list it is fixing. For staff the override stays a
  // convenience filter WITHIN their already-established company scope.
  if (query.recipient && !isInvestor) {
    filter.recipient = query.recipient;
  }

  return filter;
};

// Create a new notification
exports.createNotification = async (req, res) => {
  try {
    const { notificationId, notificationType, title, message, recipient, Timestamp, RelatedObjects, UserInvolved } = req.body;

    if (!notificationId || !notificationType || !title || !message || !recipient || !Timestamp || !UserInvolved) {
      return res.status(400).json({ message: 'Missing required fields' });
    }

    // Issue #1379: every reader of this table filters on `companyId`
    // (buildNotificationFilter above, and the markAll write below), but NO
    // writer set it — not this handler, not triggerEngineService — so those
    // filters matched nothing and both the notification list and
    // mark-all-as-read silently returned or affected zero rows.
    //
    // Tenancy is pinned from the token via resolveTargetCompanyId and never
    // read off req.body: accepting a client-supplied companyId here would let
    // a caller plant a notification in another tenant's feed, the
    // cross-tenant-injection shape fixed repeatedly elsewhere
    // (#1021/#1102/#1140/#1145/#1161/#1305). A caller who cannot be placed in
    // a company is refused rather than writing an untenanted row that no
    // company-scoped reader could ever return.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ message: 'Access denied: no company scope' });
    }

    const notificationData = {
      notificationId,
      notificationType,
      title,
      message,
      recipient,
      Timestamp,
      RelatedObjects,
      UserInvolved,
      companyId,
      isRead: false, // New notifications start as unread
    };

    const savedNotification = await databaseAdapter.create('Notification', notificationData);
    res.status(201).json(savedNotification);
  } catch (error) {
    res.status(500).json({ message: 'Failed to create notification', error: error.message });
  }
};

/**
 * Get all notifications with optional filtering and pagination
 *
 * Query Parameters:
 * - companyId: Filter by company ID
 * - type: Filter by notification type (comma-separated for multiple)
 * - unread: Filter by read status (true = unread only, false = read only)
 * - recipient: Filter by recipient
 * - limit: Number of results to return (default: 100)
 * - offset: Number of results to skip (default: 0)
 *
 * Response includes:
 * - notifications: Array of notification objects
 * - total: Total count matching the filter
 * - hasMore: Boolean indicating if more results exist
 * - unreadCount: Count of unread notifications matching the filter
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getNotifications = async (req, res) => {
  try {
    // Build filter from query parameters (ZeroDB equality only)
    const filter = buildNotificationFilter(req.query, req.user);

    const { limit, skip } = parsePagination({
      limit: req.query.limit,
      skip: req.query.offset,
      page: req.query.page
    });

    const [rawNotifications, rawTotal, rawUnread] = await Promise.all([
      databaseAdapter.find('Notification', filter, {
        limit,
        skip,
        sort: { Timestamp: -1 }
      }),
      databaseAdapter.count('Notification', filter),
      databaseAdapter.count('Notification', { ...filter, isRead: false })
    ]);

    // Issue #875: ZeroDB substring-matches string fields, and the adapter's
    // find() does not post-filter for exact equality, so a companyId that is a
    // prefix of another tenant's id ("ainative-studio" vs
    // "ainative-studio-team") matched that tenant's rows too. Enforce equality.
    //
    //
    // Issue #984 note: this list post-filter still keeps rows with no
    // companyId, which is deliberate and distinct from the single-record rule.
    // The single-record handlers DENY an unattributable row (#970), because
    // reaching one there requires guessing a specific id. Here the rows were
    // already constrained by filter.companyId, so the surviving no-companyId
    // rows are this tenant's own legacy notifications; dropping them would
    // hide a user's real notifications rather than close a leak. Tracked
    // separately from #984 so the difference is intentional, not drift.
    const allNotifications = Array.isArray(rawNotifications)
      ? rawNotifications.filter(
        (n) => !filter.companyId || !n?.companyId || n.companyId === filter.companyId
      )
      : rawNotifications;

    // Issue #875: `total` and `unreadCount` came back 0 while `notifications`
    // held rows. databaseAdapter._countInZeroDB reads `results.count` /
    // `results.length`, but a countOnly query resolves to
    // { total, skip, limit, has_more, data, ... } — neither key exists, so the
    // count silently fell through to 0 and the pagination metadata was
    // meaningless. Until that adapter bug is fixed, derive the counts from the
    // rows actually returned so the response is at least self-consistent.
    const total = Number.isFinite(rawTotal) && rawTotal > 0
      ? rawTotal
      : skip + allNotifications.length;
    const unreadCount = Number.isFinite(rawUnread) && rawUnread > 0
      ? rawUnread
      : allNotifications.filter((n) => n?.isRead !== true).length;

    const hasMore = skip + allNotifications.length < total;

    res.status(200).json({ notifications: allNotifications, total, hasMore, unreadCount });
  } catch (error) {
    res.status(500).json({ message: 'Failed to retrieve notifications', error: error.message });
  }
};

/**
 * Issue #985: getNotificationById and deleteNotification had NO ownership
 * check of any kind — not even the flawed allow-on-falsy form that #984
 * fixes elsewhere. #875 scoped the LIST handler in this same file and left
 * both single-record handlers open, so any authenticated caller who knew or
 * guessed an id could read or destroy another tenant's notification.
 *
 * deleteNotification was the worse of the two: it called findByIdAndDelete
 * FIRST and only then checked whether the row existed, so the row was already
 * gone by the time anything could have refused. The fix resolves the record,
 * authorizes it, and only then deletes.
 *
 * 404 rather than 403 on a cross-company row, so these endpoints cannot be
 * used to probe which notification ids exist at other companies. That is why
 * this calls isCompanyScopeSatisfied rather than assertCompanyOwnership, which
 * answers 403 — the decision is shared, only the response shape is local.
 */
exports.getNotificationById = async (req, res) => {
  try {
    const notification = await databaseAdapter.findById('Notification', req.params.id);
    if (!notification) {
      return res.status(404).json({ message: 'Notification not found' });
    }
    if (!mayActOnNotification(notification, req.user)) {
      return res.status(404).json({ message: 'Notification not found' });
    }
    res.status(200).json({ notification });
  } catch (error) {
    res.status(500).json({ message: 'Failed to retrieve notification', error: error.message });
  }
};

// Delete a notification by ID
exports.deleteNotification = async (req, res) => {
  try {
    // Resolve and authorize BEFORE deleting — see the note above.
    const existing = await databaseAdapter.findById('Notification', req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Notification not found' });
    }
    if (!isCompanyScopeSatisfied(existing, req.user)) {
      return res.status(404).json({ message: 'Notification not found' });
    }

    const deletedNotification = await databaseAdapter.findByIdAndDelete('Notification', req.params.id);
    if (!deletedNotification) {
      return res.status(404).json({ message: 'Notification not found' });
    }
    res.status(200).json({ message: 'Notification deleted' });
  } catch (error) {
    res.status(500).json({ message: 'Failed to delete notification', error: error.message });
  }
};

/**
 * Mark notifications as read
 *
 * POST /notifications/mark-read
 *
 * Body:
 * - notificationIds: Array of notification IDs to mark as read
 * - markAll: Boolean to mark all unread notifications as read
 * - companyId: Optional company ID filter when markAll is true
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.markNotificationsRead = async (req, res) => {
  try {
    const { notificationIds, markAll } = req.body;
    const now = new Date();
    let updatedCount = 0;

    // Mark all unread notifications as read
    if (markAll) {
      // Issue #1123, gap 1: the filter was `{ isRead: false }` with the
      // company added ONLY if the caller supplied one. Omit it and a single
      // call marked every unread notification at every tenant read; supply
      // another company's id and it marked theirs, with nothing comparing it
      // to the token. #1033's lesson in a different disguise — a filter key
      // that is absent does not mean "mine", it means "everyone's".
      //
      // resolveTargetCompanyId returns the caller's own company for an
      // ordinary role and honours a named company only for platform roles, so
      // the legitimate platform-maintenance case keeps working.
      // opencap-frontend#267 / #752: an INVESTOR's markAll is scoped by
      // RECIPIENT, not by company.
      //
      // This branch is a MULTI-ROW WRITE, which makes the scoping choice more
      // consequential than on the read paths. A company scope here would mark
      // every unread notification at the SPONSOR's company as read — the
      // #1123 mass-write bug in a new disguise — and an LP has no company of
      // their own to narrow by anyway (#851). Their own recipient id is both
      // the correct scope and the narrowest possible one: it can only ever
      // touch rows addressed to them.
      const isInvestorCaller = String(req.user?.role || '').toLowerCase() === 'investor';

      if (isInvestorCaller) {
        const ownId = req.user?.userId || req.user?.id || req.user?._id;
        // #970 applied to identity rather than tenancy: an unresolvable
        // caller is DENIED, never allowed to fall through to a wider write.
        if (!ownId) {
          return res.status(403).json({ message: 'Access denied: unable to identify the caller' });
        }

        const result = await databaseAdapter.update(
          'Notification',
          { isRead: false, recipient: String(ownId) },
          { isRead: true, readAt: now },
          { multi: true }
        );
        updatedCount = result.modifiedCount || result.nModified || 0;
      } else {
        const scopedCompanyId = resolveTargetCompanyId(req);

        // #970: tenancy that cannot be established is DENIED, not assumed. A
        // scopeless token must not fall through to the unscoped mass write
        // that was the whole bug.
        if (!scopedCompanyId) {
          return res.status(403).json({ message: 'Access denied: no company scope' });
        }

        const result = await databaseAdapter.update(
          'Notification',
          { isRead: false, companyId: scopedCompanyId },
          { isRead: true, readAt: now },
          { multi: true }
        );
        updatedCount = result.modifiedCount || result.nModified || 0;
      }
    }
    // Mark specific notifications as read
    else if (notificationIds && Array.isArray(notificationIds) && notificationIds.length > 0) {
      // Issue #1123, gap 2: this mapped straight to findByIdAndUpdate with no
      // ownership check at all, 20 lines below getNotificationById and
      // deleteNotification — which #985 fixed for exactly this shape, in this
      // file, using the resolve-then-authorize pattern below. The sibling fix
      // was never extended here.
      //
      // Resolve and authorize each id BEFORE writing, and skip rather than
      // refuse: a mixed batch with one foreign id buried among legitimate
      // ones is the realistic shape, and failing the whole call would tell
      // the caller that the foreign id exists.
      const results = await Promise.all(
        notificationIds.map(async (id) => {
          const existing = await databaseAdapter.findById('Notification', id);
          if (!existing) return false;
          if (!mayActOnNotification(existing, req.user)) return false;

          await databaseAdapter.findByIdAndUpdate(
            'Notification',
            id,
            { isRead: true, readAt: now },
            { new: true }
          );
          return true;
        })
      );

      // Count what we actually authorized, not what the adapter returned.
      // databaseAdapter.findByIdAndUpdate answers a COUNT OBJECT, which is
      // always truthy, so the previous `results.filter(r => r !== null)`
      // reported every id as updated whether or not anything matched — and
      // would have reported foreign ids as updated too.
      updatedCount = results.filter(Boolean).length;
    } else {
      return res.status(400).json({
        message: 'Either notificationIds array or markAll=true is required'
      });
    }

    res.status(200).json({
      message: 'Notifications marked as read',
      updatedCount
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to mark notifications as read', error: error.message });
  }
};
