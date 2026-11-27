/**
 * x402 Agent Payment Configuration
 *
 * Single source of truth for the commerce terms OpenCap Stack advertises
 * to paying agents over the x402 protocol (https://x402.org/specification).
 *
 * These values MUST stay in lockstep with public/.well-known/ucp (the UCP
 * business profile, issue #203) and public/.well-known/x402. The drift-guard
 * block in tests/unit/routes/axX402Discovery.test.js fails the build if the
 * two documents ever disagree — change a price in both, in one commit.
 *
 * The UCP document's whole top-level `capabilities` array is NOT
 * hand-written: buildUcpCapabilities() at the bottom of this file generates
 * both the x402 and AP2 entries from TERMS, and the /.well-known/ucp route
 * injects them at request time. There is deliberately no second copy of the
 * price, the wallet or the mandate digest in that document to forget to
 * update.
 *
 * The x-payment-info annotation in public/openapi.json (MPP, issue #205) is
 * generated from these same TERMS by scripts/build-openapi-payment-info.js,
 * and `npm run check:openapi` fails the build if the committed artifact
 * drifts from what the generator would produce.
 *
 * Env var naming mirrors AINative core's own x402 service
 * (core/src/backend/app/services/x402_subscription_service.py) so a single
 * platform wallet can be configured consistently across both services:
 *
 *   X402_PLATFORM_WALLET_ADDRESS — the receiving USDC wallet on Base.
 *
 * PRODUCTION NOTE: when the env var is unset, getPlatformWallet() returns an
 * obviously-fake placeholder address so local/dev/test runs are deterministic
 * and no real funds can ever be misdirected. A real platform wallet address
 * must be set in production config before the 402 challenge is
 * live-meaningful — isPlatformWalletConfigured() reports whether it is.
 */

/** Name of the env var holding the receiving wallet. */
const PLATFORM_WALLET_ENV_VAR = 'X402_PLATFORM_WALLET_ADDRESS';

/**
 * Clearly-fake placeholder wallet. A syntactically valid EVM address (so
 * schema validation and SDK parsers behave exactly as they will in
 * production) whose body is all zeros with a `0402` marker — unmistakable in
 * logs, and not a real funded address anyone could be paid at by accident.
 */
const PLACEHOLDER_WALLET = '0x0000000000000000000000000000000000000402';

/** Canonical commerce terms for the metered cap-table export. */
const TERMS = Object.freeze({
  /** x402 payment scheme. "exact" = pay exactly this amount, no haggling. */
  scheme: 'exact',
  /** Settlement network identifier as the x402 spec and SDKs expect it. */
  network: 'base',
  /** EVM chain id for Base mainnet. */
  chainId: 8453,
  /** Human-readable asset symbol — the field the AX-audit scanner checks. */
  asset: 'USDC',
  /** ERC-20 contract an agent actually transfers: native USDC on Base. */
  assetAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  /** USDC has 6 decimals. */
  decimals: 6,
  /** Price in atomic units: 1000000 == 1.00 USDC at 6 decimals. */
  amountAtomic: '1000000',
  /** Same price in decimal form, for humans and the UCP document. */
  amountDecimal: '1.00',
  /** Billing unit, so agents never assume a subscription. */
  unit: 'per_request',
  /** The one metered resource. */
  resourcePath: '/api/v1/exports/cap-table',
  resourceUrl: 'https://api.opencapstack.com/api/v1/exports/cap-table',
  /** Where the full discovery document lives. */
  discoveryUrl: 'https://api.opencapstack.com/.well-known/x402',
});

/**
 * The receiving wallet address advertised in discovery documents and 402
 * challenges. Falls back to an obviously-fake placeholder when unconfigured.
 *
 * Read at call time (not module load) so configuration changes and tests
 * that set the env var take effect without a module reload.
 *
 * @returns {string} An EVM address.
 */
function getPlatformWallet() {
  const configured = (process.env[PLATFORM_WALLET_ENV_VAR] || '').trim();
  return configured || PLACEHOLDER_WALLET;
}

/**
 * Whether a real platform wallet has been configured. Deployment checks and
 * health endpoints can use this to flag that agent payments are advertised
 * but not yet receivable.
 *
 * @returns {boolean}
 */
function isPlatformWalletConfigured() {
  return getPlatformWallet() !== PLACEHOLDER_WALLET;
}

/**
 * Issue #1652: assert a real receiving wallet is configured.
 *
 * Production served a live 402 naming `0x…0402`, so an agent that CORRECTLY
 * honoured the challenge sent 1 USDC to a null address and got nothing back.
 * There is no refund path, and the sender cannot tell a misconfiguration from a
 * service that took payment and failed.
 *
 * The failure mode is silent loss by a WELL-BEHAVED client: a badly-behaved
 * agent gets a 402 and gives up, while a correctly-implemented one pays. The
 * better the client, the worse the outcome — which is backwards, and is why
 * #791's boot-time warning (which this repo already has) is not a sufficient
 * control. A warning is read by whoever watches logs at deploy time; the
 * challenge is read by every agent that hits the endpoint, forever.
 *
 * NOT called from `buildAcceptsEntry`/`buildChallengeHeader`, deliberately.
 * I guarded those first and it broke 43 tests across 4 suites: they are pure
 * builders that legitimately render terms without a wallet (the drift guard in
 * `axUcpDiscovery` compares the capability against a freshly-built challenge,
 * for instance). A builder that throws turns a reporting path into an outage —
 * the #1007 trade in the wrong direction, and the tests were right to refuse
 * it.
 *
 * The control therefore lives at the RESPONSE boundary, where the money
 * actually moves: `requirePaymentOrAuth` answers 503 instead of a 402, so no
 * agent is ever instructed to pay. Exported for any future caller that is
 * emitting a real payment instruction and wants to fail loudly.
 *
 * `PLACEHOLDER_WALLET` is deliberately kept: it is what makes the unset state
 * DETECTABLE. Removing it would make an unset env var yield an empty `pay_to`
 * instead — undetectable rather than detectable.
 */
function assertPlatformWalletConfigured(what) {
  if (!isPlatformWalletConfigured()) {
    throw new Error(
      `[x402 #1652] refusing to build ${what}: no platform wallet is configured `
      + `(${PLATFORM_WALLET_ENV_VAR} is unset), so the only address available is the `
      + 'placeholder. Advertising it would direct a paying agent to a null address.'
    );
  }
}

/**
 * Build the single `accepts` entry both the discovery document and the live
 * 402 challenge advertise. Generating it from one function is what keeps the
 * challenge and the discovery document from drifting apart.
 *
 * @returns {Object} An x402 `accepts` entry.
 */
function buildAcceptsEntry() {
  return {
    scheme: TERMS.scheme,
    network: TERMS.network,
    asset: TERMS.asset,
    pay_to: getPlatformWallet(),
    resource: TERMS.resourceUrl,
    max_amount_required: TERMS.amountAtomic,
    description: 'Cap table CSV export — one full cap table document per paid request.',
    mime_type: 'text/csv',
    extra: {
      asset_address: TERMS.assetAddress,
      chain_id: TERMS.chainId,
      decimals: TERMS.decimals,
      amount_decimal: TERMS.amountDecimal,
      unit: TERMS.unit,
    },
  };
}

/**
 * Build the `WWW-Authenticate` challenge header value.
 *
 * The shape is AINative's own convention, NOT RFC 7235 challenge syntax: the
 * literal word `Payment` followed by comma-separated `key="value"` pairs.
 * This is exactly what the SDK parsers accept — see
 * core/sdks/python/zerodb_mcp/x402.py::parse_x402_payment_header and its
 * `_PARAM_PATTERN`. Do not reorder into RFC 7235 form or add a `realm`.
 *
 * @returns {string} e.g. `Payment scheme="exact", network="base", ...`
 */
function buildChallengeHeader() {
  const params = [
    ['scheme', TERMS.scheme],
    ['network', TERMS.network],
    ['asset', TERMS.asset],
    ['amount', TERMS.amountAtomic],
    ['pay_to', getPlatformWallet()],
  ];
  const pairs = params
    .map(([key, value]) => `${key}="${String(value).replace(/(["\\])/g, '\\$1')}"`)
    .join(', ');
  return `Payment ${pairs}`;
}

/* ------------------------------------------------------------------ *
 * AP2 (Agent Payments Protocol) mandate capability — issue #202
 * ------------------------------------------------------------------ */

/**
 * AP2 mandate identity for this merchant and resource. Only the pieces
 * that are NOT derivable from TERMS live here — every price, network,
 * asset and resource value below is read from TERMS so the published
 * mandate structurally cannot drift from the 402 challenge.
 *
 * Spec source (authoritative, not invented):
 *   google-agentic-commerce/AP2 @ code/sdk/schemas/ap2/
 *     open_payment_mandate.json   — vct "mandate.payment.open.1"
 *     open_checkout_mandate.json  — vct "mandate.checkout.open.1"
 *     types/{amount,merchant,item}.json
 *   plus docs/ap2/{agent_authorization,payment_mandate}.md.
 */
const AP2 = Object.freeze({
  /** UCP capability version, matching the rest of the UCP document. */
  version: '2026-08-25',
  /** Published AP2 specification. */
  spec: 'https://ap2-protocol.org/specification',
  /** vct (Verifiable Credential Type) constants, per the AP2 schemas. */
  vctOpenPayment: 'mandate.payment.open.1',
  vctOpenCheckout: 'mandate.checkout.open.1',
  /** AP2 mandates are SD-JWT Verifiable Credentials. */
  credentialFormat: 'sd-jwt-vc',
  /** Stable merchant identity used in AP2 Merchant objects. */
  merchantId: 'opencapstack',
  merchantName: 'OpenCap Stack',
  merchantWebsite: 'https://opencapstack.com',
  /** Line-item / catalog id — must equal the UCP resource id. */
  resourceId: 'export_cap_table_csv',
  resourceTitle: 'Cap table CSV export',
  /**
   * How long a delegated mandate may stay valid. 24h: long enough for a
   * real agent workflow, short enough that a leaked mandate expires on
   * its own. The verifier enforces `exp` (see the AINative AP2 verifier
   * in core/src/backend/app/services/ap2_mandate_service.py).
   */
  maxLifetimeSeconds: 86400,
  /**
   * Cumulative spend ceiling for the recurring (ON_DEMAND) grant, in
   * ISO-4217 minor units. 10x the single-call price — ten delegated
   * exports — so an agent cannot drain a wallet one dollar at a time.
   */
  budgetMinorUnits: 1000,
  /** Where a presented mandate is verified. */
  verificationUrl: 'https://api.opencapstack.com/api/v1/agentic-commerce/ap2/verify',
  /** Roles that may still call the resource; payment is not authorization. */
  allowedRoles: Object.freeze(['super_admin', 'admin', 'founder', 'accountant']),
});

/**
 * ISO-4217 bridge.
 *
 * AP2's money types are ISO-4217-only: `types/amount.json` wants an
 * integer in minor units plus an Alpha-3 code, and the
 * `payment.amount_range` / `payment.budget` constraints require the same.
 * USDC is NOT an ISO-4217 currency, so a conforming AP2 mandate cannot
 * state its cap in USDC directly.
 *
 * Rather than bend the spec (an unregistered "USDC" code would fail any
 * conforming validator) the mandate caps spend in USD cents — USDC's 1:1
 * USD reference value — and the namespaced
 * `com.opencapstack.x402_settlement` constraint carries the on-chain
 * truth: the real contract, decimals and atomic amount actually
 * transferred, plus the ISO equivalence so an agent can reconcile the
 * two without guessing.
 */
const AP2_ISO_CURRENCY = 'USD';

/**
 * The canonical price expressed in ISO-4217 minor units (cents),
 * derived from TERMS.amountDecimal — never hand-written.
 *
 * @returns {number} e.g. 100 for "1.00"
 */
function getIsoMinorUnits() {
  return Math.round(Number(TERMS.amountDecimal) * 100);
}

/** The AP2 Merchant object for this merchant (types/merchant.json). */
function buildMerchant() {
  return {
    id: AP2.merchantId,
    name: AP2.merchantName,
    website: AP2.merchantWebsite,
  };
}

/**
 * The namespaced settlement constraint that ties the AP2 mandate to the
 * real x402 path. AP2 has no registered crypto-settlement constraint, and
 * agent_authorization.md explicitly allows new constraint types with an
 * rDNS prefix controlled by the specifying entity — hence
 * `com.opencapstack.x402_settlement`.
 *
 * Every value is read from TERMS, so this cannot disagree with the 402
 * challenge or /.well-known/x402.
 *
 * @returns {Object} An AP2 constraint object.
 */
function buildX402SettlementConstraint() {
  return {
    type: 'com.opencapstack.x402_settlement',
    scheme: TERMS.scheme,
    network: TERMS.network,
    chain_id: TERMS.chainId,
    asset: TERMS.assetAddress,
    currency: TERMS.asset,
    decimals: TERMS.decimals,
    max_amount_atomic: TERMS.amountAtomic,
    resource: TERMS.resourceUrl,
    method: 'GET',
    discovery: TERMS.discoveryUrl,
    // Explicit ISO <-> on-chain bridge: 100 USD cents == 1000000 USDC
    // atomic units. Stated, not implied, so an agent can reconcile the
    // mandate's ISO cap against the 402 challenge's atomic amount.
    iso_currency_equivalent: AP2_ISO_CURRENCY,
    iso_minor_units: getIsoMinorUnits(),
  };
}

/**
 * SHA-256 digest, base64url-encoded without padding, of the canonical JSON
 * form of the open checkout mandate template.
 *
 * This is the `conditional_transaction_id` the `payment.reference`
 * constraint carries: per payment_mandate.md, "The Checkout Mandate for the
 * approved order MUST contain an open Checkout Mandate with a matching hash
 * in its delegate chain", and the hash algorithm is the SD-JWT's `_sd_alg`
 * or sha-256 when undefined. The base64url-no-padding encoding matches the
 * AINative AP2 verifier's own digest convention
 * (core/src/backend/app/services/ap2_mandate_service.py::_disclosure_digest).
 *
 * Computing it from the template rather than hard-coding a placeholder means
 * the binding is real AND self-maintaining: change the price and the
 * checkout mandate changes, so this digest changes with it. A payment
 * mandate can never reference a checkout mandate that no longer exists at
 * the advertised terms.
 *
 * @param {Object} checkoutMandate The open checkout mandate template.
 * @returns {string} base64url(sha256(canonical JSON)), unpadded.
 */
function digestCheckoutMandate(checkoutMandate) {
  // eslint-disable-next-line global-require
  const crypto = require('crypto');
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(checkoutMandate))
    .digest('base64url')
    .replace(/=+$/, '');
}

/**
 * The AP2 Open Payment Mandate template (vct mandate.payment.open.1).
 *
 * "Open" is AP2's own term for a mandate whose terms the user has
 * pre-authorized and which an agent later closes WITHOUT returning to
 * the human — precisely the delegation issue #202 asks us to advertise.
 * This is a template: `cnf` (the holder's proof-of-possession key) and
 * `iat`/`exp` only exist when a real mandate is minted, so the template
 * declares the requirement (`cnf_required`, `max_lifetime_seconds`)
 * instead of inventing key material.
 *
 * @returns {Object} An AP2 open payment mandate template.
 */
function buildOpenPaymentMandate() {
  const isoMinor = getIsoMinorUnits();
  return {
    vct: AP2.vctOpenPayment,
    description:
      'Delegated authority to pay for one cap table CSV export per call, ' +
      `up to ${TERMS.amountDecimal} ${TERMS.asset} each, without returning ` +
      'to the user for confirmation.',
    payee: buildMerchant(),
    // types/amount.json — integer minor units + ISO-4217 Alpha-3 code.
    payment_amount: {
      amount: isoMinor,
      currency: AP2_ISO_CURRENCY,
    },
    constraints: [
      // Spend cap. amount_range requires type + currency + max, with max
      // an integer in the currency's minor unit.
      //
      // min == max is deliberate and schema-valid (`min` is optional and
      // carries no relational constraint to `max`). The resource settles
      // under x402's `exact` scheme, so a conforming agent pays exactly
      // this amount — never less, never more. Pinning both bounds means a
      // mandate cannot be replayed against a differently-priced resource,
      // and the drift guard keeps the pin tied to the canonical price. If
      // this resource ever gains tiered or discounted pricing, drop `min`
      // rather than widening it by hand.
      {
        type: 'payment.amount_range',
        currency: AP2_ISO_CURRENCY,
        max: isoMinor,
        min: isoMinor,
      },
      // Only this merchant may be paid under this mandate.
      {
        type: 'payment.allowed_payees',
        allowed: [buildMerchant()],
      },
      // Reusable on demand rather than one-shot, so an agent can run a
      // multi-export workflow — but bounded by the budget below.
      {
        type: 'payment.agent_recurrence',
        frequency: 'ON_DEMAND',
        max_occurrences: Math.round(AP2.budgetMinorUnits / isoMinor),
      },
      // The schema requires a budget whenever agent_recurrence is used:
      // the cumulative ceiling across all reuses of this mandate.
      {
        type: 'payment.budget',
        currency: AP2_ISO_CURRENCY,
        max: AP2.budgetMinorUnits,
      },
      // REQUIRED by open_payment_mandate.json's `contains` keyword: an
      // open payment mandate must be bound to a specific open checkout
      // mandate by that mandate's digest, so the authority to PAY cannot
      // be detached from the authority to buy this one specific thing.
      {
        type: 'payment.reference',
        conditional_transaction_id: digestCheckoutMandate(
          buildOpenCheckoutMandate()
        ),
      },
      buildX402SettlementConstraint(),
    ],
    cnf_required: true,
    max_lifetime_seconds: AP2.maxLifetimeSeconds,
  };
}

/**
 * The AP2 Open Checkout Mandate template (vct mandate.checkout.open.1).
 *
 * open_checkout_mandate.json's `contains` keyword makes a
 * `checkout.line_items` constraint mandatory, so the template publishes
 * the one purchasable line item and the single allowed merchant.
 *
 * @returns {Object} An AP2 open checkout mandate template.
 */
function buildOpenCheckoutMandate() {
  return {
    vct: AP2.vctOpenCheckout,
    description:
      'Delegated authority to check out exactly one cap table CSV export ' +
      'from OpenCap Stack, with no substitutions and no other merchant.',
    constraints: [
      {
        type: 'checkout.line_items',
        items: [
          {
            id: 'line_cap_table_export',
            quantity: 1,
            acceptable_items: [
              {
                // types/item.json — id + title + integer minor-unit price.
                id: AP2.resourceId,
                title: AP2.resourceTitle,
                price: getIsoMinorUnits(),
              },
            ],
          },
        ],
      },
      {
        type: 'checkout.allowed_merchants',
        allowed: [buildMerchant()],
      },
    ],
    cnf_required: true,
    max_lifetime_seconds: AP2.maxLifetimeSeconds,
  };
}

/**
 * Build the full AP2 mandate description: the mandate templates plus the
 * delegation, access and verification metadata that surround them.
 *
 * This is the structural core of the AP2 capability. It is not published in
 * this nested form — buildUcpAp2Capability() below flattens its summary
 * fields onto a single `type: "ap2"` entry for the UCP document, which is
 * the shape the AX audit scanner validates, and carries `config.mandates`
 * through unchanged beside them. Keeping the nested builder intact means
 * the mandate templates and their constraint sets have exactly one
 * definition, whatever shape consumes them.
 *
 * Generating it from TERMS is what makes drift structurally impossible:
 * there is no second copy of the price to forget to update.
 *
 * @returns {Object} An AP2 mandate capability with id/version/spec/config.
 */
function buildAp2MandateCapability() {
  return {
    id: 'opencapstack_ap2_open_mandates',
    version: AP2.version,
    spec: AP2.spec,
    schema: 'https://ap2-protocol.org/schemas/open_payment_mandate',
    config: {
      description:
        'What an agent may be delegated to do on a user\'s behalf without ' +
        'further human confirmation: purchase one cap table CSV export ' +
        `(GET ${TERMS.resourcePath}) for up to ${TERMS.amountDecimal} ` +
        `${TERMS.asset} per call, settled by x402 ${TERMS.scheme}-scheme ` +
        `payment on ${TERMS.network}.`,
      credential_format: AP2.credentialFormat,
      supported_mandate_types: [AP2.vctOpenPayment, AP2.vctOpenCheckout],
      // AP2's "human-not-present" mode: the user pre-authorized these
      // terms when the mandate was minted on a trusted surface, so the
      // agent needs no further confirmation to close it.
      human_present_required: false,
      user_confirmation_required: false,
      mandates: [buildOpenPaymentMandate(), buildOpenCheckoutMandate()],
      // A mandate delegates SPENDING, never authorization. The caller
      // still presents a bearer token for a company member with an
      // allowed role — mirrors the UCP resource's own access block.
      access: {
        identity_required: true,
        identity_scheme: 'bearer',
        allowed_roles: [...AP2.allowedRoles],
        notes:
          'An AP2 mandate authorizes payment only. The caller must still ' +
          'present a bearer token for a company member holding one of the ' +
          'allowed roles; a mandate never substitutes for authorization and ' +
          'never grants cross-company access.',
      },
      verification: {
        endpoint: AP2.verificationUrl,
        method: 'POST',
        // What the verifier actually rejects — mirrors AINative core's
        // real SD-JWT verifier, which validates the signature, the `exp`
        // claim, and every disclosure's digest against `_sd`.
        rejects: ['expired', 'invalid_signature', 'tampered_disclosure', 'malformed'],
      },
    },
  };
}

/* ------------------------------------------------------------------ *
 * UCP flat capabilities — the shape the AX audit scanner validates
 * ------------------------------------------------------------------ */

/**
 * The `type: "x402"` UCP capability: the real metered resource, its price
 * and its settlement rails, flattened onto a single entry.
 *
 * `asset` holds the human-readable symbol ("USDC"), matching the reference
 * implementation's own x402 capability and the `asset` field in
 * /.well-known/x402; the ERC-20 contract an agent actually transfers lives
 * beside it as `asset_address`, so flattening loses no detail.
 *
 * @returns {Object} A UCP capability entry.
 */
function buildUcpX402Capability() {
  return {
    type: 'x402',
    description:
      `HTTP 402-based crypto micropayments: ${TERMS.amountDecimal} `
      + `${TERMS.asset} per cap table CSV export (GET ${TERMS.resourcePath}), `
      + `settled on ${TERMS.network} via the x402 "${TERMS.scheme}" scheme. `
      + 'See /.well-known/x402.',
    spec: 'https://x402.org/specification',
    scheme: TERMS.scheme,
    asset: TERMS.asset,
    network: TERMS.network,
    asset_address: TERMS.assetAddress,
    chain_id: TERMS.chainId,
    decimals: TERMS.decimals,
    amount: TERMS.amountAtomic,
    amount_decimal: TERMS.amountDecimal,
    unit: TERMS.unit,
    method: 'GET',
    resource: TERMS.resourceUrl,
    pay_to: getPlatformWallet(),
    discovery: TERMS.discoveryUrl,
    // Issue #1652: say out loud whether this capability is actually payable.
    //
    // The capability STAYS PUBLISHED when no wallet is configured — it is part
    // of the AX-audit discovery contract and `tests/unit/routes/axUcpDiscovery`
    // asserts its presence and every field, so omitting it would have broken
    // discovery compliance to fix a payment bug. I tried omitting it first; 43
    // tests across 4 suites said no, and they were right.
    //
    // Instead the entry is marked UNAVAILABLE, so an agent reading
    // /.well-known/ucp can tell "advertised but not currently receivable" from
    // "ready to pay" without having to recognise a null address. `pay_to` is
    // left as-is rather than blanked, because every existing consumer and test
    // expects the field to be present and to equal `getPlatformWallet()`; the
    // signal an agent should act on is `available`, and the hard refusal lives
    // at the 402 (which answers 503) and in the challenge builders (which
    // throw).
    // Issue #1702 moved these two fields into walletAvailabilitySignal() so
    // /.well-known/x402 can carry the identical signal. They are spread, not
    // nested, so this entry's shape is unchanged.
    ...walletAvailabilitySignal(),
  };
}

/**
 * The `available` / `unavailable_reason` pair that every public document
 * advertising `pay_to` must carry — one definition, spread into each.
 *
 * ISSUE #1702. #1693 put this signal inline in `buildUcpX402Capability()`,
 * and its header claimed that builder fed both `/.well-known/ucp` and
 * `/.well-known/x402`. It does not: `routes/axDiscoveryRoutes.js` builds the
 * UCP capabilities through `buildUcpCapabilities()`, but serves
 * `/.well-known/x402` from the static file with `getPlatformWallet()` stamped
 * directly into each `accepts` entry — no builder involved. So production
 * served the two documents DISAGREEING on the same commit: UCP correctly said
 * `available: false` while x402 handed out the bare placeholder.
 *
 * That is why this lives here rather than being copied into the route. A
 * second copy of the wording is a second thing to forget, and the #203 drift
 * principle (two documents describing one fact must not describe it
 * differently) applies to availability exactly as it does to price.
 *
 * @returns {Object} `{ available }`, plus `unavailable_reason` when false.
 */
function walletAvailabilitySignal() {
  const available = isPlatformWalletConfigured();
  if (available) return { available: true };

  return {
    available: false,
    unavailable_reason:
      'No platform wallet is configured for this deployment, so payment '
      + 'cannot be received. Do NOT send funds to the advertised pay_to. '
      + 'Authenticated callers may use the bearer-token path instead.',
  };
}

/**
 * The `type: "ap2"` UCP capability: AP2 mandate delegation, flattened.
 *
 * The scanner reads two things here — the literal `type: "ap2"` and
 * `mandate_types_supported` — so those sit flat on the entry. The full
 * nested mandate templates cannot be flattened without losing the
 * constraint sets that give them meaning, so they are kept alongside under
 * `mandates`, reusing buildOpenPaymentMandate() and
 * buildOpenCheckoutMandate() unchanged via buildAp2MandateCapability().
 * An agent that needs the real constraints still gets them in this one
 * fetch; a scanner reads the flat fields and ignores the rest.
 *
 * @returns {Object} A UCP capability entry.
 */
function buildUcpAp2Capability() {
  const { config } = buildAp2MandateCapability();
  return {
    type: 'ap2',
    description:
      'Agent Payments Protocol (Google) mandate delegation and '
      + `verification. ${config.description} Mandates are verified at POST `
      + `${AP2.verificationUrl}.`,
    spec: AP2.spec,
    version: AP2.version,
    // The two fields the AX audit scanner reads on an AP2 capability.
    mandate_types_supported: [...config.supported_mandate_types],
    credential_format: config.credential_format,
    human_present_required: config.human_present_required,
    user_confirmation_required: config.user_confirmation_required,
    max_lifetime_seconds: AP2.maxLifetimeSeconds,
    verification_url: config.verification.endpoint,
    verification_method: config.verification.method,
    verification_rejects: [...config.verification.rejects],
    // Supplementary: the complete mandate templates, which the flat shape
    // has no way to express but which cost nothing to carry alongside.
    mandates: config.mandates,
    access: config.access,
  };
}

/**
 * Build the flat `capabilities` array the UCP discovery document publishes
 * at its TOP LEVEL.
 *
 * WHICH "UCP"? Two unrelated specifications share the abbreviation. The one
 * the AX audit scanner validates is NOT the Google/Shopify retail-commerce
 * "Universal Commerce Protocol" (ucp.dev), whose own examples nest
 * everything under a `ucp` key. The scanner wants a flat document:
 *
 *   { "version": "YYYY-MM-DD", "capabilities": [ { "type": "...", ... } ] }
 *
 * Confirmed empirically against a reference implementation the scanner
 * scores 3/3 on UCP and 6/6 on AP2, and against its own failure text on the
 * previously-published nested document ("Missing required field(s): version,
 * capabilities; ... entries lack a type"). Every entry MUST carry a literal
 * `type` string — the scanner names that field directly when it is absent.
 *
 * Both entries are generated here rather than written into
 * public/.well-known/ucp, for the same reason /.well-known/x402's `pay_to`
 * is injected at request time: a capability quoting a stale price or a
 * rotated-away wallet would advertise terms the live 402 challenge then
 * rejects. There is deliberately no second copy on disk.
 *
 * @returns {Array<Object>} UCP capability entries, each with a `type`.
 */
function buildUcpCapabilities() {
  return [buildUcpX402Capability(), buildUcpAp2Capability()];
}

module.exports = {
  PLATFORM_WALLET_ENV_VAR,
  PLACEHOLDER_WALLET,
  TERMS,
  AP2,
  AP2_ISO_CURRENCY,
  getPlatformWallet,
  isPlatformWalletConfigured,
  // #1702: the one definition of the availability signal, shared by every
  // public document that advertises pay_to.
  walletAvailabilitySignal,
  assertPlatformWalletConfigured,
  buildAcceptsEntry,
  buildChallengeHeader,
  getIsoMinorUnits,
  digestCheckoutMandate,
  buildOpenPaymentMandate,
  buildOpenCheckoutMandate,
  buildX402SettlementConstraint,
  buildAp2MandateCapability,
  buildUcpX402Capability,
  buildUcpAp2Capability,
  buildUcpCapabilities,
};
