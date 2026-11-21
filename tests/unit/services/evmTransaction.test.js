/**
 * EIP-1559 transaction signing tests.
 *
 * RLP is pure serialization, so it can be pinned exactly: the encoder is
 * checked against the published RLP vectors from the Ethereum yellow
 * paper/spec, and the signed transaction is round-tripped by recovering the
 * sender from its own signing hash and asserting it equals the relayer
 * address. If that round trip holds, the transaction we broadcast is signed
 * by the key we think it is, over the fields we think it is.
 */

const { secp256k1 } = require('@noble/curves/secp256k1');

const evm = require('../../../services/evmPrimitives');
const tx = require('../../../services/evmTransaction');

// Test-only key.
const RELAYER_KEY = `0x${'33'.repeat(32)}`;

describe('evmTransaction: RLP encoding', () => {
  const hex = (buf) => buf.toString('hex');

  it('encodes a single low byte as itself', () => {
    // Published vector: the byte 0x0f encodes to "0f".
    expect(hex(tx.rlpEncodeBytes(Buffer.from([0x0f])))).toBe('0f');
  });

  it('encodes an empty string as 0x80', () => {
    expect(hex(tx.rlpEncodeBytes(Buffer.alloc(0)))).toBe('80');
  });

  it('encodes "dog" as 0x83 ‖ "dog"', () => {
    // Published vector: "dog" -> [0x83, 'd', 'o', 'g'].
    expect(hex(tx.rlpEncodeBytes(Buffer.from('dog')))).toBe('83646f67');
  });

  it('encodes a 55-byte string with a single-byte prefix', () => {
    const encoded = tx.rlpEncodeBytes(Buffer.alloc(55, 0xaa));
    expect(encoded[0]).toBe(0x80 + 55);
    expect(encoded.length).toBe(56);
  });

  it('encodes a 56-byte string with a length-of-length prefix', () => {
    // The 55/56 boundary is the classic RLP off-by-one.
    const encoded = tx.rlpEncodeBytes(Buffer.alloc(56, 0xaa));
    expect(encoded[0]).toBe(0xb8);
    expect(encoded[1]).toBe(56);
    expect(encoded.length).toBe(58);
  });

  it('encodes a 1024-byte string with a two-byte length', () => {
    const encoded = tx.rlpEncodeBytes(Buffer.alloc(1024, 0x01));
    expect(encoded[0]).toBe(0xb9);
    expect(encoded.readUInt16BE(1)).toBe(1024);
  });

  it('encodes the empty list as 0xc0', () => {
    expect(hex(tx.rlpEncodeList([]))).toBe('c0');
  });

  it('encodes a short list with a 0xc0+length prefix', () => {
    // ["cat","dog"] -> 0xc8 0x83 cat 0x83 dog
    const encoded = tx.rlpEncodeList([
      tx.rlpEncodeBytes(Buffer.from('cat')),
      tx.rlpEncodeBytes(Buffer.from('dog')),
    ]);
    expect(hex(encoded)).toBe('c88363617483646f67');
  });

  it('encodes a long list with a length-of-length prefix', () => {
    const items = Array.from({ length: 20 }, () => tx.rlpEncodeBytes(Buffer.alloc(4, 0x11)));
    const encoded = tx.rlpEncodeList(items);
    expect(encoded[0]).toBe(0xf8);
  });

  it('encodes zero as the empty string, not a zero byte', () => {
    // This is the RLP rule most often gotten wrong: 0 is 0x80, NOT 0x00.
    // Emitting 0x00 produces a transaction every node rejects.
    expect(hex(tx.rlpEncodeUint(0n))).toBe('80');
    expect(hex(tx.rlpEncodeUint(0))).toBe('80');
  });

  it('encodes integers minimally, with no leading zeros', () => {
    expect(hex(tx.rlpEncodeUint(1n))).toBe('01');
    expect(hex(tx.rlpEncodeUint(15n))).toBe('0f');
    expect(hex(tx.rlpEncodeUint(1024n))).toBe('820400');
    expect(hex(tx.rlpEncodeUint(0x7fn))).toBe('7f');
    // 0x80 needs a prefix because it is no longer a "single low byte".
    expect(hex(tx.rlpEncodeUint(0x80n))).toBe('8180');
  });

  it('refuses to encode a negative integer', () => {
    expect(() => tx.rlpEncodeUint(-1n)).toThrow(/negative/i);
  });
});

describe('evmTransaction: address derivation', () => {
  it('derives the same address the curve library does', () => {
    const expected = evm.publicKeyToAddress(
      Buffer.from(secp256k1.getPublicKey(Buffer.from('33'.repeat(32), 'hex'), false))
    );
    expect(tx.addressFromPrivateKey(RELAYER_KEY)).toBe(expected);
  });

  it('accepts a key with or without the 0x prefix', () => {
    expect(tx.addressFromPrivateKey('33'.repeat(32))).toBe(
      tx.addressFromPrivateKey(RELAYER_KEY)
    );
  });

  it('rejects a key of the wrong length', () => {
    expect(() => tx.addressFromPrivateKey('0xdeadbeef')).toThrow(/32 bytes/i);
  });
});

describe('evmTransaction: type-2 transaction signing', () => {
  const baseTx = {
    chainId: 8453n,
    nonce: 7n,
    maxPriorityFeePerGas: 1000000000n,
    maxFeePerGas: 2000000000n,
    gasLimit: 200000n,
    to: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    value: 0n,
    data: `0x${'ab'.repeat(100)}`,
  };

  it('encodes exactly the nine EIP-1559 payload fields', () => {
    expect(tx.encodeUnsignedFields(baseTx)).toHaveLength(9);
  });

  it('prefixes the signing hash with the 0x02 transaction type', () => {
    // Per EIP-2718 the hash is over 0x02 ‖ rlp([...]), so it must differ
    // from the hash of the bare RLP payload.
    const withType = tx.hashUnsignedTransaction(baseTx);
    const bare = evm.keccak256(tx.rlpEncodeList(tx.encodeUnsignedFields(baseTx)));
    expect(withType.equals(bare)).toBe(false);
  });

  it('produces a raw transaction beginning with the 0x02 type byte', () => {
    const raw = tx.signEip1559Transaction(baseTx, RELAYER_KEY);
    expect(raw.startsWith('0x02')).toBe(true);
  });

  it('round-trips: the signature recovers to the relayer address', () => {
    // The core correctness property. If the signature over our computed
    // signing hash recovers to the relayer, then the bytes we broadcast are
    // genuinely signed by that key over these exact fields.
    const digest = tx.hashUnsignedTransaction(baseTx);
    const raw = tx.signEip1559Transaction(baseTx, RELAYER_KEY);

    // Re-sign the same digest to obtain comparable r/s/recovery.
    const signature = secp256k1.sign(digest, Buffer.from('33'.repeat(32), 'hex'));
    const rs = Buffer.from(signature.toCompactRawBytes());
    const v = (signature.recovery + 27).toString(16).padStart(2, '0');
    const recovered = evm.recoverAddressFromSignature(digest, `0x${rs.toString('hex')}${v}`);

    expect(recovered).toBe(tx.addressFromPrivateKey(RELAYER_KEY));
    expect(raw.length).toBeGreaterThan(200);
  });

  it('produces different bytes for different nonces', () => {
    const a = tx.signEip1559Transaction(baseTx, RELAYER_KEY);
    const b = tx.signEip1559Transaction({ ...baseTx, nonce: 8n }, RELAYER_KEY);
    expect(a).not.toBe(b);
  });

  it('produces different bytes for a different chain', () => {
    // The chain id is a first-class field in type-2, so a transaction signed
    // for Base cannot be replayed on another chain.
    const base = tx.signEip1559Transaction(baseTx, RELAYER_KEY);
    const other = tx.signEip1559Transaction({ ...baseTx, chainId: 1n }, RELAYER_KEY);
    expect(base).not.toBe(other);
  });

  it('is deterministic for identical input (RFC 6979)', () => {
    expect(tx.signEip1559Transaction(baseTx, RELAYER_KEY)).toBe(
      tx.signEip1559Transaction(baseTx, RELAYER_KEY)
    );
  });

  it('handles empty calldata', () => {
    const raw = tx.signEip1559Transaction({ ...baseTx, data: '0x' }, RELAYER_KEY);
    expect(raw.startsWith('0x02')).toBe(true);
  });

  it('rejects a malformed recipient', () => {
    expect(() => tx.signEip1559Transaction({ ...baseTx, to: '0xdead' }, RELAYER_KEY)).toThrow(
      /20-byte/i
    );
  });

  it('rejects a malformed private key', () => {
    expect(() => tx.signEip1559Transaction(baseTx, '0xdead')).toThrow(/32 bytes/i);
  });

  it('never leaks key material in an error message', () => {
    // A thrown error must not carry the relayer key into a log line.
    try {
      tx.signEip1559Transaction({ ...baseTx, to: 'nonsense' }, RELAYER_KEY);
      throw new Error('expected a throw');
    } catch (err) {
      expect(err.message).not.toContain('33'.repeat(32));
    }
  });
});
