/**
 * BulkMessage Service
 * Issue #86: Create Bulk Messaging System
 *
 * Handles bulk message sending with batching, rate limiting,
 * template processing, and delivery tracking.
 */
const databaseAdapter = require('./databaseAdapter');
// Issue #1661: adapter-created rows carry row_id, NOT _id — in PRODUCTION.
// zerodbService's local fallback invents an _id (zerodbService.js:520-523); the
// remote branch stores row_data verbatim (:531-535) and the fallback is gated out
// of production (:382-384). So `doc._id` is defined in every test and undefined on
// the real API, and the by-id writers throw on a falsy id
// (databaseAdapter.js:412-414). Shared resolver, not a local copy: this class has
// been fixed four times one subsystem at a time (#818, #1618, #1629, #1661).
const { rowKey } = require('../utils/rowKey');
const { numericField } = require('../utils/numericField');
// Issue #2010: the shared-table row-type predicate, imported rather than
// reimplemented. See the long note in getRecipientsByFilter for why it is
// exclusion-of-investors and not stakeholderId presence.
const { isInvestorRow } = require('../models/Investor');


/**
 * Get recipients based on filter criteria, confined to one company.
 *
 * Issue #1110: `recipientFilter` is a caller-supplied object stored verbatim at
 * creation time and handed straight to this function, whose query respected
 * nothing about the owning message. #1022 pinned the message's own `companyId`
 * server-side and added an ownership check on the message RECORD, but the
 * record's own filter field still steered this query freely, so:
 *
 *   filterType 'all'                       -> query {}            -> every stakeholder, every tenant
 *   filterType 'role'                      -> role filter only    -> that role at every tenant
 *   filterType 'company', companyIds [B]   -> caller names tenant B
 *   filterType 'custom', customQuery {...} -> an arbitrary caller-controlled query object
 *
 * Reachable through previewRecipients (a read leak of other tenants'
 * stakeholder names/emails/roles) and sendBulkMessage (an actual cross-tenant
 * dispatch under the caller's sender identity — spam/phishing across the tenant
 * boundary), both of which sit AFTER #1022's check and were unconstrained by it.
 * That is the controller-vs-service split of #1068: the controller proved the
 * message belongs to the caller, which says nothing about who it reaches.
 *
 * `companyId` is now REQUIRED and is applied as the last word on every branch,
 * after the caller's filter is built, so no branch can opt out of it and a new
 * branch added later cannot forget it. A missing company yields [] rather than
 * an unscoped read — the #834/#970 falsy-fallback rule: a caller with no
 * resolvable company gets nothing, never everything.
 *
 * On the FIELD NAME: stakeholder tenancy is `companyId`, declared
 * `required: true` in models/Stakeholder.js. `projectId` is a separate,
 * optional field on the same model. So the 'company' branch's
 * `{ projectId: { $in: filter.companyIds } }` was not merely unscoped, it
 * queried the wrong column — which is why that branch is rewritten to filter
 * `companyId` and to INTERSECT the caller's list with the owning company
 * rather than trust it.
 *
 * @param {Object} filter - Recipient filter configuration (caller-supplied)
 * @param {string} companyId - The owning message's server-resolved companyId.
 *   Required; a falsy value returns no recipients.
 * @returns {Promise<Array>} List of recipients, all belonging to companyId
 */
async function getRecipientsByFilter(filter, companyId) {
  if (!filter || !filter.filterType) {
    return [];
  }

  // Issue #1110: no company means no recipients. Never fall through to an
  // unscoped read.
  if (!companyId) {
    console.error('getRecipientsByFilter called with no companyId; refusing to resolve recipients');
    return [];
  }

  let query = {};

  switch (filter.filterType) {
    case 'all':
      // "All" means all of THIS company's stakeholders.
      query = {};
      break;

    case 'role':
      if (filter.roles && filter.roles.length > 0) {
        query = { role: { $in: filter.roles } };
      }
      break;

    case 'company':
      // The caller may name companies, but only its own survives the
      // intersection. Naming solely a foreign company therefore selects
      // nobody rather than that company's stakeholders.
      if (filter.companyIds && filter.companyIds.length > 0) {
        if (!filter.companyIds.includes(companyId)) {
          return [];
        }
      }
      break;

    case 'custom':
      if (filter.stakeholderIds && filter.stakeholderIds.length > 0) {
        query = { stakeholderId: { $in: filter.stakeholderIds } };
      } else if (filter.customQuery) {
        query = { ...filter.customQuery };
      }
      break;

    default:
      return [];
  }

  // Issue #1110: assigned AFTER the caller's filter is spread in, so a
  // customQuery carrying its own `companyId` (or a future branch that forgets
  // to scope) cannot override the tenant boundary.
  query.companyId = companyId;

  try {
    const stakeholders = await databaseAdapter.find('Stakeholder', query, {
      limit: 10000 // Max recipients per message
    });

    // Issue #2010: `stakeholders` is a SHARED physical table. The adapter maps
    // both `'Stakeholder'` and `'Investor'` onto it (databaseAdapter.js:928/951,
    // #1626/#1302) and applies NO row-type predicate anywhere — the only two
    // `_type` mentions in that file are comment lines inside
    // `_modelToTableName` explaining the discriminator it then does not apply.
    // So this read returned stakeholders AND investors, and a campaign named
    // "all stakeholders" also emailed every investor at the company.
    //
    // WHY THIS SITE IS THE WORST OF THE THREE in the #2010 ledger, despite
    // being the one with no wrong number: the other two over-list rows in a
    // spreadsheet, where the reader can see what arrived. This one has an
    // EXTERNALLY VISIBLE SIDE EFFECT — sendBulkMessage dispatches to whatever
    // this returns, under the caller's sender identity. A founder drafting an
    // internal note to employees cannot tell from the UI that it also went to
    // the cap table's investors, and cannot unsend it.
    //
    // WHY EXCLUSION RATHER THAN A PRODUCT TOGGLE. The ledger flagged this as
    // arguably wanting a decision, since an investor update plausibly SHOULD
    // reach investors. Three things settle it toward exclusion:
    //
    //   1. Everything caller-facing here says stakeholders and only
    //      stakeholders. `models/BulkMessage.js:17` enumerates the filter
    //      types, and the only id list it carries is `stakeholderIds`; the
    //      'custom' branch above queries `stakeholderId: { $in: ... }`, a
    //      field an investor row does not have. So the narrow filters ALREADY
    //      could not name an investor, and only 'all'/'role' leaked them — the
    //      filter set was internally inconsistent, not deliberately inclusive.
    //   2. Investor outreach has its own path, and it is the better one:
    //      `services/investorCommunicationService.js` segments on investment
    //      amount, date range, investor type and communication PREFERENCES,
    //      and is the ONLY adapter call site in the repo that passes the
    //      `_type: 'investor'` discriminator. Routing investors out of here
    //      sends them to a service that respects their opt-outs; this one has
    //      no concept of a communication preference at all, so reaching an
    //      investor through here bypasses a consent signal that exists.
    //   3. Silent inclusion is unfixable by the caller. A sender who wants
    //      investors can send from the investor path; a sender who does not
    //      has nothing in this API to say so with. Fail toward the smaller
    //      audience — the same direction as #834/#970.
    //
    // THE PREDICATE IS EXCLUSION-OF-INVESTORS, and the obvious alternative is
    // wrong. A `stakeholderId`-PRESENCE filter is right for resolving a row to
    // read or mutate (#1626/#1658 — and it is what the 'custom' branch above
    // legitimately does, because there the caller named specific ids) but it is
    // NOT right for a CENSUS of who a campaign reaches. A row predating the
    // discriminator carries neither key field, is a real stakeholder in
    // production, and presence-filtering drops it — meaning a real employee
    // silently stops receiving company announcements. That fails toward
    // omitting a person who should be told, the fail-open direction here and
    // strictly worse than the over-send being fixed. (#1990 caught exactly this
    // with a control test rather than by reasoning, at 2-instead-of-3;
    // recorded in #2005 and again here so it is not rediscovered a fourth
    // time. A count and a lookup want different predicates on a shared table.)
    //
    // `isInvestorRow` is imported rather than reimplemented — #1626 records it
    // and `isStakeholderRow` as the same idea written twice already, #1894
    // exported it for exactly this, and #984/#1148 are the standing lesson
    // about a rule with more than one definition.
    //
    // Issue #1110, defence in depth: #979 found that ZeroDB read filters
    // substring-match rather than matching exactly, so a company id that is a
    // substring of another tenant's id could survive the query above. Re-check
    // each row in JS, where the comparison is exact and verifiable.
    return (stakeholders || []).filter(
      (s) => s && s.companyId === companyId && !isInvestorRow(s)
    );
  } catch (error) {
    console.error('Error fetching recipients:', error);
    return [];
  }
}

/**
 * Confine an already-STORED recipient list to one company.
 *
 * Issue #1110: recipients persisted on a BulkMessage record carry only
 * stakeholderId/name/email/phone — no company field — so a list resolved
 * before this fix (or by any future path that bypasses getRecipientsByFilter)
 * cannot be judged from the stored rows alone. retryFailedRecipients re-sends
 * straight from that stored list, so without this it would keep re-dispatching
 * to foreign stakeholders captured by the old unscoped resolution even after
 * resolution itself was fixed.
 *
 * Re-reads the named stakeholders scoped to the company and keeps only the
 * stored entries that still resolve inside it. An empty/missing company
 * confines to nothing, per #834/#970.
 *
 * @param {Array} storedRecipients
 * @param {string} companyId
 * @returns {Promise<Array>} the subset belonging to companyId
 */
async function confineStoredRecipientsToCompany(storedRecipients, companyId) {
  const list = Array.isArray(storedRecipients) ? storedRecipients : [];
  if (list.length === 0) return [];

  if (!companyId) {
    console.error('confineStoredRecipientsToCompany called with no companyId; refusing to retry');
    return [];
  }

  const ids = [...new Set(list.map(r => r && r.stakeholderId).filter(Boolean))];
  if (ids.length === 0) return [];

  try {
    const owned = await databaseAdapter.find(
      'Stakeholder',
      { stakeholderId: { $in: ids }, companyId },
      { limit: 10000 }
    );
    // Exact re-check in JS for the same #979 substring-matching reason as above.
    const allowed = new Set(
      (owned || [])
        .filter(s => s && s.companyId === companyId)
        .map(s => s.stakeholderId)
    );
    return list.filter(r => r && allowed.has(r.stakeholderId));
  } catch (error) {
    // Fail CLOSED: a lookup failure must not license an unverified re-send.
    console.error('Error confining stored recipients to company:', error);
    return [];
  }
}

/**
 * Apply template variables to message content
 * @param {string} template - Message template with {{variable}} placeholders
 * @param {Object} data - Data to replace variables with
 * @returns {string} Processed message
 */
function applyTemplate(template, data) {
  if (!template) return '';
  if (!data) return template;

  return template.replace(/\{\{(\w+)\}\}/g, (match, variable) => {
    const value = data[variable];
    return value !== undefined ? String(value) : '';
  });
}

/**
 * Simulate sending a single message
 * In production, this would integrate with email/SMS services
 * @param {Object} message - Message configuration
 * @param {Object} recipient - Recipient data
 * @returns {Promise<Object>} Send result
 */
async function sendSingleMessage(message, recipient) {
  // Simulate message sending (replace with actual service integration)
  const success = Math.random() > 0.05; // 95% success rate simulation

  return {
    success,
    recipientId: recipient.stakeholderId,
    sentAt: new Date(),
    error: success ? null : 'Simulated delivery failure'
  };
}

/**
 * Send bulk message to all recipients with rate limiting
 * @param {Object} message - Bulk message document
 * @returns {Promise<Object>} Sending results
 */
async function sendBulkMessage(message) {
  const { rateLimiting = { batchSize: 100, delayBetweenBatches: 500 } } = message;

  // Issue #1110: recipients are confined to the message's OWN company. That
  // companyId is trustworthy — createBulkMessage pins it from the JWT via
  // resolveTargetCompanyId (#1022) and never from the request body — so it is
  // the right authority here, and it also covers the scheduled-send path,
  // which reaches this function from processScheduledMessages rather than
  // through any controller.
  const recipients = await getRecipientsByFilter(message.recipientFilter, message.companyId);

  if (recipients.length === 0) {
    return {
      success: true,
      totalRecipients: 0,
      sent: 0,
      failed: 0,
      recipients: []
    };
  }

  // Update status to processing
  await databaseAdapter.findByIdAndUpdate('BulkMessage', rowKey(message), {
    status: 'processing',
    sentAt: new Date()
  }, { new: true });

  const results = {
    totalRecipients: recipients.length,
    sent: 0,
    failed: 0,
    recipients: []
  };

  // Process recipients in batches
  const batches = [];
  for (let i = 0; i < recipients.length; i += rateLimiting.batchSize) {
    batches.push(recipients.slice(i, i + rateLimiting.batchSize));
  }

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];

    // Process batch in parallel
    const batchResults = await Promise.all(
      batch.map(async (recipient) => {
        const personalizedContent = applyTemplate(message.content, recipient);
        const personalizedSubject = applyTemplate(message.subject, recipient);

        const sendResult = await sendSingleMessage({
          ...message,
          content: personalizedContent,
          subject: personalizedSubject
        }, recipient);

        const recipientStatus = {
          stakeholderId: recipient.stakeholderId,
          name: recipient.name,
          email: recipient.email,
          phone: recipient.phone,
          status: sendResult.success ? 'sent' : 'failed',
          sentAt: sendResult.sentAt,
          errorMessage: sendResult.error
        };

        if (sendResult.success) {
          results.sent++;
        } else {
          results.failed++;
        }

        return recipientStatus;
      })
    );

    results.recipients.push(...batchResults);

    // Apply rate limiting delay between batches (except for last batch)
    if (batchIndex < batches.length - 1 && rateLimiting.delayBetweenBatches > 0) {
      await new Promise(resolve => setTimeout(resolve, rateLimiting.delayBetweenBatches));
    }
  }

  // Determine final status
  const finalStatus = results.failed === 0 ? 'sent' :
    results.sent === 0 ? 'failed' : 'partially_sent';

  // Update message with results
  await databaseAdapter.findByIdAndUpdate('BulkMessage', rowKey(message), {
    status: finalStatus,
    completedAt: new Date(),
    recipients: results.recipients,
    deliveryStats: {
      totalRecipients: results.totalRecipients,
      sent: results.sent,
      delivered: results.sent, // Initially assume all sent are delivered
      failed: results.failed,
      bounced: 0,
      opened: 0,
      clicked: 0
    }
  }, { new: true });

  // Generate audit log
  await generateAuditLog(message, finalStatus);

  return {
    success: true,
    ...results
  };
}

/**
 * Process scheduled messages that are due
 * @returns {Promise<Object>} Processing results
 */
async function processScheduledMessages() {
  const now = new Date();

  // Find messages scheduled for now or earlier
  const scheduledMessages = await databaseAdapter.find('BulkMessage', {
    status: 'scheduled',
    scheduledAt: { $lte: now }
  }, {
    limit: 10 // Process max 10 messages at a time
  });

  const results = {
    processed: 0,
    succeeded: 0,
    failed: 0
  };

  for (const message of scheduledMessages) {
    try {
      // Update status to processing
      await databaseAdapter.findByIdAndUpdate('BulkMessage', rowKey(message), {
        status: 'processing'
      }, { new: true });

      // Send the message
      await sendBulkMessage(message);
      results.succeeded++;
    } catch (error) {
      // Issue #1773: `message._id` is undefined on a ZeroDB row, so this logged
      // "Failed to process scheduled message undefined:" — destroying the only
      // diagnostic that says WHICH message failed. A leftover from #1661's
      // sweep: the findByIdAndUpdate calls immediately above and below were
      // both converted to rowKey() and this line between them was missed,
      // because that sweep's ratchet matches only the by-id-writer spelling
      // (the blind spot #1706 is triaging).
      console.error(`Failed to process scheduled message ${rowKey(message)}:`, error);
      await databaseAdapter.findByIdAndUpdate('BulkMessage', rowKey(message), {
        status: 'failed',
        errorMessage: error.message
      }, { new: true });
      results.failed++;
    }
    results.processed++;
  }

  return results;
}

/**
 * Cancel a scheduled message
 * @param {string} messageId - Message ID to cancel
 * @returns {Promise<Object>} Cancelled message
 */
async function cancelScheduledMessage(messageId) {
  return databaseAdapter.findByIdAndUpdate('BulkMessage', messageId, {
    status: 'cancelled',
    cancelledAt: new Date()
  }, { new: true });
}

/**
 * Retry sending to failed recipients
 * @param {Object} message - Bulk message with failed recipients
 * @returns {Promise<Object>} Retry results
 */
async function retryFailedRecipients(message) {
  const failedRecipients = await confineStoredRecipientsToCompany(
    (message.recipients || []).filter(r => r.status === 'failed'),
    message.companyId
  );

  if (failedRecipients.length === 0) {
    return {
      success: true,
      retried: 0,
      succeeded: 0,
      stillFailed: 0
    };
  }

  const { rateLimiting = { batchSize: 100, delayBetweenBatches: 500 } } = message;

  const results = {
    retried: failedRecipients.length,
    succeeded: 0,
    stillFailed: 0
  };

  // Retry in batches
  const batches = [];
  for (let i = 0; i < failedRecipients.length; i += rateLimiting.batchSize) {
    batches.push(failedRecipients.slice(i, i + rateLimiting.batchSize));
  }

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];

    const batchResults = await Promise.all(
      batch.map(async (recipient) => {
        const sendResult = await sendSingleMessage(message, recipient);

        // Issue #1892: `recipient` is a sub-object of `message.recipients`,
        // which came off a stored row, and the incremented `retryCount` is
        // written straight back below — so it compounds across retries, 1,
        // "11", "111". Nothing gates on it today, so this is a wrong-stored-
        // value defect rather than a wrong-decision one, but a future "stop
        // after N retries" check reading "11" would be the ScheduledTrigger
        // shape all over again.
        if (sendResult.success) {
          results.succeeded++;
          return {
            ...recipient,
            status: 'sent',
            sentAt: sendResult.sentAt,
            retryCount: numericField(recipient.retryCount, 0) + 1,
            errorMessage: null
          };
        } else {
          results.stillFailed++;
          return {
            ...recipient,
            retryCount: numericField(recipient.retryCount, 0) + 1,
            errorMessage: sendResult.error
          };
        }
      })
    );

    // Update recipients in the message
    const updatedRecipients = message.recipients.map(r => {
      const retried = batchResults.find(br => br.stakeholderId === r.stakeholderId);
      return retried || r;
    });

    // Issue #1892: the pair below is the clearest illustration of why this
    // family survives review. Both read the same stored row, both are written
    // back, and only ONE of them was wrong: `+` on a string concatenates
    // ("7" + 3 is "73" where the truth is 10), while `-` coerces to a number
    // and so `failed` was incidentally correct all along. A reviewer checking
    // the `failed` line and finding it fine learns nothing about the `sent`
    // line two characters away. Coercing both so neither depends on which
    // operator happens to be in use, and so the `Math.max(0, ...)` floor is
    // not what is quietly keeping the second one honest.
    const currentSent = numericField(message.deliveryStats?.sent, 0);
    const currentFailed = numericField(message.deliveryStats?.failed, 0);
    await databaseAdapter.findByIdAndUpdate('BulkMessage', rowKey(message), {
      recipients: updatedRecipients,
      'deliveryStats.sent': currentSent + results.succeeded,
      'deliveryStats.failed': Math.max(0, currentFailed - results.succeeded)
    }, { new: true });

    // Apply delay between batches
    if (batchIndex < batches.length - 1 && rateLimiting.delayBetweenBatches > 0) {
      await new Promise(resolve => setTimeout(resolve, rateLimiting.delayBetweenBatches));
    }
  }

  return {
    success: true,
    ...results
  };
}

/**
 * Generate audit log entry for bulk message action
 * @param {Object} message - Bulk message document
 * @param {string} action - Action performed (sent, cancelled, etc.)
 * @returns {Promise<Object>} Created audit log entry
 */
async function generateAuditLog(message, action) {
  const activityData = {
    activityId: `ACT-BM-${message.bulkMessageId}-${Date.now()}`,
    activityType: `bulk_message_${action}`,
    companyId: message.companyId,
    userId: message.senderId,
    description: `Bulk message "${message.subject}" ${action}`,
    details: {
      bulkMessageId: message.bulkMessageId,
      messageType: message.messageType,
      totalRecipients: message.deliveryStats?.totalRecipients || 0,
      sent: message.deliveryStats?.sent || 0,
      failed: message.deliveryStats?.failed || 0
    },
    timestamp: new Date()
  };

  try {
    return await databaseAdapter.create('Activity', activityData);
  } catch (error) {
    console.error('Failed to create audit log:', error);
    return null;
  }
}

module.exports = {
  getRecipientsByFilter,
  sendBulkMessage,
  processScheduledMessages,
  cancelScheduledMessage,
  retryFailedRecipients,
  applyTemplate,
  generateAuditLog
};
