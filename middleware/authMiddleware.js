/**
 * Authentication Middleware
 *
 * [Feature] OCAE-208: Implement share class management endpoints
 * [Feature] OCAE-302: Implement role-based access control
 * [Feature] OCAE-204: Implement company management endpoints
 * [Bug] OCDI-302: Fix User Authentication Test Failures
 * [Bug] OCAE-206: Fix Permission & Role-Based Access Control Tests
 *
 * JWT-based authentication middleware for API routes with improved
 * reliability and token management. Uses ZeroDB as the primary database.
 */

const jwt = require('jsonwebtoken');
const axios = require('axios');
const crypto = require('crypto');
const User = require('../models/User');
const marketingAudienceService = require('../services/marketingAudienceService');
const { promisify } = require('util');

// AINative API configuration for token validation
// Issue #1325: this was
//   process.env.AINATIVE_API_URL || process.env.ZERODB_BASE_URL || 'https://api.ainative.studio'
// duplicated verbatim here and in the other auth file. ZERODB_BASE_URL is a
// DATABASE base URL whose documented value ends in /api/v1, so taking that
// fallback and appending /api/v1/auth/me produced /api/v1/api/v1/auth/me — a
// 404 that never reaches the resource (#1082 fixed the same doubling inside
// zerodbService; these files read the env var themselves, so it never reached
// them). The two variables can also point at different services entirely,
// which would silently make a ZeroDB URL the endpoint that validates tokens.
//
// Now one shared resolver, which drops the ZeroDB fallback and normalises a
// trailing /api/v1 idempotently — production's value does NOT carry that
// suffix, contrary to the docs, so the resolver has to be correct either way.
const { resolveAuthBaseUrl } = require('../utils/authBaseUrl');
const AINATIVE_API_URL = resolveAuthBaseUrl();

// Configuration constants
const JWT_VERIFICATION_TIMEOUT_MS = 5000; // 5 seconds timeout for JWT verification
const TOKEN_BLACKLIST_TTL = 3600; // 1 hour TTL for blacklisted tokens

// T2-4: Use in-memory token blacklist with TTL tracking
// Map<token, expiresAt> instead of a bare Set, so we can periodically purge expired entries
let tokenBlacklist = new Map();

// User lookup cache: Map<userId, { user, expiresAt }>
// Prevents a ZeroDB query on every authenticated request (critical for free-tier rate limits).
// Issue #2162: lives in ./userCache so that every writer of the users table
// (models/User.js, the direct zerodbService writers) can invalidate it.
const userCache = require('./userCache');

// Periodic cleanup of stale user cache entries (every 5 minutes)
setInterval(() => {
  const purged = userCache.purgeExpired();
  if (purged > 0) {
    console.log(`[AuthMiddleware] Purged ${purged} stale user cache entries`);
  }
}, 5 * 60 * 1000).unref();

async function findUserCached(userId) {
  const now = Date.now();
  const cached = userCache.getCachedUser(userId);
  if (cached) return cached;
  // Retry up to 3 times on transient ZeroDB errors
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const user = await User.findOne({ userId });
      if (user) userCache.setCachedUser(userId, user, now);
      return user;
    } catch (err) {
      const status = err.response?.status;
      const isTransient = status === 502 || status === 503 || status === 504 ||
        err.code === 'ECONNRESET' || err.code === 'ECONNABORTED' ||
        (err.message && err.message.includes('timeout'));
      if (!isTransient || attempt === 3) throw err;
      lastErr = err;
      await new Promise(r => setTimeout(r, 400 * attempt));
    }
  }
  throw lastErr;
}

// Periodic cleanup of expired blacklisted tokens (every 10 minutes)
const BLACKLIST_CLEANUP_INTERVAL = 10 * 60 * 1000;
setInterval(() => {
  if (tokenBlacklist instanceof Map) {
    const now = Date.now();
    let purged = 0;
    for (const [token, expiresAt] of tokenBlacklist) {
      if (expiresAt <= now) {
        tokenBlacklist.delete(token);
        purged++;
      }
    }
    if (purged > 0) {
      console.log(`[AuthMiddleware] Purged ${purged} expired tokens from blacklist (remaining: ${tokenBlacklist.size})`);
    }
  }
}, BLACKLIST_CLEANUP_INTERVAL).unref(); // .unref() so this doesn't prevent process exit

// Setup Redis client if available (conditionally loaded)
let redisClient = null;
try {
  // Only try to use Redis if the env var is set
  if (process.env.REDIS_URL) {
    // Dynamically import Redis to avoid issues in environments where it's not installed
    const redis = require('redis');
    redisClient = redis.createClient({
      url: process.env.REDIS_URL
    });
    
    // Log connection status
    redisClient.on('connect', () => console.log('Redis connected for token blacklisting'));
    redisClient.on('error', err => {
      console.error('Redis error:', err);
      // If Redis connection fails, fallback to memory
      redisClient = null;
    });
    
    // Connect to Redis
    redisClient.connect().catch(err => {
      console.error('Redis connection failed:', err);
      redisClient = null;
    });
  }
} catch (error) {
  console.error('Redis client initialization failed, using in-memory blacklist:', error);
  redisClient = null;
}

/**
 * Verifies the JWT token in the Authorization header
 * Enhanced with MongoDB retry logic and improved error handling
 * 
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @param {Function} next - Express next middleware function
 */
const authenticateToken = async (req, res, next) => {
  try {
    // Get token from Authorization header or query param (for iframe/embed use)
    const authHeader = req.headers.authorization;
    let token;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    } else if (req.query && req.query.token) {
      const path = req.path || req.url || '';
      if (path.includes('/documents/') || path.includes('/files/') || path.includes('/download')) {
        token = req.query.token;
      }
    }

    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }
    
    // API key fast-path: tokens starting with 'ocs_' are self-service API keys
    if (token.startsWith('ocs_')) {
      const { resolveApiKey } = require('../controllers/apiKeyController');
      const apiUser = await resolveApiKey(token);
      if (!apiUser) {
        return res.status(401).json({ message: 'Invalid API key' });
      }
      req.user = apiUser;
      req.token = token;
      return next();
    }

    // Check if token is blacklisted
    if (await isTokenBlacklisted(token)) {
      return res.status(401).json({ message: 'Token is invalidated' });
    }

    // Verify token with timeout
    if (!process.env.JWT_SECRET) {
      throw new Error('JWT_SECRET environment variable is required');
    }
    
    const decoded = await verifyTokenWithTimeout(
      token, 
      process.env.JWT_SECRET,
      JWT_VERIFICATION_TIMEOUT_MS
    );
    
    // Try to find or provision user in our database
    // Support both 'userId' and 'sub' (standard JWT claim) for user ID
    const tokenUserId = decoded.userId || decoded.sub;
    let user = await findUserCached(tokenUserId);

    // If user not found but token has user info, provision them
    if (!user && tokenUserId && decoded.email) {
      console.log(`Provisioning user from JWT: ${decoded.email}`);
      user = await provisionUserFromToken(decoded);
      // Cache the newly provisioned user
      if (user) userCache.setCachedUser(tokenUserId, user);
    }

    // Agent tokens: type==='agent' in payload — authenticate without DB user lookup
    if (!user && decoded.type === 'agent') {
      req.user = {
        userId: tokenUserId,
        _id: tokenUserId,
        email: null,
        // type is what rbacMiddleware's agent guards (hasAgentCapability,
        // requireUserNotAgent, rejectPendingReviewAgent) key off — it must be
        // carried through, not just role/isAgent.
        type: 'agent',
        role: 'agent',
        capabilities: decoded.capabilities || [],
        // Provisioning status from the token. Self-provisioned agents arrive as
        // 'pending_review' and are hard-capped downstream to read:cap-table;
        // tokens predating that field default to 'active'.
        status: decoded.status || 'active',
        companyId: decoded.company_id || null,
        isAgent: true,
      };
      req.token = token;
      return next();
    }

    if (!user && decoded.role) {
      if (process.env.NODE_ENV === 'production') {
        return res.status(401).json({ message: 'User not found' });
      }
      req.user = {
        userId: tokenUserId,
        _id: tokenUserId,
        email: decoded.email,
        role: decoded.role,
        permissions: decoded.permissions || [],
        companyId: decoded.companyId
      };
      req.token = token;
      return next();
    }

    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    // Check if user is active
    if (user.status !== 'active') {
      return res.status(403).json({ message: 'Account is not active' });
    }

    const effectiveRole = user.role || decoded.role;
    req.user = {
      userId: user.userId,
      _id: user._id || user.userId,
      email: user.email,
      role: effectiveRole,
      permissions: user.permissions || [],
      companyId: user.companyId || decoded.companyId || null
    };
    
    // Attach token to request for potential blacklisting on logout
    req.token = token;
    
    // Continue with the request
    next();
  } catch (error) {
    // Preserve the original JWT error name before any async work that could
    // overwrite the error reference in scope.
    const originalErrorName = error.name;

    // If local JWT verification fails with a token-level error, attempt
    // AINative token validation as a fallback (tokens issued by AINative
    // are not signed with our JWT_SECRET).
    if (
      originalErrorName === 'JsonWebTokenError' ||
      originalErrorName === 'TokenExpiredError' ||
      originalErrorName === 'NotBeforeError'
    ) {
      try {
        // Extract token again for AINative validation
        const authHeader = req.headers.authorization;
        const token = authHeader ? authHeader.split(' ')[1] : null;

        if (token) {
          const ainativeUser = await validateAINativeToken(token);

          // Provision or retrieve local user record
          const localUser = await provisionAINativeUser(ainativeUser);

          // Issue #2369: a pending-link or refused identity must never reach
          // req.user — this is request authentication, not a login flow with
          // a UI to resolve it. Fail closed, exactly like an invalid token.
          if (localUser.requiresLinking || localUser.refused) {
            return res.status(401).json({ message: 'AINative account requires linking before use' });
          }

          // Set user from local record (same shape as normal auth path)
          req.user = {
            userId: localUser.userId,
            _id: localUser._id || localUser.userId,
            email: localUser.email,
            role: localUser.role || 'employee',
            permissions: localUser.permissions || [],
            companyId: localUser.companyId
          };

          req.token = token;
          return next();
        }
      } catch (ainativeError) {
        // AINative validation also failed — fall through to the 401 response
        // below using the *original* JWT error name.
        console.error('AINative token validation failed:', ainativeError.message);
      }
    }

    // Return the appropriate 4xx response based on the original error.
    // All JWT-level errors (invalid signature, expired, not-yet-valid, timeout)
    // are client errors and must never produce a 500.
    if (originalErrorName === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Token expired' });
    }
    if (
      originalErrorName === 'JsonWebTokenError' ||
      originalErrorName === 'NotBeforeError'
    ) {
      return res.status(401).json({ message: 'Invalid token' });
    }
    if (originalErrorName === 'TokenVerificationTimeoutError') {
      return res.status(401).json({ message: 'Token verification timed out' });
    }

    // ZeroDB / upstream network errors should not log the user out.
    // Return 503 so the frontend can distinguish a transient backend failure
    // from a real auth failure (401/403).
    if (error.isAxiosError || error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT') {
      console.error('Authentication error (upstream unavailable):', error.message);
      return res.status(503).json({ message: 'Service temporarily unavailable, please retry' });
    }
    console.error('Authentication error:', error);
    res.status(500).json({ message: 'Authentication error' });
  }
};

/**
 * Validate token against AINative API
 * Used when local JWT verification fails (for tokens issued by AINative)
 *
 * @param {string} token - JWT token to validate
 * @returns {Promise<Object>} - User data from AINative
 * @throws {Error} - On validation failure
 */
const validateAINativeToken = async (token) => {
  try {
    const response = await axios.get(`${AINATIVE_API_URL}/api/v1/auth/me`, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      timeout: 10000
    });

    // AINative returns user object with id, email, name, etc.
    const ainativeUser = response.data;

    return {
      userId: ainativeUser.id,
      email: ainativeUser.email,
      name: ainativeUser.name,
      role: 'employee', // Default role for AINative users
      permissions: [],
      isAINativeUser: true
    };
  } catch (error) {
    const ainativeError = new Error('AINative token validation failed');
    ainativeError.name = 'AINativeValidationError';
    ainativeError.originalError = error;
    throw ainativeError;
  }
};

/**
 * Provision user from decoded JWT token
 * Creates a local user record for users authenticated via JWT
 *
 * @param {Object} decoded - Decoded JWT payload
 * @returns {Promise<Object>} - Local user record
 */
const provisionUserFromToken = async (decoded) => {
  try {
    // Check if user already exists
    let localUser = await User.findByEmail(decoded.email);
    if (localUser) {
      await User.updateLastLogin(localUser.userId);
      return localUser;
    }

    console.log(`Creating new user from JWT: ${decoded.email}`);

    // Parse name
    const name = decoded.name || decoded.displayName || decoded.email.split('@')[0];
    const nameParts = name.split(' ');
    const firstName = nameParts[0] || 'User';
    const lastName = nameParts.slice(1).join(' ') || '';

    const newUser = await User.create({
      userId: decoded.userId,
      email: decoded.email,
      firstName: firstName,
      lastName: lastName,
      displayName: name,
      password: crypto.randomBytes(32).toString('hex'),
      role: decoded.role || 'employee',
      status: 'active',
      permissions: User.getPermissionsForRole(decoded.role || 'employee'),
      companyId: decoded.companyId || null,
      lastLogin: new Date().toISOString(),
      authProvider: 'jwt'
    });

    console.log(`User provisioned: ${newUser.email} (${newUser.userId})`);
    return newUser;
  } catch (error) {
    console.error('Failed to provision user from token:', error.message);
    return null;
  }
};

/**
 * Provision user on first AINative login
 * Creates a local user record for AINative authenticated users
 *
 * @param {Object} ainativeUser - User data from AINative validation
 * @returns {Promise<Object>} - Local user record
 */
const provisionAINativeUser = async (ainativeUser) => {
  try {
    // Issue #2369: a returning AINative user is matched by ainativeId FIRST,
    // never by email alone. ainativeId is only ever set after an explicit
    // link (first-time provisioning below, or a confirmed link via
    // confirmAinativeLink), so a match here needs no re-verification.
    const linkedUser = await User.findByAinativeId(ainativeUser.userId);
    if (linkedUser) {
      await User.updateLastLogin(linkedUser.userId);
      return linkedUser;
    }

    // No linked account yet for this AINative identity. An email match now
    // is NOT sufficient proof the two belong to the same person — that was
    // the vulnerability (#2369): the account owning this email may be an
    // unrelated local password account, or even a DIFFERENT AINative
    // identity's linked account.
    const emailMatch = await User.findByEmail(ainativeUser.email);

    if (emailMatch) {
      if (emailMatch.authProvider === 'ainative') {
        // This account is already linked to AINative, but not to THIS
        // AINative identity (if it were, findByAinativeId above would have
        // matched it). Refuse outright rather than silently resolving
        // either way, and log it — this is a real identity mismatch, not a
        // normal login failure.
        console.error(
          `[#2369] AINative identity mismatch: login for ainativeId=${ainativeUser.userId} ` +
          `matched an email already linked to a different ainativeId on user ${emailMatch.userId}.`
        );
        return { refused: true, reason: 'ainative_identity_mismatch' };
      }

      // A genuine local password account shares this email. Do not sign
      // into it and do not touch it — the AINative login has not yet proven
      // it belongs to the same person. Linking requires separate proof
      // (the account's current password, or a one-time emailed token) via
      // confirmAinativeLink, which re-derives the candidate account
      // server-side from (email, ainativeId) rather than trusting a client-
      // supplied id — this result deliberately does NOT expose
      // emailMatch.userId, so an unauthenticated AINative login response can
      // never be used to enumerate which local account id an email maps to.
      return {
        requiresLinking: true,
        userId: null,
        email: ainativeUser.email,
        ainativeUserId: ainativeUser.userId,
        ainativeDisplayName: ainativeUser.name,
      };
    }

    // First-time login - create new user record
    console.log(`Provisioning new user for AINative login: ${ainativeUser.email}`);

    // Parse name into first/last
    const nameParts = (ainativeUser.name || ainativeUser.email.split('@')[0]).split(' ');
    const firstName = nameParts[0] || 'User';
    const lastName = nameParts.slice(1).join(' ') || '';

    const newUser = await User.create({
      userId: ainativeUser.userId,
      email: ainativeUser.email,
      firstName: firstName,
      lastName: lastName,
      displayName: ainativeUser.name || ainativeUser.email.split('@')[0],
      password: crypto.randomBytes(32).toString('hex'), // Random — SSO users don't use password auth
      role: 'employee',
      status: 'active',
      permissions: User.getPermissionsForRole('employee'),
      profile: {
        bio: '',
        avatar: null,
        avatarThumbnail: null,
        phoneNumber: null,
        address: {}
      },
      lastLogin: new Date().toISOString(),
      authProvider: 'ainative',
      ainativeId: ainativeUser.userId
    });

    console.log(`Successfully provisioned user: ${newUser.email} (${newUser.userId})`);

    // Issue #2241: sync the newly-provisioned SSO user into the dedicated
    // OpenCapStack Resend marketing audience. This sits AFTER the User.create
    // and BEFORE the return, i.e. only on the FIRST-login provisioning path —
    // the existing-user branch above returns early, so a returning SSO user is
    // never re-synced (the issue requires sync on account creation only, not on
    // every login). FIRE-AND-FORGET: not awaited, so SSO login latency and
    // success are unaffected. The service never throws; the `.catch` guards any
    // future regression. No marketing-consent flag exists on the User model
    // (#2241), so `unsubscribed` defaults to false.
    marketingAudienceService
      .upsertContact({ email: newUser.email, firstName: newUser.firstName, lastName: newUser.lastName })
      .catch(() => {});

    // Issue #2242: a NEW user provisioned via AINative SSO accepts the current
    // terms as part of first-account creation (per the contract — the frontend
    // shows the checkbox before the first SSO account is created). Record one
    // append-only row per document. Best-effort: a recording failure must never
    // block SSO login.
    try {
      const termsController = require('../controllers/termsController');
      await termsController.recordCurrentAcceptance(newUser.userId || newUser._id, {
        source: 'sso',
      });
    } catch (termsErr) {
      console.error(
        `[#2242] Failed to record terms acceptance for SSO user ${newUser.email}: ${termsErr.message}`
      );
    }

    return newUser;
  } catch (error) {
    console.error('Failed to provision AINative user:', error.message);
    // Return basic user data if provisioning fails - don't block login
    return {
      userId: ainativeUser.userId,
      email: ainativeUser.email,
      name: ainativeUser.name,
      role: 'employee',
      permissions: [],
      isAINativeUser: true,
      provisioningFailed: true
    };
  }
};

/**
 * Promise-based JWT verify with timeout
 *
 * @param {string} token - JWT token to verify
 * @param {string} secret - Secret to use for verification
 * @param {number} timeoutMs - Timeout in milliseconds
 * @returns {Promise<Object>} - Decoded token payload
 * @throws {Error} - On verification failure or timeout
 */
const verifyTokenWithTimeout = (token, secret, timeoutMs) => {
  return new Promise((resolve, reject) => {
    // Set a timeout to reject the promise if verification takes too long
    const timeoutId = setTimeout(() => {
      const error = new Error('Token verification timed out');
      error.name = 'TokenVerificationTimeoutError';
      reject(error);
    }, timeoutMs);
    
    try {
      // Verify the token
      const decoded = jwt.verify(token, secret);
      clearTimeout(timeoutId);
      resolve(decoded);
    } catch (error) {
      clearTimeout(timeoutId);
      reject(error);
    }
  });
};

/**
 * Alias for authenticateToken to maintain consistent naming across codebase
 * Used by company management routes (OCAE-204)
 */
const authenticate = authenticateToken;

/**
 * Check if a token is blacklisted
 * Uses Redis if available, otherwise falls back to in-memory Set
 * 
 * @param {string} token - JWT token to check
 * @returns {Promise<boolean>} - True if blacklisted, false otherwise
 */
const isTokenBlacklisted = async (token) => {
  // If Redis client exists and is ready, try to use it
  if (redisClient && redisClient.isReady) {
    try {
      // Check if token exists in Redis
      const result = await redisClient.get(`blacklist:${token}`);
      return result !== null;
    } catch (error) {
      console.error('Redis blacklist check failed:', error);
      // Fall back to in-memory blacklist
      const expiresAt = tokenBlacklist.get(token);
      return expiresAt !== undefined && expiresAt > Date.now();
    }
  } else {
    // Use in-memory blacklist with TTL check
    const expiresAt = tokenBlacklist.get(token);
    return expiresAt !== undefined && expiresAt > Date.now();
  }
};

/**
 * Check token blacklist - synchronous version for backward compatibility
 * @deprecated Use isTokenBlacklisted instead
 */
const checkTokenBlacklist = (token) => {
  // For backward compatibility, return synchronously from memory
  const expiresAt = tokenBlacklist.get(token);
  return expiresAt !== undefined && expiresAt > Date.now();
};

/**
 * Add token to blacklist
 * Uses Redis if available, otherwise falls back to in-memory Set
 * 
 * @param {string} token - JWT token to blacklist
 * @returns {Promise<boolean>} - True if successful
 */
const blacklistToken = async (token) => {
  try {
    // Always add to in-memory blacklist with TTL as a fallback
    tokenBlacklist.set(token, Date.now() + (TOKEN_BLACKLIST_TTL * 1000));
    
    // If Redis client exists and is ready, try to use it
    if (redisClient && redisClient.isReady) {
      try {
        // Add to Redis with TTL
        await redisClient.setEx(`blacklist:${token}`, TOKEN_BLACKLIST_TTL, '1');
        return true;
      } catch (error) {
        console.error('Redis blacklist add failed:', error);
        // Return true because we've already added to in-memory blacklist
        return true;
      }
    }
    
    return true;
  } catch (error) {
    console.error('Token blacklisting failed:', error);
    return false;
  }
};

// Export all functions
module.exports = {
  authenticateToken,
  authenticate,
  checkTokenBlacklist,
  isTokenBlacklisted,
  blacklistToken,
  verifyTokenWithTimeout,
  validateAINativeToken,
  provisionAINativeUser,
  provisionUserFromToken,
  // Issue #2162: drop a user's cached row after a write to it
  invalidateCachedUser: userCache.invalidateCachedUser,
  clearUserCache: userCache.clearUserCache,
  // Test helper — clears the in-memory user cache between test cases
  __clearCacheForTesting: () => userCache.clearUserCache()
};
