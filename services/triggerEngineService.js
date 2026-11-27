/**
 * Trigger Engine Service
 *
 * Issue #88: Build Automated Triggered Messages
 *
 * Core engine for processing automated message triggers.
 * Handles event matching, rule evaluation, variable substitution,
 * message generation, and dispatch to appropriate channels.
 */

const { v4: uuidv4 } = require('uuid');
const databaseAdapter = require('./databaseAdapter');
// Issue #1661: adapter-created rows carry row_id, NOT _id — in PRODUCTION.
// zerodbService's local fallback invents an _id (zerodbService.js:520-523); the
// remote branch stores row_data verbatim (:531-535) and the fallback is gated out
// of production (:382-384). So `doc._id` is defined in every test and undefined on
// the real API, and the by-id writers throw on a falsy id
// (databaseAdapter.js:412-414). Shared resolver, not a local copy: this class has
// been fixed four times one subsystem at a time (#818, #1618, #1629, #1661).
const { rowKey } = require('../utils/rowKey');


class TriggerEngineService {
  constructor() {
    this.supportedEventTypes = [
      'vesting',
      'document_signing',
      'compliance_deadline',
      'equity_grant',
      'share_transfer',
      'company_update',
      'custom'
    ];

    this.supportedTriggerTypes = [
      'immediate',
      'scheduled',
      'delayed',
      'recurring'
    ];

    this.supportedOperators = [
      'eq', 'ne', 'gt', 'gte', 'lt', 'lte',
      'contains', 'notContains', 'in', 'notIn',
      'exists', 'regex'
    ];

    this.eventStreamingService = null;
  }

  /**
   * Get list of supported event types
   * @returns {Array<string>} Supported event types
   */
  getSupportedEventTypes() {
    return [...this.supportedEventTypes];
  }

  /**
   * Get list of supported trigger types
   * @returns {Array<string>} Supported trigger types
   */
  getSupportedTriggerTypes() {
    return [...this.supportedTriggerTypes];
  }

  /**
   * Validate that an event type is supported
   * @param {string} eventType - Event type to validate
   * @throws {Error} If event type is invalid
   */
  validateEventType(eventType) {
    if (!this.supportedEventTypes.includes(eventType)) {
      throw new Error(`Invalid event type: ${eventType}`);
    }
  }

  /**
   * Find triggers that match an event
   * @param {Object} event - Event object with type, payload, companyId
   * @returns {Promise<Array>} Matching triggers
   */
  async findMatchingTriggers(event) {
    const query = {
      eventType: event.type,
      isActive: true,
      $or: [
        { companyId: event.companyId },
        { companyId: null }
      ]
    };

    const triggers = await databaseAdapter.find('MessageTrigger', query, {
      sort: { priority: -1, createdAt: 1 }
    });

    // Filter by rule evaluation
    return triggers.filter(trigger => {
      if (!trigger.isActive) return false;
      return this.evaluateRules(trigger.triggerRules, event.payload);
    });
  }

  /**
   * Evaluate trigger rules against a payload
   * @param {Object} rules - Trigger rules configuration
   * @param {Object} payload - Event payload
   * @returns {boolean} Whether rules match
   */
  evaluateRules(rules, payload) {
    if (!rules || !rules.conditions || rules.conditions.length === 0) {
      return true;
    }

    const results = rules.conditions.map(condition =>
      this.evaluateCondition(condition, payload)
    );

    if (rules.logic === 'OR') {
      return results.some(r => r === true);
    }

    // Default to AND logic
    return results.every(r => r === true);
  }

  /**
   * Evaluate a single condition against payload
   * @param {Object} condition - Condition to evaluate
   * @param {Object} payload - Event payload
   * @returns {boolean} Condition result
   */
  evaluateCondition(condition, payload) {
    const fieldValue = this.getNestedValue(payload, condition.field);
    const { operator, value } = condition;

    switch (operator) {
      case 'eq':
        return fieldValue === value;
      case 'ne':
        return fieldValue !== value;
      case 'gt':
        return fieldValue > value;
      case 'gte':
        return fieldValue >= value;
      case 'lt':
        return fieldValue < value;
      case 'lte':
        return fieldValue <= value;
      case 'contains':
        if (Array.isArray(fieldValue)) {
          return fieldValue.includes(value);
        }
        return String(fieldValue).includes(value);
      case 'notContains':
        if (Array.isArray(fieldValue)) {
          return !fieldValue.includes(value);
        }
        return !String(fieldValue).includes(value);
      case 'in':
        return Array.isArray(value) && value.includes(fieldValue);
      case 'notIn':
        return !Array.isArray(value) || !value.includes(fieldValue);
      case 'exists':
        return (fieldValue !== undefined && fieldValue !== null) === value;
      case 'regex':
        try {
          return new RegExp(value).test(String(fieldValue));
        } catch {
          return false;
        }
      default:
        return false;
    }
  }

  /**
   * Get nested object value by dot notation path
   * @param {Object} obj - Object to traverse
   * @param {string} path - Dot notation path
   * @returns {*} Value at path
   */
  getNestedValue(obj, path) {
    if (!obj || !path) return undefined;
    const keys = path.split('.');
    let value = obj;
    for (const key of keys) {
      if (value === undefined || value === null) return undefined;
      value = value[key];
    }
    return value;
  }

  /**
   * Substitute variables in a template string
   * @param {string} template - Template with {{variable}} placeholders
   * @param {Object} variables - Variable values
   * @param {Object} options - Formatting options
   * @returns {string} Rendered string
   */
  substituteVariables(template, variables, options = {}) {
    if (!template) return template;

    return template.replace(/\{\{(\w+(?:\.\w+)*)\}\}/g, (match, key) => {
      let value = this.getNestedValue(variables, key);

      if (value === undefined) return match;

      // Handle date formatting
      if (options.formatDates && value instanceof Date) {
        value = value.toLocaleDateString('en-US', {
          year: 'numeric',
          month: 'long',
          day: 'numeric'
        });
      }

      // Handle currency formatting
      if (options.formatCurrency &&
          options.currencyFields &&
          options.currencyFields.includes(key) &&
          typeof value === 'number') {
        value = new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: options.currency || 'USD'
        }).format(value);
      }

      return String(value);
    });
  }

  /**
   * Generate a message from trigger and payload
   * @param {Object} trigger - Trigger configuration
   * @param {Object} payload - Event payload
   * @returns {Promise<Object>} Generated message
   */
  async generateMessage(trigger, payload) {
    const template = trigger.messageTemplate;

    if (!template) {
      throw new Error('Trigger has no message template');
    }

    const message = {
      subject: this.substituteVariables(template.subject, payload),
      body: this.substituteVariables(template.body, payload),
      htmlBody: template.htmlBody ? this.substituteVariables(template.htmlBody, payload) : null,
      channels: trigger.deliveryChannels || ['in_app'],
      metadata: {
        triggerId: trigger.triggerId,
        triggerName: trigger.name,
        eventType: trigger.eventType,
        generatedAt: new Date().toISOString()
      }
    };

    return message;
  }

  /**
   * Process an event and dispatch matching trigger messages
   * @param {Object} event - Event to process
   * @returns {Promise<Object>} Processing result
   */
  async processEvent(event) {
    const startTime = Date.now();
    const result = {
      processed: false,
      triggersMatched: 0,
      messagesDispatched: 0,
      scheduledMessages: 0,
      errors: []
    };

    try {
      // Find matching triggers
      const triggers = await this.findMatchingTriggers(event);

      for (const trigger of triggers) {
        try {
          // Check if rules pass (already filtered, but double-check)
          const rulesPassed = this.evaluateRules(trigger.triggerRules, event.payload);
          if (!rulesPassed) continue;

          result.triggersMatched++;

          // Handle based on trigger type
          if (trigger.triggerType === 'scheduled') {
            await this.queueScheduledTrigger(trigger, event.payload);
            result.scheduledMessages++;
          } else if (trigger.triggerType === 'delayed') {
            await this.queueDelayedTrigger(trigger, event.payload);
            result.scheduledMessages++;
          } else {
            // Immediate trigger
            await this.executeTrigger(trigger, event.payload);
            result.messagesDispatched++;
          }
        } catch (error) {
          result.errors.push({
            triggerId: trigger.triggerId,
            error: error.message
          });
          await this.logTriggerExecution(trigger, null, [], 'failed', error);
        }
      }

      result.processed = true;
      result.executionTimeMs = Date.now() - startTime;

    } catch (error) {
      throw error;
    }

    return result;
  }

  /**
   * Execute an immediate trigger
   * @param {Object} trigger - Trigger to execute
   * @param {Object} payload - Event payload
   * @returns {Promise<void>}
   */
  async executeTrigger(trigger, payload) {
    const startTime = Date.now();

    try {
      // Generate message
      const message = await this.generateMessage(trigger, payload);

      // Resolve recipients
      const recipients = await this.resolveRecipients(trigger.recipients || {}, payload, trigger.companyId);

      // Dispatch message to channels
      await this.dispatchMessage(message, recipients, trigger);

      // Log successful execution
      await this.logTriggerExecution(trigger, message, recipients, 'success');

      // Update trigger stats
      await databaseAdapter.findByIdAndUpdate(
        'MessageTrigger',
        rowKey(trigger),
        {
          lastFiredAt: new Date(),
          $inc: { fireCount: 1 }
        },
        { new: true }
      );

    } catch (error) {
      await this.logTriggerExecution(trigger, null, [], 'failed', error);
      throw error;
    }
  }

  /**
   * Queue a scheduled trigger for future execution
   * @param {Object} trigger - Trigger to schedule
   * @param {Object} payload - Event payload
   * @returns {Promise<Object>} Created schedule record
   */
  async queueScheduledTrigger(trigger, payload) {
    const scheduleId = `sched_${uuidv4()}`;
    const scheduledAt = trigger.schedule?.scheduledAt || new Date();

    const scheduleData = {
      scheduleId,
      triggerId: trigger.triggerId,
      triggerType: 'scheduled',
      scheduledAt,
      status: 'pending',
      payload,
      companyId: trigger.companyId,
      metadata: {
        triggerName: trigger.name
      }
    };

    return await databaseAdapter.create('ScheduledTrigger', scheduleData);
  }

  /**
   * Queue a delayed trigger for future execution
   * @param {Object} trigger - Trigger to delay
   * @param {Object} payload - Event payload
   * @returns {Promise<Object>} Created schedule record
   */
  async queueDelayedTrigger(trigger, payload) {
    const scheduleId = `delay_${uuidv4()}`;
    const delayMinutes = trigger.schedule?.delayMinutes || 0;
    const scheduledAt = new Date(Date.now() + delayMinutes * 60 * 1000);

    const scheduleData = {
      scheduleId,
      triggerId: trigger.triggerId,
      triggerType: 'delayed',
      scheduledAt,
      status: 'pending',
      payload,
      companyId: trigger.companyId,
      metadata: {
        triggerName: trigger.name,
        delayMinutes
      }
    };

    return await databaseAdapter.create('ScheduledTrigger', scheduleData);
  }

  /**
   * Process due scheduled triggers
   * @returns {Promise<Object>} Processing result
   */
  async processDueScheduledTriggers() {
    const result = {
      processed: 0,
      failed: 0,
      errors: []
    };

    try {
      // Find due scheduled triggers
      const dueScheduled = await databaseAdapter.find(
        'ScheduledTrigger',
        {
          status: 'pending',
          scheduledAt: { $lte: new Date() }
        },
        { limit: 100, sort: { scheduledAt: 1 } }
      );

      for (const scheduled of dueScheduled) {
        try {
          // Mark as processing
          await databaseAdapter.findByIdAndUpdate(
            'ScheduledTrigger',
            rowKey(scheduled),
            { status: 'processing' },
            { new: true }
          );

          // Find the trigger
          const triggers = await databaseAdapter.find(
            'MessageTrigger',
            { triggerId: scheduled.triggerId, isActive: true },
            { limit: 1 }
          );

          if (triggers.length > 0) {
            await this.executeTrigger(triggers[0], scheduled.payload);
          }

          // Mark as completed
          await databaseAdapter.findByIdAndUpdate(
            'ScheduledTrigger',
            rowKey(scheduled),
            { status: 'completed', completedAt: new Date() },
            { new: true }
          );

          result.processed++;

        } catch (error) {
          result.failed++;
          result.errors.push({
            scheduleId: scheduled.scheduleId,
            error: error.message
          });

          await databaseAdapter.findByIdAndUpdate(
            'ScheduledTrigger',
            rowKey(scheduled),
            {
              status: 'failed',
              lastError: error.message,
              $inc: { attempts: 1 }
            },
            { new: true }
          );
        }
      }

    } catch (error) {
      throw error;
    }

    return result;
  }

  /**
   * Resolve recipients from configuration and payload
   * @param {Object} recipientConfig - Recipient configuration
   * @param {Object} payload - Event payload
   * @returns {Promise<Array>} Resolved recipients
   */
  async resolveRecipients(recipientConfig, payload, triggerCompanyId = null) {
    const recipients = [];

    // Issue #1194: THE THIRD LAYER OF THE SAME GAP, and the pattern is the
    // finding. #1102 scoped WHICH TRIGGER could be fired. #1140 caught that
    // fireManualTrigger's recipientIds were still unscoped — the subject
    // guarded, the object not. This is the AUTOMATIC fire path, which has the
    // identical gap and is the one that actually runs in production: every real
    // business event matching a rule comes through here, while the manual
    // endpoint is the rarer case.
    //
    // After being told once that I had guarded the subject and not the object,
    // I fixed exactly the code path I had been shown. resolveRecipients was
    // literally in the `else` branch of the lines I edited, and I added a test
    // asserting that branch still WORKED without asking whether it was SAFE.
    // Testing that the path you are not fixing still functions is not the same
    // as checking whether it is guarded.
    //
    // All three branches were affected, not the two reported:
    //
    //   roles          — filtered on recipientConfig.companyId, which is
    //                    CLIENT-SUPPLIED stored config rather than the
    //                    trigger's own company. A trigger configured with
    //                    another tenant's companyId resolved that tenant's
    //                    users by role.
    //   specificUsers  — no company term at all.
    //   dynamicRecipient — findById on a value pulled out of the event
    //                    payload, with no company term. The subtlest of the
    //                    three, because the id never appears in the trigger
    //                    config: it is read from the event at fire time.
    //
    // The company is taken from the TRIGGER, passed in by the caller, and never
    // from recipientConfig — stored config is attacker-controlled input that
    // happens to be at rest. A null triggerCompanyId means a platform-level
    // trigger with no tenancy; every branch then refuses rather than resolving
    // unscoped, because #970's rule applies: tenancy that cannot be established
    // is denied, not assumed.
    if (!triggerCompanyId) {
      return [];
    }

    const belongsToTrigger = (user) =>
      user && user.companyId && String(user.companyId) === String(triggerCompanyId);

    // Resolve from roles
    if (recipientConfig.roles && recipientConfig.roles.length > 0) {
      const roleUsers = await databaseAdapter.find(
        'User',
        {
          role: { $in: recipientConfig.roles },
          companyId: triggerCompanyId
        },
        {}
      );
      // Equality asserted on the way out as well as in the filter: ZeroDB
      // substring-matches string fields, so 'COMP-OWN' also matches
      // 'COMP-OWN-team' (#875).
      recipients.push(...roleUsers.filter(belongsToTrigger));
    }

    // Resolve specific users
    if (recipientConfig.specificUsers && recipientConfig.specificUsers.length > 0) {
      const specificUsers = await databaseAdapter.find(
        'User',
        { _id: { $in: recipientConfig.specificUsers }, companyId: triggerCompanyId },
        {}
      );
      recipients.push(...specificUsers.filter(belongsToTrigger));
    }

    // Resolve dynamic recipient from payload
    if (recipientConfig.dynamicRecipient) {
      const recipientId = this.getNestedValue(payload, recipientConfig.dynamicRecipient);
      if (recipientId) {
        const dynamicUser = await databaseAdapter.findById('User', recipientId);
        if (belongsToTrigger(dynamicUser)) {
          recipients.push(dynamicUser);
        }
      }
    }

    // Deduplicate recipients by ID.
    //
    // Issue #1695: this keyed on `r._id?.toString()`, which is undefined for
    // every adapter-returned row in production. The first recipient therefore
    // seeded `seen` with `undefined` and EVERY LATER RECIPIENT COLLIDED WITH
    // IT — so a trigger resolving three admins notified exactly one of them and
    // reported success. The dedup, whose whole job is to avoid over-notifying,
    // was silently under-notifying instead.
    //
    // A row with no usable key at all (rowKey returns undefined) is kept as
    // DISTINCT rather than collapsed: collapsing is precisely the bug above,
    // and two keyless rows are two different people. Over-notifying in that
    // corner is the safe direction; dropping a recipient is not.
    const seen = new Set();
    return recipients.filter(r => {
      const id = rowKey(r);
      if (id === undefined) return true;
      const key = String(id);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  /**
   * Dispatch message to recipients via configured channels
   * @param {Object} message - Message to dispatch
   * @param {Array} recipients - Recipients list
   * @param {Object} trigger - Source trigger
   * @returns {Promise<void>}
   */
  async dispatchMessage(message, recipients, trigger) {
    // For each channel, dispatch the message
    for (const channel of message.channels) {
      switch (channel) {
        case 'in_app':
          await this.dispatchInAppNotification(message, recipients, trigger);
          break;
        case 'email':
          await this.dispatchEmail(message, recipients, trigger);
          break;
        case 'webhook':
          await this.dispatchWebhook(message, recipients, trigger);
          break;
        // Additional channels can be added here
      }
    }
  }

  /**
   * Dispatch in-app notification
   * @param {Object} message - Message to dispatch
   * @param {Array} recipients - Recipients
   * @param {Object} trigger - Source trigger
   */
  async dispatchInAppNotification(message, recipients, trigger) {
    // Issue #1379: these rows were written with NO `companyId`, while every
    // reader of the notifications table filters on it
    // (controllers/Notification.js buildNotificationFilter, and the markAll
    // write) — so a trigger-generated notification was invisible to the very
    // tenant it was raised for, and mark-all-as-read could never clear it.
    // Same shape as #1121: a row published without attribution is unreadable
    // once reads are company-scoped.
    //
    // `trigger.companyId` is the trigger's own tenancy — already the scope for
    // recipient resolution (line ~325) and recorded on the history rows
    // (~367/394) — so recipients and notifications now agree on company.
    const companyId = trigger?.companyId || null;

    for (const recipient of recipients) {
      // Issue #1695: `recipient._id` is undefined on every adapter-returned
      // row in production, so BOTH of these fields were written undefined.
      // They are `required: true` in models/Notification.js, but
      // databaseAdapter.create goes straight to zerodbService.insertRow
      // without model validation — so the row was STORED broken rather than
      // refused, which is the worse failure.
      //
      // `recipient` is the delivery address: controllers/Notification.js:84
      // scopes every list read with `filter.recipient = String(ownId)` and :52
      // authorises a single read with `String(notification?.recipient) ===
      // String(ownId)`. An undefined value matches no user, ever — the same
      // "written but unreadable" shape as #1379, whose fix is the comment
      // block directly above this loop.
      const recipientId = rowKey(recipient);

      await databaseAdapter.create('Notification', {
        notificationId: `notif_${uuidv4()}`,
        notificationType: 'system',
        title: message.subject,
        message: message.body,
        recipient: recipientId === undefined ? undefined : String(recipientId),
        Timestamp: new Date(),
        RelatedObjects: JSON.stringify({ triggerId: trigger.triggerId }),
        UserInvolved: recipientId,
        companyId,
        isRead: false
      });
    }
  }

  /**
   * Dispatch email notification (placeholder)
   * @param {Object} message - Message to dispatch
   * @param {Array} recipients - Recipients
   * @param {Object} trigger - Source trigger
   */
  async dispatchEmail(message, recipients, trigger) {
    // TODO: Integrate with email service
    // This is a placeholder for email dispatch functionality
    console.log(`[TriggerEngine] Email dispatch: ${message.subject} to ${recipients.length} recipients`);
  }

  /**
   * Dispatch webhook notification
   * @param {Object} message - Message to dispatch
   * @param {Array} recipients - Recipients
   * @param {Object} trigger - Source trigger
   */
  async dispatchWebhook(message, recipients, trigger) {
    if (this.eventStreamingService) {
      await this.eventStreamingService.publishEvent({
        topic: `trigger.${trigger.eventType}`,
        payload: {
          triggerId: trigger.triggerId,
          message,
          recipientCount: recipients.length,
          firedAt: new Date().toISOString()
        }
      });
    }
  }

  /**
   * Log trigger execution to history
   * @param {Object} trigger - Executed trigger
   * @param {Object} message - Generated message
   * @param {Array} recipients - Recipients
   * @param {string} status - Execution status
   * @param {Error} error - Optional error
   */
  async logTriggerExecution(trigger, message, recipients, status, error = null) {
    const historyEntry = {
      historyId: `hist_${uuidv4()}`,
      triggerId: trigger.triggerId,
      triggerName: trigger.name,
      eventType: trigger.eventType,
      executedAt: new Date(),
      status,
      messageGenerated: message ? {
        subject: message.subject,
        body: message.body,
        channels: message.channels
      } : null,
      recipientCount: recipients?.length || 0,
      // Issue #1695: was `r._id`, so this wrote `[null, null, …]` in
      // production. TriggerHistory exists to answer "who was notified for this
      // event"; an array of nulls cannot, and — unlike a wrong value — cannot
      // be reconstructed after the fact either (#1365's category).
      recipientIds: recipients?.map(r => rowKey(r)) || [],
      errorMessage: error?.message,
      errorStack: error?.stack,
      companyId: trigger.companyId
    };

    try {
      await databaseAdapter.create('TriggerHistory', historyEntry);
    } catch (err) {
      console.error('[TriggerEngine] Failed to log trigger execution:', err);
    }
  }
}

module.exports = TriggerEngineService;
