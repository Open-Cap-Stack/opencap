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
 * @route POST /api/v1/capital-reconciliation/:id/confirm
 * @desc  Accept the engine's suggested match. LINKS only — never creates a
 *        capital record (#764's guarantee; see the controller header).
 * @access Private (write roles)
 */
router.post('/:id/confirm', hasRole(RECONCILE_WRITE_ROLES), controller.confirmMatch);

/**
 * @route POST /api/v1/capital-reconciliation/:id/reject
 * @desc  Drop the suggested association, back to REVIEW_REQUIRED.
 * @access Private (write roles)
 */
router.post('/:id/reject', hasRole(RECONCILE_WRITE_ROLES), controller.rejectMatch);

/**
 * @route POST /api/v1/capital-reconciliation/:id/ignore
 * @desc  Mark the transaction as unrelated to capitalization.
 * @access Private (write roles)
 */
router.post('/:id/ignore', hasRole(RECONCILE_WRITE_ROLES), controller.ignoreMatch);

/**
 * @route POST /api/v1/capital-reconciliation/:id/link
 * @desc  Manually link to an existing capital record. The record is verified
 *        to exist AND to belong to the caller's company before the link is
 *        written — capitalRecordId is caller-supplied.
 * @access Private (write roles)
 */
router.post('/:id/link', hasRole(RECONCILE_WRITE_ROLES), controller.linkMatch);

module.exports = router;
