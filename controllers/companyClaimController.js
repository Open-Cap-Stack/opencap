'use strict';

/**
 * Company Claim Controller
 *
 * Redemption half of the agent-provisioned, human-claimable company flow.
 *
 * Endpoints:
 *   GET  /api/v1/companies/claim/:token — preview what is being claimed
 *   POST /api/v1/companies/claim        — redeem the token and take ownership
 *
 * Both are public. The claim token IS the credential, exactly as the invite
 * token is for POST /api/v1/employees/accept-invite.
 */

const { signUserToken } = require('../utils/jwtSigner');
const Company = require('../models/Company');
const User = require('../models/User');
const claimService = require('../services/companyClaimService');
const emailService = require('../services/emailService');

const { CONSUME_RESULT } = claimService;

/** Role the claiming human receives: they are the company's real owner. */
const CLAIMANT_ROLE = 'founder';

function errorResponse(res, status, code, message) {
  return res.status(status).json({ error: { code, message, status } });
}

/**
 * GET /api/v1/companies/claim/:token
 *
 * Lets the claim page show the human what they are about to claim before they
 * commit to setting a password.
 *
 * Returns the company NAME only. Never the contact email the agent supplied,
 * never the stored token hash — someone holding the link should not learn an
 * address they did not already know.
 */
exports.getClaimPreview = async (req, res) => {
  try {
    const { token } = req.params;

    if (!claimService.isWellFormedClaimToken(token)) {
      return errorResponse(res, 404, 'CLAIM_TOKEN_NOT_FOUND', 'Claim link is not valid');
    }

    const company = await Company.findOne({
      claimTokenHash: claimService.hashClaimToken(token),
    });

    if (!company || company.status !== 'pending_claim') {
      return errorResponse(res, 404, 'CLAIM_TOKEN_NOT_FOUND', 'Claim link is not valid or has already been used');
    }

    if (claimService.isClaimTokenExpired(company)) {
      return errorResponse(res, 410, 'CLAIM_TOKEN_EXPIRED', 'This claim link has expired');
    }

    // Deliberately narrow: name and deadline, nothing else.
    return res.status(200).json({
      company_name: company.CompanyName,
      status: 'pending_claim',
      claim_expires_at: company.claimTokenExpires,
    });
  } catch (error) {
    console.error('[companyClaimController.getClaimPreview]', error.message);
    return errorResponse(res, 500, 'CLAIM_PREVIEW_FAILED', 'Could not load the claim details');
  }
};

/**
 * POST /api/v1/companies/claim
 *
 * Redeem a claim token: convert the pending_claim company to active and create
 * the claiming human's real user account as its founder.
 *
 * Ordering matters. The token is consumed FIRST, via the atomic compare-and-set
 * in companyClaimService.consumeClaimToken, and only the single winner of that
 * CAS goes on to create a user. Creating the user first would mean a lost race
 * leaves an orphan account behind.
 */
exports.claimCompany = async (req, res) => {
  try {
    const { claim_token: claimToken, firstName, lastName, password } = req.body || {};

    if (!claimToken) {
      return errorResponse(res, 400, 'MISSING_CLAIM_TOKEN', 'claim_token is required');
    }
    if (!firstName || typeof firstName !== 'string' || !firstName.trim()) {
      return errorResponse(res, 400, 'MISSING_FIRST_NAME', 'firstName is required');
    }
    if (!lastName || typeof lastName !== 'string' || !lastName.trim()) {
      return errorResponse(res, 400, 'MISSING_LAST_NAME', 'lastName is required');
    }
    if (!password || typeof password !== 'string') {
      return errorResponse(res, 400, 'MISSING_PASSWORD', 'password is required');
    }
    if (password.length < 8) {
      return errorResponse(res, 400, 'WEAK_PASSWORD', 'password must be at least 8 characters');
    }

    // Atomic single-use consumption. Exactly one concurrent caller gets OK.
    const { result, company } = await claimService.consumeClaimToken(Company, claimToken);

    if (result === CONSUME_RESULT.NOT_FOUND) {
      return errorResponse(res, 404, 'CLAIM_TOKEN_NOT_FOUND', 'Claim link is not valid or has already been used');
    }
    if (result === CONSUME_RESULT.EXPIRED) {
      return errorResponse(res, 410, 'CLAIM_TOKEN_EXPIRED', 'This claim link has expired');
    }
    if (result === CONSUME_RESULT.ALREADY_CLAIMED) {
      return errorResponse(res, 409, 'CLAIM_ALREADY_REDEEMED', 'This account has already been claimed');
    }

    // Past this point we hold the sole successful claim on this company.
    const email = company.claimContactEmail;

    // An account already exists at this address.
    //
    // Do NOT adopt it. Holding the claim token proves control of the link, not
    // control of that pre-existing account, and the password supplied here is
    // the claimant's proposed NEW one — it has not been checked against the
    // existing credential. Attaching the existing user to this company and
    // minting a JWT for them would let anyone who merely knows a victim's
    // email address provision a company to it, claim it, and be issued a token
    // as that victim.
    //
    // The company stays claimed (the token is already consumed, and re-opening
    // it would reintroduce the double-redemption window), but ownership is not
    // granted here. The existing user authenticates normally and the company is
    // linked under their own session.
    const existing = await User.findByEmail(email);
    if (existing) {
      console.warn(
        `[companyClaimController] Claim for ${company.companyId} matched an existing account; ownership not auto-granted.`
      );
      return res.status(409).json({
        error: {
          code: 'ACCOUNT_ALREADY_EXISTS',
          message:
            'An OpenCap Stack account already exists for this email address. Sign in to that account to finish setting up this company.',
          status: 409,
        },
      });
    }

    const owner = await User.create({
      email,
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      // User.create hashes this before persisting.
      password,
      role: CLAIMANT_ROLE,
      status: 'active',
      companyId: company.companyId,
    });

    const tokenPayload = {
      userId: owner.userId || owner._id,
      email,
      role: owner.role || CLAIMANT_ROLE,
      companyId: company.companyId,
    };

    // Issue #1180: signed through the shared helper, which throws when
    // JWT_SECRET is unset rather than falling back to a public literal.
    const token = signUserToken(tokenPayload);

    emailService
      .sendOnboardingComplete({
        to: email,
        firstName: firstName.trim(),
        companyName: company.CompanyName,
      })
      .catch((err) =>
        console.error('[companyClaimController] Onboarding email failed:', err.message)
      );

    const safeUser = User.toJSON ? User.toJSON(owner) : { ...owner };
    if (safeUser) delete safeUser.password;

    return res.status(200).json({
      token,
      status: 'active',
      // Built field by field rather than filtered from the row, so no claim
      // secret can reach the client even by accident.
      company: {
        companyId: company.companyId,
        CompanyName: company.CompanyName,
        CompanyType: company.CompanyType,
        status: 'active',
      },
      user: safeUser,
    });
  } catch (error) {
    console.error('[companyClaimController.claimCompany]', error.message);
    return errorResponse(res, 500, 'CLAIM_FAILED', 'Could not complete the claim');
  }
};
