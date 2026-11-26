/**
 * Email Template Routes
 *
 * CRUD routes for custom email templates used from the Communications page.
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const emailTemplateController = require('../../controllers/emailTemplateController');

// All routes require authentication
router.use(authenticateToken);

/**
 * Issue #1158: this file had NO role gate at all — `hasRole` was not even
 * imported — so `authenticateToken` was the only barrier. Every other route
 * file on the Communications page (`emailTrackingRoutes`,
 * `communicationRoutes`) gates on exactly the list below; this one was the
 * outlier, not a deliberate exception.
 *
 * The consequence was that any authenticated user of any role — `investor`,
 * `client`, `employee`, the lowest-privilege tiers — could create, rewrite or
 * delete their company's outbound email templates. These templates are the
 * body of mail the platform sends to stakeholders and investors on the
 * company's behalf, so a writer can alter what counts as an official
 * communication: change payout instructions, insert a link, or delete the
 * template a workflow depends on.
 *
 * The ownership half of #1158 (and its duplicate #1055) is already fixed —
 * `findOwnTemplate` resolves by `{ companyId, type }` and then re-checks
 * `template.companyId` exactly, because ZeroDB substring-matches string fields
 * (#979). So this is the remaining half, and it is the half that governs WHICH
 * of a company's own users may write, rather than which company's rows.
 *
 * Reads stay on the same list rather than being left ungated: a template body
 * can itself contain sensitive operational detail, and `listTemplates` returns
 * every template for the company at once.
 */
const COMMUNICATIONS_ROLES = ['super_admin', 'admin', 'founder', 'manager', 'service_provider'];

router.get('/', hasRole(COMMUNICATIONS_ROLES), emailTemplateController.listTemplates);
router.post('/', hasRole(COMMUNICATIONS_ROLES), emailTemplateController.createTemplate);
router.get('/:id', hasRole(COMMUNICATIONS_ROLES), emailTemplateController.getTemplate);
router.put('/:id', hasRole(COMMUNICATIONS_ROLES), emailTemplateController.updateTemplate);
router.delete('/:id', hasRole(COMMUNICATIONS_ROLES), emailTemplateController.deleteTemplate);

module.exports = router;
