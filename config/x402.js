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

module.exports = {
  PLATFORM_WALLET_ENV_VAR,
  PLACEHOLDER_WALLET,
  TERMS,
  getPlatformWallet,
  isPlatformWalletConfigured,
  buildAcceptsEntry,
  buildChallengeHeader,
};
