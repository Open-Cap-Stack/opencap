'use strict';

/**
 * Sila Controller — SANDBOX ONLY (Issue #2283, ACH integration phase 2)
 *
 * Thin HTTP layer over services/silaService. All business logic, request
 * signing, wallet-key handling and persistence live in the service; this file
 * only validates input, calls the service, and shapes responses. Admin/founder
 * gated at the route layer (routes/v1/silaRoutes.js).
 *
 * Endpoints:
 *   GET  /api/v1/sila/status                 — real signed SANDBOX connectivity check
 *   POST /api/v1/sila/entities               — register an individual or business + wallet
 *   GET  /api/v1/sila/entities/:handle/kyc   — poll KYC/KYB status
 *
 * SAFETY: silaService hard-refuses anything but sandbox (#2281 guard). This
 * controller NEVER returns Sila keys, the app private key, or a stored wallet
 * private key in any response.
 */

const silaService = require('../services/silaService');
const { errorResponse } = require('../middleware/errorResponse');

/**
 * GET /status
 * Diagnostic: make ONE real signed SANDBOX call (silaService.ping) and report
 * whether auth/signing works. Exposes NO key material. Always 200 with an
 * { ok, env, baseUrl, status } body so a monitor can read health without a 500;
 * ok:false carries the Sila error message (never a secret).
 */
exports.getStatus = async (req, res) => {
  try {
    const result = await silaService.ping();
    return res.status(200).json({
      ok: result.ok === true,
      env: result.env,
      baseUrl: result.baseUrl,
      // Diagnostics — all PUBLIC, never credentials. Issue #2295: auth is the
      // OAuth2 JWT (`/auth_token`) flow, so there is no ECDSA app address to
      // report; `authMode` names the auth path and `appHandle` (the #2294
      // diagnostic) stays. Sila's error message is still surfaced below.
      appHandle: result.appHandle,
      authMode: result.authMode,
      status: result.status || null,
      // Only present on failure; it is a Sila/axios message, never a credential.
      error: result.ok ? undefined : result.error,
    });
  } catch (error) {
    // ping() is designed not to throw; this is a last-resort guard.
    console.error('Sila status check failed:', error.message);
    return errorResponse(res, 500, 'Failed to check Sila connection status', error);
  }
};

/**
 * POST /entities
 * Register a Sila entity in SANDBOX and persist its user_handle + wallet against
 * the OpenCap user/company (wallet private key encrypted at rest). Optionally
 * kicks off KYC for an individual when start_kyc is truthy.
 *
 * Body:
 *   { type: 'individual'|'business', user_handle, ...entity fields, start_kyc? }
 * Individual fields: first_name, last_name, email, phone, birthdate, ssn, address
 * Business fields:   entity_name, ein, business_type?, business_type_uuid?,
 *                    naics_code?, doing_business_as?, registration_state?, address
 *
 * Response (NO key material): { handle, type, walletAddress, sila, kyc? }
 */
exports.registerEntity = async (req, res) => {
  try {
    const body = req.body || {};
    const type = String(body.type || 'individual').toLowerCase();
    const userHandle = body.user_handle || body.userHandle;

    if (!userHandle) {
      return errorResponse(res, 400, 'user_handle is required');
    }
    if (type !== 'individual' && type !== 'business') {
      return errorResponse(res, 400, "type must be 'individual' or 'business'");
    }

    const userId = req.user?.userId;
    const companyId = req.user?.companyId || null;

    let registered;
    if (type === 'individual') {
      registered = await silaService.registerUser({
        userHandle,
        firstName: body.first_name || body.firstName,
        lastName: body.last_name || body.lastName,
        email: body.email,
        phone: body.phone,
        birthdate: body.birthdate,
        ssn: body.ssn || body.identity_value,
        address: body.address,
      });
    } else {
      registered = await silaService.registerBusiness({
        userHandle,
        entityName: body.entity_name || body.entityName,
        ein: body.ein || body.identity_value,
        businessType: body.business_type || body.businessType,
        businessTypeUuid: body.business_type_uuid || body.businessTypeUuid,
        naicsCode: body.naics_code !== undefined ? body.naics_code : body.naicsCode,
        doingBusinessAs: body.doing_business_as || body.doingBusinessAs,
        registrationState: body.registration_state || body.registrationState,
        email: body.email,
        phone: body.phone,
        address: body.address,
      });
    }

    // Persist the handle + wallet (private key encrypted) against the OpenCap
    // entity. Done regardless of the Sila status so a retryable KYC can reuse
    // the same handle/wallet rather than minting a second entity.
    await silaService.persistEntity({
      userId,
      companyId,
      userHandle: registered.userHandle,
      walletAddress: registered.wallet.address,
      walletPrivateKey: registered.wallet.privateKey,
      entityType: type,
      opencapEntityId: body.opencap_entity_id || body.opencapEntityId || null,
    });

    // Optionally start KYC/KYB using the just-generated wallet key.
    let kyc;
    if (body.start_kyc || body.startKyc) {
      kyc = await silaService.requestKyc(
        registered.userHandle,
        registered.wallet.privateKey,
        type === 'business' ? undefined : body.kyc_level
      );
    }

    return res.status(201).json({
      handle: registered.userHandle,
      type,
      walletAddress: registered.wallet.address,
      sila: registered.response,
      kyc: kyc || undefined,
    });
  } catch (error) {
    console.error('Sila entity registration failed:', error.message);
    if (/authentication/i.test(error.message)) {
      return errorResponse(res, 502, 'Sila rejected the request (signature/auth)', error);
    }
    if (/required/i.test(error.message)) {
      return errorResponse(res, 400, error.message, error);
    }
    return errorResponse(res, 500, 'Failed to register Sila entity', error);
  }
};

/**
 * GET /entities/:handle/kyc
 * Poll KYC/KYB status for a persisted Sila entity. Loads the entity's wallet
 * key (decrypted internally, never returned) to sign the user-scoped check_kyc.
 * Tenancy: scoped to the caller's own userId.
 */
exports.getKycStatus = async (req, res) => {
  try {
    const handle = req.params.handle;
    if (!handle) {
      return errorResponse(res, 400, 'handle is required');
    }

    const entity = await silaService.getEntity(handle, { userId: req.user?.userId });
    if (!entity) {
      return errorResponse(res, 404, 'Sila entity not found for this handle');
    }

    const result = await silaService.checkKyc(handle, entity.walletPrivateKey);

    return res.status(200).json({
      handle,
      entityType: entity.entityType,
      // Common Sila fields; passed through without exposing any key.
      status: result?.status || null,
      verificationStatus: result?.verification_status || result?.entity?.verification_status || null,
      sila: result,
    });
  } catch (error) {
    console.error('Sila KYC check failed:', error.message);
    if (/authentication/i.test(error.message)) {
      return errorResponse(res, 502, 'Sila rejected the request (signature/auth)', error);
    }
    return errorResponse(res, 500, 'Failed to check Sila KYC status', error);
  }
};
