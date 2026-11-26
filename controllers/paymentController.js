/**
 * Payment Controller
 * Feature: Issue #116 - Integrate Payment Processing
 *
 * Handles HTTP requests for payment operations
 */

const paymentService = require('../services/paymentService');
const { assertCompanyOwnership, resolveTargetCompanyId,
  PLATFORM_ROLES,
  // Issue #1175: assertCustomerOwnership below used a raw
  // `ADMIN_ROLES.has(req.user?.role)` with no case normalisation, while
  // isAdminTier in this same file did it correctly. Importing the shared
  // predicate so there is one normalisation rather than a local toLowerCase()
  // that the next handler can forget again.
  isPlatformRole,
} = require('../middleware/companyScope');

// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const ADMIN_ROLES = PLATFORM_ROLES;

/**
 * Authorize an operation on a customer's payment methods (issue #943).
 *
 * The route only proves the caller holds a privileged role somewhere; it says
 * nothing about which tenant the `:customerId` in the URL belongs to. Resolve
 * the customer's owning company and compare it to the caller's own before any
 * read or mutation.
 *
 * Admin roles keep platform-wide access, matching assertCompanyOwnership().
 * An indeterminate owner (no payment or payment method on record for that
 * customer) is refused rather than allowed, so an unknown id can't be used to
 * slip past the check.
 *
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @param {string} customerId - Customer ID from the URL
 * @returns {Promise<boolean>} true if allowed; false once a 403/404 was sent
 */
const assertCustomerOwnership = async (req, res, customerId) => {
  // Issue #1175: this was `ADMIN_ROLES.has(req.user?.role)` — a raw .has() with
  // no case normalisation, against a Set whose members are lowercase only. A
  // stored 'Super_Admin' or 'SUPER_ADMIN' was therefore DENIED
  // addPaymentMethod/removePaymentMethod/getPaymentMethods/
  // setDefaultPaymentMethod. Fails closed, so a functional regression rather
  // than a leak — but it locks a real operator out of billing, which is how
  // #1252 presented at scale.
  //
  // middleware/companyScope.js documents this exact trap in its own header
  // ("a stored 'Super_Admin' or 'SUPER_ADMIN' would have been denied platform
  // access"), and isAdminTier further down THIS file already normalises
  // correctly. So the drift was local and one-sided, in a file that had the
  // right pattern twenty lines away.
  if (isPlatformRole(req.user?.role)) {
    return true;
  }

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return false;
  }

  const ownerCompanyId = await paymentService.getCustomerCompanyId(customerId);
  if (!ownerCompanyId) {
    res.status(404).json({ error: 'Customer not found' });
    return false;
  }

  if (ownerCompanyId !== callerCompanyId) {
    res.status(403).json({ error: 'Access denied: resource belongs to another company' });
    return false;
  }

  return true;
};

/**
 * Determine HTTP status code based on error message
 * @param {Error} error - Error object
 * @returns {number} HTTP status code
 */
const getErrorStatusCode = (error) => {
  const message = error.message.toLowerCase();

  if (message.includes('not found')) {
    return 404;
  }

  if (message.includes('required') ||
      message.includes('invalid') ||
      message.includes('must be') ||
      message.includes('exceeds') ||
      message.includes('expired') ||
      message.includes('only succeeded') ||
      message.includes('already') ||
      message.includes('not in pending') ||
      message.includes('not in processing')) {
    return 400;
  }

  return 500;
};

/**
 * Create a payment intent
 * POST /api/v1/payments/intents
 */
const createPaymentIntent = async (req, res, next) => {
  try {
    const { customerId, amount, currency, paymentMethod, description, metadata, invoiceId } = req.body;
    // The JWT already won over req.body.companyId here, but a caller with no
    // company scope of their own could still inject one and create a payment
    // under another tenant. resolveTargetCompanyId honours a body override only
    // for admin/super_admin (issue #943).
    const companyId = resolveTargetCompanyId(req);

    const payment = await paymentService.createPaymentIntent({
      companyId,
      customerId,
      amount,
      currency,
      paymentMethod,
      description,
      metadata,
      invoiceId
    });

    return res.status(201).json(payment);
  } catch (error) {
    console.error('Error creating payment intent:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: error.message });
  }
};

/**
 * Confirm a payment
 * POST /api/v1/payments/:id/confirm
 */
const confirmPayment = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ error: 'Payment ID is required' });
    }

    // Resolve the payment and check it belongs to the caller's company BEFORE
    // confirming it — confirmPayment mutates status, so the check has to come
    // first or it would be validating an already-changed row (issue #943).
    const existing = await paymentService.getPaymentById(id);
    if (!assertCompanyOwnership(req, res, existing)) return res;

    const payment = await paymentService.confirmPayment(id);
    return res.status(200).json(payment);
  } catch (error) {
    console.error('Error confirming payment:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: error.message });
  }
};

/**
 * Process a payment (capture)
 * POST /api/v1/payments/:id/process
 */
const processPayment = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ error: 'Payment ID is required' });
    }

    // Ownership check before the capture mutates anything (issue #943).
    const existing = await paymentService.getPaymentById(id);
    if (!assertCompanyOwnership(req, res, existing)) return res;

    const payment = await paymentService.processPayment(id);
    return res.status(200).json(payment);
  } catch (error) {
    console.error('Error processing payment:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: error.message });
  }
};

/**
 * Refund a payment
 * POST /api/v1/payments/:id/refund
 */
const refundPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { amount, reason } = req.body;

    if (!id) {
      return res.status(400).json({ error: 'Payment ID is required' });
    }

    // Ownership check before any money moves. A refund is irreversible from the
    // victim company's side, so this must gate the call, not follow it (#943).
    const existing = await paymentService.getPaymentById(id);
    if (!assertCompanyOwnership(req, res, existing)) return res;

    const options = {};
    if (amount !== undefined) options.amount = amount;
    if (reason) options.reason = reason;

    const refund = await paymentService.refundPayment(id, options);
    return res.status(200).json(refund);
  } catch (error) {
    console.error('Error refunding payment:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: error.message });
  }
};

/**
 * Get a payment by ID
 * GET /api/v1/payments/:id
 */
const getPayment = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ error: 'Payment ID is required' });
    }

    const payment = await paymentService.getPaymentById(id);
    // The route only proves the caller is privileged somewhere; confirm the
    // payment is actually theirs before returning it (issue #943).
    if (!assertCompanyOwnership(req, res, payment)) return res;

    return res.status(200).json(payment);
  } catch (error) {
    console.error('Error getting payment:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: error.message });
  }
};

/**
 * Get payment history
 * GET /api/v1/payments
 */
const getPaymentHistory = async (req, res, next) => {
  try {
    const { customerId, status, startDate, endDate, page, limit } = req.query;

    if (!customerId) {
      return res.status(400).json({ error: 'customerId is required' });
    }

    // `companyId` was resolved as `req.query.companyId || req.user.companyId`,
    // so any caller could read another tenant's payment history by supplying
    // that tenant's id. resolveTargetCompanyId honours the override only for
    // admin/super_admin and otherwise pins the filter to the JWT (issue #943,
    // same shape as #795).
    const resolvedCompanyId = resolveTargetCompanyId(req);

    // Issue #1029 (gap-4 shape, found in my own #943 fix): pinning the company
    // is not sufficient on its own. resolveTargetCompanyId returns null for a
    // non-admin with no JWT company, and getPaymentHistory builds its filter as
    // `if (companyId) filter.companyId = companyId` — so a null company means
    // NO company filter, i.e. every tenant's payment history for that customer.
    // A falsy scope must mean "nothing", never "everything".
    const isAdminTier = ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());
    if (!resolvedCompanyId && !isAdminTier) {
      return res.status(200).json({
        payments: [], totalCount: 0, currentPage: 1, totalPages: 0, limit: 0
      });
    }

    const result = await paymentService.getPaymentHistory({
      customerId,
      companyId: resolvedCompanyId,
      status,
      startDate,
      endDate,
      page: parseInt(page) || 1,
      limit: parseInt(limit) || 10
    });

    return res.status(200).json(result);
  } catch (error) {
    console.error('Error getting payment history:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: error.message });
  }
};

/**
 * Add a payment method
 * POST /api/v1/customers/:customerId/payment-methods
 */
const addPaymentMethod = async (req, res, next) => {
  try {
    const { customerId } = req.params;
    const { type, last4, brand, expiryMonth, expiryYear, billingDetails, metadata } = req.body;

    if (!customerId) {
      return res.status(400).json({ error: 'Customer ID is required' });
    }

    // A customer that has no payment or payment method on record yet has no
    // determinable owner, so assertCustomerOwnership would 404 and the first
    // method could never be added. Allow that first write, but stamp it with
    // the caller's own company so every later operation is scoped (issue #943).
    const existingOwner = await paymentService.getCustomerCompanyId(customerId);
    if (existingOwner && !(await assertCustomerOwnership(req, res, customerId))) {
      return res;
    }

    const method = await paymentService.addPaymentMethod({
      customerId,
      companyId: existingOwner || resolveTargetCompanyId(req),
      type,
      last4,
      brand,
      expiryMonth,
      expiryYear,
      billingDetails,
      metadata
    });

    return res.status(201).json(method);
  } catch (error) {
    console.error('Error adding payment method:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: error.message });
  }
};

/**
 * Remove a payment method
 * DELETE /api/v1/customers/:customerId/payment-methods/:methodId
 */
const removePaymentMethod = async (req, res, next) => {
  try {
    const { customerId, methodId } = req.params;

    if (!customerId) {
      return res.status(400).json({ error: 'Customer ID is required' });
    }

    if (!methodId) {
      return res.status(400).json({ error: 'Method ID is required' });
    }

    // Issue #943: this keyed purely off the URL params, so any privileged
    // caller could delete another tenant's stored payment method.
    if (!(await assertCustomerOwnership(req, res, customerId))) return res;

    const result = await paymentService.removePaymentMethod(methodId, customerId);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error removing payment method:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: error.message });
  }
};

/**
 * Get all payment methods for a customer
 * GET /api/v1/customers/:customerId/payment-methods
 */
const getPaymentMethods = async (req, res, next) => {
  try {
    const { customerId } = req.params;
    const { type } = req.query;

    if (!customerId) {
      return res.status(400).json({ error: 'Customer ID is required' });
    }

    // Issue #943: confirm the customer is this company's before listing their
    // stored cards / bank accounts.
    if (!(await assertCustomerOwnership(req, res, customerId))) return res;

    const options = {};
    if (type) options.type = type;

    const methods = await paymentService.getPaymentMethods(customerId, options);
    return res.status(200).json(methods);
  } catch (error) {
    console.error('Error getting payment methods:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: error.message });
  }
};

/**
 * Set default payment method
 * PUT /api/v1/customers/:customerId/payment-methods/:methodId/default
 */
const setDefaultPaymentMethod = async (req, res, next) => {
  try {
    const { customerId, methodId } = req.params;

    if (!customerId) {
      return res.status(400).json({ error: 'Customer ID is required' });
    }

    if (!methodId) {
      return res.status(400).json({ error: 'Method ID is required' });
    }

    // Issue #943: changing which method is default redirects where another
    // tenant's charges land, so it needs the same ownership check.
    if (!(await assertCustomerOwnership(req, res, customerId))) return res;

    const result = await paymentService.setDefaultPaymentMethod(methodId, customerId);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error setting default payment method:', error);
    const statusCode = getErrorStatusCode(error);
    return res.status(statusCode).json({ error: error.message });
  }
};

/**
 * Handle Stripe webhooks
 * POST /api/v1/webhooks/stripe
 *
 * DEPRECATED: Use /api/v1/billing/webhook instead.
 * This endpoint verifies Stripe signatures. Requires express.raw() middleware.
 */
const handleWebhook = async (req, res, next) => {
  try {
    const stripeService = require('../services/stripeService');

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

    const result = await paymentService.handleWebhook(event);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error handling webhook:', error);
    return res.status(200).json({ received: true, error: error.message });
  }
};

module.exports = {
  createPaymentIntent,
  confirmPayment,
  processPayment,
  refundPayment,
  getPayment,
  getPaymentHistory,
  addPaymentMethod,
  removePaymentMethod,
  getPaymentMethods,
  setDefaultPaymentMethod,
  handleWebhook
};
