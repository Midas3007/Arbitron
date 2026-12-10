/**
 * Per-chain nonce management.
 *
 * Policy: ONE in-flight transaction per chain. The chain lock is held from nonce allocation
 * through sign -> send -> inclusion (or replacement/cancel). On 200-300 ms L2s an arbitrage tx is
 * either in the next couple of blocks or worthless, so serialising costs almost nothing, while it
 * makes nonce gaps (which would freeze every later tx) structurally impossible.
 */
import type { Address, PublicClient } from 'viem';
import { Mutex } from '../utils/mutex.js';

export interface NonceSource {
  getTransactionCount(args: { address: Address; blockTag: 'pending' | 'latest' }): Promise<number>;
}

export class NonceManager {
  private readonly mutex = new Mutex();
  private next?: number;

  constructor(
    private readonly source: NonceSource | PublicClient,
    private readonly address: Address,
  ) {}

  get busy(): boolean {
    return this.mutex.locked;
  }

  /** Forget the cached nonce; the next allocation re-reads it from the node. */
  invalidate(): void {
    this.next = undefined;
  }

  private async load(): Promise<number> {
    // `pending` so a tx we sent but that isn't mined yet is accounted for.
    return (this.source as NonceSource).getTransactionCount({ address: this.address, blockTag: 'pending' });
  }

  /**
   * Runs `fn` with exclusive use of the next nonce. `fn` returns whether the nonce was consumed
   * (a tx with it was accepted by the node). If not, the nonce is reused by the next caller.
   * If `fn` throws, the cache is invalidated (state unknown) and the error re-thrown.
   */
  async withNonce<T>(fn: (nonce: number) => Promise<{ consumed: boolean; value: T }>): Promise<T> {
    return this.mutex.runExclusive(async () => {
      if (this.next === undefined) this.next = await this.load();
      const nonce = this.next;
      try {
        const { consumed, value } = await fn(nonce);
        if (consumed) this.next = nonce + 1;
        return value;
      } catch (e) {
        this.invalidate();
        throw e;
      }
    });
  }

  /** Non-blocking variant: returns null immediately if a tx is already in flight. */
  async tryWithNonce<T>(fn: (nonce: number) => Promise<{ consumed: boolean; value: T }>): Promise<T | null> {
    if (this.mutex.locked) return null;
    return this.withNonce(fn);
  }
}
