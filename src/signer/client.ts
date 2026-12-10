/**
 * Engine-side client for the signer daemon. Holds no key material: it can only ask.
 * One persistent connection, request ids for correlation, per-request timeout, lazy reconnect.
 */
import { createConnection, type Socket } from 'node:net';
import type { Address, Hex } from 'viem';
import { LineDecoder, PROTOCOL_VERSION, encodeMessage, type SignMeta, type SignResult, type SignerErrorCode } from './protocol.js';

export interface UnsignedTx {
  chainId: number;
  to: Address;
  data: Hex;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export class SignerError extends Error {
  constructor(
    readonly code: SignerErrorCode | 'TIMEOUT' | 'DISCONNECTED',
    message: string,
  ) {
    super(message);
    this.name = 'SignerError';
  }
}

/** What the broadcaster depends on; lets tests substitute an in-process signer. */
export interface Signer {
  address(): Promise<Address>;
  sign(tx: UnsignedTx, meta: SignMeta): Promise<SignResult>;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class SignerClient implements Signer {
  private sock?: Socket;
  private connecting?: Promise<Socket>;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private cachedAddress?: Address;

  constructor(
    private readonly socketPath: string,
    private readonly timeoutMs = 2_000,
  ) {}

  private connect(): Promise<Socket> {
    if (this.sock && !this.sock.destroyed) return Promise.resolve(this.sock);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<Socket>((resolve, reject) => {
      const s = createConnection(this.socketPath);
      const decoder = new LineDecoder();
      s.setEncoding('utf8');
      s.once('connect', () => {
        this.sock = s;
        this.connecting = undefined;
        resolve(s);
      });
      s.on('data', (chunk: string) => {
        let lines: string[] = [];
        try {
          lines = decoder.push(chunk);
        } catch {
          s.destroy();
        }
        for (const line of lines) this.onMessage(line);
      });
      s.on('error', (e) => {
        if (this.connecting) {
          this.connecting = undefined;
          reject(new SignerError('DISCONNECTED', `cannot reach signer at ${this.socketPath}: ${e.message}`));
        }
      });
      s.on('close', () => {
        this.sock = undefined;
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new SignerError('DISCONNECTED', 'signer connection closed'));
          this.pending.delete(id);
        }
      });
    });
    return this.connecting;
  }

  private onMessage(line: string): void {
    let msg: { id: number; ok: boolean; result?: unknown; error?: { code: SignerErrorCode; message: string } };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new SignerError(msg.error?.code ?? 'BACKEND_ERROR', msg.error?.message ?? 'unknown signer error'));
  }

  private async request<T>(body: Record<string, unknown>): Promise<T> {
    const sock = await this.connect();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SignerError('TIMEOUT', `signer did not answer within ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      sock.write(encodeMessage({ v: PROTOCOL_VERSION, id, ...body }));
    });
  }

  async ping(): Promise<boolean> {
    await this.request<{ pong: true }>({ method: 'ping' });
    return true;
  }

  async address(): Promise<Address> {
    if (!this.cachedAddress) this.cachedAddress = (await this.request<{ address: Address }>({ method: 'address' })).address;
    return this.cachedAddress;
  }

  sign(tx: UnsignedTx, meta: SignMeta): Promise<SignResult> {
    return this.request<SignResult>({ method: 'sign', tx: { type: 'eip1559', value: 0n, ...tx }, meta });
  }

  close(): void {
    this.sock?.destroy();
  }
}
