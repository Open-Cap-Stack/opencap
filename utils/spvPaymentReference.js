'use strict';

/**
 * Per-LP wire payment reference — Issue #749.
 *
 * An incoming wire arrives as a line on a bank statement carrying whatever
 * memo the sender typed. Without a token unique to each LP, two LPs wiring the
 * same round number are indistinguishable and `wiredAmount` cannot be
 * attributed to either — which is exactly why that field is "manual-update
 * only" today (#749's own problem statement).
 *
 * Derived deterministically from the SPV's reference plus the LP's row id, so
 * it is stable across reads, identical in the API response and the email, and
 * needs no storage or backfill.
 *
 * Lives in utils/ rather than in a controller because both controllers/SPVWire
 * (which serves it) and controllers/SPVInvestor (which puts it in the
 * commitment-confirmation email) need it. Requiring one controller from the
 * other would be circular; a second copy would be the #984 drift — two
 * definitions of the same reference, so a correction to either leaves the
 * email and the dashboard disagreeing about where an LP's money should be
 * tagged. That disagreement is unrecoverable once a wire has been sent.
 */

/** Strip HTML so a stored free-text reference cannot carry markup. */
const stripTags = (value) => String(value ?? '').replace(/<[^>]*>/g, '').trim();

/**
 * @param {Object} spv - SPV row (reads wireInstructions.reference, then SPVID)
 * @param {Object} lpRecord - the LP's own row (reads row_id / _id / id)
 * @returns {string} e.g. "ALPHA-SPV-LPMINE"
 */
function buildPaymentReference(spv, lpRecord) {
  const base = stripTags(spv?.wireInstructions?.reference || spv?.SPVID || spv?.spvId || 'SPV')
    .toUpperCase()
    // Banks' memo fields mangle anything but alphanumerics and hyphens, so
    // the reference has to survive that round trip to be matchable.
    .replace(/[^A-Z0-9-]/g, '')
    .slice(0, 16);

  // 8 characters, not fewer. The id is a UUID, so this is a prefix of a
  // random hex string and collisions are what break attribution — two LPs
  // sharing a reference means a wire lands against the wrong commitment, and
  // the error is only discoverable by reconciling by hand. 8 hex chars is
  // ~4.3e9 of space against at most a few hundred LPs per SPV; 6 would be
  // 16M, which is still fine in expectation but buys nothing for the two
  // characters saved in a bank memo field.
  const lpId = String(lpRecord?.row_id || lpRecord?._id || lpRecord?.id || '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
    .slice(0, 8);

  return lpId ? `${base}-${lpId}` : base;
}

module.exports = { buildPaymentReference };
