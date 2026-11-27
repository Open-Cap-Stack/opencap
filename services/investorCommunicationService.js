/**
 * InvestorCommunication Service
 * Issue #91: Build Investor Communication System
 *
 * Business logic for investor communications including:
 * - Investor segmentation
 * - Communication sending
 * - Delivery tracking
 * - Template processing
 * - Preference management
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


// Issue #1302: the shared tenancy reader rather than a local `row.companyId`.
// Production rows carry tenancy under six spellings (COMPANY_ID_ALIASES), and
// #970 found 48 rows across 16 tables with no literal `companyId` — a
// hand-rolled comparison here is how the next spelling gets missed.
const { resourceCompanyId } = require('../middleware/companyScope');
const { isValidEmailFormat } = require('../utils/emailFormat');

class InvestorCommunicationService {
  /**
   * Issue #1302: the id an investor row is addressed by.
   *
   * ZeroDB rows carry `row_id`, not `_id` (#1178), but the Investor model also
   * has its own business id (`investorId`), and callers may hold either. All
   * three are accepted so an id criterion does not silently match nothing.
   */
  investorKey(investor) {
    return investor?.investorId
      ?? investor?.row_id
      ?? investor?._id
      ?? investor?.id
      ?? null;
  }

  /**
   * Issue #1302: keep only rows that exactly belong to `companyId` and are
   * actually investors.
   *
   * Exact string comparison, because ZeroDB substring-matches JSON fields on
   * reads (#979) — 'ainative-studio' matches 'ainative-studio-team', and both
   * are live tenants. Indeterminable tenancy is denied rather than allowed
   * (#970).
   */
  restrictToCompany(rows, companyId) {
    const want = String(companyId);
    return (Array.isArray(rows) ? rows : []).filter((row) => {
      const owner = resourceCompanyId(row);
      if (!owner || String(owner) !== want) return false;
      // The stakeholders table is shared with founders and employees. An absent
      // `_type` is tolerated for rows written before the discriminator existed;
      // a present-but-different one is not an investor.
      const type = row?._type;
      return type === undefined || type === null || String(type).toLowerCase() === 'investor';
    });
  }

  /**
   * Segment investors based on criteria
   * @param {Object} criteria - Segmentation criteria
   * @returns {Array} Matching investors
   */
  async segmentInvestors(criteria) {
    const query = {};

    // Issue #1302: this was
    //
    //     // Filter by company (via fundraising round)
    //     if (criteria.companyId) {
    //       query.relatedFundraisingRound = { $exists: true };
    //     }
    //
    // The comment claimed a company filter; the code tested only that a field
    // EXISTS. `criteria.companyId` was read, found truthy, and discarded — its
    // sole effect was to switch on a predicate satisfied by every investor
    // attached to any fundraising round at any company. The #1002 shape: a
    // comment asserting a scope the adjacent code does not implement, which is
    // worse than no comment because it tells the next reader the question has
    // already been settled. #1004 fixed the controller half and correctly
    // passes the caller's own companyId in here, so that fix read as complete
    // while the leak survived it.
    //
    // The issue's sub-question 1 — direct company field, or only reachable via
    // relatedFundraisingRound? — is answered from the model, not assumed:
    // models/Investor.js:39 declares `companyId` REQUIRED, and :233
    // findByCompany already filters on it directly. The round indirection the
    // old comment imagined was never needed.
    //
    // NO SCOPE MEANS NO ROWS, NEVER ALL ROWS — the rule
    // investorController:214 already applies. Throwing rather than returning []
    // because every caller reaches this with a companyId resolved from a JWT,
    // so arriving without one is a programming error at the call site, and a
    // silent empty segment would read as "this company has no investors".
    if (!criteria.companyId) {
      throw new Error(
        'segmentInvestors requires a companyId: refusing to segment across every company'
      );
    }
    query.companyId = criteria.companyId;

    // Issue #1302: investors live in the `stakeholders` table behind this
    // discriminator (models/Investor.js:106), alongside founders and employees.
    // Without it an "investor segment" would include every employee, and a
    // quarterly investor update would be delivered to staff.
    query._type = 'investor';

    // Filter by investor types
    if (criteria.investorTypes && criteria.investorTypes.length > 0) {
      query.investorType = { $in: criteria.investorTypes };
    }

    // Filter by investment amount range
    if (criteria.minInvestmentAmount !== undefined || criteria.maxInvestmentAmount !== undefined) {
      query.investmentAmount = {};
      if (criteria.minInvestmentAmount !== undefined) {
        query.investmentAmount.$gte = criteria.minInvestmentAmount;
      }
      if (criteria.maxInvestmentAmount !== undefined) {
        query.investmentAmount.$lte = criteria.maxInvestmentAmount;
      }
    }

    // Filter by investment date range
    if (criteria.investmentDateFrom || criteria.investmentDateTo) {
      query.createdAt = {};
      if (criteria.investmentDateFrom) {
        query.createdAt.$gte = new Date(criteria.investmentDateFrom);
      }
      if (criteria.investmentDateTo) {
        query.createdAt.$lte = new Date(criteria.investmentDateTo);
      }
    }

    // Filter by specific investor IDs
    if (criteria.investorIds && criteria.investorIds.length > 0) {
      query._id = { $in: criteria.investorIds };
    }

    // Exclude specific investors
    if (criteria.excludeInvestorIds && criteria.excludeInvestorIds.length > 0) {
      if (query._id) {
        query._id.$nin = criteria.excludeInvestorIds;
      } else {
        query._id = { $nin: criteria.excludeInvestorIds };
      }
    }

    // Get investors matching the criteria
    const rows = await databaseAdapter.find('Investor', query, {});

    // Issue #1302: the company term in the filter above is NOT the boundary.
    // ZeroDB substring-matches JSON string fields on reads (#979/#1071), so a
    // filter for 'ainative-studio' also returns 'ainative-studio-team' rows —
    // both are real sibling tenants here. An exact in-memory comparison is what
    // actually enforces tenancy, and it also re-applies the `_type`
    // discriminator for the same reason.
    //
    // A row carrying no resolvable company is DROPPED, not treated as
    // ownerless (#970): on a send path an unattributable recipient is one this
    // company cannot show it is entitled to contact.
    let investors = this.restrictToCompany(rows, criteria.companyId);

    // Issue #1302: the client-supplied id criteria are applied here too. They
    // are selections WITHIN the segment, never scopes — naming another
    // company's investor id must not pull that row in, so they are intersected
    // with the company-restricted set rather than trusted as a filter.
    if (criteria.investorIds && criteria.investorIds.length > 0) {
      const wanted = new Set(criteria.investorIds.map(String));
      investors = investors.filter((inv) => wanted.has(String(this.investorKey(inv))));
    }
    if (criteria.excludeInvestorIds && criteria.excludeInvestorIds.length > 0) {
      const excluded = new Set(criteria.excludeInvestorIds.map(String));
      investors = investors.filter((inv) => !excluded.has(String(this.investorKey(inv))));
    }

    // Issue #1302: `investorTypes` is likewise re-applied in memory. The
    // `{ $in: [...] }` predicate built above is a Mongo operator, and
    // zerodbService.queryTable supports NO query operators (#972 implemented
    // UPDATE operators only), so it cannot be relied on to have narrowed
    // anything — the same defect #1185 found on the export filters. Scoping is
    // the subject of this issue, so only the type criterion is corrected here;
    // the amount and date-range predicates have the same weakness and are
    // flagged on the issue rather than silently half-fixed.
    if (criteria.investorTypes && criteria.investorTypes.length > 0) {
      const types = new Set(criteria.investorTypes.map((t) => String(t).toLowerCase()));
      investors = investors.filter((inv) => types.has(String(inv?.investorType ?? '').toLowerCase()));
    }

    // Filter by preferences if requested.
    //
    // Issue #1302: this runs AFTER the company restriction, deliberately.
    // filterByPreferences looks preferences up under the SENDER's companyId, so
    // a foreign investor has no preference row there and would fall through
    // every opt-out check as though they had consented. Scoping first means
    // consent is only ever evaluated for recipients this company may contact.
    if (criteria.respectPreferences && criteria.communicationType) {
      investors = await this.filterByPreferences(investors, criteria.companyId, criteria.communicationType);
    }

    return investors;
  }

  /**
   * Filter investors based on their communication preferences
   * @param {Array} investors - List of investors
   * @param {string} companyId - Company ID
   * @param {string} communicationType - Type of communication
   * @returns {Array} Filtered investors
   */
  async filterByPreferences(investors, companyId, communicationType) {
    const filteredInvestors = [];

    for (const investor of investors) {
      // Issue #1618: was `investor._id`, which is ALWAYS undefined on a
      // ZeroDB-native row — the adapter's unwrap attaches `row_id`, never
      // `_id` (#1178). An undefined value does not reach the wire at all:
      // `JSON.stringify({ investorId: undefined, companyId })` is
      // `'{"companyId":"..."}'` (#1033), so this lookup degraded from "this
      // investor's preferences" to "any preference row for this company" and
      // findOne returned the first match.
      //
      // The consequence is not a broken audit field, it is who gets sent to.
      // Every investor in a segmentation batch was evaluated against the SAME
      // arbitrary investor's preferences: one person's `unsubscribedAll`
      // suppressed the whole company's segment, and one person's opt-in
      // overrode everyone else's real opt-out — an unsubscribed investor
      // receiving communications anyway. CAN-SPAM/TCPA-adjacent.
      //
      // Neither existing guard catches this, both for stated reasons. #1033's
      // detector covers only TENANCY keys ("an undefined `status` filter widens
      // a query within one tenant, which is a correctness bug, not a
      // cross-tenant leak") and #979's exact-match post-filter treats an
      // undefined filter value as "match everything", so it cannot re-narrow
      // what already evaporated.
      const preferences = await this.getInvestorPreferences(
        this.investorKey(investor), companyId
      );

      // Check if investor has unsubscribed
      if (preferences.unsubscribedAll) {
        continue;
      }

      // Check notification type preference
      const typeMap = {
        'quarterly_update': 'quarterlyUpdates',
        'annual_report': 'annualReports',
        'document_notification': 'documentSharing',
        'portal_announcement': 'portalAnnouncements',
        'funding_update': 'fundingUpdates',
        'general': 'generalCommunications'
      };

      const prefKey = typeMap[communicationType] || 'generalCommunications';
      if (preferences.notificationTypes && preferences.notificationTypes[prefKey] !== false) {
        filteredInvestors.push(investor);
      }
    }

    return filteredInvestors;
  }

  /**
   * Send communication to investors
   * @param {Object} communication - Communication document
   * @param {Array} investors - Target investors
   * @returns {Object} Send result
   */
  async sendCommunication(communication, investors) {
    const result = {
      success: true,
      sent: 0,
      failed: 0,
      deliveryStatuses: [],
      channels: {}
    };

    const channels = communication.deliveryChannel === 'all'
      ? ['email', 'sms', 'portal']
      : [communication.deliveryChannel];

    for (const channel of channels) {
      result.channels[channel] = { sent: 0, failed: 0 };
    }

    for (const investor of investors) {
      const status = {
        // Issue #1618: was `investor._id` (always undefined on a ZeroDB row),
        // so every delivery-status entry carried the same `undefined` and
        // nothing could attribute a sent/failed result to a specific investor.
        investorId: this.investorKey(investor),
        channels: {}
      };

      for (const channel of channels) {
        try {
          await this.sendToChannel(communication, investor, channel);
          status.channels[channel] = 'sent';
          result.channels[channel].sent++;
          result.sent++;
        } catch (error) {
          status.channels[channel] = 'failed';
          status.error = error.message;
          result.channels[channel].failed++;
          result.failed++;
        }
      }

      result.deliveryStatuses.push(status);
    }

    result.success = result.failed === 0;
    return result;
  }

  /**
   * Send communication through a specific channel
   * @param {Object} communication - Communication document
   * @param {Object} investor - Investor document
   * @param {string} channel - Delivery channel
   */
  async sendToChannel(communication, investor, channel) {
    switch (channel) {
      case 'email':
        return this.sendEmail(communication, investor);
      case 'sms':
        return this.sendSMS(communication, investor);
      case 'portal':
        return this.sendPortalNotification(communication, investor);
      default:
        throw new Error(`Unknown channel: ${channel}`);
    }
  }

  /**
   * Send email communication
   * @param {Object} communication - Communication document
   * @param {Object} investor - Investor document
   */
  async sendEmail(communication, investor) {
    // In production, this would integrate with an email service
    // For now, we simulate the send
    if (!investor.email || !this.isValidEmail(investor.email)) {
      throw new Error('Invalid email address');
    }
    // Issue #1618: `investor._id` is undefined on a ZeroDB row.
    return { success: true, channel: 'email', investorId: this.investorKey(investor) };
  }

  /**
   * Send SMS communication
   * @param {Object} communication - Communication document
   * @param {Object} investor - Investor document
   */
  async sendSMS(communication, investor) {
    // In production, this would integrate with an SMS service
    if (!investor.phone) {
      throw new Error('No phone number available');
    }
    // Issue #1618: `investor._id` is undefined on a ZeroDB row.
    return { success: true, channel: 'sms', investorId: this.investorKey(investor) };
  }

  /**
   * Send portal notification
   * @param {Object} communication - Communication document
   * @param {Object} investor - Investor document
   */
  async sendPortalNotification(communication, investor) {
    // Create a notification in the system
    // Issue #1618: `investor._id` is undefined on a ZeroDB row.
    return { success: true, channel: 'portal', investorId: this.investorKey(investor) };
  }

  /**
   * Validate email address
   * @param {string} email - Email address
   * @returns {boolean} Is valid
   */
  isValidEmail(email) {
    // Issue #1440: delegates to the one shared validator. The copy that used
    // to live here accepted `user..name@example.com` and a 1-character TLD.
    return isValidEmailFormat(email);
  }

  /**
   * Schedule a communication for future delivery
   * @param {string} communicationId - Communication ID
   * @param {Date} scheduledFor - Scheduled delivery time
   * @returns {Object} Schedule result
   */
  async scheduleCommunication(communicationId, scheduledFor) {
    const scheduledDate = new Date(scheduledFor);

    if (scheduledDate <= new Date()) {
      throw new Error('Scheduled time must be in the future');
    }

    await databaseAdapter.findByIdAndUpdate(
      'InvestorCommunication',
      communicationId,
      {
        status: 'scheduled',
        scheduledFor: scheduledDate
      },
      { new: true }
    );

    return {
      success: true,
      scheduledFor: scheduledDate
    };
  }

  /**
   * Get delivery status for a communication
   * @param {string} communicationId - Communication ID
   * @returns {Object} Delivery status
   */
  async getDeliveryStatus(communicationId) {
    const communication = await databaseAdapter.findById('InvestorCommunication', communicationId);

    if (!communication) {
      throw new Error('Communication not found');
    }

    const tracking = communication.deliveryTracking || [];
    const stats = {
      total: tracking.length,
      pending: 0,
      sent: 0,
      delivered: 0,
      opened: 0,
      clicked: 0,
      failed: 0,
      details: []
    };

    for (const item of tracking) {
      if (stats.hasOwnProperty(item.status)) {
        stats[item.status]++;
      }
      stats.details.push({
        investorId: item.investorId,
        status: item.status,
        sentAt: item.sentAt,
        deliveredAt: item.deliveredAt,
        error: item.error
      });
    }

    return stats;
  }

  /**
   * Track delivery status for an investor
   * @param {string} communicationId - Communication ID
   * @param {string} investorId - Investor ID
   * @param {string} status - Delivery status
   * @param {string} error - Error message (optional)
   * @returns {Object} Update result
   */
  async trackDelivery(communicationId, investorId, status, error = null) {
    const updateData = {
      $set: {
        'deliveryTracking.$[elem].status': status
      }
    };

    if (status === 'delivered') {
      updateData.$set['deliveryTracking.$[elem].deliveredAt'] = new Date();
    }

    if (status === 'opened') {
      updateData.$set['deliveryTracking.$[elem].openedAt'] = new Date();
    }

    if (status === 'clicked') {
      updateData.$set['deliveryTracking.$[elem].clickedAt'] = new Date();
    }

    if (error) {
      updateData.$set['deliveryTracking.$[elem].error'] = error;
    }

    await databaseAdapter.findByIdAndUpdate(
      'InvestorCommunication',
      communicationId,
      updateData,
      {
        arrayFilters: [{ 'elem.investorId': investorId }],
        new: true
      }
    );

    return { success: true };
  }

  /**
   * Process a template with variables
   * @param {string} template - Template string
   * @param {Object} variables - Variable values
   * @returns {string} Processed template
   */
  processTemplate(template, variables) {
    if (!template) return template;

    return template.replace(/\{\{([^}]+)\}\}/g, (match, varName) => {
      const trimmedName = varName.trim();
      const parts = trimmedName.split('.');

      let value = variables;
      for (const part of parts) {
        if (value && typeof value === 'object' && part in value) {
          value = value[part];
        } else {
          return match; // Keep original placeholder if variable not found
        }
      }

      return value !== undefined ? String(value) : match;
    });
  }

  /**
   * Get investor preferences
   * @param {string} investorId - Investor ID
   * @param {string} companyId - Company ID
   * @returns {Object} Preferences
   */
  async getInvestorPreferences(investorId, companyId) {
    const preferences = await databaseAdapter.findOne('InvestorPreference', {
      investorId,
      companyId
    });

    if (!preferences) {
      // Return default preferences
      return {
        communicationPreferences: {
          email: true,
          sms: false,
          portalNotifications: true
        },
        notificationTypes: {
          quarterlyUpdates: true,
          annualReports: true,
          documentSharing: true,
          portalAnnouncements: true,
          fundingUpdates: true,
          generalCommunications: true
        },
        frequency: 'immediate',
        timezone: 'UTC',
        unsubscribedAll: false
      };
    }

    return preferences;
  }

  /**
   * Update investor preferences
   * @param {string} investorId - Investor ID
   * @param {string} companyId - Company ID
   * @param {Object} preferences - New preferences
   * @returns {Object} Updated preferences
   */
  async updateInvestorPreferences(investorId, companyId, preferences) {
    const existing = await databaseAdapter.findOne('InvestorPreference', {
      investorId,
      companyId
    });

    if (existing) {
      return await databaseAdapter.findByIdAndUpdate(
        'InvestorPreference',
        rowKey(existing),
        preferences,
        { new: true }
      );
    } else {
      return await databaseAdapter.create('InvestorPreference', {
        investorId,
        companyId,
        ...preferences
      });
    }
  }

  /**
   * Unsubscribe investor from communications
   * @param {string} investorId - Investor ID
   * @param {string} companyId - Company ID
   * @param {string} communicationType - Specific type to unsubscribe (optional)
   * @returns {Object} Updated preferences
   */
  async unsubscribe(investorId, companyId, communicationType = null) {
    const existing = await databaseAdapter.findOne('InvestorPreference', {
      investorId,
      companyId
    });

    let updateData;

    if (communicationType) {
      // Unsubscribe from specific type
      const typeMap = {
        'quarterly_update': 'quarterlyUpdates',
        'annual_report': 'annualReports',
        'document_notification': 'documentSharing',
        'portal_announcement': 'portalAnnouncements',
        'funding_update': 'fundingUpdates',
        'general': 'generalCommunications'
      };

      const prefKey = typeMap[communicationType];
      if (prefKey) {
        updateData = {
          [`notificationTypes.${prefKey}`]: false
        };
      }
    } else {
      // Unsubscribe from all
      updateData = {
        unsubscribedAll: true,
        unsubscribedAt: new Date()
      };
    }

    if (existing) {
      return await databaseAdapter.findByIdAndUpdate(
        'InvestorPreference',
        rowKey(existing),
        updateData,
        { new: true }
      );
    } else {
      return await databaseAdapter.create('InvestorPreference', {
        investorId,
        companyId,
        ...updateData
      });
    }
  }
}

module.exports = new InvestorCommunicationService();
