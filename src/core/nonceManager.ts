/**
 * Per-chain nonce management with a bounded number of trades in flight.
 *
 *   - Allocation is serialised: the mutex is held from nonce allocation through sign -> send,
 *     so we always know whether a nonce was consumed before handing out the next one. Nonce gaps
 *     (which would freeze every later tx) are therefore impossible.
 *   - Inclusion tracking happens OUTSIDE the mutex, in one of `maxInFlight` slots. With 2 slots the
 *     next trade can go out while the previous one is landing (field notes §4.6).
 *
 * If a tx in flight gets stuck, txs behind it on later nonces can't land either; the broadcaster's
 * replace/cancel logic and the stuck-nonce breaker handle that case.
 */
import type { Address, PublicClient } from 'viem';
import { Mutex } from '../utils/mutex.js';

export interface NonceSource {
  getTransactionCount(args: { address: Address; blockTag: 'pending' | 'latest' }): Promise<number>;
}

export class NonceManager {
  private readonly mutex = new Mutex();
  private next?: number;
  private inFlight = 0;

  constructor(
    private readonly source: NonceSource | PublicClient,
    private readonly address: Address,
    readonly maxInFlight = 1,
  ) {
    if (maxInFlight < 1) throw new Error('maxInFlight must be >= 1');
  }

  /** True when no new trade can start right now. */
  get busy(): boolean {
    return this.mutex.locked || this.inFlight >= this.maxInFlight;
  }

  get inFlightCount(): number {
    return this.inFlight;
  }

  /** Reserves an in-flight slot; returns its release function, or null if all slots are taken. */
  tryAcquireSlot(): (() => void) | null {
    if (this.inFlight >= this.maxInFlight) return null;
    this.inFlight++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight--;
    };
  }

  /** Forget the cached nonce; the next allocation re-reads it from the node. */
  invalidate(): void {
    this.next = undefined;
  }

  /** Pre-loads the pending nonce so the first live trade does not stall on eth_getTransactionCount. */
  async warm(): Promise<number> {
    return this.mutex.runExclusive(async () => {
      if (this.next === undefined) this.next = await this.load();
      return this.next;
    });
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

  /** Non-blocking variant: returns null immediately if allocation is busy. */
  async tryWithNonce<T>(fn: (nonce: number) => Promise<{ consumed: boolean; value: T }>): Promise<T | null> {
    if (this.mutex.locked) return null;
    return this.withNonce(fn);
  }
}
