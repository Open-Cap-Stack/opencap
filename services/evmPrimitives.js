/**
 * Minimal EVM primitives: keccak256, EIP-712 hashing, ABI encoding,
 * ECDSA signature recovery and address derivation.
 *
 * WHY THIS FILE EXISTS INSTEAD OF `ethers`/`viem`
 *
 * x402 settlement needs exactly five things from the EVM world: keccak256,
 * secp256k1 public-key recovery, EIP-712 struct hashing, static ABI
 * encoding, and a JSON-RPC call. `viem` ships ~30MB and `ethers` ~13MB to
 * provide those plus a wallet/provider/contract framework this service has
 * no use for. Both libraries get their actual cryptography from @noble, so
 * depending on @noble directly (~2.3MB, zero transitive deps, independently
 * audited) buys the same primitives with a fraction of the surface.
 *
 * WHAT IS AND IS NOT HAND-ROLLED — this distinction is the security
 * argument for this file, so do not blur it:
 *
 *   NOT hand-rolled (delegated to @noble, audited):
 *     - keccak256                  → @noble/hashes/sha3.js::keccak_256
 *     - secp256k1 ECDSA recovery   → @noble/curves/secp256k1.js
 *
 *   Hand-rolled here (pure, deterministic, byte-shuffling only — no secrets,
 *   no randomness, no modular arithmetic):
 *     - EIP-712 domain/struct hashing (concatenate 32-byte words, keccak)
 *     - static ABI encoding (left-pad each argument to 32 bytes)
 *     - address derivation (last 20 bytes of keccak of the public key)
 *
 * Every hand-rolled piece is verified in tests against published constants
 * (the EIP-712 domain typehash, the EIP-3009 TransferWithAuthorization
 * typehash, the transferWithAuthorization selector) and against a real
 * sign→recover→address round trip. Never add signing, key generation or
 * field arithmetic to this file — if that is ever needed, take the
 * dependency instead.
 */

// @noble v1 is pinned deliberately: v2 is ESM-only, and this service (like
// the rest of the repo) is CommonJS under Jest's default CJS transform, so a
// v2 import fails at require time. v1 ships a dual CJS/ESM build. If this is
// ever moved to v2, the whole test suite must be migrated to ESM first.
const { keccak_256 } = require('@noble/hashes/sha3');
const { secp256k1 } = require('@noble/curves/secp256k1');

/** secp256k1 group order, used for the ECDSA `s` low-half check (EIP-2). */
const SECP256K1_N = BigInt(
  '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
);
/** Half the group order. `s` above this is the malleable "high" form. */
const SECP256K1_N_HALF = SECP256K1_N / 2n;

/**
 * keccak256 — Ethereum's hash. NOT SHA3-256.
 *
 * Node's own crypto offers `sha3-256`, which is the NIST variant and differs
 * from keccak256 by one padding byte. Using it here would make every digest
 * wrong in a way that still looks like a plausible hash, so this must come
 * from @noble and must never be swapped for a crypto.createHash call.
 *
 * @param {Buffer|Uint8Array} bytes
 * @returns {Buffer} 32 bytes.
 */
function keccak256(bytes) {
  return Buffer.from(keccak_256(bytes));
}

/**
 * Parse a hex string (with or without 0x) into a Buffer.
 *
 * Strict: rejects odd-length and non-hex input rather than silently
 * truncating, because a malformed signature or nonce must fail loudly
 * during verification instead of being coerced into valid-looking bytes.
 *
 * @param {string} value
 * @param {string} label Field name, for the error message.
 * @returns {Buffer}
 */
function hexToBuffer(value, label = 'value') {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a hex string`);
  }
  const body = value.startsWith('0x') || value.startsWith('0X')
    ? value.slice(2)
    : value;
  if (body.length === 0 || body.length % 2 !== 0) {
    throw new TypeError(`${label} must be an even-length hex string`);
  }
  if (!/^[0-9a-fA-F]+$/.test(body)) {
    throw new TypeError(`${label} must contain only hex characters`);
  }
  return Buffer.from(body, 'hex');
}

/**
 * Encode a non-negative integer as a 32-byte big-endian word.
 *
 * Accepts string/number/BigInt so callers can pass atomic token amounts as
 * decimal strings without losing precision through Number.
 *
 * @param {string|number|bigint} value
 * @param {string} label
 * @returns {Buffer} 32 bytes.
 */
function encodeUint256(value, label = 'value') {
  let asBigInt;
  try {
    asBigInt = typeof value === 'bigint' ? value : BigInt(value);
  } catch (err) {
    throw new TypeError(`${label} must be an integer value`);
  }
  if (asBigInt < 0n) throw new TypeError(`${label} must not be negative`);
  if (asBigInt >= 1n << 256n) throw new TypeError(`${label} exceeds uint256`);
  const hex = asBigInt.toString(16).padStart(64, '0');
  return Buffer.from(hex, 'hex');
}

/**
 * Encode a 20-byte address as a left-padded 32-byte word.
 *
 * @param {string} address 0x-prefixed 20-byte hex address.
 * @param {string} label
 * @returns {Buffer} 32 bytes.
 */
function encodeAddress(address, label = 'address') {
  const raw = hexToBuffer(address, label);
  if (raw.length !== 20) {
    throw new TypeError(`${label} must be a 20-byte address`);
  }
  return Buffer.concat([Buffer.alloc(12), raw]);
}

/**
 * Encode a bytes32 value as a single 32-byte word.
 *
 * @param {string} value 0x-prefixed 32-byte hex value.
 * @param {string} label
 * @returns {Buffer} 32 bytes.
 */
function encodeBytes32(value, label = 'bytes32') {
  const raw = hexToBuffer(value, label);
  if (raw.length !== 32) {
    throw new TypeError(`${label} must be exactly 32 bytes`);
  }
  return raw;
}

/**
 * Whether a string is a syntactically valid 0x-prefixed EVM address.
 *
 * @param {*} value
 * @returns {boolean}
 */
function isAddress(value) {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
}

/**
 * Case-insensitive address comparison.
 *
 * EIP-55 checksum casing is presentational: the same address can arrive
 * lowercased from one client and checksummed from another, and treating
 * those as different addresses would reject legitimate payments. Both
 * operands are validated first so a malformed value can never compare
 * equal to anything.
 *
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
function addressesEqual(a, b) {
  if (!isAddress(a) || !isAddress(b)) return false;
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Derive the Ethereum address of an uncompressed secp256k1 public key.
 *
 * Per Ethereum's definition: keccak256 of the 64-byte public key (the
 * 65-byte uncompressed encoding with its leading 0x04 tag removed), keeping
 * the last 20 bytes. Returned lowercase; compare with addressesEqual.
 *
 * @param {Uint8Array} uncompressedPublicKey 65 bytes, leading 0x04.
 * @returns {string} Lowercase 0x-prefixed address.
 */
function publicKeyToAddress(uncompressedPublicKey) {
  if (uncompressedPublicKey.length !== 65 || uncompressedPublicKey[0] !== 0x04) {
    throw new TypeError('expected a 65-byte uncompressed public key');
  }
  const digest = keccak256(uncompressedPublicKey.slice(1));
  return `0x${digest.subarray(12).toString('hex')}`;
}

/**
 * Recover the signing address from a 32-byte digest and a 65-byte
 * `r || s || v` signature.
 *
 * Rejects, rather than best-efforts, every malformed or malleable case:
 *
 *  - any length but 65 bytes;
 *  - a `v` outside {0, 1, 27, 28} (EIP-155 chain-encoded `v` values are not
 *    accepted here — EIP-712 signatures never carry them);
 *  - `s` in the upper half of the group order. ECDSA admits two valid `s`
 *    values per signature, so without this check one authorization yields
 *    two distinct byte encodings that both verify. Nonce replay protection
 *    keyed on the authorization would still hold, but any bookkeeping keyed
 *    on the signature bytes would see two "different" payments for one
 *    authorization. Pinning the low form (EIP-2) makes the encoding unique.
 *
 * @param {Buffer} digest 32-byte message digest (already hashed).
 * @param {string} signatureHex 0x-prefixed 65-byte signature.
 * @returns {string} Lowercase recovered signer address.
 */
function recoverAddressFromSignature(digest, signatureHex) {
  if (!Buffer.isBuffer(digest) || digest.length !== 32) {
    throw new TypeError('digest must be a 32-byte Buffer');
  }
  const sig = hexToBuffer(signatureHex, 'signature');
  if (sig.length !== 65) {
    throw new TypeError('signature must be exactly 65 bytes (r || s || v)');
  }

  const r = sig.subarray(0, 32);
  const s = sig.subarray(32, 64);
  const rawV = sig[64];

  // Accept both the legacy 27/28 encoding and the bare 0/1 recovery bit.
  let recovery;
  if (rawV === 27 || rawV === 28) recovery = rawV - 27;
  else if (rawV === 0 || rawV === 1) recovery = rawV;
  else throw new TypeError(`unsupported signature v value: ${rawV}`);

  const rValue = BigInt(`0x${r.toString('hex')}`);
  const sValue = BigInt(`0x${s.toString('hex')}`);
  if (rValue === 0n || rValue >= SECP256K1_N) {
    throw new TypeError('signature r out of range');
  }
  if (sValue === 0n || sValue >= SECP256K1_N) {
    throw new TypeError('signature s out of range');
  }
  // EIP-2 low-s. See the malleability note in this function's doc comment.
  if (sValue > SECP256K1_N_HALF) {
    throw new TypeError('signature s is in the high half of the curve order (malleable)');
  }

  const signature = secp256k1.Signature
    .fromCompact(Buffer.concat([r, s]))
    .addRecoveryBit(recovery);
  const publicKey = signature.recoverPublicKey(digest).toRawBytes(false);
  return publicKeyToAddress(publicKey);
}

/**
 * Compute an EIP-712 `hashStruct` over already-encoded 32-byte words.
 *
 * EIP-712 defines hashStruct(s) = keccak256(typeHash ‖ encodeData(s)),
 * where every member of a struct with only atomic/static members encodes to
 * exactly one 32-byte word. Both structs this service hashes
 * (EIP712Domain with a hashed name/version, and TransferWithAuthorization)
 * are of that form, so no dynamic-type tail encoding is needed. Do not
 * extend this to dynamic arrays or nested structs without implementing the
 * rest of the spec.
 *
 * @param {Buffer} typeHash keccak256 of the type string.
 * @param {Buffer[]} encodedMembers One 32-byte word per struct member.
 * @returns {Buffer} 32-byte struct hash.
 */
function hashStruct(typeHash, encodedMembers) {
  encodedMembers.forEach((word, index) => {
    if (!Buffer.isBuffer(word) || word.length !== 32) {
      throw new TypeError(`encoded member ${index} must be a 32-byte Buffer`);
    }
  });
  return keccak256(Buffer.concat([typeHash, ...encodedMembers]));
}

/**
 * Build the final EIP-712 signing digest.
 *
 * Per the spec: keccak256(0x19 ‖ 0x01 ‖ domainSeparator ‖ hashStruct(message)).
 * The 0x1901 prefix is what prevents a signed EIP-712 payload from being
 * replayable as a plain `personal_sign` message or a raw transaction.
 *
 * @param {Buffer} domainSeparator 32 bytes.
 * @param {Buffer} structHash 32 bytes.
 * @returns {Buffer} 32-byte digest to recover against.
 */
function eip712Digest(domainSeparator, structHash) {
  return keccak256(
    Buffer.concat([Buffer.from([0x19, 0x01]), domainSeparator, structHash])
  );
}

/**
 * The 4-byte selector of a Solidity function signature.
 *
 * @param {string} signature e.g. "authorizationState(address,bytes32)"
 * @returns {Buffer} 4 bytes.
 */
function functionSelector(signature) {
  return keccak256(Buffer.from(signature, 'utf8')).subarray(0, 4);
}

module.exports = {
  SECP256K1_N,
  SECP256K1_N_HALF,
  keccak256,
  hexToBuffer,
  encodeUint256,
  encodeAddress,
  encodeBytes32,
  isAddress,
  addressesEqual,
  publicKeyToAddress,
  recoverAddressFromSignature,
  hashStruct,
  eip712Digest,
  functionSelector,
};
