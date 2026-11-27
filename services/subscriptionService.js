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
    const subscription = await databaseAdapter.findOne('Subscription', {
      companyId,
      status: { $in: ['active', 'trialing'] }
    });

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
    const subscription = await databaseAdapter.findOne('Subscription', {
      companyId,
      status: { $in: ['active', 'trialing'] }
    });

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
    let currentUsage = 0;
    const modelMap = {
      stakeholders: 'Stakeholder',
      documents: 'Document',
      users: 'User'
    };

    if (modelMap[limitType]) {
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
    const subscription = await databaseAdapter.findOne('Subscription', {
      companyId,
      status: { $in: ['active', 'trialing', 'past_due', 'paused'] }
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
