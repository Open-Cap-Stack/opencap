'use strict';

/**
 * Issue #1702 — `/.well-known/x402` still advertises the placeholder wallet
 * with no unavailability signal, while `/.well-known/ucp` on the SAME build
 * correctly reports `available: false`.
 *
 * ## It is not deploy lag
 *
 * #1702 was filed as a deploy-lag report: production looked like it was behind
 * #1693's merge commit (12405299). It was not. Checked live against production
 * running 3b6a9c25 — comfortably past that merge — the two discovery documents
 * DISAGREED on the same deployed commit:
 *
 *     $ curl -s https://api.opencapstack.com/.well-known/ucp   # x402 capability
 *     ... "available": false, "unavailable_reason": "No platform wallet ..."
 *
 *     $ curl -s https://api.opencapstack.com/.well-known/x402
 *     { "accepts": [ { "pay_to": "0x0000000000000000000000000000000000000402",
 *                      ... } ] }                 # no guard of any kind
 *
 * So #1693 closed three seams and left a fourth. This file is that fourth one.
 *
 * ## Why #1693 missed it, which is the reusable part
 *
 * #1693 put the gate inside `buildUcpX402Capability()` and its own tests called
 * that builder DIRECTLY. Its header even claims the builder feeds "both
 * /.well-known/ucp and /.well-known/x402". It does not. Reading
 * routes/axDiscoveryRoutes.js: `/.well-known/ucp` delegates to
 * `buildUcpCapabilities()`, but `/.well-known/x402` never calls a builder at
 * all — it reads the static file and stamps `getPlatformWallet()` straight
 * into every `accepts[].pay_to`. A test that exercises the builder can
 * therefore never see this route, no matter how thorough it is.
 *
 * Same shape as #1694: a guard verified at the layer that has it, and a second
 * path to the same exposure that no test crossed. So these tests drive the
 * REAL ROUTE through supertest rather than calling any builder.
 *
 * ## Why the exposure is worse here than at the metered endpoint
 *
 * The 402 path already fails closed with a 503 (#1693, verified live). An agent
 * that reads discovery first — the normal and CORRECT flow for agent commerce —
 * never requests the metered endpoint at all. It learns the address from this
 * document and pays. The better-behaved the client, the worse the outcome,
 * which is #1652's finding reproduced one document over.
 *
 * ## What is NOT done here
 *
 * The entry stays PUBLISHED and `pay_to` stays populated. #1693 learned this
 * the expensive way: omitting the capability broke 43 tests across 4 suites
 * because the AX-audit discovery contract asserts its presence and every field,
 * and `tests/unit/routes/axX402Discovery.test.js` requires `pay_to` to be a
 * non-empty, syntactically valid EVM address equal to `getPlatformWallet()`.
 * Breaking discovery compliance to fix a payment bug is the wrong trade. The
 * signal an agent acts on is `available`, exactly as in the UCP document.
 */

process.env.SKIP_DB_SETUP = 'true';

const request = require('supertest');
const express = require('express');

const x402Config = require('../../config/x402');

const PLACEHOLDER = '0x0000000000000000000000000000000000000402';
const REAL_WALLET = '0xAbC1230000000000000000000000000000009999';

const ENV_KEY = 'X402_PLATFORM_WALLET_ADDRESS';
let savedEnv;

const buildApp = () => {
  const app = express();
  app.use('/', require('../../routes/axDiscoveryRoutes'));
  return app;
};

const getX402 = async () => {
  const res = await request(buildApp()).get('/.well-known/x402');
  return { res, doc: JSON.parse(res.text) };
};

const getUcpX402Capability = async () => {
  const res = await request(buildApp()).get('/.well-known/ucp');
  const doc = JSON.parse(res.text);
  return (doc.capabilities || []).find((c) => c.type === 'x402');
};

beforeEach(() => {
  savedEnv = process.env[ENV_KEY];
  delete process.env[ENV_KEY];
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = savedEnv;
});

describe('#1702 the premise — the two documents must not disagree', () => {
  it('reproduces the live divergence: UCP guards, x402 does not', async () => {
    // THE BUG, stated as the relationship rather than as one document's
    // contents. Pre-fix the UCP capability says available:false while the
    // x402 document hands out the same placeholder with no qualification.
    const capability = await getUcpX402Capability();
    const { doc } = await getX402();

    expect(capability.available).toBe(false); // #1693 fixed this one

    // ...and the sibling document must agree. Pre-fix `available` is undefined.
    expect(doc.accepts[0].available).toBe(false);
  });

  it('the placeholder is what makes the unset state detectable', async () => {
    // Anti-vacuity: if the env var were somehow set in this environment, every
    // assertion below would pass for the wrong reason.
    expect(x402Config.isPlatformWalletConfigured()).toBe(false);
    expect(x402Config.getPlatformWallet()).toBe(PLACEHOLDER);
  });
});

describe('#1702 GET /.well-known/x402 must not advertise an unpayable address', () => {
  it('marks every accepts entry UNAVAILABLE when no wallet is configured', async () => {
    const { res, doc } = await getX402();

    expect(res.status).toBe(200);
    expect(doc.accepts.length).toBeGreaterThan(0);
    doc.accepts.forEach((entry) => {
      expect(entry.available).toBe(false);
    });
  });

  it('tells the agent in words not to send funds', async () => {
    // `available: false` is the machine signal; an LLM-driven agent reads the
    // prose. #1652's whole failure mode was a correct client acting on a
    // document that never said "do not pay".
    const { doc } = await getX402();

    doc.accepts.forEach((entry) => {
      expect(typeof entry.unavailable_reason).toBe('string');
      expect(entry.unavailable_reason).toMatch(/do NOT send funds/i);
    });
  });

  it('uses the SAME wording as the UCP capability, so the documents cannot drift', async () => {
    // The #203 drift-guard principle applied to the new field: two documents
    // describing one wallet state must not describe it differently.
    const capability = await getUcpX402Capability();
    const { doc } = await getX402();

    expect(doc.accepts[0].unavailable_reason).toBe(capability.unavailable_reason);
  });
});

describe('#1702 a configured wallet must behave exactly as before', () => {
  beforeEach(() => {
    process.env[ENV_KEY] = REAL_WALLET;
  });

  it('marks the entry AVAILABLE and emits no unavailable_reason', async () => {
    const { doc } = await getX402();

    doc.accepts.forEach((entry) => {
      expect(entry.available).toBe(true);
      expect(entry).not.toHaveProperty('unavailable_reason');
    });
  });

  it('still substitutes the real wallet over the static placeholder', async () => {
    // The route's original job, which this change must not disturb.
    const { doc } = await getX402();

    expect(doc.accepts[0].pay_to).toBe(REAL_WALLET);
    expect(doc.accepts[0].pay_to).not.toBe(PLACEHOLDER);
  });

  it('agrees with the UCP capability on availability in the configured case too', async () => {
    const capability = await getUcpX402Capability();
    const { doc } = await getX402();

    expect(capability.available).toBe(true);
    expect(doc.accepts[0].available).toBe(true);
  });
});

/**
 * #1693's expensive lesson, pinned so it is not relearned: the fix must not
 * reach for omission or refusal. Discovery compliance is a separate contract
 * from payment safety, and breaking the first to fix the second cost 43 tests
 * across 4 suites last time.
 */
describe('#1702 the discovery contract survives the guard', () => {
  it('still serves 200 with JSON, unauthenticated, when no wallet is configured', async () => {
    const { res } = await getX402();

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });

  it('still publishes a non-empty accepts array (the AX-audit shape check)', async () => {
    const { doc } = await getX402();

    expect(doc.x402_version).toBe(1);
    expect(Array.isArray(doc.accepts)).toBe(true);
    expect(
      doc.accepts.some((e) => e.scheme && e.network && e.asset && e.pay_to)
    ).toBe(true);
  });

  it('still carries a syntactically valid EVM pay_to — blanking it is not the fix', async () => {
    // axX402Discovery.test.js asserts this directly. An empty or omitted
    // pay_to would fail the scanner and is a WORSE signal than a flagged
    // placeholder: the agent cannot tell "misconfigured" from "malformed".
    const { doc } = await getX402();

    expect(doc.accepts[0].pay_to).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(doc.accepts[0].pay_to).toBe(x402Config.getPlatformWallet());
  });

  it('leaves every commerce term untouched', async () => {
    // The guard adds fields; it must not edit price, asset or resource, which
    // the #203 drift guard holds in lockstep with /.well-known/ucp.
    const { doc } = await getX402();
    const entry = doc.accepts[0];

    expect(entry.scheme).toBe('exact');
    expect(entry.network).toBe('base');
    expect(entry.asset).toBe('USDC');
    expect(entry.max_amount_required).toBe('1000000');
    expect(entry.resource).toBe('https://api.opencapstack.com/api/v1/exports/cap-table');
    expect(entry.extra.chain_id).toBe(8453);
  });
});

/**
 * The ratchet. #1693 guarded the builder and this route reached the same
 * exposure without one, so the check that matters is not "is the builder
 * guarded" but "does any public path hand out an unguarded wallet".
 */
describe('#1702 ratchet: no discovery route emits a bare placeholder', () => {
  it('no public discovery document names the placeholder without flagging it', async () => {
    const app = buildApp();

    for (const route of ['/.well-known/x402', '/.well-known/ucp']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).get(route);
      const body = res.text;

      if (!body.includes(PLACEHOLDER)) continue;

      // If the placeholder appears at all, the document MUST also carry the
      // unavailability signal somewhere in the same payload. A document that
      // names it silently is #1652 / #1702 all over again.
      expect(body).toMatch(/"available"\s*:\s*false/);
      expect(body).toMatch(/do NOT send funds/i);
    }
  });
});
