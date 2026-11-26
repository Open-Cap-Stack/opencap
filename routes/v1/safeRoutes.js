/**
 * SAFE Routes
 * Feature: Issue #64, #66, #68 - SAFE Management
 */
const express = require('express');
const router = express.Router();
const safeController = require('../../controllers/safeController');
const SAFE = require('../../models/SAFE');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const { requireAccreditation } = require('../../middleware/kycVerification');

// Local helper (mirrors the one in safeController)
function normalizeSafeType(safe) {
  if (!safe || !safe.safeType) return safe;
  const typeMap = { post_money: 'post-money', pre_money: 'pre-money' };
  return { ...safe, safeType: typeMap[safe.safeType] || safe.safeType };
}

// Apply authentication to all routes
router.use(authenticateToken);

// SAFE CRUD operations
router.post('/', hasRole(['super_admin', 'admin', 'founder', 'manager']), requireAccreditation('safe'), safeController.createSAFE);
// Root GET — list SAFEs for the authenticated user's company (frontend calls GET /safes)
router.get('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'employee']), (req, res, next) => {
  // Issue #996: this previously read `req.user?.companyId || 'default'`, with a
  // comment claiming getCompanySAFEs "handles null/default companyId by
  // returning all". THE CODE WAS SAFE AND THE COMMENT WAS WRONG, which is the
  // more dangerous way round — "returning all" describes exactly the
  // unconstrained cross-tenant read that #834 fixed, so the prose stood as an
  // invitation to "simplify" the controller until it matched its own
  // documentation. #996 flagged this file as a documentation liability rather
  // than a live bug for that reason; it was the last of that issue's seven
  // sites left standing.
  //
  // getCompanySAFEs actually does the opposite of the old comment: a missing
  // or 'default' companyId resolves to the CALLER'S OWN company, and a falsy
  // result returns an empty list rather than an unfiltered read. So no
  // synthesised value is needed here — passing the caller's own companyId
  // (or nothing at all) reaches the same branch without manufacturing a
  // tenant-shaped string. 'default' is not inert: #996's finding is that it
  // becomes a REAL tenant value elsewhere, written to rows and queried
  // against, pooling every unscoped caller into one shared bucket that looks
  // correctly scoped because it genuinely is — to a tenant nobody owns.
  //
  // Behaviour is unchanged. tests/security/safeRootListScope.test.js pins it
  // as assertions instead of prose: no-scope yields an empty list and issues
  // no query at all, a scoped caller is confined to their own company, plain
  // `admin` cannot cross (#1007) and super_admin can.
  req.params = { ...req.params, companyId: req.user?.companyId };
  return safeController.getCompanySAFEs(req, res, next);
});
router.get('/company/:companyId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'employee']), safeController.getCompanySAFEs);
router.get('/company/:companyId/summary', hasRole(['super_admin', 'admin', 'founder', 'manager', 'employee']), safeController.getCompanySummary);
router.get('/:safeId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'employee']), safeController.getSAFE);
router.put('/:safeId', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.updateSAFE);
router.patch('/:safeId/status', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.updateStatus);
router.delete('/:safeId', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.deleteSAFE);

// SAFE workflow
router.post('/:safeId/send', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.sendSAFE);
router.post('/:safeId/sign/investor', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.recordInvestorSignature);
router.post('/:safeId/sign/company', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.recordCompanySignature);
router.post('/:safeId/fund', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.markFunded);
router.post('/:safeId/cancel', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.cancelSAFE);

// Conversion operations
router.post('/company/:companyId/conversion/preview', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.previewConversion);
router.post('/company/:companyId/conversion/create', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.createConversions);
router.post('/conversion/:conversionId/execute', hasRole(['super_admin', 'admin', 'founder', 'manager']), safeController.executeConversion);

module.exports = router;
