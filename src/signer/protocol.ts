/**
 * Wire protocol between the engine (SignerClient) and the signer daemon.
 *
 * Newline-delimited JSON over a Unix domain socket. bigint fields travel as decimal strings.
 * The protocol is intentionally tiny: the daemon can sign exactly two shapes of transaction
 * (an `execute()` call on an allowlisted executor, or a zero-value self-transfer that cancels
 * a stuck nonce) and report its address. There is no "sign arbitrary bytes" method.
 */
import { z } from 'zod';

export const MAX_MESSAGE_BYTES = 64 * 1024;
export const PROTOCOL_VERSION = 1;

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const uint = z
  .string()
  .regex(/^\d{1,78}$/)
  .transform((s) => BigInt(s));

export const txRequestSchema = z.object({
  type: z.literal('eip1559'),
  chainId: z.number().int().positive(),
  to: address,
  data: hex,
  value: uint,
  nonce: z.number().int().nonnegative(),
  gas: uint,
  maxFeePerGas: uint,
  maxPriorityFeePerGas: uint,
});

/** Claims the engine makes about the trade; the daemon cross-checks them against the calldata + registry. */
export const signMetaSchema = z.object({
  kind: z.enum(['execute', 'cancel']),
  /** Registry symbol + decimals of the flash token as the engine believes them. */
  flashToken: z.object({ symbol: z.string().max(32), decimals: z.number().int().min(0).max(36) }).optional(),
  /** Simulated profit in flash-token base units (before gas). */
  expectedProfit: uint.optional(),
  /** Correlation id for the audit log. */
  opportunityId: z.string().max(128).optional(),
});

export const requestSchema = z.discriminatedUnion('method', [
  z.object({ v: z.literal(PROTOCOL_VERSION), id: z.number().int(), method: z.literal('ping') }),
  z.object({ v: z.literal(PROTOCOL_VERSION), id: z.number().int(), method: z.literal('address') }),
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    id: z.number().int(),
    method: z.literal('sign'),
    tx: txRequestSchema,
    meta: signMetaSchema,
  }),
]);

export type SignerRequest = z.infer<typeof requestSchema>;
export type TxRequest = z.infer<typeof txRequestSchema>;
export type SignMeta = z.infer<typeof signMetaSchema>;

export type SignResult = { rawTx: `0x${string}`; hash: `0x${string}`; from: `0x${string}` };

export type SignerResponse =
  | { v: number; id: number; ok: true; result: SignResult | { address: `0x${string}` } | { pong: true } }
  | { v: number; id: number; ok: false; error: { code: SignerErrorCode; message: string } };

export type SignerErrorCode = 'BAD_REQUEST' | 'REJECTED' | 'RATE_LIMITED' | 'BACKEND_ERROR' | 'TOO_LARGE';

/** Wire-encode: bigint -> decimal string. */
export function encodeMessage(obj: unknown): string {
  return `${JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}\n`;
}

/** Splits a stream into newline-delimited frames, enforcing a max frame size. */
export class LineDecoder {
  private buf = '';
  constructor(private readonly maxBytes = MAX_MESSAGE_BYTES) {}

  /** Returns complete lines; throws if a partial line exceeds maxBytes. */
  push(chunk: string): string[] {
    this.buf += chunk;
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    // Complete lines too: a whole oversized frame can arrive in one chunk.
    if (Buffer.byteLength(this.buf) > this.maxBytes || lines.some((l) => Buffer.byteLength(l) > this.maxBytes)) {
      this.buf = '';
      throw new Error('message too large');
    }
    return lines.filter((l) => l.length > 0);
  }
}
