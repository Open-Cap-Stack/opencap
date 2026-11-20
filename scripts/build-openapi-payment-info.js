#!/usr/bin/env node
/**
 * Build public/openapi.json with MPP payment-discovery annotations.
 *
 * Issue #205 (Open-Cap-Stack/opencap). The AX audit found /openapi.json
 * "carries no valid x-payment-info annotation on any operation -- no MPP
 * discovery support". This script is the generator that fixes it, and the
 * reason the annotation can never drift from the live 402 challenge: every
 * price, network and asset value is read from config/x402.js, the same
 * module middleware/x402PaymentMiddleware.js uses to build the real 402.
 *
 * MPP (Machine Payments Protocol) is the OpenAPI-extension payment-discovery
 * protocol co-authored by Stripe and Tempo:
 *   https://mpp.dev/extensions/discovery
 *   https://paymentauth.org/draft-payment-discovery-01.txt
 *
 * Usage:
 *   node scripts/build-openapi-payment-info.js          # write the file
 *   node scripts/build-openapi-payment-info.js --check   # CI drift check
 *
 * --check exits non-zero if the committed file differs from what this script
 * would generate, so a stale spec fails the build instead of shipping.
 */

const fs = require('fs');
const path = require('path');

const x402Config = require('../config/x402');

const OUTPUT_PATH = path.join(__dirname, '../public/openapi.json');
const API_SERVER = 'https://api.opencapstack.com';
// MPP's `realm` is the bare host, not a URL — derived from API_SERVER so the
// two can never name different hosts.
const API_REALM = new URL(API_SERVER).host;

const { TERMS } = x402Config;

/**
 * Build the MPP `x-payment-info` extension for the metered operation.
 *
 * Shape notes — read before editing, this was arrived at empirically.
 *
 * An earlier revision nested the settlement detail under an `x402`
 * sub-object and put the token CONTRACT ADDRESS in `currency`, reasoning
 * from the prose that MPP's `currency` is "ISO 4217 code (fiat) or token
 * contract address (blockchain)" and that MPP models no network or wallet
 * fields. The AX audit scanner scored that 0/3: "openapi.json served but
 * carries no valid x-payment-info annotation on any operation". A reference
 * implementation the same scanner scores 3/3 publishes offers with
 * `network` and `pay_to` as BARE TOP-LEVEL keys, the plain token SYMBOL in
 * `currency`, and a top-level `realm` sibling to `offers`. That is the
 * shape below.
 *
 *  - Multi-offer form (`offers: [...]`) because the normative draft says
 *    "Servers publishing new discovery documents SHOULD use the multi-offer
 *    form", even though we currently publish exactly one offer.
 *  - `intent: "charge"` — a per-request charge, not a `session`
 *    (pay-as-you-go) relationship. Agents must not read this as a
 *    subscription.
 *  - `amount` is a STRING in the smallest denomination, per spec. 1000000 ==
 *    1.00 USDC at 6 decimals.
 *  - `currency` is the plain token symbol, "USDC". The ERC-20 contract an
 *    agent actually transfers is NOT discarded — it moves to
 *    `asset_address`, so flattening costs no detail.
 *  - `method: "x402"` names the settlement protocol. MPP's own examples use
 *    `tempo` and `stripe`; the field is an open identifier and x402 is what
 *    we actually implement.
 *  - `network`, `pay_to` and the remaining x402 settlement fields sit FLAT
 *    on the offer, matching the reference implementation and the field
 *    names in public/.well-known/x402 and the live 402 body.
 *  - `pay_to` IS published now, read from getPlatformWallet() at generation
 *    time rather than written as a literal. The committed artifact is
 *    generated with the env var unset, so it carries the obviously-fake
 *    placeholder; `npm run check:openapi` turns a rotated wallet into a
 *    loud CI failure rather than a silently stale payee. `discovery` still
 *    points at the never-cached document agents should prefer.
 *  - `realm` names the API host, as the reference implementation does.
 *
 * @returns {Object} the x-payment-info extension value.
 */
function buildPaymentInfo() {
  return {
    offers: [
      {
        intent: 'charge',
        method: 'x402',
        amount: TERMS.amountAtomic,
        currency: TERMS.asset,
        network: TERMS.network,
        pay_to: x402Config.getPlatformWallet(),
        description:
          `${TERMS.amountDecimal} ${TERMS.asset} per cap table CSV export, `
          + `settled on ${TERMS.network} via the x402 "${TERMS.scheme}" scheme.`,
        scheme: TERMS.scheme,
        asset_address: TERMS.assetAddress,
        chain_id: TERMS.chainId,
        decimals: TERMS.decimals,
        amount_decimal: TERMS.amountDecimal,
        unit: TERMS.unit,
        resource: TERMS.resourceUrl,
        discovery: TERMS.discoveryUrl,
      },
    ],
    realm: API_REALM,
  };
}

/** The one metered operation, annotated for MPP. */
function buildMeteredOperation() {
  return {
    operationId: 'exportCapTableCsv',
    summary: 'Export the full cap table as CSV',
    description:
      'Returns the complete cap table for the authenticated company as a '
      + 'single CSV document: every stakeholder with share class, share count, '
      + 'security type, and ownership percentage of fully diluted shares.\n\n'
      + 'This is a metered resource. An anonymous request receives 402 Payment '
      + 'Required with a `WWW-Authenticate: Payment ...` challenge describing '
      + 'the price, network and asset (see the `x-payment-info` extension and '
      + 'https://api.opencapstack.com/.well-known/x402).\n\n'
      + 'Payment is not authentication. Payment authorizes the metered call '
      + 'only — the caller must still present a bearer token for a company '
      + 'member holding an allowed role (super_admin, admin, founder or '
      + 'accountant). Paying never grants a role and never widens company '
      + 'scope, so a paid request without a valid credential still receives '
      + '401, and one with an insufficient role still receives 403.',
    tags: ['Exports'],
    security: [{ bearerAuth: [] }],
    'x-payment-info': buildPaymentInfo(),
    responses: {
      200: {
        description: 'The cap table as a CSV document.',
        content: {
          'text/csv': {
            schema: { type: 'string' },
            example:
              'stakeholder,share_class,shares,security_type,ownership_pct\n'
              + 'Jane Founder,Common,4000000,common_stock,40.00\n',
          },
        },
      },
      402: {
        description:
          'Payment Required. Returned for a request carrying no credential '
          + 'of any kind. The `WWW-Authenticate` response header holds the '
          + 'x402 challenge; the body repeats it as a machine-readable '
          + '`accepts` array.',
        headers: {
          'WWW-Authenticate': {
            description:
              'The x402 challenge, e.g. `Payment scheme="exact", '
              + 'network="base", asset="USDC", amount="1000000", pay_to="0x..."`.',
            schema: { type: 'string' },
          },
        },
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/PaymentRequiredError' },
          },
        },
      },
      401: {
        description:
          'Unauthorized. A credential was presented but is missing, '
          + 'malformed or expired. Never returned as a 402 — payment does '
          + 'not substitute for authentication.',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      403: {
        description:
          'Forbidden. The authenticated user is valid but does not hold an '
          + 'allowed role for this company, or is scoped to another company.',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      501: {
        description:
          'Not Implemented. The request presented an `X-Payment` proof, but '
          + 'payment verification is not yet wired to settlement, so the '
          + 'resource is deliberately not served rather than served against '
          + 'an unverifiable payment.',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
    },
  };
}

/**
 * Build the whole OpenAPI document.
 *
 * Intentionally narrow: this document exists for agent and payment
 * discovery, so it describes the metered resource plus the unauthenticated
 * health check, not all 30+ internal controllers. The full internal surface
 * lives in docs/swagger/openapi-spec.json and is served behind /api-docs.
 *
 * @returns {Object} an OpenAPI 3.0 document.
 */
function buildDocument() {
  return {
    openapi: '3.0.3',
    info: {
      title: 'OpenCap Stack API',
      version: '1.0.0',
      description:
        'Cap table management for startups: stakeholders, share classes, '
        + 'SAFEs, equity grants, 409A valuations, dilution and waterfall '
        + 'modeling.\n\nThis document is the public, agent-facing surface. It '
        + 'carries Machine Payments Protocol (MPP) annotations so an agent can '
        + 'discover priced endpoints before calling them — see the '
        + '`x-service-info` root extension and `x-payment-info` on each paid '
        + 'operation (https://mpp.dev/extensions/discovery).',
      contact: {
        name: 'OpenCap Stack Support',
        email: 'support@opencapstack.com',
        url: 'https://opencapstack.com/developers',
      },
      termsOfService: 'https://opencapstack.com/terms',
    },
    // MPP root-level service metadata, so registries can categorize the
    // service and find its human and LLM documentation.
    'x-service-info': {
      categories: ['finance', 'cap-table', 'equity', 'fintech'],
      docs: {
        homepage: 'https://opencapstack.com',
        apiReference: 'https://opencapstack.com/developers',
        llms: 'https://opencapstack.com/llms.txt',
      },
    },
    servers: [
      { url: API_SERVER, description: 'Production' },
    ],
    tags: [
      { name: 'Exports', description: 'Cap table and report exports.' },
      { name: 'System', description: 'Health and service metadata.' },
    ],
    paths: {
      [TERMS.resourcePath]: { get: buildMeteredOperation() },
      '/api/v1/health': {
        get: {
          operationId: 'getHealth',
          summary: 'Service health check',
          description: 'Unauthenticated liveness probe.',
          tags: ['System'],
          security: [],
          responses: {
            200: {
              description: 'The service is healthy.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      status: { type: 'string', example: 'ok' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description:
            'A JWT for a company member. Required on every metered call in '
            + 'addition to payment — payment alone never authorizes access.',
        },
      },
      schemas: {
        Error: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                status: { type: 'integer' },
              },
              required: ['code', 'message', 'status'],
            },
          },
          required: ['error'],
        },
        PaymentRequiredError: {
          type: 'object',
          description:
            'The x402 402 body. Mirrors the challenge in the '
            + '`WWW-Authenticate` header and the document at '
            + '/.well-known/x402.',
          properties: {
            x402_version: { type: 'integer', example: 1 },
            accepts: {
              type: 'array',
              items: { $ref: '#/components/schemas/X402Accepts' },
            },
            discovery: {
              type: 'string',
              format: 'uri',
              example: TERMS.discoveryUrl,
            },
            error: {
              type: 'object',
              properties: {
                code: { type: 'string', example: 'PAYMENT_REQUIRED' },
                message: { type: 'string' },
                status: { type: 'integer', example: 402 },
              },
            },
          },
        },
        X402Accepts: {
          type: 'object',
          description: 'One x402 payment option (https://x402.org/specification).',
          properties: {
            scheme: { type: 'string', example: TERMS.scheme },
            network: { type: 'string', example: TERMS.network },
            asset: { type: 'string', example: TERMS.asset },
            pay_to: {
              type: 'string',
              description:
                'The receiving wallet, resolved at request time from '
                + 'configuration. Read it from the live 402 or '
                + '/.well-known/x402 — never from a cached spec.',
            },
            resource: {
              type: 'string',
              format: 'uri',
              example: TERMS.resourceUrl,
            },
            max_amount_required: {
              type: 'string',
              description: 'Price in the asset\'s smallest denomination.',
              example: TERMS.amountAtomic,
            },
            description: { type: 'string' },
            mime_type: { type: 'string', example: 'text/csv' },
            extra: {
              type: 'object',
              properties: {
                asset_address: { type: 'string', example: TERMS.assetAddress },
                chain_id: { type: 'integer', example: TERMS.chainId },
                decimals: { type: 'integer', example: TERMS.decimals },
                amount_decimal: { type: 'string', example: TERMS.amountDecimal },
                unit: { type: 'string', example: TERMS.unit },
              },
            },
          },
        },
      },
    },
  };
}

function serialize() {
  return `${JSON.stringify(buildDocument(), null, 2)}\n`;
}

function main() {
  const generated = serialize();
  const check = process.argv.includes('--check');

  if (check) {
    const onDisk = fs.existsSync(OUTPUT_PATH)
      ? fs.readFileSync(OUTPUT_PATH, 'utf8')
      : null;
    if (onDisk !== generated) {
      process.stderr.write(
        'public/openapi.json is out of date with config/x402.js.\n'
          + 'Run: node scripts/build-openapi-payment-info.js\n'
      );
      process.exit(1);
    }
    process.stdout.write('public/openapi.json is up to date.\n');
    return;
  }

  fs.writeFileSync(OUTPUT_PATH, generated);
  process.stdout.write(`Wrote ${OUTPUT_PATH}\n`);
}

if (require.main === module) {
  main();
}

module.exports = {
  buildDocument,
  buildPaymentInfo,
  buildMeteredOperation,
  serialize,
  main,
  OUTPUT_PATH,
};
