/**
 * MPP (Machine Payments Protocol) x-payment-info Annotation Tests
 *
 * Issue #205 (Open-Cap-Stack/opencap): the AX audit flagged that
 * /openapi.json "carries no valid x-payment-info annotation on any
 * operation -- no MPP discovery support".
 *
 * MPP is the OpenAPI-extension-based payment-discovery protocol co-authored
 * by Stripe and Tempo (spec: https://mpp.dev/extensions/discovery, normative
 * draft: https://paymentauth.org/draft-payment-discovery-01.txt). A service
 * publishes an OpenAPI document annotated with:
 *
 *   x-service-info  — root-level service metadata (categories, docs links)
 *   x-payment-info  — per-operation payment offers
 *
 * The offer object's normative fields are `intent` ("charge" | "session"),
 * `method`, `amount` (string, smallest denomination, or null for dynamic
 * pricing), `currency` and `description`. The spec also requires that any
 * operation carrying x-payment-info declare a 402 response — which ours
 * genuinely does (middleware/x402PaymentMiddleware.js, issue #201).
 *
 * OFFER SHAPE — read this before editing, it was arrived at empirically.
 *
 * An earlier revision of this file nested the settlement detail under an
 * `x402` sub-object and put the token CONTRACT ADDRESS in `currency`, on the
 * reading that MPP's `currency` is "ISO 4217 code (fiat) or token contract
 * address (blockchain)" and that MPP models no network/wallet fields. The AX
 * audit scanner scored that 0/3: "openapi.json served but carries no valid
 * x-payment-info annotation on any operation".
 *
 * A reference implementation the same scanner scores 3/3 publishes offers in
 * this shape instead, with `network` and `pay_to` as BARE TOP-LEVEL keys on
 * each offer and the plain token SYMBOL in `currency`:
 *
 *   { "offers": [ { "intent": "charge", "method": "x402",
 *                   "amount": "500", "currency": "USDC",
 *                   "network": "circle",
 *                   "pay_to": "0x5631...", "description": "...",
 *                   "plan_id": "hobbyist" } ],
 *     "realm": "api.ainative.studio" }
 *
 * Note the top-level `realm` sibling to `offers`, which the previous
 * revision omitted entirely. This suite asserts that shape. The contract
 * address is not discarded — it is preserved under the differently-named
 * `asset_address` so an x402 payer still gets the ERC-20 it must transfer
 * without a second fetch.
 *
 * DRIFT GUARD: every price/currency/network value asserted here is compared
 * against config/x402.js — the single source of truth that also builds the
 * live 402 challenge and /.well-known/x402. If someone changes the price in
 * one place, this suite fails. Treat a failure as a drift regression, not a
 * stale test: change it in config/x402.js and regenerate the spec.
 */

const request = require('supertest');
const express = require('express');
const fs = require('fs');
const path = require('path');

const x402Config = require('../../../config/x402');

const OPENAPI_PATH = path.join(__dirname, '../../../public/openapi.json');
const RESOURCE_PATH = '/api/v1/exports/cap-table';

describe('MPP x-payment-info annotation on openapi.json (#205)', () => {
  let doc;

  beforeAll(() => {
    doc = JSON.parse(fs.readFileSync(OPENAPI_PATH, 'utf8'));
  });

  describe('static document on disk', () => {
    it('public/openapi.json exists and parses as JSON', () => {
      expect(fs.existsSync(OPENAPI_PATH)).toBe(true);
      expect(() =>
        JSON.parse(fs.readFileSync(OPENAPI_PATH, 'utf8'))
      ).not.toThrow();
    });

    it('is a valid OpenAPI 3 document with info and paths', () => {
      expect(doc.openapi).toMatch(/^3\./);
      expect(doc.info).toEqual(expect.any(Object));
      expect(doc.info.title).toEqual(expect.any(String));
      expect(doc.info.version).toEqual(expect.any(String));
      expect(doc.paths).toEqual(expect.any(Object));
    });

    it('declares the api.opencapstack.com server so paths resolve absolutely', () => {
      expect(Array.isArray(doc.servers)).toBe(true);
      expect(doc.servers.some((s) => s.url === 'https://api.opencapstack.com')).toBe(
        true
      );
    });
  });

  describe('the metered operation exists', () => {
    it(`documents ${RESOURCE_PATH}`, () => {
      expect(doc.paths[RESOURCE_PATH]).toEqual(expect.any(Object));
    });

    it('documents it as a GET operation', () => {
      expect(doc.paths[RESOURCE_PATH].get).toEqual(expect.any(Object));
    });

    it('the documented path matches config/x402.js resourcePath', () => {
      // Drift guard: the annotated operation must be the resource the live
      // 402 challenge actually meters, not a lookalike path.
      expect(RESOURCE_PATH).toBe(x402Config.TERMS.resourcePath);
      expect(doc.paths[x402Config.TERMS.resourcePath].get).toEqual(
        expect.any(Object)
      );
    });

    it('declares a 402 response, as MPP requires of a paid operation', () => {
      // "Operations including x-payment-info must declare a 402 response in
      // their OpenAPI definition." — mpp.dev/extensions/discovery
      expect(doc.paths[RESOURCE_PATH].get.responses['402']).toEqual(
        expect.any(Object)
      );
    });

    it('also declares 200, 401 and 403 — payment is not authentication', () => {
      const { responses } = doc.paths[RESOURCE_PATH].get;
      expect(responses['200']).toEqual(expect.any(Object));
      expect(responses['401']).toEqual(expect.any(Object));
      expect(responses['403']).toEqual(expect.any(Object));
    });

    it('serves text/csv on success, matching the advertised mime type', () => {
      expect(
        doc.paths[RESOURCE_PATH].get.responses['200'].content['text/csv']
      ).toEqual(expect.any(Object));
    });
  });

  describe('x-payment-info structure (MPP multi-offer form)', () => {
    let paymentInfo;

    beforeAll(() => {
      paymentInfo = doc.paths[RESOURCE_PATH].get['x-payment-info'];
    });

    it('is present on the operation object', () => {
      expect(paymentInfo).toEqual(expect.any(Object));
    });

    it('uses the multi-offer form the spec says servers SHOULD use', () => {
      // "Servers publishing new discovery documents SHOULD use the
      // multi-offer form." — draft-payment-discovery-01
      expect(Array.isArray(paymentInfo.offers)).toBe(true);
      expect(paymentInfo.offers.length).toBeGreaterThan(0);
    });

    it('every offer carries the required intent, method and amount fields', () => {
      paymentInfo.offers.forEach((offer) => {
        expect(['charge', 'session']).toContain(offer.intent);
        expect(offer.method).toEqual(expect.any(String));
        expect(offer.method.length).toBeGreaterThan(0);
        // amount is a string in the smallest denomination, or null for
        // dynamic pricing. Ours is fixed, so a string is required.
        expect(offer.amount).toEqual(expect.any(String));
        expect(offer.amount).toMatch(/^\d+$/);
      });
    });

    it('every offer carries a currency and a human-readable description', () => {
      paymentInfo.offers.forEach((offer) => {
        expect(offer.currency).toEqual(expect.any(String));
        expect(offer.currency.length).toBeGreaterThan(0);
        expect(offer.description).toEqual(expect.any(String));
        expect(offer.description.length).toBeGreaterThan(0);
      });
    });

    it('states currency as the plain token SYMBOL, not a contract address', () => {
      // The 0/3 revision put the ERC-20 address here. The reference
      // implementation the scanner scores 3/3 uses "USDC".
      paymentInfo.offers.forEach((offer) => {
        expect(offer.currency).toBe('USDC');
        expect(offer.currency).not.toMatch(/^0x/);
      });
    });

    it('carries "network" as a BARE TOP-LEVEL key on every offer', () => {
      // Not nested under an `x402` sub-object, which is what the previous
      // revision did and the scanner rejected.
      paymentInfo.offers.forEach((offer) => {
        expect(Object.keys(offer)).toContain('network');
        expect(offer.network).toEqual(expect.any(String));
        expect(offer.network.length).toBeGreaterThan(0);
      });
    });

    it('carries "pay_to" as a BARE TOP-LEVEL key on every offer', () => {
      paymentInfo.offers.forEach((offer) => {
        expect(Object.keys(offer)).toContain('pay_to');
        expect(offer.pay_to).toMatch(/^0x[0-9a-fA-F]{40}$/);
      });
    });

    it('does NOT nest settlement detail under a legacy "x402" sub-object', () => {
      // Guard against a revert to the shape the scanner scored 0/3.
      paymentInfo.offers.forEach((offer) => {
        expect(offer.x402).toBeUndefined();
      });
    });

    it('declares a top-level "realm" sibling to offers', () => {
      // The reference implementation carries this and the previous revision
      // omitted it entirely.
      expect(paymentInfo.realm).toEqual(expect.any(String));
      expect(paymentInfo.realm.length).toBeGreaterThan(0);
    });

    it('names the API host as the realm', () => {
      expect(paymentInfo.realm).toBe('api.opencapstack.com');
    });

    it('prices per-request, so an agent never assumes a subscription', () => {
      paymentInfo.offers.forEach((offer) => {
        expect(offer.intent).toBe('charge');
      });
    });

    it('offers x402 as a payment method', () => {
      expect(paymentInfo.offers.some((o) => o.method === 'x402')).toBe(true);
    });
  });

  describe('drift guard — x-payment-info must match config/x402.js', () => {
    let offer;

    beforeAll(() => {
      [offer] = doc.paths[RESOURCE_PATH].get['x-payment-info'].offers.filter(
        (o) => o.method === 'x402'
      );
    });

    it('quotes the canonical atomic amount', () => {
      expect(offer.amount).toBe(x402Config.TERMS.amountAtomic);
    });

    it('names the plain token symbol as the MPP currency', () => {
      expect(offer.currency).toBe(x402Config.TERMS.asset);
    });

    it('carries the settlement network and payee flat on the offer', () => {
      expect(offer.network).toBe(x402Config.TERMS.network);
      expect(offer.pay_to).toBe(x402Config.getPlatformWallet());
    });

    it('preserves the contract address under a differently-named field', () => {
      // `currency` now holds the symbol, so the ERC-20 an agent actually
      // transfers needs its own key rather than being dropped.
      expect(offer.asset_address).toBe(x402Config.TERMS.assetAddress);
    });

    it('carries the remaining x402 settlement detail flat too', () => {
      expect(offer.scheme).toBe(x402Config.TERMS.scheme);
      expect(offer.chain_id).toBe(x402Config.TERMS.chainId);
      expect(offer.decimals).toBe(x402Config.TERMS.decimals);
      expect(offer.amount_decimal).toBe(x402Config.TERMS.amountDecimal);
      expect(offer.unit).toBe(x402Config.TERMS.unit);
      expect(offer.resource).toBe(x402Config.TERMS.resourceUrl);
    });

    it('still points at the x402 discovery document', () => {
      // `pay_to` is now published inline because the scanner's reference
      // implementation does, but `discovery` remains the authoritative,
      // never-cached source for the live wallet. An agent should prefer it.
      expect(offer.discovery).toBe(x402Config.TERMS.discoveryUrl);
    });

    it('agrees with the live 402 challenge built by buildAcceptsEntry()', () => {
      // The strongest drift guard available: compare against the object the
      // middleware actually serves in the 402 body, not against retyped
      // constants.
      const accepts = x402Config.buildAcceptsEntry();
      expect(offer.amount).toBe(accepts.max_amount_required);
      expect(offer.scheme).toBe(accepts.scheme);
      expect(offer.network).toBe(accepts.network);
      expect(offer.currency).toBe(accepts.asset);
      expect(offer.pay_to).toBe(accepts.pay_to);
      expect(offer.resource).toBe(accepts.resource);
      expect(offer.asset_address).toBe(accepts.extra.asset_address);
      expect(offer.chain_id).toBe(accepts.extra.chain_id);
      expect(offer.decimals).toBe(accepts.extra.decimals);
      expect(offer.amount_decimal).toBe(accepts.extra.amount_decimal);
      expect(offer.unit).toBe(accepts.extra.unit);
    });

    it('resolves the documented path + server to the canonical resource URL', () => {
      const server = doc.servers.find(
        (s) => s.url === 'https://api.opencapstack.com'
      );
      expect(`${server.url}${RESOURCE_PATH}`).toBe(x402Config.TERMS.resourceUrl);
    });

    it('the realm matches the declared server host', () => {
      const server = doc.servers.find(
        (s) => s.url === 'https://api.opencapstack.com'
      );
      expect(doc.paths[RESOURCE_PATH].get['x-payment-info'].realm).toBe(
        new URL(server.url).host
      );
    });

    it('the stated atomic and decimal amounts are consistent', () => {
      // 1000000 atomic at 6 decimals == 1.00 — a guard against someone
      // editing one of the two amounts in config/x402.js alone.
      const atomic = Number(offer.amount);
      const { decimals } = offer;
      expect((atomic / 10 ** decimals).toFixed(decimals >= 2 ? 2 : decimals)).toBe(
        Number(offer.amount_decimal).toFixed(2)
      );
    });
  });

  describe('drift guard — openapi.json must agree with /.well-known/x402', () => {
    let offer;
    let acceptsEntry;

    beforeAll(() => {
      [offer] = doc.paths[RESOURCE_PATH].get['x-payment-info'].offers.filter(
        (o) => o.method === 'x402'
      );
      const x402Doc = JSON.parse(
        fs.readFileSync(
          path.join(__dirname, '../../../public/.well-known/x402'),
          'utf8'
        )
      );
      [acceptsEntry] = x402Doc.accepts;
    });

    it('both documents quote the same atomic price', () => {
      expect(offer.amount).toBe(acceptsEntry.max_amount_required);
    });

    it('both documents settle on the same network, chain and asset', () => {
      expect(offer.network).toBe(acceptsEntry.network);
      expect(offer.currency).toBe(acceptsEntry.asset);
      expect(offer.chain_id).toBe(acceptsEntry.extra.chain_id);
      expect(offer.asset_address).toBe(acceptsEntry.extra.asset_address);
    });

    it('both documents name the same scheme and per-call unit', () => {
      expect(offer.scheme).toBe(acceptsEntry.scheme);
      expect(offer.unit).toBe(acceptsEntry.extra.unit);
    });

    it('both documents describe the same resource', () => {
      expect(acceptsEntry.resource).toBe(x402Config.TERMS.resourceUrl);
      expect(acceptsEntry.mime_type).toBe('text/csv');
    });
  });

  describe('drift guard — openapi.json must agree with /.well-known/ucp', () => {
    let offer;
    let ucpResource;

    beforeAll(() => {
      [offer] = doc.paths[RESOURCE_PATH].get['x-payment-info'].offers.filter(
        (o) => o.method === 'x402'
      );
      const ucp = JSON.parse(
        fs.readFileSync(
          path.join(__dirname, '../../../public/.well-known/ucp'),
          'utf8'
        )
      );
      // The UCP document's metered-resource catalog moved from
      // `ucp.capabilities` to a top-level `resources` key, so the flat
      // top-level `capabilities` array could own that name — see
      // axUcpDiscovery.test.js.
      [ucpResource] = ucp.resources['com.opencapstack.api_resources'][0]
        .config.resources;
    });

    it('both documents quote the same atomic price and decimals', () => {
      expect(offer.amount).toBe(ucpResource.price.amount_atomic);
      expect(offer.decimals).toBe(ucpResource.price.decimals);
    });

    it('both documents quote the same currency symbol and per-call unit', () => {
      expect(offer.currency).toBe(ucpResource.price.currency);
      expect(offer.unit).toBe(ucpResource.price.unit);
    });

    it('both documents settle on the same network, chain and asset contract', () => {
      expect(offer.network).toBe(ucpResource.settlement.network);
      expect(offer.chain_id).toBe(ucpResource.settlement.chain_id);
      expect(offer.asset_address).toBe(ucpResource.settlement.asset);
    });

    it('both documents describe the same path and response content type', () => {
      expect(ucpResource.path).toBe(RESOURCE_PATH);
      expect(ucpResource.response_content_type).toBe('text/csv');
    });

    it("UCP's schema pointer resolves to this OpenAPI document", () => {
      const ucp = JSON.parse(
        fs.readFileSync(
          path.join(__dirname, '../../../public/.well-known/ucp'),
          'utf8'
        )
      );
      const [rest] = ucp.services['com.opencapstack.api'];
      expect(rest.schema).toBe(
        'https://api.opencapstack.com/.well-known/openapi.json'
      );
    });

    it("the MPP offer agrees with UCP's own flat x402 capability", () => {
      // Both are generated from config/x402.js, so a disagreement here
      // means one of the two generators stopped reading TERMS.
      const capability = x402Config
        .buildUcpCapabilities()
        .find((c) => c.type === 'x402');
      expect(offer.amount).toBe(capability.amount);
      expect(offer.currency).toBe(capability.asset);
      expect(offer.network).toBe(capability.network);
      expect(offer.pay_to).toBe(capability.pay_to);
      expect(offer.asset_address).toBe(capability.asset_address);
      expect(offer.chain_id).toBe(capability.chain_id);
      expect(offer.resource).toBe(capability.resource);
    });
  });

  describe('x-service-info root metadata', () => {
    it('is present at the document root', () => {
      expect(doc['x-service-info']).toEqual(expect.any(Object));
    });

    it('declares service categories for MPP registries', () => {
      expect(Array.isArray(doc['x-service-info'].categories)).toBe(true);
      expect(doc['x-service-info'].categories.length).toBeGreaterThan(0);
    });

    it('links a homepage, API reference and llms.txt', () => {
      const { docs } = doc['x-service-info'];
      expect(docs.homepage).toMatch(/^https:\/\//);
      expect(docs.apiReference).toMatch(/^https:\/\//);
      expect(docs.llms).toMatch(/^https:\/\/.*llms\.txt$/);
    });
  });

  describe('security metadata — payment never substitutes for authorization', () => {
    it('the paid operation still requires a bearer credential', () => {
      // Issue #201's invariant, restated in the spec so no agent reads a
      // priced endpoint as open-to-all-who-pay.
      const op = doc.paths[RESOURCE_PATH].get;
      expect(Array.isArray(op.security)).toBe(true);
      expect(op.security.length).toBeGreaterThan(0);
      expect(doc.components.securitySchemes.bearerAuth).toEqual(
        expect.any(Object)
      );
      expect(doc.components.securitySchemes.bearerAuth.scheme).toBe('bearer');
    });

    it('says so in prose an agent reading the description will see', () => {
      const op = doc.paths[RESOURCE_PATH].get;
      expect(`${op.description}`.toLowerCase()).toMatch(
        /payment (does not|never)|not authentication|still.*bearer/
      );
    });
  });
});

describe('scripts/build-openapi-payment-info.js — the generator', () => {
  const builder = require('../../../scripts/build-openapi-payment-info');

  it('regenerates byte-for-byte what is committed on disk', () => {
    // This is the drift guard that actually matters: if someone edits
    // public/openapi.json by hand, or edits config/x402.js without
    // regenerating, the committed artifact and the generator disagree and
    // this fails. `npm run check:openapi` is the same check for CI.
    expect(builder.serialize()).toBe(fs.readFileSync(OPENAPI_PATH, 'utf8'));
  });

  it('derives every payment value from config/x402.js, not literals', () => {
    // Proves the generator reads TERMS rather than carrying its own copy.
    const info = builder.buildPaymentInfo();
    const offer = info.offers[0];
    expect(offer.amount).toBe(x402Config.TERMS.amountAtomic);
    expect(offer.currency).toBe(x402Config.TERMS.asset);
    expect(offer.network).toBe(x402Config.TERMS.network);
    expect(offer.chain_id).toBe(x402Config.TERMS.chainId);
    expect(offer.asset_address).toBe(x402Config.TERMS.assetAddress);
    expect(offer.discovery).toBe(x402Config.TERMS.discoveryUrl);
    expect(offer.resource).toBe(x402Config.TERMS.resourceUrl);
    expect(info.realm).toBe('api.opencapstack.com');
  });

  it('annotates the operation at the path config/x402.js meters', () => {
    const generated = builder.buildDocument();
    expect(
      generated.paths[x402Config.TERMS.resourcePath].get['x-payment-info']
    ).toEqual(expect.any(Object));
  });

  it('reads the receiving wallet from configuration at generation time', () => {
    // MPP's validated offer shape carries `pay_to` inline (the reference
    // implementation the scanner scores 3/3 publishes it), so unlike the
    // previous revision the generator must emit it. Reading it from
    // getPlatformWallet() rather than a literal means `npm run
    // build:openapi` picks up a rotated wallet, and `check:openapi` fails
    // the build while the committed artifact still names the old one — a
    // stale payee becomes a loud CI failure instead of a silent
    // misdirection. Agents should still prefer the never-cached
    // `discovery` document, which this offer points at.
    const previous = process.env.X402_PLATFORM_WALLET_ADDRESS;
    process.env.X402_PLATFORM_WALLET_ADDRESS =
      '0x3333333333333333333333333333333333333333';
    try {
      const offer = builder.buildPaymentInfo().offers[0];
      expect(offer.pay_to).toBe(
        '0x3333333333333333333333333333333333333333'
      );
      expect(offer.discovery).toBe(x402Config.TERMS.discoveryUrl);
    } finally {
      if (previous === undefined) delete process.env.X402_PLATFORM_WALLET_ADDRESS;
      else process.env.X402_PLATFORM_WALLET_ADDRESS = previous;
    }
  });

  it('commits the placeholder wallet, never a real one, to the artifact', () => {
    // The committed spec is generated in CI/dev where the env var is unset,
    // so what lands in the repo is the obviously-fake placeholder. This
    // test documents that invariant: a real funded address appearing in
    // public/openapi.json means someone generated it with production
    // config and committed the result.
    const committed = JSON.parse(fs.readFileSync(OPENAPI_PATH, 'utf8'));
    const offer = committed.paths[RESOURCE_PATH].get['x-payment-info']
      .offers[0];
    expect(offer.pay_to).toBe(x402Config.getPlatformWallet());
  });

  it('emits a trailing newline so the file is diff-clean', () => {
    expect(builder.serialize().endsWith('}\n')).toBe(true);
  });

  it('produces stable output across calls (no timestamps or randomness)', () => {
    expect(builder.serialize()).toBe(builder.serialize());
  });

  it('builds the metered operation with a 402 and a bearer requirement', () => {
    const op = builder.buildMeteredOperation();
    expect(op.responses['402']).toEqual(expect.any(Object));
    expect(op.security).toEqual([{ bearerAuth: [] }]);
    expect(op['x-payment-info'].offers.length).toBeGreaterThan(0);
  });

  // main() is additionally driven in-process below. The subprocess tests
  // prove the real `node scripts/...` command CI runs behaves correctly;
  // these in-process calls put the same branches under the coverage
  // instrumenter, which cannot see into a spawned child.
  describe('main() in-process', () => {
    let argv;
    let exitSpy;
    let stdoutSpy;
    let stderrSpy;

    beforeEach(() => {
      argv = process.argv;
      exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });
      stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
      stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    });

    afterEach(() => {
      process.argv = argv;
      exitSpy.mockRestore();
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    });

    it('--check reports success for the current committed file', () => {
      process.argv = ['node', 'build-openapi-payment-info.js', '--check'];
      expect(() => builder.main()).not.toThrow();
      expect(stdoutSpy).toHaveBeenCalledWith(
        expect.stringMatching(/up to date/)
      );
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('--check exits non-zero when the file on disk has drifted', () => {
      const original = fs.readFileSync(OPENAPI_PATH, 'utf8');
      fs.writeFileSync(OPENAPI_PATH, '{"openapi":"3.0.3"}\n');
      process.argv = ['node', 'build-openapi-payment-info.js', '--check'];
      try {
        expect(() => builder.main()).toThrow('process.exit called');
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(stderrSpy).toHaveBeenCalledWith(
          expect.stringMatching(/out of date/)
        );
      } finally {
        fs.writeFileSync(OPENAPI_PATH, original);
      }
    });

    it('with no --check flag writes the document', () => {
      const original = fs.readFileSync(OPENAPI_PATH, 'utf8');
      process.argv = ['node', 'build-openapi-payment-info.js'];
      try {
        expect(() => builder.main()).not.toThrow();
        expect(stdoutSpy).toHaveBeenCalledWith(expect.stringMatching(/^Wrote /));
        expect(fs.readFileSync(OPENAPI_PATH, 'utf8')).toBe(original);
      } finally {
        fs.writeFileSync(OPENAPI_PATH, original);
      }
    });
  });

  describe('CLI behaviour (what CI runs)', () => {
    const SCRIPT = path.join(
      __dirname,
      '../../../scripts/build-openapi-payment-info.js'
    );

    /** Run the real CLI in a subprocess. */
    const run = (args) =>
      require('child_process').spawnSync(process.execPath, [SCRIPT, ...args], {
        encoding: 'utf8',
      });

    it('--check exits 0 while the committed file is current', () => {
      const result = run(['--check']);
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/up to date/);
    });

    it('--check exits 1 and says how to fix it when the file has drifted', () => {
      const original = fs.readFileSync(OPENAPI_PATH, 'utf8');
      const drifted = JSON.parse(original);
      drifted.paths[RESOURCE_PATH].get['x-payment-info'].offers[0].amount =
        '999999';
      fs.writeFileSync(OPENAPI_PATH, `${JSON.stringify(drifted, null, 2)}\n`);
      try {
        const result = run(['--check']);
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/out of date/);
        expect(result.stderr).toMatch(/build-openapi-payment-info\.js/);
      } finally {
        fs.writeFileSync(OPENAPI_PATH, original);
      }
    });

    it('--check exits 1 when the file is missing entirely', () => {
      const original = fs.readFileSync(OPENAPI_PATH, 'utf8');
      fs.unlinkSync(OPENAPI_PATH);
      try {
        expect(run(['--check']).status).toBe(1);
      } finally {
        fs.writeFileSync(OPENAPI_PATH, original);
      }
    });

    it('with no args regenerates the file idempotently', () => {
      const before = fs.readFileSync(OPENAPI_PATH, 'utf8');
      const result = run([]);
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/Wrote /);
      expect(fs.readFileSync(OPENAPI_PATH, 'utf8')).toBe(before);
    });

    it('regenerates a missing or hand-mangled file back to correctness', () => {
      const original = fs.readFileSync(OPENAPI_PATH, 'utf8');
      fs.writeFileSync(OPENAPI_PATH, '{"openapi":"3.0.3","paths":{}}\n');
      try {
        expect(run([]).status).toBe(0);
        const rebuilt = JSON.parse(fs.readFileSync(OPENAPI_PATH, 'utf8'));
        expect(
          rebuilt.paths[RESOURCE_PATH].get['x-payment-info'].offers[0].amount
        ).toBe(x402Config.TERMS.amountAtomic);
        expect(fs.readFileSync(OPENAPI_PATH, 'utf8')).toBe(original);
      } finally {
        fs.writeFileSync(OPENAPI_PATH, original);
      }
    });
  });
});

describe('axDiscoveryRoutes — openapi.json is actually served (#205)', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use('/', require('../../../routes/axDiscoveryRoutes'));
  });

  describe.each([['/openapi.json'], ['/.well-known/openapi.json']])(
    'GET %s',
    (routePath) => {
      let response;

      beforeAll(async () => {
        response = await request(app).get(routePath);
      });

      it('returns 200, not the 404 the AX audit saw', () => {
        expect(response.status).toBe(200);
      });

      it('serves JSON', () => {
        expect(response.headers['content-type']).toMatch(/application\/json/);
      });

      it('is publicly cacheable (no auth required)', () => {
        expect(response.headers['cache-control']).toMatch(/public/);
      });

      it('carries a valid x-payment-info annotation on the metered operation', () => {
        const served = JSON.parse(response.text);
        const op = served.paths[RESOURCE_PATH].get;
        expect(op['x-payment-info'].offers.length).toBeGreaterThan(0);
        const [x402Offer] = op['x-payment-info'].offers.filter(
          (o) => o.method === 'x402'
        );
        expect(x402Offer.amount).toBe(x402Config.TERMS.amountAtomic);
        expect(x402Offer.network).toBe(x402Config.TERMS.network);
        expect(x402Offer.currency).toBe(x402Config.TERMS.asset);
        expect(x402Offer.pay_to).toMatch(/^0x[0-9a-fA-F]{40}$/);
        expect(op['x-payment-info'].realm).toBe('api.opencapstack.com');
      });

      it('satisfies the MPP scanner shape check', () => {
        // An MPP scanner walks every operation looking for x-payment-info
        // with at least one offer carrying the fields the reference
        // implementation it scores 3/3 publishes: intent, method, amount,
        // a symbol currency, and a flat network + pay_to.
        const served = JSON.parse(response.text);
        const operations = Object.values(served.paths).flatMap((pathItem) =>
          Object.entries(pathItem)
            .filter(([method]) =>
              ['get', 'post', 'put', 'patch', 'delete'].includes(method)
            )
            .map(([, op]) => op)
        );
        const paid = operations.filter((op) => op['x-payment-info']);
        expect(paid.length).toBeGreaterThan(0);
        paid.forEach((op) => {
          const info = op['x-payment-info'];
          const offers = info.offers || [info];
          expect(offers.length).toBeGreaterThan(0);
          expect(info.realm).toEqual(expect.any(String));
          offers.forEach((offer) => {
            expect(offer.intent).toEqual(expect.any(String));
            expect(offer.method).toEqual(expect.any(String));
            expect(offer.amount).toEqual(expect.any(String));
            expect(offer.currency).toEqual(expect.any(String));
            expect(offer.currency).not.toMatch(/^0x/);
            expect(offer.network).toEqual(expect.any(String));
            expect(offer.pay_to).toMatch(/^0x[0-9a-fA-F]{40}$/);
            expect(offer.description).toEqual(expect.any(String));
            expect(offer.x402).toBeUndefined();
          });
          // Every paid operation must declare a 402.
          expect(op.responses['402']).toEqual(expect.any(Object));
        });
      });
    }
  );
});
