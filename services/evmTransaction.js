/**
 * EIP-1559 (type-2) transaction construction and signing.
 *
 * The one piece of x402 settlement that needs an actual signed transaction:
 * submitting `transferWithAuthorization` to the USDC contract from a funded
 * relayer key so the payer's authorization is executed on-chain.
 *
 * SCOPE — deliberately tiny
 *
 * This signs exactly one shape of transaction: a type-2 (EIP-1559) call with
 * no access list. No legacy transactions, no type-1, no contract creation,
 * no access lists, no blob transactions. Narrow scope is the point: RLP has
 * sharp edges and a general-purpose encoder would be far more code to get
 * wrong for no benefit here.
 *
 * WHAT IS AND IS NOT HAND-ROLLED
 *
 *   NOT hand-rolled (delegated to @noble, audited):
 *     - keccak256 and secp256k1 signing (via ./evmPrimitives)
 *
 *   Hand-rolled here:
 *     - minimal RLP encoding (length-prefixed byte strings and lists)
 *     - type-2 transaction field ordering
 *
 * RLP is a pure serialization format — no cryptography, no secrets. It is
 * verified in tests against published RLP vectors and by round-tripping a
 * signed transaction back to the relayer's own address.
 *
 * SECURITY NOTE
 *
 * The relayer private key passes through this module. It is read from the
 * environment by the caller, used to sign, and never logged, returned, or
 * attached to any error message. Keep it that way: an exception here must
 * never carry key material into a log line.
 */

const { secp256k1 } = require('@noble/curves/secp256k1');
const evm = require('./evmPrimitives');

/** EIP-2718 transaction type for EIP-1559 dynamic-fee transactions. */
const TRANSACTION_TYPE_EIP1559 = 0x02;

/* ------------------------------------------------------------------ *
 * Minimal RLP encoding
 * ------------------------------------------------------------------ */

/**
 * RLP-encode a byte string.
 *
 * Per the RLP spec: a single byte below 0x80 is itself; a string under 56
 * bytes gets a 0x80+length prefix; longer strings get a 0xb7+lengthOfLength
 * prefix followed by the big-endian length.
 *
 * @param {Buffer} bytes
 * @returns {Buffer}
 */
function rlpEncodeBytes(bytes) {
  if (bytes.length === 1 && bytes[0] < 0x80) return bytes;
  if (bytes.length < 56) {
    return Buffer.concat([Buffer.from([0x80 + bytes.length]), bytes]);
  }
  const lengthBytes = encodeLength(bytes.length);
  return Buffer.concat([
    Buffer.from([0xb7 + lengthBytes.length]),
    lengthBytes,
    bytes,
  ]);
}

/**
 * RLP-encode a list of already-encoded items.
 *
 * Mirrors rlpEncodeBytes' two cases with the list prefixes 0xc0 / 0xf7.
 *
 * @param {Buffer[]} items Already-RLP-encoded items.
 * @returns {Buffer}
 */
function rlpEncodeList(items) {
  const body = Buffer.concat(items);
  if (body.length < 56) {
    return Buffer.concat([Buffer.from([0xc0 + body.length]), body]);
  }
  const lengthBytes = encodeLength(body.length);
  return Buffer.concat([
    Buffer.from([0xf7 + lengthBytes.length]),
    lengthBytes,
    body,
  ]);
}

/**
 * Big-endian byte encoding of a length, with no leading zeros.
 *
 * @param {number} length
 * @returns {Buffer}
 */
function encodeLength(length) {
  let hex = length.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return Buffer.from(hex, 'hex');
}

/**
 * RLP-encode a non-negative integer as a minimal big-endian byte string.
 *
 * RLP requires the SHORTEST representation: zero encodes as the empty
 * string (0x80), not as a zero byte. Emitting 0x00 instead would produce a
 * transaction every node rejects as malformed.
 *
 * @param {bigint|number|string} value
 * @returns {Buffer} RLP-encoded.
 */
function rlpEncodeUint(value) {
  const asBigInt = typeof value === 'bigint' ? value : BigInt(value);
  if (asBigInt < 0n) throw new TypeError('cannot RLP-encode a negative integer');
  if (asBigInt === 0n) return rlpEncodeBytes(Buffer.alloc(0));
  let hex = asBigInt.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return rlpEncodeBytes(Buffer.from(hex, 'hex'));
}

/* ------------------------------------------------------------------ *
 * Transaction signing
 * ------------------------------------------------------------------ */

/**
 * Derive the address of a private key.
 *
 * @param {string} privateKeyHex 0x-prefixed or bare 32-byte hex.
 * @returns {string} Lowercase 0x-prefixed address.
 */
function addressFromPrivateKey(privateKeyHex) {
  const key = evm.hexToBuffer(privateKeyHex, 'private key');
  if (key.length !== 32) {
    throw new TypeError('private key must be 32 bytes');
  }
  const publicKey = Buffer.from(secp256k1.getPublicKey(key, false));
  return evm.publicKeyToAddress(publicKey);
}

/**
 * Build the nine RLP payload fields of an unsigned type-2 transaction.
 *
 * Field order is fixed by EIP-1559 and is load-bearing:
 *   chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit,
 *   to, value, data, accessList
 *
 * @param {Object} tx
 * @returns {Buffer[]} RLP-encoded fields.
 */
function encodeUnsignedFields(tx) {
  const to = evm.hexToBuffer(tx.to, 'to');
  if (to.length !== 20) throw new TypeError('to must be a 20-byte address');
  const data = tx.data && tx.data !== '0x'
    ? evm.hexToBuffer(tx.data, 'data')
    : Buffer.alloc(0);

  return [
    rlpEncodeUint(tx.chainId),
    rlpEncodeUint(tx.nonce),
    rlpEncodeUint(tx.maxPriorityFeePerGas),
    rlpEncodeUint(tx.maxFeePerGas),
    rlpEncodeUint(tx.gasLimit),
    rlpEncodeBytes(to),
    rlpEncodeUint(tx.value || 0n),
    rlpEncodeBytes(data),
    // Empty access list. This module never sets one.
    rlpEncodeList([]),
  ];
}

/**
 * Compute the signing hash of an unsigned type-2 transaction.
 *
 * Per EIP-2718: keccak256(0x02 ‖ rlp([...nine fields])).
 *
 * @param {Object} tx
 * @returns {Buffer} 32-byte digest.
 */
function hashUnsignedTransaction(tx) {
  const payload = rlpEncodeList(encodeUnsignedFields(tx));
  return evm.keccak256(
    Buffer.concat([Buffer.from([TRANSACTION_TYPE_EIP1559]), payload])
  );
}

/**
 * Sign an EIP-1559 transaction and return the raw broadcastable bytes.
 *
 * The signed form appends yParity, r and s to the same nine fields. Note
 * type-2 uses a bare yParity (0/1), NOT the legacy 27/28 or EIP-155
 * chain-encoded `v` — the chain id is already its own field.
 *
 * @param {Object} tx chainId, nonce, maxPriorityFeePerGas, maxFeePerGas,
 *   gasLimit, to, value, data.
 * @param {string} privateKeyHex The relayer key. Never logged.
 * @returns {string} 0x-prefixed raw transaction for eth_sendRawTransaction.
 */
function signEip1559Transaction(tx, privateKeyHex) {
  const key = evm.hexToBuffer(privateKeyHex, 'private key');
  if (key.length !== 32) throw new TypeError('private key must be 32 bytes');

  const digest = hashUnsignedTransaction(tx);
  const signature = secp256k1.sign(digest, key);

  // @noble already produces a low-s (canonical) signature, which is what
  // consensus requires post-EIP-2; no normalization needed here.
  const compact = Buffer.from(signature.toCompactRawBytes());
  const r = compact.subarray(0, 32);
  const s = compact.subarray(32, 64);

  const signedFields = [
    ...encodeUnsignedFields(tx),
    rlpEncodeUint(BigInt(signature.recovery)),
    // Strip leading zeros: RLP integers must be minimally encoded.
    rlpEncodeUint(BigInt(`0x${r.toString('hex')}`)),
    rlpEncodeUint(BigInt(`0x${s.toString('hex')}`)),
  ];

  const raw = Buffer.concat([
    Buffer.from([TRANSACTION_TYPE_EIP1559]),
    rlpEncodeList(signedFields),
  ]);
  return `0x${raw.toString('hex')}`;
}

module.exports = {
  TRANSACTION_TYPE_EIP1559,
  rlpEncodeBytes,
  rlpEncodeList,
  rlpEncodeUint,
  addressFromPrivateKey,
  encodeUnsignedFields,
  hashUnsignedTransaction,
  signEip1559Transaction,
};
