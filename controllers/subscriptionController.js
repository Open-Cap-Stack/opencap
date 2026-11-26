/**
 * Subscription Controller
 * Issue #115: Implement Subscription System
 *
 * API controller for subscription management including:
 * - Subscription CRUD operations
 * - Plan management
 * - Feature and usage checking
 */

const SubscriptionService = require('../services/subscriptionService');

// Issue #921: every single-record subscription handler below reached
// SubscriptionService by `:id` alone, with no comparison against the caller's
// company — a billing IDOR (read, modify, cancel, pause, resume, reactivate,
// renew another tenant's subscription) behind a role gate that only proves the
// caller is an admin at SOME company. Since #1007/#1008 `admin` is
// company-scoped, so `super_admin` is the only tier that may cross.
const {
  resolveTargetCompanyId,
  stripTenancyFields,
  isPlatformRole,
} = require('../middleware/companyScope');

/**
 * Issue #921: resolve the caller's company, or refuse.
 *
 * A company-scoped caller with no resolvable company gets nothing rather than
 * everything — the #834 falsy-fallback shape, and #1033's: an undefined
 * companyId flowing into a comparison or a filter matches far more than
 * intended rather than less.
 */
const scopeOrDeny = (req, res) => {
  // A platform role gets `null`, meaning "do not constrain the lookup", unless
  // it EXPLICITLY names a company. Calling resolveTargetCompanyId here looked
  // right and was wrong: it falls back to the operator's OWN
  // req.user.companyId, so a super_admin reaching for another tenant's
  // subscription would have been refused by the very ownership check being
  // added. Caught by the "lets a super_admin act across companies" cases —
  // without them this fix would have shipped having silently removed the
  // platform-operator path, the taxDocumentController/SPV.js trap.
  if (isPlatformRole(req.user?.role)) {
    return { ok: true, companyId: req.body?.companyId || req.query?.companyId || null };
  }

  const companyId = req.user?.companyId;
  if (!companyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return { ok: false };
  }
  return { ok: true, companyId };
};

/**
 * Create a new subscription
 */
exports.createSubscription = async (req, res) => {
  try {
    // Issue #921: `req.body` went to the service raw, and the service reads
    // `companyId` straight out of it — so an admin could provision a
    // subscription (any plan, any trial terms) FOR ANOTHER COMPANY, or bill a
    // competitor onto a plan they never chose. resolveTargetCompanyId honours
    // a client-named company for platform roles only.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    // stripTenancyFields removes every alias spelling, not just `companyId`,
    // so no alternate key can survive into the row and retenant it (#1161/
    // #1162's lesson, and the shared helper so there is one definition).
    const payload = { ...stripTenancyFields(req.body, req.user), companyId };

    const subscription = await SubscriptionService.createSubscription(payload);
    res.status(201).json(subscription);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get subscription by ID
 */
exports.getSubscription = async (req, res) => {
  try {
    const scope = scopeOrDeny(req, res);
    if (!scope.ok) return undefined;

    // 404 rather than 403 on a cross-company id: the existence of a billing
    // subscription for a named company is itself a disclosure, and subscription
    // ids are guessable (`SUB-` + 8 hex). Anti-enumeration, per #1037's
    // reasoning for tax documents.
    const subscription = await SubscriptionService.getSubscriptionById(
      req.params.id,
      { companyId: scope.companyId }
    );
    if (!subscription) {
      return res.status(404).json({ message: 'Subscription not found' });
    }
    return res.status(200).json(subscription);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

/**
 * Get subscriptions with filters
 */
exports.getSubscriptions = async (req, res) => {
  try {
    const companyId = resolveTargetCompanyId(req);
    const { status } = req.query;
    const filters = {};
    if (status) filters.status = status;

    const subscriptions = await SubscriptionService.getSubscriptionsByCompany(companyId, filters);
    res.status(200).json(subscriptions);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update subscription
 */
exports.updateSubscription = async (req, res) => {
  try {
    const scope = scopeOrDeny(req, res);
    if (!scope.ok) return undefined;

    // Strip tenancy from the update body as well as scoping the lookup. An
    // ownership check immediately above a write makes the handler read as
    // complete, so the payload never gets a second look — the recurring
    // #1161/#1162/#1168/#1170/#1174 shape. Without this, a caller who owns
    // subscription X could MOVE it to another company and keep billing it.
    const updates = stripTenancyFields(req.body, req.user);

    const subscription = await SubscriptionService.updateSubscription(
      req.params.id,
      updates,
      { companyId: scope.companyId }
    );
    return res.status(200).json(subscription);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
};

/**
 * Cancel subscription
 */
exports.cancelSubscription = async (req, res) => {
  try {
    const scope = scopeOrDeny(req, res);
    if (!scope.ok) return undefined;

    const { immediate, reason } = req.body;
    const subscription = await SubscriptionService.cancelSubscription(req.params.id, {
      immediate,
      reason,
      companyId: scope.companyId
    });
    return res.status(200).json(subscription);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
};

/**
 * Pause subscription
 */
exports.pauseSubscription = async (req, res) => {
  try {
    const scope = scopeOrDeny(req, res);
    if (!scope.ok) return undefined;

    const { resumeDate } = req.body;
    const subscription = await SubscriptionService.pauseSubscription(req.params.id, {
      resumeDate: resumeDate ? new Date(resumeDate) : undefined,
      companyId: scope.companyId
    });
    return res.status(200).json(subscription);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
};

/**
 * Resume subscription
 */
exports.resumeSubscription = async (req, res) => {
  try {
    const scope = scopeOrDeny(req, res);
    if (!scope.ok) return undefined;

    const subscription = await SubscriptionService.resumeSubscription(
      req.params.id,
      { companyId: scope.companyId }
    );
    return res.status(200).json(subscription);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
};

/**
 * Reactivate canceled subscription
 */
exports.reactivateSubscription = async (req, res) => {
  try {
    const scope = scopeOrDeny(req, res);
    if (!scope.ok) return undefined;

    const subscription = await SubscriptionService.reactivateSubscription(
      req.params.id,
      { companyId: scope.companyId }
    );
    return res.status(200).json(subscription);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
};

/**
 * Check feature access
 */
exports.checkFeatureAccess = async (req, res) => {
  try {
    // Issue #921: `companyId` came straight from the query with no comparison
    // against the caller — the #950 override shape, on three endpoints #921's
    // handler list does not mention. Reveals which paid features another
    // tenant has (i.e. their plan tier), and feeds entitlement decisions.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    const { feature } = req.query;
    const hasAccess = await SubscriptionService.checkFeatureAccess(companyId, feature);
    return res.status(200).json({ hasAccess, feature });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
};

/**
 * Check usage limit
 */
exports.checkUsageLimit = async (req, res) => {
  try {
    // Issue #921: same client-supplied companyId. Usage counts are derived
    // from real row counts (stakeholders, documents, …), so this leaked the
    // SIZE of another tenant's cap table and document set.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    const { limitType } = req.query;
    const usageStatus = await SubscriptionService.checkUsageLimit(companyId, limitType);
    return res.status(200).json(usageStatus);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
};

/**
 * Get subscription status
 */
exports.getSubscriptionStatus = async (req, res) => {
  try {
    // Issue #921: same client-supplied companyId — another tenant's plan,
    // billing period and trial state.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    const status = await SubscriptionService.getSubscriptionStatus(companyId);
    if (!status) {
      return res.status(404).json({ message: 'No subscription found' });
    }
    return res.status(200).json(status);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

/**
 * Process subscription renewal
 */
exports.processRenewal = async (req, res) => {
  try {
    // Issue #921: renewal CHARGES the subscription's company. Unscoped, an
    // admin could force-renew (and bill) another tenant. Not named in #921's
    // handler list but the same gap, found by reading the file rather than the
    // issue — #1187's lesson about trusting an issue's enumeration.
    const scope = scopeOrDeny(req, res);
    if (!scope.ok) return undefined;

    const subscription = await SubscriptionService.processRenewal(
      req.params.id,
      { companyId: scope.companyId }
    );
    return res.status(200).json(subscription);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
};

// Plan management endpoints

/**
 * Get all plans
 */
exports.getPlans = async (req, res) => {
  try {
    const { active } = req.query;
    const filters = {};
    if (active !== undefined) {
      filters.active = active === 'true';
    }
    const plans = await SubscriptionService.getAllPlans(filters);
    res.status(200).json(plans);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get plan by ID
 */
exports.getPlan = async (req, res) => {
  try {
    const plan = await SubscriptionService.getPlanById(req.params.id);
    if (!plan) {
      return res.status(404).json({ message: 'Plan not found' });
    }
    res.status(200).json(plan);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Create a new plan
 */
exports.createPlan = async (req, res) => {
  try {
    const plan = await SubscriptionService.createPlan(req.body);
    res.status(201).json(plan);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Update a plan
 */
exports.updatePlan = async (req, res) => {
  try {
    const plan = await SubscriptionService.updatePlan(req.params.id, req.body);
    res.status(200).json(plan);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Delete a plan
 */
exports.deletePlan = async (req, res) => {
  try {
    await SubscriptionService.deletePlan(req.params.id);
    res.status(200).json({ message: 'Plan deleted' });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};
