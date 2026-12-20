/**
 * Keeps every tracked pool's state current, block by block.
 *
 *  - Swap / Sync events carry the new price, liquidity and tick (or reserves), so they are applied
 *    straight away: no extra RPC round trip before the engine can react.
 *  - Liquidity changes (Mint/Burn, v4 ModifyLiquidity), removed (re-orged) logs, a price that walks
 *    to the edge of the loaded tick words, and parent-hash mismatches mark the pool dirty and trigger
 *    a full re-read through Multicall3. Dirty pools are not traded.
 *  - Every reconcileMs the whole universe is re-read; disagreements with the event-applied state are
 *    counted and logged (they should be zero).
 *  - On (re)connect of a feed, logs since the last head are back-filled with eth_getLogs.
 *
 * Freshness gate: the engine only trades pools that are not dirty while the head is younger than
 * maxHeadAgeMs.
 */
import { Rolling } from '../monitoring/rolling.js';
import { keccak256, toHex, type Address, type Hex, type PublicClient } from 'viem';
import type { ChainConfig, ChainProtocols } from '../config/types.js';
import type { Logger } from '../utils/logger.js';
import { compress } from '../venues/math/v3math.js';
import type { ClState, Pool, PoolState } from '../venues/pools.js';
import { getLogsChunked, parseLog, type Feed, type FeedHandlers, type Head, type LogFilter, type RawLog } from './feeds.js';
import { fetchStates } from './stateReader.js';

const sig = (s: string): Hex => keccak256(toHex(s));

/**
 * A transaction seen on the sequencer feed but not yet in a block (TODO §6 step 2). Its effect is
 * applied to our pool copies ahead of time; the trade we send must be simulated after it.
 */
export interface PendingTx {
  hash: Hex;
  from: Address;
  to: Address | null;
  data: Hex;
  value: bigint;
  gas: bigint;
  seenAt: number;
  /** Serialized raw tx for lazy sender recovery if eth_simulateV1 fallback is ever needed. */
  raw?: Hex;
}

type SpecPool = Pool & { lastLogIndex: number; pendingTx?: PendingTx };
export const TOPIC = {
  UNIV2_SYNC: sig('Sync(uint112,uint112)'),
  AERO_SYNC: sig('Sync(uint256,uint256)'),
  V3_SWAP: sig('Swap(address,address,int256,int256,uint160,uint128,int24)'),
  PCS_SWAP: sig('Swap(address,address,int256,int256,uint160,uint128,int24,uint128,uint128)'),
  V3_MINT: sig('Mint(address,address,int24,int24,uint128,uint256,uint256)'),
  V3_BURN: sig('Burn(address,int24,int24,uint128,uint256,uint256)'),
  V4_SWAP: sig('Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)'),
  V4_MODIFY: sig('ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)'),
  /** Algebra directional-fee pools (Camelot V3) and single-fee Algebra v1.9. */
  ALGEBRA_FEE2: sig('Fee(uint16,uint16)'),
  ALGEBRA_FEE1: sig('Fee(uint16)'),
  CAMELOT_V2_FEE: sig('FeePercentUpdated(uint16,uint16)'),
} as const;

const WATCHED_LOG_TOPICS: Hex[] = [
  TOPIC.UNIV2_SYNC,
  TOPIC.AERO_SYNC,
  TOPIC.V3_SWAP,
  TOPIC.PCS_SWAP,
  TOPIC.V3_MINT,
  TOPIC.V3_BURN,
  TOPIC.V4_SWAP,
  TOPIC.V4_MODIFY,
  TOPIC.ALGEBRA_FEE2,
  TOPIC.ALGEBRA_FEE1,
  TOPIC.CAMELOT_V2_FEE,
];

const word = (data: Hex, i: number): bigint => BigInt(`0x${data.slice(2 + 64 * i, 2 + 64 * (i + 1)) || '0'}`);
const FETCHED = Number.MAX_SAFE_INTEGER;

export interface WatcherStats {
  heads: number;
  logs: number;
  dupLogs: number;
  applied: number;
  refetches: number;
  reorgs: number;
  backfills: number;
  reconciles: number;
  reconcileMismatches: number;
  feedsUp: number;
  /** Pools updated from a sequencer-feed tx ahead of its block (TODO §6). */
  speculative: number;
  /** Feed updates refused (second pending tx on a pool, or a log we can't apply exactly). */
  speculativeConflicts: number;
}

export interface ChainWatcherOptions {
  chain: ChainConfig;
  client: PublicClient;
  protocols: ChainProtocols;
  pools: Pool[];
  /** Builds the feeds; receives the watcher's handlers. */
  makeFeeds: (h: FeedHandlers) => Feed[];
  logger: Logger;
  windowWords: number;
  reconcileMs: number;
  /** Full re-read (ticks too) every this many ms; the reconcileMs checks in between read heads only. */
  reconcileFullMs?: number;
  /** Back-fill at most this many blocks with eth_getLogs; beyond that, re-read everything. */
  maxBackfillBlocks?: bigint;
  /** Multicall chunking/retry overrides. */
  reader?: { chunkSize?: number; concurrency?: number; retries?: number };
  clock?: () => number;
}

type UpdateListener = (changed: ReadonlySet<string>, head: Head | undefined) => void;

export class ChainWatcher {
  readonly pools = new Map<string, Pool>();
  head?: Head;
  readonly stats: WatcherStats = { heads: 0, logs: 0, dupLogs: 0, applied: 0, refetches: 0, reorgs: 0, backfills: 0, reconciles: 0, reconcileMismatches: 0, feedsUp: 0, speculative: 0, speculativeConflicts: 0 };

  private readonly byAddr = new Map<string, Pool>();
  private readonly byV4 = new Map<string, Pool>();
  private readonly hashes = new Map<bigint, Hex>();
  private readonly touched = new Map<bigint, Set<string>>();
  private readonly seenLogs = new Set<string>();
  private readonly seenHeads = new Set<string>();
  private readonly listeners: UpdateListener[] = [];
  private changed = new Set<string>();
  private flushPending = false;
  private readonly refetchQueue = new Set<string>();
  private refetching = false;
  private feeds: Feed[] = [];
  private readonly upFeeds = new Set<string>();
  private reconcileTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly o: ChainWatcherOptions) {
    for (const p of o.pools) this.addPool(p);
  }

  private now(): number {
    return (this.o.clock ?? Date.now)();
  }

  private addPool(p: Pool): void {
    this.pools.set(p.meta.id, p);
    if (p.meta.v4) this.byV4.set(p.meta.v4.poolId.toLowerCase(), p);
    else this.byAddr.set(p.meta.address.toLowerCase(), p);
    (p as Pool & { lastLogIndex?: number }).lastLogIndex = FETCHED;
  }

  private readonly taps: { log?: (pool: Pool, l: RawLog) => void; head?: (h: Head) => void }[] = [];

  /** Observers (race meter): every first-seen head, and every first-seen log routed to a pool. */
  tap(t: { log?: (pool: Pool, l: RawLog) => void; head?: (h: Head) => void }): void {
    this.taps.push(t);
  }

  onUpdate(cb: UpdateListener): void {
    this.listeners.push(cb);
  }

  filters(): LogFilter[] {
    const addrs: Address[] = [...this.byAddr.values()].map((p) => p.meta.address);
    const hasV4 = this.byV4.size > 0 && Boolean(this.o.protocols.uniswapV4);
    if (hasV4) {
      addrs.push(this.o.protocols.uniswapV4!.poolManager);
    }
    if (addrs.length === 0) return [];
    // Single combined log filter keeps every WebSocket at 2 subscriptions total (newHeads + 1 logs),
    // preventing "Subscription limit exceeded" on free public WS providers (dRPC / PublicNode)
    // and avoiding multi-topic[1] arrays that fail eth_getLogs during backfill.
    return [{ address: addrs, topics: [WATCHED_LOG_TOPICS] }];
  }

  start(): void {
    this.stopped = false;
    const handlers: FeedHandlers = {
      onHead: (h) => this.onHead(h),
      onLog: (l) => this.onLog(l),
      onConnected: (f) => {
        this.upFeeds.add(f);
        this.stats.feedsUp = this.upFeeds.size;
        void this.backfill(f);
      },
      onDisconnected: (f, reason) => {
        this.upFeeds.delete(f);
        this.stats.feedsUp = this.upFeeds.size;
        this.o.logger.warn({ feed: f, reason }, 'feed down');
      },
    };
    this.feeds = this.o.makeFeeds(handlers);
    const f = this.filters();
    for (const feed of this.feeds) {
      feed.setFilters(f);
      feed.start();
    }
    if (this.o.reconcileMs > 0) {
      this.reconcileTimer = setInterval(() => void this.reconcile(), this.o.reconcileMs);
      this.reconcileTimer.unref?.();
    }
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.reconcileTimer);
    for (const f of this.feeds) f.stop();
  }

  /** Wakes any adaptive polling feeds immediately (e.g. on a pool swap or external price update). */
  wake(): void {
    for (const f of this.feeds) f.wake?.();
  }

  headAgeMs(): number {
    return this.head ? this.now() - this.head.receivedAt : Number.POSITIVE_INFINITY;
  }

  isFresh(p: Pool): boolean {
    return !p.dirty && p.state !== null && this.headAgeMs() <= this.o.chain.maxHeadAgeMs;
  }

  // ------------------------------------------------------------------ heads

  private readonly headLag = new Rolling(100);

  /** Median of (receive time - block timestamp) over the last 100 heads, ms. */
  headLagMs(): number | undefined {
    const m = this.headLag.median();
    return m === undefined ? undefined : Math.round(m);
  }

  onHead(h: Head): void {
    const key = h.hash.toLowerCase();
    if (this.seenHeads.has(key)) return;
    this.seenHeads.add(key);
    // Field notes §4.8: when the node delivered the block vs when it was made (first copy only).
    // Block timestamps are whole seconds, so single values are coarse; the median is what counts.
    if (h.timestamp > 0n) this.headLag.push(h.receivedAt - Number(h.timestamp) * 1000);
    trimSet(this.seenHeads, 4_096);
    this.stats.heads++;
    for (const t of this.taps) t.head?.(h);
    const prev = this.head;
    const knownParent = this.hashes.get(h.number - 1n);
    const knownHere = this.hashes.get(h.number);
    const parentConflict = knownParent !== undefined && knownParent.toLowerCase() !== h.parentHash.toLowerCase();
    const older = prev !== undefined && h.number <= prev.number;
    // An older block is a reorg only if it contradicts a block we hold. Otherwise it is a slow
    // feed catching up: ignore it rather than refetch pools and move our head backwards.
    if (older && !parentConflict && (knownHere === undefined || knownHere.toLowerCase() === key)) return;
    const reorg = parentConflict || older;
    if (reorg) {
      this.stats.reorgs++;
      const ids = new Set<string>();
      const from = h.number - BigInt(this.o.chain.reorgSafetyDepth);
      for (const [b, set] of this.touched) if (b >= from) for (const id of set) ids.add(id);
      for (const b of [...this.hashes.keys()]) if (b >= h.number) this.hashes.delete(b);
      this.o.logger.warn({ at: h.number, pools: ids.size }, 'reorg detected; re-reading touched pools');
      this.head = h; // re-read at the new head, not the orphaned one
      this.refetch(ids);
    }
    if (!prev || h.number >= prev.number || reorg) this.head = h;
    this.hashes.set(h.number, h.hash);
    const floor = h.number - BigInt(this.o.chain.reorgSafetyDepth);
    for (const b of this.hashes.keys()) if (b < floor) this.hashes.delete(b);
    for (const b of this.touched.keys()) if (b < floor) this.touched.delete(b);
    if (prev && h.number > prev.number + 1n && this.upFeeds.size === 0) void this.backfill('gap');
    this.scheduleFlush();
  }

  // ------------------------------------------------------------------ logs

  onLog(l: RawLog): void {
    const key = `${l.blockHash.toLowerCase()}:${l.logIndex}:${l.removed ? 1 : 0}`;
    if (this.seenLogs.has(key)) {
      this.stats.dupLogs++;
      return;
    }
    this.seenLogs.add(key);
    trimSet(this.seenLogs, 50_000);
    this.stats.logs++;
    const pool = this.route(l);
    if (!pool) return;
    let set = this.touched.get(l.blockNumber);
    if (!set) this.touched.set(l.blockNumber, (set = new Set()));
    set.add(pool.meta.id);
    if (l.removed) return this.refetch([pool.meta.id]);
    this.apply(pool, l);
    for (const t of this.taps) t.log?.(pool, l);
  }

  /** The tracked pool a log belongs to (v4: by pool id), if any. */
  route(l: Pick<RawLog, 'address' | 'topics'>): Pool | undefined {
    const a = l.address.toLowerCase();
    if (this.o.protocols.uniswapV4 && a === this.o.protocols.uniswapV4.poolManager.toLowerCase()) {
      return l.topics[1] ? this.byV4.get(l.topics[1].toLowerCase()) : undefined;
    }
    return this.byAddr.get(a);
  }

  private apply(pool: Pool, l: RawLog): void {
    const p = pool as SpecPool;
    if (l.blockNumber < p.block || (l.blockNumber === p.block && l.logIndex <= p.lastLogIndex)) return; // already reflected
    const r = this.nextState(p, l);
    if (r.next) {
      p.state = r.next;
      p.block = l.blockNumber;
      p.lastLogIndex = l.logIndex;
      p.updatedAtMs = this.now();
      p.pendingTx = undefined; // a real log replaces any state applied from the feed
      this.stats.applied++;
      this.changed.add(p.meta.id);
      this.scheduleFlush();
    }
    if (r.refetch) this.refetch([p.meta.id]);
  }

  /** The state a log leads to (null: nothing to apply), and whether the pool must be re-read. */
  private nextState(p: Pick<Pool, 'meta' | 'state'>, l: Pick<RawLog, 'topics' | 'data'>): { next: PoolState | null; refetch: boolean } {
    const t0 = l.topics[0]?.toLowerCase();
    const s = p.state;
    switch (p.meta.kind) {
      case 'uniV2':
      case 'camelotV2':
      case 'aeroV2': {
        const want = p.meta.kind === 'aeroV2' ? TOPIC.AERO_SYNC : TOPIC.UNIV2_SYNC;
        if (p.meta.kind === 'camelotV2' && t0 !== want.toLowerCase()) return { next: null, refetch: true }; // fee change etc.
        if (t0 !== want.toLowerCase()) return { next: null, refetch: false }; // Swap/Mint/Burn are followed by Sync in the same tx
        if (s?.type !== 'v2') return { next: null, refetch: true };
        return { next: { ...s, reserve0: word(l.data, 0), reserve1: word(l.data, 1) }, refetch: false };
      }
      case 'uniV3':
      case 'slipstream':
      case 'pancakeV3': {
        const swapTopic = p.meta.kind === 'pancakeV3' ? TOPIC.PCS_SWAP : TOPIC.V3_SWAP;
        if (t0 === swapTopic.toLowerCase() && s?.type === 'cl') {
          const next = this.withSwap(s, word(l.data, 2), word(l.data, 3), word(l.data, 4));
          return { next, refetch: this.nearWindowEdge(next) };
        }
        return { next: null, refetch: true }; // Mint / Burn / anything else: re-read ticks
      }
      case 'algebra': {
        if (t0 === TOPIC.V3_SWAP.toLowerCase() && s?.type === 'cl') {
          const next = this.withSwap(s, word(l.data, 2), word(l.data, 3), word(l.data, 4));
          return { next, refetch: this.nearWindowEdge(next) };
        }
        if ((t0 === TOPIC.ALGEBRA_FEE2.toLowerCase() || t0 === TOPIC.ALGEBRA_FEE1.toLowerCase()) && s?.type === 'cl') {
          const f0 = word(l.data, 0);
          const f1 = t0 === TOPIC.ALGEBRA_FEE2.toLowerCase() ? word(l.data, 1) : f0;
          return { next: { ...s, fee: f0, fee0to1: f0, fee1to0: f1 }, refetch: false };
        }
        return { next: null, refetch: true };
      }
      case 'uniV4': {
        if (t0 === TOPIC.V4_SWAP.toLowerCase() && s?.type === 'cl') {
          const next = this.withSwap(s, word(l.data, 2), word(l.data, 3), word(l.data, 4));
          return { next, refetch: this.nearWindowEdge(next) };
        }
        return { next: null, refetch: true };
      }
    }
    return { next: null, refetch: false };
  }

  /**
   * Applies a feed transaction's simulated logs to our pool copies before its block exists
   * (TODO §6 step 2). The pool's block and log position stay as they were, so the real logs
   * replace this state when the block lands; if they don't within ttlMs, the pool is re-read.
   * A pool already carrying another pending transaction, or a log we can't apply exactly
   * (liquidity change, tick-window edge), is marked dirty and re-read: not traded on a guess.
   * Returns the ids of pools that changed.
   */
  applySpeculative(logs: readonly Pick<RawLog, 'address' | 'topics' | 'data'>[], tx: PendingTx, ttlMs = 3_000): string[] {
    const byPool = new Map<SpecPool, Pick<RawLog, 'address' | 'topics' | 'data'>[]>();
    for (const l of logs) {
      const pool = this.route(l) as SpecPool | undefined;
      if (pool) byPool.set(pool, [...(byPool.get(pool) ?? []), l]);
    }
    const applied: string[] = [];
    for (const [p, ls] of byPool) {
      if (!this.isFresh(p)) continue;
      let ok = !(p.pendingTx && p.pendingTx.hash !== tx.hash);
      let st = p.state;
      for (const l of ls) {
        if (!ok) break;
        const r = this.nextState({ meta: p.meta, state: st }, l);
        if (r.refetch) ok = false;
        else if (r.next) st = r.next;
      }
      if (!ok) {
        this.stats.speculativeConflicts++;
        p.dirty = true;
        this.refetch([p.meta.id]);
        continue;
      }
      if (st === p.state) continue;
      p.state = st;
      p.pendingTx = tx;
      p.updatedAtMs = this.now();
      this.stats.speculative++;
      this.changed.add(p.meta.id);
      applied.push(p.meta.id);
    }
    if (applied.length) {
      this.scheduleFlush(true);
      setTimeout(() => {
        const stale = applied.filter((id) => (this.pools.get(id) as SpecPool | undefined)?.pendingTx?.hash === tx.hash);
        if (stale.length) this.refetch(stale);
      }, ttlMs).unref?.();
    }
    return applied;
  }

  /**
   * Applies locally predicted post-swap pool states from a sequencer-feed tx with zero RPC calls.
   * Same conflict/freshness/TTL invariants as applySpeculative().
   */
  applySpeculativeStates(updates: ReadonlyMap<string, PoolState>, tx: PendingTx, ttlMs = 3_000): string[] {
    const applied: string[] = [];
    for (const [id, next] of updates) {
      const p = this.pools.get(id) as SpecPool | undefined;
      if (!p || !this.isFresh(p)) continue;
      if (p.pendingTx && p.pendingTx.hash !== tx.hash) {
        this.stats.speculativeConflicts++;
        p.dirty = true;
        this.refetch([p.meta.id]);
        continue;
      }
      if (next.type === 'cl' && this.nearWindowEdge(next)) {
        this.stats.speculativeConflicts++;
        p.dirty = true;
        this.refetch([p.meta.id]);
        continue;
      }
      p.state = next;
      p.pendingTx = tx;
      p.updatedAtMs = this.now();
      this.stats.speculative++;
      this.changed.add(p.meta.id);
      applied.push(p.meta.id);
    }
    if (applied.length) {
      this.scheduleFlush(true);
      setTimeout(() => {
        const stale = applied.filter((id) => (this.pools.get(id) as SpecPool | undefined)?.pendingTx?.hash === tx.hash);
        if (stale.length) this.refetch(stale);
      }, ttlMs).unref?.();
    }
    return applied;
  }

  /**
   * The feed transaction a route has to be simulated after, from its pool addresses (or V4 ids):
   * undefined when none of them carries one, 'conflict' when they carry different ones.
   */
  pendingFor(poolAddrs: readonly string[]): { tx: PendingTx; sqrtByPool: Map<string, bigint> } | 'conflict' | undefined {
    let tx: PendingTx | undefined;
    const sqrtByPool = new Map<string, bigint>();
    for (const a of poolAddrs) {
      const k = a.toLowerCase();
      const p = (this.byAddr.get(k) ?? this.pools.get(k)) as SpecPool | undefined;
      if (!p?.pendingTx) continue;
      if (tx && tx.hash !== p.pendingTx.hash) return 'conflict';
      tx = p.pendingTx;
      if (p.state?.type === 'cl') sqrtByPool.set(k, p.state.sqrtPriceX96);
    }
    return tx ? { tx, sqrtByPool } : undefined;
  }

  /** Pending feed tx hash carried by any of `poolIds`, if any (used to avoid dedup collisions on speculative updates). */
  pendingHash(poolIds: readonly string[]): Hex | undefined {
    for (const id of poolIds) {
      const p = this.pools.get(id) as SpecPool | undefined;
      if (p?.pendingTx) return p.pendingTx.hash;
    }
    return undefined;
  }

  private withSwap(s: ClState, sqrt: bigint, liq: bigint, tickWord: bigint): ClState {
    return { ...s, sqrtPriceX96: sqrt, liquidity: liq, tick: Number(BigInt.asIntN(256, tickWord)) };
  }

  private nearWindowEdge(s: ClState): boolean {
    const w = compress(s.tick, s.tickSpacing) >> 8;
    return w <= s.wordLo || w >= s.wordHi;
  }

  // ------------------------------------------------------------------ re-reads

  refetch(ids: Iterable<string>): void {
    for (const id of ids) {
      const p = this.pools.get(id);
      if (!p) continue;
      p.dirty = true;
      this.refetchQueue.add(id);
      this.changed.add(id);
    }
    if (!this.refetching) void this.runRefetch();
  }

  private async runRefetch(): Promise<void> {
    if (this.refetching || this.stopped) return;
    this.refetching = true;
    try {
      while (this.refetchQueue.size > 0 && !this.stopped) {
        const ids = [...this.refetchQueue];
        this.refetchQueue.clear();
        const at = this.head?.number ?? (await this.o.client.getBlockNumber());
        const pools = ids.map((id) => this.pools.get(id)!).filter(Boolean);
        this.stats.refetches += pools.length;
        let states: Map<string, PoolState | null>;
        try {
          states = await fetchStates({ client: this.o.client, ...this.o.reader }, this.o.protocols, pools.map((p) => p.meta), at, this.o.windowWords);
        } catch (e) {
          this.o.logger.warn({ err: (e as Error).message.split('\n')[0], pools: ids.length }, 're-read failed; retrying');
          for (const id of ids) this.refetchQueue.add(id);
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        for (const p of pools) {
          const st = states.get(p.meta.id);
          if (p.block > at) {
            this.refetchQueue.add(p.meta.id); // a newer log landed while we were reading
            continue;
          }
          p.state = st ?? null;
          p.block = at;
          (p as SpecPool).lastLogIndex = FETCHED;
          (p as SpecPool).pendingTx = undefined;
          p.updatedAtMs = this.now();
          p.dirty = st === null || st === undefined;
          this.changed.add(p.meta.id);
        }
        this.scheduleFlush();
      }
    } finally {
      this.refetching = false;
    }
  }

  private async backfill(reason: string): Promise<void> {
    if (!this.head || this.stopped) return;
    const from = this.head.number > 2n ? this.head.number - 2n : 0n;
    try {
      const latest = await this.o.client.getBlockNumber();
      if (latest < from) return;
      if (latest - from > (this.o.maxBackfillBlocks ?? 1_000n)) {
        this.o.logger.warn({ from, latest }, 'gap too large to back-fill; re-reading all pools');
        return this.refetch(this.pools.keys());
      }
      this.stats.backfills++;
      for (const f of this.filters()) {
        for (const l of await getLogsChunked(this.o.client, f, from, latest)) this.onLog(parseLog(l, `backfill:${reason}`));
      }
    } catch (e) {
      this.o.logger.warn({ err: (e as Error).message.split('\n')[0] }, 'back-fill failed; re-reading all pools');
      this.refetch(this.pools.keys());
    }
  }

  /** Re-reads every pool and counts disagreements with the event-applied state. */
  private reconciles = 0;

  /**
   * Drift check (13 Dec: the full re-read every 30 s was most of the bot's billed traffic, ~3.5 MB
   * a time on Arbitrum). Every reconcileMs: each pool's price, liquidity and fees only; a pool that
   * disagrees with our copy is re-read in full. Every reconcileFullMs: everything in full, ticks too.
   */
  async reconcile(full?: boolean): Promise<number> {
    if (this.stopped) return 0;
    const every = Math.max(1, Math.round((this.o.reconcileFullMs ?? this.o.reconcileMs) / this.o.reconcileMs));
    const doFull = full ?? this.reconciles % every === 0;
    const at = this.head?.number ?? (await this.o.client.getBlockNumber());
    const pools = [...this.pools.values()];
    let states: Map<string, PoolState | null>;
    try {
      states = await fetchStates({ client: this.o.client, ...this.o.reader }, this.o.protocols, pools.map((p) => p.meta), at, this.o.windowWords, !doFull);
    } catch (e) {
      this.o.logger.warn({ err: (e as Error).message.split('\n')[0] }, 'reconcile read failed');
      return 0;
    }
    this.reconciles++;
    this.stats.reconciles++;
    const mismatched: string[] = [];
    const reread: string[] = [];
    for (const p of pools) {
      // A pool carrying a feed tx ahead of its block is skipped; its own re-read follows.
      if (p.block > at || p.dirty || (p as SpecPool).pendingTx) continue;
      const fresh = states.get(p.meta.id) ?? null;
      if (!doFull) {
        if (sameHead(p.state, fresh)) {
          p.block = at; // nothing moved: our copy (ticks included) is still the chain's
          p.updatedAtMs = this.now();
        } else {
          if (p.block === at) mismatched.push(p.meta.id);
          reread.push(p.meta.id);
        }
        continue;
      }
      if (p.block === at && !sameState(p.state, fresh)) mismatched.push(p.meta.id);
      p.state = fresh;
      p.block = at;
      (p as SpecPool).lastLogIndex = FETCHED;
      p.updatedAtMs = this.now();
      p.dirty = fresh === null;
      this.changed.add(p.meta.id);
    }
    if (reread.length) this.refetch(reread);
    if (mismatched.length) {
      this.stats.reconcileMismatches += mismatched.length;
      this.o.logger.warn({ at, pools: mismatched.slice(0, 10), count: mismatched.length }, 'reconcile: event-applied state disagreed with chain');
    }
    this.scheduleFlush();
    return mismatched.length;
  }

  private scheduleFlush(urgent = false): void {
    if (this.flushPending) return;
    this.flushPending = true;
    const run = () => {
      this.flushPending = false;
      const changed = this.changed;
      this.changed = new Set();
      for (const cb of this.listeners) {
        try {
          cb(changed, this.head);
        } catch (e) {
          this.o.logger.error({ err: (e as Error).message }, 'watcher listener threw');
        }
      }
    };
    if (urgent) queueMicrotask(run);
    else setImmediate(run);
  }

  poolByAddress(a: Address): Pool | undefined {
    const k = a.toLowerCase();
    return this.byAddr.get(k) ?? this.pools.get(k);
  }
}

/** Compares the parts of a state the swap math uses. */
/** Same price, liquidity and fees (ticks not compared): what a heads-only read can check. */
export function sameHead(a: PoolState | null, b: PoolState | null): boolean {
  if (!a || !b) return a === b;
  if (a.type === 'v2' && b.type === 'v2') return a.reserve0 === b.reserve0 && a.reserve1 === b.reserve1 && a.fee === b.fee;
  if (a.type === 'cl' && b.type === 'cl') return a.sqrtPriceX96 === b.sqrtPriceX96 && a.liquidity === b.liquidity && a.tick === b.tick && a.fee0to1 === b.fee0to1 && a.fee1to0 === b.fee1to0;
  return false;
}

export function sameState(a: PoolState | null, b: PoolState | null): boolean {
  if (!a || !b) return a === b;
  if (a.type === 'v2' && b.type === 'v2') return a.reserve0 === b.reserve0 && a.reserve1 === b.reserve1 && a.fee === b.fee;
  if (a.type === 'cl' && b.type === 'cl') {
    if (a.sqrtPriceX96 !== b.sqrtPriceX96 || a.liquidity !== b.liquidity || a.tick !== b.tick || a.fee0to1 !== b.fee0to1 || a.fee1to0 !== b.fee1to0) return false;
    for (const [t, net] of b.ticks) {
      const mine = a.ticks.get(t);
      if (mine !== undefined && mine !== net) return false;
    }
    return true;
  }
  return false;
}

/** Drops the oldest half of a Set (insertion order) once it exceeds `max`, keeping recent entries for dedup. */
export function trimSet<T>(set: Set<T>, max: number): void {
  if (set.size <= max) return;
  let drop = set.size - Math.floor(max / 2);
  for (const v of set) {
    if (drop-- <= 0) break;
    set.delete(v);
  }
}
