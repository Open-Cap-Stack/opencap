'use strict';

/**
 * Company Claim Service
 *
 * Token mechanics for agent-provisioned, human-claimable company accounts.
 *
 * An AI assistant provisions a real but unowned company (status pending_claim)
 * and receives a claim link. The human named in contact_email redeems that link
 * to take ownership. This module owns the security properties of that token.
 *
 * Token design, and why:
 *
 *   Generation — crypto.randomBytes(32).toString('hex'), the same primitive and
 *     entropy as the existing employee/service-provider invite tokens
 *     (controllers/employeeInviteController.js). 256 bits is far beyond
 *     brute-forceable, so the token itself is the whole credential.
 *
 *   Storage — only SHA-256(token) is persisted, as claimTokenHash. Unlike the
 *     existing invite flow, which stores its token in plaintext, a read of the
 *     companies table here yields nothing replayable. SHA-256 (not bcrypt) is
 *     correct for a high-entropy random token: there is no dictionary to slow
 *     down, and we need a deterministic value to look the row up by.
 *
 *   Expiry — 7 days, deliberately longer than the 72h employee invite. The
 *     recipient of an employee invite is already expecting it; the recipient
 *     here may not see the agent's chat session or email for days, and has no
 *     prior relationship with OpenCap Stack to prompt them. Expiry is checked
 *     at redemption against the stored timestamp, so a token stops working at
 *     its deadline whatever happens to the row afterwards.
 *
 *   Single use — consumption is a compare-and-set against the row's optimistic
 *     locking version (__v), using the expectedVersion option of
 *     models/base/ZeroDBModel.js updateOne (T0-6). See consumeClaimToken below
 *     for why this closes the race that a plain read-then-write leaves open.
 */

const crypto = require('crypto');
// Issue #1583: aliased because this module exports a function of the same name
// (kept for its callers) which now delegates here. Importing it unaliased would
// shadow — or be shadowed by — the local declaration.
const { isValidEmailFormat: sharedIsValidEmailFormat } = require('../utils/emailFormat');

/** Claim link lifetime. Longer than the 72h invite — see module docblock. */
const CLAIM_TOKEN_TTL_DAYS = 7;
const CLAIM_TOKEN_TTL_MS = CLAIM_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;

/** A claim token is exactly 32 random bytes, hex encoded. */
const CLAIM_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

// Issue #1583: the local EMAIL_PATTERN is removed in favour of the shared
// validator.
//
// #1440's closing notes recorded this copy as "currently safe by accident".
// That was WRONG, and the correction matters because it is the reason this file
// was left alone: the pattern constrained only the DOMAIN — its dot-separated
// labels excluded dots, so `example..com` and `.example.com` were refused —
// while the local part stayed "anything but whitespace and @". So all three
// local-part defects #1440 reported —
// `user..name@`, `.user@`, `user.@` — passed here. Measured, not inferred.
//
// It was the strictest of the ten copies on the domain and equally broken on
// the local part, which is exactly how a copy survives a sweep: it looks
// different enough from the reported regex to seem like a different rule.

/**
 * Generate a new claim token.
 * @returns {string} 64 hex characters (32 random bytes)
 */
function generateClaimToken() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Hash a claim token for storage and lookup.
 * @param {string} token - Plaintext claim token
 * @returns {string} SHA-256 hex digest
 */
function hashClaimToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Check a token has the shape we issue, so a malformed value is rejected
 * before it ever reaches the database.
 * @param {*} token - Candidate token
 * @returns {boolean}
 */
function isWellFormedClaimToken(token) {
  return typeof token === 'string' && CLAIM_TOKEN_PATTERN.test(token);
}

/**
 * Validate an email address format. Format only — not deliverability.
 * @param {*} email - Candidate email
 * @returns {boolean}
 */
function isValidEmailFormat(email) {
  // Issue #1583: delegates to utils/emailFormat. Kept as a named export
  // (module.exports lists it) so any caller holding a reference keeps working
  // and now gets the correct answer; the shared validator already covers the
  // trim, the type check and the RFC 5321 length limits this used to do by hand.
  return sharedIsValidEmailFormat(email);
}

/**
 * Compute the expiry timestamp for a freshly issued claim token.
 * @param {number} [now] - Epoch millis, for deterministic tests
 * @returns {string} ISO 8601 timestamp
 */
function claimTokenExpiryFrom(now = Date.now()) {
  return new Date(now + CLAIM_TOKEN_TTL_MS).toISOString();
}

/**
 * Has this claim token passed its deadline?
 *
 * A missing expiry is treated as expired: a pending_claim row with no deadline
 * is malformed, and failing closed is the only safe reading.
 *
 * @param {Object} company - Company row
 * @param {number} [now] - Epoch millis
 * @returns {boolean}
 */
function isClaimTokenExpired(company, now = Date.now()) {
  if (!company || !company.claimTokenExpires) return true;
  const expiresAt = new Date(company.claimTokenExpires).getTime();
  if (Number.isNaN(expiresAt)) return true;
  return expiresAt <= now;
}

/**
 * Build the claim URL an agent surfaces to its human.
 * @param {string} token - Plaintext claim token
 * @returns {string} Absolute claim URL
 */
function buildClaimUrl(token) {
  const base = (process.env.FRONTEND_URL || 'https://opencapstack.com').replace(/\/+$/, '');
  return `${base}/claim-company?token=${token}`;
}

/** Outcome codes from consumeClaimToken. */
const CONSUME_RESULT = {
  OK: 'ok',
  NOT_FOUND: 'not_found',
  EXPIRED: 'expired',
  ALREADY_CLAIMED: 'already_claimed',
};

/**
 * Atomically consume a claim token, converting the company to active.
 *
 * Why a compare-and-set rather than read-then-write:
 *
 * The obvious implementation — find the row by token, check it is unclaimed,
 * then write status: 'active' — has a TOCTOU window. Two concurrent redemptions
 * both read the row while it is still pending_claim, both conclude they may
 * proceed, and both write. The result is two "successful" claims of one company
 * and two users believing they own it.
 *
 * ZeroDBModel.updateOne implements optimistic locking: it stamps every row with
 * a version (__v), and when given options.expectedVersion it refuses the write
 * if the row's current version is not the one the caller read, throwing
 * VERSION_CONFLICT. It then re-reads to confirm its own increment landed, which
 * catches a concurrent writer that slipped in during the write itself.
 *
 * So this function reads the row, captures __v, and makes the status flip
 * conditional on that exact version. Of N concurrent redemptions, exactly one
 * finds the version unchanged and wins; the rest get VERSION_CONFLICT and are
 * reported as ALREADY_CLAIMED. The token is consumed once, by one caller.
 *
 * The same write clears claimTokenHash and claimTokenExpires in the winning
 * transition, so even a caller that somehow passed the version check later
 * cannot find the row by token again.
 *
 * NOTE (pre-existing, unrelated): the employee invite redemption in
 * controllers/employeeInviteController.js acceptInvite does a findOne followed
 * by findByIdAndUpdate with no version assertion, and so still carries this
 * race. It is a separate defect in a separate flow; this module does not
 * inherit it. Flagged rather than silently copied.
 *
 * @param {Object} Company - Company model
 * @param {string} token - Plaintext claim token
 * @param {Object} [options]
 * @param {number} [options.now] - Epoch millis
 * @returns {Promise<{result: string, company?: Object}>}
 */
async function consumeClaimToken(Company, token, options = {}) {
  const now = options.now || Date.now();

  if (!isWellFormedClaimToken(token)) {
    return { result: CONSUME_RESULT.NOT_FOUND };
  }

  const claimTokenHash = hashClaimToken(token);
  const company = await Company.findOne({ claimTokenHash });

  if (!company) {
    return { result: CONSUME_RESULT.NOT_FOUND };
  }

  // A row whose status already moved on has been claimed, even if the hash
  // somehow lingers.
  if (company.status !== 'pending_claim') {
    return { result: CONSUME_RESULT.ALREADY_CLAIMED };
  }

  // Expiry is enforced here, against the stored deadline, independently of
  // whether anything ever deletes the row.
  if (isClaimTokenExpired(company, now)) {
    return { result: CONSUME_RESULT.EXPIRED, company };
  }

  // The compare-and-set. expectedVersion is the version we just read; if a
  // concurrent redemption has incremented it, this throws instead of writing.
  try {
    const updateResult = await Company.updateOne(
      { _id: company._id },
      {
        $set: {
          status: 'active',
          claimTokenHash: null,
          claimTokenExpires: null,
          claimedAt: new Date(now).toISOString(),
        },
      },
      { expectedVersion: company.__v }
    );

    if (!updateResult || updateResult.modifiedCount === 0) {
      // Another writer removed or altered the row between read and write.
      return { result: CONSUME_RESULT.ALREADY_CLAIMED };
    }
  } catch (err) {
    if (err && err.code === 'VERSION_CONFLICT') {
      // Lost the race. Exactly one caller reaches OK.
      return { result: CONSUME_RESULT.ALREADY_CLAIMED };
    }
    throw err;
  }

  return {
    result: CONSUME_RESULT.OK,
    company: { ...company, status: 'active' },
  };
}

module.exports = {
  CLAIM_TOKEN_TTL_DAYS,
  CLAIM_TOKEN_TTL_MS,
  CONSUME_RESULT,
  generateClaimToken,
  hashClaimToken,
  isWellFormedClaimToken,
  isValidEmailFormat,
  claimTokenExpiryFrom,
  isClaimTokenExpired,
  buildClaimUrl,
  consumeClaimToken,
};
