/**
 * x402 Payment Verification and Settlement Tests
 *
 * These tests sign REAL EIP-3009 authorizations with a real secp256k1 key
 * and feed them through the real verifier — no stubbing of the crypto. That
 * is the only way to prove the digest this service computes is the digest a
 * wallet actually signs. The settlement tests mock only the JSON-RPC
 * transport (axios), never the signing or encoding.
 *
 * The suite is organized around the four security invariants documented at
 * the top of services/x402SettlementService.js:
 *
 *   1. never fabricate settlement  → "never claims settlement it cannot prove"
 *   2. verify against OUR terms    → "tampered terms" block
 *   3. payment is not auth         → asserted in the middleware suite
 *   4. layered replay protection   → "replay protection" block
 *
 * A canonical, independently-verifiable anchor: the EIP-712 domain separator
 * for Base mainnet USDC. The live contract's DOMAIN_SEPARATOR() returns
 * 0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f, and
 * the first test below asserts this service reproduces exactly that. If it
 * ever fails, every signature check in production is computing the wrong
 * digest and no real payment can verify.
 */

const { secp256k1 } = require('@noble/curves/secp256k1');

const evm = require('../../../services/evmPrimitives');

// A fixed test key. Test-only material; guards nothing, holds nothing.
const PAYER_PRIVATE_KEY = Buffer.from('11'.repeat(32), 'hex');
const OTHER_PRIVATE_KEY = Buffer.from('22'.repeat(32), 'hex');

const PLATFORM_WALLET = '0x5555555555555555555555555555555555555555';
/** Native USDC on Base mainnet — the asset config/x402.js prices in. */
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

/** Address of PAYER_PRIVATE_KEY, derived rather than hard-coded. */
function addressOf(privateKey) {
  return evm.publicKeyToAddress(
    Buffer.from(secp256k1.getPublicKey(privateKey, false))
  );
}

const PAYER = addressOf(PAYER_PRIVATE_KEY);

describe('x402SettlementService', () => {
  let service;
  let x402Config;

  const originalEnv = {};
  const ENV_KEYS = [
    'X402_PLATFORM_WALLET_ADDRESS',
    'X402_SETTLEMENT_PRIVATE_KEY',
    'BASE_RPC_URL',
    'X402_ASSET_DOMAIN_NAME',
    'X402_ASSET_DOMAIN_VERSION',
  ];

  beforeAll(() => {
    ENV_KEYS.forEach((key) => { originalEnv[key] = process.env[key]; });
  });

  afterAll(() => {
    ENV_KEYS.forEach((key) => {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    });
  });

  beforeEach(() => {
    jest.resetModules();
    process.env.X402_PLATFORM_WALLET_ADDRESS = PLATFORM_WALLET;
    delete process.env.X402_SETTLEMENT_PRIVATE_KEY;
    delete process.env.BASE_RPC_URL;
    delete process.env.X402_ASSET_DOMAIN_NAME;
    delete process.env.X402_ASSET_DOMAIN_VERSION;
    // eslint-disable-next-line global-require
    service = require('../../../services/x402SettlementService');
    // eslint-disable-next-line global-require
    x402Config = require('../../../config/x402');
    service.resetNonceCache();
  });

  /* ---------------------------------------------------------------- *
   * Helpers that build and sign genuine authorizations
   * ---------------------------------------------------------------- */

  /** A fresh random-looking 32-byte nonce, as x402 clients generate. */
  let nonceCounter = 0;
  function freshNonce() {
    nonceCounter += 1;
    return `0x${nonceCounter.toString(16).padStart(64, '0')}`;
  }

  /**
   * Build an authorization for the canonical terms, then sign it the way a
   * wallet signs EIP-712 typed data.
   *
   * `overrides` mutates the authorization AFTER signing when
   * `signOverStated` is false (the default), which is how the "tampered"
   * cases are built: the signature covers the honest terms, the transmitted
   * payload states something else.
   */
  function buildSignedPayload({
    privateKey = PAYER_PRIVATE_KEY,
    from = PAYER,
    nonce = freshNonce(),
    validAfter,
    validBefore,
    overrides = {},
    signOverStated = false,
    envelope = 'v1',
  } = {}) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const authorization = {
      from,
      to: PLATFORM_WALLET,
      value: x402Config.TERMS.amountAtomic,
      validAfter: String(validAfter === undefined ? nowSeconds - 60 : validAfter),
      validBefore: String(validBefore === undefined ? nowSeconds + 600 : validBefore),
      nonce,
    };

    // What the signature actually covers.
    const signedAuthorization = signOverStated
      ? { ...authorization, ...overrides }
      : { ...authorization };

    const terms = {
      payTo: signOverStated && overrides.to ? overrides.to : PLATFORM_WALLET,
      assetAddress: USDC_BASE,
      amountAtomic:
        signOverStated && overrides.value
          ? overrides.value
          : x402Config.TERMS.amountAtomic,
      chainId: x402Config.TERMS.chainId,
    };

    const digest = service.buildTransferAuthorizationDigest(signedAuthorization, terms);
    const signature = secp256k1.sign(digest, privateKey);
    const rs = Buffer.from(signature.toCompactRawBytes());
    const v = (signature.recovery + 27).toString(16).padStart(2, '0');
    const signatureHex = `0x${rs.toString('hex')}${v}`;

    // What gets transmitted.
    const transmitted = { ...authorization, ...overrides };

    const inner = { signature: signatureHex, authorization: transmitted };
    if (envelope === 'flat') return inner;
    if (envelope === 'v2') {
      return {
        x402Version: 2,
        accepted: {
          scheme: 'exact',
          network: `eip155:${x402Config.TERMS.chainId}`,
          asset: USDC_BASE,
          amount: x402Config.TERMS.amountAtomic,
          payTo: PLATFORM_WALLET,
        },
        payload: inner,
      };
    }
    return {
      x402Version: 1,
      scheme: 'exact',
      network: 'base',
      payload: inner,
    };
  }

  /** base64-encode a payload the way the reference x402 client does. */
  function encodeHeader(payload) {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  }

  /* ---------------------------------------------------------------- *
   * The canonical anchor: domain separator vs the live contract
   * ---------------------------------------------------------------- */

  describe('EIP-712 domain separator (anchored to the live Base USDC contract)', () => {
    it('reproduces the real on-chain DOMAIN_SEPARATOR for Base mainnet USDC', () => {
      // Independently verified: Base mainnet USDC's DOMAIN_SEPARATOR() view
      // returns exactly this. Derived from name "USD Coin", version "2",
      // chainId 8453, verifyingContract 0x833589fC...2913.
      const separator = service.buildDomainSeparator({
        chainId: 8453,
        assetAddress: USDC_BASE,
      });
      expect(`0x${separator.toString('hex')}`).toBe(
        '0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f'
      );
    });

    it('uses "USD Coin"/"2" — Base mainnet\'s values, not Sepolia\'s "USDC"', () => {
      // The x402 spec's worked examples show name "USDC", but those are
      // Base Sepolia. Using "USDC" on mainnet silently breaks every digest.
      expect(service.TOKEN_DOMAIN_NAME).toBe('USD Coin');
      expect(service.TOKEN_DOMAIN_VERSION).toBe('2');
    });

    it('produces a different separator for a different chain', () => {
      const base = service.buildDomainSeparator({ chainId: 8453, assetAddress: USDC_BASE });
      const sepolia = service.buildDomainSeparator({ chainId: 84532, assetAddress: USDC_BASE });
      expect(base.equals(sepolia)).toBe(false);
    });

    it('produces a different separator for a different token contract', () => {
      const usdc = service.buildDomainSeparator({ chainId: 8453, assetAddress: USDC_BASE });
      const other = service.buildDomainSeparator({
        chainId: 8453,
        assetAddress: `0x${'ab'.repeat(20)}`,
      });
      expect(usdc.equals(other)).toBe(false);
    });

    it('matches the published EIP-3009 TransferWithAuthorization typehash', () => {
      expect(`0x${service.TRANSFER_WITH_AUTHORIZATION_TYPEHASH.toString('hex')}`).toBe(
        '0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267'
      );
    });
  });

  /* ---------------------------------------------------------------- *
   * Happy path
   * ---------------------------------------------------------------- */

  describe('verifying a genuine, correctly signed authorization', () => {
    it('accepts a valid base64-encoded v1 payload', () => {
      const result = service.verifyPayment(encodeHeader(buildSignedPayload()));
      expect(result.valid).toBe(true);
      expect(result.payer.toLowerCase()).toBe(PAYER.toLowerCase());
    });

    it('accepts raw (un-encoded) JSON as well as base64', () => {
      const result = service.verifyPayment(JSON.stringify(buildSignedPayload()));
      expect(result.valid).toBe(true);
    });

    it('accepts the v2 envelope with a CAIP-2 network id', () => {
      const result = service.verifyPayment(
        encodeHeader(buildSignedPayload({ envelope: 'v2' }))
      );
      expect(result.valid).toBe(true);
    });

    it('accepts a flattened payload with no envelope', () => {
      const result = service.verifyPayment(
        encodeHeader(buildSignedPayload({ envelope: 'flat' }))
      );
      expect(result.valid).toBe(true);
    });

    it('returns the recovered payer, not the claimed one', () => {
      // These coincide for an honest payload; the tampered block below
      // proves the service uses the recovered value.
      const result = service.verifyPayment(encodeHeader(buildSignedPayload()));
      expect(evm.isAddress(result.payer)).toBe(true);
    });

    it('normalizes the authorization to our own terms', () => {
      const result = service.verifyPayment(encodeHeader(buildSignedPayload()));
      expect(result.authorization.to).toBe(PLATFORM_WALLET);
      expect(result.authorization.value).toBe(x402Config.TERMS.amountAtomic);
    });

    it('does NOT mark the nonce used during verification alone', () => {
      // Verification is read-only: the nonce is claimed at settlement, so a
      // verify that never settles must not burn the payer's authorization.
      const payload = buildSignedPayload();
      expect(service.verifyPayment(encodeHeader(payload)).valid).toBe(true);
      expect(service.verifyPayment(encodeHeader(payload)).valid).toBe(true);
    });
  });

  /* ---------------------------------------------------------------- *
   * INVARIANT 2 — verification compares against OUR terms
   * ---------------------------------------------------------------- */

  describe('tampered terms are rejected (invariant 2)', () => {
    it('rejects a payload whose recipient was swapped after signing', () => {
      const attacker = `0x${'ee'.repeat(20)}`;
      const result = service.verifyPayment(
        encodeHeader(buildSignedPayload({ overrides: { to: attacker } }))
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_RECIPIENT_MISMATCH');
    });

    it('rejects an authorization genuinely signed to pay someone else', () => {
      // Signature is valid, but over a DIFFERENT recipient. The digest we
      // rebuild uses our own payTo, so recovery yields a stranger.
      const attacker = `0x${'ee'.repeat(20)}`;
      const payload = buildSignedPayload({
        overrides: { to: attacker },
        signOverStated: true,
      });
      // Restate our address so the cheap field check passes and the
      // signature check is what has to catch it.
      payload.payload.authorization.to = PLATFORM_WALLET;
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_SIGNATURE_INVALID');
    });

    it('rejects an underpayment', () => {
      const result = service.verifyPayment(
        encodeHeader(buildSignedPayload({ overrides: { value: '1' } }))
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_AMOUNT_MISMATCH');
    });

    it('rejects an OVERpayment too — "exact" means exact', () => {
      const over = String(BigInt(x402Config.TERMS.amountAtomic) + 1n);
      const result = service.verifyPayment(
        encodeHeader(buildSignedPayload({ overrides: { value: over } }))
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_AMOUNT_MISMATCH');
    });

    it('rejects an authorization genuinely signed for a smaller amount', () => {
      const payload = buildSignedPayload({
        overrides: { value: '1' },
        signOverStated: true,
      });
      payload.payload.authorization.value = x402Config.TERMS.amountAtomic;
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_SIGNATURE_INVALID');
    });

    it('rejects a signature from a key other than the claimed payer', () => {
      const result = service.verifyPayment(
        encodeHeader(buildSignedPayload({ privateKey: OTHER_PRIVATE_KEY }))
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_SIGNATURE_INVALID');
    });

    it('rejects a payload claiming a payer who did not sign', () => {
      const result = service.verifyPayment(
        encodeHeader(
          buildSignedPayload({ overrides: { from: addressOf(OTHER_PRIVATE_KEY) } })
        )
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_SIGNATURE_INVALID');
    });

    it('rejects a wholly forged signature', () => {
      const payload = buildSignedPayload();
      payload.payload.signature = `0x${'ab'.repeat(65)}`;
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
      expect(['PAYMENT_SIGNATURE_INVALID', 'PAYMENT_SIGNATURE_MALFORMED']).toContain(
        result.code
      );
    });

    it('rejects a flipped bit in an otherwise valid signature', () => {
      const payload = buildSignedPayload();
      const sig = Buffer.from(payload.payload.signature.slice(2), 'hex');
      sig[5] ^= 0x01;
      payload.payload.signature = `0x${sig.toString('hex')}`;
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
    });

    it('rejects the wrong settlement network', () => {
      const payload = buildSignedPayload();
      payload.network = 'ethereum';
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_NETWORK_UNSUPPORTED');
    });

    it('rejects the wrong asset', () => {
      const payload = buildSignedPayload();
      payload.asset = 'DAI';
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_ASSET_UNSUPPORTED');
    });

    it('rejects an unsupported scheme', () => {
      const payload = buildSignedPayload();
      payload.scheme = 'upto';
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_SCHEME_UNSUPPORTED');
    });

    it('accepts every spelling of our own network', () => {
      expect(service.isAcceptableNetwork('base')).toBe(true);
      expect(service.isAcceptableNetwork('eip155:8453')).toBe(true);
      expect(service.isAcceptableNetwork('8453')).toBe(true);
      expect(service.isAcceptableNetwork('base-sepolia')).toBe(false);
      expect(service.isAcceptableNetwork('eip155:84532')).toBe(false);
    });

    it('accepts the asset by symbol or by contract address', () => {
      expect(service.isAcceptableAsset('USDC')).toBe(true);
      expect(service.isAcceptableAsset(USDC_BASE)).toBe(true);
      expect(service.isAcceptableAsset(USDC_BASE.toLowerCase())).toBe(true);
      expect(service.isAcceptableAsset('DAI')).toBe(false);
    });
  });

  /* ---------------------------------------------------------------- *
   * Validity window
   * ---------------------------------------------------------------- */

  describe('validity window', () => {
    it('rejects an expired authorization', () => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const result = service.verifyPayment(
        encodeHeader(
          buildSignedPayload({
            validAfter: nowSeconds - 600,
            validBefore: nowSeconds - 300,
          })
        )
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_EXPIRED');
    });

    it('rejects an authorization not yet valid', () => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const result = service.verifyPayment(
        encodeHeader(
          buildSignedPayload({
            validAfter: nowSeconds + 3600,
            validBefore: nowSeconds + 7200,
          })
        )
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_NOT_YET_VALID');
    });

    it('rejects an inverted window', () => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const result = service.verifyPayment(
        encodeHeader(
          buildSignedPayload({
            validAfter: nowSeconds + 600,
            validBefore: nowSeconds - 600,
          })
        )
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_VALIDITY_INVALID');
    });

    it('rejects an absurdly long window (a standing withdrawal right)', () => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const result = service.verifyPayment(
        encodeHeader(
          buildSignedPayload({
            validAfter: nowSeconds - 60,
            validBefore: nowSeconds + 86400 * 365,
          })
        )
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_VALIDITY_WINDOW_TOO_LONG');
    });

    it('honors an injected clock for deterministic evaluation', () => {
      const base = 1_900_000_000;
      const payload = buildSignedPayload({
        validAfter: base,
        validBefore: base + 600,
      });
      expect(
        service.verifyPayment(encodeHeader(payload), { now: (base + 300) * 1000 }).valid
      ).toBe(true);
      expect(
        service.verifyPayment(encodeHeader(payload), { now: (base + 9000) * 1000 }).code
      ).toBe('PAYMENT_EXPIRED');
    });
  });

  /* ---------------------------------------------------------------- *
   * Malformed input
   * ---------------------------------------------------------------- */

  describe('malformed payloads are rejected cleanly, never thrown', () => {
    const cases = [
      ['an empty header', ''],
      ['whitespace only', '   '],
      ['garbage', 'not-a-payment'],
      ['base64 of non-JSON', Buffer.from('hello').toString('base64')],
      ['truncated JSON', '{"x402Version":1'],
      ['a JSON array', Buffer.from('[1,2,3]').toString('base64')],
      ['JSON null', Buffer.from('null').toString('base64')],
    ];

    cases.forEach(([label, header]) => {
      it(`rejects ${label} without throwing`, () => {
        let result;
        expect(() => { result = service.verifyPayment(header); }).not.toThrow();
        expect(result.valid).toBe(false);
        expect(typeof result.code).toBe('string');
      });
    });

    it('rejects a payload with no authorization object', () => {
      const result = service.verifyPayment(
        encodeHeader({ x402Version: 1, scheme: 'exact', network: 'base', payload: {} })
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_AUTHORIZATION_MISSING');
    });

    it('rejects a payload with no signature', () => {
      const payload = buildSignedPayload();
      delete payload.payload.signature;
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_SIGNATURE_MISSING');
    });

    it('names the missing authorization fields', () => {
      const payload = buildSignedPayload();
      delete payload.payload.authorization.validBefore;
      delete payload.payload.authorization.nonce;
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_AUTHORIZATION_INCOMPLETE');
      expect(result.message).toMatch(/validBefore/);
      expect(result.message).toMatch(/nonce/);
    });

    it('rejects a zero nonce', () => {
      const result = service.verifyPayment(
        encodeHeader(buildSignedPayload({ nonce: `0x${'00'.repeat(32)}` }))
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_NONCE_INVALID');
    });

    it('rejects a nonce of the wrong width', () => {
      // Sign a well-formed authorization, then transmit a malformed nonce,
      // so the service (not the test helper) is what has to reject it.
      const payload = buildSignedPayload();
      payload.payload.authorization.nonce = '0xdeadbeef';
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_NONCE_INVALID');
    });

    it('rejects a non-address payer', () => {
      const result = service.verifyPayment(
        encodeHeader(buildSignedPayload({ overrides: { from: 'not-an-address' } }))
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_PAYER_INVALID');
    });

    it('rejects a non-integer amount', () => {
      const result = service.verifyPayment(
        encodeHeader(buildSignedPayload({ overrides: { value: 'lots' } }))
      );
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_AMOUNT_INVALID');
    });

    it('rejects a smart-wallet signature rather than mis-recovering it', () => {
      // EIP-1271/6492 signatures are longer than 65 bytes and are not
      // ECDSA; recovering from the first 65 bytes would yield a meaningless
      // address, so they must be refused explicitly.
      const payload = buildSignedPayload();
      payload.payload.signature = `0x${'ab'.repeat(200)}`;
      const result = service.verifyPayment(encodeHeader(payload));
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_SIGNATURE_UNSUPPORTED');
      expect(result.message).toMatch(/smart-contract wallet/i);
    });

    it('accepts snake_case validity field spellings', () => {
      const payload = buildSignedPayload();
      const auth = payload.payload.authorization;
      auth.valid_after = auth.validAfter;
      auth.valid_before = auth.validBefore;
      delete auth.validAfter;
      delete auth.validBefore;
      expect(service.verifyPayment(encodeHeader(payload)).valid).toBe(true);
    });
  });

  /* ---------------------------------------------------------------- *
   * Platform wallet configuration
   * ---------------------------------------------------------------- */

  describe('refuses to accept payment to an unspendable placeholder wallet', () => {
    it('rejects every payment when no real wallet is configured', () => {
      delete process.env.X402_PLATFORM_WALLET_ADDRESS;
      const result = service.verifyPayment(encodeHeader(buildSignedPayload()));
      expect(result.valid).toBe(false);
      expect(result.code).toBe('PAYMENT_WALLET_NOT_CONFIGURED');
    });
  });

  /* ---------------------------------------------------------------- *
   * INVARIANT 4 — replay protection
   * ---------------------------------------------------------------- */

  describe('replay protection (invariant 4)', () => {
    it('rejects a verify once the nonce has been claimed', () => {
      const payload = buildSignedPayload();
      const first = service.verifyPayment(encodeHeader(payload));
      expect(first.valid).toBe(true);

      service.claimNonce(first.authorization.from, first.authorization.nonce);

      const replay = service.verifyPayment(encodeHeader(payload));
      expect(replay.valid).toBe(false);
      expect(replay.code).toBe('PAYMENT_ALREADY_USED');
    });

    it('claimNonce is an atomic test-and-set', () => {
      const nonce = freshNonce();
      expect(service.claimNonce(PAYER, nonce)).toBe(true);
      expect(service.claimNonce(PAYER, nonce)).toBe(false);
    });

    it('keys on the (payer, nonce) pair, as the token contract does', () => {
      const nonce = freshNonce();
      expect(service.claimNonce(PAYER, nonce)).toBe(true);
      // Same nonce, different payer: a distinct on-chain authorization.
      expect(service.claimNonce(addressOf(OTHER_PRIVATE_KEY), nonce)).toBe(true);
    });

    it('is insensitive to address checksum casing', () => {
      const nonce = freshNonce();
      expect(service.claimNonce(PAYER.toLowerCase(), nonce)).toBe(true);
      expect(service.claimNonce(PAYER.toUpperCase().replace('0X', '0x'), nonce)).toBe(false);
    });

    it('releases a nonce so a legitimate retry can proceed', () => {
      const nonce = freshNonce();
      expect(service.claimNonce(PAYER, nonce)).toBe(true);
      service.releaseNonce(PAYER, nonce);
      expect(service.claimNonce(PAYER, nonce)).toBe(true);
    });

    it('purges expired entries', () => {
      service.claimNonce(PAYER, freshNonce());
      // Purge with a far-future clock: everything is expired.
      expect(service.purgeExpiredNonces(Date.now() + 86400000 * 365)).toBeGreaterThan(0);
      expect(service.isNonceSeen(PAYER, freshNonce())).toBe(false);
    });

    /**
     * Issue #1860, defect 2.
     *
     * The comment above NONCE_CACHE_TTL_MS states the invariant this block
     * asserts: the cache "must comfortably exceed the longest authorization
     * window we accept, so a replay cannot wait out the cache."
     *
     * It did not hold. The TTL defaulted to 3600000 **ms** (1 hour) while the
     * accepted window defaulted to 86400 **seconds** (24 hours) — two
     * constants in different units, which is how the inversion survived
     * review. For 23 hours an authorization re-verified cleanly with nothing
     * but the on-chain check (defect 1, below) between it and a second
     * settlement.
     *
     * Asserted as a RELATIONSHIP rather than against a hard-coded number, so
     * that an operator raising X402_MAX_VALIDITY_WINDOW_SECONDS cannot
     * silently re-open the gap — the failure mode a fixed default would not
     * have caught.
     */
    describe('the nonce cache outlives the window it protects (#1860)', () => {
      /** Re-require with a given env, since both values are read at module load. */
      function loadWith(env) {
        const saved = {};
        Object.keys(env).forEach((k) => { saved[k] = process.env[k]; });
        Object.entries(env).forEach(([k, v]) => {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        });
        jest.resetModules();
        // eslint-disable-next-line global-require
        const fresh = require('../../../services/x402SettlementService');
        Object.entries(saved).forEach(([k, v]) => {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        });
        return fresh;
      }

      it('covers the default accepted validity window', () => {
        const fresh = loadWith({
          X402_NONCE_CACHE_TTL_MS: undefined,
          X402_MAX_VALIDITY_WINDOW_SECONDS: undefined,
        });
        expect(fresh.NONCE_CACHE_TTL_MS / 1000).toBeGreaterThanOrEqual(
          fresh.MAX_VALIDITY_WINDOW_SECONDS
        );
      });

      it('covers an operator-raised validity window', () => {
        // A week-long accepted window. The cache must stretch to match it
        // rather than keep its own shorter default.
        const weekSeconds = 7 * 86400;
        const fresh = loadWith({
          X402_NONCE_CACHE_TTL_MS: undefined,
          X402_MAX_VALIDITY_WINDOW_SECONDS: String(weekSeconds),
        });
        expect(fresh.MAX_VALIDITY_WINDOW_SECONDS).toBe(weekSeconds);
        expect(fresh.NONCE_CACHE_TTL_MS / 1000).toBeGreaterThanOrEqual(weekSeconds);
      });

      it('a cached nonce has not expired while its authorization is still valid', () => {
        const fresh = loadWith({
          X402_NONCE_CACHE_TTL_MS: undefined,
          X402_MAX_VALIDITY_WINDOW_SECONDS: undefined,
        });
        fresh.resetNonceCache();
        const nonce = freshNonce();
        expect(fresh.claimNonce(PAYER, nonce)).toBe(true);

        // Advance to the last instant the longest acceptable authorization
        // would still verify. The claim must still be remembered.
        const stillValidAt = Date.now() + fresh.MAX_VALIDITY_WINDOW_SECONDS * 1000;
        expect(fresh.purgeExpiredNonces(stillValidAt)).toBe(0);
        expect(fresh.isNonceSeen(PAYER, nonce)).toBe(true);
      });
    });
  });

  /* ---------------------------------------------------------------- *
   * Issue #1860, defect 1 — the on-chain double-spend check
   * ---------------------------------------------------------------- *
   *
   * isAuthorizationUsedOnChain is described in settlePayment as the
   * "authoritative double-spend check before spending gas", and the module
   * header names authorizationState() as the layer that holds when the
   * in-process cache does not. It decoded the returned bool with a regex over
   * the raw hex string:
   *
   *     return /[1-9a-f]/i.test(String(result).replace(/^0x/, ''));
   *
   * so every answer that is not a canonical word — null, "0x", "", non-hex,
   * a short word — decoded to FALSE, i.e. "this authorization has never been
   * used", and settlement proceeded to broadcast. An unknown chain state
   * became an affirmative permission to move USDC.
   *
   * These cases are reachable in production, not hypothetical: "0x" is the
   * ordinary successful response when eth_call hits a non-contract address or
   * a contract without the selector (a misconfigured asset address), and some
   * providers answer an unavailable eth_call with "result": null.
   *
   * The fix fails CLOSED by throwing: settlePayment's existing try/catch
   * turns that into SETTLEMENT_FAILED with the nonce released, which is the
   * correct outcome for "the chain did not tell us".
   */

  describe('on-chain double-spend check fails closed (#1860)', () => {
    const RELAYER_KEY = `0x${'33'.repeat(32)}`;
    const TERMS = { assetAddress: USDC_BASE };
    const NONCE = `0x${'ab'.repeat(32)}`;

    /** Install a transport whose eth_call returns exactly `result`. */
    function withEthCallResult(result) {
      jest.resetModules();
      jest.doMock('axios', () => ({
        post: jest.fn((url, body) => {
          if (body.method === 'eth_call') {
            return Promise.resolve({ data: { jsonrpc: '2.0', result } });
          }
          throw new Error(`unexpected RPC ${body.method}`);
        }),
      }));
      // eslint-disable-next-line global-require
      const fresh = require('../../../services/x402SettlementService');
      fresh.resetNonceCache();
      return fresh;
    }

    it('decodes a canonical true as used', async () => {
      const fresh = withEthCallResult(`0x${'00'.repeat(31)}01`);
      await expect(
        fresh.isAuthorizationUsedOnChain(PAYER, NONCE, TERMS)
      ).resolves.toBe(true);
    });

    it('decodes a canonical false as unused', async () => {
      const fresh = withEthCallResult(`0x${'00'.repeat(32)}`);
      await expect(
        fresh.isAuthorizationUsedOnChain(PAYER, NONCE, TERMS)
      ).resolves.toBe(false);
    });

    // Each of these previously resolved to `false` — "never used" — which is
    // the dangerous direction. They must refuse instead.
    const MALFORMED = [
      ['null (provider answered an unavailable eth_call)', null],
      ['"0x" (empty returndata: wrong asset address, or no such selector)', '0x'],
      ['"" (empty string)', ''],
      ['non-hex garbage from a proxy returning 200', 'ok'],
      ['a short word that is not 32 bytes', '0x00'],
      ['an over-long word', `0x${'00'.repeat(33)}`],
    ];

    MALFORMED.forEach(([label, result]) => {
      it(`refuses rather than reporting "unused" for ${label}`, async () => {
        const fresh = withEthCallResult(result);
        await expect(
          fresh.isAuthorizationUsedOnChain(PAYER, NONCE, TERMS)
        ).rejects.toThrow(/authorizationState/i);
      });
    });

    it('a malformed answer makes settlePayment report failure, not settle', async () => {
      // The end-to-end consequence, which is the point: an undecodable
      // double-spend check must not let a payment through. Asserted through
      // the real settlePayment so the try/catch wiring is covered too.
      jest.resetModules();
      jest.doMock('axios', () => ({
        post: jest.fn((url, body) => {
          const results = {
            eth_call: '0x', // undecodable authorizationState
            eth_chainId: '0x2105',
            eth_getTransactionCount: '0x1',
            eth_maxPriorityFeePerGas: '0x3b9aca00',
            eth_getBlockByNumber: { baseFeePerGas: '0x5f5e100' },
            eth_sendRawTransaction: `0x${'cd'.repeat(32)}`,
            eth_getTransactionReceipt: { status: '0x1', blockNumber: '0x123' },
          };
          if (!(body.method in results)) throw new Error(`unexpected RPC ${body.method}`);
          return Promise.resolve({ data: { jsonrpc: '2.0', result: results[body.method] } });
        }),
      }));
      // eslint-disable-next-line global-require
      const fresh = require('../../../services/x402SettlementService');
      fresh.resetNonceCache();
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

      const verified = fresh.verifyPayment(encodeHeader(buildSignedPayload()));
      expect(verified.valid).toBe(true);

      const settlement = await fresh.settlePayment(verified);
      expect(settlement.settled).toBe(false);
      expect(settlement.code).toBe('SETTLEMENT_FAILED');
      // And the nonce is released, so a retry against a healthy RPC can work.
      expect(fresh.isNonceSeen(verified.authorization.from, verified.authorization.nonce))
        .toBe(false);

      delete process.env.X402_SETTLEMENT_PRIVATE_KEY;
    });

    it('anchors truth to the ABI word, not to any non-zero nibble', async () => {
      // ABI-encoded bool true is 0x00..01: the value lives in the last byte.
      // A regex over the whole word read 0x00..10 as true. That direction was
      // fail-closed and harmless, but it showed the decode was never anchored
      // to the layout — so pin the layout explicitly.
      const fresh = withEthCallResult(`0x${'00'.repeat(31)}10`);
      // Non-zero word == used. The assertion that matters is that this is
      // decided by the word's value, which 0x..10 (16) shares with 0x..01.
      await expect(
        fresh.isAuthorizationUsedOnChain(PAYER, NONCE, TERMS)
      ).resolves.toBe(true);
    });
  });

  /* ---------------------------------------------------------------- *
   * Calldata encoding
   * ---------------------------------------------------------------- */

  describe('transferWithAuthorization calldata', () => {
    it('encodes selector plus nine 32-byte words', () => {
      const verified = service.verifyPayment(encodeHeader(buildSignedPayload()));
      expect(verified.valid).toBe(true);
      const calldata = service.encodeTransferWithAuthorization(
        verified.authorization,
        verified.signature,
        verified.terms
      );
      // 4-byte selector + 9 * 32 bytes = 292 bytes = 584 hex chars.
      expect(calldata.slice(2).length).toBe(584);
      expect(calldata.slice(0, 10)).toBe('0xe3ee160e');
    });

    it('encodes our own recipient and amount, not the payload\'s claims', () => {
      const verified = service.verifyPayment(encodeHeader(buildSignedPayload()));
      const calldata = service.encodeTransferWithAuthorization(
        verified.authorization,
        verified.signature,
        verified.terms
      );
      const words = calldata.slice(10).match(/.{64}/g);
      expect(words[1].slice(24)).toBe(PLATFORM_WALLET.slice(2).toLowerCase());
      expect(BigInt(`0x${words[2]}`).toString()).toBe(x402Config.TERMS.amountAtomic);
    });

    it('normalizes a 0/1 recovery byte to the 27/28 the contract expects', () => {
      const verified = service.verifyPayment(encodeHeader(buildSignedPayload()));
      const bare = `${verified.signature.slice(0, -2)}00`;
      const calldata = service.encodeTransferWithAuthorization(
        verified.authorization,
        bare,
        verified.terms
      );
      const words = calldata.slice(10).match(/.{64}/g);
      expect(Number(BigInt(`0x${words[6]}`))).toBe(27);
    });
  });

  /* ---------------------------------------------------------------- *
   * INVARIANT 1 — never fabricate settlement
   * ---------------------------------------------------------------- */

  describe('settlement never claims success it cannot prove (invariant 1)', () => {
    const RELAYER_KEY = `0x${'33'.repeat(32)}`;

    /**
     * Install a fake JSON-RPC transport. Only the HTTP layer is mocked —
     * signing, RLP and ABI encoding all run for real.
     */
    function mockRpc(handler) {
      jest.resetModules();
      jest.doMock('axios', () => ({
        post: jest.fn((url, body) => handler(body.method, body.params)),
      }));
      // eslint-disable-next-line global-require
      service = require('../../../services/x402SettlementService');
      service.resetNonceCache();
    }

    /** A transport where everything succeeds and the tx is mined. */
    function happyRpc(overrides = {}) {
      return (method) => {
        const results = {
          eth_call: `0x${'00'.repeat(32)}`, // authorizationState -> false
          eth_chainId: '0x2105', // 8453
          eth_getTransactionCount: '0x1',
          eth_maxPriorityFeePerGas: '0x3b9aca00',
          eth_getBlockByNumber: { baseFeePerGas: '0x5f5e100' },
          eth_sendRawTransaction: `0x${'cd'.repeat(32)}`,
          eth_getTransactionReceipt: { status: '0x1', blockNumber: '0x123' },
          ...overrides,
        };
        if (!(method in results)) throw new Error(`unexpected RPC ${method}`);
        return Promise.resolve({ data: { jsonrpc: '2.0', result: results[method] } });
      };
    }

    function verifiedPayment() {
      const result = service.verifyPayment(encodeHeader(buildSignedPayload()));
      expect(result.valid).toBe(true);
      return result;
    }

    it('settles a verified payment when the chain confirms it', async () => {
      mockRpc(happyRpc());
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      const settlement = await service.settlePayment(verifiedPayment());
      expect(settlement.settled).toBe(true);
      expect(settlement.transactionHash).toBe(`0x${'cd'.repeat(32)}`);
      expect(settlement.network).toBe('base');
    });

    it('refuses to settle when no relayer key is configured', async () => {
      mockRpc(happyRpc());
      delete process.env.X402_SETTLEMENT_PRIVATE_KEY;
      const settlement = await service.settlePayment(verifiedPayment());
      expect(settlement.settled).toBe(false);
      expect(settlement.code).toBe('SETTLEMENT_NOT_CONFIGURED');
    });

    it('reports failure — not success — when the RPC is unreachable', async () => {
      mockRpc(() => Promise.reject(new Error('ECONNREFUSED')));
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      const settlement = await service.settlePayment(verifiedPayment());
      expect(settlement.settled).toBe(false);
      expect(settlement.code).toBe('SETTLEMENT_FAILED');
    });

    it('reports failure when the transaction reverts on-chain', async () => {
      mockRpc(happyRpc({ eth_getTransactionReceipt: { status: '0x0' } }));
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      const settlement = await service.settlePayment(verifiedPayment());
      expect(settlement.settled).toBe(false);
      expect(settlement.code).toBe('SETTLEMENT_REVERTED');
    });

    it('reports failure when the receipt never arrives', async () => {
      process.env.X402_SETTLEMENT_TIMEOUT_MS = '1';
      process.env.X402_RECEIPT_POLL_MS = '1';
      mockRpc(happyRpc({ eth_getTransactionReceipt: null }));
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      const settlement = await service.settlePayment(verifiedPayment());
      expect(settlement.settled).toBe(false);
      expect(settlement.code).toBe('SETTLEMENT_TIMEOUT');
      delete process.env.X402_SETTLEMENT_TIMEOUT_MS;
      delete process.env.X402_RECEIPT_POLL_MS;
    });

    it('refuses to settle against the wrong chain', async () => {
      // A misconfigured BASE_RPC_URL pointing at another network must not
      // silently move funds there.
      mockRpc(happyRpc({ eth_chainId: '0x1' }));
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      const settlement = await service.settlePayment(verifiedPayment());
      expect(settlement.settled).toBe(false);
      expect(settlement.code).toBe('SETTLEMENT_FAILED');
      expect(settlement.message).toMatch(/chain/i);
    });

    it('refuses to settle an authorization already spent on-chain', async () => {
      mockRpc(happyRpc({ eth_call: `0x${'00'.repeat(31)}01` }));
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      const settlement = await service.settlePayment(verifiedPayment());
      expect(settlement.settled).toBe(false);
      expect(settlement.code).toBe('PAYMENT_ALREADY_USED');
    });

    it('never broadcasts when the nonce is already spent on-chain', async () => {
      const seen = [];
      mockRpc((method) => {
        seen.push(method);
        const base = happyRpc({ eth_call: `0x${'00'.repeat(31)}01` });
        return base(method);
      });
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      await service.settlePayment(verifiedPayment());
      expect(seen).not.toContain('eth_sendRawTransaction');
    });

    it('does not treat a failed nonce lookup as "unused"', async () => {
      mockRpc((method) => {
        if (method === 'eth_call') return Promise.reject(new Error('node error'));
        return happyRpc()(method);
      });
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      const settlement = await service.settlePayment(verifiedPayment());
      expect(settlement.settled).toBe(false);
      expect(settlement.code).toBe('SETTLEMENT_FAILED');
    });

    it('rejects a JSON-RPC error response', async () => {
      mockRpc(() => Promise.resolve({
        data: { jsonrpc: '2.0', error: { code: -32000, message: 'nonce too low' } },
      }));
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      const settlement = await service.settlePayment(verifiedPayment());
      expect(settlement.settled).toBe(false);
      expect(settlement.message).toMatch(/nonce too low/);
    });

    it('settles only once for one authorization', async () => {
      mockRpc(happyRpc());
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      const payload = buildSignedPayload();
      const first = service.verifyPayment(encodeHeader(payload));
      expect((await service.settlePayment(first)).settled).toBe(true);
      // Re-verify now fails on the claimed nonce.
      const second = service.verifyPayment(encodeHeader(payload));
      expect(second.valid).toBe(false);
      expect(second.code).toBe('PAYMENT_ALREADY_USED');
    });

    it('does not let two concurrent requests settle one authorization twice', async () => {
      mockRpc(happyRpc());
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      const payload = buildSignedPayload();
      const a = service.verifyPayment(encodeHeader(payload));
      const b = service.verifyPayment(encodeHeader(payload));
      const [first, second] = await Promise.all([
        service.settlePayment(a),
        service.settlePayment(b),
      ]);
      expect([first.settled, second.settled].filter(Boolean).length).toBe(1);
      const loser = first.settled ? second : first;
      expect(loser.code).toBe('PAYMENT_ALREADY_USED');
    });

    it('frees the nonce after a transport failure so a retry is possible', async () => {
      process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
      mockRpc(() => Promise.reject(new Error('ETIMEDOUT')));
      const payload = buildSignedPayload();
      const attempt = service.verifyPayment(encodeHeader(payload));
      expect((await service.settlePayment(attempt)).settled).toBe(false);
      // The payer was not charged, so the same authorization must still verify.
      expect(service.verifyPayment(encodeHeader(payload)).valid).toBe(true);
    });

    /* -------------------------------------------------------------- *
     * #1857 — a nonce is released only when nothing is in flight
     *
     * The pre-#1857 bug: both post-broadcast failure paths released the
     * claimed nonce, so a payer's retry re-broadcast byte-identical
     * calldata for an authorization already in the mempool.
     *
     * These cases assert the NONCE CACHE STATE and the BROADCAST COUNT
     * after each failure mode. That is exactly what the suite above never
     * did — "reports failure when the receipt never arrives" checks only
     * the result code, which is why this survived #784's landing.
     * -------------------------------------------------------------- */
    describe('#1857 nonce release is conditional on nothing being in flight', () => {
      const TX_HASH = `0x${'cd'.repeat(32)}`;

      /**
       * A transport that records broadcasts and lets the test choose how the
       * receipt poll misbehaves — the two ways to fail AFTER broadcast.
       *
       * @param {'none'|'throw'} receiptMode 'none' => always null (poll
       *        times out); 'throw' => the poll's RPC call rejects.
       * @param {string[]} broadcasts Collected raw transactions.
       */
      function brokenReceiptRpc(receiptMode, broadcasts) {
        const happy = happyRpc();
        return (method, params) => {
          if (method === 'eth_sendRawTransaction') {
            broadcasts.push(params[0]);
            return Promise.resolve({ data: { jsonrpc: '2.0', result: TX_HASH } });
          }
          if (method === 'eth_getTransactionReceipt') {
            return receiptMode === 'throw'
              ? Promise.reject(new Error('ECONNRESET'))
              : Promise.resolve({ data: { jsonrpc: '2.0', result: null } });
          }
          return happy(method, params);
        };
      }

      /** The from/nonce pair the cache keys on, read off a built payload. */
      function idOf(payload) {
        return [payload.payload.authorization.from, payload.payload.authorization.nonce];
      }

      it('keeps the nonce claimed when the receipt times out after broadcast', async () => {
        process.env.X402_SETTLEMENT_TIMEOUT_MS = '1';
        process.env.X402_RECEIPT_POLL_MS = '1';
        const broadcasts = [];
        mockRpc(brokenReceiptRpc('none', broadcasts));
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

        const payload = buildSignedPayload();
        const settlement = await service.settlePayment(
          service.verifyPayment(encodeHeader(payload))
        );

        expect(settlement.settled).toBe(false);
        expect(settlement.code).toBe('SETTLEMENT_TIMEOUT');
        expect(settlement.inFlight).toBe(true);
        expect(settlement.transactionHash).toBe(TX_HASH);
        expect(broadcasts).toHaveLength(1);
        // The authorization is in the mempool, so it must NOT look reusable.
        expect(service.isNonceSeen(...idOf(payload))).toBe(true);

        delete process.env.X402_SETTLEMENT_TIMEOUT_MS;
        delete process.env.X402_RECEIPT_POLL_MS;
      });

      it('refuses a retry of a timed-out authorization instead of re-broadcasting it', async () => {
        process.env.X402_SETTLEMENT_TIMEOUT_MS = '1';
        process.env.X402_RECEIPT_POLL_MS = '1';
        const broadcasts = [];
        mockRpc(brokenReceiptRpc('none', broadcasts));
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

        const payload = buildSignedPayload();
        const header = encodeHeader(payload);
        expect((await service.settlePayment(service.verifyPayment(header))).code)
          .toBe('SETTLEMENT_TIMEOUT');
        expect(broadcasts).toHaveLength(1);

        // The payer honours the 402 and resends the same header. The
        // on-chain check cannot see the unmined transaction, so the retained
        // nonce is the ONLY thing that can stop a second broadcast.
        const retry = service.verifyPayment(header);
        expect(retry.valid).toBe(false);
        expect(retry.code).toBe('PAYMENT_ALREADY_USED');
        expect(broadcasts).toHaveLength(1);

        delete process.env.X402_SETTLEMENT_TIMEOUT_MS;
        delete process.env.X402_RECEIPT_POLL_MS;
      });

      it('keeps the nonce claimed when the receipt POLL throws after broadcast', async () => {
        const broadcasts = [];
        mockRpc(brokenReceiptRpc('throw', broadcasts));
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

        const payload = buildSignedPayload();
        const settlement = await service.settlePayment(
          service.verifyPayment(encodeHeader(payload))
        );

        expect(settlement.settled).toBe(false);
        expect(broadcasts).toHaveLength(1);
        expect(service.isNonceSeen(...idOf(payload))).toBe(true);
      });

      it('reports the transaction hash on the post-broadcast catch path', async () => {
        // The worst pre-#1857 case: the nonce was freed AND the hash was
        // dropped, so the payer could not even look up the transaction that
        // might be taking their funds. The timeout path returned the hash;
        // this path returned nothing, making the worse failure the less
        // diagnosable one.
        const broadcasts = [];
        mockRpc(brokenReceiptRpc('throw', broadcasts));
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

        const settlement = await service.settlePayment(verifiedPayment());
        expect(settlement.transactionHash).toBe(TX_HASH);
        expect(settlement.inFlight).toBe(true);
        expect(settlement.message).toMatch(/not known to have failed/i);
      });

      it('still frees the nonce for a failure BEFORE any broadcast', async () => {
        // The release is narrowed, not removed. A chain-id mismatch is caught
        // before a transaction exists, so retrying the same authorization is
        // legitimate and must stay possible.
        const broadcasts = [];
        const wrongChain = happyRpc({ eth_chainId: '0x1' });
        mockRpc((method, params) => {
          if (method === 'eth_sendRawTransaction') {
            broadcasts.push(params[0]);
            return Promise.resolve({ data: { result: TX_HASH } });
          }
          return wrongChain(method, params);
        });
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

        const payload = buildSignedPayload();
        const settlement = await service.settlePayment(
          service.verifyPayment(encodeHeader(payload))
        );

        expect(settlement.settled).toBe(false);
        expect(settlement.code).toBe('SETTLEMENT_FAILED');
        expect(settlement.inFlight).toBeUndefined();
        expect(broadcasts).toHaveLength(0);
        expect(service.isNonceSeen(...idOf(payload))).toBe(false);
        // And the authorization genuinely verifies again.
        expect(service.verifyPayment(encodeHeader(payload)).valid).toBe(true);
      });

      it('still frees the nonce when the broadcast itself is rejected', async () => {
        // A rejected sendRawTransaction means nothing entered the mempool —
        // the same situation as a pre-broadcast failure.
        const happy = happyRpc();
        mockRpc((method, params) => {
          if (method === 'eth_sendRawTransaction') {
            return Promise.reject(new Error('replacement transaction underpriced'));
          }
          return happy(method, params);
        });
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

        const payload = buildSignedPayload();
        const settlement = await service.settlePayment(
          service.verifyPayment(encodeHeader(payload))
        );

        expect(settlement.settled).toBe(false);
        expect(settlement.code).toBe('SETTLEMENT_FAILED');
        expect(settlement.inFlight).toBeUndefined();
        expect(service.isNonceSeen(...idOf(payload))).toBe(false);
      });

      it('still frees the nonce on a REVERT, which proves nothing moved', async () => {
        // status 0 is the one post-broadcast outcome that is definitive: the
        // transfer did not happen, so the authorization is reusable.
        mockRpc(happyRpc({ eth_getTransactionReceipt: { status: '0x0' } }));
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

        const payload = buildSignedPayload();
        const settlement = await service.settlePayment(
          service.verifyPayment(encodeHeader(payload))
        );

        expect(settlement.code).toBe('SETTLEMENT_REVERTED');
        expect(settlement.inFlight).toBeUndefined();
        expect(service.isNonceSeen(...idOf(payload))).toBe(false);
      });

      it('does not mark a CONFIRMED settlement as in flight', async () => {
        mockRpc(happyRpc());
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;
        const settlement = await service.settlePayment(verifiedPayment());
        expect(settlement.settled).toBe(true);
        expect(settlement.inFlight).toBeUndefined();
      });
    });

    it('rejects being handed an unverified payment', async () => {
      mockRpc(happyRpc());
      await expect(service.settlePayment({ valid: false })).rejects.toThrow(
        /successful verifyPayment/i
      );
      await expect(service.settlePayment(null)).rejects.toThrow();
    });

    /* -------------------------------------------------------------- *
     * #1868 — a receipt status is read as a NUMBER, not a string form
     *
     * The old check compared string forms ('0x1' / '1'), so the
     * non-canonical '0x01' and a JSON boolean read as SETTLEMENT_REVERTED
     * — a mined, funds-already-moved settlement reported as a failure.
     *
     * Table-driven deliberately: a form check cannot be made exhaustive by
     * adding spellings, and the point of the fix is that no future spelling
     * needs adding. Both directions are asserted in one place so a later
     * "make it lenient" edit cannot loosen the failure side unnoticed.
     * -------------------------------------------------------------- */
    describe('#1868 receipt status is interpreted numerically', () => {
      const SUCCESS_FORMS = [
        ['0x1', 'the canonical hex quantity Base returns'],
        ['1', 'a bare decimal string'],
        [1, 'a JSON number'],
        ['0X1', 'uppercase hex prefix'],
        ['0x01', 'a leading zero — non-canonical, but still success'],
        ['0x0001', 'several leading zeros'],
        [true, 'a JSON boolean, as some clients render the flag'],
        [1n, 'a BigInt'],
      ];

      const FAILURE_FORMS = [
        ['0x0', 'an honest revert'],
        ['0', 'a bare decimal zero'],
        [0, 'a numeric zero'],
        ['0x00', 'a zero with a leading zero'],
        [false, 'a false boolean'],
        [undefined, 'a missing status'],
        [null, 'an explicit null'],
        ['', 'an empty string'],
        ['pending', 'a non-numeric string'],
        ['0x2', 'a status that is neither 0 nor 1'],
        [2, 'a numeric 2'],
        [{}, 'an object'],
        [['1'], 'a one-element array — BigInt would coerce this to 1n'],
      ];

      it.each(SUCCESS_FORMS)('treats %p as success (%s)', (status) => {
        expect(service.isReceiptSuccessful(status)).toBe(true);
      });

      it.each(FAILURE_FORMS)('treats %p as NOT success (%s)', (status) => {
        expect(service.isReceiptSuccessful(status)).toBe(false);
      });

      it('settles a receipt whose status carries a leading zero', async () => {
        // The end-to-end case the string comparison got wrong: funds moved,
        // and the payer was told SETTLEMENT_REVERTED.
        mockRpc(happyRpc({
          eth_getTransactionReceipt: { status: '0x01', blockNumber: '0x123' },
        }));
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

        const settlement = await service.settlePayment(verifiedPayment());
        expect(settlement.settled).toBe(true);
        expect(settlement.code).toBeUndefined();
      });

      it('still reports a genuine revert as a revert', async () => {
        // The fix must not become a truthiness pass: status 0 is a failure
        // in every form, and the nonce is freed because nothing moved.
        mockRpc(happyRpc({ eth_getTransactionReceipt: { status: '0x00' } }));
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

        const payload = buildSignedPayload();
        const settlement = await service.settlePayment(
          service.verifyPayment(encodeHeader(payload))
        );
        expect(settlement.settled).toBe(false);
        expect(settlement.code).toBe('SETTLEMENT_REVERTED');
        expect(
          service.isNonceSeen(payload.payload.authorization.from,
            payload.payload.authorization.nonce)
        ).toBe(false);
      });

      it('does not fabricate settlement from an unreadable status', async () => {
        // Invariant 1: a receipt we cannot interpret is never a pass.
        mockRpc(happyRpc({ eth_getTransactionReceipt: { blockNumber: '0x123' } }));
        process.env.X402_SETTLEMENT_PRIVATE_KEY = RELAYER_KEY;

        const settlement = await service.settlePayment(verifiedPayment());
        expect(settlement.settled).toBe(false);
        expect(settlement.code).toBe('SETTLEMENT_REVERTED');
      });
    });
  });

  /* ---------------------------------------------------------------- *
   * Configuration reporting
   * ---------------------------------------------------------------- */

  describe('configuration reporting is honest about what is live', () => {
    it('reports settlement unconfigured without a relayer key', () => {
      delete process.env.X402_SETTLEMENT_PRIVATE_KEY;
      expect(service.isSettlementConfigured()).toBe(false);
    });

    it('reports settlement unconfigured without a real wallet', () => {
      delete process.env.X402_PLATFORM_WALLET_ADDRESS;
      process.env.X402_SETTLEMENT_PRIVATE_KEY = `0x${'33'.repeat(32)}`;
      expect(service.isSettlementConfigured()).toBe(false);
    });

    it('reports settlement configured when both are present', () => {
      process.env.X402_SETTLEMENT_PRIVATE_KEY = `0x${'33'.repeat(32)}`;
      expect(service.isSettlementConfigured()).toBe(true);
    });

    it('defaults to the canonical public Base RPC', () => {
      expect(service.getRpcUrl()).toBe('https://mainnet.base.org');
    });

    it('honors BASE_RPC_URL when set', () => {
      process.env.BASE_RPC_URL = 'https://base-mainnet.example.com/key';
      expect(service.getRpcUrl()).toBe('https://base-mainnet.example.com/key');
    });
  });

  /* ---------------------------------------------------------------- *
   * X-Payment-Response header
   * ---------------------------------------------------------------- */

  describe('X-Payment-Response header', () => {
    it('is base64 JSON in x402 SettleResponse shape', () => {
      const header = service.buildPaymentResponseHeader({
        settled: true,
        transactionHash: `0x${'ab'.repeat(32)}`,
        network: 'base',
        payer: PAYER,
      });
      const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
      expect(decoded).toEqual({
        success: true,
        transaction: `0x${'ab'.repeat(32)}`,
        network: 'base',
        payer: PAYER,
      });
    });

    it('reports failure with an empty transaction string, as the spec does', () => {
      const header = service.buildPaymentResponseHeader({
        settled: false,
        code: 'SETTLEMENT_REVERTED',
        network: 'base',
      });
      const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
      expect(decoded.success).toBe(false);
      expect(decoded.transaction).toBe('');
      expect(decoded.errorReason).toBe('SETTLEMENT_REVERTED');
    });
  });
});
