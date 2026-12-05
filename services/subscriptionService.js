/**
 * Subscription Service
 * Issue #115: Implement Subscription System
 *
 * Business logic for subscription management including:
 * - Subscription lifecycle management
 * - Plan management
 * - Feature and usage limit checking
 * - Renewal processing
 */

const databaseAdapter = require('./databaseAdapter');
const { v4: uuidv4 } = require('uuid');
// Issue #1949: one definition of "is this plan capped?". See utils/planLimit.js
// — the `-1` sentinel round-trips out of ZeroDB as a string, so `=== -1` never
// matched, and the `|| -1` below turned an ABSENT limit into unlimited.
const { isUnlimited, capOf, UNLIMITED } = require('../utils/planLimit');
// Issue #1991: `findOne` defaults no sort, and `companyId` is NOT unique on
// `subscriptions` — so the three reads below resolved an ARBITRARY one of a
// company's rows while deciding feature entitlement, usage limits and the
// status reported to the UI. See utils/activeSubscription.js.
const { findCurrentSubscription } = require('../utils/activeSubscription');

/**
 * Issue #921: fetch a subscription and enforce tenancy, in ONE place.
 *
 * THE GUARD LIVES HERE, NOT ONLY IN THE CONTROLLER. #973 was correctly
 * reopened after a controller-only guard, and #1060 reports the same gap in
 * three more files: a controller check is not a boundary, because any other
 * caller reaches the service directly. That matters especially here —
 * routes/v1/subscriptionRoutes.js is currently UNMOUNTED, so the controller is
 * not the only plausible future caller; a billing job or webhook handler is at
 * least as likely, and would walk straight past a controller-only check.
 *
 * Takes `companyId` rather than a `req`, so the service keeps no opinion about
 * HTTP. `null`/`undefined` means a deliberate platform-wide access, which only
 * resolveTargetCompanyId grants (platform roles). An absent companyId is
 * therefore NOT the same as "no scope": the controller refuses a scopeless
 * company-scoped caller before reaching here, so this is not the #1033
 * everything-matches hole.
 *
 * @param {string} id - subscriptionId. databaseAdapter's businessIdField map
 *   resolves `Subscription` -> `subscriptionId`, so a `SUB-*` business id
 *   works and there is no row_id mismatch to handle here (verified, rather
 *   than assumed — that mismatch is #964/#1200's recurring bug).
 * @param {string|null} companyId - caller's company, or null for platform
 * @returns {Object|null} the subscription, or null when absent OR not theirs —
 *   deliberately indistinguishable, so a cross-company id cannot be told apart
 *   from a nonexistent one (#1037's anti-enumeration reasoning; `SUB-` + 8 hex
 *   is guessable).
 */
const findOwnedSubscription = async (id, companyId) => {
  const subscription = await databaseAdapter.findById('Subscription', id);
  if (!subscription) return null;
  if (!companyId) return subscription;
  return subscription.companyId === companyId ? subscription : null;
};

class SubscriptionService {
  /**
   * Create a new subscription
   * @param {Object} subscriptionData - Subscription data
   * @returns {Object} Created subscription
   */
  static async createSubscription(subscriptionData) {
    const { companyId, planId, quantity = 1, skipTrial = false, metadata } = subscriptionData;

    // Validate plan exists and is active
    const plan = await databaseAdapter.findOne('SubscriptionPlan', { planId });
    if (!plan) {
      throw new Error('Plan not found');
    }
    if (!plan.isActive) {
      throw new Error('Plan is not active');
    }

    const now = new Date();
    const subscriptionId = `SUB-${uuidv4().slice(0, 8).toUpperCase()}`;

    // Calculate trial and billing period dates
    let trialStart = null;
    let trialEnd = null;
    let currentPeriodStart = now;
    let currentPeriodEnd;
    let status = 'active';

    if (!skipTrial && plan.trialPeriodDays > 0) {
      trialStart = now;
      trialEnd = new Date(now);
      trialEnd.setDate(trialEnd.getDate() + plan.trialPeriodDays);
      currentPeriodEnd = trialEnd;
      status = 'trialing';
    } else {
      currentPeriodEnd = this._calculatePeriodEnd(now, plan.interval);
    }

    const subscription = await databaseAdapter.create('Subscription', {
      subscriptionId,
      companyId,
      planId,
      status,
      quantity,
      currentPeriodStart,
      currentPeriodEnd,
      trialStart,
      trialEnd,
      metadata
    });

    return subscription;
  }

  /**
   * Update an existing subscription
   * @param {string} id - Subscription ID
   * @param {Object} updateData - Update data
   * @returns {Object} Updated subscription
   */
  static async updateSubscription(id, updateData, options = {}) {
    // Issue #921: was findById by :id alone — any admin could modify any
    // tenant's subscription (quantity, i.e. seat count, hence billing).
    const subscription = await findOwnedSubscription(id, options.companyId);
    if (!subscription) {
      throw new Error('Subscription not found');
    }
    if (subscription.status === 'canceled') {
      throw new Error('Cannot update canceled subscription');
    }

    const updates = {};
    const historyEntry = {
      action: 'quantity_changed',
      fromStatus: subscription.status,
      toStatus: subscription.status
    };

    // Handle plan change
    if (updateData.planId && updateData.planId !== subscription.planId) {
      const newPlan = await databaseAdapter.findOne('SubscriptionPlan', { planId: updateData.planId });
      if (!newPlan) {
        throw new Error('New plan not found');
      }
      if (!newPlan.isActive) {
        throw new Error('New plan is not active');
      }
      updates.planId = updateData.planId;
      historyEntry.action = 'plan_changed';
      historyEntry.fromPlanId = subscription.planId;
      historyEntry.toPlanId = updateData.planId;
    }

    // Handle quantity change
    if (updateData.quantity !== undefined) {
      if (updateData.quantity < 1) {
        throw new Error('Quantity must be at least 1');
      }
      historyEntry.fromQuantity = subscription.quantity;
      historyEntry.toQuantity = updateData.quantity;
      updates.quantity = updateData.quantity;
    }

    // Handle metadata update
    if (updateData.metadata !== undefined) {
      updates.metadata = { ...(subscription.metadata || {}), ...updateData.metadata };
    }

    const updatedSubscription = await databaseAdapter.findByIdAndUpdate(
      'Subscription',
      id,
      {
        ...updates,
        $push: { history: historyEntry }
      },
      { new: true }
    );

    return updatedSubscription;
  }

  /**
   * Cancel a subscription
   * @param {string} id - Subscription ID
   * @param {Object} options - Cancellation options
   * @returns {Object} Canceled subscription
   */
  static async cancelSubscription(id, options = {}) {
    const { immediate = false, reason } = options;

    // Issue #921: cancelling another tenant's subscription is the headline
    // case — it terminates a paying customer's access.
    const subscription = await findOwnedSubscription(id, options.companyId);
    if (!subscription) {
      throw new Error('Subscription not found');
    }
    if (subscription.status === 'canceled') {
      throw new Error('Subscription is already canceled');
    }

    const updates = {
      cancellationReason: reason
    };

    const historyEntry = {
      action: 'canceled',
      fromStatus: subscription.status,
      reason
    };

    if (immediate) {
      updates.status = 'canceled';
      updates.canceledAt = new Date();
      historyEntry.toStatus = 'canceled';
    } else {
      updates.cancelAtPeriodEnd = true;
      historyEntry.toStatus = subscription.status;
    }

    const updatedSubscription = await databaseAdapter.findByIdAndUpdate(
      'Subscription',
      id,
      {
        ...updates,
        $push: { history: historyEntry }
      },
      { new: true }
    );

    return updatedSubscription;
  }

  /**
   * Pause a subscription
   * @param {string} id - Subscription ID
   * @param {Object} options - Pause options
   * @returns {Object} Paused subscription
   */
  static async pauseSubscription(id, options = {}) {
    const { resumeDate } = options;

    // Issue #921.
    const subscription = await findOwnedSubscription(id, options.companyId);
    if (!subscription) {
      throw new Error('Subscription not found');
    }
    if (subscription.status !== 'active') {
      throw new Error('Only active subscriptions can be paused');
    }

    const updates = {
      status: 'paused',
      pausedAt: new Date(),
      resumesAt: resumeDate || null
    };

    const historyEntry = {
      action: 'paused',
      fromStatus: subscription.status,
      toStatus: 'paused'
    };

    const updatedSubscription = await databaseAdapter.findByIdAndUpdate(
      'Subscription',
      id,
      {
        ...updates,
        $push: { history: historyEntry }
      },
      { new: true }
    );

    return updatedSubscription;
  }

  /**
   * Resume a paused subscription
   * @param {string} id - Subscription ID
   * @returns {Object} Resumed subscription
   */
  static async resumeSubscription(id, options = {}) {
    // Issue #921.
    const subscription = await findOwnedSubscription(id, options.companyId);
    if (!subscription) {
      throw new Error('Subscription not found');
    }
    if (subscription.status !== 'paused') {
      throw new Error('Only paused subscriptions can be resumed');
    }

    const updates = {
      status: 'active',
      pausedAt: null,
      resumesAt: null
    };

    const historyEntry = {
      action: 'resumed',
      fromStatus: 'paused',
      toStatus: 'active'
    };

    const updatedSubscription = await databaseAdapter.findByIdAndUpdate(
      'Subscription',
      id,
      {
        ...updates,
        $push: { history: historyEntry }
      },
      { new: true }
    );

    return updatedSubscription;
  }

  /**
   * Reactivate a canceled subscription
   * @param {string} id - Subscription ID
   * @returns {Object} Reactivated subscription
   */
  static async reactivateSubscription(id, options = {}) {
    // Issue #921: reactivation RESUMES BILLING on a cancelled subscription,
    // so unscoped it could re-bill a customer who had deliberately left.
    const subscription = await findOwnedSubscription(id, options.companyId);
    if (!subscription) {
      throw new Error('Subscription not found');
    }
    if (subscription.status !== 'canceled') {
      throw new Error('Only canceled subscriptions can be reactivated');
    }

    // Verify plan is still active
    const plan = await databaseAdapter.findOne('SubscriptionPlan', { planId: subscription.planId });
    if (!plan || !plan.isActive) {
      throw new Error('Plan is no longer active');
    }

    const now = new Date();
    const updates = {
      status: 'active',
      canceledAt: null,
      cancelAtPeriodEnd: false,
      cancellationReason: null,
      currentPeriodStart: now,
      currentPeriodEnd: this._calculatePeriodEnd(now, plan.interval)
    };

    const historyEntry = {
      action: 'activated',
      fromStatus: 'canceled',
      toStatus: 'active'
    };

    const updatedSubscription = await databaseAdapter.findByIdAndUpdate(
      'Subscription',
      id,
      {
        ...updates,
        $push: { history: historyEntry }
      },
      { new: true }
    );

    return updatedSubscription;
  }

  /**
   * Check if a company has access to a feature
   * @param {string} companyId - Company ID
   * @param {string} featureName - Feature name
   * @returns {boolean} Whether the company has access
   */
  static async checkFeatureAccess(companyId, featureName) {
    // Find active subscription for the company
    // Issue #1991: ordered + status-ranked, not an arbitrary row.
    const subscription = await findCurrentSubscription(databaseAdapter, companyId);

    if (!subscription) {
      return false;
    }

    // Get the plan
    const plan = await databaseAdapter.findOne('SubscriptionPlan', { planId: subscription.planId });
    if (!plan) {
      return false;
    }

    // Check if feature is in plan's features
    return plan.features && plan.features.includes(featureName);
  }

  /**
   * Check usage against limits
   * @param {string} companyId - Company ID
   * @param {string} limitType - Type of limit (stakeholders, documents, etc.)
   * @returns {Object} Usage status
   */
  static async checkUsageLimit(companyId, limitType) {
    // Find active subscription
    // Issue #1991: ordered + status-ranked, not an arbitrary row.
    const subscription = await findCurrentSubscription(databaseAdapter, companyId);

    if (!subscription) {
      return {
        withinLimit: false,
        currentUsage: 0,
        limit: 0,
        remaining: 0,
        error: 'No active subscription'
      };
    }

    // Get the plan
    const plan = await databaseAdapter.findOne('SubscriptionPlan', { planId: subscription.planId });
    if (!plan || !plan.limits) {
      throw new Error('Plan configuration error');
    }

    // Validate limit type
    const validLimitTypes = ['stakeholders', 'documents', 'storageGB', 'users', 'apiCallsPerMonth'];
    if (!validLimitTypes.includes(limitType)) {
      throw new Error('Unknown limit type');
    }

    /**
     * Issue #1949: two defects on the two lines this replaces.
     *
     * 1. `=== -1` never matched. The sentinel round-trips out of ZeroDB as the
     *    string '-1' (#1220), and strict equality does no coercion, so every
     *    unlimited plan fell through to the arithmetic below — where `*` DOES
     *    coerce, yielding a negative `actualLimit` and refusing the plan that
     *    has no cap.
     *
     * 2. `|| -1` FAILED OPEN. A limit that is absent, null or 0 is falsy, so it
     *    became -1, i.e. unlimited. A plan with a genuine cap of 0 — or a row
     *    missing the field entirely — granted unlimited usage. That is the
     *    opposite error from (1) and strictly worse: (1) denies a paying
     *    customer, (2) grants capacity nobody paid for. Note '-1' is truthy, so
     *    it survived the `||` and then failed the `===` — which is why the two
     *    bugs coexisted without either masking the other.
     */
    const planLimit = plan.limits ? plan.limits[limitType] : undefined;

    if (isUnlimited(planLimit)) {
      return {
        withinLimit: true,
        currentUsage: 0,
        limit: UNLIMITED,
        remaining: UNLIMITED,
        unlimited: true
      };
    }

    const cap = capOf(planLimit);
    if (cap === null) {
      // An unreadable or absent limit is reported, not guessed in either
      // direction — see (2) above on why `|| -1` was the dangerous guess.
      throw new Error(`Plan limit '${limitType}' is not a usable number`);
    }

    // Calculate actual limit (multiply by quantity for seat-based limits)
    const actualLimit = cap * (Number(subscription.quantity) || 1);

    // Get current usage
    //
    // Issue #1990: `stakeholders` is a SHARED physical table. The adapter maps
    // both `'Stakeholder'` and `'Investor'` onto it (databaseAdapter.js:928/951,
    // #1626/#1302) and applies NO row-type predicate at any point — the only
    // two `_type` mentions in that file are comments inside
    // `_modelToTableName` explaining the discriminator it then does not apply.
    // So `databaseAdapter.count('Stakeholder', { companyId })` returned
    // stakeholders + investors, and a company with 3 stakeholders on a 5-seat
    // plan was told `withinLimit: false, currentUsage: 6, remaining: 0`.
    //
    // WHY THIS WAS INVISIBLE. #1658 guarded `Stakeholder.countDocuments` —
    // the model-layer counterpart of exactly this bug — and #1626/#1675
    // guarded that model's reads and writes. All of it lives in `models/`;
    // this line never touched `models/Stakeholder`, so none of those guards
    // were on the path. #1894 is the same shape one layer out and recorded
    // this adapter remainder as deliberately out of its scope.
    //
    // WHY #921 AND #1949 DID NOT CATCH IT. Both hardened this very function —
    // #921 scoped `companyId`, #1949 fixed the `-1` sentinel and the `|| -1`
    // fail-open. Those ask WHICH company and WHAT CAP; neither asks what KIND
    // of row is counted. The company filter genuinely passes: an investor at
    // this company does belong to this company, it is simply not a
    // stakeholder — #1894's tenancy note exactly.
    //
    // THE PREDICATE IS EXCLUSION-OF-INVESTORS, NOT `isStakeholderRow`, and
    // that distinction is the whole subtlety of this fix.
    //
    // `Stakeholder.countDocuments` is the obvious choice and is WRONG here. It
    // counts through `Stakeholder.find`, which post-filters `isStakeholderRow`
    // — presence of `stakeholderId`. That predicate is correct for its own
    // purpose (resolving a row to read or mutate: #1626/#1658) but it is not a
    // census. A row predating the discriminator carries NEITHER key field, is
    // a real stakeholder in production, and `isStakeholderRow` drops it — so
    // routing this count through the model UNDERCOUNTS, which is the fail-open
    // direction and strictly worse than the over-count being fixed. Caught by
    // the legacy-row control in the test, not by reasoning, so it is written
    // down here: a count and a lookup want different predicates on a shared
    // table, and the guarded model method is the trap rather than the answer.
    //
    // So: count every row at this company EXCEPT the ones positively
    // identified as investors. `Investor.isInvestorRow` is imported rather
    // than reimplemented — #1626 records `isStakeholderRow` and
    // `isInvestorRow` as the same idea written twice already, #1894 exported
    // the latter for exactly this reason, and #984/#1148 are the standing
    // lesson about a rule with more than one definition.
    //
    // DOCUMENTS AND USERS ARE LEFT ON THE ADAPTER, deliberately. `documents`
    // is declared by two models, but `models/documentModel.js` has zero
    // consumers in controllers/services/routes so nothing writes the second
    // shape; no second model declares `users`. `stakeholders` is the only
    // table the adapter aliases two model names onto. Teaching the adapter
    // `_type` would fix all three at once and is NOT done here: ~122 models
    // share that path, which is why #1636/#1658/#1675 each took one table.
    let currentUsage = 0;
    const modelMap = {
      documents: 'Document',
      users: 'User'
    };

    if (limitType === 'stakeholders') {
      // Not `_type === 'investor'`: production investor rows predate the
      // discriminator too, so `isInvestorRow` keys on `investorId` presence
      // (#1626/#1894). An unlabelled row is counted — it is far more likely a
      // legacy stakeholder than a legacy investor, and erring toward counting
      // keeps the limit enforcing rather than failing open.
      //
      // COST, stated rather than hidden: `count` used `countOnly: true`, a
      // server-side total with no row transfer; this fetches the rows, because
      // the predicate cannot be expressed server-side — ZeroDB cannot filter
      // inside `row_data` (ZeroDBModel.js:59), which is the whole reason this
      // family post-filters in memory. Accepted here because `stakeholders` is
      // cap-table sized and this read is scoped to one company, and because a
      // cheap wrong number is worse than a correct one. No `limit` is passed,
      // so nothing is truncated — `_findInZeroDB` caps only when the caller
      // asks. If this table ever outgrows a single fetch the answer is paging,
      // not a return to the unguarded count.
      const { isInvestorRow } = require('../models/Investor');
      const rows = await databaseAdapter.find('Stakeholder', { companyId });
      currentUsage = (Array.isArray(rows) ? rows : []).filter(
        (r) => !isInvestorRow(r)
      ).length;
    } else if (modelMap[limitType]) {
      currentUsage = await databaseAdapter.count(modelMap[limitType], { companyId });
    }
    // For storage and API calls, would need different logic (not implemented in this example)

    const remaining = Math.max(0, actualLimit - currentUsage);

    return {
      withinLimit: currentUsage < actualLimit,
      currentUsage,
      limit: actualLimit,
      remaining
    };
  }

  /**
   * Process subscription renewal
   * @param {string} id - Subscription ID
   * @returns {Object} Renewed subscription
   */
  static async processRenewal(id, options = {}) {
    // Issue #921: renewal charges the subscription's company.
    const subscription = await findOwnedSubscription(id, options.companyId);
    if (!subscription) {
      throw new Error('Subscription not found');
    }
    if (subscription.status === 'canceled') {
      throw new Error('Cannot renew canceled subscription');
    }

    // If scheduled for cancellation, cancel now
    if (subscription.cancelAtPeriodEnd) {
      const historyEntry = {
        action: 'canceled',
        fromStatus: subscription.status,
        toStatus: 'canceled',
        reason: 'Scheduled cancellation at period end'
      };

      const canceledSubscription = await databaseAdapter.findByIdAndUpdate(
        'Subscription',
        id,
        {
          status: 'canceled',
          canceledAt: new Date(),
          $push: { history: historyEntry }
        },
        { new: true }
      );

      return canceledSubscription;
    }

    // Get the plan for interval
    const plan = await databaseAdapter.findOne('SubscriptionPlan', { planId: subscription.planId });
    if (!plan) {
      throw new Error('Plan not found');
    }

    // Calculate new period dates
    const newPeriodStart = subscription.currentPeriodEnd;
    const newPeriodEnd = this._calculatePeriodEnd(newPeriodStart, plan.interval);

    // Update status from trialing to active if applicable
    const newStatus = subscription.status === 'trialing' ? 'active' : subscription.status;

    const historyEntry = {
      action: 'renewed',
      fromStatus: subscription.status,
      toStatus: newStatus
    };

    const renewedSubscription = await databaseAdapter.findByIdAndUpdate(
      'Subscription',
      id,
      {
        status: newStatus,
        currentPeriodStart: newPeriodStart,
        currentPeriodEnd: newPeriodEnd,
        trialStart: null,
        trialEnd: null,
        $push: { history: historyEntry }
      },
      { new: true }
    );

    return renewedSubscription;
  }

  /**
   * Get subscription status with plan details
   * @param {string} companyId - Company ID
   * @returns {Object} Subscription status
   */
  static async getSubscriptionStatus(companyId) {
    // Find active or trialing subscription
    // Issue #1991: the WORST of the thirteen. This `$in` spans four statuses,
    // so ordering by date alone would let a `paused` or `past_due` row created
    // later outrank a genuinely `active` one — the customer's live subscription
    // losing to a dead one, stably. The status rank is what makes this correct;
    // a `sort` option could not express it.
    const subscription = await findCurrentSubscription(databaseAdapter, companyId, {
      statuses: ['active', 'trialing', 'past_due', 'paused'],
    });

    if (!subscription) {
      return null;
    }

    // Get plan details
    const plan = await databaseAdapter.findOne('SubscriptionPlan', { planId: subscription.planId });

    // Calculate days remaining
    let daysRemaining = null;
    if (subscription.currentPeriodEnd) {
      const now = new Date();
      const end = new Date(subscription.currentPeriodEnd);
      daysRemaining = Math.max(0, Math.ceil((end - now) / (1000 * 60 * 60 * 24)));
    }

    // Calculate trial days remaining
    let trialDaysRemaining = null;
    let isTrialing = false;
    if (subscription.status === 'trialing' && subscription.trialEnd) {
      const now = new Date();
      const end = new Date(subscription.trialEnd);
      trialDaysRemaining = Math.max(0, Math.ceil((end - now) / (1000 * 60 * 60 * 24)));
      isTrialing = true;
    }

    return {
      subscription,
      plan,
      isActive: subscription.status === 'active' || subscription.status === 'trialing',
      isTrialing,
      daysRemaining,
      trialDaysRemaining
    };
  }

  /**
   * Get subscription by ID
   * @param {string} id - Subscription ID
   * @returns {Object} Subscription
   */
  static async getSubscriptionById(id, options = {}) {
    // Issue #921: returns null for a cross-company id, indistinguishable from
    // a nonexistent one, so the controller's 404 conceals existence.
    return await findOwnedSubscription(id, options.companyId);
  }

  /**
   * Get subscriptions by company
   * @param {string} companyId - Company ID
   * @param {Object} filters - Optional filters
   * @returns {Array} Subscriptions
   */
  static async getSubscriptionsByCompany(companyId, filters = {}) {
    const query = { companyId };
    if (filters.status) {
      query.status = filters.status;
    }
    return await databaseAdapter.find('Subscription', query, { sort: { createdAt: -1 } });
  }

  // Plan management methods

  /**
   * Get all plans
   * @param {Object} filters - Optional filters
   * @returns {Array} Plans
   */
  static async getAllPlans(filters = {}) {
    const query = {};
    if (filters.active !== undefined) {
      query.isActive = filters.active;
    }
    return await databaseAdapter.find('SubscriptionPlan', query, { sort: { sortOrder: 1 } });
  }

  /**
   * Get plan by ID
   * @param {string} id - Plan ID
   * @returns {Object} Plan
   */
  static async getPlanById(id) {
    return await databaseAdapter.findById('SubscriptionPlan', id);
  }

  /**
   * Create a new plan
   * @param {Object} planData - Plan data
   * @returns {Object} Created plan
   */
  static async createPlan(planData) {
    const planId = planData.planId || `PLAN-${uuidv4().slice(0, 8).toUpperCase()}`;
    return await databaseAdapter.create('SubscriptionPlan', {
      ...planData,
      planId
    });
  }

  /**
   * Update a plan
   * @param {string} id - Plan ID
   * @param {Object} updateData - Update data
   * @returns {Object} Updated plan
   */
  static async updatePlan(id, updateData) {
    const plan = await databaseAdapter.findById('SubscriptionPlan', id);
    if (!plan) {
      throw new Error('Plan not found');
    }
    return await databaseAdapter.findByIdAndUpdate('SubscriptionPlan', id, updateData, { new: true });
  }

  /**
   * Delete a plan
   * @param {string} id - Plan ID
   * @returns {Object} Deleted plan
   */
  static async deletePlan(id) {
    const plan = await databaseAdapter.findById('SubscriptionPlan', id);
    if (!plan) {
      throw new Error('Plan not found');
    }

    // Check if any active subscriptions use this plan
    const activeSubscriptions = await databaseAdapter.find('Subscription', {
      planId: plan.planId,
      status: { $in: ['active', 'trialing'] }
    });

    if (activeSubscriptions && activeSubscriptions.length > 0) {
      throw new Error('Cannot delete plan with active subscriptions');
    }

    return await databaseAdapter.findByIdAndDelete('SubscriptionPlan', id);
  }

  // Helper methods

  /**
   * Calculate period end date based on interval
   * @private
   */
  static _calculatePeriodEnd(startDate, interval) {
    const date = new Date(startDate);
    if (interval === 'year') {
      date.setFullYear(date.getFullYear() + 1);
    } else {
      date.setMonth(date.getMonth() + 1);
    }
    return date;
  }
}

module.exports = SubscriptionService;
