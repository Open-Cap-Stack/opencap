'use strict';

/**
 * AINative invoicing integration flag — issue #2374 (prep for #2370).
 *
 * `AINATIVE_INVOICING_ENABLED` defaults to **false**. Core's invoicing route
 * (core#12737) does not exist yet, so this flag gates OpenCapStack from ever
 * calling it until it is both real and deliberately turned on — the client
 * module this flag guards (services/ainativeInvoicingClient.js) is a mock
 * today specifically so building and testing the integration cannot be
 * mistaken for it being live.
 *
 * Read as a function, not a cached constant, so tests can flip
 * `process.env.AINATIVE_INVOICING_ENABLED` between cases without re-requiring
 * the module — same convention as config/terms.js's
 * `isTermsRequiredAtSignup`. Any value other than the exact string 'true' is
 * false: a typo or unset env var must fail toward "use the existing local
 * Invoice table," never toward "start calling a route that may not exist."
 */
function isAinativeInvoicingEnabled() {
  return process.env.AINATIVE_INVOICING_ENABLED === 'true';
}

module.exports = {
  isAinativeInvoicingEnabled,
};
