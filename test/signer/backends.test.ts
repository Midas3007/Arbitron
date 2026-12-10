import { GetPublicKeyCommand, SignCommand } from '@aws-sdk/client-kms';
import { secp256k1 } from '@noble/curves/secp256k1';
import { hexToBytes, parseTransaction, recoverTransactionAddress, type TransactionSerializableEIP1559 } from 'viem';
import { describe, expect, it } from 'vitest';
import { EnvKeySigner, KmsSigner, type KmsLike } from '../../src/signer/backends.js';
import { ANVIL_ADDR, ANVIL_KEY } from './fixtures.js';

// DER SPKI prefix for an uncompressed secp256k1 public key.
const SPKI_PREFIX = hexToBytes('0x3056301006072a8648ce3d020106052b8104000a034200');

/** Fake KMS that signs with a local key, returning DER signatures and sometimes high-s (as real KMS does). */
function fakeKms(priv: Uint8Array, forceHighS: boolean): KmsLike {
  return {
    async send(cmd) {
      if (cmd instanceof GetPublicKeyCommand) {
        const pub = secp256k1.getPublicKey(priv, false);
        return { PublicKey: new Uint8Array([...SPKI_PREFIX, ...pub]) };
      }
      if (cmd instanceof SignCommand) {
        expect(cmd.input.MessageType).toBe('DIGEST');
        const sig = secp256k1.sign(cmd.input.Message as Uint8Array, priv, { lowS: true });
        const out = forceHighS ? new secp256k1.Signature(sig.r, secp256k1.CURVE.n - sig.s) : sig;
        return { Signature: out.toDERRawBytes() };
      }
      throw new Error('unexpected command');
    },
  };
}

const tx: TransactionSerializableEIP1559 = {
  type: 'eip1559',
  chainId: 8453,
  to: '0x1111111111111111111111111111111111111111',
  data: '0x1234',
  value: 0n,
  nonce: 3,
  gas: 100_000n,
  maxFeePerGas: 10_000_000n,
  maxPriorityFeePerGas: 1_000_000n,
};

describe('KmsSigner', () => {
  it.each([false, true])('derives the address and produces a valid low-s signature (high-s from KMS: %s)', async (highS) => {
    const signer = new KmsSigner('key', fakeKms(hexToBytes(ANVIL_KEY), highS));
    expect(await signer.address()).toBe(ANVIL_ADDR);
    const raw = await signer.signTransaction(tx);
    expect(await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` })).toBe(ANVIL_ADDR);
    const parsed = parseTransaction(raw);
    expect(BigInt(parsed.s!)).toBeLessThanOrEqual(secp256k1.CURVE.n / 2n);
  });

  it('matches the raw-key signer byte for byte (RFC 6979 deterministic)', async () => {
    const kms = new KmsSigner('key', fakeKms(hexToBytes(ANVIL_KEY), false));
    const env = new EnvKeySigner(ANVIL_KEY);
    expect(await kms.signTransaction(tx)).toBe(await env.signTransaction(tx));
  });
});
