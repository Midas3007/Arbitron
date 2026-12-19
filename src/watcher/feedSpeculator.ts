/**
 * TODO §6 steps 2-3: act on the Arbitrum sequencer feed. Off unless ARBITRUM_FEED_TRADING=true.
 *
 * Fast zero-RPC path first (works on free RPCs with no eth_simulateV1):
 *   1. Parse the raw tx once; if a LocalSwapDecoder is attached, decode standard router & direct
 *      pool swaps locally in <0.2 ms and compute exact post-swap pool states with zero RPC calls.
 *   2. Hand those states straight to the watcher (`applySpeculativeStates`), which updates our pool
 *      copies ahead of the block and triggers the engine immediately via microtask.
 *   3. Fallback for complex/aggregator txs (1inch, Odos, etc.): simulate via `eth_simulateV1` if
 *      enabled and supported by the RPC. If the RPC repeatedly returns "method not found / unsupported",
 *      disable the RPC fallback automatically so free RPC rate limits are never wasted.
 *
 * Fallback: nothing here holds state of record. If the feed drops, or a prediction misses, real
 * logs replace speculative state and a pool whose feed tx doesn't show up within ttlMs is re-read.
 */
import { parseTransaction, recoverTransactionAddress, toHex, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import { simulateBlocks } from 'viem/actions';
import type { Logger } from '../utils/logger.js';
import type { PoolState } from '../venues/pools.js';
import type { PendingTx } from './chainWatcher.js';
import type { RawLog } from './feeds.js';
import type { LocalSwapDecoder } from './localSwapDecoder.js';
import type { FeedTx } from './sequencerFeed.js';

export interface FeedSpeculatorOptions {
  client: PublicClient;
  watcher: {
    applySpeculative(logs: readonly Pick<RawLog, 'address' | 'topics' | 'data'>[], tx: PendingTx, ttlMs?: number): string[];
    applySpeculativeStates?(updates: ReadonlyMap<string, PoolState>, tx: PendingTx, ttlMs?: number): string[];
  };
  logger: Logger;
  /** Optional zero-RPC local swap decoder (runs first; skips eth_simulateV1 & ecrecover when matched). */
  localDecoder?: LocalSwapDecoder;
  /** Disable eth_simulateV1 fallback completely (pure zero-RPC local mode for free RPCs). */
  localOnly?: boolean;
  /** Simulations in flight at once; flagged txs beyond this are dropped (counted). */
  maxInFlight?: number;
  /** Hard cap on eth_simulateV1 RPC calls per 60s window (0 = unlimited). Protects paid CU quotas. */
  maxSimsPerMin?: number;
  /** When true, only call eth_simulateV1 for likely price-moving DEX/aggregator swaps (major routers + size/gas floor). */
  selectiveSim?: boolean;
  /** Lowercase 0x-prefixed router/aggregator/pool addresses eligible when selectiveSim is true. */
  simTargetSet?: ReadonlySet<string>;
  /** Minimum native ETH value (wei) that qualifies a swap for selective eth_simulateV1 (default 0.25 ETH). */
  minSimEthWei?: bigint;
  /** Minimum gas limit that qualifies an ERC-20 aggregator swap for selective eth_simulateV1 (default 400_000n). */
  minSimGas?: bigint;
  /** Optional budget check (e.g. rpcBudget.canScanOnMain) — skips paid eth_simulateV1 once daily CU cap is reached. */
  canSimulate?: () => boolean;
  /** Re-read a speculatively updated pool if its real logs haven't arrived after this long. */
  ttlMs?: number;
  clock?: () => number;
  /** Injectable for tests. */
  simulate?: (tx: PendingTx) => Promise<{ ok: boolean; logs: Pick<RawLog, 'address' | 'topics' | 'data'>[] }>;
}

const UNSUPPORTED_SIM_RE = /method not found|not supported|does not exist|unsupported|eth_simulateV1/i;

const pct = (xs: number[], q: number) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]!);
};

export class FeedSpeculator {
  readonly stats = {
    flagged: 0,
    localPredicted: 0,
    localReverts: 0,
    localNoOp: 0,
    simulated: 0,
    simFailed: 0,
    swapReverts: 0,
    rpcErrors: 0,
    noPoolLogs: 0,
    applied: 0,
    dropped: 0,
    simSkippedSelective: 0,
    undecodable: 0,
  };
  private inFlight = 0;
  private simMs: number[] = [];
  private simTimestamps: number[] = [];
  private rpcSimUnsupported = false;
  private consecutiveUnsupported = 0;
  private readonly clock: () => number;

  constructor(private readonly o: FeedSpeculatorOptions) {
    this.clock = o.clock ?? Date.now;
  }

  /** A flagged feed transaction (from SequencerFeedMeter). Never throws. */
  async onFlagged(t: FeedTx): Promise<void> {
    this.stats.flagged++;
    const t0 = this.clock();
    const serialized = toHex(t.raw);
    let parsed: { to: Address | null; data: Hex; value: bigint; gas: bigint };
    try {
      const p = t.parsed ?? parseTransaction(serialized);
      parsed = {
        to: (p.to ?? null) as Address | null,
        data: (p.data ?? '0x') as Hex,
        value: p.value ?? 0n,
        gas: p.gas ?? 3_000_000n,
      };
    } catch {
      this.stats.undecodable++;
      return;
    }

    // ---- Fast path: zero-RPC local swap decoding + exact local pool math (<0.2 ms) ----
    if (this.o.localDecoder && this.o.watcher.applySpeculativeStates) {
      const local = this.o.localDecoder.predict(parsed);
      if (local.kind === 'predicted') {
        this.stats.localPredicted++;
        // Zero-RPC path: if fast-send is active we don't even need `from`; recover lazily only if needed.
        const tx: PendingTx = { hash: t.hash, from: zeroAddress, ...parsed, seenAt: t0, raw: serialized };
        const changed = this.o.watcher.applySpeculativeStates(local.updates, tx, this.o.ttlMs ?? 3_000);
        this.simMs.push(this.clock() - t0);
        if (this.simMs.length > 2_000) this.simMs = this.simMs.slice(-2_000);
        if (changed.length) this.stats.applied++;
        else this.stats.noPoolLogs++;
        return;
      }
      if (local.kind === 'reverts') {
        this.stats.localReverts++;
        this.stats.swapReverts++;
        return;
      }
      if (local.kind === 'no-op') {
        this.stats.localNoOp++;
        return;
      }
    }

    // ---- Fallback path: eth_simulateV1 (skipped if localOnly, budget exhausted, or RPC doesn't support it) ----
    if (this.o.localOnly || this.rpcSimUnsupported) return;
    if (this.o.canSimulate && !this.o.canSimulate()) {
      this.stats.simSkippedSelective++;
      return;
    }
    if (this.o.selectiveSim) {
      const toLc = parsed.to?.toLowerCase();
      const targetOk = !this.o.simTargetSet || (toLc !== undefined && this.o.simTargetSet.has(toLc));
      const minEth = this.o.minSimEthWei ?? 250_000_000_000_000_000n; // 0.25 ETH
      const minGas = this.o.minSimGas ?? 400_000n;
      const sizeOk = parsed.value >= minEth || parsed.gas >= minGas;
      if (!targetOk || !sizeOk) {
        this.stats.simSkippedSelective++;
        return;
      }
    }

    if (this.inFlight >= (this.o.maxInFlight ?? 4)) {
      this.stats.dropped++;
      return;
    }
    const cap = this.o.maxSimsPerMin ?? 0;
    if (cap > 0) {
      const cutoff = t0 - 60_000;
      while (this.simTimestamps.length && this.simTimestamps[0]! < cutoff) this.simTimestamps.shift();
      if (this.simTimestamps.length >= cap) {
        this.stats.dropped++;
        return;
      }
      this.simTimestamps.push(t0);
    }
    this.inFlight++;
    try {
      let tx: PendingTx;
      try {
        const from = await recoverTransactionAddress({ serializedTransaction: serialized as never });
        tx = { hash: t.hash, from, ...parsed, seenAt: t0 };
      } catch {
        this.stats.undecodable++;
        return;
      }
      const sim = await (this.o.simulate ?? this.simulate)(tx);
      this.consecutiveUnsupported = 0;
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
      const err = (e as Error).message.split('\n')[0] ?? '';
      if (UNSUPPORTED_SIM_RE.test(err)) {
        this.consecutiveUnsupported++;
        if (this.consecutiveUnsupported >= 3) {
          this.rpcSimUnsupported = true;
          this.o.logger.warn({ err }, 'eth_simulateV1 unsupported by RPC; switching feed trading to zero-RPC local decoder only');
        }
      }
      // The first few at info so the cause shows in the Railway log; the rest at debug.
      if (this.stats.rpcErrors <= 5) this.o.logger.info({ err }, 'feed tx simulation: RPC error');
      else this.o.logger.debug({ err }, 'feed tx simulation: RPC error');
    } finally {
      this.inFlight--;
    }
  }

  private simulate = async (tx: PendingTx): Promise<{ ok: boolean; logs: Pick<RawLog, 'address' | 'topics' | 'data'>[] }> => {
    const [blk] = await simulateBlocks(this.o.client, {
      validation: false,
      blocks: [
        {
          blockOverrides: { baseFeePerGas: 0n },
          // Top up the simulated swapper's virtual ETH balance so eth_simulateV1 never fails
          // with "total cost (gas * gas fee + value) exceeds balance" when RPC head lags behind feed.
          stateOverrides: tx.from && tx.from !== zeroAddress ? [{ address: tx.from, balance: 10n ** 22n }] : undefined,
          calls: [
            {
              account: tx.from,
              to: tx.to,
              data: tx.data,
              value: tx.value,
              gas: tx.gas,
              maxFeePerGas: 0n,
              maxPriorityFeePerGas: 0n,
            },
          ],
        },
      ],
    });
    const c = blk?.calls[0];
    if (!c || c.status !== 'success') return { ok: false, logs: [] };
    return { ok: true, logs: (c.logs ?? []).map((l) => ({ address: l.address, topics: l.topics as Hex[], data: l.data })) };
  };

  /** One line for Telegram /status. `behindFeed`: tries the broadcaster priced after a feed swap. */
  summaryLine(b?: { behindFeed: number; fastSent: number; fastWon: number; fastReverted: number; fastRevertUsdToday: number }, fastCapUsd?: number): string {
    const s = this.stats;
    if (!s.flagged) return 'Feed trading: on, no flagged swaps yet';
    const totalPredicted = s.simulated + s.localPredicted;
    if (!totalPredicted && s.rpcErrors && !s.swapReverts) return `Feed trading: NOT WORKING, all ${s.rpcErrors} simulations hit RPC errors (does the Arbitrum RPC support eth_simulateV1?)`;
    let tail = '';
    if (b) {
      tail = `; ${b.behindFeed} tries priced behind a feed swap`;
      if (fastCapUsd !== undefined) tail += `; fast sends ${b.fastSent} (${b.fastWon} won, ${b.fastReverted} missed, $${b.fastRevertUsdToday.toFixed(2)} of $${fastCapUsd.toFixed(2)} miss budget used today)`;
    }
    const localNote = s.localPredicted ? ` (${s.localPredicted} local 0-RPC)` : '';
    return `Feed trading: ${totalPredicted} swaps simulated${localNote} ahead of their block in ${pct(this.simMs, 0.5) ?? '?'} ms median (p90 ${pct(this.simMs, 0.9) ?? '?'} ms), ${s.applied} moved our pools; not usable: ${s.swapReverts} swaps that revert, ${s.rpcErrors} RPC errors, ${s.dropped} skipped while busy${tail}`;
  }

  statusFields(): Record<string, unknown> {
    return { feedTrading: { ...this.stats, rpcSimDisabled: this.rpcSimUnsupported, simMsMedian: pct(this.simMs, 0.5), simMsP90: pct(this.simMs, 0.9) } };
  }
}
