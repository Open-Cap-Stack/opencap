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
 *
 * PRODUCTION SAFETY (review of #2375): refuses to report enabled in
 * production for as long as the client is still the in-memory mock
 * (`ainativeInvoicingClient.IS_MOCK`). A paid invoice written to that store
 * would be silently lost at the next deploy/restart -- a real-money
 * correctness bug, not a cosmetic one -- so a misconfigured production env
 * var must not be able to trigger it. Outside production (dev/test/CI) the
 * mock IS the point, so true+mock is allowed there -- that is how this gets
 * built and tested at all before core#12737 exists.
 */
function isAinativeInvoicingEnabled() {
  if (process.env.AINATIVE_INVOICING_ENABLED !== 'true') return false;

  const isProduction = process.env.NODE_ENV === 'production';
  if (isProduction) {
    // Lazy require: avoids a load-time dependency between config and
    // services for every OTHER caller of this file that never hits this
    // branch (i.e. everywhere the flag is off, which is the common case).
    const ainativeInvoicingClient = require('../services/ainativeInvoicingClient');
    if (ainativeInvoicingClient.IS_MOCK) {
      console.warn(
        'AINATIVE_INVOICING_ENABLED is true in production, but ainativeInvoicingClient ' +
        'is still a mock (IS_MOCK=true) -- refusing to enable it. A paid invoice would be ' +
        'written to an in-memory store and lost at the next restart. This flag can only ' +
        'take effect in production once the client is a real implementation of core#12737.'
      );
      return false;
    }
  }

  return true;
}

module.exports = {
  isAinativeInvoicingEnabled,
};
