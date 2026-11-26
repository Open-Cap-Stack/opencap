/**
 * Transaction Routes (ZeroDB)
 *
 * Feature: OCAE-18: Migrate Transaction controller to ZeroDB
 * API routes for transaction management
 */

const express = require('express');
const router = express.Router();
const transactionController = require('../controllers/transactionController');
const authMiddleware = require('../middleware/authMiddleware');
const { hasRole } = require('../middleware/rbacMiddleware');

// NOTE: this router is not currently mounted in app.js. It is kept secured
// anyway so that mounting it later is safe by default — it previously had
// authentication but NO role gate at all, in front of a controller whose list
// handler read companyId only from the query string (#843). Mounting it in
// that state would have exposed every company's transactions to any
// authenticated user, with no further code change required.
const TRANSACTION_ROLES = ['super_admin', 'admin', 'founder', 'accountant', 'manager'];

// Apply authentication middleware to all routes
router.use(authMiddleware.authenticate);

// Every route is company-scoped data; require a real company association on
// top of the role check, consistent with the pattern applied in #832/#834.
router.use((req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (!req.user.companyId) {
    return res.status(403).json({ error: 'Company association required' });
  }
  return next();
});

router.use(hasRole(TRANSACTION_ROLES));

/**
 * @route   POST /api/transactions
 * @desc    Create a new transaction
 * @access  Private
 */
router.post('/', transactionController.createTransaction);

/**
 * @route   GET /api/transactions
 * @desc    List all transactions with filtering and pagination
 * @access  Private
 */
router.get('/', transactionController.listTransactions);

/**
 * @route   GET /api/transactions/:id
 * @desc    Get a single transaction by ID
 * @access  Private
 */
router.get('/:id', transactionController.getTransaction);

/**
 * @route   PUT /api/transactions/:id
 * @desc    Update a transaction
 * @access  Private
 */
router.put('/:id', transactionController.updateTransaction);

/**
 * @route   DELETE /api/transactions/:id
 * @desc    Delete a transaction
 * @access  Private
 */
router.delete('/:id', transactionController.deleteTransaction);

/**
 * @route   GET /api/transactions/user/:userId
 * @desc    Get all transactions for a user
 * @access  Private
 */
router.get('/user/:userId', transactionController.getTransactionsByUser);

/**
 * @route   GET /api/transactions/company/:companyId
 * @desc    Get all transactions for a company
 * @access  Private
 */
router.get('/company/:companyId', transactionController.getTransactionsByCompany);

/**
 * @route   GET /api/transactions/company/:companyId/summary
 * @desc    Get transaction summary for a company
 * @access  Private
 */
router.get('/company/:companyId/summary', transactionController.getTransactionSummary);

/**
 * @route   POST /api/transactions/:id/process
 * @desc    Process a pending transaction
 * @access  Private
 */
router.post('/:id/process', transactionController.processTransaction);

/**
 * @route   POST /api/transactions/:id/refund
 * @desc    Create a refund for a completed transaction
 * @access  Private
 */
router.post('/:id/refund', transactionController.refundTransaction);

module.exports = router;
