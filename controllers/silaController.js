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

    // A handle already recorded for someone else must not be claimable here:
    // the stored row is what authorises access to that entity's bank accounts.
    const existing = await silaService.getEntity(userHandle);
    if (existing && existing.userId !== userId) {
      return errorResponse(res, 409, 'That user_handle is already registered');
    }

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
        // Issue #2328: required by Sila, previously never sent -- every
        // business registration 400s without these.
        businessWebsite: body.business_website || body.businessWebsite,
        registrationDate: body.registration_date || body.registrationDate,
        email: body.email,
        phone: body.phone,
        address: body.address,
      });
    }

    // A refused registration creates nothing in Sila, so record nothing.
    if (registered.response?.success === false) {
      return errorResponse(res, 422, `Sila did not register this entity: ${registered.response.message || 'no reason given'}`);
    }

    // Persist the handle + wallet (private key encrypted) against the OpenCap
    // entity before KYC, so a retryable KYC can reuse the same handle/wallet
    // rather than minting a second entity.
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
    // Issue #2328: _throwSilaError (services/silaService.js) formats a Sila
    // rejection as "Sila API error (<status>) on <path>: <message>" -- this
    // used to fall through to the generic 500 below, reducing a specific,
    // actionable Sila validation reason (reproduced live: duplicate EIN,
    // invalid NAICS code) to an undiagnosable "Failed to register Sila
    // entity". Relay it as a 400 (the request was malformed/invalid, not an
    // OpenCap server fault) with Sila's own message intact.
    const silaApiError = error.message.match(/^Sila API error \((\d+)\) on .+: (.+)$/);
    if (silaApiError) {
      return errorResponse(res, 400, `Sila rejected the registration: ${silaApiError[2]}`, error);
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

/**
 * The entity row for this handle if the caller owns it, else null (answered
 * with 404 so handles cannot be probed).
 */
async function loadOwnEntity(req, handle) {
  const userId = req.user?.userId;
  if (!userId || !handle) return null;
  return silaService.getEntity(handle, { userId });
}

function accountError(res, error, fallback) {
  console.error(`${fallback}:`, error.message);
  if (error.status) return errorResponse(res, error.status, error.message);
  if (/authentication/i.test(error.message)) {
    return errorResponse(res, 502, 'Sila rejected the request (signature/auth)', error);
  }
  return errorResponse(res, 500, fallback, error);
}

/**
 * POST /accounts — link a bank account (sandbox).
 * Body: { user_handle, mode: 'plaid'|'direct', account_name, account_type?,
 *         processor_token | account_number + routing_number }
 */
exports.linkAccount = async (req, res) => {
  try {
    const body = req.body || {};
    const handle = body.user_handle || body.userHandle;
    if (!handle) return errorResponse(res, 400, 'user_handle is required');
    if (!await loadOwnEntity(req, handle)) {
      return errorResponse(res, 404, 'Sila entity not found for this handle');
    }

    const result = await silaService.linkAccount(handle, {
      mode: body.mode,
      accountName: body.account_name || body.accountName,
      accountType: body.account_type || body.accountType,
      processorToken: body.processor_token || body.processorToken,
      accountNumber: body.account_number || body.accountNumber,
      routingNumber: body.routing_number || body.routingNumber,
    });

    return res.status(201).json({
      handle,
      accountName: result?.account_name || body.account_name || body.accountName,
      paymentInstrumentId: result?.payment_instrument_id || null,
      status: result?.status || null,
    });
  } catch (error) {
    return accountError(res, error, 'Failed to link bank account');
  }
};

/** GET /accounts/:handle — list the entity's linked accounts. */
exports.listAccounts = async (req, res) => {
  try {
    const { handle } = req.params;
    if (!await loadOwnEntity(req, handle)) {
      return errorResponse(res, 404, 'Sila entity not found for this handle');
    }
    return res.status(200).json({ handle, accounts: await silaService.getAccounts(handle) });
  } catch (error) {
    return accountError(res, error, 'Failed to list bank accounts');
  }
};
