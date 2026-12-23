/**
 * Billing Controller
 * Issue #201: Enhance Billing Dashboard APIs
 *
 * HTTP endpoints for billing management including:
 * - Current plan retrieval
 * - Usage metrics
 * - Invoice management
 * - Payment methods
 * - Plan changes
 * - Stripe integration (checkout, webhooks, setup intents)
 */

const BillingService = require('../services/billingService');
const stripeService = require('../services/stripeService');
const { getAllPlans, getPlanById } = require('../config/stripe');
const analyticsService = require('../services/analyticsService');
const { isPlatformRole } = require('../middleware/companyScope');

/**
 * Determine appropriate HTTP status code based on error message
 * @param {Error} error - The error object
 * @returns {number} HTTP status code
 */
/**
 * Patterns that mark an error message as safe to return to the client.
 *
 * These are this codebase's own validation and not-found messages, which the
 * frontend relies on and which getErrorStatusCode() already keys its status
 * code off. Anything that does NOT match is treated as internal.
 */
const CLIENT_SAFE_ERROR_PATTERNS = [
  /not found/i,
  /not configured/i,
  /required/i,
  /invalid/i,
  /cannot/i,
  /no active/i,
  /already on/i,
  /not completed/i,
  /unauthorized/i,
  /forbidden/i
];

/**
 * Reduce an error to something safe to send to a client (issue #993).
 *
 * Every handler in this file answered with `error.message` verbatim. Those
 * messages include third-party text we do not control: when the live Stripe
 * key expired (#986), the API returned
 * `Expired API Key provided: sk_live_****...NfEtAK` and the billing page
 * rendered it to the end user — disclosing a partial live secret key and
 * internal failure detail to anyone who clicked Upgrade.
 *
 * Our own validation and not-found messages are still passed through, since
 * they are useful and the frontend displays them deliberately. Anything else
 * becomes a generic message, with the real error left to the server logs.
 *
 * @param {Error} error - The caught error
 * @param {number} statusCode - The status code already derived from it
 * @returns {string} A message safe to return to the client
 */
function clientSafeErrorMessage(error, statusCode) {
  const message = String(error?.message || '');

  // Never echo anything that looks like a credential, whatever else matches.
  if (/sk_live|sk_test|rk_live|rk_test|whsec_|Bearer\s/i.test(message)) {
    return 'Billing is temporarily unavailable. Please try again later.';
  }

  if (CLIENT_SAFE_ERROR_PATTERNS.some((re) => re.test(message))) {
    return message;
  }

  // A 5xx is by definition not the caller's problem to debug.
  if (statusCode >= 500) {
    return 'Billing is temporarily unavailable. Please try again later.';
  }

  return 'Unable to complete the billing request.';
}

function getErrorStatusCode(error) {
  const message = error.message.toLowerCase();

  if (message.includes('not found')) {
    return 404;
  }
  if (message.includes('not configured')) {
    return 503;
  }
  if (message.includes('required') || message.includes('invalid') || message.includes('cannot') ||
      message.includes('no active') || message.includes('already on') || message.includes('not completed')) {
    return 400;
  }
  if (message.includes('unauthorized') || message.includes('forbidden')) {
    return 403;
  }

  return 500;
}

/**
 * Issues #1290 / #1335: confirm a Stripe checkout session belongs to the
 * caller's company before acting on it.
 *
 * `getCheckoutSession` (read) and `verifyCheckoutSession` (write) were the only
 * two handlers in this file that took a client-supplied key — `sessionId` — and
 * never compared it to the caller's own company. Every other handler derives
 * `companyId` strictly from the JWT (the #951/#993 convention), so these were
 * the exceptions, not the rule.
 *
 * One resolver rather than a check per handler, deliberately: two hand-rolled
 * copies of the same comparison in one file is exactly the drift #984
 * documents, and the write-side sibling (#1335) was filed separately from the
 * read-side (#1290) precisely because the first fix did not generalise.
 *
 * The session's owning company is read from `metadata.companyId`, which
 * `billingService.createCheckoutSession` stamps at creation
 * (`metadata: { companyId }`) and which `_syncSubscriptionFromStripe` already
 * trusts as authoritative. So this adds no new source of truth; it checks the
 * one already in use.
 *
 * Returns the session on success. On failure it has already answered, and the
 * caller must return immediately.
 *
 * 404, not 403, when the session belongs to another company: a 403 would
 * confirm that a given `cs_...` token is real and tell the caller it belongs to
 * someone else. Both issues note these ids are long random tokens rather than
 * enumerable, so the practical gain is small — but an attacker who has one
 * leaked id should not also learn whether it is still valid, and this matches
 * the anti-enumeration shape used for by-id lookups elsewhere in the codebase.
 */
async function resolveOwnedCheckoutSession(req, res, sessionId) {
  const session = await stripeService.retrieveCheckoutSession(sessionId);

  // A session Stripe does not know is a 404 regardless of tenancy.
  if (!session) {
    res.status(404).json({ error: 'Checkout session not found' });
    return null;
  }

  // Platform roles legitimately act across companies (#1007) — and only
  // platform roles, which no longer includes plain `admin`.
  if (isPlatformRole(req.user?.role)) {
    return session;
  }

  const callerCompanyId = req.user?.companyId;
  const sessionCompanyId = session.metadata?.companyId;

  // Deny when tenancy cannot be established on EITHER side rather than
  // defaulting open — #970's rule. A session with no `metadata.companyId` is
  // unattributable, which `billingService.verifyCheckoutSession` already
  // treats as an error ('Invalid session: missing companyId').
  if (!callerCompanyId || !sessionCompanyId ||
      String(sessionCompanyId) !== String(callerCompanyId)) {
    res.status(404).json({ error: 'Checkout session not found' });
    return null;
  }

  return session;
}

/**
 * Get current subscription plan
 * GET /api/v1/billing/current-plan
 */
async function getCurrentPlan(req, res) {
  try {
    // Issue #951: this fell back to a client-supplied `req.query.companyId`
    // whenever the JWT had none, so a caller with no company scope could read
    // another tenant's billing data by naming it. Every other handler in this
    // file derives the company strictly from the JWT; these now match.
    const companyId = req.user?.companyId;

    // Return default free plan if no companyId
    if (!companyId) {
      return res.status(200).json({
        plan: {
          planId: 'free',
          planName: 'Free',
          status: 'active',
          features: ['Basic features', 'Limited storage'],
          limits: { stakeholders: 10, documents: 100, storage: '1GB' }
        }
      });
    }

    const planData = await BillingService.getCurrentPlan(companyId);

    if (!planData) {
      // Return default free plan if no subscription found
      return res.status(200).json({
        plan: {
          planId: 'free',
          planName: 'Free',
          status: 'active',
          features: ['Basic features', 'Limited storage'],
          limits: { stakeholders: 10, documents: 100, storage: '1GB' }
        }
      });
    }

    return res.status(200).json({ plan: planData });
  } catch (error) {
    console.error('Error getting current plan:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Get usage metrics
 * GET /api/v1/billing/usage
 */
async function getUsageMetrics(req, res) {
  try {
    // Issue #951: this fell back to a client-supplied `req.query.companyId`
    // whenever the JWT had none, so a caller with no company scope could read
    // another tenant's billing data by naming it. Every other handler in this
    // file derives the company strictly from the JWT; these now match.
    const companyId = req.user?.companyId;

    // Return default empty usage if no companyId
    if (!companyId) {
      return res.status(200).json({
        usage: {
          stakeholders: { used: 0, limit: 10 },
          documents: { used: 0, limit: 100 },
          storage: { used: 0, limit: 1073741824 },
          apiCalls: { used: 0, limit: 1000 }
        }
      });
    }

    const usage = await BillingService.getUsageMetrics(companyId);
    return res.status(200).json({ usage });
  } catch (error) {
    console.error('Error getting usage metrics:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Get invoices with pagination and filtering
 * GET /api/v1/billing/invoices
 */
async function getInvoices(req, res) {
  try {
    // Issue #951: this fell back to a client-supplied `req.query.companyId`
    // whenever the JWT had none, so a caller with no company scope could read
    // another tenant's billing data by naming it. Every other handler in this
    // file derives the company strictly from the JWT; these now match.
    const companyId = req.user?.companyId;

    // Return empty invoices if no companyId
    if (!companyId) {
      return res.status(200).json({
        invoices: [],
        pagination: { page: 1, limit: 10, total: 0, pages: 0 }
      });
    }

    const options = {
      page: parseInt(req.query.page) || 1,
      limit: parseInt(req.query.limit) || 10,
      status: req.query.status,
      startDate: req.query.startDate,
      endDate: req.query.endDate
    };

    const result = await BillingService.getInvoices(companyId, options);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error getting invoices:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Get invoice by ID
 * GET /api/v1/billing/invoices/:id
 */
async function getInvoiceById(req, res) {
  try {
    const invoiceId = req.params.id;

    if (!invoiceId) {
      return res.status(400).json({ error: 'Invoice ID is required' });
    }

    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const invoice = await BillingService.getInvoiceById(invoiceId, companyId);
    return res.status(200).json({ invoice });
  } catch (error) {
    console.error('Error getting invoice:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Download invoice as PDF
 * GET /api/v1/billing/invoices/:id/download
 */
async function downloadInvoice(req, res) {
  try {
    const invoiceId = req.params.id;

    if (!invoiceId) {
      return res.status(400).json({ error: 'Invoice ID is required' });
    }

    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const { buffer, filename } = await BillingService.generateInvoicePDF(invoiceId, companyId);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(buffer);
  } catch (error) {
    console.error('Error downloading invoice:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Create a new invoice
 * POST /api/v1/billing/invoices
 */
async function createInvoice(req, res) {
  try {
    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const invoiceData = {
      ...req.body,
      companyId,
      createdBy: req.user?.userId
    };

    const invoice = await BillingService.createInvoice(invoiceData);
    return res.status(201).json(invoice);
  } catch (error) {
    console.error('Error creating invoice:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Update an invoice
 * PUT /api/v1/billing/invoices/:id
 */
async function updateInvoice(req, res) {
  try {
    const invoiceId = req.params.id;

    if (!invoiceId) {
      return res.status(400).json({ error: 'Invoice ID is required' });
    }

    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const invoice = await BillingService.updateInvoice(invoiceId, companyId, req.body);
    return res.status(200).json(invoice);
  } catch (error) {
    console.error('Error updating invoice:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Get payment methods
 * GET /api/v1/billing/payment-methods
 */
async function getPaymentMethods(req, res) {
  try {
    // Issue #951: this fell back to a client-supplied `req.query.companyId`
    // whenever the JWT had none, so a caller with no company scope could read
    // another tenant's billing data by naming it. Every other handler in this
    // file derives the company strictly from the JWT; these now match.
    const companyId = req.user?.companyId;

    // Return empty payment methods if no companyId
    if (!companyId) {
      return res.status(200).json({ paymentMethods: [] });
    }

    const methods = await BillingService.getPaymentMethods(companyId);
    return res.status(200).json({ paymentMethods: methods });
  } catch (error) {
    console.error('Error getting payment methods:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Add a payment method
 * POST /api/v1/billing/payment-methods
 */
async function addPaymentMethod(req, res) {
  try {
    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const { stripePaymentMethodId, setAsDefault } = req.body;

    let method;
    if (stripePaymentMethodId && stripeService.isConfigured()) {
      // Stripe-integrated flow
      method = await BillingService.syncPaymentMethodFromStripe(
        companyId,
        stripePaymentMethodId,
        setAsDefault
      );
    } else {
      // Legacy flow
      method = await BillingService.addPaymentMethod(companyId, req.body);
    }

    return res.status(201).json(method);
  } catch (error) {
    console.error('Error adding payment method:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Remove a payment method
 * DELETE /api/v1/billing/payment-methods/:id
 */
async function removePaymentMethod(req, res) {
  try {
    const methodId = req.params.id;

    if (!methodId) {
      return res.status(400).json({ error: 'Payment method ID is required' });
    }

    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const result = stripeService.isConfigured()
      ? await BillingService.removePaymentMethodViaStripe(companyId, methodId)
      : await BillingService.removePaymentMethod(companyId, methodId);

    return res.status(200).json(result);
  } catch (error) {
    console.error('Error removing payment method:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Set default payment method
 * POST /api/v1/billing/payment-methods/:id/set-default
 */
async function setDefaultPaymentMethod(req, res) {
  try {
    const methodId = req.params.id;

    if (!methodId) {
      return res.status(400).json({ error: 'Payment method ID is required' });
    }

    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const result = await BillingService.setDefaultPaymentMethod(companyId, methodId);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error setting default payment method:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Upgrade subscription plan
 * POST /api/v1/billing/upgrade
 */
async function upgradePlan(req, res) {
  try {
    const { planId } = req.body;

    if (!planId) {
      return res.status(400).json({ error: 'planId is required' });
    }

    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const result = await BillingService.upgradePlan(companyId, planId);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error upgrading plan:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Downgrade subscription plan
 * POST /api/v1/billing/downgrade
 */
async function downgradePlan(req, res) {
  try {
    const { planId } = req.body;

    if (!planId) {
      return res.status(400).json({ error: 'planId is required' });
    }

    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const result = await BillingService.downgradePlan(companyId, planId);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error downgrading plan:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Get payment history
 * GET /api/v1/billing/payment-history
 */
async function getPaymentHistory(req, res) {
  try {
    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const options = {
      page: parseInt(req.query.page) || 1,
      limit: parseInt(req.query.limit) || 10,
      startDate: req.query.startDate,
      endDate: req.query.endDate
    };

    const result = await BillingService.getPaymentHistory(companyId, options);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error getting payment history:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Create Stripe Checkout Session
 * POST /api/v1/billing/checkout-session
 */
async function createCheckoutSession(req, res) {
  try {
    if (!stripeService.isConfigured()) {
      return res.status(503).json({
        error: 'Stripe is not configured. Please set STRIPE_SECRET_KEY environment variable.'
      });
    }

    const { priceId, price_id, successUrl, success_url, cancelUrl, cancel_url } = req.body;
    const finalPriceId = priceId || price_id;
    const finalSuccessUrl = successUrl || success_url;
    const finalCancelUrl = cancelUrl || cancel_url;

    if (!finalPriceId) {
      return res.status(400).json({ error: 'priceId is required' });
    }

    if (!finalSuccessUrl || !finalCancelUrl) {
      return res.status(400).json({ error: 'successUrl and cancelUrl are required' });
    }

    // Resolve plan name to Stripe price ID if needed
    let resolvedPriceId = finalPriceId;
    if (finalPriceId && !finalPriceId.startsWith('price_')) {
      const plan = getPlanById(finalPriceId);
      if (!plan) {
        return res.status(400).json({ error: `Unknown plan: '${finalPriceId}'. Valid plans: free, starter, professional, enterprise` });
      }
      if (!plan.stripePriceId) {
        return res.status(503).json({ error: `Stripe prices not configured for plan '${finalPriceId}'. Contact support.` });
      }
      resolvedPriceId = plan.stripePriceId;
    }

    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const result = await BillingService.createCheckoutSession(
      companyId,
      resolvedPriceId,
      finalSuccessUrl,
      finalCancelUrl,
      {
        email: req.user?.email,
        name: req.user?.name,
        userId: req.user?.userId
      }
    );

    // Track begin_checkout conversion (fire-and-forget)
    const userId = req.user?.userId || companyId;
    analyticsService.trackBeginCheckout(userId, finalPriceId, result.amount || 0).catch(() => {});

    return res.status(200).json(result);
  } catch (error) {
    console.error('Error creating checkout session:', error);

    // Issue #993: this is the exact path that surfaced
    // `Expired API Key provided: sk_live_****...NfEtAK` to the end user on
    // /billing when the live key expired (#986). A StripeInvalidRequestError
    // is Stripe telling US that OUR request or OUR credentials were wrong —
    // never something the customer can act on, and never safe to echo.
    if (error.type === 'StripeInvalidRequestError') {
      return res.status(400).json({ error: clientSafeErrorMessage(error, 400) });
    }

    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Verify Checkout Session
 * POST /api/v1/billing/verify-session
 */
async function verifyCheckoutSession(req, res) {
  try {
    const { sessionId } = req.body;

    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required' });
    }

    // Issue #1335: the write-side sibling of #1290. This delegates to
    // BillingService.verifyCheckoutSession, which reads the session's own
    // metadata.companyId and calls _syncSubscriptionFromStripe against it — so
    // an uninvolved caller holding a leaked `cs_...` id could force ANOTHER
    // company's Subscription row to resync from Stripe at a time of their
    // choosing, and have that company's id confirmed back in the response.
    //
    // Checked in the controller rather than in BillingService, because the sync
    // it performs is shared with the webhook path:
    // `_handleCheckoutCompleted` (billingService:1275) reaches the same
    // `_syncSubscriptionFromStripe` with no `req.user` to compare against, being
    // authenticated by Stripe signature instead. A tenancy check pushed down
    // into the service would either break that path or need a bypass flag
    // threaded through it — so the request-scoped check belongs where the
    // request is.
    if (!(await resolveOwnedCheckoutSession(req, res, sessionId))) return;

    const result = await BillingService.verifyCheckoutSession(sessionId);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error verifying checkout session:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Cancel subscription
 * POST /api/v1/billing/cancel
 */
async function cancelSubscription(req, res) {
  try {
    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const { cancelAtPeriodEnd = true } = req.body;
    const result = await BillingService.cancelSubscription(companyId, cancelAtPeriodEnd);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error cancelling subscription:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Reactivate subscription
 * POST /api/v1/billing/reactivate
 */
async function reactivateSubscription(req, res) {
  try {
    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const result = await BillingService.reactivateSubscription(companyId);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error reactivating subscription:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Create Setup Intent for payment method collection
 * POST /api/v1/billing/setup-intent
 */
async function createSetupIntent(req, res) {
  try {
    if (!stripeService.isConfigured()) {
      return res.status(503).json({ error: 'Stripe is not configured' });
    }

    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const result = await BillingService.createSetupIntent(
      companyId,
      req.user?.email,
      req.user?.name
    );

    return res.status(200).json(result);
  } catch (error) {
    console.error('Error creating setup intent:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Handle Stripe Webhook
 * POST /api/v1/billing/webhook
 * NOTE: No auth middleware - uses Stripe signature verification
 */
async function handleStripeWebhook(req, res) {
  try {
    if (!stripeService.isConfigured()) {
      return res.status(503).json({ error: 'Stripe is not configured' });
    }

    const signature = req.headers['stripe-signature'];

    if (!signature) {
      return res.status(400).json({ error: 'Missing stripe-signature header' });
    }

    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!webhookSecret) {
      return res.status(500).json({ error: 'Webhook secret not configured' });
    }

    let event;
    try {
      event = stripeService.constructEvent(req.body, signature, webhookSecret);
    } catch (err) {
      console.error('Webhook signature verification failed:', err.message);
      return res.status(400).json({ error: 'Invalid signature' });
    }

    let result;
    try {
      result = await BillingService.handleWebhookEvent(event);
    } catch (processingError) {
      // A processing failure (e.g. a transient ZeroDB write error) must come
      // back as 5xx so Stripe retries the SAME event — returning 200 here
      // tells Stripe delivery succeeded, so it never retries and the event
      // is lost for good. handleWebhookEvent has already recorded the
      // failure (WebhookEvent.markFailed) before rethrowing, and
      // recordEvent() resets that row on the next attempt rather than
      // inserting a duplicate, so this is safe to retry indefinitely.
      console.error('Webhook event processing failed, returning 5xx for Stripe to retry:', processingError);
      return res.status(502).json({ error: 'Webhook processing failed, please retry' });
    }

    // Track purchase conversion for completed checkouts (fire-and-forget) —
    // best-effort analytics, must never turn a successfully processed event
    // into a retry.
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const webhookUserId = session.metadata?.userId || session.metadata?.companyId || session.customer;
      const planId = session.metadata?.planId || session.metadata?.priceId || 'unknown';
      const amount = (session.amount_total || 0) / 100;
      const transactionId = session.subscription || session.id;
      analyticsService.trackPurchase(webhookUserId, planId, amount, transactionId).catch(() => {});
    }

    return res.status(200).json({ received: true, ...result });
  } catch (error) {
    // Anything here happened BEFORE event processing (signature/config
    // checks above already return their own specific status), so this is an
    // unexpected bug in this handler itself, not a Stripe delivery issue —
    // 500 so it is visible rather than silently acknowledged.
    console.error('Webhook handler error:', error);
    return res.status(500).json({ error: clientSafeErrorMessage(error, 500) });
  }
}

/**
 * Get available subscription plans
 * GET /api/v1/billing/plans
 */
async function getPlans(req, res) {
  try {
    const plans = getAllPlans();
    return res.status(200).json({ plans });
  } catch (error) {
    console.error('Error getting plans:', error);
    return res.status(500).json({ error: clientSafeErrorMessage(error, 500) });
  }
}

/**
 * Create a Stripe Customer Portal session
 * POST /api/v1/billing/customer-portal
 */
async function createCustomerPortalSession(req, res) {
  try {
    if (!stripeService.isConfigured()) {
      return res.status(503).json({ error: 'Stripe is not configured' });
    }

    const companyId = req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const customer = await BillingService.getOrCreateStripeCustomer(
      companyId,
      req.user?.email,
      req.user?.name
    );

    const returnUrl = req.body.returnUrl || `${req.headers.origin || 'http://localhost:5173'}/app/billing`;

    const stripe = stripeService.getStripe();
    const portalSession = await stripe.billingPortal.sessions.create({
      customer: customer.stripeCustomerId,
      return_url: returnUrl
    });

    return res.status(200).json({ url: portalSession.url });
  } catch (error) {
    console.error('Error creating customer portal session:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

/**
 * Get checkout session details
 * GET /api/v1/billing/checkout-session/:sessionId
 */
async function getCheckoutSession(req, res) {
  try {
    if (!stripeService.isConfigured()) {
      return res.status(503).json({ error: 'Stripe is not configured' });
    }

    const { sessionId } = req.params;

    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required' });
    }

    // Issue #1290: this returned the session to any caller holding the id, with
    // no company comparison — exposing another tenant's customer email,
    // subscription id and payment amount.
    const session = await resolveOwnedCheckoutSession(req, res, sessionId);
    if (!session) return;

    return res.status(200).json({
      session: {
        id: session.id,
        status: session.status,
        paymentStatus: session.payment_status,
        customerEmail: session.customer_details?.email,
        amountTotal: session.amount_total ? session.amount_total / 100 : null,
        currency: session.currency,
        subscriptionId: session.subscription,
        createdAt: new Date(session.created * 1000).toISOString()
      }
    });
  } catch (error) {
    console.error('Error getting checkout session:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: clientSafeErrorMessage(error, statusCode) });
  }
}

module.exports = {
  getCurrentPlan,
  getUsageMetrics,
  getInvoices,
  getInvoiceById,
  downloadInvoice,
  createInvoice,
  updateInvoice,
  getPaymentMethods,
  addPaymentMethod,
  removePaymentMethod,
  setDefaultPaymentMethod,
  upgradePlan,
  downgradePlan,
  getPaymentHistory,
  createCheckoutSession,
  verifyCheckoutSession,
  cancelSubscription,
  reactivateSubscription,
  createSetupIntent,
  handleStripeWebhook,
  getPlans,
  createCustomerPortalSession,
  getCheckoutSession
};
