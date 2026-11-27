/**
 * Payment Service
 * Feature: Issue #116 - Integrate Payment Processing
 *
 * Business logic for payment processing operations
 * Stripe-style API with mocked implementation for testing
 */

const zerodbService = require('./zerodbService');
const { v4: uuidv4 } = require('uuid');
// Issue #1939: every money figure read back from a ZeroDB row is coerced
// before it is compared or summed. Declared `type: 'number'` fields come back
// as STRINGS (#1220, measured on live data; #1189 on why nothing enforces the
// type), so `+` concatenates and `>=` compares lexicographically. The shared
// helper rather than a local `Number()` — #1784/#1799 made this one rule after
// six local copies drifted, and #1892 established it for this defect family.
const { numericField } = require('../utils/numericField');

// Valid currencies
const validCurrencies = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CNY', 'INR', 'CHF', 'BRL'];

// Valid payment method types
const validPaymentMethodTypes = ['card', 'bank_account'];

// Valid payment statuses
const validPaymentStatuses = ['pending', 'processing', 'succeeded', 'failed', 'refunded'];

// Webhook event types we handle
const handledWebhookEvents = [
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'charge.refunded',
  'charge.refund.updated'
];

/**
 * Generate a unique payment ID
 * @returns {string} Payment ID
 */
const generatePaymentId = () => `pay_${uuidv4().replace(/-/g, '').substring(0, 24)}`;

/**
 * Generate a unique payment method ID
 * @returns {string} Payment method ID
 */
const generateMethodId = () => `pm_${uuidv4().replace(/-/g, '').substring(0, 24)}`;

/**
 * Generate a mock Stripe payment intent ID
 * @returns {string} Payment intent ID
 */
const generateStripePaymentIntentId = () => `pi_${uuidv4().replace(/-/g, '').substring(0, 24)}`;

/**
 * Generate a unique refund ID
 * @returns {string} Refund ID
 */
const generateRefundId = () => `re_${uuidv4().replace(/-/g, '').substring(0, 24)}`;

/**
 * Validate required fields
 * @param {Object} data - Data to validate
 * @param {Array} requiredFields - Required field names
 * @throws {Error} If required field is missing
 */
const validateRequired = (data, requiredFields) => {
  for (const field of requiredFields) {
    if (data[field] === undefined || data[field] === null) {
      throw new Error(`${field} is required`);
    }
  }
};

/**
 * Validate currency code
 * @param {string} currency - Currency code
 * @throws {Error} If currency is invalid
 */
const validateCurrency = (currency) => {
  if (!validCurrencies.includes(currency.toUpperCase())) {
    throw new Error(`Invalid currency code: ${currency}`);
  }
};

/**
 * Check if card is expired
 * @param {number} month - Expiry month
 * @param {number} year - Expiry year
 * @returns {boolean} Whether card is expired
 */
const isCardExpired = (month, year) => {
  const now = new Date();
  const expiry = new Date(year, month, 0); // Last day of expiry month
  return now > expiry;
};

class PaymentService {
  /**
   * Create a payment intent
   * @param {Object} data - Payment data
   * @param {string} data.companyId - Company ID
   * @param {string} data.customerId - Customer ID
   * @param {number} data.amount - Amount in smallest currency unit (cents)
   * @param {string} data.currency - Currency code
   * @param {string} data.paymentMethod - Payment method type
   * @param {string} [data.description] - Payment description
   * @param {Object} [data.metadata] - Additional metadata
   * @returns {Object} Created payment intent
   */
  async createPaymentIntent(data) {
    try {
      // Validate required fields
      validateRequired(data, ['companyId', 'customerId', 'amount', 'currency', 'paymentMethod']);

      // Validate amount
      if (typeof data.amount !== 'number' || data.amount <= 0) {
        throw new Error('Amount must be a positive number');
      }

      // Validate currency
      validateCurrency(data.currency);

      const paymentId = generatePaymentId();
      const stripePaymentIntentId = generateStripePaymentIntentId();

      const paymentData = {
        paymentId,
        companyId: data.companyId,
        customerId: data.customerId,
        amount: data.amount,
        currency: data.currency.toUpperCase(),
        status: 'pending',
        paymentMethod: data.paymentMethod,
        stripePaymentIntentId,
        description: data.description || '',
        metadata: data.metadata || {},
        refundedAmount: 0,
        receiptUrl: null,
        invoiceId: data.invoiceId || null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      const result = await zerodbService.insertRow('payments', paymentData);
      const createdPayment = result.rows && result.rows[0] ? result.rows[0] : paymentData;

      return createdPayment;
    } catch (error) {
      if (error.message.includes('is required') ||
          error.message.includes('Amount must') ||
          error.message.includes('Invalid currency')) {
        throw error;
      }
      throw new Error('Failed to create payment intent');
    }
  }

  /**
   * Confirm a pending payment
   * @param {string} paymentId - Payment ID
   * @returns {Object} Confirmed payment
   */
  async confirmPayment(paymentId) {
    // Get existing payment
    const payments = await zerodbService.queryTable('payments', {
      filter: { paymentId }
    });

    if (!payments || payments.length === 0) {
      throw new Error('Payment not found');
    }

    const payment = payments[0];

    if (payment.status !== 'pending') {
      throw new Error('Payment is not in pending status');
    }

    // Update status to processing (simulating Stripe confirmation)
    await zerodbService.updateRows('payments', {
      filter: { paymentId },
      update: {
        $set: {
          status: 'processing',
          updatedAt: new Date().toISOString()
        }
      }
    });

    // Return updated payment
    const updatedPayments = await zerodbService.queryTable('payments', {
      filter: { paymentId }
    });

    return updatedPayments[0];
  }

  /**
   * Process a payment (simulate Stripe capture)
   * @param {string} paymentId - Payment ID
   * @returns {Object} Processed payment
   */
  async processPayment(paymentId) {
    try {
      // Get existing payment
      const payments = await zerodbService.queryTable('payments', {
        filter: { paymentId }
      });

      if (!payments || payments.length === 0) {
        throw new Error('Payment not found');
      }

      const payment = payments[0];

      if (payment.status !== 'processing') {
        throw new Error('Payment is not in processing status');
      }

      // Simulate payment processing (would call Stripe in production)
      // For testing, we'll simulate success
      const receiptUrl = `https://receipts.opencap.io/${paymentId}`;

      await zerodbService.updateRows('payments', {
        filter: { paymentId },
        update: {
          $set: {
            status: 'succeeded',
            receiptUrl,
            processedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        }
      });

      // Return updated payment
      const updatedPayments = await zerodbService.queryTable('payments', {
        filter: { paymentId }
      });

      return updatedPayments[0];
    } catch (error) {
      if (error.message.includes('Payment not found') ||
          error.message.includes('not in processing')) {
        throw error;
      }
      throw new Error('Payment processing failed');
    }
  }

  /**
   * Refund a payment
   *
   * Issue #1939: every money figure here is coerced before it is compared or
   * summed. Same family as #1892 (`Webhook`, `ScheduledReport`,
   * `ScheduledTrigger`, `WebhookDelivery`), one service over and on a path
   * that moves real money.
   *
   * THE DATA REALITY. `models/Payment.js:49` declares
   * `refundedAmount: { type: 'number', default: 0 }`, but #1220 measured
   * against live production rows that ZeroDB returns declared-numeric fields
   * as STRINGS, and #1189 records that the base model enforces no types on
   * read. `|| 0` guards absence, not type. `options.amount` is a second
   * untyped source: it arrives from `req.body` untouched
   * (`controllers/paymentController.js:212`), so it can be a JSON string.
   *
   * TWO INDEPENDENT DEFECTS THIS FIXES, plus one consequence of the first. Each
   * of the two failed on its own:
   *
   * 1. The running total CONCATENATED, and stranded the money.
   *      ('2000' + 1000) -> '20001000';  '20001000' >= 10000 -> true
   *    A $2,000-then-$1,000 partial refund on a $10,000 payment wrote
   *    `refundedAmount: '20001000'` AND flipped `status` to `'refunded'`,
   *    after which the already-refunded guard refused every further attempt.
   *    The remaining $7,000 became permanently unrefundable through this API.
   *    Not a cosmetic corruption: money the customer is owed.
   *
   * 2. The already-refunded guard was LEXICOGRAPHIC, and systematically wrong.
   *    Both operands come from the same row, so both are strings:
   *      '2000' >= '10000' -> true    '900' >= '1000' -> true
   *    A shorter numeric string sorts before a longer one regardless of
   *    magnitude (`utils/numericField.js` documents the bias), so ANY payment
   *    whose refunded total has fewer digits than its amount read as fully
   *    refunded — an independent second route to the same stranded money,
   *    reachable with no concatenation having happened.
   *
   * 3. The status transition compared the sum against a possibly-string
   *    amount. CORRECTION TO MY OWN FIRST READING, recorded because the
   *    convenient answer would have been to leave the claim standing: this is
   *    NOT an independent third defect. A mutation reverting just this line to
   *    `payment.amount` killed nothing, and probing says why — with the sum
   *    now a NUMBER, `number >= string` coerces the string operand correctly
   *    in every case (`3000 >= '10000'` is false, `10000 >= '10000'` is true),
   *    and the one shape that would not coerce, a non-numeric `amount`, is
   *    already refused by the `paymentAmount` guard above. So defect 3 was
   *    only ever wrong BECAUSE defect 1 made the left operand a string.
   *    `paymentAmount` is still used here for a single consistent reading of
   *    the charge total, not because this line independently fails.
   *
   * A NEGATIVE RESULT, recorded so it is not re-derived: the ceiling check was
   * never bypassable by a string `options.amount`, because
   * `availableForRefund` is the result of `-` and therefore always a number,
   * which numerically coerces the string operand (`'20000' > 10000` is true).
   * The ceiling is kept comparing numbers on both sides regardless, so this
   * fix cannot weaken it into an overpayment hole.
   *
   * WHY `numericField` AND NOT A LOCAL `Number()`: #1784/#1799 made this one
   * shared rule after six local copies drifted, and #1892's PR established it
   * as the convention for exactly this defect family.
   *
   * WHY THE AMOUNT GETS AN EXPLICIT REFUSAL RATHER THAN A FALLBACK. The
   * helper's default fallback is 0, and for `payment.amount` a 0 would make
   * `availableForRefund` 0, so every refund would "exceed the available
   * amount" and legitimate refunds would be refused with a message blaming the
   * caller. Silently refusing money movement while misreporting the cause is
   * worse than the bug (#1658/#1675's availability rule), so an unusable
   * amount names itself. `refundedAmount` DOES take the 0 fallback, because 0
   * is its schema default and genuinely means "nothing refunded yet".
   *
   * TWO ADDITIONAL HOLES FOUND WHILE PROBING, fixed here because the coercion
   * alone would have left both live and both are silent:
   *
   *  - A NaN amount. `Number('abc')` is NaN and every comparison against NaN
   *    is false, so `'abc'` slipped past the ceiling and wrote
   *    `refundedAmount: NaN` — a row no later read can interpret, and no
   *    error raised.
   *  - A NEGATIVE amount. `-500 > 8000` is false, so a negative amount passed
   *    the ceiling and wrote the refunded total DOWN, re-opening headroom to
   *    refund the same money twice. This is the re-opened-headroom shape
   *    `EquityGrant.recordExercise` (#1261) guards against when it refuses to
   *    write its counter backwards.
   *
   * A $0 `options.amount` is deliberately left meaning "no amount given, refund
   * the full balance", which is the pre-existing behaviour of
   * `options.amount || availableForRefund`. It is NOT silently changed here: a
   * caller asking for a $0 refund is far more likely to be sending an unset
   * field than to want a no-op, and turning it into a $0 write would be a
   * behaviour change on a money path that belongs in its own issue rather than
   * inside a coercion fix.
   *
   * @param {string} paymentId - Payment ID
   * @param {Object} [options] - Refund options
   * @param {number|string} [options.amount] - Partial refund amount; coerced,
   *   and refused if not a usable positive number
   * @param {string} [options.reason] - Refund reason
   * @returns {Object} Refund result, with every money figure a number
   */
  async refundPayment(paymentId, options = {}) {
    // Get existing payment
    const payments = await zerodbService.queryTable('payments', {
      filter: { paymentId }
    });

    if (!payments || payments.length === 0) {
      throw new Error('Payment not found');
    }

    const payment = payments[0];

    // The charge total. No fallback: see the docblock on why a 0 here would
    // refuse every legitimate refund while blaming the caller.
    const paymentAmount = numericField(payment.amount, null);
    if (paymentAmount === null || paymentAmount <= 0) {
      throw new Error(
        `Payment ${paymentId} has no usable amount; cannot process a refund`
      );
    }

    // Already refunded so far. The 0 fallback IS correct here — it is the
    // schema default and means "nothing refunded yet".
    const alreadyRefunded = numericField(payment.refundedAmount, 0);

    // Check if payment can be refunded. Numbers on both sides: as strings this
    // compared lexicographically and reported partial refunds as complete.
    if (payment.status === 'refunded' && alreadyRefunded >= paymentAmount) {
      throw new Error('Payment has already been fully refunded');
    }

    if (payment.status !== 'succeeded' && payment.status !== 'refunded') {
      throw new Error('Only succeeded payments can be refunded');
    }

    // Calculate refund amount
    const availableForRefund = paymentAmount - alreadyRefunded;

    /**
     * Issue #1957: refuse a row with nothing available, BEFORE the requested
     * amount is considered.
     *
     * #1939/#1955 stopped new rows from being corrupted. This is the state the
     * rows corrupted BEFORE that fix are already in, and neither existing
     * guard reaches it:
     *
     *   - the exceeds-available check compares against a NEGATIVE ceiling, so
     *     `refundAmount > availableForRefund` is false and it passes;
     *   - the positive-amount check only runs in the `options.amount` branch,
     *     and here no amount was supplied, so `refundAmount` is assigned
     *     `availableForRefund` directly and never reaches it.
     *
     * In one line: both guards validate the REQUESTED amount; neither
     * validated that there was anything available to refund.
     *
     * Reproduced on a row carrying the exact shape #1939's concatenation
     * produced — `refundedAmount: '20008000'` against a $10,000 payment:
     *
     *   returned    { refundAmount: -19998000, status: 'refunded' }
     *   persisted   refundedAmount: 10000
     *   insertRow   table 'refunds', amount: -19998000
     *
     * WHAT MADE IT HARD TO SEE. The arithmetic REPAIRS the row —
     * `20008000 + (-19998000)` is 10000, the correct figure — and sets
     * `status: 'refunded'`. So `payments` ends up correct and internally
     * consistent, and the only surviving evidence is a `refunds` row for a
     * negative amount plus a negative `refundAmount` handed to the caller. A
     * negative refund is a charge, and whatever consumes `refunds` rows
     * (reconciliation, reporting, a customer-facing refund history) receives
     * it as a legitimate record.
     *
     * A DISTINCT MESSAGE, not a reuse of 'already been fully refunded'. A
     * corrupt row and a legitimately exhausted one are different conditions,
     * and collapsing them is the conflation #1082/#1863 exist to prevent — it
     * would leave the corrupted population invisible in logs while its size is
     * unmeasured (#1409 blocks the read). The contract cost is deliberate and
     * small: this path currently answers 200 with a negative amount, so no
     * caller can be relying on it.
     *
     * `<= 0` rather than `< 0`: a row with exactly nothing left has nothing to
     * refund either. That case is already caught above for `status:
     * 'refunded'`, so reaching here with 0 means the status and the figures
     * disagree — also an inconsistency, and also not something to compute
     * against.
     */
    if (availableForRefund <= 0) {
      throw new Error(
        `Payment ${paymentId} has no amount available to refund `
        + `(refunded ${alreadyRefunded} of ${paymentAmount}); `
        + 'its refund records are inconsistent'
      );
    }

    // `|| availableForRefund` is preserved deliberately — see the docblock on
    // the $0 case. What changes is that a SUPPLIED amount must be a usable
    // positive number rather than slipping through as NaN or a negative.
    let refundAmount;
    if (options.amount === undefined || options.amount === null || options.amount === '') {
      refundAmount = availableForRefund;
    } else {
      refundAmount = numericField(options.amount, null);
      if (refundAmount === null) {
        throw new Error('Refund amount is not a usable amount');
      }
      // A negative would write the refunded total DOWN and re-open headroom to
      // refund the same money twice.
      if (refundAmount < 0) {
        throw new Error('Refund amount must be a positive amount');
      }
      // An explicit 0 keeps the pre-existing `||` meaning: refund the balance.
      if (refundAmount === 0) {
        refundAmount = availableForRefund;
      }
    }

    if (refundAmount > availableForRefund) {
      throw new Error('Refund amount exceeds available amount');
    }

    const newRefundedAmount = alreadyRefunded + refundAmount;
    const newStatus = newRefundedAmount >= paymentAmount ? 'refunded' : payment.status;

    // Update payment
    await zerodbService.updateRows('payments', {
      filter: { paymentId },
      update: {
        $set: {
          status: newStatus,
          refundedAmount: newRefundedAmount,
          updatedAt: new Date().toISOString()
        }
      }
    });

    // Create refund record
    const refundId = generateRefundId();
    await zerodbService.insertRow('refunds', {
      refundId,
      paymentId,
      amount: refundAmount,
      reason: options.reason || 'requested_by_customer',
      status: 'succeeded',
      createdAt: new Date().toISOString()
    });

    return {
      refundId,
      paymentId,
      refundAmount,
      newTotalRefunded: newRefundedAmount,
      status: newStatus
    };
  }

  /**
   * Add a payment method for a customer
   * @param {Object} data - Payment method data
   * @param {string} data.customerId - Customer ID
   * @param {string} data.type - Payment method type (card, bank_account)
   * @param {string} data.last4 - Last 4 digits
   * @param {string} [data.brand] - Card brand
   * @param {number} [data.expiryMonth] - Expiry month
   * @param {number} [data.expiryYear] - Expiry year
   * @param {Object} [data.billingDetails] - Billing details
   * @param {string} [data.companyId] - Owning company; recorded on the row so
   *   getCustomerCompanyId() can authorize later operations without having to
   *   fall back to the payments table (issue #943)
   * @returns {Object} Created payment method
   */
  async addPaymentMethod(data) {
    // Validate required fields
    validateRequired(data, ['customerId', 'type', 'last4']);

    // Validate type
    if (!validPaymentMethodTypes.includes(data.type)) {
      throw new Error('Invalid payment method type');
    }

    // Validate last4
    if (!/^\d{4}$/.test(data.last4)) {
      throw new Error('last4 must be exactly 4 digits');
    }

    // Check if card is expired
    if (data.type === 'card' && data.expiryMonth && data.expiryYear) {
      if (isCardExpired(data.expiryMonth, data.expiryYear)) {
        throw new Error('Card is expired');
      }
    }

    // Check if customer has existing payment methods
    const existingMethods = await zerodbService.queryTable('payment_methods', {
      filter: { customerId: data.customerId, status: 'active' }
    });

    const isDefault = !existingMethods || existingMethods.length === 0;

    const methodId = generateMethodId();
    const stripePaymentMethodId = `pm_stripe_${uuidv4().replace(/-/g, '').substring(0, 24)}`;

    const methodData = {
      methodId,
      customerId: data.customerId,
      // Recorded so the row carries its own tenant, instead of the owning
      // company having to be inferred from the payments table (issue #943).
      companyId: data.companyId || null,
      type: data.type,
      last4: data.last4,
      brand: data.brand || 'unknown',
      expiryMonth: data.expiryMonth,
      expiryYear: data.expiryYear,
      isDefault,
      status: 'active',
      billingDetails: data.billingDetails || {},
      stripePaymentMethodId,
      metadata: data.metadata || {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const result = await zerodbService.insertRow('payment_methods', methodData);
    const createdMethod = result.rows && result.rows[0] ? result.rows[0] : methodData;

    return createdMethod;
  }

  /**
   * Remove a payment method
   * @param {string} methodId - Payment method ID
   * @param {string} customerId - Customer ID
   * @returns {Object} Result
   */
  async removePaymentMethod(methodId, customerId) {
    // Get existing method
    const methods = await zerodbService.queryTable('payment_methods', {
      filter: { methodId, customerId }
    });

    if (!methods || methods.length === 0) {
      throw new Error('Payment method not found');
    }

    const method = methods[0];
    const wasDefault = method.isDefault;

    // Delete the method
    await zerodbService.deleteRows('payment_methods', { filter: { methodId, customerId } });

    // If it was the default, set another method as default
    if (wasDefault) {
      const remainingMethods = await zerodbService.queryTable('payment_methods', {
        filter: { customerId, status: 'active' },
        limit: 1
      });

      if (remainingMethods && remainingMethods.length > 0) {
        await zerodbService.updateRows('payment_methods', {
          filter: { methodId: remainingMethods[0].methodId },
          update: { $set: { isDefault: true, updatedAt: new Date().toISOString() } }
        });
      }
    }

    return { success: true, methodId };
  }

  /**
   * Get payment history for a customer
   * @param {Object} options - Query options
   * @param {string} options.customerId - Customer ID
   * @param {string} [options.companyId] - Company ID
   * @param {string} [options.status] - Filter by status
   * @param {string} [options.startDate] - Filter from date
   * @param {string} [options.endDate] - Filter to date
   * @param {number} [options.page] - Page number
   * @param {number} [options.limit] - Items per page
   * @returns {Object} Payment history with pagination
   */
  async getPaymentHistory(options) {
    const {
      customerId,
      companyId,
      status,
      startDate,
      endDate,
      page = 1,
      limit = 10
    } = options;

    const pageNum = Math.max(parseInt(page) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit) || 10, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    // Build filter
    const filter = {};
    if (customerId) filter.customerId = customerId;
    if (companyId) filter.companyId = companyId;
    if (status) filter.status = status;

    // Date range filter
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate).toISOString();
      if (endDate) filter.createdAt.$lte = new Date(endDate).toISOString();
    }

    const payments = await zerodbService.queryTable('payments', {
      filter,
      skip,
      limit: limitNum,
      sort: { createdAt: -1 }
    });

    const totalCount = await zerodbService.countRows('payments', filter);
    const totalPages = Math.ceil(totalCount / limitNum);

    return {
      payments,
      totalCount,
      currentPage: pageNum,
      totalPages,
      limit: limitNum
    };
  }

  /**
   * Handle Stripe webhook events
   * @param {Object} event - Webhook event
   * @returns {Object} Handling result
   */
  async handleWebhook(event) {
    const { type, data } = event;

    if (!handledWebhookEvents.includes(type)) {
      return { handled: false, message: 'Event type not handled' };
    }

    const paymentIntentId = data.object.id || data.object.payment_intent;

    // Find the payment by Stripe payment intent ID
    const payments = await zerodbService.queryTable('payments', {
      filter: { stripePaymentIntentId: paymentIntentId }
    });

    if (!payments || payments.length === 0) {
      return { handled: false, message: 'Payment not found' };
    }

    const payment = payments[0];

    switch (type) {
      case 'payment_intent.succeeded': {
        await zerodbService.updateRows('payments', {
          filter: { stripePaymentIntentId: paymentIntentId },
          update: {
            $set: {
              status: 'succeeded',
              processedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }
          }
        });
        return { handled: true, paymentId: payment.paymentId, status: 'succeeded' };
      }

      case 'payment_intent.payment_failed': {
        const failureReason = data.object.last_payment_error?.message || 'Payment failed';
        await zerodbService.updateRows('payments', {
          filter: { stripePaymentIntentId: paymentIntentId },
          update: {
            $set: {
              status: 'failed',
              failureReason,
              updatedAt: new Date().toISOString()
            }
          }
        });
        return { handled: true, paymentId: payment.paymentId, status: 'failed' };
      }

      case 'charge.refunded':
      case 'charge.refund.updated': {
        const amountRefunded = data.object.amount_refunded;
        const newStatus = amountRefunded >= payment.amount ? 'refunded' : payment.status;

        await zerodbService.updateRows('payments', {
          filter: { stripePaymentIntentId: paymentIntentId },
          update: {
            $set: {
              refundedAmount: amountRefunded,
              status: newStatus,
              updatedAt: new Date().toISOString()
            }
          }
        });
        return { handled: true, paymentId: payment.paymentId, refundedAmount: amountRefunded };
      }

      default:
        return { handled: false, message: 'Event type not handled' };
    }
  }

  /**
   * Get a payment by ID
   * @param {string} paymentId - Payment ID
   * @returns {Object} Payment
   */
  async getPaymentById(paymentId) {
    const payments = await zerodbService.queryTable('payments', {
      filter: { paymentId }
    });

    if (!payments || payments.length === 0) {
      throw new Error('Payment not found');
    }

    return payments[0];
  }

  /**
   * Resolve which company a customer belongs to, for authorization checks.
   *
   * `payment_methods` rows historically carried only `customerId`, with no
   * company of their own, so the owning company has to be derived. Two sources
   * are consulted:
   *   1. any `payment_methods` row for the customer that already records a
   *      `companyId` (written by addPaymentMethod since issue #943), and
   *   2. the `payments` table, where every row has carried `companyId` since
   *      createPaymentIntent first wrote it.
   *
   * Returns null when the customer is unknown to this deployment. Callers must
   * treat null as "cannot prove ownership" and refuse, not as "allowed".
   *
   * @param {string} customerId - Customer ID
   * @returns {Promise<string|null>} Owning companyId, or null if indeterminate
   */
  async getCustomerCompanyId(customerId) {
    if (!customerId) return null;

    const methods = await zerodbService.queryTable('payment_methods', {
      filter: { customerId }
    });
    const scopedMethod = (methods || []).find((m) => m && m.companyId);
    if (scopedMethod) return scopedMethod.companyId;

    const payments = await zerodbService.queryTable('payments', {
      filter: { customerId }
    });
    const scopedPayment = (payments || []).find((p) => p && p.companyId);
    if (scopedPayment) return scopedPayment.companyId;

    return null;
  }

  /**
   * Get payment methods for a customer
   * @param {string} customerId - Customer ID
   * @param {Object} [options] - Query options
   * @param {string} [options.type] - Filter by type
   * @returns {Array} Payment methods
   */
  async getPaymentMethods(customerId, options = {}) {
    const filter = { customerId, status: 'active' };
    if (options.type) filter.type = options.type;

    const methods = await zerodbService.queryTable('payment_methods', {
      filter,
      sort: { isDefault: -1, createdAt: -1 }
    });

    return methods || [];
  }

  /**
   * Set a payment method as default
   * @param {string} methodId - Payment method ID
   * @param {string} customerId - Customer ID
   * @returns {Object} Updated payment method
   */
  async setDefaultPaymentMethod(methodId, customerId) {
    // Verify method exists
    const methods = await zerodbService.queryTable('payment_methods', {
      filter: { methodId, customerId }
    });

    if (!methods || methods.length === 0) {
      throw new Error('Payment method not found');
    }

    // Unset all current defaults
    await zerodbService.updateRows('payment_methods', {
      filter: { customerId, isDefault: true },
      update: { $set: { isDefault: false, updatedAt: new Date().toISOString() } }
    });

    // Set new default
    await zerodbService.updateRows('payment_methods', {
      filter: { methodId },
      update: { $set: { isDefault: true, updatedAt: new Date().toISOString() } }
    });

    return { methodId, isDefault: true };
  }
}

module.exports = new PaymentService();
