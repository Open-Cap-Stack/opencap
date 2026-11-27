/**
 * x402 Agent Payment Discovery Tests
 *
 * Verifies GET /.well-known/x402 serves a valid x402 payment-discovery
 * document (https://x402.org/specification) describing the real
 * agent-purchasable resource: GET /api/v1/exports/cap-table.
 *
 * The schema asserted here matches AINative core's own reference
 * implementation and the AX-audit scanner's shape check
 * (core/src/backend/tests/test_x402_well_known_discovery_9194.py).
 *
 * The resource/price/currency/network values MUST stay in lockstep with
 * public/.well-known/ucp (issue #203) — the drift-guard block below
 * reads the UCP document directly and fails if the two documents ever
 * disagree. Treat a failure there as a drift regression, not a stale
 * test: change the price in both documents in the same commit.
 */

const request = require('supertest');
const express = require('express');
const fs = require('fs');
const path = require('path');

// Canonical commerce terms for the cluster (#201 x402, #202 AP2,
// #203 UCP, #204 ACP, #205 MPP). Identical to the CANONICAL block in
// axUcpDiscovery.test.js — duplicated deliberately so each document's
// suite fails independently on drift rather than sharing a fixture that
// could be edited once to silence both.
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
};

const WELL_KNOWN_DIR = path.join(__dirname, '../../../public/.well-known');

describe('axDiscoveryRoutes — GET /.well-known/x402', () => {
  let app;
  let response;

  beforeAll(async () => {
    app = express();
    app.use('/', require('../../../routes/axDiscoveryRoutes'));
    response = await request(app).get('/.well-known/x402');
  });

  describe('HTTP response', () => {
    it('returns 200', () => {
      expect(response.status).toBe(200);
    });

    it('serves JSON content type (not application/octet-stream)', () => {
      // The path is extensionless by spec, so res.sendFile would otherwise
      // guess application/octet-stream. The route must set it explicitly.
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

  describe('x402 required structure', () => {
    let doc;

    beforeAll(() => {
      doc = JSON.parse(response.text);
    });

    it('declares x402_version 1', () => {
      expect(doc.x402_version).toBe(1);
    });

    it('declares a non-empty "accepts" array', () => {
      expect(Array.isArray(doc.accepts)).toBe(true);
      expect(doc.accepts.length).toBeGreaterThan(0);
    });

    it('every accepts entry carries scheme, network, asset and pay_to', () => {
      doc.accepts.forEach((entry) => {
        expect(entry.scheme).toEqual(expect.any(String));
        expect(entry.scheme.length).toBeGreaterThan(0);
        expect(entry.network).toEqual(expect.any(String));
        expect(entry.network.length).toBeGreaterThan(0);
        expect(entry.asset).toEqual(expect.any(String));
        expect(entry.asset.length).toBeGreaterThan(0);
        expect(entry.pay_to).toEqual(expect.any(String));
        expect(entry.pay_to.length).toBeGreaterThan(0);
      });
    });

    it('every accepts entry points its resource at an https URL', () => {
      doc.accepts.forEach((entry) => {
        expect(entry.resource).toMatch(/^https:\/\//);
      });
    });

    it('satisfies the AX-audit scanner shape check', () => {
      // Mirrors core's ax_audit_service._looks_x402_shaped() /
      // check_agent_payments graduated-credit logic directly, so this
      // fails if the doc ever regresses below full credit.
      expect(doc).toHaveProperty('x402_version');
      expect(doc).toHaveProperty('accepts');
      expect(Array.isArray(doc.accepts)).toBe(true);
      expect(doc.accepts.length).toBeGreaterThan(0);
      expect(
        doc.accepts.some((e) => e.scheme && e.network && e.asset && e.pay_to)
      ).toBe(true);
    });
  });

  describe('canonical commerce terms', () => {
    let entry;

    beforeAll(() => {
      const doc = JSON.parse(response.text);
      [entry] = doc.accepts;
    });

    it('names the x402 "exact" scheme', () => {
      expect(entry.scheme).toBe(CANONICAL.scheme);
    });

    it('settles on the agreed network', () => {
      expect(entry.network).toBe(CANONICAL.network);
    });

    it('settles in USDC', () => {
      expect(entry.asset).toBe(CANONICAL.currency);
    });

    it('describes exactly the cap-table CSV export resource', () => {
      expect(entry.resource).toBe(CANONICAL.resourceUrl);
    });

    it('states the atomic price matching the canonical amount', () => {
      expect(entry.max_amount_required).toBe(CANONICAL.priceAtomic);
    });

    it('records the asset contract address and chain id for on-chain settlement', () => {
      // `asset` is the human-readable symbol the AX scanner checks; the
      // ERC-20 contract address an agent actually transfers to lives in
      // extra, so both the scanner and a real payer are satisfied.
      expect(entry.extra.asset_address).toBe(CANONICAL.assetAddress);
      expect(entry.extra.chain_id).toBe(CANONICAL.chainId);
      expect(entry.extra.decimals).toBe(6);
    });

    it('declares the pay-per-call unit so agents do not assume a subscription', () => {
      expect(entry.extra.unit).toBe('per_request');
    });
  });

  describe('pay_to wallet address', () => {
    let entry;

    beforeAll(() => {
      [entry] = JSON.parse(response.text).accepts;
    });

    it('is a syntactically valid EVM address', () => {
      expect(entry.pay_to).toMatch(/^0x[0-9a-fA-F]{40}$/);
    });

    it('is sourced from the X402_PLATFORM_WALLET_ADDRESS env var', () => {
      // Mirrors core's x402_subscription_service.py naming. The static
      // document on disk carries the dev placeholder; the live route
      // substitutes the configured production wallet.
      const x402Config = require('../../../config/x402');
      expect(x402Config.PLATFORM_WALLET_ENV_VAR).toBe('X402_PLATFORM_WALLET_ADDRESS');
      expect(entry.pay_to).toBe(x402Config.getPlatformWallet());
    });

    it('substitutes a configured wallet address over the placeholder', async () => {
      const previous = process.env.X402_PLATFORM_WALLET_ADDRESS;
      process.env.X402_PLATFORM_WALLET_ADDRESS =
        '0x1111111111111111111111111111111111111111';
      try {
        const live = await request(app).get('/.well-known/x402');
        const [liveEntry] = JSON.parse(live.text).accepts;
        expect(liveEntry.pay_to).toBe(
          '0x1111111111111111111111111111111111111111'
        );
      } finally {
        if (previous === undefined) delete process.env.X402_PLATFORM_WALLET_ADDRESS;
        else process.env.X402_PLATFORM_WALLET_ADDRESS = previous;
      }
    });

    it('documents the env var in .env.example', () => {
      const envExample = fs.readFileSync(
        path.join(__dirname, '../../../.env.example'),
        'utf8'
      );
      expect(envExample).toMatch(/X402_PLATFORM_WALLET_ADDRESS/);
    });
  });

  describe('drift guard — x402 must agree with /.well-known/ucp (#203)', () => {
    let x402Entry;
    let ucpResource;
    let ucpHandler;

    beforeAll(() => {
      [x402Entry] = JSON.parse(response.text).accepts;
      const ucp = JSON.parse(
        fs.readFileSync(path.join(WELL_KNOWN_DIR, 'ucp'), 'utf8')
      );
      // The UCP document is FLAT: `version` and `capabilities` sit at the
      // top level for the AX audit scanner, and the metered-resource
      // catalog moved from `ucp.capabilities` to a top-level `resources`
      // key so the flat `capabilities` array could own that name. See the
      // long note at the top of axUcpDiscovery.test.js.
      [ucpResource] = ucp.resources['com.opencapstack.api_resources'][0]
        .config.resources;
      [ucpHandler] = ucp.payment_handlers['org.x402.exact'];
    });

    it('both documents describe the same resource URL', () => {
      expect(x402Entry.resource).toBe(ucpResource.url);
    });

    it('both documents quote the same atomic price', () => {
      expect(x402Entry.max_amount_required).toBe(ucpResource.price.amount_atomic);
    });

    it('both documents quote the same currency and decimals', () => {
      expect(x402Entry.asset).toBe(ucpResource.price.currency);
      expect(x402Entry.extra.decimals).toBe(ucpResource.price.decimals);
    });

    it('both documents settle on the same network and chain', () => {
      expect(x402Entry.network).toBe(ucpResource.settlement.network);
      expect(x402Entry.extra.chain_id).toBe(ucpResource.settlement.chain_id);
    });

    it('both documents name the same asset contract', () => {
      expect(x402Entry.extra.asset_address).toBe(ucpResource.settlement.asset);
    });

    it('both documents quote the same per-call unit', () => {
      expect(x402Entry.extra.unit).toBe(ucpResource.price.unit);
    });

    it("the UCP payment handler's config matches the x402 entry", () => {
      expect(x402Entry.network).toBe(ucpHandler.config.network);
      expect(x402Entry.extra.chain_id).toBe(ucpHandler.config.chain_id);
      expect(x402Entry.extra.asset_address).toBe(ucpHandler.config.asset);
      expect(x402Entry.asset).toBe(ucpHandler.config.currency);
      expect(x402Entry.scheme).toBe(ucpHandler.config.scheme);
    });

    it("UCP's x402 discovery pointer resolves to this document", () => {
      expect(ucpResource.settlement.discovery).toBe(
        'https://api.opencapstack.com/.well-known/x402'
      );
    });
  });

  describe('missing or unreadable document', () => {
    it('returns a structured 404 rather than a 500 or a half-built document', async () => {
      const spy = jest
        .spyOn(fs, 'readFileSync')
        .mockImplementation(() => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        });
      try {
        const res = await request(app).get('/.well-known/x402');
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('NOT_FOUND');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('static document on disk', () => {
    it('public/.well-known/x402 parses as JSON', () => {
      const onDisk = fs.readFileSync(path.join(WELL_KNOWN_DIR, 'x402'), 'utf8');
      expect(() => JSON.parse(onDisk)).not.toThrow();
      expect(JSON.parse(onDisk).x402_version).toBe(1);
    });

    // The point of this guard is that the route must not silently EDIT the
    // commerce terms — price, asset, network and resource are the file's to
    // own. #1702 added a second request-time field pair (`available` /
    // `unavailable_reason`), derived from the wallet config exactly as
    // `pay_to` already was, so the strip list grew by two. The guard's intent
    // is unchanged, and the assertion is deliberately NOT loosened to a subset
    // match: every other key must still be byte-identical to disk.
    const REQUEST_TIME_FIELDS = ['pay_to', 'available', 'unavailable_reason'];

    it('differs from the served document only in the request-time fields', () => {
      const onDisk = JSON.parse(
        fs.readFileSync(path.join(WELL_KNOWN_DIR, 'x402'), 'utf8')
      );
      const served = JSON.parse(response.text);
      const strip = (doc) => ({
        ...doc,
        accepts: doc.accepts.map((entry) => {
          const rest = { ...entry };
          REQUEST_TIME_FIELDS.forEach((f) => delete rest[f]);
          return rest;
        }),
      });
      expect(strip(onDisk)).toEqual(strip(served));
    });

    it('does not hand-maintain the availability fields on disk (#1702)', () => {
      // They are derived per request from the wallet config. A copy committed
      // to the file would be a second source of truth, and it would go stale
      // the instant a wallet is configured — exactly the drift this describe
      // block exists to prevent.
      const onDisk = JSON.parse(
        fs.readFileSync(path.join(WELL_KNOWN_DIR, 'x402'), 'utf8')
      );
      onDisk.accepts.forEach((entry) => {
        expect(entry).not.toHaveProperty('available');
        expect(entry).not.toHaveProperty('unavailable_reason');
      });
    });
  });
});
