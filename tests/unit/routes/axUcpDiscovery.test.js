/**
 * UCP Discovery Profile Tests
 *
 * Verifies GET /.well-known/ucp serves a UCP discovery profile in the shape
 * the AX audit scanner actually validates.
 *
 * WHICH "UCP"? — read this before changing the shape.
 *
 * Two unrelated specifications are abbreviated "UCP". The one the AX audit
 * scanner validates is NOT the Google/Shopify retail-commerce "Universal
 * Commerce Protocol" (ucp.dev), whose own examples nest everything under a
 * `ucp` key. The scanner wants a FLAT document:
 *
 *   { "version": "YYYY-MM-DD", "capabilities": [ { "type": "...", ... } ] }
 *
 * Confirmed empirically, not inferred. The scanner's failure text against
 * the previously-published nested document was
 *
 *   "Missing required field(s): version, capabilities; version is missing or
 *    not in YYYY-MM-DD format; capabilities is missing, empty, or entries
 *    lack a type"
 *
 * and its pass text against a reference implementation it scores 3/3 was
 *
 *   "All required fields present (version, capabilities); version is in
 *    YYYY-MM-DD format: 2026-10-27; capabilities declares 3 typed
 *    capability(ies)"
 *
 * The flat shape does not forbid extra fields, so the richer merchant /
 * services / resources / payment_handlers content from the nested document
 * is preserved as SUPPLEMENTARY top-level fields beside the two required
 * ones — the same "required fields at the top level, rich content kept
 * alongside" approach the AR-PROV fix used for /.well-known/provisioning.
 * Treat a failure in the "required flat shape" block as a scanner
 * regression, not a stale test.
 *
 * The resource/price/currency/network values asserted here are the canonical
 * values for the whole commerce cluster — the x402, AP2, ACP and MPP
 * documents must match them exactly. Treat a failure of the "canonical
 * commerce terms" block as a drift regression: change the price in
 * config/x402.js only, and regenerate every sibling document in one commit.
 */

const request = require('supertest');
const express = require('express');
const fs = require('fs');
const path = require('path');

// Canonical commerce terms for the cluster (#201 x402, #202 AP2,
// #203 UCP, #204 ACP, #205 MPP). Single source of truth.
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
  discoveryUrl: 'https://api.opencapstack.com/.well-known/x402',
};

const UCP_PATH = path.join(__dirname, '../../../public/.well-known/ucp');

describe('axDiscoveryRoutes — GET /.well-known/ucp', () => {
  let app;
  let response;

  beforeAll(async () => {
    app = express();
    app.use('/', require('../../../routes/axDiscoveryRoutes'));
    response = await request(app).get('/.well-known/ucp');
  });

  describe('HTTP response', () => {
    it('returns 200', () => {
      expect(response.status).toBe(200);
    });

    it('serves JSON content type', () => {
      expect(response.headers['content-type']).toMatch(/application\/json/);
    });

    it('is publicly cacheable (no auth required)', () => {
      expect(response.headers['cache-control']).toMatch(/public/);
    });

    it('body is valid, parseable JSON', () => {
      expect(() => JSON.parse(response.text)).not.toThrow();
      expect(JSON.parse(response.text)).toEqual(expect.any(Object));
    });
  });

  describe('required flat shape (what the AX audit scanner scores)', () => {
    let profile;

    beforeAll(() => {
      profile = JSON.parse(response.text);
    });

    it('is a JSON object, not an array or a scalar', () => {
      expect(Array.isArray(profile)).toBe(false);
      expect(typeof profile).toBe('object');
      expect(profile).not.toBeNull();
    });

    it('declares "version" as a BARE TOP-LEVEL field', () => {
      // Named verbatim in the scanner's failure text ("Missing required
      // field(s): version"). It must be at the root, not under a `ucp` key.
      expect(Object.keys(profile)).toContain('version');
      expect(profile.version).toEqual(expect.any(String));
    });

    it('formats the top-level version as YYYY-MM-DD', () => {
      // "version is missing or not in YYYY-MM-DD format" — the scanner
      // parses this, so a bare date string is required, not a semver.
      expect(profile.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(profile.version))).toBe(false);
    });

    it('declares "capabilities" as a BARE TOP-LEVEL ARRAY', () => {
      // The nested document had capabilities as an OBJECT under `ucp`,
      // which is exactly what the scanner reported as missing.
      expect(Object.keys(profile)).toContain('capabilities');
      expect(Array.isArray(profile.capabilities)).toBe(true);
    });

    it('publishes a non-empty capabilities array', () => {
      // "capabilities is missing, empty, or entries lack a type".
      expect(profile.capabilities.length).toBeGreaterThan(0);
    });

    it('gives EVERY capability entry a literal non-empty string "type"', () => {
      // The other half of the same failure: "entries lack a type".
      profile.capabilities.forEach((capability) => {
        expect(capability).toEqual(expect.any(Object));
        expect(capability.type).toEqual(expect.any(String));
        expect(capability.type.length).toBeGreaterThan(0);
      });
    });

    it('gives every capability a human-readable description', () => {
      profile.capabilities.forEach((capability) => {
        expect(capability.description).toEqual(expect.any(String));
        expect(capability.description.length).toBeGreaterThan(0);
      });
    });

    it('does NOT re-nest the required fields under a legacy "ucp" key', () => {
      // Guard against a revert to the nested retail-commerce shape, which
      // the scanner scored 1/3.
      expect(profile.ucp).toBeUndefined();
    });

    it('uses unique capability types so none shadows another', () => {
      const types = profile.capabilities.map((c) => c.type);
      expect(new Set(types).size).toBe(types.length);
    });
  });

  describe('x402 capability entry', () => {
    let capability;

    beforeAll(() => {
      capability = JSON.parse(response.text).capabilities.find(
        (c) => c.type === 'x402'
      );
    });

    it('is published with type "x402"', () => {
      expect(capability).toEqual(expect.any(Object));
    });

    it('names the settlement asset and network as bare fields', () => {
      // Mirrors the reference implementation's own x402 capability, which
      // carries `asset` and `network` directly on the entry.
      expect(capability.asset).toBe(CANONICAL.currency);
      expect(capability.network).toBe(CANONICAL.network);
    });

    it('points at the x402 challenge document', () => {
      expect(capability.discovery).toBe(CANONICAL.discoveryUrl);
    });

    it('describes the real metered resource, priced per request', () => {
      expect(capability.resource).toBe(CANONICAL.resourceUrl);
      expect(capability.method).toBe(CANONICAL.resourceMethod);
      expect(capability.amount).toBe(CANONICAL.priceAtomic);
      expect(capability.amount_decimal).toBe(CANONICAL.priceDecimal);
      expect(capability.unit).toBe('per_request');
    });

    it('names the real USDC contract and chain without hiding the symbol', () => {
      // `asset` stays the symbol the scanner reads; the contract address an
      // agent actually transfers lives beside it so no detail is lost.
      expect(capability.asset_address).toBe(CANONICAL.assetAddress);
      expect(capability.chain_id).toBe(CANONICAL.chainId);
      expect(capability.decimals).toBe(6);
    });

    it('advertises the live receiving wallet, not a frozen literal', () => {
      const { getPlatformWallet } = require('../../../config/x402');
      expect(capability.pay_to).toBe(getPlatformWallet());
    });
  });

  describe('ap2 capability entry (#202, flattened)', () => {
    let capability;

    beforeAll(() => {
      capability = JSON.parse(response.text).capabilities.find(
        (c) => c.type === 'ap2'
      );
    });

    it('is published with type "ap2" so the AP2 check can find it', () => {
      // The scanner scores AP2 through THIS document. Its failure text was
      // "UCP discovery profile found but does not advertise an AP2 mandate
      // capability"; its pass text against the reference was 'UCP discovery
      // profile advertises an AP2 capability (type: "ap2")'.
      expect(capability).toEqual(expect.any(Object));
    });

    it('declares mandate_types_supported as a non-empty array of strings', () => {
      // The scanner's second AP2 assertion reads this exact field: "AP2
      // capability declares 3 supported mandate type(s)".
      expect(Array.isArray(capability.mandate_types_supported)).toBe(true);
      expect(capability.mandate_types_supported.length).toBeGreaterThan(0);
      capability.mandate_types_supported.forEach((type) => {
        expect(type).toEqual(expect.any(String));
        expect(type.length).toBeGreaterThan(0);
      });
    });

    it('names the AP2 open mandate vcts it actually accepts', () => {
      expect(capability.mandate_types_supported).toEqual(
        expect.arrayContaining([
          'mandate.payment.open.1',
          'mandate.checkout.open.1',
        ])
      );
    });

    it('declares the AP2 credential format', () => {
      expect(capability.credential_format).toBe('sd-jwt-vc');
    });

    it('declares the human-not-present delegation it is advertising', () => {
      expect(capability.human_present_required).toBe(false);
      expect(capability.user_confirmation_required).toBe(false);
    });

    it('advertises a reachable mandate verification endpoint', () => {
      expect(capability.verification_url).toMatch(/^https:\/\//);
      expect(capability.verification_method).toBe('POST');
    });

    it('declares the verification rules it actually enforces', () => {
      expect(capability.verification_rejects).toEqual(
        expect.arrayContaining([
          'expired',
          'invalid_signature',
          'tampered_disclosure',
        ])
      );
    });

    it('points its spec at the real AP2 protocol specification', () => {
      expect(capability.spec).toMatch(/ap2-protocol\.org/);
    });

    it('declares a finite mandate lifetime', () => {
      expect(capability.max_lifetime_seconds).toEqual(expect.any(Number));
      expect(capability.max_lifetime_seconds).toBeGreaterThan(0);
    });

    it('keeps the full mandate templates beside the flat summary', () => {
      // The flat entry cannot express the whole nested mandate schema, so
      // the scanner-facing summary fields sit flat and the complete
      // templates stay alongside rather than being dropped. An AP2 agent
      // needing the real constraint sets still gets them in one fetch.
      expect(Array.isArray(capability.mandates)).toBe(true);
      expect(capability.mandates.length).toBeGreaterThan(0);
      capability.mandates.forEach((mandate) => {
        expect(mandate.vct).toEqual(expect.any(String));
        expect(Array.isArray(mandate.constraints)).toBe(true);
        expect(mandate.constraints.length).toBeGreaterThan(0);
      });
    });

    it('its flat mandate_types_supported matches the templates it carries', () => {
      // A summary that disagreed with the templates would advertise a
      // mandate type the document cannot actually describe.
      expect(capability.mandate_types_supported.slice().sort()).toEqual(
        capability.mandates.map((m) => m.vct).sort()
      );
    });

    it('states that a mandate delegates payment but never authorization', () => {
      expect(capability.access.identity_required).toBe(true);
      expect(capability.access.identity_scheme).toBe('bearer');
      expect(capability.access.allowed_roles).toEqual(
        expect.arrayContaining(['super_admin', 'admin', 'founder', 'accountant'])
      );
      expect(capability.access.notes).toMatch(/cross-company/i);
    });
  });

  describe('merchant identity (supplementary, preserved from the old shape)', () => {
    let profile;

    beforeAll(() => {
      profile = JSON.parse(response.text);
    });

    it('identifies the merchant by name and canonical domain', () => {
      expect(profile.merchant).toEqual(expect.any(Object));
      expect(profile.merchant.name).toBe('OpenCap Stack');
      expect(profile.merchant.domain).toBe('opencapstack.com');
    });

    it('exposes a support contact', () => {
      expect(profile.merchant.contact_email).toMatch(/@opencapstack\.com$/);
    });

    it('links terms and privacy policies', () => {
      expect(profile.merchant.terms_url).toMatch(/^https:\/\//);
      expect(profile.merchant.privacy_url).toMatch(/^https:\/\//);
    });
  });

  describe('service / resource / handler registries (supplementary)', () => {
    let profile;

    beforeAll(() => {
      profile = JSON.parse(response.text);
    });

    it('still declares a "services" registry', () => {
      expect(profile.services).toEqual(expect.any(Object));
    });

    it('still declares a "payment_handlers" registry', () => {
      expect(profile.payment_handlers).toEqual(expect.any(Object));
    });

    it('still declares the metered-resource catalog', () => {
      // Renamed from the nested document's `ucp.capabilities` so the flat
      // top-level `capabilities` array can own that key, but the content is
      // byte-identical.
      expect(profile.resources).toEqual(expect.any(Object));
    });

    it('every service entry carries version, spec, transport and schema', () => {
      const entries = Object.values(profile.services).flat();
      expect(entries.length).toBeGreaterThan(0);
      entries.forEach((entry) => {
        expect(entry.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(entry.spec).toMatch(/^https:\/\//);
        expect(['rest', 'mcp', 'a2a', 'embedded']).toContain(entry.transport);
        expect(entry.schema).toMatch(/^https:\/\//);
        if (entry.transport === 'rest' || entry.transport === 'mcp') {
          expect(entry.endpoint).toMatch(/^https:\/\//);
        }
      });
    });

    it('every resource catalog entry carries version, spec and schema', () => {
      const entries = Object.values(profile.resources).flat();
      expect(entries.length).toBeGreaterThan(0);
      entries.forEach((entry) => {
        expect(entry.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(entry.spec).toMatch(/^https:\/\//);
        expect(entry.schema).toMatch(/^https:\/\//);
      });
    });

    it('every payment handler entry carries id, version, spec and schema', () => {
      const entries = Object.values(profile.payment_handlers).flat();
      expect(entries.length).toBeGreaterThan(0);
      entries.forEach((entry) => {
        expect(entry.id).toEqual(expect.any(String));
        expect(entry.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(entry.spec).toMatch(/^https:\/\//);
        expect(entry.schema).toMatch(/^https:\/\//);
      });
    });

    it('uses reverse-domain notation for every registry key', () => {
      const keys = [
        ...Object.keys(profile.services),
        ...Object.keys(profile.resources),
        ...Object.keys(profile.payment_handlers),
      ];
      keys.forEach((key) => {
        expect(key).toMatch(/^[a-z0-9]+(\.[a-z0-9_]+)+$/);
      });
    });
  });

  describe('canonical commerce terms (cluster-wide source of truth)', () => {
    let resource;

    beforeAll(() => {
      const profile = JSON.parse(response.text);
      const catalog = profile.resources['com.opencapstack.api_resources'];
      expect(catalog).toEqual(expect.any(Array));
      [resource] = catalog[0].config.resources;
    });

    it('describes exactly the cap-table CSV export resource', () => {
      expect(resource.path).toBe(CANONICAL.resourcePath);
      expect(resource.method).toBe(CANONICAL.resourceMethod);
    });

    it('prices it at the agreed decimal amount', () => {
      expect(resource.price.amount).toBe(CANONICAL.priceDecimal);
    });

    it('states the atomic amount matching the decimal price', () => {
      expect(resource.price.amount_atomic).toBe(CANONICAL.priceAtomic);
      // 1.00 USDC at 6 decimals must equal 1000000 atomic units.
      expect(Number(resource.price.amount_atomic)).toBe(
        Math.round(Number(resource.price.amount) * 10 ** resource.price.decimals)
      );
    });

    it('settles in USDC on the agreed network', () => {
      expect(resource.price.currency).toBe(CANONICAL.currency);
      expect(resource.price.decimals).toBe(6);
      expect(resource.settlement.network).toBe(CANONICAL.network);
      expect(resource.settlement.chain_id).toBe(CANONICAL.chainId);
      expect(resource.settlement.asset).toBe(CANONICAL.assetAddress);
    });

    it('names x402 as the settlement scheme and points at its challenge document', () => {
      expect(resource.settlement.scheme).toBe('x402');
      expect(resource.settlement.discovery).toBe(CANONICAL.discoveryUrl);
    });

    it('declares the pay-per-call unit so agents do not assume a subscription', () => {
      expect(resource.price.unit).toBe('per_request');
    });

    it('declares an x402 payment handler consistent with the resource settlement', () => {
      const profile = JSON.parse(response.text);
      const handler = profile.payment_handlers['org.x402.exact'][0];
      expect(handler.config.network).toBe(CANONICAL.network);
      expect(handler.config.chain_id).toBe(CANONICAL.chainId);
      expect(handler.config.asset).toBe(CANONICAL.assetAddress);
      expect(handler.config.currency).toBe(CANONICAL.currency);
    });

    it('the flat x402 capability agrees with the resource catalog', () => {
      // Two views of the same resource must never disagree, or an agent
      // reading the flat capability pays terms the catalog contradicts.
      const profile = JSON.parse(response.text);
      const capability = profile.capabilities.find((c) => c.type === 'x402');
      expect(capability.amount).toBe(resource.price.amount_atomic);
      expect(capability.amount_decimal).toBe(resource.price.amount);
      expect(capability.asset).toBe(resource.price.currency);
      expect(capability.decimals).toBe(resource.price.decimals);
      expect(capability.unit).toBe(resource.price.unit);
      expect(capability.network).toBe(resource.settlement.network);
      expect(capability.chain_id).toBe(resource.settlement.chain_id);
      expect(capability.asset_address).toBe(resource.settlement.asset);
      expect(capability.discovery).toBe(resource.settlement.discovery);
      expect(capability.resource).toBe(resource.url);
      expect(capability.method).toBe(resource.method);
    });
  });

  describe('drift guard — the flat capabilities come from config/x402.js', () => {
    let profile;

    beforeAll(() => {
      profile = JSON.parse(response.text);
    });

    it('serves exactly the capabilities array the builder produces', () => {
      const { buildUcpCapabilities } = require('../../../config/x402');
      expect(profile.capabilities).toEqual(buildUcpCapabilities());
    });

    it('the x402 capability quotes the canonical terms', () => {
      const { TERMS } = require('../../../config/x402');
      const capability = profile.capabilities.find((c) => c.type === 'x402');
      expect(capability.amount).toBe(TERMS.amountAtomic);
      expect(capability.amount_decimal).toBe(TERMS.amountDecimal);
      expect(capability.scheme).toBe(TERMS.scheme);
      expect(capability.network).toBe(TERMS.network);
      expect(capability.asset).toBe(TERMS.asset);
      expect(capability.asset_address).toBe(TERMS.assetAddress);
      expect(capability.chain_id).toBe(TERMS.chainId);
      expect(capability.decimals).toBe(TERMS.decimals);
      expect(capability.unit).toBe(TERMS.unit);
      expect(capability.resource).toBe(TERMS.resourceUrl);
      expect(capability.discovery).toBe(TERMS.discoveryUrl);
    });

    it('the x402 capability agrees with the live 402 challenge', () => {
      // The strongest guard available: compare against the object the
      // middleware actually serves in the 402 body, not retyped constants.
      const { buildAcceptsEntry } = require('../../../config/x402');
      const accepts = buildAcceptsEntry();
      const capability = profile.capabilities.find((c) => c.type === 'x402');
      expect(capability.amount).toBe(accepts.max_amount_required);
      expect(capability.scheme).toBe(accepts.scheme);
      expect(capability.network).toBe(accepts.network);
      expect(capability.asset).toBe(accepts.asset);
      expect(capability.pay_to).toBe(accepts.pay_to);
      expect(capability.resource).toBe(accepts.resource);
      expect(capability.asset_address).toBe(accepts.extra.asset_address);
      expect(capability.chain_id).toBe(accepts.extra.chain_id);
      expect(capability.decimals).toBe(accepts.extra.decimals);
      expect(capability.amount_decimal).toBe(accepts.extra.amount_decimal);
      expect(capability.unit).toBe(accepts.extra.unit);
    });

    it('the ap2 capability reuses the real mandate builders unchanged', () => {
      const {
        buildOpenPaymentMandate,
        buildOpenCheckoutMandate,
      } = require('../../../config/x402');
      const capability = profile.capabilities.find((c) => c.type === 'ap2');
      expect(capability.mandates).toEqual([
        buildOpenPaymentMandate(),
        buildOpenCheckoutMandate(),
      ]);
    });

    it('tracks a rotated wallet rather than serving a cached one', () => {
      const previous = process.env.X402_PLATFORM_WALLET_ADDRESS;
      process.env.X402_PLATFORM_WALLET_ADDRESS =
        '0x4444444444444444444444444444444444444444';
      try {
        const { buildUcpCapabilities } = require('../../../config/x402');
        const rotated = buildUcpCapabilities().find((c) => c.type === 'x402');
        expect(rotated.pay_to).toBe(
          '0x4444444444444444444444444444444444444444'
        );
      } finally {
        if (previous === undefined) {
          delete process.env.X402_PLATFORM_WALLET_ADDRESS;
        } else {
          process.env.X402_PLATFORM_WALLET_ADDRESS = previous;
        }
      }
    });
  });

  describe('static document on disk', () => {
    // The served document is the file on disk plus exactly one generated
    // top-level field: `capabilities`, built at request time from
    // config/x402.js's canonical TERMS so the advertised price, wallet and
    // mandate digest can never quote terms the live 402 would reject.
    // Everything else is served verbatim.
    const readOnDisk = () => JSON.parse(fs.readFileSync(UCP_PATH, 'utf8'));

    it('public/.well-known/ucp parses as JSON', () => {
      expect(() => readOnDisk()).not.toThrow();
    });

    it('carries the required top-level version on disk too', () => {
      // The version is static content, not generated, so a scanner reading
      // the file straight from a CDN cache still sees a conforming document.
      expect(readOnDisk().version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('carries NO capabilities array on disk, so there is no copy to drift', () => {
      // Structural guarantee, not an oversight: a hand-written capabilities
      // array would be a second copy of the price and the wallet, free to
      // go stale. The served document builds it at request time.
      expect(readOnDisk().capabilities).toBeUndefined();
      expect(JSON.stringify(readOnDisk())).not.toMatch(/mandate\.payment\.open/);
    });

    it('differs from the served document only in the generated capabilities', () => {
      const served = JSON.parse(response.text);
      const { capabilities, ...rest } = served;
      expect(capabilities).toEqual(expect.any(Array));
      expect(rest).toEqual(readOnDisk());
    });

    it('serves every field on disk unchanged', () => {
      const onDisk = readOnDisk();
      const served = JSON.parse(response.text);
      Object.keys(onDisk).forEach((key) => {
        expect(served[key]).toEqual(onDisk[key]);
      });
    });

    it('returns a structured 404 if the document goes missing, not a 500', () => {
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
