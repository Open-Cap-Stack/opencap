'use strict';

/**
 * The bank account that funds an SPV (Issue #2288, Sila sandbox only).
 *
 * silaService is required inside the handlers on purpose: it refuses to load
 * outside the sandbox, and requiring it at the top would take every SPV route
 * down with it.
 */

const { resolveSPV, assertSPVCompany } = require('./SPVWire');
const { errorResponse } = require('../middleware/errorResponse');

async function loadSPV(req, res) {
  const spv = await resolveSPV(req.params.id);
  if (!spv) {
    errorResponse(res, 404, 'SPV not found');
    return null;
  }
  return assertSPVCompany(req, res, spv) ? spv : null;
}

const spvKey = (spv) => spv.SPVID || spv._id || spv.id;

/** POST /spv/:id/funding-account — body: { user_handle, account_name } */
exports.attachFundingAccount = async (req, res) => {
  try {
    const spv = await loadSPV(req, res);
    if (!spv) return undefined;

    const userHandle = req.body?.user_handle || req.body?.userHandle;
    const accountName = req.body?.account_name || req.body?.accountName;
    if (!userHandle || !accountName) {
      return errorResponse(res, 400, 'user_handle and account_name are required');
    }

    const silaService = require('../services/silaService');
    const userId = req.user?.userId;
    if (!userId || !await silaService.getEntity(userHandle, { userId })) {
      return errorResponse(res, 404, 'Sila entity not found for this handle');
    }
    const accounts = await silaService.getAccounts(userHandle);
    if (!accounts.some((account) => account.accountName === accountName)) {
      return errorResponse(res, 404, 'No linked account with that name');
    }

    const saved = await silaService.saveFundingAccount({
      spvId: spvKey(spv),
      companyId: spv.ParentCompanyID || spv.companyId,
      userId,
      userHandle,
      accountName,
    });
    return res.status(200).json(saved);
  } catch (error) {
    console.error('Attaching SPV funding account failed:', error.message);
    return errorResponse(res, error.status || 500, error.status ? error.message : 'Failed to attach funding account', error);
  }
};

/** GET /spv/:id/funding-account */
exports.getFundingAccount = async (req, res) => {
  try {
    const spv = await loadSPV(req, res);
    if (!spv) return undefined;
    const silaService = require('../services/silaService');
    const account = await silaService.getFundingAccount(spvKey(spv));
    if (!account) return errorResponse(res, 404, 'This SPV has no funding account');
    return res.status(200).json(account);
  } catch (error) {
    console.error('Reading SPV funding account failed:', error.message);
    return errorResponse(res, 500, 'Failed to read funding account', error);
  }
};
