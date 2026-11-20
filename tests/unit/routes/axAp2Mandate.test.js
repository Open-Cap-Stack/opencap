/**
 * AP2 (Agent Payments Protocol) Mandate Capability Tests — issue #202
 *
 * Verifies GET /.well-known/ucp advertises an AP2 mandate capability
 * declaring what an agent may be delegated to do on a user's behalf
 * WITHOUT further human confirmation: buy one cap-table CSV export for
 * up to $1.00, settled over x402 on Base.
 *
 * SPEC SOURCE (authoritative, not invented):
 *   google-agentic-commerce/AP2, code/sdk/schemas/ap2/
 *     - open_payment_mandate.json   -> vct "mandate.payment.open.1"
 *     - open_checkout_mandate.json  -> vct "mandate.checkout.open.1"
 *     - types/amount.json, types/merchant.json, types/item.json
 *   and docs/ap2/{agent_authorization,payment_mandate}.md.
 *
 * An "open" mandate is precisely AP2's term for a mandate whose terms
 * are pre-authorized by the user and later closed by the agent without
 * returning to the human — exactly the delegation #202 asks us to
 * advertise. The capability therefore publishes OPEN mandate templates,
 * not closed Payment/Cart Mandates (those are per-transaction artifacts
 * an agent mints, and cannot live in a static discovery document).
 *
 * WHERE IT LIVES: the AP2 capability is a single entry in the UCP
 * document's FLAT top-level `capabilities` array, identified by
 * `type: "ap2"` — not a nested `ucp.capabilities['org.ap2.mandates']`
 * registry. This is what the AX audit scanner actually validates; see the
 * long note at the top of axUcpDiscovery.test.js for the empirical
 * evidence. The scanner reads two fields on the entry — the literal
 * `type` and `mandate_types_supported` — so those are flat, and the full
 * nested mandate templates (which cannot be flattened without losing the
 * constraint sets that give them meaning) are carried beside them under
 * `mandates`. Every mandate-content assertion below therefore still
 * applies, reached through `capability.mandates` rather than
 * `capability.config.mandates`.
 *
 * The resource/price/network values asserted here MUST equal
 * config/x402.js's canonical TERMS — the drift-guard block below reads
 * that module and the sibling /.well-known/x402 document directly, and
 * fails if any of the three ever disagree. Treat a failure there as a
 * drift regression, not a stale test: config/x402.js is the single
 * source of truth, and the UCP document is generated from it.
 */

const request = require('supertest');
const express = require('express');
const fs = require('fs');
const path = require('path');

// Canonical commerce terms for the cluster (#201 x402, #202 AP2,
// #203 UCP, #204 ACP, #205 MPP). Duplicated deliberately, exactly as
// axUcpDiscovery.test.js and axX402Discovery.test.js do, so each
// document's suite fails independently on drift rather than sharing a
// fixture that could be edited once to silence all three.
const CANONICAL = {
  resourcePath: '/api/v1/exports/cap-table',
  resourceMethod: 'GET',
  resourceUrl: 'https://api.opencapstack.com/api/v1/exports/cap-table',
  priceDecimal: '1.00',
  priceAtomic: '1000000', // 1.00 USDC at 6 decimals
  currency: 'USDC',
  network: 'base',
  chainId: 8453,
  assetAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC on Base
  scheme: 'exact',
  // AP2's payment.amount_range constraint is ISO-4217-only (Alpha-3 code,
  // integer minor units), and USDC is not an ISO-4217 currency. The
  // mandate therefore caps spend in USD cents — the 1:1 USD reference
  // value of the USDC price — and carries the on-chain truth in the
  // namespaced settlement constraint below.
  isoCurrency: 'USD',
  isoMinorUnits: 100, // $1.00 in cents
};

// AP2 vct (Verifiable Credential Type) values, per the published schemas.
const VCT_OPEN_PAYMENT = 'mandate.payment.open.1';
const VCT_OPEN_CHECKOUT = 'mandate.checkout.open.1';

const WELL_KNOWN_DIR = path.join(__dirname, '../../../public/.well-known');

describe('AP2 mandate capability in /.well-known/ucp (#202)', () => {
  let app;
  let response;
  let profile;
  let capability;
  // The flat entry carries the mandate detail directly, so `config` is an
  // alias kept so the content assertions below read unchanged.
  let config;

  beforeAll(async () => {
    app = express();
    app.use('/', require('../../../routes/axDiscoveryRoutes'));
    response = await request(app).get('/.well-known/ucp');
    profile = JSON.parse(response.text);
    capability = profile.capabilities.find((c) => c.type === 'ap2');
    config = capability;
  });

  describe('capability registration', () => {
    it('serves the UCP document successfully', () => {
      expect(response.status).toBe(200);
    });

    it('advertises the AP2 capability as a flat entry with type "ap2"', () => {
      // The scanner's pass text against a reference implementation: 'UCP
      // discovery profile advertises an AP2 capability (type: "ap2")'. Its
      // failure text against the previous nested registry: "UCP discovery
      // profile found but does not advertise an AP2 mandate capability".
      expect(Array.isArray(profile.capabilities)).toBe(true);
      expect(capability).toEqual(expect.any(Object));
      expect(capability.type).toBe('ap2');
    });

    it('is the only ap2 entry, so none shadows another', () => {
      expect(
        profile.capabilities.filter((c) => c.type === 'ap2')
      ).toHaveLength(1);
    });

    it('carries a version and a spec link', () => {
      expect(capability.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(capability.spec).toMatch(/^https:\/\//);
    });

    it('points its spec at the real AP2 protocol specification', () => {
      expect(capability.spec).toMatch(/ap2-protocol\.org/);
    });

    it('declares the AP2 credential format it issues and accepts', () => {
      // AP2 mandates are SD-JWT Verifiable Credentials
      // (docs/ap2/agent_authorization.md, "Mandate Content for SD-JWTs").
      expect(config.credential_format).toBe('sd-jwt-vc');
    });

    it('names the supported AP2 mandate types by vct, on a flat field', () => {
      // `mandate_types_supported` is the second field the scanner reads:
      // "AP2 capability declares N supported mandate type(s)".
      expect(config.mandate_types_supported).toEqual(
        expect.arrayContaining([VCT_OPEN_PAYMENT, VCT_OPEN_CHECKOUT])
      );
    });
  });

  describe('delegated-authority declaration (human-not-present)', () => {
    it('declares that a conforming mandate needs no further human confirmation', () => {
      expect(config.human_present_required).toBe(false);
      expect(config.user_confirmation_required).toBe(false);
    });

    it('explains in human-readable prose what is being delegated', () => {
      expect(config.description).toEqual(expect.any(String));
      expect(config.description.length).toBeGreaterThan(40);
    });

    it('publishes at least one open mandate template', () => {
      expect(config.mandates).toEqual(expect.any(Array));
      expect(config.mandates.length).toBeGreaterThan(0);
    });

    it('summarizes flat exactly the mandate templates it carries', () => {
      // A flat summary that disagreed with the templates would advertise a
      // mandate type the document cannot actually describe.
      expect(config.mandate_types_supported.slice().sort()).toEqual(
        config.mandates.map((m) => m.vct).sort()
      );
    });
  });

  describe('open payment mandate template (AP2 open_payment_mandate.json)', () => {
    let mandate;

    beforeAll(() => {
      mandate = config.mandates.find((m) => m.vct === VCT_OPEN_PAYMENT);
    });

    it('is published', () => {
      expect(mandate).toEqual(expect.any(Object));
    });

    it('declares the spec-mandated vct constant', () => {
      expect(mandate.vct).toBe(VCT_OPEN_PAYMENT);
    });

    it('names the payee as an AP2 Merchant object (id + name required)', () => {
      expect(mandate.payee.id).toEqual(expect.any(String));
      expect(mandate.payee.name).toBe('OpenCap Stack');
      expect(mandate.payee.website).toMatch(/^https:\/\//);
    });

    it('states payment_amount as an AP2 Amount object in ISO-4217 minor units', () => {
      // types/amount.json: integer minor units + ISO-4217 Alpha-3 code.
      expect(mandate.payment_amount.amount).toBe(CANONICAL.isoMinorUnits);
      expect(mandate.payment_amount.currency).toBe(CANONICAL.isoCurrency);
      expect(Number.isInteger(mandate.payment_amount.amount)).toBe(true);
      expect(mandate.payment_amount.currency).toMatch(/^[A-Z]{3}$/);
    });

    it('carries a constraints array, as the open mandate schema requires', () => {
      expect(mandate.constraints).toEqual(expect.any(Array));
      expect(mandate.constraints.length).toBeGreaterThan(0);
    });

    it('every constraint carries the spec-required "type" discriminator', () => {
      mandate.constraints.forEach((constraint) => {
        expect(constraint.type).toEqual(expect.any(String));
      });
    });

    it('caps spend with a payment.amount_range constraint', () => {
      const range = mandate.constraints.find(
        (c) => c.type === 'payment.amount_range'
      );
      expect(range).toEqual(expect.any(Object));
      // amount_range schema: required type + currency + max; max is an
      // integer in the currency's minor unit.
      expect(range.currency).toBe(CANONICAL.isoCurrency);
      expect(range.max).toBe(CANONICAL.isoMinorUnits);
      expect(Number.isInteger(range.max)).toBe(true);
    });

    it("the amount_range currency matches the mandate's payment_amount currency", () => {
      // payment_mandate.md: "The `currency` property of the Payment
      // Mandate MUST match the `currency` property of this constraint."
      const range = mandate.constraints.find(
        (c) => c.type === 'payment.amount_range'
      );
      expect(range.currency).toBe(mandate.payment_amount.currency);
    });

    it("the payment_amount is within the constraint's own range", () => {
      const range = mandate.constraints.find(
        (c) => c.type === 'payment.amount_range'
      );
      expect(mandate.payment_amount.amount).toBeLessThanOrEqual(range.max);
      if (range.min !== undefined) {
        expect(mandate.payment_amount.amount).toBeGreaterThanOrEqual(range.min);
      }
    });

    it('restricts the payee with a payment.allowed_payees constraint', () => {
      const payees = mandate.constraints.find(
        (c) => c.type === 'payment.allowed_payees'
      );
      expect(payees).toEqual(expect.any(Object));
      expect(payees.allowed).toEqual(expect.any(Array));
      expect(payees.allowed.length).toBeGreaterThan(0);
      payees.allowed.forEach((merchant) => {
        expect(merchant.id).toEqual(expect.any(String));
        expect(merchant.name).toEqual(expect.any(String));
      });
    });

    it('lists this merchant among its own allowed payees', () => {
      const payees = mandate.constraints.find(
        (c) => c.type === 'payment.allowed_payees'
      );
      expect(payees.allowed.map((m) => m.id)).toContain(mandate.payee.id);
    });

    it('bounds reuse with a payment.agent_recurrence constraint', () => {
      const recurrence = mandate.constraints.find(
        (c) => c.type === 'payment.agent_recurrence'
      );
      expect(recurrence).toEqual(expect.any(Object));
      // Enum is closed by the schema.
      expect([
        'ON_DEMAND',
        'DAILY',
        'WEEKLY',
        'BIWEEKLY',
        'MONTHLY',
        'QUARTERLY',
        'ANNUALLY',
      ]).toContain(recurrence.frequency);
    });

    it('caps cumulative spend with a payment.budget constraint', () => {
      // The schema requires a budget whenever agent_recurrence is used:
      // "the maximum total amount that can be spent when using the
      // payment.agent_recurrence constraint."
      const budget = mandate.constraints.find(
        (c) => c.type === 'payment.budget'
      );
      expect(budget).toEqual(expect.any(Object));
      expect(budget.currency).toBe(CANONICAL.isoCurrency);
      expect(budget.max).toEqual(expect.any(Number));
      expect(budget.max).toBeGreaterThanOrEqual(
        mandate.payment_amount.amount
      );
    });

    it('carries the payment.reference constraint the schema makes mandatory', () => {
      // open_payment_mandate.json declares
      //   "contains": { "$ref": "#/$defs/payment_reference" }
      // so a conforming open payment mandate MUST bind itself to a
      // specific open checkout mandate. Without this an agent would hold
      // detached authority to pay, unbound from what it may buy.
      const ref = mandate.constraints.find(
        (c) => c.type === 'payment.reference'
      );
      expect(ref).toEqual(expect.any(Object));
      expect(ref.conditional_transaction_id).toEqual(expect.any(String));
      expect(ref.conditional_transaction_id.length).toBeGreaterThan(0);
    });

    it('its payment.reference digest is the real checkout mandate digest', () => {
      const {
        digestCheckoutMandate,
        buildOpenCheckoutMandate,
      } = require('../../../config/x402');
      const ref = mandate.constraints.find(
        (c) => c.type === 'payment.reference'
      );
      expect(ref.conditional_transaction_id).toBe(
        digestCheckoutMandate(buildOpenCheckoutMandate())
      );
    });

    it('the digest is base64url with no padding, per the SD-JWT convention', () => {
      const ref = mandate.constraints.find(
        (c) => c.type === 'payment.reference'
      );
      expect(ref.conditional_transaction_id).toMatch(/^[A-Za-z0-9_-]+$/);
      // sha-256 -> 32 bytes -> 43 base64url chars unpadded.
      expect(ref.conditional_transaction_id).toHaveLength(43);
    });

    it('declares a finite lifetime so a mandate cannot be delegated forever', () => {
      expect(mandate.max_lifetime_seconds).toEqual(expect.any(Number));
      expect(mandate.max_lifetime_seconds).toBeGreaterThan(0);
    });

    it('requires key binding (cnf), which the open mandate schema mandates', () => {
      // open_payment_mandate.json requires vct + constraints + cnf; cnf
      // holds the holder's proof-of-possession JWK, which only exists at
      // mandate-minting time, so the template declares the requirement.
      expect(mandate.cnf_required).toBe(true);
    });

    it('uses namespaced constraint types for anything outside the AP2 registry', () => {
      const AP2_REGISTERED = [
        'payment.agent_recurrence',
        'payment.allowed_payees',
        'payment.allowed_payment_instruments',
        'payment.allowed_pisps',
        'payment.amount_range',
        'payment.budget',
        'payment.execution_date',
        'payment.reference',
      ];
      mandate.constraints
        .filter((c) => !AP2_REGISTERED.includes(c.type))
        .forEach((c) => {
          // agent_authorization.md: "It is RECOMMENDED to use a
          // collision-resistant naming approach, for example via a rDNS
          // prefix controlled by the specifying entity".
          expect(c.type).toMatch(/^com\.opencapstack\./);
        });
    });
  });

  describe('open checkout mandate template (AP2 open_checkout_mandate.json)', () => {
    let mandate;

    beforeAll(() => {
      mandate = config.mandates.find((m) => m.vct === VCT_OPEN_CHECKOUT);
    });

    it('is published', () => {
      expect(mandate).toEqual(expect.any(Object));
    });

    it('requires key binding (cnf)', () => {
      expect(mandate.cnf_required).toBe(true);
    });

    it('contains a checkout.line_items constraint, as the schema requires', () => {
      // open_checkout_mandate.json: "contains": line_items — a conforming
      // document MUST carry at least one line_items constraint.
      const lineItems = mandate.constraints.find(
        (c) => c.type === 'checkout.line_items'
      );
      expect(lineItems).toEqual(expect.any(Object));
      expect(lineItems.items.length).toBeGreaterThan(0);
    });

    it('each line item requirement carries id, acceptable_items and quantity', () => {
      const lineItems = mandate.constraints.find(
        (c) => c.type === 'checkout.line_items'
      );
      lineItems.items.forEach((item) => {
        expect(item.id).toEqual(expect.any(String));
        expect(item.quantity).toEqual(expect.any(Number));
        expect(item.quantity).toBeGreaterThan(0);
        expect(item.acceptable_items).toEqual(expect.any(Array));
        expect(item.acceptable_items.length).toBeGreaterThan(0);
      });
    });

    it('its acceptable item is the cap-table export, priced in minor units', () => {
      const lineItems = mandate.constraints.find(
        (c) => c.type === 'checkout.line_items'
      );
      const [acceptable] = lineItems.items[0].acceptable_items;
      // types/item.json requires id + title + price (integer minor units).
      expect(acceptable.id).toEqual(expect.any(String));
      expect(acceptable.title).toEqual(expect.any(String));
      expect(acceptable.price).toBe(CANONICAL.isoMinorUnits);
      expect(Number.isInteger(acceptable.price)).toBe(true);
    });

    it('authorizes exactly one unit per delegated purchase', () => {
      const lineItems = mandate.constraints.find(
        (c) => c.type === 'checkout.line_items'
      );
      expect(lineItems.items[0].quantity).toBe(1);
    });

    it('restricts the merchant with a checkout.allowed_merchants constraint', () => {
      const merchants = mandate.constraints.find(
        (c) => c.type === 'checkout.allowed_merchants'
      );
      expect(merchants).toEqual(expect.any(Object));
      expect(merchants.allowed.length).toBeGreaterThan(0);
      merchants.allowed.forEach((merchant) => {
        expect(merchant.id).toEqual(expect.any(String));
        expect(merchant.name).toEqual(expect.any(String));
      });
    });
  });

  describe('settlement binding — the mandate must name the real x402 path', () => {
    let settlement;

    beforeAll(() => {
      const mandate = config.mandates.find((m) => m.vct === VCT_OPEN_PAYMENT);
      settlement = mandate.constraints.find(
        (c) => c.type === 'com.opencapstack.x402_settlement'
      );
    });

    it('carries a namespaced settlement constraint', () => {
      expect(settlement).toEqual(expect.any(Object));
    });

    it('names x402 exact-scheme settlement on Base', () => {
      expect(settlement.scheme).toBe(CANONICAL.scheme);
      expect(settlement.network).toBe(CANONICAL.network);
      expect(settlement.chain_id).toBe(CANONICAL.chainId);
    });

    it('names the real USDC contract and atomic amount actually transferred', () => {
      expect(settlement.asset).toBe(CANONICAL.assetAddress);
      expect(settlement.currency).toBe(CANONICAL.currency);
      expect(settlement.decimals).toBe(6);
      expect(settlement.max_amount_atomic).toBe(CANONICAL.priceAtomic);
    });

    it('points at the live x402 challenge document', () => {
      expect(settlement.discovery).toBe(
        'https://api.opencapstack.com/.well-known/x402'
      );
    });

    it('binds the mandate to the one metered resource', () => {
      expect(settlement.resource).toBe(CANONICAL.resourceUrl);
      expect(settlement.method).toBe(CANONICAL.resourceMethod);
    });

    it('states the ISO-to-USDC bridge explicitly rather than leaving it implied', () => {
      // AP2 amounts are ISO-4217; settlement is USDC. An agent must be
      // able to see that 100 USD cents == 1000000 USDC atomic units, or
      // it cannot reconcile the mandate cap against the 402 challenge.
      expect(settlement.iso_currency_equivalent).toBe(CANONICAL.isoCurrency);
      expect(settlement.iso_minor_units).toBe(CANONICAL.isoMinorUnits);
    });
  });

  describe('authorization is NOT delegated along with payment', () => {
    it('states that payment never substitutes for a bearer token', () => {
      expect(config.access.identity_required).toBe(true);
      expect(config.access.identity_scheme).toBe('bearer');
    });

    it('still limits the call to company members holding an allowed role', () => {
      expect(config.access.allowed_roles).toEqual(
        expect.arrayContaining(['super_admin', 'admin', 'founder', 'accountant'])
      );
    });

    it('spells out that a mandate grants no cross-company access', () => {
      expect(config.access.notes).toMatch(/cross-company/i);
    });
  });

  describe('mandate verification is reachable, not merely asserted', () => {
    it('advertises the endpoint that verifies a presented mandate', () => {
      expect(config.verification_url).toMatch(/^https:\/\//);
      expect(config.verification_method).toBe('POST');
    });

    it('declares the verification rules it actually enforces', () => {
      // Shape mirrors AINative core's real AP2 verifier
      // (core/src/backend/app/services/ap2_mandate_service.py): reject
      // expired, invalid-signature and tampered-disclosure mandates.
      expect(config.verification_rejects).toEqual(
        expect.arrayContaining([
          'expired',
          'invalid_signature',
          'tampered_disclosure',
        ])
      );
    });
  });

  describe('drift guard — AP2 mandate must agree with config/x402.js (#201)', () => {
    let terms;
    let settlement;
    let payMandate;

    beforeAll(() => {
      ({ TERMS: terms } = require('../../../config/x402'));
      payMandate = config.mandates.find((m) => m.vct === VCT_OPEN_PAYMENT);
      settlement = payMandate.constraints.find(
        (c) => c.type === 'com.opencapstack.x402_settlement'
      );
    });

    it('quotes the atomic price from the canonical terms', () => {
      expect(settlement.max_amount_atomic).toBe(terms.amountAtomic);
    });

    it('settles on the canonical network, chain and asset contract', () => {
      expect(settlement.network).toBe(terms.network);
      expect(settlement.chain_id).toBe(terms.chainId);
      expect(settlement.asset).toBe(terms.assetAddress);
      expect(settlement.currency).toBe(terms.asset);
      expect(settlement.decimals).toBe(terms.decimals);
    });

    it('uses the canonical x402 scheme', () => {
      expect(settlement.scheme).toBe(terms.scheme);
    });

    it('binds to the canonical resource URL and path', () => {
      expect(settlement.resource).toBe(terms.resourceUrl);
      expect(settlement.resource).toContain(terms.resourcePath);
    });

    it('points at the canonical x402 discovery document', () => {
      expect(settlement.discovery).toBe(terms.discoveryUrl);
    });

    it("the mandate's ISO cap equals the canonical decimal price", () => {
      // 1.00 USDC -> 100 USD cents. If the price ever changes in
      // config/x402.js, this fails until the mandate is regenerated.
      expect(payMandate.payment_amount.amount).toBe(
        Math.round(Number(terms.amountDecimal) * 100)
      );
    });

    it("the mandate's atomic cap equals the canonical decimal price", () => {
      expect(Number(settlement.max_amount_atomic)).toBe(
        Math.round(Number(terms.amountDecimal) * 10 ** terms.decimals)
      );
    });

    it('the checkout-mandate digest tracks the canonical price', () => {
      // The payment mandate's binding digest is computed over the checkout
      // mandate, which embeds the price. So a price change necessarily
      // changes this digest — the payment/checkout binding can never
      // survive a silent repricing.
      const {
        digestCheckoutMandate,
        buildOpenCheckoutMandate,
      } = require('../../../config/x402');
      const baseline = digestCheckoutMandate(buildOpenCheckoutMandate());
      const repriced = digestCheckoutMandate({
        ...buildOpenCheckoutMandate(),
        constraints: buildOpenCheckoutMandate().constraints.map((c) =>
          c.type === 'checkout.line_items'
            ? {
                ...c,
                items: c.items.map((i) => ({
                  ...i,
                  acceptable_items: i.acceptable_items.map((a) => ({
                    ...a,
                    price: a.price + 1,
                  })),
                })),
              }
            : c
        ),
      });
      expect(repriced).not.toBe(baseline);
      expect(
        payMandate.constraints.find((c) => c.type === 'payment.reference')
          .conditional_transaction_id
      ).toBe(baseline);
    });

    it('cannot be satisfied by paying less than the challenge demands', () => {
      // The mandate's cap must be >= what the 402 challenge requires, or
      // a conforming agent would be delegated an impossible purchase.
      const { buildAcceptsEntry } = require('../../../config/x402');
      const accepts = buildAcceptsEntry();
      expect(Number(settlement.max_amount_atomic)).toBeGreaterThanOrEqual(
        Number(accepts.max_amount_required)
      );
    });
  });

  describe('drift guard — AP2 mandate must agree with /.well-known/x402', () => {
    let x402Entry;
    let settlement;

    beforeAll(() => {
      [x402Entry] = JSON.parse(
        fs.readFileSync(path.join(WELL_KNOWN_DIR, 'x402'), 'utf8')
      ).accepts;
      settlement = config.mandates
        .find((m) => m.vct === VCT_OPEN_PAYMENT)
        .constraints.find((c) => c.type === 'com.opencapstack.x402_settlement');
    });

    it('both documents describe the same resource', () => {
      expect(settlement.resource).toBe(x402Entry.resource);
    });

    it('both documents quote the same atomic amount', () => {
      expect(settlement.max_amount_atomic).toBe(x402Entry.max_amount_required);
    });

    it('both documents name the same scheme, network and asset', () => {
      expect(settlement.scheme).toBe(x402Entry.scheme);
      expect(settlement.network).toBe(x402Entry.network);
      expect(settlement.currency).toBe(x402Entry.asset);
      expect(settlement.asset).toBe(x402Entry.extra.asset_address);
      expect(settlement.chain_id).toBe(x402Entry.extra.chain_id);
      expect(settlement.decimals).toBe(x402Entry.extra.decimals);
    });
  });

  describe('drift guard — AP2 mandate must agree with the UCP resource (#203)', () => {
    let resource;
    let settlement;
    let payMandate;

    beforeAll(() => {
      [resource] = profile.resources['com.opencapstack.api_resources'][0]
        .config.resources;
      payMandate = config.mandates.find((m) => m.vct === VCT_OPEN_PAYMENT);
      settlement = payMandate.constraints.find(
        (c) => c.type === 'com.opencapstack.x402_settlement'
      );
    });

    it('the mandate buys exactly the resource the UCP catalog sells', () => {
      expect(settlement.resource).toBe(resource.url);
      expect(settlement.method).toBe(resource.method);
    });

    it('the mandate cap equals the catalog price, in atomic units', () => {
      expect(settlement.max_amount_atomic).toBe(resource.price.amount_atomic);
    });

    it('the mandate settles the same way the catalog says it settles', () => {
      expect(settlement.network).toBe(resource.settlement.network);
      expect(settlement.chain_id).toBe(resource.settlement.chain_id);
      expect(settlement.asset).toBe(resource.settlement.asset);
      expect(settlement.discovery).toBe(resource.settlement.discovery);
    });

    it("the mandate's access rules match the catalog's access rules", () => {
      expect(capability.access.identity_required).toBe(
        resource.access.identity_required
      );
      expect(capability.access.identity_scheme).toBe(
        resource.access.identity_scheme
      );
      expect(capability.access.allowed_roles).toEqual(
        resource.access.allowed_roles
      );
    });

    it('the checkout line item is priced as the catalog prices it', () => {
      const checkout = config.mandates.find((m) => m.vct === VCT_OPEN_CHECKOUT);
      const [acceptable] = checkout.constraints.find(
        (c) => c.type === 'checkout.line_items'
      ).items[0].acceptable_items;
      expect(acceptable.price).toBe(
        Math.round(Number(resource.price.amount) * 100)
      );
    });

    it('the checkout line item identifies the catalog resource', () => {
      const checkout = config.mandates.find((m) => m.vct === VCT_OPEN_CHECKOUT);
      const [acceptable] = checkout.constraints.find(
        (c) => c.type === 'checkout.line_items'
      ).items[0].acceptable_items;
      expect(acceptable.id).toBe(resource.id);
    });
  });

  describe('merchant identity consistency', () => {
    it('the mandate payee is the same merchant the document declares', () => {
      const { merchant } = profile;
      const payMandate = config.mandates.find((m) => m.vct === VCT_OPEN_PAYMENT);
      expect(payMandate.payee.name).toBe(merchant.name);
      expect(payMandate.payee.website).toContain(merchant.domain);
    });

    it('the checkout mandate allows the same merchant as the payment mandate pays', () => {
      const payMandate = config.mandates.find((m) => m.vct === VCT_OPEN_PAYMENT);
      const checkout = config.mandates.find((m) => m.vct === VCT_OPEN_CHECKOUT);
      const allowed = checkout.constraints.find(
        (c) => c.type === 'checkout.allowed_merchants'
      ).allowed;
      expect(allowed.map((m) => m.id)).toContain(payMandate.payee.id);
    });
  });

  describe('the mandate is generated, never hand-copied', () => {
    it('the static file carries NO capabilities array, so nothing can drift', () => {
      // This is the structural drift guarantee, not an oversight: if a
      // hand-written ap2 capability ever appears on disk it would be a
      // second copy of the price and the mandate digest, free to go stale.
      // The served document gets the whole array from config/x402.js at
      // request time.
      const onDisk = JSON.parse(
        fs.readFileSync(path.join(WELL_KNOWN_DIR, 'ucp'), 'utf8')
      );
      expect(onDisk.capabilities).toBeUndefined();
      expect(JSON.stringify(onDisk)).not.toMatch(/mandate\.payment\.open/);
    });

    it('the served entry is exactly what the builder produces', () => {
      const { buildUcpAp2Capability } = require('../../../config/x402');
      expect(capability).toEqual(buildUcpAp2Capability());
    });

    it('reuses the real mandate builders rather than a flattened copy', () => {
      // The flat entry summarizes; it must not re-state the mandates in a
      // lossy hand-written form. Comparing against the builders proves the
      // templates travel through unchanged.
      const {
        buildOpenPaymentMandate,
        buildOpenCheckoutMandate,
      } = require('../../../config/x402');
      expect(capability.mandates).toEqual([
        buildOpenPaymentMandate(),
        buildOpenCheckoutMandate(),
      ]);
    });

    it('injecting capabilities leaves every field on disk untouched', () => {
      const onDisk = JSON.parse(
        fs.readFileSync(path.join(WELL_KNOWN_DIR, 'ucp'), 'utf8')
      );
      Object.keys(onDisk).forEach((key) => {
        expect(profile[key]).toEqual(onDisk[key]);
      });
      // ...and the rest of the document is passed through verbatim.
      expect(profile.services).toEqual(onDisk.services);
      expect(profile.resources).toEqual(onDisk.resources);
      expect(profile.payment_handlers).toEqual(onDisk.payment_handlers);
      expect(profile.merchant).toEqual(onDisk.merchant);
    });

    it('returns a structured 404 if the document goes missing, not a 500', () => {
      // Matches the x402 route's own failure contract.
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      return request(app)
        .get('/.well-known/ucp')
        .then((res) => {
          expect(res.status).toBe(404);
          expect(res.body.error.code).toBe('NOT_FOUND');
        })
        .finally(() => spy.mockRestore());
    });
  });
});
