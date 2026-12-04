'use strict';

/**
 * Capital Reconciliation Routes
 * Issue #766 (epic #759). PRD §6, §8.
 *
 * Mounted at /api/v1/capital-reconciliation by app.js.
 *
 * RBAC: the four write actions change what the cap table says a bank
 * transaction funded, so they are gated to the roles that can manage cap-table
 * records — `founder` and `admin`, plus `super_admin` as the platform tier.
 * `employee` and `investor` are deliberately absent: an employee reading their
 * own equity has no business confirming that a $50k deposit funded a
 * particular SAFE, and an LP is not even at the sponsor's company.
 *
 * The two READS are slightly wider (`manager`, `accountant`) because an
 * accountant working the reconciliation queue needs to see it — that is the
 * whole point of the dashboard — while still not being able to commit a
 * decision. `accountant` is the role the 409A review flow already treats as
 * read-capable across this kind of financial surface.
 */

const express = require('express');
const router = express.Router();

const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
// Issue #768: the system audit trail, same pattern as routes/v1/authRoutes.js.
// #766 recorded `matchedBy`/`matchedAt` ON THE ROW, which is the record's own
// provenance — but that is not the platform audit log, and #768's checklist
// asks for both. A row's matchedBy is also overwritten by the next decision,
// so without this there is no durable history of who rejected something before
// someone else confirmed it.
const { auditAction } = require('../../middleware/auditLog');
const controller = require('../../controllers/capitalReconciliationController');

/** Roles that may COMMIT a reconciliation decision. */
const RECONCILE_WRITE_ROLES = ['super_admin', 'admin', 'founder'];

/** Roles that may READ the queue, including the accountant working it. */
const RECONCILE_READ_ROLES = ['super_admin', 'admin', 'founder', 'manager', 'accountant'];

router.use(authenticateToken);

/**
 * @route GET /api/v1/capital-reconciliation
 * @desc  List reconciliation rows for the caller's company. ?status= filters.
 * @access Private (read roles)
 */
router.get('/', hasRole(RECONCILE_READ_ROLES), controller.listReconciliations);

/**
 * @route GET /api/v1/capital-reconciliation/summary
 * @desc  Counts by status — REVIEW_REQUIRED is the human work queue.
 * @access Private (read roles)
 *
 * Declared BEFORE any '/:id' route would be, so 'summary' is never captured as
 * an id. Nothing here takes /:id as a GET today, but the ordering is the thing
 * that stops that becoming a bug when one is added.
 */
router.get('/summary', hasRole(RECONCILE_READ_ROLES), controller.getSummary);

/**
 * @route POST /api/v1/capital-reconciliation
 * @desc  Create a reconciliation row for a transaction the matcher never
 *        produced one for, optionally linking a capital record in the same
 *        call. Closes epic #759's MVP criterion 6 for the transactions
 *        `GET /integrations/quickbooks/transactions` reports as `UNRECONCILED`
 *        with `reconciliation: null`, which the four `/:id` actions all 404 on
 *        because `loadOwnedRow` requires an existing row.
 * @access Private (write roles)
 *
 * A WRITE role, not a read one, and audited like its four siblings: this
 * records a human decision about what a bank transaction funded, which is the
 * same authority `/link` exercises. An accountant can work the queue but still
 * cannot commit a decision into it.
 *
 * LINKS ONLY — like its siblings it never creates a capital record (#764's
 * guarantee). It creates the reconciliation ROW that was missing.
 */
router.post('/', hasRole(RECONCILE_WRITE_ROLES), auditAction('create_capital_reconciliation', 'capital_reconciliation'), controller.createReconciliation);

/**
 * @route POST /api/v1/capital-reconciliation/:id/confirm
 * @desc  Accept the engine's suggested match. LINKS only — never creates a
 *        capital record (#764's guarantee; see the controller header).
 * @access Private (write roles)
 */
router.post('/:id/confirm', hasRole(RECONCILE_WRITE_ROLES), auditAction('confirm_capital_reconciliation', 'capital_reconciliation'), controller.confirmMatch);

/**
 * @route POST /api/v1/capital-reconciliation/:id/reject
 * @desc  Drop the suggested association, back to REVIEW_REQUIRED.
 * @access Private (write roles)
 */
router.post('/:id/reject', hasRole(RECONCILE_WRITE_ROLES), auditAction('reject_capital_reconciliation', 'capital_reconciliation'), controller.rejectMatch);

/**
 * @route POST /api/v1/capital-reconciliation/:id/ignore
 * @desc  Mark the transaction as unrelated to capitalization.
 * @access Private (write roles)
 */
router.post('/:id/ignore', hasRole(RECONCILE_WRITE_ROLES), auditAction('ignore_capital_reconciliation', 'capital_reconciliation'), controller.ignoreMatch);

/**
 * @route POST /api/v1/capital-reconciliation/:id/link
 * @desc  Manually link to an existing capital record. The record is verified
 *        to exist AND to belong to the caller's company before the link is
 *        written — capitalRecordId is caller-supplied.
 * @access Private (write roles)
 */
router.post('/:id/link', hasRole(RECONCILE_WRITE_ROLES), auditAction('link_capital_reconciliation', 'capital_reconciliation'), controller.linkMatch);

module.exports = router;
