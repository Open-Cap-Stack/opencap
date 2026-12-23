const express = require('express');
const multer = require('multer');
const router = express.Router();
const authController = require('../../controllers/authController');
const { authenticateToken } = require('../../middleware/authMiddleware.js');

// Multer config for avatar uploads (memory storage, 5MB limit)
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files are allowed'));
  },
});
const { debugTokenEndpoint } = require('../../middleware/authErrorLogger');
const { createEndpointRateLimiter } = require('../../middleware/rateLimiter');
const { auditAction } = require('../../middleware/auditLog');

// Debug endpoint disabled in production (Issue #250)
if (process.env.NODE_ENV !== 'production') {
  router.get('/debug-token', debugTokenEndpoint);
}

// Existing routes
router.post('/register', createEndpointRateLimiter('/api/v1/auth/register'), authController.registerUser);
router.post('/login', createEndpointRateLimiter('/api/v1/auth/login'), auditAction('login', 'auth'), authController.loginUser);
router.post('/oauth-login', auditAction('login', 'auth'), authController.oauthLogin);

// Token exchange: convert AINative token to fast local JWT (unprotected, rate-limited)
router.post('/exchange-token', createEndpointRateLimiter('/api/v1/auth/login'), authController.exchangeAINativeToken);

// AINative credential login: authenticate directly with AINative email/password (rate-limited)
router.post('/ainative-login', createEndpointRateLimiter('/api/v1/auth/login'), auditAction('login', 'auth'), authController.ainativeLogin);

// AINative OAuth initiation: mints a SIGNED, time-limited state and returns the
// authorize URL for the browser. Issue #1751 — there was no server-side
// initiation at all, which is why the callback had no state to verify against.
// Rate-limited like every other unauthenticated auth route here.
router.get(
  '/oauth/ainative/start',
  createEndpointRateLimiter('/api/v1/auth/login'),
  authController.ainativeOAuthStart
);

// AINative OAuth callback: handles redirect from AINative after user authorizes.
//
// Issue #1751: this route had NO rate limiter, unlike '/exchange-token' and
// '/ainative-login' above — while being the one that mints a real 24h access
// token plus a 7d refresh token. Least protected, highest value.
router.get(
  '/callback/ainative',
  createEndpointRateLimiter('/api/v1/auth/login'),
  authController.ainativeOAuthCallback
);

// Issue #2369: linking an AINative login to an existing local password
// account requires proof of the local account first. Rate-limited the same
// as every other unauthenticated auth route here.
router.post(
  '/ainative/link/request-token',
  createEndpointRateLimiter('/api/v1/auth/login'),
  authController.requestAinativeLinkToken
);
router.post(
  '/ainative/link/confirm',
  createEndpointRateLimiter('/api/v1/auth/login'),
  authController.confirmAinativeLink
);

// New routes for OCAE-203
// Token management
router.post('/token/refresh', createEndpointRateLimiter('/api/v1/auth/login'), authController.refreshToken);
router.post('/logout', authenticateToken, auditAction('logout', 'auth'), authController.logout);

// Password reset flow
router.post('/password/reset-request', createEndpointRateLimiter('/api/v1/auth/password/reset-request'), authController.requestPasswordReset);
router.post('/password/verify-token', createEndpointRateLimiter('/api/v1/auth/password/verify-token'), authController.verifyResetToken);
router.post('/password/reset', createEndpointRateLimiter('/api/v1/auth/password/reset'), authController.resetPassword);

// User profile
router.get('/profile', authenticateToken, authController.getUserProfile);
router.put('/profile', authenticateToken, authController.updateUserProfile);
router.post('/profile/avatar', authenticateToken, avatarUpload.single('avatar'), authController.uploadAvatar);

// GET /api/v1/auth/me - Get current user (provisions on first call)
// Frontend should call this immediately after AINative login
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const User = require('../../models/User');
    const userId = req.user.userId;
    let fullUser = await User.findOne({ userId });
    if (!fullUser) {
      const { isValidObjectId } = require('../../services/zerodbService');
      if (isValidObjectId && isValidObjectId(userId)) {
        fullUser = await User.findById(userId);
      }
    }
    // Issue #2242: flag whether this user still owes an acceptance at the
    // current version, so a client restoring a session (not just one that just
    // logged in) can show the one-time modal. Never fails /me.
    const termsController = require('../../controllers/termsController');
    const termsStatus = await termsController.getTermsStatus(req.user.userId);
    res.status(200).json({
      user: {
        userId: req.user.userId,
        email: req.user.email,
        name: req.user.name || (fullUser ? `${fullUser.firstName || ''} ${fullUser.lastName || ''}`.trim() : ''),
        role: fullUser?.role || req.user.role,
        permissions: fullUser?.permissions || req.user.permissions,
        companyId: fullUser?.companyId || req.user.companyId,
        onboardingCompleted: fullUser?.onboardingCompleted || false,
        profileCompleted: fullUser?.profileCompleted || false
      },
      provisioned: true,
      ...termsStatus
    });
  } catch (err) {
    res.status(200).json({
      user: {
        userId: req.user.userId,
        email: req.user.email,
        name: req.user.name,
        role: req.user.role,
        permissions: req.user.permissions,
        companyId: req.user.companyId,
        onboardingCompleted: false,
        profileCompleted: false
      },
      provisioned: true
    });
  }
});

// Issue #2242: POST /api/v1/auth/me/terms/accept — authenticated, idempotent.
// Records acceptance of the current version of every document for the caller.
const termsControllerModule = require('../../controllers/termsController');
router.post('/me/terms/accept', authenticateToken, termsControllerModule.acceptTerms);

// Change password (authenticated)
router.put('/change-password', authenticateToken, auditAction('change_password', 'auth'), authController.changePassword);

// Email verification
router.post('/verify/send', authenticateToken, authController.sendVerificationEmail);
router.get('/verify/:token', authController.verifyEmail);

// Resend verification email — unauthenticated; used when a pending user cannot log in
router.post('/resend-verification', createEndpointRateLimiter('/api/v1/auth/resend-verification'), authController.resendVerification);

// Admin token — gated by ADMIN_SECRET env var, no rate limit
router.post('/admin-token', authController.adminToken);

// Admin force-password — gated by ADMIN_SECRET, bypasses old password requirement
router.post('/admin-force-password', authController.adminForcePassword);

module.exports = router;
