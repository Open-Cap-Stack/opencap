/**
 * UCP (Universal Commerce Protocol) Discovery Profile Tests
 *
 * Verifies GET /.well-known/ucp serves a valid UCP business profile
 * (spec version 2026-08-25, https://ucp.dev) describing the real
 * agent-purchasable resource: GET /api/v1/exports/cap-table.
 *
 * The resource/price/currency/network values asserted here are the
 * canonical values for the whole commerce cluster — the x402, AP2, ACP
 * and MPP documents must match them exactly. Treat a failure of the
 * "canonical commerce terms" block as a drift regression, not a stale
 * test: change the price in one place only (public/.well-known/ucp)
 * and update every sibling document in the same commit.
 */

const request = require('supertest');
const express = require('express');
const path = require('path');

// Canonical commerce terms for the cluster (#201 x402, #202 AP2,
// #203 UCP, #204 ACP, #205 MPP). Single source of truth.
const CANONICAL = {
  resourcePath: '/api/v1/exports/cap-table',
  resourceMethod: 'GET',
  priceDecimal: '1.00',
  priceAtomic: '1000000', // 1.00 USDC at 6 decimals
  currency: 'USDC',
  network: 'base',
  chainId: 8453,
  assetAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC on Base
};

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

  describe('UCP required structure (spec 2026-08-25)', () => {
    let profile;
    let ucp;

    beforeAll(() => {
      profile = JSON.parse(response.text);
      ucp = profile.ucp;
    });

    it('has a top-level "ucp" object', () => {
      expect(ucp).toEqual(expect.any(Object));
    });

    it('declares a date-formatted protocol version', () => {
      expect(ucp.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('declares a "services" registry', () => {
      expect(ucp.services).toEqual(expect.any(Object));
    });

    it('declares a "payment_handlers" registry', () => {
      expect(ucp.payment_handlers).toEqual(expect.any(Object));
    });

    it('declares a "capabilities" registry', () => {
      expect(ucp.capabilities).toEqual(expect.any(Object));
    });

    it('every service entry carries version, spec, transport and schema', () => {
      const entries = Object.values(ucp.services).flat();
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

    it('every capability entry carries version, spec and schema', () => {
      const entries = Object.values(ucp.capabilities).flat();
      expect(entries.length).toBeGreaterThan(0);
      entries.forEach((entry) => {
        expect(entry.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(entry.spec).toMatch(/^https:\/\//);
        expect(entry.schema).toMatch(/^https:\/\//);
      });
    });

    it('every payment handler entry carries id, version, spec and schema', () => {
      const entries = Object.values(ucp.payment_handlers).flat();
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
        ...Object.keys(ucp.services),
        ...Object.keys(ucp.capabilities),
        ...Object.keys(ucp.payment_handlers),
      ];
      keys.forEach((key) => {
        expect(key).toMatch(/^[a-z0-9]+(\.[a-z0-9_]+)+$/);
      });
    });
  });

  describe('merchant identity', () => {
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
  });

  describe('canonical commerce terms (cluster-wide source of truth)', () => {
    let resource;

    beforeAll(() => {
      const profile = JSON.parse(response.text);
      const catalog = profile.ucp.capabilities['com.opencapstack.api_resources'];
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
      expect(resource.settlement.discovery).toBe(
        'https://api.opencapstack.com/.well-known/x402'
      );
    });

    it('declares the pay-per-call unit so agents do not assume a subscription', () => {
      expect(resource.price.unit).toBe('per_request');
    });

    it('declares an x402 payment handler consistent with the resource settlement', () => {
      const profile = JSON.parse(response.text);
      const handler = profile.ucp.payment_handlers['org.x402.exact'][0];
      expect(handler.config.network).toBe(CANONICAL.network);
      expect(handler.config.chain_id).toBe(CANONICAL.chainId);
      expect(handler.config.asset).toBe(CANONICAL.assetAddress);
      expect(handler.config.currency).toBe(CANONICAL.currency);
    });
  });

  describe('static document on disk', () => {
    // The served document is the file on disk plus exactly one generated
    // capability: `org.ap2.mandates` (AP2, issue #202), built at request
    // time from config/x402.js's canonical TERMS so the advertised mandate
    // can never quote a price the live 402 challenge would reject.
    // Everything else must still be served verbatim — hence "differs only
    // in the AP2 block" rather than a flat byte-for-byte match, the same
    // narrowing #201 applied for the injected x402 `pay_to`.
    const GENERATED_CAPABILITIES = ['org.ap2.mandates'];

    const readOnDisk = () =>
      // eslint-disable-next-line global-require
      JSON.parse(
        require('fs').readFileSync(
          path.join(__dirname, '../../../public/.well-known/ucp'),
          'utf8'
        )
      );

    const stripGenerated = (doc) => {
      const copy = JSON.parse(JSON.stringify(doc));
      GENERATED_CAPABILITIES.forEach((key) => {
        delete copy.ucp.capabilities[key];
      });
      return copy;
    };

    it('public/.well-known/ucp parses as JSON', () => {
      expect(() => readOnDisk()).not.toThrow();
    });

    it('differs from the served document only in the generated AP2 block', () => {
      expect(stripGenerated(JSON.parse(response.text))).toEqual(
        stripGenerated(readOnDisk())
      );
    });

    it('serves every capability on disk unchanged', () => {
      const onDisk = readOnDisk();
      const served = JSON.parse(response.text);
      Object.keys(onDisk.ucp.capabilities).forEach((key) => {
        expect(served.ucp.capabilities[key]).toEqual(
          onDisk.ucp.capabilities[key]
        );
      });
    });
  });
});
