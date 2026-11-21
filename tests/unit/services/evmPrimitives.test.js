/**
 * EVM primitives tests.
 *
 * These assertions are the security argument for services/evmPrimitives.js
 * existing at all instead of a web3 dependency. Every hand-rolled piece is
 * pinned against a value published independently of this codebase:
 *
 *  - keccak256 against the NIST/Ethereum test vectors, AND explicitly
 *    against Node's own sha3-256 to prove the two are different functions
 *    (the single most dangerous substitution available here);
 *  - the EIP-712 domain typehash and the EIP-3009
 *    TransferWithAuthorization typehash against their published constants;
 *  - the transferWithAuthorization selector against its published value;
 *  - address derivation and signature recovery against a real
 *    sign -> recover round trip.
 *
 * If any of these drift, the verifier is computing a different digest than
 * the one wallets actually sign, and every signature check becomes
 * meaningless. Do not loosen them.
 */

const crypto = require('crypto');
const { secp256k1 } = require('@noble/curves/secp256k1');

const evm = require('../../../services/evmPrimitives');

describe('evmPrimitives: keccak256', () => {
  it('matches the published keccak256 vector for the empty input', () => {
    expect(evm.keccak256(Buffer.alloc(0)).toString('hex')).toBe(
      'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'
    );
  });

  it('matches the published keccak256 vector for "abc"', () => {
    expect(evm.keccak256(Buffer.from('abc')).toString('hex')).toBe(
      '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45'
    );
  });

  it('is NOT Node\'s sha3-256 — the two differ by a padding byte', () => {
    // This is the whole reason keccak256 comes from @noble rather than
    // crypto.createHash('sha3-256'): the NIST variant produces a
    // plausible-looking but completely wrong digest. If this ever passes,
    // someone has swapped the implementation for the wrong hash.
    const nistSha3 = crypto.createHash('sha3-256').update('').digest('hex');
    const keccak = evm.keccak256(Buffer.alloc(0)).toString('hex');
    expect(keccak).not.toBe(nistSha3);
    expect(nistSha3).toBe(
      'a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a'
    );
  });

  it('returns 32 bytes', () => {
    expect(evm.keccak256(Buffer.from('anything')).length).toBe(32);
  });
});

describe('evmPrimitives: published EIP typehashes and selectors', () => {
  it('derives the canonical EIP-712 domain typehash', () => {
    const typeHash = evm.keccak256(
      Buffer.from(
        'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'
      )
    );
    expect(`0x${typeHash.toString('hex')}`).toBe(
      '0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f'
    );
  });

  it('derives the canonical EIP-3009 TransferWithAuthorization typehash', () => {
    const typeHash = evm.keccak256(
      Buffer.from(
        'TransferWithAuthorization(address from,address to,uint256 value,'
        + 'uint256 validAfter,uint256 validBefore,bytes32 nonce)'
      )
    );
    expect(`0x${typeHash.toString('hex')}`).toBe(
      '0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267'
    );
  });

  it('derives the published transferWithAuthorization selector', () => {
    const selector = evm.functionSelector(
      'transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)'
    );
    expect(`0x${selector.toString('hex')}`).toBe('0xe3ee160e');
  });

  it('derives the published authorizationState selector', () => {
    const selector = evm.functionSelector('authorizationState(address,bytes32)');
    expect(`0x${selector.toString('hex')}`).toBe('0xe94a0102');
  });
});

describe('evmPrimitives: ABI word encoding', () => {
  it('encodes a uint256 as a 32-byte big-endian word', () => {
    expect(evm.encodeUint256('1000000').toString('hex')).toBe(
      '00000000000000000000000000000000000000000000000000000000000f4240'
    );
  });

  it('encodes a decimal string without precision loss beyond 2^53', () => {
    // Atomic token amounts can exceed Number.MAX_SAFE_INTEGER, so the
    // encoder must go through BigInt rather than Number.
    const huge = '9007199254740993'; // 2^53 + 1
    const encoded = evm.encodeUint256(huge);
    expect(BigInt(`0x${encoded.toString('hex')}`).toString()).toBe(huge);
  });

  it('left-pads an address to 32 bytes', () => {
    const encoded = evm.encodeAddress(
      '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
    );
    expect(encoded.length).toBe(32);
    expect(encoded.subarray(0, 12).equals(Buffer.alloc(12))).toBe(true);
    expect(encoded.subarray(12).toString('hex')).toBe(
      '833589fcd6edb6e08f4c7c32d4f71b54bda02913'
    );
  });

  it('passes a bytes32 through unchanged', () => {
    const nonce = `0x${'ab'.repeat(32)}`;
    expect(evm.encodeBytes32(nonce).toString('hex')).toBe('ab'.repeat(32));
  });

  it('rejects a negative uint256', () => {
    expect(() => evm.encodeUint256(-1)).toThrow(/negative/i);
  });

  it('rejects an address of the wrong length', () => {
    expect(() => evm.encodeAddress('0xdeadbeef')).toThrow(/20-byte/i);
  });

  it('rejects a bytes32 of the wrong length', () => {
    expect(() => evm.encodeBytes32('0xdeadbeef')).toThrow(/32 bytes/i);
  });

  it('rejects odd-length and non-hex input rather than truncating', () => {
    expect(() => evm.hexToBuffer('0xabc', 'nonce')).toThrow(/even-length/i);
    expect(() => evm.hexToBuffer('0xzz', 'nonce')).toThrow(/hex characters/i);
    expect(() => evm.hexToBuffer('', 'nonce')).toThrow();
  });
});

describe('evmPrimitives: address helpers', () => {
  it('accepts a well-formed address and rejects malformed ones', () => {
    expect(evm.isAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')).toBe(true);
    expect(evm.isAddress('833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')).toBe(false);
    expect(evm.isAddress('0xdeadbeef')).toBe(false);
    expect(evm.isAddress(null)).toBe(false);
    expect(evm.isAddress(12345)).toBe(false);
  });

  it('compares addresses ignoring EIP-55 checksum casing', () => {
    expect(
      evm.addressesEqual(
        '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
      )
    ).toBe(true);
  });

  it('never reports a malformed value as equal to anything', () => {
    expect(evm.addressesEqual('0xdeadbeef', '0xdeadbeef')).toBe(false);
    expect(evm.addressesEqual(null, null)).toBe(false);
    expect(evm.addressesEqual(undefined, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')).toBe(false);
  });

  it('reports different addresses as unequal', () => {
    expect(
      evm.addressesEqual(
        `0x${'11'.repeat(20)}`,
        `0x${'22'.repeat(20)}`
      )
    ).toBe(false);
  });
});

describe('evmPrimitives: signature recovery', () => {
  // A fixed test key so these assertions are deterministic. Test-only
  // material; it guards nothing and holds nothing.
  const PRIVATE_KEY = Buffer.from(
    '4646464646464646464646464646464646464646464646464646464646464646',
    'hex'
  );

  /** The address corresponding to PRIVATE_KEY, derived not hard-coded. */
  function signerAddress() {
    return evm.publicKeyToAddress(Buffer.from(secp256k1.getPublicKey(PRIVATE_KEY, false)));
  }

  /**
   * Sign a digest the way a wallet signs EIP-712 typed data: raw ECDSA over
   * the already-computed digest, serialized as r || s || v with v in 27/28.
   */
  function signDigest(digest, privateKey = PRIVATE_KEY) {
    const signature = secp256k1.sign(digest, privateKey);
    const rs = Buffer.from(signature.toCompactRawBytes());
    const v = (signature.recovery + 27).toString(16).padStart(2, '0');
    return `0x${rs.toString('hex')}${v}`;
  }

  it('recovers the signing address from a real signature (round trip)', () => {
    const digest = evm.keccak256(Buffer.from('a message to sign'));
    const signature = signDigest(digest);
    expect(evm.recoverAddressFromSignature(digest, signature)).toBe(signerAddress());
  });

  it('accepts the bare 0/1 recovery-bit encoding of v as well as 27/28', () => {
    const digest = evm.keccak256(Buffer.from('v encoding'));
    const canonical = signDigest(digest);
    const vByte = parseInt(canonical.slice(-2), 16);
    const bare = `${canonical.slice(0, -2)}${(vByte - 27).toString(16).padStart(2, '0')}`;
    expect(evm.recoverAddressFromSignature(digest, bare)).toBe(signerAddress());
  });

  it('recovers a DIFFERENT address for a different digest', () => {
    // The core property: a signature is bound to the exact message. Reusing
    // it over different data must not recover the real signer.
    const digest = evm.keccak256(Buffer.from('the signed message'));
    const signature = signDigest(digest);
    const otherDigest = evm.keccak256(Buffer.from('a DIFFERENT message'));
    expect(evm.recoverAddressFromSignature(otherDigest, signature)).not.toBe(
      signerAddress()
    );
  });

  it('recovers a different address for a different signer', () => {
    const otherKey = Buffer.from('11'.repeat(32), 'hex');
    const digest = evm.keccak256(Buffer.from('shared message'));
    const signature = signDigest(digest, otherKey);
    expect(evm.recoverAddressFromSignature(digest, signature)).not.toBe(
      signerAddress()
    );
    expect(evm.recoverAddressFromSignature(digest, signature)).toBe(
      evm.publicKeyToAddress(Buffer.from(secp256k1.getPublicKey(otherKey, false)))
    );
  });

  it('rejects a signature of the wrong length', () => {
    const digest = evm.keccak256(Buffer.from('x'));
    expect(() => evm.recoverAddressFromSignature(digest, '0xdeadbeef')).toThrow(
      /65 bytes/i
    );
  });

  it('rejects an unsupported v value', () => {
    const digest = evm.keccak256(Buffer.from('x'));
    const bogus = `0x${'11'.repeat(64)}07`;
    expect(() => evm.recoverAddressFromSignature(digest, bogus)).toThrow(
      /unsupported signature v/i
    );
  });

  it('rejects a high-s (malleable) signature per EIP-2', () => {
    // Flipping s to N - s yields a second valid encoding of the same
    // signature. Accepting both would let one authorization present under
    // two distinct signature byte strings.
    const digest = evm.keccak256(Buffer.from('malleability'));
    const canonical = evm.hexToBuffer(signDigest(digest), 'sig');
    const s = BigInt(`0x${canonical.subarray(32, 64).toString('hex')}`);
    const flippedS = evm.SECP256K1_N - s;
    const high = Buffer.concat([
      canonical.subarray(0, 32),
      Buffer.from(flippedS.toString(16).padStart(64, '0'), 'hex'),
      Buffer.from([canonical[64] === 27 ? 28 : 27]),
    ]);
    expect(() =>
      evm.recoverAddressFromSignature(digest, `0x${high.toString('hex')}`)
    ).toThrow(/malleable/i);
  });

  it('rejects a zero or out-of-range r/s', () => {
    const digest = evm.keccak256(Buffer.from('x'));
    const zeroR = `0x${'00'.repeat(32)}${'11'.repeat(32)}1b`;
    expect(() => evm.recoverAddressFromSignature(digest, zeroR)).toThrow(/r out of range/i);
    const zeroS = `0x${'11'.repeat(32)}${'00'.repeat(32)}1b`;
    expect(() => evm.recoverAddressFromSignature(digest, zeroS)).toThrow(/s out of range/i);
  });

  it('requires a 32-byte digest', () => {
    expect(() =>
      evm.recoverAddressFromSignature(Buffer.alloc(16), `0x${'11'.repeat(65)}`)
    ).toThrow(/32-byte/i);
  });
});

describe('evmPrimitives: EIP-712 composition', () => {
  it('hashStruct concatenates the typehash and encoded words', () => {
    const typeHash = evm.keccak256(Buffer.from('Thing(uint256 a)'));
    const word = evm.encodeUint256(7);
    expect(evm.hashStruct(typeHash, [word])).toEqual(
      evm.keccak256(Buffer.concat([typeHash, word]))
    );
  });

  it('hashStruct rejects a member that is not a 32-byte word', () => {
    const typeHash = evm.keccak256(Buffer.from('Thing(uint256 a)'));
    expect(() => evm.hashStruct(typeHash, [Buffer.alloc(16)])).toThrow(/32-byte/i);
  });

  it('eip712Digest applies the 0x1901 prefix', () => {
    const domain = evm.keccak256(Buffer.from('domain'));
    const struct = evm.keccak256(Buffer.from('struct'));
    expect(evm.eip712Digest(domain, struct)).toEqual(
      evm.keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domain, struct]))
    );
  });

  it('produces a digest that differs from the unprefixed struct hash', () => {
    // The prefix is what stops an EIP-712 payload being replayable as a
    // personal_sign message or a raw transaction.
    const domain = evm.keccak256(Buffer.from('domain'));
    const struct = evm.keccak256(Buffer.from('struct'));
    expect(evm.eip712Digest(domain, struct)).not.toEqual(struct);
  });
});
