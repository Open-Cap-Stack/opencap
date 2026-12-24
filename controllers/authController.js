/**
 * Authentication Controller
 *
 * [Feature] OCAE-202: Implement user registration endpoint
 * [Feature] OCAE-303: Implement password reset functionality
 * [Bug] OCDI-302: Fix User Authentication Test Failures
 *
 * Contains methods for user registration, authentication, and profile management.
 */

const User = require('../models/User');
const { isValidObjectId } = require('../utils/inputSanitizer');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const axios = require('axios');
const emailService = require('../services/emailService');
const { OAuth2Client } = require('google-auth-library');
const { blacklistToken, isTokenBlacklisted, provisionAINativeUser } = require('../middleware/authMiddleware');
const { sanitizeUser } = require('../utils/sanitizeUser');
const analyticsService = require('../services/analyticsService');
const marketingAudienceService = require('../services/marketingAudienceService');
const { isValidEmailFormat, EMAIL_FORMAT_ERROR } = require('../utils/emailFormat');
// Issue #2242: terms-acceptance contract. Config holds the current versions +
// the TERMS_REQUIRED_AT_SIGNUP flag; the controller holds the record/status
// helpers shared by register, login, SSO provisioning and /me.
const termsConfig = require('../config/terms');
const termsController = require('./termsController');

// AINative API URL for token validation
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

/**
 * Issue #1751 — signed OAuth state for the AINative SSO flow.
 *
 * `createState`/`verifyState` live in utils/oauthState.js rather than here so
 * the algorithm has one home; see that file for why they are NOT the ones in
 * quickbooksOAuthController (that pair is coupled to a companyId payload and is
 * a live, #1306-hardened control I chose not to churn for a second caller).
 */
const {
  createState: createOAuthState,
  verifyState: verifyOAuthState,
  // #1780: the enforcement predicate, shared so the boot-time warning in
  // config/validateEnv.js cannot disagree with these two gates about whether
  // an unsigned state is refused. See its docblock for why a re-spelled
  // presence check goes silent on REQUIRE_STATE=1.
  isStateEnforced,
  createBrowserBinding,
  checkBrowserBinding,
  DEFAULT_TTL_MS: OAUTH_STATE_TTL_MS
} = require('../utils/oauthState');

const AINATIVE_STATE_SECRET_VAR = 'AINATIVE_OAUTH_STATE_SECRET';

/**
 * Issue #2157: the cookie that binds an AINative OAuth state to the browser
 * that called /start. HttpOnly, so page script cannot read or plant it.
 * SameSite=Lax, so it is still sent on the top-level redirect back from
 * AINative and on the same-site credentialed XHR from opencapstack.com. Path
 * covers /oauth/ainative/start, /callback/ainative and /exchange-token.
 *
 * Production topology, checked rather than assumed: the frontend's axios
 * client calls https://api.opencapstack.com/api/v1 directly (NEXT_PUBLIC_API_URL
 * is baked in by its Dockerfile), so this is a host-only cookie on the API host,
 * which is the same host the AINative redirect_uri lands on.
 */
const AINATIVE_BIND_COOKIE = 'ocs_ainative_oauth';
const ainativeBindCookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/api/v1/auth',
  maxAge: OAUTH_STATE_TTL_MS
});

/**
 * Issue #2157: is this verified state being presented by the browser it was
 * minted for? Returns true when it is safe to proceed. When it is not, the
 * caller refuses if enforcement is on. When enforcement is off, it is logged
 * and accepted, the same rollout contract as the unsigned-state branch.
 */
function ainativeBindingAllows(req, verified, where) {
  const binding = checkBrowserBinding(verified, req.cookies && req.cookies[AINATIVE_BIND_COOKIE]);
  if (binding === 'ok') return true;
  if (isStateEnforced()) {
    console.warn(`[auth #2157] ${where}: refused a signed state not bound to this browser (${binding})`);
    return false;
  }
  console.warn(
    `[auth #2157] ${where}: signed state is not bound to this browser (${binding}); ` +
    'accepting because AINATIVE_OAUTH_REQUIRE_STATE is off. This request is NOT CSRF-protected.'
  );
  return true;
}

/**
 * Issue #1233 — the claim that makes a password-reset token distinguishable
 * from every other JWT this file mints.
 *
 * Reset tokens carried only { userId }, signed with
 * JWT_RESET_SECRET || JWT_SECRET. JWT_RESET_SECRET is NOT set in production
 * (verified via `railway variables`), so the fallback is the live path — and
 * login access tokens are signed with that same JWT_SECRET carrying
 * { userId, email, role, permissions, companyId }, a superset of what the
 * reset path inspected. Any stolen access token was therefore a working
 * password-reset token: no inbox access needed, and no reset email for the
 * victim to notice.
 */
const PASSWORD_RESET_TOKEN_TYPE = 'password_reset';

/**
 * Issue #1249 (step 4) — the same claim for email-verification tokens.
 *
 * #1249 asked for "the same audit for JWT_VERIFICATION_SECRET", noting that
 * #1233's type-claim fix does not cover email-verification tokens. It does
 * not, and this path was worse than the reset one.
 *
 * `sendVerificationEmailToUser` minted only { userId } signed with
 * getVerificationSecret() — JWT_VERIFICATION_SECRET || JWT_SECRET, and that
 * variable is no more set in production than JWT_RESET_SECRET is. `verifyEmail`
 * verified with the same fallback and read only decoded.userId, so an access
 * token (or, after #1233, a reset token) was a valid verification token.
 *
 * What made it worse than #1233: verifyEmail writes
 * `{ emailVerified: true, status: 'active' }` unconditionally, and `status` is
 * load-bearing. models/User.js enumerates ['active','pending','inactive',
 * 'suspended']; middleware/authMiddleware.js refuses any request whose user is
 * not 'active'; login refuses 'inactive'/'suspended'; and
 * controllers/userController.js soft-deletes by setting status 'inactive'.
 * GET /api/v1/auth/verify/:token is public (routes/v1/authRoutes.js:102, no
 * authenticateToken, unlike its sibling on line 101), so it was the one
 * unauthenticated endpoint that could write status:'active' — letting a
 * suspended or offboarded user reactivate themselves with any token they still
 * held.
 */
const EMAIL_VERIFICATION_TOKEN_TYPE = 'email_verification';

/**
 * Issue #2369 — a short-lived, purpose-scoped token carrying a VERIFIED
 * AINative identity through the OAuth-callback redirect to the frontend's
 * link-confirmation step, when provisionAINativeUser returns
 * `requiresLinking`.
 *
 * Carries only { ainativeUserId, email, type, exp }, never a session claim
 * (no role/permissions/companyId) — confirmAinativeLink re-derives the
 * candidate local account server-side from (email, ainativeUserId) rather
 * than trusting anything else in this token, and the account is still only
 * linked after the caller separately proves control of it (password or
 * emailed one-time token). This token proves "an AINative login for this
 * email just succeeded," nothing more.
 */
const AINATIVE_LINK_PENDING_TOKEN_TYPE = 'ainative_link_pending';

/**
 * Verifies a password-reset token, returning { decoded } or { error }.
 *
 * Shared by verifyResetToken and resetPassword so the two cannot drift — the
 * #984 lesson, where the same comparison was reimplemented per call site and
 * one copy missed a later correction.
 */
const verifyPasswordResetToken = (token) => {
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_RESET_SECRET || process.env.JWT_SECRET);
  } catch (tokenError) {
    return { error: 'Invalid or expired token' };
  }

  // The decisive check. Without it any JWT signed with the same secret — an
  // access token, a refresh token, a verification token — passes.
  if (decoded?.type !== PASSWORD_RESET_TOKEN_TYPE) {
    return { error: 'Invalid or expired token' };
  }

  if (!decoded.userId) {
    return { error: 'Invalid or expired token' };
  }

  return { decoded };
};

/**
 * Single-use enforcement: the token's jti must still match the one stored on
 * the user row at mint time.
 *
 * Tokens minted before this change carry no jti and have no stored value to
 * match, so they are refused — correct, since those are precisely the tokens
 * that are currently replayable.
 */
const resetTokenIsUnused = (decoded, user) => {
  if (!decoded.jti) return false;
  return user?.passwordResetToken === decoded.jti;
};

// Initialize Google OAuth client only when configured
const googleClient = process.env.GOOGLE_CLIENT_ID
  ? new OAuth2Client(process.env.GOOGLE_CLIENT_ID)
  : null;

/**
 * Secret used to sign and verify email-verification tokens.
 *
 * Issue #851: the sender used to fall back to JWT_SECRET while the verifier read
 * JWT_VERIFICATION_SECRET with no fallback. JWT_VERIFICATION_SECRET is not set in
 * production, so links were signed with one key and verified against `undefined` —
 * every verification link failed with 400. Both sides must resolve the secret
 * identically, which is what this helper guarantees.
 */
const getVerificationSecret = () =>
  process.env.JWT_VERIFICATION_SECRET || process.env.JWT_SECRET;

/**
 * Issue #1249 (step 4): verifies an email-verification token, returning
 * { decoded } or { error }.
 *
 * Kept as a shared helper for the #984 reason the reset path cites: the same
 * comparison reimplemented per call site drifts, and one copy misses a later
 * correction.
 *
 * The type check is deliberately ASYMMETRIC — it refuses a WRONG type but
 * tolerates a MISSING one. A verification link minted before this change
 * carries no `type` claim and has a 24h expiry, so refusing untyped tokens
 * outright would break every link already sitting in someone's inbox. That
 * tolerance does not reopen the hole, because the dangerous tokens are excluded
 * on what they DO carry:
 *
 *   - a password-reset token carries type 'password_reset'   -> wrong type
 *   - a login access token carries no type, but always carries `role` and
 *     `email`, which a verification token has never carried -> refused on shape
 *
 * Refusing an access token on its distinguishing claims rather than on a
 * missing `type` is the part that actually matters: checking `type` alone would
 * walk an access token straight through the legacy door.
 */
const verifyEmailVerificationToken = (token) => {
  let decoded;
  try {
    decoded = jwt.verify(token, getVerificationSecret());
  } catch (tokenError) {
    return { error: 'Invalid or expired verification token' };
  }

  if (decoded?.type && decoded.type !== EMAIL_VERIFICATION_TOKEN_TYPE) {
    return { error: 'Invalid or expired verification token' };
  }

  if (!decoded?.type && (decoded?.role !== undefined || decoded?.email !== undefined)) {
    return { error: 'Invalid or expired verification token' };
  }

  if (!decoded?.userId) {
    return { error: 'Invalid or expired verification token' };
  }

  return { decoded };
};

/**
 * The only role a public, unauthenticated self-registration may obtain.
 *
 * Issue #851: `role` used to be read straight from the request body (defaulting to
 * 'founder'), so an anonymous caller could self-assign a role that passes the
 * hasRole() gate on equity grants, valuations, financial reports, exports, search,
 * SPV and board routes. Elevated roles are now only reachable through a flow that
 * proves authority: an invite (see controllers/employeeInviteController.js),
 * an admin role change, or company-ownership onboarding.
 */
const SELF_REGISTRATION_ROLE = 'investor';

/**
 * Issue #1562: normalise a submitted email without assuming it is a string.
 *
 * Four handlers — registerUser, loginUser, requestPasswordReset and
 * resendVerification, all unauthenticated — did this:
 *
 *     const email = req.body.email ? req.body.email.trim().toLowerCase() : null;
 *
 * The guard tests TRUTHINESS, so any truthy non-string reaches `.trim()` and
 * throws `TypeError: req.body.email.trim is not a function`, which each
 * handler's catch turns into a 500. Reproduced live on production:
 *
 *     POST /api/v1/auth/login {"email":{"$ne":null},"password":"x"} -> 500
 *
 * Returning null for a non-string is deliberately the SAME outcome as
 * "absent": all four handlers already reject a missing email with a 400, so a
 * wrong-typed email now takes that existing path instead of crashing. No new
 * branch, and no new message to keep consistent across four call sites.
 *
 * WHY THIS MATTERED MORE THAN THE STATUS CODE
 *
 * tests/security/sql-injection-prevention.test.js and
 * tests/security/owasp-top-10.test.js deliberately POST operator objects
 * (`{"$ne": null}`, `{"$regex": ...}`) at login — that is their whole purpose.
 * The endpoint 500'd on the payload rather than rejecting it cleanly, so their
 * assertions failed on the STATUS CODE while the protection itself was
 * working. Both suites sat in the "pre-existing, unrelated" bucket for that
 * reason. A security suite everyone has learned to ignore is worse than none.
 *
 * One helper rather than four inline type checks: four hand-copied
 * normalisations is the drift #984 documents, and the next correction would
 * reach three of them.
 *
 * @param {*} value - req.body.email, of unknown type
 * @returns {string|null} trimmed lowercase email, or null when absent, blank,
 *   or not a string
 */
const normalizeSubmittedEmail = (value) => (
  typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null
);

/**
 * Register a new user
 * Feature: OCAE-202: Implement user registration endpoint
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const registerUser = async (req, res) => {
  try {
    const { firstName, lastName, password, confirmPassword } = req.body;
    const email = normalizeSubmittedEmail(req.body.email);

    // Validate required fields
    const errors = [];
    if (!firstName) errors.push('First name is required');
    if (!lastName) errors.push('Last name is required');
    if (!email) errors.push('Email is required');
    if (!password) errors.push('Password is required');

    if (errors.length > 0) {
      return res.status(400).json({
        message: 'Validation failed',
        errors
      });
    }

    // Issue #1440: the hand-rolled regex here accepted `user..name@example.com`
    // — its local part was "anything but whitespace and @", so consecutive dots
    // passed. One shared validator now, because the same regex was hand-rolled
    // in eight other places and the copies already disagreed (this one required
    // a 2+ char TLD; the service copies accepted one character).
    if (!isValidEmailFormat(email)) {
      return res.status(400).json({ message: EMAIL_FORMAT_ERROR });
    }

    // Check if passwords match when confirmPassword is provided
    if (confirmPassword && password !== confirmPassword) {
      return res.status(400).json({ message: 'Passwords do not match' });
    }

    // Validate password strength
    if (password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters long' });
    }

    // Check for password complexity
    const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
    if (!passwordRegex.test(password)) {
      return res.status(400).json({
        message: 'Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character'
      });
    }

    // Issue #2242: terms-acceptance gate at signup.
    //
    // Behind TERMS_REQUIRED_AT_SIGNUP (default false). When ON, the caller must
    // send `accept_terms === true` and a `terms_version` that matches the
    // current version, else 422 — rejected BEFORE User.create, so no account is
    // created without an accepted-terms record. When OFF, the signup is accepted
    // regardless; a valid acceptance, if sent, is still recorded below after
    // the user exists (recorded-but-optional). The flip to true is config-only,
    // done once the frontend (#475) ships the checkbox.
    const acceptTermsRequested = req.body.accept_terms === true;
    const submittedTermsVersion = req.body.terms_version;
    const currentTermsVersion = termsConfig.getCurrentTermsVersion();
    const termsVersionMatches = submittedTermsVersion === currentTermsVersion;

    if (termsConfig.isTermsRequiredAtSignup()) {
      if (!acceptTermsRequested || !termsVersionMatches) {
        return res.status(422).json({
          message: 'You must accept the current Terms of Service and Privacy Policy to register.',
          code: 'TERMS_NOT_ACCEPTED',
          terms_version: currentTermsVersion,
        });
      }
    }

    // Issue #851: the caller does NOT choose their own role on public registration.
    // Everyone starts at the least-privileged role; the only exception is the
    // accountant path, which already proves authority with a shared invite code.
    // Any `role` in the request body is ignored rather than rejected, so existing
    // clients that still send one keep working — they just do not get what they ask for.
    const { accountantInviteCode, role: requestedRole } = req.body;
    let role = SELF_REGISTRATION_ROLE;

    if (requestedRole === 'accountant') {
      const expectedCode = process.env.ACCOUNTANT_INVITE_CODE;
      if (!expectedCode || accountantInviteCode !== expectedCode) {
        return res.status(403).json({ message: 'Invalid accountant invite code' });
      }
      role = 'accountant';
    }

    // Issue #2141: discarding `role` and `companyId` is a deliberate security
    // control (#851, #1197), but it used to be SILENT — the response was
    // identical whether the caller sent nothing, a typo, or an escalation
    // attempt. Rejecting with a 400 would break live clients (the accountant
    // signup page sends `role`, and older clients still do), so the fields stay
    // ignored and are now reported: listed in the response as `ignoredFields`
    // and logged, so the control is visible to the caller and auditable.
    const ignoredFields = [];
    if (requestedRole !== undefined && role !== requestedRole) ignoredFields.push('role');
    if (req.body.companyId !== undefined) ignoredFields.push('companyId');
    if (ignoredFields.length > 0) {
      console.warn(
        `[#2141] Self-registration ignored server-controlled field(s): ${ignoredFields.join(', ')}. `
        + `New accounts always start as '${SELF_REGISTRATION_ROLE}' with no company.`
      );
    }

    // Check if user already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: 'User already exists' });
    }

    // core#12459 phase 1: every new OpenCapStack sign-up also becomes a real
    // AINative account. Core's account is created FIRST and is the
    // authoritative check for "does this email already have an AINative
    // identity" — local validation above does not know about AINative
    // accounts at all. No local User row is created unless this call
    // visibly succeeds (201), so a failure here leaves NO half-made account
    // on either side.
    let ainativeUser;
    try {
      const coreResponse = await axios.post(
        `${AINATIVE_API_URL}/api/v1/auth/register`,
        {
          email,
          password,
          name: `${firstName} ${lastName}`.trim(),
          signup_source: 'opencapstack',
        },
        { timeout: 10000 }
      );
      ainativeUser = coreResponse.data?.user;
      if (!ainativeUser?.id) {
        throw new Error('AINative registration returned no user id');
      }
    } catch (coreError) {
      if (coreError.response?.status === 409) {
        return res.status(409).json({
          message: 'An AINative account already exists for this email. Please sign in with AINative to continue.',
          code: 'AINATIVE_ACCOUNT_EXISTS',
        });
      }
      console.error('AINative registration failed during signup:', coreError.message);
      return res.status(502).json({
        message: 'Could not create your account right now, please try again.',
      });
    }

    // Check if we're in development mode
    const isDevelopment = process.env.NODE_ENV === 'development';

    // Generate a userId if not provided
    const userId = req.body.userId ||
                 `${email.split('@')[0]}_${Date.now().toString(36).slice(-6)}`;

    // Issue #851: activation is gated on a provably-real mailbox.
    //
    // The gate only applies when we can actually deliver the mail. If no SMTP
    // credential is configured there is no way for the user to ever verify, and
    // gating would lock every new signup out of the product — which is exactly
    // the failure #514 had to clean up after. So when email is unavailable
    // (local dev, test, a misconfigured environment) we fall back to the previous
    // auto-active behaviour rather than creating an unreachable account.
    const canSendEmail = Boolean(process.env.EMAIL_PASS || process.env.RESEND_API_KEY);
    // core#12459 phase 1: the account is not verified until BOTH sides agree
    // it is. Core's own /register already enforces its own email-ownership
    // gate (email_verification_required in its response) independent of
    // this app's; requiring verification whenever EITHER side has not yet
    // confirmed it is the only choice that cannot under-gate the account —
    // OR-ing in the wrong direction (only OpenCapStack's gate) would let a
    // core-unverified account get an OpenCapStack session, and vice versa.
    const requireVerification = (canSendEmail && !isDevelopment) || ainativeUser.email_verified === false;

    // Create user object
    const userData = {
      userId,
      firstName,
      lastName,
      email,
      // core#12459 phase 1: this account signs in through AINative going
      // forward, exactly like an existing SSO-provisioned account
      // (provisionAINativeUser uses the identical pattern). The real
      // password lives on core's side, hashed there — storing it again
      // here, even hashed, would be a second copy of a credential this app
      // must never be asked to verify directly.
      password: crypto.randomBytes(32).toString('hex'),
      ainativeId: ainativeUser.id,
      authProvider: 'ainative',
      role,
      // Issue #1197: companyId was destructured straight from req.body and
      // written here unmodified, with nothing validating that the registering
      // caller had any relationship to, invitation to, or claim on it. Company
      // slugs are predictable ('ainative-studio'), so an unauthenticated
      // stranger could POST /auth/register naming a real customer, verify their
      // OWN email, and receive a genuine, fully-active, CORRECTLY-SCOPED JWT
      // inside that company.
      //
      // THAT IS WHY THIS IS WORSE THAN EVERY IDOR IN THIS SWEEP. The token is
      // not forged or over-privileged — it is legitimate. So every ownership
      // check added across ~35 issues today will correctly agree the attacker
      // belongs there. There is no downstream guard that SHOULD catch it,
      // because the downstream guards are working as designed. It is the same
      // self-legitimising shape as #1161/#1162's tenancy reassignment, applied
      // to the PRINCIPAL rather than to a record, and at the front door.
      //
      // Email verification is not mitigation: the attacker uses their own
      // address, so that step is satisfiable by construction. #851 made it
      // real, which is good and orthogonal.
      //
      // Set to null. Users.companyId already defaults to null, and every
      // LEGITIMATE company association derives the company server-side from
      // someone who already has authority:
      //   - employeeInviteController takes it from the INVITER's JWT
      //     (`req.user?.companyId`), never from the registrant;
      //   - the company-claim flow redeems a token that IS the credential;
      //   - the accountant path above already proves authority with a shared
      //     invite code before granting that role.
      // So refusing the client value breaks none of them — checked each before
      // changing this, because "it fails closed so it must be safe" is how
      // #1007 broke SPV lifecycle transitions.
      companyId: null,
      status: requireVerification ? 'pending' : 'active',
      emailVerified: !requireVerification
    };

    // Create user using ZeroDB pattern (race condition guard — mirrors OAuth flow)
    let user;
    try {
      user = await User.create(userData);
    } catch (createError) {
      const existingUser = await User.findOne({ email });
      if (existingUser) {
        return res.status(400).json({ message: 'User already exists' });
      }
      throw createError;
    }

    // Issue #2242: record the terms acceptance in the SAME operation as the
    // user create. Recorded when the caller sent a valid acceptance — which is
    // guaranteed when the flag is ON (gated above) and optional when OFF
    // (recorded-but-optional). One append-only row per document. A recording
    // failure must not undo a successful signup, so it is logged, not fatal.
    if (acceptTermsRequested && termsVersionMatches) {
      try {
        await termsController.recordCurrentAcceptance(user.userId || user._id, {
          ip: termsController.clientIp(req),
          user_agent: termsController.userAgent(req),
          source: 'register',
        });
      } catch (termsErr) {
        console.error(
          `[#2242] Failed to record terms acceptance at signup for ${user.email}: ${termsErr.message}`
        );
      }
    }

    // Issue #851: when activation is gated on verification, the send is awaited.
    // A fire-and-forget send that silently fails would strand the account as
    // 'pending' with no way to reach it. If delivery fails we activate the
    // account instead of leaving it unreachable — availability of a real signup
    // beats the verification gate, and the gate is a hardening measure, not the
    // last line of defence (route-level authorization still applies).
    // Issue #1488 item (1): `verificationEmailSent: false` was OVERLOADED.
    //
    // It meant two opposite things with a byte-identical response body:
    //
    //   gate inactive for this deployment (no provider, or development)
    //     -> emailVerificationRequired=false  verificationEmailSent=false  token=issued
    //   gate ACTIVE, send failed, fallback activated the account
    //     -> emailVerificationRequired=false  verificationEmailSent=false  token=issued
    //
    // So an open gate could not be attributed from outside at all. Not
    // hypothetical: #1488 was filed as a production fail-open vulnerability on
    // exactly that evidence, and its own author later corrected it — the
    // provider IS configured in production, and what they had actually hit was
    // Resend refusing their `@example.com` probe address with
    // `550 Invalid 'to' field`, tripping this fallback. The fallback worked
    // correctly; the response had no way to say so.
    //
    // `verificationStatus` is a closed enum ('sent' | 'not_required' |
    // 'send_failed') so the three states are mutually distinguishable without
    // reading server logs. Observability only — the fallback's behaviour below
    // is deliberately unchanged, because #514 established that stranding an
    // account as `pending` with no reachable mailbox is worse than letting it
    // in, and that reasoning still holds.
    //
    /**
     * Issue #1488 item (2), now done: a PERMANENT address rejection refuses the
     * signup instead of auto-activating the account.
     *
     * The comment here previously deferred this as "a conversion-affecting
     * product decision rather than a hardening one", which it is — and the call
     * has been made. The distinction it turns on:
     *
     *   TRANSIENT (timeout, 4xx greylisting, an unflagged error)
     *     The address may well be deliverable next time, so #514/#851's
     *     reasoning holds exactly as written: stranding an account whose owner
     *     CAN be reached is worse than letting them in. Behaviour unchanged —
     *     activate, report `send_failed`, issue a token.
     *
     *   PERMANENT (5xx: the recipient does not exist, the address is invalid)
     *     The same reasoning INVERTS, because there is no mailbox to strand.
     *     Activating here would grant an immediately-usable token for an
     *     address nobody controls — defeating the email-ownership assumption
     *     #851 exists to establish — and create an account whose owner can
     *     never be contacted, not even for a password reset.
     *
     * The permanence comes from `emailService.send` as an explicit
     * `err.permanentRejection` flag rather than from parsing the message; see
     * the comment there for why, and for why an UNRECOGNISED failure defaults
     * to transient.
     *
     * `address_rejected` is a fourth value in `verificationStatus`'s closed
     * enum, for item (1)'s reason: a caller must be able to tell this apart
     * from a transient outage and from a validation failure. A signup form can
     * act on it — re-prompt for the address — which it cannot do with a generic
     * 400.
     *
     * THE ROW IS REMOVED. The account is created before the send is attempted,
     * so refusing without cleanup would leave the address permanently claimed
     * by an account that can never be activated, and a corrected retry would
     * hit "User already exists" — turning a recoverable typo into a dead end.
     * The delete is best-effort and logged: failing to clean up must not turn
     * the refusal into a 500, because the refusal itself is still the right
     * answer to the caller.
     */
    let verificationSent = false;
    let verificationStatus = 'not_required';
    // core#12459 phase 1 (review of #2373): when core's /register itself
    // already sends a verification email (the normal case for a fresh
    // ainative-linked account that core reports unverified), OpenCapStack
    // must not ALSO send its own -- two emails from two senders, one of
    // which would point at a link that doesn't correspond to the account's
    // real, core-owned verification state at all. `verificationStatus`
    // stays 'not_required' here deliberately: it is not that no
    // verification is needed, but that this app does not own sending it
    // for this account.
    if (requireVerification && !(user.authProvider === 'ainative' && user.ainativeId)) {
      try {
        await sendVerificationEmailToUser(user);
        verificationSent = true;
        verificationStatus = 'sent';
      } catch (err) {
        /**
         * Issue #1488 residual: #2139's RECIPIENT GATE refusal belongs here
         * too, not in the transient fallback below.
         *
         * #2136 (item 2) wrote this branch when the only failures reaching it
         * were transport failures, so "not permanentRejection" meant "a
         * transport problem that may clear". #2139 then added a gate at
         * `emailService.send`'s chokepoint that refuses a clearly-test-shaped
         * recipient BEFORE the transport is touched, throwing with
         * `testRecipientRefused` and — correctly, since no SMTP code exists —
         * no `permanentRejection`. So a gate refusal fell through to the
         * fallback and auto-activated the account, issuing a usable 24h token
         * for an address the gate guarantees will never be contacted.
         *
         * That is #1488's original finding reappearing through a new door, and
         * measured, not inferred: with NODE_ENV=production and a key set,
         * `sendEmailVerification` to `ocs-probe-1@ainative.studio` throws
         * `testRecipientRefused=true, permanentRejection=false` and took the
         * activate branch. #2138 was filed because ~8 such addresses reached
         * the shared account in one session, so the path has real traffic.
         *
         * IT IS THE PERMANENT CASE, AND MORE DEFINITIVELY SO THAN A 550. A 550
         * is the remote server's opinion; a gate refusal is our own
         * deterministic decision, a pure function of the address, returning the
         * identical answer on every future attempt. There is no mailbox to
         * strand, so #514/#851's "do not create an unreachable account"
         * reasoning inverts exactly as it does for a permanent rejection.
         *
         * TWO REASONS, ONE OUTCOME, BUT DISTINCT `verificationStatus` VALUES.
         * Item (1) exists because a single overloaded value could not be
         * attributed from outside; collapsing these two into `address_rejected`
         * would repeat that mistake in miniature. `address_rejected` tells a
         * signup form to re-prompt for the address — the user mistyped it.
         * `recipient_blocked` is OUR policy refusing a test-shaped mailbox, and
         * re-prompting is the wrong advice: the address is well-formed and the
         * operator, not the user, has to act. Keeping them separate is also
         * what lets a dashboard count gate blocks without inflating the
         * "mistyped address" rate.
         */
        const undeliverable = err && (err.permanentRejection || err.testRecipientRefused);
        if (undeliverable) {
          const blocked = Boolean(err.testRecipientRefused);
          console.error(
            blocked
              ? `[#1488] Registration refused for ${user.email}: the recipient gate (#2138) `
                + `refuses this address, so no verification mail can be sent. `
                + `Detail: ${err.message}`
              : `[#1488] Registration refused for ${user.email}: the address was permanently `
                + `rejected (${err.responseCode || '5xx'}), so no verification is possible. `
                + `Detail: ${err.message}`
          );
          // Best-effort and logged, for item (2)'s reason: the account is
          // created before the send is attempted, so refusing without cleanup
          // would leave the address permanently claimed by an account that can
          // never be activated, and a corrected retry would hit "User already
          // exists". Failing to clean up must not turn the refusal into a 500 —
          // the refusal is still the right answer to the caller.
          try {
            await User.deleteOne({ userId: user.userId || user._id });
          } catch (cleanupErr) {
            console.error(
              `[#1488] Could not remove the refused registration for ${user.email}; the `
              + `address may stay claimed by an unactivatable account: ${cleanupErr.message}`
            );
          }
          return res.status(400).json({
            success: false,
            message: blocked
              ? 'That email address cannot be used to register. Please use a different '
                + 'address, or contact support if you believe this is a mistake.'
              : 'We could not deliver a verification email to that address, so the account '
                + 'was not created. Please check the email address and try again.',
            verificationStatus: blocked ? 'recipient_blocked' : 'address_rejected'
          });
        }

        verificationStatus = 'send_failed';
        console.error('Failed to send verification email, activating account:', err.message);
        try {
          await User.findOneAndUpdate(
            { userId: user.userId || user._id },
            { status: 'active', emailVerified: true },
            { new: true }
          );
          user.status = 'active';
          user.emailVerified = true;
        } catch (activateErr) {
          console.error('Failed to activate account after email failure:', activateErr.message);
        }
      }
    }

    emailService.sendWelcome({ to: user.email, firstName: user.firstName, role: user.role }).catch(err =>
      console.error('Failed to send welcome email:', err.message)
    );

    // A pending account must not receive a usable token — authMiddleware would
    // reject it with 403 anyway, so issuing one only misleads the client.
    const isPending = user.status === 'pending';
    const token = isPending
      ? null
      : jwt.sign(
        {
          userId: user.userId || user._id,
          email: user.email,
          role: user.role,
          permissions: user.permissions || [],
          companyId: user.companyId || null
        },
        process.env.JWT_SECRET,
        { expiresIn: '24h' }
      );

    // Track sign-up conversion (fire-and-forget)
    analyticsService.trackSignup(user.userId || user._id, user.email).catch(() => {});

    // Issue #2241: sync the new user into the dedicated OpenCapStack Resend
    // marketing audience. FIRE-AND-FORGET on purpose — it is explicitly NOT
    // awaited, so it cannot add latency to the signup response and cannot fail
    // the signup. The service never throws (every path is caught internally and
    // returns { ok:false }); the trailing `.catch` is belt-and-suspenders in
    // case a future change lets a rejection escape. No marketing-consent /
    // unsubscribe flag exists on the User model today (#2241), so `unsubscribed`
    // takes its default of false; if such a field is added, forward it here.
    marketingAudienceService
      .upsertContact({ email: user.email, firstName: user.firstName, lastName: user.lastName })
      .catch(() => {});

    // Return success response with token for immediate login
    return res.status(201).json({
      success: true,
      message: isPending
        ? 'Registration successful. Please check your email to verify your account before logging in.'
        : 'Registration successful.',
      emailVerificationRequired: isPending,
      verificationEmailSent: verificationSent,
      // Issue #1488: disambiguates the two cases where verificationEmailSent
      // is false for opposite reasons. See the note above the send block.
      verificationStatus,
      // Issue #2141: request fields that were deliberately discarded.
      ignoredFields,
      userId: user.userId || user._id,
      token,
      ainativeToken: token,
      user: {
        userId: user.userId || user._id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        companyId: user.companyId || null
      }
    });
  } catch (error) {
    console.error('Registration error:', error.message);
    return res.status(500).json({
      message: 'Internal server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Login a user
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const loginUser = async (req, res) => {
  try {
    const { password } = req.body;
    const email = normalizeSubmittedEmail(req.body.email);

    // Validate input
    if (!email || !password) {
      return res.status(400).json({ message: 'Email and password are required' });
    }

    // Find user by email
    const user = await User.findOne({ email });
    if (!user) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    // core#12459 phase 1 blocker (found in review of #2373): an account
    // created through registerUser's AINative path (authProvider:'ainative')
    // stores a RANDOM, locally-unusable password marker -- the real password
    // lives on core's side. bcrypt.compare against that marker can never
    // succeed for any password, which permanently locked out every account
    // created this way. Verified against core instead, NEVER falling back to
    // the local hash for these accounts.
    // core#12459 phase 1: once core confirms this login, its state is what
    // OpenCapStack's local status/emailVerified follow for this account —
    // registerUser's values were only ever a signup-TIME snapshot of core's
    // verification state, not a live gate. Set below, inside the
    // ainative-login branch, once core's own check (which itself 403s
    // AUTH_EMAIL_NOT_VERIFIED on a correct password with an unverified
    // email) has passed.
    let justVerifiedByCore = false;

    if (user.authProvider === 'ainative' && user.ainativeId) {
      let coreToken;
      try {
        const { data } = await axios.post(
          `${AINATIVE_API_URL}/api/v1/auth/login`,
          { email, password },
          { timeout: 10000 }
        );
        coreToken = data.access_token;
      } catch (coreError) {
        const status = coreError.response?.status;
        if (status === 403 && coreError.response?.data?.error_code === 'AUTH_EMAIL_NOT_VERIFIED') {
          // Correct password, but core has not verified this email yet —
          // the normal state for every fresh phase-1 signup. Distinct from
          // a wrong password: the same code/shape OpenCapStack's own local
          // verification gate already uses below, so the frontend handles
          // both account types identically.
          return res.status(403).json({
            message: 'Please verify your email before logging in. Check your inbox for the verification link.',
            code: 'EMAIL_NOT_VERIFIED',
          });
        }
        if (status === 429) {
          // A rate limit is not a wrong password — must not be reported as
          // one, or a legitimate user gets told their password is wrong
          // while they are simply being throttled.
          return res.status(429).json({ message: 'Too many attempts, please try again later' });
        }
        if (status >= 500) {
          // A server error is not a wrong password either.
          return res.status(503).json({ message: 'Unable to verify credentials, please try again' });
        }
        if (status) {
          // Any other 4xx (401, or an unrecognized 403) — the SAME generic
          // message a local-account failure gets, so a caller cannot tell
          // the two apart by response shape.
          return res.status(401).json({ message: 'Invalid credentials' });
        }
        // No response at all (network error, timeout, DNS, etc.) -- core is
        // unreachable, which is not the same fact as "wrong password". Never
        // silently fall through to the local hash, which is meaningless for
        // this account.
        return res.status(503).json({ message: 'Unable to verify credentials, please try again' });
      }

      let coreUser;
      try {
        const { data } = await axios.get(`${AINATIVE_API_URL}/api/v1/auth/me`, {
          headers: { Authorization: `Bearer ${coreToken}` },
          timeout: 10000,
        });
        coreUser = data;
      } catch {
        return res.status(503).json({ message: 'Unable to verify credentials, please try again' });
      }

      // Anti-spoofing: core authenticated SOME AINative account with this
      // email+password, but that is only safe to accept if it is the SAME
      // identity this local row is linked to. Without this check, a
      // different AINative account that happens to reach this exact email
      // address check (e.g. via a race on a not-yet-linked row) could be
      // accepted as this local user. The email itself is not logged here —
      // it is the one piece of this message a log should not carry.
      if (coreUser.id !== user.ainativeId) {
        console.error(
          `[core#12459] AINative identity mismatch at login: core returned ${coreUser.id}, ` +
          `local row is linked to ${user.ainativeId}.`
        );
        return res.status(401).json({ message: 'Invalid credentials' });
      }

      // core's own login just succeeded, which core only allows once this
      // email is verified (confirmed above: an unverified email 403s before
      // reaching here) -- so this account's verification state is now
      // definitively resolved, regardless of what registerUser snapshotted
      // at signup time. ONLY overrides the specific 'pending'
      // (awaiting-verification) status -- an administrative 'inactive' or
      // 'suspended' status is a DIFFERENT fact than email verification and
      // must never be silently cleared just because core's login succeeded.
      justVerifiedByCore = user.status === 'pending' || !user.emailVerified;
    } else {
      // Local (non-AINative) account: unchanged behavior, exactly as before.
      const isPasswordValid = await bcrypt.compare(password, user.password);
      if (!isPasswordValid) {
        return res.status(401).json({ message: 'Invalid credentials' });
      }
    }

    if (justVerifiedByCore) {
      // Never touch an administrative 'inactive'/'suspended' status here —
      // only the specific 'pending' (awaiting-email-verification) value
      // means what core's successful login just resolved.
      const syncUpdate = { emailVerified: true };
      if (user.status === 'pending') syncUpdate.status = 'active';
      Object.assign(user, syncUpdate);
      User.findOneAndUpdate(
        { userId: user.userId || user._id },
        syncUpdate
      ).catch((err) => console.error('Failed to sync verification state from core:', err.message));
    }

    // Reject login for unverified accounts (password was correct but account not active)
    //
    // core#12459 phase 1: skipped for an ainative-linked account -- core's
    // own login call above is the live gate for these (it already 403s
    // AUTH_EMAIL_NOT_VERIFIED before this point), so a stale local
    // status:'pending' snapshot from signup time must not re-block a login
    // core itself just allowed.
    if (user.status === 'pending' && !(user.authProvider === 'ainative' && user.ainativeId)) {
      return res.status(401).json({
        message: 'Please verify your email before logging in.',
        code: 'EMAIL_NOT_VERIFIED'
      });
    }

    // Issue #851: do not hand a token to a deactivated account. Every API call
    // with such a token is already rejected 403 "Account is not active" by
    // authMiddleware, so a 200 + token here is purely misleading. Fail at login.
    //
    // Checked as an explicit deny-list rather than `status !== 'active'`: some
    // rows predate the status field entirely, and those users must keep working.
    // Treating a missing status as "not active" would lock out real accounts —
    // the exact regression this issue warns against. authMiddleware's stricter
    // `!== 'active'` check still backs this up for rows that do carry a status.
    if (user.status === 'inactive' || user.status === 'suspended') {
      return res.status(403).json({
        message: 'Account is not active',
        code: 'ACCOUNT_NOT_ACTIVE'
      });
    }

    const userId = user.userId || user._id;

    // Generate tokens with full claims
    const accessToken = jwt.sign(
      {
        userId,
        email: user.email,
        role: user.role,
        permissions: user.permissions || [],
        companyId: user.companyId || null
      },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    const refreshToken = jwt.sign(
      { userId },
      process.env.JWT_REFRESH_SECRET,
      { expiresIn: '7d' }
    );

    // Update last login timestamp (fire-and-forget)
    User.updateLastLogin(userId).catch(() => {});

    // Track login conversion (fire-and-forget)
    analyticsService.trackLogin(userId).catch(() => {});

    // Remove sensitive fields from response
    const userResponse = sanitizeUser(user);

    // Issue #2242: flag an existing user who has no acceptance row at the
    // current version so the frontend (#475) shows the one-time blocking modal
    // at next sign-in. This NEVER fails the login — getTermsStatus degrades to
    // "required" on any read error rather than throwing.
    const termsStatus = await termsController.getTermsStatus(userId);

    return res.status(200).json({
      message: 'Login successful',
      accessToken,
      refreshToken,
      user: userResponse,
      ...termsStatus
    });
  } catch (error) {
    console.error('Login error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * OAuth login (Google, Facebook, etc.)
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const oauthLogin = async (req, res) => {
  try {
    const { token, provider, code, redirect_uri } = req.body;

    if (!provider) {
      return res.status(400).json({ message: 'Provider is required' });
    }

    let userInfo;

    // Verify token based on provider
    if (provider === 'google') {
      if (!token) {
        return res.status(400).json({ message: 'Token is required for Google OAuth' });
      }
      if (!googleClient) {
        return res.status(503).json({ message: 'Google OAuth not configured' });
      }
      try {
        const ticket = await googleClient.verifyIdToken({
          idToken: token,
          audience: process.env.GOOGLE_CLIENT_ID
        });
        userInfo = ticket.getPayload();
      } catch (error) {
        return res.status(401).json({ message: 'Invalid Google OAuth token' });
      }
    } else if (provider === 'linkedin') {
      if (!code) {
        return res.status(400).json({ message: 'Authorization code is required for LinkedIn OAuth' });
      }

      const linkedinClientId = process.env.LINKEDIN_CLIENT_ID;
      const linkedinClientSecret = process.env.LINKEDIN_CLIENT_SECRET;

      if (!linkedinClientId || !linkedinClientSecret) {
        return res.status(503).json({ message: 'LinkedIn OAuth not configured on server' });
      }

      try {
        // Exchange authorization code for access token
        const tokenParams = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirect_uri || '',
          client_id: linkedinClientId,
          client_secret: linkedinClientSecret,
        });

        const tokenResponse = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: tokenParams.toString(),
        });

        if (!tokenResponse.ok) {
          const errorData = await tokenResponse.text();
          console.error('LinkedIn token exchange failed:', errorData);
          return res.status(401).json({ message: 'LinkedIn authorization code exchange failed', detail: errorData });
        }

        const tokenData = await tokenResponse.json();

        // Get user info from LinkedIn using the access token
        const profileResponse = await fetch('https://api.linkedin.com/v2/userinfo', {
          headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });

        if (!profileResponse.ok) {
          return res.status(401).json({ message: 'Failed to retrieve LinkedIn profile' });
        }

        const profileData = await profileResponse.json();

        userInfo = {
          email: profileData.email,
          given_name: profileData.given_name || profileData.name?.split(' ')[0] || '',
          family_name: profileData.family_name || profileData.name?.split(' ').slice(1).join(' ') || '',
          sub: profileData.sub || profileData.id,
        };
      } catch (error) {
        console.error('LinkedIn OAuth error:', error.message);
        return res.status(401).json({ message: 'LinkedIn authentication failed' });
      }
    } else if (provider === 'github') {
      if (!code) {
        return res.status(400).json({ message: 'Authorization code is required for GitHub OAuth' });
      }

      const githubClientId = process.env.GITHUB_CLIENT_ID;
      const githubClientSecret = process.env.GITHUB_CLIENT_SECRET;

      if (!githubClientId || !githubClientSecret) {
        return res.status(503).json({ message: 'GitHub OAuth not configured on server' });
      }

      try {
        // Exchange authorization code for access token
        const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: JSON.stringify({
            client_id: githubClientId,
            client_secret: githubClientSecret,
            code,
            redirect_uri: redirect_uri || '',
          }),
        });

        const tokenData = await tokenResponse.json();
        if (tokenData.error || !tokenData.access_token) {
          console.error('GitHub token exchange error:', JSON.stringify(tokenData));
          return res.status(401).json({ message: 'GitHub authorization code exchange failed', detail: tokenData.error_description || tokenData.error });
        }

        // Fetch user profile
        const profileResponse = await fetch('https://api.github.com/user', {
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
            'User-Agent': 'OpenCapStack',
          },
        });
        const profileData = await profileResponse.json();

        // GitHub may not expose email publicly — fetch via emails endpoint
        let email = profileData.email;
        if (!email) {
          const emailsResponse = await fetch('https://api.github.com/user/emails', {
            headers: {
              Authorization: `Bearer ${tokenData.access_token}`,
              'User-Agent': 'OpenCapStack',
            },
          });
          const emails = await emailsResponse.json();
          const primary = emails.find(e => e.primary && e.verified);
          email = primary?.email || emails[0]?.email || null;
        }

        if (!email) {
          return res.status(400).json({ message: 'GitHub account does not have a verified email address' });
        }

        const nameParts = (profileData.name || profileData.login || '').split(' ');
        userInfo = {
          email,
          given_name: nameParts[0] || profileData.login,
          family_name: nameParts.slice(1).join(' ') || '',
          sub: String(profileData.id),
        };
      } catch (error) {
        console.error('GitHub OAuth error:', error.message);
        return res.status(401).json({ message: 'GitHub authentication failed' });
      }
    } else {
      return res.status(400).json({ message: 'Unsupported OAuth provider' });
    }

    // Normalize email
    userInfo.email = (userInfo.email || '').trim().toLowerCase();

    // Check if user already exists (Issue #382 - race condition fix)
    let user = await User.findOne({ email: userInfo.email });

    if (!user) {
      // User does not exist yet - create a new account.
      // Wrap in try/catch to handle race condition:
      // If two concurrent OAuth requests both pass the findOne check,
      // the second create will fail. We catch that and re-fetch instead.
      try {
        user = await User.create({
          firstName: userInfo.given_name,
          lastName: userInfo.family_name,
          email: userInfo.email,
          password: await bcrypt.hash(Math.random().toString(36).slice(-8), 10),
          role: 'employee',
          status: 'active',
          emailVerified: true,
          oauthProvider: provider,
          oauthId: userInfo.sub
        });

        // Issue #2248 (gap in #2241): sync the newly-created SOCIAL signup into
        // the dedicated OpenCapStack Resend marketing audience. #2241 hooked
        // only registerUser (email signup) and provisionAINativeUser (AINative
        // SSO), leaving this third self-serve path — Google / LinkedIn / GitHub
        // via POST /api/v1/auth/oauth-login — silently absent from the audience.
        //
        // Placed INSIDE the success branch of the create, deliberately: the
        // `catch` below is the duplicate-race re-fetch, where the account
        // already existed and was already synced at its real creation, so
        // syncing there would be a redundant upsert on every racing login.
        //
        // FIRE-AND-FORGET, same contract as the other two hook sites: not
        // awaited, so it adds no latency to the auth response and cannot fail
        // the login. The service never throws; the `.catch` guards regressions.
        // No marketing-consent flag exists on the User model (#2241), so
        // `unsubscribed` takes its default of false.
        marketingAudienceService
          .upsertContact({ email: user.email, firstName: user.firstName, lastName: user.lastName })
          .catch(() => {});
      } catch (createError) {
        // If creation failed due to a duplicate (race condition),
        // the other request already created the user - fetch it
        console.warn('OAuth user creation conflict, re-fetching existing user:', createError.message);
        user = await User.findOne({ email: userInfo.email });
        if (!user) {
          // If we still cannot find the user, something else went wrong
          throw createError;
        }
      }
    }

    // Update last login timestamp for both new and existing users
    try {
      await User.updateOne(
        { email: userInfo.email },
        { $set: { lastLogin: new Date() } }
      );
    } catch (updateError) {
      // Non-critical: log but do not fail the login
      console.warn('Failed to update lastLogin for OAuth user:', updateError.message);
    }

    const userId = user.userId || user._id;

    // Generate tokens (same claim shape as login)
    const accessToken = jwt.sign(
      {
        userId,
        email: user.email,
        role: user.role,
        permissions: user.permissions || [],
        companyId: user.companyId || null
      },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    const refreshToken = jwt.sign(
      { userId },
      process.env.JWT_REFRESH_SECRET,
      { expiresIn: '7d' }
    );

    // Remove sensitive fields from response
    const userResponse = sanitizeUser(user);

    return res.status(200).json({
      message: 'OAuth login successful',
      accessToken,
      refreshToken,
      user: userResponse
    });
  } catch (error) {
    console.error('OAuth login error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Refresh access token using refresh token
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const refreshToken = async (req, res) => {
  try {
    const { refreshToken: token } = req.body;

    if (!token) {
      return res.status(400).json({ message: 'Refresh token is required' });
    }

    // Check if refresh token has been blacklisted (e.g. after logout)
    if (await isTokenBlacklisted(token)) {
      return res.status(401).json({ message: 'Refresh token has been revoked' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
    } catch (error) {
      return res.status(401).json({ message: 'Invalid refresh token' });
    }

    // Find user by userId (ZeroDB-compatible — no $or)
    const userId = decoded.userId;
    let user = await User.findOne({ userId });
    if (!user) {
      user = await User.findOne({ _id: userId });
    }

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Check if user is still active
    if (user.status !== 'active') {
      return res.status(403).json({ message: 'Account is not active' });
    }

    const resolvedUserId = user.userId || user._id;

    // Generate new access token (same claims as login)
    const accessToken = jwt.sign(
      {
        userId: resolvedUserId,
        email: user.email,
        role: user.role,
        permissions: user.permissions || [],
        companyId: user.companyId || null
      },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    return res.status(200).json({
      message: 'Token refreshed successfully',
      accessToken
    });
  } catch (error) {
    console.error('Token refresh error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Logout a user by blacklisting their token
 * Updated for: [Bug] OCDI-302: Fix User Authentication Test Failures
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const logout = async (req, res) => {
  try {
    // Get the access token from the request (set by authenticateToken middleware)
    const token = req.token;

    if (!token) {
      return res.status(400).json({ message: 'No token provided' });
    }

    // Blacklist the access token
    const success = await blacklistToken(token);

    if (!success) {
      return res.status(500).json({ message: 'Failed to invalidate token' });
    }

    // Also blacklist the refresh token if provided
    const { refreshToken: refreshTokenValue } = req.body || {};
    if (refreshTokenValue) {
      await blacklistToken(refreshTokenValue);
    }

    return res.status(200).json({ message: 'Logout successful' });
  } catch (error) {
    console.error('Logout error:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Request password reset email
 * Feature: OCAE-303: Implement password reset functionality
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const requestPasswordReset = async (req, res) => {
  try {
    const email = normalizeSubmittedEmail(req.body.email);

    if (!email) {
      return res.status(400).json({ message: 'Email is required' });
    }

    // Find user by email
    const user = await User.findOne({ email });

    // core#12459 phase 1 (review of #2373): an AINative-linked account has
    // no local password for a reset to be meaningful -- loginUser never
    // consults it. Minting a local reset token here would let someone set a
    // password that is simply never checked, which is worse than doing
    // nothing: it looks like it worked. Core's own POST /forgot-password is
    // called instead -- confirmed against core's real endpoints/auth.py:
    // always 200, sends an email whose link points at AINative's own reset
    // page (no page address needed on this side), rate-limited 3/hour on
    // core's side. The HTTP response here stays the SAME generic 200
    // either way (including if this call fails), so this branch cannot be
    // used to learn whether an email has an account at all, let alone
    // which kind.
    if (user && user.authProvider === 'ainative' && user.ainativeId) {
      try {
        await axios.post(`${AINATIVE_API_URL}/api/v1/auth/forgot-password`, { email }, { timeout: 10000 });
      } catch (coreError) {
        // Best-effort: never let a core outage turn into a response that
        // reveals anything about this email, and never log the address
        // itself.
        console.error('AINative forgot-password request failed:', coreError.message);
      }
      return res.status(200).json({
        message: 'If an account exists with that email, a password reset link has been sent'
      });
    }

    // Only generate token and send email if user exists
    if (user) {
      // Generate reset token
      const resetSecret = process.env.JWT_RESET_SECRET || process.env.JWT_SECRET;

      // Issue #1233: the `type` claim is what closes the token confusion, and
      // it works without any environment change — which matters, because
      // making JWT_RESET_SECRET mandatory would break password reset the
      // moment it deployed without the variable set. The jti makes the token
      // single-use: stored here, cleared on a successful reset, so an
      // intercepted link cannot be replayed inside its 24h window and
      // requesting a new link invalidates the previous one.
      const resetJti = crypto.randomBytes(16).toString('hex');
      const resetToken = jwt.sign(
        { userId: user.userId || user._id, type: PASSWORD_RESET_TOKEN_TYPE, jti: resetJti },
        resetSecret,
        { expiresIn: '24h' }
      );

      // models/User.js already declared passwordResetToken and
      // passwordResetExpires and nothing used them — the original design
      // before the JWT rewrite. Reusing them rather than adding a field.
      await User.findOneAndUpdate(
        { userId: user.userId || user._id },
        {
          passwordResetToken: resetJti,
          passwordResetExpires: new Date(Date.now() + 24 * 60 * 60 * 1000)
        },
        { new: true }
      );

      // Send reset email via unified email service (gracefully skips if no key configured)
      const resetUrl = `${process.env.FRONTEND_URL || 'https://opencapstack.com'}/reset-password?token=${resetToken}`;
      await emailService.sendPasswordReset({ to: user.email, resetUrl });
    }

    // For security reasons, still return success even if user doesn't exist
    return res.status(200).json({ 
      message: 'If an account exists with that email, a password reset link has been sent' 
    });
  } catch (error) {
    console.error('Password reset request error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Verify reset token
 * Feature: OCAE-303: Implement password reset functionality
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const verifyResetToken = async (req, res) => {
  try {
    // Issue #1233: this read `req.params || req.body`, but req.params is
    // always a truthy object — so the `|| req.body` fallback was dead code.
    // The route is POST /password/verify-token with no :token path param
    // (routes/v1/authRoutes.js:46), so this handler ALWAYS returned
    // 'Token is required'. Confirmed live against api.opencapstack.com.
    const token = req.params?.token || req.body?.token;

    if (!token) {
      return res.status(400).json({ message: 'Token is required' });
    }

    // Issue #1233: rejects any JWT that is not a purpose-built reset token.
    const { decoded, error: tokenRejection } = verifyPasswordResetToken(token);
    if (tokenRejection) {
      return res.status(400).json({ message: tokenRejection });
    }

    // Find user (ZeroDB-compatible — no $or)
    const userId = decoded.userId;
    let user = await User.findOne({ userId });
    if (!user) {
      user = await User.findOne({ _id: userId });
    }

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    return res.status(200).json({
      message: 'Token is valid',
      userId: decoded.userId
    });
  } catch (error) {
    console.error('Token verification error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Reset user password with valid token
 * Feature: OCAE-303: Implement password reset functionality
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const resetPassword = async (req, res) => {
  try {
    const token = req.body.token || req.params.token;
    const { password } = req.body;

    if (!token) {
      return res.status(400).json({ message: 'Token is required' });
    }

    if (!password) {
      return res.status(400).json({ message: 'Password is required' });
    }

    // Validate password strength
    if (password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters long' });
    }

    // Validate password complexity
    const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
    if (!passwordRegex.test(password)) {
      return res.status(400).json({
        message: 'Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character'
      });
    }

    // Issue #1233: rejects any JWT that is not a purpose-built reset token.
    const { decoded, error: tokenRejection } = verifyPasswordResetToken(token);
    if (tokenRejection) {
      return res.status(400).json({ message: tokenRejection });
    }

    // Find user (ZeroDB-compatible — no $or)
    const userId = decoded.userId;
    let user = await User.findOne({ userId });
    if (!user) {
      user = await User.findOne({ _id: userId });
    }

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Issue #1233: single-use. Deliberately the same 400 as an invalid token,
    // so a consumed link is indistinguishable from a forged one.
    if (!resetTokenIsUnused(decoded, user)) {
      return res.status(400).json({ message: 'Invalid or expired token' });
    }

    // core#12459 phase 1 (review of #2373): requestPasswordReset no longer
    // mints a token for an ainative-linked account, so this should be
    // unreachable via the normal flow -- defensive only. A well-formed
    // token naming such a user (however it was obtained) must still be
    // refused rather than silently setting a local password loginUser will
    // never check. Same indistinguishable 400 as every other rejection
    // above, for the same anti-enumeration reason.
    if (user.authProvider === 'ainative' && user.ainativeId) {
      return res.status(400).json({ message: 'Invalid or expired token' });
    }

    // Hash and update password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Issue #1549: the write is now CONDITIONAL and GUARDED.
    //
    // THE BUG. The filter used to be `{ userId }` alone, and the comment here
    // claimed "Consumed in the same write that changes the password, so a
    // concurrent replay cannot land between the two." That is true of the gap
    // WITHIN one request and false ACROSS two: both requests' `findOne` above
    // land before either write, so both see a row that still carries the
    // unconsumed `jti`, both pass `resetTokenIsUnused`, and both write. Both
    // callers got 200 while only one password actually survived — so the other
    // caller believes a password is live that is not.
    //
    // TWO PARTS, because on this datastore neither is sufficient alone.
    //
    // 1. `passwordResetToken: jti` in the FILTER re-asserts at write time the
    //    fact the check established at read time. This is what reliably closes
    //    the sequential case and shrinks the concurrent window. It is NOT a
    //    compare-and-swap: ZeroDBModel.findOneAndUpdate is itself
    //    findOne -> updateOne (models/base/ZeroDBModel.js:763-789), and
    //    ZeroDBModel's own comment records that "a write is a read-then-PUT of
    //    the whole row". So narrowing the filter moves the window; it does not
    //    close it.
    //
    // 2. `requireVersionGuard: true` opts into #1264's write-identity token
    //    (`__wtok`), which is the only thing here that actually discriminates
    //    concurrent writers: each write stamps a value unique to THAT call, so
    //    the read-after-write answers "is the stored row the one I wrote?"
    //    rather than "is it at the number I predicted?". Of N concurrent
    //    writers exactly one finds its own token and the rest raise
    //    VERSION_CONFLICT instead of a false success. That is detect-and-report
    //    rather than prevent, which is the honest guarantee a read-then-PUT
    //    store can give — and it is precisely what this issue needs, since the
    //    bug is two callers both being told they won.
    //
    // `requireVersionGuard` rather than `expectedVersion`: #1550 records that
    // `expectedVersion` alone is not a reliable opt-in, because `guardedMerge`
    // passes `current.__v`, which is `undefined` on exactly the versionless
    // rows the guard exists for. Every production user row predating
    // ZeroDBModel.create's `__v: 0` has no version, and those are the accounts
    // that use password reset — so keying off `expectedVersion` would have made
    // this fix inert on its real population. #1550 made a missing version
    // behave as 0 for guarded callers and extended `__wtok` to that write,
    // which is what makes this work on a legacy row at all.
    //
    // No `{ new: true }`: the post-write re-read at ZeroDBModel.js:785 reuses
    // the NARROWED query, which no longer matches once this write has cleared
    // `passwordResetToken` — so asking for the updated row back would return
    // null and read as a failure on the successful path.
    let updated;
    try {
      updated = await User.findOneAndUpdate(
        {
          userId: user.userId || user._id,
          passwordResetToken: decoded.jti
        },
        {
          password: hashedPassword,
          passwordResetToken: null,
          passwordResetExpires: null
        },
        { requireVersionGuard: true }
      );
    } catch (writeError) {
      // A lost race is an expected outcome, not a server fault: answering 500
      // would turn a correctly-detected concurrent redemption into a page.
      // Narrow to the guard's own signal so a genuine datastore failure still
      // surfaces as a 500 rather than being masked as a stale link.
      if (writeError && writeError.code === 'VERSION_CONFLICT') {
        return res.status(400).json({ message: 'Invalid or expired token' });
      }
      throw writeError;
    }

    // The conditional filter matched nothing: a concurrent request consumed
    // the token between this request's read and its write. Same
    // indistinguishable 400 as a forged token, preserving #1233's deliberate
    // anti-enumeration choice — a consumed link must not be distinguishable
    // from an invalid one, and it must not leak that a race occurred.
    if (!updated) {
      return res.status(400).json({ message: 'Invalid or expired token' });
    }

    return res.status(200).json({ message: 'Password has been reset successfully' });
  } catch (error) {
    console.error('Password reset error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Get user profile
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getUserProfile = async (req, res) => {
  try {
    // User ID is attached to req.user by the auth middleware
    const userId = req.user.userId;

    // Find user - first try by userId field, then by _id if it looks like an ObjectId
    let user;
    
    // Try finding by userId field first (for string userIds like "admin-001")
    let foundUser = await User.findOne({ userId: userId });

    // If not found and userId looks like an ObjectId, try _id field
    if (!foundUser && isValidObjectId(userId)) {
      foundUser = await User.findById(userId);
    }

    // Remove sensitive fields from response
    if (foundUser) {
      user = sanitizeUser(foundUser);
    }

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    return res.status(200).json({ user });
  } catch (error) {
    console.error('Get profile error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Update user profile
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const updateUserProfile = async (req, res) => {
  try {
    // User ID is attached to req.user by the auth middleware
    const userId = req.user.userId;
    const { firstName, lastName, email, currentPassword, newPassword } = req.body;

    // Find user - first try by userId field, then by _id if it looks like an ObjectId
    let user = await User.findOne({ userId: userId });

    // If not found and userId looks like an ObjectId, try _id field
    if (!user && isValidObjectId(userId)) {
      user = await User.findById(userId);
    }

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Build update object
    const updates = {};
    if (firstName) updates.firstName = firstName;
    if (lastName) updates.lastName = lastName;
    // Issue #1197 (second instance, not in the report — found by grepping
    // every companyId use in this file rather than the two lines named).
    //
    // PUT /api/v1/auth/profile is gated by authenticateToken ALONE, with no
    // role check, and let any authenticated user rewrite their own companyId,
    // role AND permissions. That is strictly worse than the registration path:
    // registration grants `investor` in a chosen company, whereas this grants
    // ANY role with ANY permissions in ANY company, to an account that already
    // exists and is already verified.
    //
    // A self-service profile endpoint has no business writing authorization
    // state. These three fields are removed rather than validated: the
    // legitimate ways to change them all go through someone who already holds
    // authority (an inviter's JWT, a claim token, an admin role-management
    // route), so there is no caller this endpoint needs to serve.
    //
    // Deliberately NOT a 403 when they are present: a client that has always
    // sent a harmless `companyId` equal to its own would start failing, and
    // silently ignoring an authorization field is the safer behaviour for a
    // profile update whose other fields are legitimate.
    if (req.body.profileCompleted !== undefined) updates.profileCompleted = req.body.profileCompleted;
    if (req.body.onboardingCompleted !== undefined) updates.onboardingCompleted = req.body.onboardingCompleted;

    // Update email if provided and different
    if (email && email !== user.email) {
      const normalizedEmail = email.trim().toLowerCase();
      // Check if email is already used by another user
      const existingUser = await User.findOne({ email: normalizedEmail });
      if (existingUser && existingUser.userId !== userId && existingUser._id !== userId) {
        return res.status(400).json({ message: 'Email already in use' });
      }

      updates.email = normalizedEmail;
      updates.emailVerified = false;

      // Send verification email for new email (fire-and-forget)
      sendVerificationEmailToUser({ ...user, email: normalizedEmail }).catch(err =>
        console.error('Failed to send verification email:', err.message)
      );
    }

    // Update password if both current and new passwords are provided
    if (currentPassword && newPassword) {
      const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
      if (!isPasswordValid) {
        return res.status(401).json({ message: 'Current password is incorrect' });
      }

      const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
      if (!passwordRegex.test(newPassword)) {
        return res.status(400).json({ message: 'New password does not meet requirements' });
      }

      updates.password = await bcrypt.hash(newPassword, 10);
    }

    // Persist updates via ZeroDB-compatible call
    const updatedUser = await User.findOneAndUpdate(
      { userId: user.userId || user._id },
      updates,
      { new: true }
    );

    const userResponse = sanitizeUser(updatedUser || { ...user, ...updates });

    return res.status(200).json({
      message: 'Profile updated successfully',
      user: userResponse
    });
  } catch (error) {
    console.error('Update profile error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Send verification email to user
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const sendVerificationEmail = async (req, res) => {
  try {
    // User ID is attached to req.user by the auth middleware
    const userId = req.user.userId;

    // Find user - first try by userId field, then by _id if it looks like an ObjectId
    let user = await User.findOne({ userId: userId });

    // If not found and userId looks like an ObjectId, try _id field
    if (!user && isValidObjectId(userId)) {
      user = await User.findById(userId);
    }

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Check if email is already verified
    if (user.emailVerified) {
      return res.status(400).json({ message: 'Email is already verified' });
    }

    // Send verification email
    await sendVerificationEmailToUser(user);

    return res.status(200).json({ message: 'Verification email sent' });
  } catch (error) {
    console.error('Send verification email error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Verify user email with token
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const verifyEmail = async (req, res) => {
  try {
    const { token } = req.params;

    if (!token) {
      return res.status(400).json({ message: 'Verification token is required' });
    }

    // Issue #851: must resolve the secret the same way the signer does.
    // Issue #1249 (step 4): and must check the token is actually a verification
    // token, not merely signed with the same key. Without the type check any
    // JWT_SECRET-signed token — a login access token, a password-reset token —
    // reached the status:'active' write below.
    const { decoded, error: tokenError } = verifyEmailVerificationToken(token);
    if (tokenError) {
      return res.status(400).json({ message: tokenError });
    }

    // Find user (ZeroDB-compatible — no $or)
    const userId = decoded.userId;
    let user = await User.findOne({ userId });
    if (!user) {
      user = await User.findOne({ _id: userId });
    }

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Issue #1249 (step 4): never let verification RESURRECT an account.
    //
    // The type claim above is not sufficient on its own here, because a
    // correctly-typed verification token is legitimately mintable by anyone
    // through the public POST /resend-verification route. Without this guard a
    // suspended or offboarded user could clear their own suspension from an
    // unauthenticated endpoint — undoing an administrative action.
    //
    // deletedAt is checked independently of status so a future soft-delete that
    // leaves status alone is still refused (userController.js sets both today).
    // 'pending' and 'active' are the only states verification may act on;
    // already-active is allowed through because re-clicking a link is ordinary
    // user behaviour, not an attack.
    if (user.deletedAt || user.status === 'inactive' || user.status === 'suspended') {
      return res.status(403).json({ message: 'Account is not eligible for verification' });
    }

    // Mark email as verified and activate account
    await User.findOneAndUpdate(
      { userId: user.userId || user._id },
      { emailVerified: true, status: 'active' },
      { new: true }
    );

    return res.status(200).json({ message: 'Email verified successfully' });
  } catch (error) {
    console.error('Email verification error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Helper function to send verification email to user
 * @param {Object} user - User object
 */
const sendVerificationEmailToUser = async (user) => {
  // Generate verification token
  // Issue #1249 (step 4): stamp the type claim so this token is
  // distinguishable from every other JWT signed with the same key. Links
  // minted before this change carry no type and are still accepted by
  // verifyEmailVerificationToken's legacy tolerance; see the comment there.
  const verificationToken = jwt.sign(
    { userId: user.userId || user._id, type: EMAIL_VERIFICATION_TOKEN_TYPE },
    getVerificationSecret(),
    { expiresIn: '24h' }
  );

  // Issue #2182: this put the token in a PATH SEGMENT
  // (`/verify-email/${token}`), but the page that consumes it is a static
  // Next.js App Router route — app/verify-email/page.jsx — reading the token
  // from the query string. A static route file matches `/verify-email` and
  // nothing below it, so every link we sent 404'd before any React, and before
  // any API call, ran. Verified live 2026-12-04: the path form 404s and the
  // query form returns "Email verified" for the SAME token, so the token and
  // the verify endpoint were always fine; only this line was wrong.
  //
  // Query-param form is also the convention this file already established —
  // requestPasswordReset builds `/reset-password?token=${resetToken}` against
  // its own matching page. Verification was the one path never moved to it.
  //
  // `encodeURIComponent` because this is now a query VALUE, not a path
  // segment. A JWT is base64url (`A-Za-z0-9-_` plus `.`), none of which it
  // alters, so in-flight links are byte-identical — it is here so that a
  // future change to the token's encoding cannot silently produce a link that
  // breaks on a `+`, `&` or `=`.
  const verificationUrl = `${process.env.FRONTEND_URL || 'https://opencapstack.com'}/verify-email?token=${encodeURIComponent(verificationToken)}`;
  await emailService.sendEmailVerification({
    to: user.email,
    firstName: user.firstName,
    verificationUrl,
  });
};

/**
 * Resend email verification link to a user with a pending account
 * Unauthenticated endpoint — takes only email to avoid locking out users who cannot log in.
 * Returns 200 regardless of whether the user exists to prevent email enumeration.
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const resendVerification = async (req, res) => {
  try {
    const email = normalizeSubmittedEmail(req.body.email);

    if (!email) {
      return res.status(400).json({ message: 'Email is required' });
    }

    const user = await User.findOne({ email });

    // Short-circuit when user not found — return success to prevent enumeration
    if (!user) {
      return res.status(200).json({ message: 'If that email is registered and unverified, a verification email has been sent.' });
    }

    // If already verified/active, tell the user explicitly so they can just log in
    if (user.emailVerified || user.status === 'active') {
      return res.status(400).json({ message: 'This account is already verified. Please log in.' });
    }

    // If SMTP is not configured, log warning and return graceful response
    if (!process.env.EMAIL_PASS && !process.env.RESEND_API_KEY) {
      console.warn('Resend verification requested but SMTP not configured');
      return res.status(200).json({ message: 'If that email is registered and unverified, a verification email has been sent.' });
    }

    await sendVerificationEmailToUser(user);

    return res.status(200).json({ message: 'Verification email sent. Please check your inbox.' });
  } catch (error) {
    console.error('Resend verification error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Exchange an AINative token for a local JWT
 * This avoids slow AINative API round-trips on every subsequent request.
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const exchangeAINativeToken = async (req, res) => {
  try {
    const { ainativeToken, code, code_verifier, state } = req.body;

    let accessToken;

    if (code) {
      /**
       * Issue #1751 — `state` is now honoured here too when supplied.
       *
       * This endpoint is the JSON variant of the same flow and had NO `state`
       * parameter at all, so fixing only the GET callback would have left the
       * exposure open through this door. It accepts a signed state on the same
       * terms as the callback: verified when present, and REQUIRED once
       * `AINATIVE_OAUTH_REQUIRE_STATE` is enabled.
       *
       * Gated for the same reason and with the same honesty as the callback:
       * the live frontend posts `code`/`code_verifier` with no state, so
       * requiring one today would break the SSO path outright. With the flag
       * off, this endpoint is still CSRF-unbound.
       *
       * A verifier from a VERIFIED state wins over a body-supplied one — the
       * point of binding it is that the client no longer chooses it.
       */
      const verified = state
        ? verifyOAuthState(state, { envVar: AINATIVE_STATE_SECRET_VAR })
        : null;

      const requireState = isStateEnforced();

      if (!verified && requireState) {
        console.warn('[auth #1751] rejected an exchange-token call with no verifiable state');
        return res.status(400).json({ message: 'Invalid or missing OAuth state' });
      }
      if (!verified && state) {
        console.warn(
          '[auth #1751] exchange-token received a state that did NOT verify; ' +
          'proceeding because AINATIVE_OAUTH_REQUIRE_STATE is off.'
        );
      }

      // Issue #2157: a valid signature is not enough. /start is
      // unauthenticated, so an attacker can mint their own valid state. It
      // must also be bound to THIS browser's cookie. The cookie is consumed
      // here whatever the outcome: one flow, one redemption.
      if (verified) {
        if (typeof res.clearCookie === 'function') {
          const { maxAge, ...clearOpts } = ainativeBindCookieOptions();
          res.clearCookie(AINATIVE_BIND_COOKIE, clearOpts);
        }
        if (!ainativeBindingAllows(req, verified, 'exchange-token')) {
          return res.status(400).json({ message: 'Invalid or missing OAuth state' });
        }
      }

      const effectiveVerifier = verified?.codeVerifier || code_verifier;

      // Issue #1751: `redirect_uri` was `redirect_uri || <server default>`, so
      // a CALLER could choose it. That is the #1306 defect — a redirect_uri is
      // what the provider matches the code against, so letting the caller pick
      // it removes the binding. Now always the server's own value, shared with
      // the GET callback so the two cannot disagree.
      const tokenRes = await axios.post(
        `${AINATIVE_API_URL}/v1/oauth/token`,
        new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: ainativeCallbackUri(),
          client_id: process.env.AINATIVE_OAUTH_CLIENT_ID || 'f064e124-9a9e-4ccd-92dc-f7c3b62c9190',
          client_secret: process.env.AINATIVE_OAUTH_CLIENT_SECRET,
          ...(effectiveVerifier ? { code_verifier: effectiveVerifier } : {}),
        }).toString(),
        {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 10000,
        }
      );
      accessToken = tokenRes.data.access_token;
      if (!accessToken) {
        return res.status(502).json({ message: 'AINative token exchange returned no access_token' });
      }
    } else if (ainativeToken) {
      // Legacy direct token flow
      accessToken = ainativeToken;
    } else {
      return res.status(400).json({ message: 'code or ainativeToken is required' });
    }

    // Fetch user profile from AINative
    let ainativeUser;
    try {
      let resolved = false;

      // Try /oauth/userinfo first
      try {
        const response = await axios.get(`${AINATIVE_API_URL}/oauth/userinfo`, {
          headers: { 'Authorization': `Bearer ${accessToken}` },
          timeout: 10000,
        });
        if (response.data && (response.data.email || response.data.sub)) {
          ainativeUser = {
            userId: response.data.sub || response.data.id,
            email: (response.data.email || response.data.sub || '').trim().toLowerCase(),
            name: response.data.name || [response.data.given_name, response.data.family_name].filter(Boolean).join(' '),
            role: 'employee',
            permissions: [],
            isAINativeUser: true,
          };
          resolved = true;
        }
      } catch (_) { /* fall through */ }

      // Try /api/v1/auth/me
      if (!resolved) {
        try {
          const response = await axios.get(`${AINATIVE_API_URL}/api/v1/auth/me`, {
            headers: { 'Authorization': `Bearer ${accessToken}` },
            timeout: 10000,
          });
          if (response.data && response.data.email) {
            ainativeUser = {
              userId: response.data.id,
              email: (response.data.email || '').trim().toLowerCase(),
              name: response.data.name,
              role: 'employee',
              permissions: [],
              isAINativeUser: true,
            };
            resolved = true;
          }
        } catch (_) { /* fall through */ }
      }

      // Fallback: decode the JWT payload to get sub (email)
      if (!resolved) {
        try {
          const payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64').toString());
          if (payload.sub) {
            ainativeUser = {
              userId: payload.sub,
              email: payload.sub.trim().toLowerCase(),
              name: payload.sub.split('@')[0],
              role: 'employee',
              permissions: [],
              isAINativeUser: true,
            };
            resolved = true;
          }
        } catch (_) { /* not a JWT or malformed */ }
      }

      if (!resolved) {
        return res.status(401).json({ message: 'Could not resolve AINative user profile' });
      }
    } catch (error) {
      return res.status(401).json({ message: 'Invalid AINative token' });
    }

    // Provision or retrieve local user record
    const localUser = await provisionAINativeUser(ainativeUser);

    // Issue #2369: never mint a session for a pending-link or refused
    // identity — no proof yet that this AINative login owns the
    // email-matched local account.
    if (localUser.refused) {
      return res.status(409).json({ message: 'This AINative account is linked to a different OpenCapStack account' });
    }
    if (localUser.requiresLinking) {
      // Issue #2369 review: without pendingToken here, this caller has no
      // way to ever reach confirmAinativeLink — the 409 alone left them
      // permanently unable to finish. Minted fresh rather than reused from
      // provisionAINativeUser's return value, so this stays the one place
      // that signs this specific claim shape.
      const linkPendingToken = jwt.sign(
        { ainativeUserId: ainativeUser.userId, email: ainativeUser.email, type: AINATIVE_LINK_PENDING_TOKEN_TYPE },
        process.env.JWT_SECRET,
        { expiresIn: '10m' }
      );
      return res.status(409).json({
        message: 'An OpenCapStack account already exists for this email. Confirm linking to continue.',
        requiresLinking: true,
        pendingToken: linkPendingToken,
      });
    }

    const userId = localUser.userId;
    const displayName = localUser.displayName || localUser.name || ainativeUser.name;

    // Generate local JWT (same claim shape as login)
    const localAccessToken = jwt.sign(
      {
        userId,
        email: localUser.email,
        role: localUser.role || 'employee',
        permissions: localUser.permissions || [],
        companyId: localUser.companyId || null
      },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    const localRefreshToken = jwt.sign(
      { userId },
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.status(200).json({
      message: 'Token exchanged successfully',
      accessToken: localAccessToken,
      refreshToken: localRefreshToken,
      user: {
        userId,
        email: localUser.email,
        name: displayName,
        role: localUser.role || 'employee',
        permissions: localUser.permissions || [],
        companyId: localUser.companyId
      }
    });
  } catch (error) {
    const detail = error.response?.data || error.message;
    console.error('Token exchange error:', JSON.stringify(detail));
    const status = error.response?.status || 500;
    return res.status(status >= 400 && status < 500 ? 502 : 500).json({
      message: 'Token exchange failed',
      detail: typeof detail === 'string' ? detail : detail.error_description || detail.error || detail.message || 'unknown',
    });
  }
};

/**
 * POST /auth/ainative-login
 * Accepts AINative credentials, authenticates server-side against AINative,
 * and returns an OpenCap Stack session. This avoids browser OAuth redirect
 * limitations while AINative OAuth 2.1 only allows localhost redirect URIs.
 */
const ainativeLogin = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ message: 'email and password are required' });
    }

    // Authenticate against AINative
    let ainativeToken;
    try {
      const { data } = await axios.post(`${AINATIVE_API_URL}/api/v1/auth/login`, { email, password }, { timeout: 10000 });
      ainativeToken = data.access_token;
    } catch {
      return res.status(401).json({ message: 'Invalid AINative credentials' });
    }

    // Validate token and get user profile
    let ainativeUser;
    try {
      const { data } = await axios.get(`${AINATIVE_API_URL}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${ainativeToken}` },
        timeout: 10000,
      });
      ainativeUser = {
        userId: data.id,
        email: (data.email || '').trim().toLowerCase(),
        name: data.name,
        role: 'employee',
        permissions: [],
        isAINativeUser: true,
      };
    } catch {
      return res.status(401).json({ message: 'AINative token validation failed' });
    }

    const localUser = await provisionAINativeUser(ainativeUser);

    // Issue #2369: no session for a pending-link or refused identity.
    if (localUser.refused) {
      return res.status(409).json({ message: 'This AINative account is linked to a different OpenCapStack account' });
    }
    if (localUser.requiresLinking) {
      // Issue #2369 review: same reasoning as exchangeAINativeToken above —
      // without this, the caller can never reach confirmAinativeLink.
      const linkPendingToken = jwt.sign(
        { ainativeUserId: ainativeUser.userId, email: ainativeUser.email, type: AINATIVE_LINK_PENDING_TOKEN_TYPE },
        process.env.JWT_SECRET,
        { expiresIn: '10m' }
      );
      return res.status(409).json({
        message: 'An OpenCapStack account already exists for this email. Confirm linking to continue.',
        requiresLinking: true,
        pendingToken: linkPendingToken,
      });
    }

    const userId = localUser.userId;

    const accessToken = jwt.sign(
      { userId, email: localUser.email, role: localUser.role || 'employee', permissions: localUser.permissions || [], companyId: localUser.companyId || null },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );
    const localRefreshToken = jwt.sign(
      { userId },
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.status(200).json({
      message: 'Login successful',
      accessToken,
      refreshToken: localRefreshToken,
      user: { userId, email: localUser.email, name: localUser.displayName || localUser.name || ainativeUser.name, role: localUser.role || 'employee', permissions: localUser.permissions || [], companyId: localUser.companyId },
    });
  } catch (error) {
    console.error('AINative login error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Change password for authenticated user
 * PUT /api/v1/auth/change-password
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const changePassword = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { currentPassword, newPassword } = req.body;

    // Validate required fields
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: 'currentPassword and newPassword are required' });
    }

    // Validate new password strength
    if (newPassword.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters long' });
    }

    const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
    if (!passwordRegex.test(newPassword)) {
      return res.status(400).json({
        message: 'Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character'
      });
    }

    // Find user
    let user = await User.findOne({ userId });
    if (!user && isValidObjectId(userId)) {
      user = await User.findById(userId);
    }

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Verify current password
    const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isPasswordValid) {
      return res.status(401).json({ message: 'Current password is incorrect' });
    }

    // Hash and save the new password
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await User.findOneAndUpdate(
      { userId: user.userId || user._id },
      { password: hashedPassword },
      { new: true }
    );

    return res.status(200).json({ message: 'Password changed successfully' });
  } catch (error) {
    console.error('Change password error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * Upload user avatar.
 * POST /auth/profile/avatar
 * Accepts multipart/form-data with 'avatar' field, or JSON with base64 image.
 */
const uploadAvatar = async (req, res) => {
  try {
    const userId = req.user.userId;

    let avatarData;

    // Handle multipart file upload
    if (req.file) {
      const base64 = req.file.buffer.toString('base64');
      avatarData = `data:${req.file.mimetype};base64,${base64}`;
    } else if (req.body?.avatar) {
      // Handle base64 JSON upload
      avatarData = req.body.avatar;
    } else {
      return res.status(400).json({ message: 'No avatar file provided' });
    }

    // Validate size (base64 is ~33% larger, so 5MB file ≈ 6.7MB base64)
    if (avatarData.length > 8 * 1024 * 1024) {
      return res.status(400).json({ message: 'Avatar must be under 5 MB' });
    }

    // Update user record with avatar
    let user = await User.findOne({ userId });
    if (!user && isValidObjectId(userId)) {
      user = await User.findById(userId);
    }
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Issue #1581: this wrote `{ userId }` — the RAW JWT value — after the
    // resolve above may have found the user by the `findById` fallback. On that
    // path `userId` holds an ObjectId, so the filter was
    // `{ userId: '<an ObjectId>' }`, which matches no row: nothing was written
    // and the handler still answered 200, echoing back the image it had not
    // saved. The user saw their new avatar until the next reload, then it was
    // gone, with no error at any point and nothing in the logs — the read and
    // the write disagreed about what identifies the record.
    //
    // `changePassword`, ~60 lines above, already does exactly this with the
    // same two-step resolve (`{ userId: user.userId || user._id }`), so the
    // correct pattern was already in this file; uploadAvatar was the outlier.
    // Same shape as #1560 in safeController, where one handler was right and
    // six siblings were not.
    const updated = await User.findOneAndUpdate(
      { userId: user.userId || user._id },
      { avatarUrl: avatarData, updatedAt: new Date() }
    );

    // The result was previously discarded, so a write that matched no row still
    // reported success — the false-200 shape of #905/#1452. Only treated as a
    // miss when the store actually says so: `findOneAndUpdate` returns the
    // document (ZeroDBModel: findOne, then updateOne), so a null means nothing
    // was found to update. By this point the record WAS found and the caller
    // owns it, so a miss means it vanished between the two reads.
    if (!updated) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.status(200).json({ message: 'Avatar updated', avatarUrl: avatarData });
  } catch (error) {
    console.error('Avatar upload error:', error.message);
    res.status(500).json({ message: 'Failed to upload avatar' });
  }
};

/**
 * Issue #1751 — the callback's own redirect_uri, from server configuration.
 *
 * Was `https://${req.get('host')}/api/v1/auth/callback/ainative`, i.e. derived
 * from a REQUEST HEADER. `exchangeAINativeToken` (the sibling in this same
 * file) already did this correctly from `process.env.API_HOST`, and #1306 fixed
 * exactly this for the QuickBooks flow. A `redirect_uri` is a security
 * parameter — it is what the provider matches the code against — so taking it
 * from the caller removes the binding it exists to provide.
 *
 * Both sites now call this, so the two cannot drift (#984/#1148).
 */
function ainativeCallbackUri() {
  return `https://${process.env.API_HOST || 'api.opencapstack.com'}/api/v1/auth/callback/ainative`;
}

/**
 * Issue #1751 — begin an AINative OAuth flow with a signed, time-limited state.
 *
 * ## WHY THIS ENDPOINT HAD TO BE ADDED BEFORE THE CALLBACK COULD BE FIXED
 *
 * There was no server-side initiation for this flow at all — `AINATIVE_OAUTH_CLIENT_ID`
 * appears at exactly four lines in this repo, all inside the two token-exchange
 * calls. The FRONTEND built the authorize URL and chose `state` itself, which is
 * why a PKCE verifier ended up living in it.
 *
 * A server cannot verify a signature on a state it never minted. So simply
 * adding `verifyState` to the callback would have rejected every genuine login
 * on the next deploy — a full outage of the SSO path the docs call live, which
 * is strictly worse than the vulnerability it closes. That is the #1007/#1688
 * failure mode: a fail-closed guard is not automatically safe.
 *
 * This endpoint is the missing half: the browser is sent here, the SERVER mints
 * the state, and the callback can then require a signature.
 *
 * The PKCE verifier is NOT placed in the state as an opaque suffix. It is bound
 * INTO the signed payload, so it is still available at callback time but is no
 * longer attacker-suppliable — and it no longer travels through the browser in
 * a form a third party can choose, which was the other half of why PKCE here
 * protected nobody.
 */
const ainativeOAuthStart = async (req, res) => {
  try {
    const clientId = process.env.AINATIVE_OAUTH_CLIENT_ID
      || 'f064e124-9a9e-4ccd-92dc-f7c3b62c9190';

    // S256 PKCE generated server-side. The verifier never leaves this server:
    // it rides inside the signed state, which a client cannot read or forge.
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    // Issue #2157: bind the state to this browser. The nonce goes in an
    // HttpOnly cookie and only its hash goes in the signed state, so a state
    // the attacker mints for themselves cannot be completed by anyone else.
    const binding = createBrowserBinding();

    const state = createOAuthState(
      { codeVerifier, flow: 'ainative_login', bind: binding.hash },
      { envVar: AINATIVE_STATE_SECRET_VAR }
    );

    res.cookie(AINATIVE_BIND_COOKIE, binding.nonce, ainativeBindCookieOptions());

    const authorizeUrl = `${AINATIVE_API_URL}/v1/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: ainativeCallbackUri(),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256'
    }).toString()}`;

    return res.json({ authorizeUrl });
  } catch (error) {
    // A missing signing secret reaches here. It must be loud: minting an
    // unsigned state would reinstate the vulnerability while looking like it
    // worked (#1062/#1336's fail-open-signature lesson).
    console.error('AINative OAuth start error:', error.message);
    return res.status(500).json({ message: 'Unable to begin AINative sign-in' });
  }
};

const ainativeOAuthCallback = async (req, res) => {
  const frontendUrl = process.env.FRONTEND_URL || 'https://opencapstack.com';
  try {
    const { code, state, error: oauthError } = req.query;

    if (oauthError || !code) {
      return res.redirect(`${frontendUrl}/login?error=${encodeURIComponent(oauthError || 'no_code')}`);
    }

    const decodedState = state ? decodeURIComponent(state) : '';

    /**
     * Issue #1751 — verify the state, behind a rollout gate that cannot
     * black-hole live logins.
     *
     * A signed state is ALWAYS verified and its verifier used. An unsigned one
     * is accepted only while `AINATIVE_OAUTH_REQUIRE_STATE` is not enabled —
     * the window in which the frontend has not yet been moved onto
     * `/auth/oauth/ainative/start`.
     *
     * STATED PLAINLY, BECAUSE A HALF-ENFORCED GUARD DESCRIBED AS ENFORCED IS
     * THE EXACT DOCUMENTATION DEFECT THIS ISSUE CALLS OUT (docs/auth/
     * AINATIVE_OAUTH_SSO.md asserted "state parameter prevents CSRF attacks",
     * which was false): with the flag OFF, login CSRF via a legacy unsigned
     * state is STILL POSSIBLE.
     *
     * What this change delivers before the flag is flipped:
     *   - a server-initiated path that is not vulnerable, available now;
     *   - `redirect_uri` no longer taken from a request header;
     *   - a rate limiter on the callback route;
     *   - one env var to flip, with passing tests proving the closed behaviour,
     *     instead of a code change made under incident pressure.
     *
     * The flag is a sequencing device, not a permanent setting. The follow-up
     * to flip it (and to delete the legacy branch) is named on the issue.
     */
    const verified = decodedState
      ? verifyOAuthState(decodedState, { envVar: AINATIVE_STATE_SECRET_VAR })
      : null;

    const requireState = isStateEnforced();

    if (!verified && requireState) {
      console.warn(
        '[auth #1751] rejected an AINative callback with an absent or unverifiable state'
      );
      return res.redirect(`${frontendUrl}/login?error=invalid_state`);
    }

    if (!verified && decodedState) {
      // Loud on every legacy call, so flipping `requireState` is a decision
      // made against evidence of real traffic rather than a guess.
      console.warn(
        '[auth #1751] accepting an UNSIGNED AINative OAuth state — this request ' +
        'is NOT CSRF-protected. Move the client to /auth/oauth/ainative/start.'
      );
    }

    if (verified) {
      // Issue #2157: refuse an attacker-minted state planted in this browser
      // as early as possible. The binding cookie is NOT cleared here, because
      // exchange-token, which actually mints the session, checks it again.
      if (!ainativeBindingAllows(req, verified, 'callback')) {
        return res.redirect(`${frontendUrl}/login?error=invalid_state`);
      }

      // Issue #2157 (b): do not put a session token in a URL. A verified
      // state only comes from /start, which only the new frontend calls, and
      // that frontend redeems code+state with a credentialed POST to
      // /auth/exchange-token. That POST re-checks the binding and returns the
      // tokens in the response body. Exchanging the code here and redirecting
      // with ?token= would put a 24h access token and a 7d refresh token in
      // browser history and request logs. It would also keep alive the
      // frontend pattern of accepting a session from a URL, which is
      // injectable on its own.
      const back = new URLSearchParams({ code, state: decodedState });
      return res.redirect(`${frontendUrl}/auth/ainative/callback?${back.toString()}`);
    }

    // Only the legacy unsigned branch reaches here (a verified state returned
    // above), so the verifier is the client-chosen `<nonce>:<verifier>` suffix.
    const codeVerifier = decodedState.includes(':')
      ? decodedState.split(':').slice(1).join(':')
      : null;

    const callbackUri = ainativeCallbackUri();
    const tokenParams = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: callbackUri,
      client_id: process.env.AINATIVE_OAUTH_CLIENT_ID || 'f064e124-9a9e-4ccd-92dc-f7c3b62c9190',
      client_secret: process.env.AINATIVE_OAUTH_CLIENT_SECRET,
    };
    if (codeVerifier) tokenParams.code_verifier = codeVerifier;

    const tokenRes = await axios.post(
      `${AINATIVE_API_URL}/v1/oauth/token`,
      new URLSearchParams(tokenParams).toString(),
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 10000,
      }
    );

    const ainativeAccessToken = tokenRes.data.access_token;
    if (!ainativeAccessToken) {
      return res.redirect(`${frontendUrl}/login?error=token_exchange_failed`);
    }

    let ainativeUser;
    let profileResolved = false;

    try {
      const { data } = await axios.get(`${AINATIVE_API_URL}/oauth/userinfo`, {
        headers: { Authorization: `Bearer ${ainativeAccessToken}` },
        timeout: 10000,
      });
      if (data && (data.email || data.sub)) {
        ainativeUser = {
          userId: data.sub || data.id,
          email: (data.email || data.sub || '').trim().toLowerCase(),
          name: data.name || [data.given_name, data.family_name].filter(Boolean).join(' '),
          role: 'employee',
          permissions: [],
          isAINativeUser: true,
        };
        profileResolved = true;
      }
    } catch (_) { /* fall through to next method */ }

    if (!profileResolved) {
      try {
        const { data } = await axios.get(`${AINATIVE_API_URL}/api/v1/auth/me`, {
          headers: { Authorization: `Bearer ${ainativeAccessToken}` },
          timeout: 10000,
        });
        if (data && data.email) {
          ainativeUser = {
            userId: data.id,
            email: (data.email || '').trim().toLowerCase(),
            name: data.name || data.full_name || data.email.split('@')[0],
            role: 'employee',
            permissions: [],
            isAINativeUser: true,
          };
          profileResolved = true;
        }
      } catch (_) { /* fall through to JWT decode */ }
    }

    if (!profileResolved) {
      try {
        const payload = JSON.parse(Buffer.from(ainativeAccessToken.split('.')[1], 'base64').toString());
        if (payload.sub) {
          ainativeUser = {
            userId: payload.sub,
            email: payload.sub.trim().toLowerCase(),
            name: payload.sub.split('@')[0],
            role: 'employee',
            permissions: [],
            isAINativeUser: true,
          };
          profileResolved = true;
        }
      } catch (_) { /* not a JWT */ }
    }

    if (!profileResolved) {
      return res.redirect(`${frontendUrl}/login?error=profile_fetch_failed`);
    }

    const localUser = await provisionAINativeUser(ainativeUser);

    // Issue #2369: a redirect-based flow has no JSON body to carry a 409 in
    // — route to a dedicated frontend page instead. The token proves this
    // specific AINative login succeeded, nothing more; see
    // AINATIVE_LINK_PENDING_TOKEN_TYPE above.
    if (localUser.refused) {
      return res.redirect(`${frontendUrl}/login?error=ainative_identity_mismatch`);
    }
    if (localUser.requiresLinking) {
      const linkPendingToken = jwt.sign(
        { ainativeUserId: ainativeUser.userId, email: ainativeUser.email, type: AINATIVE_LINK_PENDING_TOKEN_TYPE },
        process.env.JWT_SECRET,
        { expiresIn: '10m' }
      );
      return res.redirect(`${frontendUrl}/auth/ainative/confirm-link?pendingToken=${encodeURIComponent(linkPendingToken)}`);
    }

    const userId = localUser.userId;

    const accessToken = jwt.sign(
      { userId, email: localUser.email, role: localUser.role || 'employee', permissions: localUser.permissions || [], companyId: localUser.companyId || null },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );
    const refreshToken = jwt.sign(
      { userId },
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    const userName = localUser.displayName || localUser.name || ainativeUser.name;
    const userPayload = encodeURIComponent(JSON.stringify({
      userId, email: localUser.email, name: userName,
      role: localUser.role || 'employee', companyId: localUser.companyId || null,
    }));

    return res.redirect(`${frontendUrl}/auth/ainative/callback?token=${accessToken}&refreshToken=${refreshToken}&user=${userPayload}`);
  } catch (error) {
    const detail = error.response?.data ? JSON.stringify(error.response.data) : error.message;
    console.error('AINative OAuth callback error:', detail, '| status:', error.response?.status);
    return res.redirect(`${frontendUrl}/login?error=oauth_failed`);
  }
};

const AINATIVE_LINK_CONFIRM_TOKEN_TYPE = 'ainative_link_confirm';

/**
 * Verifies an ainative_link_pending token (issue #2369), returning the
 * decoded claims or an error. Shared by both endpoints below so neither can
 * drift on what counts as a valid pending-link token.
 */
function verifyPendingLinkToken(token) {
  if (!token) return { error: 'Missing pendingToken' };
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.type !== AINATIVE_LINK_PENDING_TOKEN_TYPE) {
      return { error: 'Invalid token' };
    }
    return { decoded };
  } catch (err) {
    return { error: 'Invalid or expired token' };
  }
}

/**
 * POST /auth/ainative/link/request-token
 *
 * Issue #2369: sends a one-time confirmation link to the CANDIDATE
 * ACCOUNT'S OWN email address — never a client-supplied one, and never
 * echoed back in the response — so this cannot be used to send a
 * confirmation link to an attacker-controlled address, and (like
 * requestPasswordReset) returns 200 whether or not a matching account
 * exists, to avoid confirming account existence by email.
 */
const requestAinativeLinkToken = async (req, res) => {
  try {
    const { pendingToken } = req.body;
    const { decoded, error: tokenError } = verifyPendingLinkToken(pendingToken);
    if (tokenError) {
      return res.status(400).json({ message: tokenError });
    }

    const candidate = await User.findByEmail(decoded.email);
    if (candidate && candidate.authProvider !== 'ainative') {
      const linkJti = crypto.randomBytes(16).toString('hex');
      // Issue #2369 review: bound to the SPECIFIC pending AINative login that
      // requested it (ainativeUserId), not just the email. Two different
      // AINative identities can have pending logins for the same email at
      // once (attacker's own, and the real owner's) — without this, either
      // one's emailed token would confirm the other's link.
      const confirmToken = jwt.sign(
        {
          email: candidate.email,
          ainativeUserId: decoded.ainativeUserId,
          type: AINATIVE_LINK_CONFIRM_TOKEN_TYPE,
          jti: linkJti,
        },
        process.env.JWT_SECRET,
        { expiresIn: '10m' }
      );

      await User.findOneAndUpdate(
        { userId: candidate.userId || candidate._id },
        { ainativeLinkToken: linkJti, ainativeLinkExpires: new Date(Date.now() + 10 * 60 * 1000) },
        { new: true }
      );

      // Issue #2369 review: pendingToken is NOT included here. It proves "an
      // AINative login for this email is in progress", and whoever holds it
      // controls which local account a successful confirm links to —
      // putting it in an emailed URL would let an ATTACKER who merely starts
      // their own AINative login (getting their own pendingToken) trick the
      // real account owner into clicking a link that confirms the
      // ATTACKER's identity, just by the owner opening their email. The
      // confirm-link page must already hold pendingToken from the SAME
      // BROWSER that started the login (sessionStorage, set when the OAuth
      // callback first redirected there) — never from a clicked link's query
      // string, which could have been sent by anyone.
      const confirmUrl = `${process.env.FRONTEND_URL || 'https://opencapstack.com'}/auth/ainative/confirm-link?confirmToken=${encodeURIComponent(confirmToken)}`;
      await emailService.sendAinativeLinkConfirmation({ to: candidate.email, confirmUrl });
    }

    return res.status(200).json({
      message: 'If an account exists for this email, a confirmation link has been sent',
    });
  } catch (error) {
    console.error('requestAinativeLinkToken error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

/**
 * POST /auth/ainative/link/confirm
 *
 * Issue #2369: the other half of the fix in provisionAINativeUser. Links an
 * AINative identity to an existing local password account ONLY after proof
 * of that account's ownership — the account's current password, or the
 * one-time token emailed by requestAinativeLinkToken above. The candidate
 * account is re-derived here from the verified pendingToken's email, never
 * trusted from any client-supplied id, so this cannot be used to link an
 * arbitrary account by guessing an id.
 */
const confirmAinativeLink = async (req, res) => {
  try {
    const { pendingToken, password, confirmToken } = req.body;
    const { decoded, error: tokenError } = verifyPendingLinkToken(pendingToken);
    if (tokenError) {
      return res.status(400).json({ message: tokenError });
    }

    if (!password && !confirmToken) {
      return res.status(400).json({ message: 'Either password or confirmToken is required' });
    }

    const candidate = await User.findByEmail(decoded.email);
    if (!candidate) {
      return res.status(404).json({ message: 'No account found for this email' });
    }

    // Issue #2369 review: an account already linked to AINative must be
    // refused here regardless of proof — a correct password does not
    // override the fact that this identity question was already answered
    // (and by a DIFFERENT ainativeId, since findByAinativeId in
    // provisionAINativeUser would already have matched if it were the same
    // one). Checked before either proof path runs.
    if (candidate.authProvider === 'ainative') {
      return res.status(409).json({ message: 'This account is already linked to a different AINative identity' });
    }

    if (password) {
      // candidate.password can be absent on a row that never went through
      // the normal create path — bcrypt.compare throws (not resolves false)
      // on a missing hash, which must not surface as a 500 for what is
      // really just "this proof doesn't work for this account."
      const isPasswordValid = candidate.password
        ? await bcrypt.compare(password, candidate.password)
        : false;
      if (!isPasswordValid) {
        return res.status(401).json({ message: 'Incorrect password' });
      }
    } else {
      let decodedConfirm;
      try {
        decodedConfirm = jwt.verify(confirmToken, process.env.JWT_SECRET);
      } catch {
        return res.status(400).json({ message: 'Invalid or expired token' });
      }
      // Single-use, same shape as resetTokenIsUnused: the stored jti must
      // match exactly, so a previously-consumed or stale link is rejected.
      // Also bound to the SAME pending AINative login (ainativeUserId) that
      // requested this confirm token — two different pending logins for the
      // same email must never be interchangeable.
      if (
        decodedConfirm.type !== AINATIVE_LINK_CONFIRM_TOKEN_TYPE ||
        decodedConfirm.jti !== candidate.ainativeLinkToken ||
        decodedConfirm.ainativeUserId !== decoded.ainativeUserId
      ) {
        return res.status(400).json({ message: 'Invalid or expired token' });
      }
    }

    // Issue #1549's lesson applied here too: a conditional, version-guarded
    // write, not a blind one — two concurrent confirmations for the same
    // candidate must not both believe they won.
    let updated;
    try {
      updated = await User.findOneAndUpdate(
        { userId: candidate.userId || candidate._id },
        {
          ainativeId: decoded.ainativeUserId,
          authProvider: 'ainative',
          ainativeLinkToken: null,
          ainativeLinkExpires: null,
        },
        { requireVersionGuard: true, new: true }
      );
    } catch (writeError) {
      if (writeError && writeError.code === 'VERSION_CONFLICT') {
        return res.status(409).json({ message: 'This account was just modified, please try again' });
      }
      throw writeError;
    }

    if (!updated) {
      return res.status(409).json({ message: 'This account was just modified, please try again' });
    }

    return res.status(200).json({ message: 'Account linked successfully' });
  } catch (error) {
    console.error('confirmAinativeLink error:', error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
};

// Export all controller functions
module.exports = {
  registerUser,
  loginUser,
  oauthLogin,
  refreshToken,
  logout,
  requestPasswordReset,
  verifyResetToken,
  resetPassword,
  getUserProfile,
  updateUserProfile,
  sendVerificationEmail,
  verifyEmail,
  resendVerification,
  exchangeAINativeToken,
  ainativeLogin,
  ainativeOAuthStart,
  ainativeOAuthCallback,
  requestAinativeLinkToken,
  confirmAinativeLink,
  // Issue #1751: exported for the tests that pin redirect_uri is not taken
  // from a request header, and the state-gate behaviour.
  _internal: { ainativeCallbackUri, AINATIVE_STATE_SECRET_VAR },
  adminToken,
  adminForcePassword,
  changePassword,
  uploadAvatar
};

async function adminForcePassword(req, res) {
  const { adminSecret, email, newPassword } = req.body;
  if (!adminSecret || adminSecret !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ message: 'Forbidden' });
  }
  if (!email || !newPassword) {
    return res.status(400).json({ message: 'email and newPassword required' });
  }
  try {
    const normalizedEmail = email.toLowerCase().trim();
    let user = await User.findOne({ email: normalizedEmail });
    if (!user) return res.status(404).json({ message: 'User not found' });
    const hashed = await bcrypt.hash(newPassword, 10);
    // Use updateOne by email — reliable across ZeroDB's userId/row_id variations
    await User.updateOne({ email: normalizedEmail }, { password: hashed, status: 'active', is_active: true });
    return res.status(200).json({ message: 'Password updated', email });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to update password', error: err.message });
  }
}

/**
 * Generate a long-lived JWT for admin use — gated by ADMIN_SECRET env var.
 * Only usable server-side (secret never exposed to clients).
 */
async function adminToken(req, res) {
  const { adminSecret, email, companyId } = req.body;
  const expectedSecret = process.env.ADMIN_SECRET;

  if (!expectedSecret || adminSecret !== expectedSecret) {
    return res.status(403).json({ message: 'Forbidden' });
  }

  const userId = `admin-${Date.now()}`;
  const token = jwt.sign(
    { userId, email: email || 'admin@ainative.studio', role: 'admin', companyId: companyId || 'ainative-studio' },
    process.env.JWT_SECRET,
    { expiresIn: '24h' }
  );

  return res.status(200).json({ token });
}
