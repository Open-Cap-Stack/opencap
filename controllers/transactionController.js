/**
 * Transaction Controller (ZeroDB)
 *
 * Feature: OCAE-18: Migrate Transaction controller to ZeroDB
 * Handles all transaction-related CRUD operations using ZeroDB as the data store
 */

const zerodbService = require('../services/zerodbService');
const {
  resolveTargetCompanyId,
  assertCompanyOwnership,
  stripTenancyFields,
} = require('../middleware/companyScope');

// Valid ISO currency codes
const validCurrencyCodes = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CNY', 'INR', 'CHF', 'BRL'];

// Valid transaction types
const validTransactionTypes = ['payment', 'refund', 'payout', 'deposit', 'withdrawal', 'transfer', 'fee', 'adjustment'];

// Valid transaction statuses
const validTransactionStatuses = ['pending', 'processing', 'completed', 'failed', 'cancelled', 'refunded', 'declined'];

// Immutable fields that cannot be updated
const immutableFields = ['transactionId', 'amount', 'userId', 'currency'];

/**
 * Validate transaction data
 * @param {Object} data - Transaction data to validate
 * @param {boolean} isUpdate - Whether this is an update operation
 * @returns {Object} - { isValid: boolean, error: string }
 */
const validateTransactionData = (data, isUpdate = false) => {
  if (!data || typeof data !== 'object') {
    return { isValid: false, error: 'Invalid request body' };
  }

  // For create operations, check required fields
  if (!isUpdate) {
    const requiredFields = ['transactionId', 'userId', 'amount', 'currency', 'type', 'status'];
    const missingFields = requiredFields.filter(field => !data[field] && data[field] !== 0);

    if (missingFields.length > 0) {
      return { isValid: false, error: `Missing required fields: ${missingFields.join(', ')}` };
    }
  }

  // Validate amount
  if (data.amount !== undefined) {
    if (typeof data.amount !== 'number' || data.amount <= 0) {
      return { isValid: false, error: 'Invalid amount: must be a positive number' };
    }
  }

  // Validate currency
  if (data.currency !== undefined) {
    const upperCurrency = data.currency.toUpperCase();
    if (!validCurrencyCodes.includes(upperCurrency)) {
      return { isValid: false, error: `Invalid currency code: ${data.currency}. Valid codes are: ${validCurrencyCodes.join(', ')}` };
    }
  }

  // Validate transaction type
  if (data.type !== undefined) {
    if (!validTransactionTypes.includes(data.type)) {
      return { isValid: false, error: `Invalid transaction type: ${data.type}. Valid types are: ${validTransactionTypes.join(', ')}` };
    }
  }

  // Validate status
  if (data.status !== undefined) {
    if (!validTransactionStatuses.includes(data.status)) {
      return { isValid: false, error: `Invalid transaction status: ${data.status}. Valid statuses are: ${validTransactionStatuses.join(', ')}` };
    }
  }

  return { isValid: true };
};

/**
 * Check for immutable field updates
 * @param {Object} data - Update data
 * @returns {Object} - { hasImmutable: boolean, fields: string[] }
 */
const checkImmutableFields = (data) => {
  const immutableUpdates = immutableFields.filter(field => data[field] !== undefined);
  return {
    hasImmutable: immutableUpdates.length > 0,
    fields: immutableUpdates
  };
};

/**
 * Issue #1009: resolve the transaction named in the path and confirm the
 * caller's company owns it.
 *
 * #843 scoped three handlers in this file — listTransactions,
 * getTransactionsByCompany, getTransactionSummary — and its closing comment
 * said so explicitly. The shared helpers were already imported at the top and
 * then simply not applied to the rest of the file, leaving six handlers that
 * resolved a transaction by `transactionId` alone and acted on it:
 *
 *   getTransaction       read any tenant's transaction
 *   updateTransaction    edit it
 *   deleteTransaction    delete it
 *   processTransaction   force another tenant's pending txn into 'processing'
 *   refundTransaction    create a real refund row against another tenant's
 *                        completed transaction and flip the original to
 *                        'refunded'
 *
 * refundTransaction is the most severe: it copies companyId, userId and
 * accountId straight from the unverified original, so the forged refund row
 * looks natively owned by the victim and would reconcile against their real
 * ledger. These move financial state rather than merely reading it.
 *
 * Returns the transaction when access is allowed. Otherwise the response has
 * already been sent — 404 absent, 403 cross-company or scopeless (#970) — and
 * the caller must return without acting.
 *
 * @param {Object} req - Express request (reads req.params.id)
 * @param {Object} res - Express response
 * @returns {Promise<Object|null>}
 */
const resolveOwnedTransaction = async (req, res) => {
  const { id } = req.params;

  const existing = await zerodbService.queryTable('transactions', {
    filter: { transactionId: id }
  });

  if (!existing || existing.length === 0) {
    res.status(404).json({ error: 'Transaction not found' });
    return null;
  }

  // ZeroDB filters are substring-style rather than exact (#979), so narrow to
  // the row whose transactionId actually equals the one requested before
  // deciding anything about ownership. Otherwise the row AUTHORISED and the row
  // ACTED ON can differ — and the writes below re-filter by the same
  // transactionId, so a neighbouring row would be swept in regardless.
  const transaction = existing.find(t => t && t.transactionId === id);
  if (!transaction) {
    res.status(404).json({ error: 'Transaction not found' });
    return null;
  }

  // Shared gate: inherits the alias resolution (#999/#1001), #970's
  // deny-when-tenancy-is-indeterminable rule, and #1007's correction that a
  // plain `admin` is company-scoped and does not cross companies.
  if (!assertCompanyOwnership(req, res, transaction)) {
    return null;
  }

  return transaction;
};

/**
 * Create a new transaction
 */
const createTransaction = async (req, res, next) => {
  try {
    const validation = validateTransactionData(req.body);
    if (!validation.isValid) {
      return res.status(400).json({ error: validation.error });
    }

    // Issue #1009: `...req.body` carried companyId straight onto the row, so
    // the payload named the tenant a transaction was born into. That is not
    // merely one more override — a row planted with an attacker-named companyId
    // then SATISFIES every ownership check added in this pass, because the row
    // genuinely carries that company. It legitimises itself and no later
    // refusal ever fires, which is why birth-time assignment has to close in
    // the same change as the read/write guards rather than after them.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({
        error: 'Access denied: no company scope for this request'
      });
    }

    const transactionData = {
      // Strip every alias resourceCompanyId would later read, so a second
      // tenancy field cannot ride along on the row (#1161/#1174).
      ...stripTenancyFields(req.body),
      companyId,
      currency: req.body.currency.toUpperCase(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      fees: req.body.fees || {
        processingFee: 0,
        platformFee: 0,
        taxAmount: 0,
        otherFees: 0
      }
    };

    const result = await zerodbService.insertRow('transactions', transactionData);

    const rowId = result?.data?.[0]?.row_id;
    const createdTransaction = rowId ? { ...transactionData, row_id: rowId } : transactionData;
    return res.status(201).json(createdTransaction);
  } catch (error) {
    console.error('Error creating transaction:', error);
    return res.status(500).json({ error: 'Failed to create transaction' });
  }
};

/**
 * Get a transaction by ID
 */
const getTransaction = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ error: 'Transaction ID is required' });
    }

    const transaction = await resolveOwnedTransaction(req, res);
    if (!transaction) return undefined;

    // Return the row the ownership check authorised, not a second lookup —
    // under substring matching those need not be the same row.
    return res.status(200).json(transaction);
  } catch (error) {
    console.error('Error fetching transaction:', error);
    return res.status(500).json({ error: 'Failed to retrieve transaction' });
  }
};

/**
 * List all transactions with filtering and pagination
 */
const listTransactions = async (req, res, next) => {
  try {
    // companyId is intentionally not destructured here: resolveTargetCompanyId
    // reads it off req.query itself and decides whether the caller is allowed
    // to use it, so binding it locally would only invite reintroducing the
    // spoofable `companyId || req.user.companyId` precedence (#843).
    const {
      page = 1,
      limit = 10,
      userId,
      status,
      type,
      startDate,
      endDate
    } = req.query;

    const pageNum = Math.max(parseInt(page) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit) || 10, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    // Build filter.
    //
    // companyId came only from the query string — this file had no req.user
    // references at all — so a falsy value left an unconstrained filter
    // returning every company's transactions (#843).
    //
    // Resolving it as `req.query.companyId || req.user.companyId` closed the
    // unconstrained-read half but left the query param taking precedence over
    // the session, so a non-admin passing ?companyId=other-co still read that
    // company. resolveTargetCompanyId is the repo's shared helper for this:
    // it honours an explicit companyId only for admin roles and otherwise
    // pins the caller to their own JWT company, which is what the rest of the
    // #832/#834/#849-858 fixes rely on.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId) {
      return res.status(200).json({
        transactions: [], totalCount: 0, currentPage: pageNum, totalPages: 0, limit: limitNum
      });
    }
    const filter = { companyId: scopedCompanyId };
    if (userId) filter.userId = userId;
    if (status) filter.status = status;
    if (type) filter.type = type;

    // ZeroDB: Fetch all matching transactions first, then apply date filtering in-memory
    let transactions = await zerodbService.queryTable('transactions', {
      filter,
      sort: { createdAt: -1 }
    });

    // Apply date range filtering in-memory (ZeroDB doesn't support $gte/$lte operators)
    if (startDate || endDate) {
      const startTime = startDate ? new Date(startDate).getTime() : null;
      const endTime = endDate ? new Date(endDate).getTime() : null;
      transactions = transactions.filter(txn => {
        const txnTime = new Date(txn.createdAt).getTime();
        if (startTime && txnTime < startTime) return false;
        if (endTime && txnTime > endTime) return false;
        return true;
      });
    }

    const totalCount = transactions.length;

    // Apply pagination in-memory
    transactions = transactions.slice(skip, skip + limitNum);
    const totalPages = Math.ceil(totalCount / limitNum);

    return res.status(200).json({
      transactions,
      totalCount,
      currentPage: pageNum,
      totalPages,
      limit: limitNum
    });
  } catch (error) {
    console.error('Error listing transactions:', error);
    return res.status(500).json({ error: 'Failed to retrieve transactions' });
  }
};

/**
 * Update a transaction
 */
const updateTransaction = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ error: 'Transaction ID is required' });
    }

    // Check for immutable field updates
    const immutableCheck = checkImmutableFields(req.body);
    if (immutableCheck.hasImmutable) {
      return res.status(400).json({
        error: `Cannot update immutable fields: ${immutableCheck.fields.join(', ')}`
      });
    }

    // Validate update data
    const validation = validateTransactionData(req.body, true);
    if (!validation.isValid) {
      return res.status(400).json({ error: validation.error });
    }

    // Issue #1009: this fetched by transactionId and then updated, with no
    // ownership comparison at any point.
    const transaction = await resolveOwnedTransaction(req, res);
    if (!transaction) return undefined;

    // Issue #1009 (second half): `immutableFields` lists transactionId, amount,
    // userId and currency — but NOT companyId. So an ownership check alone
    // would still leave reassignment open: a caller legitimately owning this
    // transaction today could move it to another tenant on the same request,
    // out of their own company's view. stripTenancyFields covers every alias
    // resourceCompanyId reads, rather than adding `companyId` to a local list
    // that would then miss the other five spellings.
    const updateData = {
      ...stripTenancyFields(req.body),
      updatedAt: new Date().toISOString()
    };

    // ZeroDB: Use direct update without MongoDB $set operator
    await zerodbService.updateRows('transactions', { filter: { transactionId: id }, update: updateData });

    const updatedTransactions = await zerodbService.queryTable('transactions', {
      filter: { transactionId: id }
    });

    return res.status(200).json(updatedTransactions[0]);
  } catch (error) {
    console.error('Error updating transaction:', error);
    return res.status(500).json({ error: 'Failed to update transaction' });
  }
};

/**
 * Delete a transaction
 */
const deleteTransaction = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ error: 'Transaction ID is required' });
    }

    // Issue #1009: fetched by transactionId, then deleted — no ownership check.
    if (!(await resolveOwnedTransaction(req, res))) return undefined;

    await zerodbService.deleteRows('transactions', { filter: { transactionId: id } });

    return res.status(200).json({
      message: 'Transaction deleted successfully',
      transactionId: id
    });
  } catch (error) {
    console.error('Error deleting transaction:', error);
    return res.status(500).json({ error: 'Failed to delete transaction' });
  }
};

/**
 * Get all transactions for a user
 */
const getTransactionsByUser = async (req, res, next) => {
  try {
    const { userId } = req.params;

    if (!userId) {
      return res.status(400).json({ error: 'User ID is required' });
    }

    // Issue #1009: this filtered by `userId` alone, taken from the path, with
    // no company constraint and no check that the userId even belongs to the
    // caller's company. Any authenticated caller could read every transaction
    // of any user on the platform by editing the URL — amounts, currencies,
    // accountIds and fee breakdowns included.
    //
    // Scoped at the QUERY rather than by filtering the response: a cross-tenant
    // read that is narrowed afterwards has still read the victim's rows. Same
    // shape listTransactions already uses twenty lines up, rather than a second
    // convention for the same decision.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId) {
      // No scope to constrain by. An undefined filter value serialises away
      // and matches every tenant (#1033), which would reinstate the exact leak
      // being closed — so refuse rather than query.
      return res.status(403).json({
        error: 'Access denied: no company scope for this request'
      });
    }

    const transactions = await zerodbService.queryTable('transactions', {
      filter: { userId, companyId: scopedCompanyId },
      sort: { createdAt: -1 }
    });

    return res.status(200).json(transactions);
  } catch (error) {
    console.error('Error fetching user transactions:', error);
    return res.status(500).json({ error: 'Failed to retrieve user transactions' });
  }
};

/**
 * Get all transactions for a company
 */
const getTransactionsByCompany = async (req, res, next) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // companyId is a path parameter. Rejecting only a falsy value stops the
    // unconstrained read but not a targeted one — any role-permitted caller
    // could read another tenant by editing the URL (#843). Non-admins are
    // confined to their own company; admin roles keep cross-company access.
    if (!assertCompanyOwnership(req, res, { companyId })) {
      return undefined;
    }

    const transactions = await zerodbService.queryTable('transactions', {
      filter: { companyId },
      sort: { createdAt: -1 }
    });

    return res.status(200).json(transactions);
  } catch (error) {
    console.error('Error fetching company transactions:', error);
    return res.status(500).json({ error: 'Failed to retrieve company transactions' });
  }
};

/**
 * Get transaction summary for a company
 */
const getTransactionSummary = async (req, res, next) => {
  try {
    const { companyId } = req.params;
    const { startDate, endDate } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Same path-parameter exposure as getTransactionsByCompany (#843).
    if (!assertCompanyOwnership(req, res, { companyId })) {
      return undefined;
    }

    const filter = { companyId };

    let transactions = await zerodbService.queryTable('transactions', {
      filter,
      sort: { createdAt: -1 }
    });

    // ZeroDB: Apply date range filtering in-memory (doesn't support $gte/$lte operators)
    if (startDate || endDate) {
      const startTime = startDate ? new Date(startDate).getTime() : null;
      const endTime = endDate ? new Date(endDate).getTime() : null;
      transactions = transactions.filter(txn => {
        const txnTime = new Date(txn.createdAt).getTime();
        if (startTime && txnTime < startTime) return false;
        if (endTime && txnTime > endTime) return false;
        return true;
      });
    }

    // Calculate summary
    const summary = {
      totalTransactions: transactions.length,
      totalAmount: 0,
      totalFees: 0,
      netAmount: 0,
      byType: {},
      byStatus: {}
    };

    transactions.forEach(txn => {
      // Calculate amounts
      summary.totalAmount += txn.amount || 0;

      // Calculate fees
      if (txn.fees) {
        const txnFees = (txn.fees.processingFee || 0) +
                       (txn.fees.platformFee || 0) +
                       (txn.fees.taxAmount || 0) +
                       (txn.fees.otherFees || 0);
        summary.totalFees += txnFees;
      }

      // Group by type
      if (txn.type) {
        summary.byType[txn.type] = (summary.byType[txn.type] || 0) + 1;
      }

      // Group by status
      if (txn.status) {
        summary.byStatus[txn.status] = (summary.byStatus[txn.status] || 0) + 1;
      }
    });

    summary.netAmount = summary.totalAmount - summary.totalFees;

    return res.status(200).json(summary);
  } catch (error) {
    console.error('Error calculating transaction summary:', error);
    return res.status(500).json({ error: 'Failed to calculate transaction summary' });
  }
};

/**
 * Process a pending transaction
 */
const processTransaction = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ error: 'Transaction ID is required' });
    }

    // Issue #1009: resolved the target by transactionId alone, then mutated
    // its status — so another tenant's pending transaction could be forced
    // into 'processing'.
    const transaction = await resolveOwnedTransaction(req, res);
    if (!transaction) return undefined;

    // Check if already processed
    if (transaction.status !== 'pending') {
      return res.status(400).json({
        error: `Transaction is already ${transaction.status}. Only pending transactions can be processed.`
      });
    }

    // ZeroDB: Use direct update without MongoDB $set operator
    await zerodbService.updateRows('transactions', {
      filter: { transactionId: id },
      update: { status: 'processing', updatedAt: new Date().toISOString() }
    });

    const updatedTransactions = await zerodbService.queryTable('transactions', {
      filter: { transactionId: id }
    });

    return res.status(200).json(updatedTransactions[0]);
  } catch (error) {
    console.error('Error processing transaction:', error);
    return res.status(500).json({ error: 'Failed to process transaction' });
  }
};

/**
 * Create a refund for a completed transaction
 */
const refundTransaction = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { amount, reason } = req.body;

    if (!id) {
      return res.status(400).json({ error: 'Transaction ID is required' });
    }

    // Issue #1009: the most severe gap in this file. The original was resolved
    // by transactionId alone, and the refund row below copies companyId,
    // userId and accountId straight from it — so a forged refund against
    // another tenant's completed transaction produced a row that looks
    // natively owned by the VICTIM, carrying their company, their user and
    // their account, and would reconcile against their real ledger. The
    // original was then flipped to 'refunded'. Two financial-state writes on a
    // company the caller has no relationship to.
    const originalTransaction = await resolveOwnedTransaction(req, res);
    if (!originalTransaction) return undefined;

    // Check if transaction is completed
    if (originalTransaction.status !== 'completed') {
      return res.status(400).json({
        error: 'Only completed transactions can be refunded'
      });
    }

    // Validate refund amount
    const refundAmount = amount || originalTransaction.amount;
    if (refundAmount > originalTransaction.amount) {
      return res.status(400).json({
        error: 'Refund amount cannot exceed the original transaction amount'
      });
    }

    // Create refund transaction
    const refundTransaction = {
      transactionId: `refund-${id}-${Date.now()}`,
      userId: originalTransaction.userId,
      companyId: originalTransaction.companyId,
      accountId: originalTransaction.accountId,
      amount: refundAmount,
      currency: originalTransaction.currency,
      type: 'refund',
      status: 'pending',
      description: reason || `Refund for transaction ${id}`,
      relatedTransactions: [id],
      metadata: {
        originalTransactionId: id,
        refundReason: reason
      },
      fees: {
        processingFee: 0,
        platformFee: 0,
        taxAmount: 0,
        otherFees: 0
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const result = await zerodbService.insertRow('transactions', refundTransaction);

    // ZeroDB: Use direct update without MongoDB $set operator
    await zerodbService.updateRows('transactions', {
      filter: { transactionId: id },
      update: { status: 'refunded', updatedAt: new Date().toISOString() }
    });

    const rowId = result?.data?.[0]?.row_id;
    const createdRefund = rowId ? { ...refundTransaction, row_id: rowId } : refundTransaction;
    return res.status(201).json(createdRefund);
  } catch (error) {
    console.error('Error creating refund:', error);
    return res.status(500).json({ error: 'Failed to create refund' });
  }
};

module.exports = {
  createTransaction,
  getTransaction,
  listTransactions,
  updateTransaction,
  deleteTransaction,
  getTransactionsByUser,
  getTransactionsByCompany,
  getTransactionSummary,
  processTransaction,
  refundTransaction
};
