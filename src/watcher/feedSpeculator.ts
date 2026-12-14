/**
 * TODO §6 steps 2-3: act on the Arbitrum sequencer feed. Off unless ARBITRUM_FEED_TRADING=true.
 *
 * For each feed transaction the cheap calldata check flags (it names a tracked pool, or two
 * tracked tokens), this:
 *   1. recovers the sender and simulates the transaction alone on the latest block (eth_simulateV1),
 *      which gives the Swap / Sync logs it will emit;
 *   2. hands those logs to the watcher, which applies them to its pool copies ahead of the block
 *      and re-prices only the routes through those pools (the normal engine path);
 *   3. any trade picked from that state is simulated AFTER the feed transaction and its price
 *      checks use the price after it (txBroadcaster: pendingFor). Same checks as every trade.
 * Fallback: nothing here holds state of record. If the feed drops, or a simulation fails, the
 * watcher keeps running block by block exactly as before; real logs replace speculative state, and
 * a pool whose feed tx doesn't show up within a few seconds is re-read.
 */
import { parseTransaction, recoverTransactionAddress, toHex, type Address, type Hex, type PublicClient } from 'viem';
import { simulateBlocks } from 'viem/actions';
import type { Logger } from '../utils/logger.js';
import type { PendingTx } from './chainWatcher.js';
import type { RawLog } from './feeds.js';
import type { FeedTx } from './sequencerFeed.js';

export interface FeedSpeculatorOptions {
  client: PublicClient;
  watcher: { applySpeculative(logs: readonly Pick<RawLog, 'address' | 'topics' | 'data'>[], tx: PendingTx, ttlMs?: number): string[] };
  logger: Logger;
  /** Simulations in flight at once; flagged txs beyond this are dropped (counted). */
  maxInFlight?: number;
  /** Re-read a speculatively updated pool if its real logs haven't arrived after this long. */
  ttlMs?: number;
  clock?: () => number;
  /** Injectable for tests. */
  simulate?: (tx: PendingTx) => Promise<{ ok: boolean; logs: Pick<RawLog, 'address' | 'topics' | 'data'>[] }>;
}

const pct = (xs: number[], q: number) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]!);
};

export class FeedSpeculator {
  readonly stats = { flagged: 0, simulated: 0, simFailed: 0, swapReverts: 0, rpcErrors: 0, noPoolLogs: 0, applied: 0, dropped: 0, undecodable: 0 };
  private inFlight = 0;
  private simMs: number[] = [];
  private readonly clock: () => number;

  constructor(private readonly o: FeedSpeculatorOptions) {
    this.clock = o.clock ?? Date.now;
  }

  /** A flagged feed transaction (from SequencerFeedMeter). Never throws. */
  async onFlagged(t: FeedTx): Promise<void> {
    this.stats.flagged++;
    if (this.inFlight >= (this.o.maxInFlight ?? 4)) {
      this.stats.dropped++;
      return;
    }
    this.inFlight++;
    const t0 = this.clock();
    try {
      const serialized = toHex(t.raw);
      let tx: PendingTx;
      try {
        const p = parseTransaction(serialized);
        const from = await recoverTransactionAddress({ serializedTransaction: serialized as never });
        tx = { hash: t.hash, from, to: (p.to ?? null) as Address | null, data: (p.data ?? '0x') as Hex, value: p.value ?? 0n, gas: p.gas ?? 3_000_000n, seenAt: t0 };
      } catch {
        this.stats.undecodable++;
        return;
      }
      const sim = await (this.o.simulate ?? this.simulate)(tx);
      this.simMs.push(this.clock() - t0);
      if (this.simMs.length > 2_000) this.simMs = this.simMs.slice(-2_000);
      if (!sim.ok) {
        // The feed tx itself reverts (slippage, a rival bot's failed try): nothing to trade behind.
        this.stats.simFailed++;
        this.stats.swapReverts++;
        return;
      }
      this.stats.simulated++;
      const changed = this.o.watcher.applySpeculative(sim.logs, tx, this.o.ttlMs ?? 3_000);
      if (changed.length) this.stats.applied++;
      else this.stats.noPoolLogs++;
    } catch (e) {
      this.stats.simFailed++;
      this.stats.rpcErrors++;
      const err = (e as Error).message.split('\n')[0];
      // The first few at info so the cause shows in the Railway log; the rest at debug.
      if (this.stats.rpcErrors <= 5) this.o.logger.info({ err }, 'feed tx simulation: RPC error');
      else this.o.logger.debug({ err }, 'feed tx simulation: RPC error');
    } finally {
      this.inFlight--;
    }
  }

  private simulate = async (tx: PendingTx): Promise<{ ok: boolean; logs: Pick<RawLog, 'address' | 'topics' | 'data'>[] }> => {
    const [blk] = await simulateBlocks(this.o.client, {
      blocks: [{ calls: [{ account: tx.from, to: tx.to, data: tx.data, value: tx.value, gas: tx.gas }] }],
    });
    const c = blk?.calls[0];
    if (!c || c.status !== 'success') return { ok: false, logs: [] };
    return { ok: true, logs: (c.logs ?? []).map((l) => ({ address: l.address, topics: l.topics as Hex[], data: l.data })) };
  };

  /** One line for Telegram /status. `behindFeed`: tries the broadcaster priced after a feed swap. */
  summaryLine(b?: { behindFeed: number; fastSent: number; fastWon: number; fastReverted: number; fastRevertUsdToday: number }, fastCapUsd?: number): string {
    const s = this.stats;
    if (!s.flagged) return 'Feed trading: on, no flagged swaps yet';
    if (!s.simulated && s.rpcErrors && !s.swapReverts) return `Feed trading: NOT WORKING, all ${s.rpcErrors} simulations hit RPC errors (does the Arbitrum RPC support eth_simulateV1?)`;
    let tail = '';
    if (b) {
      tail = `; ${b.behindFeed} tries priced behind a feed swap`;
      if (fastCapUsd !== undefined) tail += `; fast sends ${b.fastSent} (${b.fastWon} won, ${b.fastReverted} missed, $${b.fastRevertUsdToday.toFixed(2)} of $${fastCapUsd.toFixed(2)} miss budget used today)`;
    }
    return `Feed trading: ${s.simulated} swaps simulated ahead of their block in ${pct(this.simMs, 0.5) ?? '?'} ms median (p90 ${pct(this.simMs, 0.9) ?? '?'} ms), ${s.applied} moved our pools; not usable: ${s.swapReverts} swaps that revert, ${s.rpcErrors} RPC errors, ${s.dropped} skipped while busy${tail}`;
  }

  statusFields(): Record<string, unknown> {
    return { feedTrading: { ...this.stats, simMsMedian: pct(this.simMs, 0.5), simMsP90: pct(this.simMs, 0.9) } };
  }
}
