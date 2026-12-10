/**
 * Signing backends. Both expose the same two operations and never hand out key material.
 *
 *   EnvKeySigner  raw key from .env.signer (local anvil / development only)
 *   KmsSigner     AWS KMS asymmetric key, spec ECC_SECG_P256K1; the key never leaves the HSM
 */
import { GetPublicKeyCommand, KMSClient, SignCommand } from '@aws-sdk/client-kms';
import { secp256k1 } from '@noble/curves/secp256k1';
import {
  bytesToHex,
  getAddress,
  hexToBytes,
  keccak256,
  numberToHex,
  recoverAddress,
  serializeTransaction,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
} from 'viem';
import { privateKeyToAccount, publicKeyToAddress } from 'viem/accounts';

export interface SignerBackend {
  readonly name: string;
  address(): Promise<Address>;
  signTransaction(tx: TransactionSerializableEIP1559): Promise<Hex>;
}

export class EnvKeySigner implements SignerBackend {
  readonly name = 'env';
  private readonly account;

  constructor(privateKey: Hex) {
    this.account = privateKeyToAccount(privateKey);
  }

  async address(): Promise<Address> {
    return this.account.address;
  }

  signTransaction(tx: TransactionSerializableEIP1559): Promise<Hex> {
    return this.account.signTransaction(tx);
  }
}

/** Minimal surface of KMSClient we use, so tests can inject a fake. */
export interface KmsLike {
  send(cmd: GetPublicKeyCommand | SignCommand): Promise<{ PublicKey?: Uint8Array; Signature?: Uint8Array }>;
}

const SECP256K1_N = secp256k1.CURVE.n;

/** Extracts the 65-byte uncompressed point from a DER SubjectPublicKeyInfo. */
export function spkiToUncompressedPoint(spki: Uint8Array): Uint8Array {
  // SPKI for secp256k1 ends with BIT STRING { 0x00, 0x04 || X || Y }.
  const point = spki.slice(spki.length - 65);
  if (point.length !== 65 || point[0] !== 0x04) throw new Error('KMS public key is not an uncompressed secp256k1 point');
  return point;
}

export class KmsSigner implements SignerBackend {
  readonly name = 'kms';
  private cachedAddress?: Address;

  constructor(
    private readonly keyId: string,
    private readonly kms: KmsLike,
  ) {}

  static create(keyId: string, region: string, credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }): KmsSigner {
    return new KmsSigner(keyId, new KMSClient({ region, ...(credentials ? { credentials } : {}) }));
  }

  async address(): Promise<Address> {
    if (this.cachedAddress) return this.cachedAddress;
    const res = await this.kms.send(new GetPublicKeyCommand({ KeyId: this.keyId }));
    if (!res.PublicKey) throw new Error('KMS GetPublicKey returned no key');
    this.cachedAddress = getAddress(publicKeyToAddress(bytesToHex(spkiToUncompressedPoint(res.PublicKey))));
    return this.cachedAddress;
  }

  async signTransaction(tx: TransactionSerializableEIP1559): Promise<Hex> {
    const from = await this.address();
    const hash = keccak256(serializeTransaction(tx));
    const res = await this.kms.send(
      new SignCommand({ KeyId: this.keyId, Message: hexToBytes(hash), MessageType: 'DIGEST', SigningAlgorithm: 'ECDSA_SHA_256' }),
    );
    if (!res.Signature) throw new Error('KMS Sign returned no signature');
    const sig = secp256k1.Signature.fromDER(res.Signature);
    // EIP-2: only low-s signatures are valid.
    const s = sig.s > SECP256K1_N / 2n ? SECP256K1_N - sig.s : sig.s;
    const r = numberToHex(sig.r, { size: 32 });
    const sHex = numberToHex(s, { size: 32 });
    for (const yParity of [0, 1] as const) {
      const recovered = await recoverAddress({ hash, signature: { r, s: sHex, yParity } });
      if (recovered === from) return serializeTransaction(tx, { r, s: sHex, yParity });
    }
    throw new Error('KMS signature does not recover to the key address');
  }
}
