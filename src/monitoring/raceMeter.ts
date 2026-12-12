/**
 * Race meter (field notes §1, §6): who wins the arbitrage on our pools, what they pay, and why we
 * missed what we missed.
 *
 * How a fill is recognised, without trusting any label:
 *   1. The watcher already receives every swap on the pools we track. A transaction that touches
 *      two or more of them in one block is a candidate.
 *   2. Its receipt is read and every swap event in it is decoded (Uniswap V2/V3/V4, PancakeSwap V3,
 *      Aerodrome, Slipstream), including pools we don't track (tokens looked up once and cached).
 *   3. Per token, the sender's net = -(sum of what the pools received). It's an arbitrage when the
 *      sender gains at least one token and loses none: the shape of every atomic arb, whatever
 *      route or flash source it used. Gross = the gains in USD, before gas.
 *
 * Kept per operator (the sending wallet, which survives contract redeploys): fills, share, gross,
 * gas+tip as % of gross by gap size, median gwei, and every new contract it sends to. For each
 * rival fill worth MISSED_MIN_USD or more, the reason we didn't get it is recorded.
 *
 * Monitoring must never starve trading (field notes §5): receipts are read one at a time under a
 * per-minute cap, after the block has passed, and dropped (counted) when over the cap.
 */
import { formatGwei, parseAbi, type Address, type Hex, type PublicClient, type TransactionReceipt } from 'viem';
import type { TokenInfo } from '../config/types.js';
import type { Logger } from '../utils/logger.js';
import type { Pool } from '../venues/pools.js';
import type { Head, RawLog } from '../watcher/feeds.js';
import { TOPIC } from '../watcher/chainWatcher.js';
import { appendCsv } from './csv.js';
import { scrubUrls } from '../utils/logger.js';
import { Rolling } from './rolling.js';
import { join } from 'node:path';
import { keccak256, toHex } from 'viem';

const sig = (s: string) => keccak256(toHex(s)).toLowerCase();
export const SWAP_TOPIC = {
  UNIV2: sig('Swap(address,uint256,uint256,uint256,uint256,address)'),
  AERO: sig('Swap(address,address,uint256,uint256,uint256,uint256)'),
  V3: TOPIC.V3_SWAP.toLowerCase(),
  PCS: TOPIC.PCS_SWAP.toLowerCase(),
  V4: TOPIC.V4_SWAP.toLowerCase(),
} as const;

const TOKENS_ABI = parseAbi(['function token0() view returns (address)', 'function token1() view returns (address)']);
const U = (data: Hex, i: number): bigint => BigInt(`0x${data.slice(2 + 64 * i, 2 + 64 * (i + 1)) || '0'}`);
const S = (data: Hex, i: number): bigint => {
  const v = U(data, i);
  return v >= 1n << 255n ? v - (1n << 256n) : v;
};

/** One decoded swap: what the pool received (+) or paid (-) of each of its two tokens. */
export interface PoolDelta {
  pool: string;
  token0?: Address;
  token1?: Address;
  d0: bigint;
  d1: bigint;
}

/** Decodes a swap log into the pool's own deltas, or null if it isn't a known swap event. */
export function decodeSwap(l: { address: Address; topics: readonly Hex[]; data: Hex }, poolManager?: Address): PoolDelta | null {
  const t0 = l.topics[0]?.toLowerCase();
  const a = l.address.toLowerCase();
  if (t0 === SWAP_TOPIC.V3 || t0 === SWAP_TOPIC.PCS) return { pool: a, d0: S(l.data, 0), d1: S(l.data, 1) };
  if (t0 === SWAP_TOPIC.UNIV2 || t0 === SWAP_TOPIC.AERO) return { pool: a, d0: U(l.data, 0) - U(l.data, 2), d1: U(l.data, 1) - U(l.data, 3) };
  if (t0 === SWAP_TOPIC.V4 && poolManager && a === poolManager.toLowerCase() && l.topics[1]) {
    // v4 reports the swapper's balance delta; the pool's is the negation.
    return { pool: l.topics[1].toLowerCase(), d0: -S(l.data, 0), d1: -S(l.data, 1) };
  }
  return null;
}

export interface Fill {
  block: bigint;
  tx: Hex;
  operator: Address;
  contract: Address | null;
  ours: boolean;
  grossUsd: number;
  costUsd: number;
  tipUsd: number;
  tipGwei: number;
  gasUsed: bigint;
  pools: string[];
  /** Tracked pool ids among `pools` (engine keys), and their hop addresses (monitor keys). */
  tracked: string[];
  trackedAddrs: string[];
  /** Distinct pools swapped that we don't track. */
  outside: number;
  /** True if every swap's tokens were known (gross is complete). */
  complete: boolean;
}

/**
 * Sender's net per token from pool deltas. Returns null when any token can't be identified.
 */
export function netFlows(deltas: readonly PoolDelta[]): Map<string, bigint> | null {
  const net = new Map<string, bigint>();
  for (const d of deltas) {
    if (!d.token0 || !d.token1) return null;
    const t0 = d.token0.toLowerCase();
    const t1 = d.token1.toLowerCase();
    net.set(t0, (net.get(t0) ?? 0n) - d.d0);
    net.set(t1, (net.get(t1) ?? 0n) - d.d1);
  }
  return net;
}

export type Pricer = (token: string, raw: bigint) => number | undefined;

/** Gross USD if the flows are an arbitrage (gains, no losses), else null. */
export function arbGross(net: Map<string, bigint>, usd: Pricer, dustUsd = 0.01): number | null {
  let gross = 0;
  let gained = false;
  for (const [t, v] of net) {
    if (v === 0n) continue;
    const x = usd(t, v);
    if (v < 0n) {
      if (x === undefined || x < -dustUsd) return null;
      continue;
    }
    if (x === undefined) return null; // gain in a token we can't price: can't size it
    if (x > dustUsd) gained = true;
    gross += x;
  }
  return gained ? gross : null;
}

export type MissReason =
  | 'outside-universe'
  | 'same-block-backrun'
  | 'lost-race'
  | 'saw-not-sent'
  | 'below-our-min'
  | 'data-stale'
  | 'no-gap-seen'
  | 'no-scan';

export interface RaceMeterOptions {
  chain: string;
  client: PublicClient;
  route: (l: Pick<RawLog, 'address' | 'topics'>) => Pool | undefined;
  poolManager?: Address;
  tokens: readonly TokenInfo[];
  price: (token: Address) => number | undefined;
  nativeUsd: () => number | undefined;
  ourWallets: readonly Address[];
  minProfitUsd: number;
  missedMinUsd: number;
  maxReceiptsPerMin: number;
  dir?: string;
  logger: Logger;
  /** Engine view: what it saw for these pool ids in [from, to]. */
  sight?: (poolIds: readonly string[], from: bigint, to: bigint) => { looked: boolean; stale: boolean; bestNetUsd?: number };
  /** Monitor view: our most relevant try through these pool addresses in [from, to]. */
  attempt?: (pools: readonly string[], from: bigint, to: bigint) => { status: string; detail?: string } | undefined;
  clock?: () => number;
}

interface OperatorStats {
  fills: number;
  grossUsd: number;
  costUsd: number;
  gwei: Rolling;
  contracts: Map<string, bigint>;
  lastContract?: string;
  byGap: Record<GapBucket, { fills: number; grossUsd: number; costUsd: number }>;
  ours: boolean;
}

const GAP_BUCKETS = ['<$1', '$1-5', '$5-20', '>$20'] as const;
type GapBucket = (typeof GAP_BUCKETS)[number];
const bucketOf = (usd: number): GapBucket => (usd < 1 ? '<$1' : usd < 5 ? '$1-5' : usd < 20 ? '$5-20' : '>$20');

type SwapLog = Pick<RawLog, 'address' | 'topics' | 'data' | 'logIndex'>;

interface Analysis {
  grossUsd: number;
  pools: string[];
  trackedIds: Map<string, string>;
  outside: number;
}

export class RaceMeter {
  readonly stats = {
    swapLogs: 0,
    candidates: 0,
    arbs: 0,
    arbsElsewhere: 0,
    arbsElsewhereUsd: 0,
    receipts: 0,
    droppedOverCap: 0,
    receiptErrors: 0,
    fills: 0,
    ourFills: 0,
    missed: 0,
    contractChanges: 0,
  };
  day: string;
  private operators = new Map<string, OperatorStats>();
  private missedByReason: Partial<Record<MissReason, number>> = {};
  private missedUsd = 0;
  /** block -> tx -> its swap logs. */
  private readonly pending = new Map<bigint, Map<Hex, SwapLog[]>>();
  private readonly seen = new Set<string>();
  /** block -> pool id -> (tx, first log index) of each tx touching it (backrun detection). */
  private readonly touches = new Map<bigint, Map<string, { tx: Hex; logIndex: number }[]>>();
  private readonly baseFees = new Map<bigint, bigint>();
  private readonly tokenCache = new Map<string, [Address, Address] | null>();
  private readonly dec: Map<string, number>;
  private readonly ours: Set<string>;
  private queue: { block: bigint; tx: Hex; firstLog: number; pre?: Analysis }[] = [];
  private busy = false;
  private settling: Promise<void> = Promise.resolve();
  private window: number[] = [];
  /** Pool id -> last rival fill time (ms): a pair is "contested" if a rival filled it recently. */
  private readonly lastRivalFill = new Map<string, number>();
  /** Recent rival fills per pool address (lowercase): for the bid policy (TODO §4). */
  private readonly rivalByPool = new Map<string, { at: number; bucket: GapBucket; costPct: number }[]>();
  /** Operators over the current ISO week (Monday 00:00 UTC), for the weekly race board. */
  private week = '';
  private weekOps = new Map<string, { fills: number; grossUsd: number; costUsd: number; ours: boolean }>();
  private readonly clock: () => number;
  /** True once a chain-wide swap stream is attached (see attachSwapStream). */
  private allSwaps = false;

  constructor(private readonly o: RaceMeterOptions) {
    this.clock = o.clock ?? Date.now;
    this.day = new Date(this.clock()).toISOString().slice(0, 10);
    this.dec = new Map(o.tokens.map((t) => [t.address.toLowerCase(), t.decimals]));
    this.ours = new Set(o.ourWallets.map((w) => w.toLowerCase()));
  }

  // ------------------------------------------------------------------ feed taps

  /**
   * Chain-wide swap stream mode: every swap on the chain arrives via onSwapLog (one WebSocket
   * subscription filtered by swap topics). Arbs are recognised from the logs alone; a receipt is
   * read only for arbs that touch our pools (to learn the sender and the gas paid).
   */
  attachSwapStream(): void {
    this.allSwaps = true;
  }

  /** The topic filter for the chain-wide swap subscription. */
  static swapFilter(): { topics: Hex[][] } {
    return { topics: [Object.values(SWAP_TOPIC) as Hex[]] };
  }

  /** From the chain-wide swap stream. */
  onSwapLog(l: RawLog): void {
    if (l.removed) return;
    const k = `${l.blockHash.toLowerCase()}:${l.logIndex}`;
    if (this.seen.has(k)) return;
    this.seen.add(k);
    if (this.seen.size > 100_000) this.seen.clear();
    this.stats.swapLogs++;
    this.add(l);
  }

  /** From the watcher (logs of our pools). Used for arb detection only without a swap stream. */
  onLog(pool: Pool, l: RawLog): void {
    this.touch(pool.meta.id, l);
    if (!this.allSwaps) this.add(l);
  }

  private add(l: RawLog): void {
    let m = this.pending.get(l.blockNumber);
    if (!m) this.pending.set(l.blockNumber, (m = new Map()));
    const arr = m.get(l.transactionHash) ?? [];
    arr.push({ address: l.address, topics: l.topics, data: l.data, logIndex: l.logIndex });
    m.set(l.transactionHash, arr);
    if (this.allSwaps) {
      const pool = this.o.route(l);
      if (pool) this.touch(pool.meta.id, l);
    }
  }

  private touch(poolId: string, l: RawLog): void {
    let t = this.touches.get(l.blockNumber);
    if (!t) this.touches.set(l.blockNumber, (t = new Map()));
    const arr = t.get(poolId) ?? [];
    if (!arr.some((x) => x.tx === l.transactionHash)) arr.push({ tx: l.transactionHash, logIndex: l.logIndex });
    t.set(poolId, arr);
  }

  onHead(h: Head): void {
    this.baseFees.set(h.number, h.baseFeePerGas);
    // Logs for block N can trail its head slightly: settle blocks two behind.
    const ready: [bigint, Map<Hex, SwapLog[]>][] = [];
    for (const [b, txs] of this.pending) {
      if (b > h.number - 2n) continue;
      this.pending.delete(b);
      ready.push([b, txs]);
    }
    for (const m of [this.touches, this.baseFees] as Map<bigint, unknown>[]) {
      for (const b of m.keys()) if (b < h.number - 64n) m.delete(b);
    }
    if (ready.length) this.settling = this.settling.then(() => this.settle(ready)).catch((e) => this.o.logger.debug({ err: (e as Error).message }, 'race settle failed'));
  }

  private async settle(ready: [bigint, Map<Hex, SwapLog[]>][]): Promise<void> {
    const jobs: { block: bigint; tx: Hex; logs: SwapLog[] }[] = [];
    for (const [block, txs] of ready) for (const [tx, logs] of txs) if (logs.length >= 2) jobs.push({ block, tx, logs });
    if (!jobs.length) return;
    this.stats.candidates += jobs.length;
    if (this.allSwaps) {
      // Resolve every unknown pool's tokens in one batch, then judge each tx from its logs.
      await this.resolveTokens(jobs.flatMap((j) => j.logs));
      for (const j of jobs) {
        const a = await this.analyse(j.logs);
        if (!a) continue;
        this.stats.arbs++;
        if (a.trackedIds.size === 0) {
          this.stats.arbsElsewhere++;
          this.stats.arbsElsewhereUsd += a.grossUsd;
          continue;
        }
        this.queue.push({ block: j.block, tx: j.tx, firstLog: Math.min(...j.logs.map((l) => l.logIndex)), pre: a });
      }
    } else {
      for (const j of jobs) this.queue.push({ block: j.block, tx: j.tx, firstLog: Math.min(...j.logs.map((l) => l.logIndex)) });
    }
    if (this.queue.length > 2_000) {
      this.stats.droppedOverCap += this.queue.length - 2_000;
      this.queue = this.queue.slice(-2_000);
    }
    void this.drain();
  }

  // ------------------------------------------------------------------ processing

  private allow(): boolean {
    const now = this.clock();
    this.window = this.window.filter((t) => now - t < 60_000);
    if (this.window.length >= this.o.maxReceiptsPerMin) return false;
    this.window.push(now);
    return true;
  }

  private async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        if (!this.allow()) {
          this.stats.droppedOverCap += this.queue.length;
          this.queue = [];
          break;
        }
        const job = this.queue.shift()!;
        try {
          const rc = await this.o.client.getTransactionReceipt({ hash: job.tx });
          this.stats.receipts++;
          const f = await this.toFill(rc, job.pre);
          if (f) await this.process(f, job.firstLog);
        } catch (e) {
          this.stats.receiptErrors++;
          this.o.logger.debug({ err: (e as Error).message.split('\n')[0] }, 'race meter receipt failed');
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async resolveTokens(logs: readonly SwapLog[]): Promise<void> {
    const want = new Set<string>();
    for (const l of logs) {
      const t0 = l.topics[0]?.toLowerCase();
      if (t0 === SWAP_TOPIC.V4) continue;
      const a = l.address.toLowerCase();
      if (!this.tokenCache.has(a) && !this.o.route(l)) want.add(a);
    }
    if (!want.size) return;
    const list = [...want].slice(0, 500);
    const contracts = list.flatMap((a) => [
      { address: a as Address, abi: TOKENS_ABI, functionName: 'token0' as const },
      { address: a as Address, abi: TOKENS_ABI, functionName: 'token1' as const },
    ]);
    try {
      const res = (await this.o.client.multicall({ contracts, allowFailure: true } as never)) as { status: string; result?: Address }[];
      list.forEach((a, i) => {
        const r0 = res[2 * i];
        const r1 = res[2 * i + 1];
        this.tokenCache.set(a, r0?.status === 'success' && r1?.status === 'success' ? [r0.result!, r1.result!] : null);
      });
    } catch (e) {
      this.o.logger.debug({ err: (e as Error).message.split('\n')[0] }, 'race meter token lookup failed');
    }
    if (this.tokenCache.size > 50_000) this.tokenCache.clear();
  }

  private async tokensOf(pool: string): Promise<[Address, Address] | null> {
    if (this.tokenCache.has(pool)) return this.tokenCache.get(pool)!;
    await this.resolveTokens([{ address: pool as Address, topics: [], data: '0x', logIndex: 0 }]);
    return this.tokenCache.get(pool) ?? null;
  }

  private usd: Pricer = (token, raw) => {
    const px = this.o.price(token as Address);
    const d = this.dec.get(token);
    if (px === undefined || d === undefined) return undefined;
    return (Number(raw) / 10 ** d) * px;
  };

  /** Gross USD and pools of a transaction's swaps if they form an arbitrage, else null. */
  async analyse(logs: readonly SwapLog[]): Promise<Analysis | null> {
    const deltas: PoolDelta[] = [];
    const trackedIds = new Map<string, string>();
    const outside = new Set<string>();
    for (const l of logs) {
      const d = decodeSwap(l, this.o.poolManager);
      if (!d) continue;
      const known = this.o.route(l);
      if (known) {
        d.token0 = known.meta.token0;
        d.token1 = known.meta.token1;
        trackedIds.set(known.meta.id, known.meta.address.toLowerCase());
      } else {
        outside.add(d.pool);
        // Unknown v4 pools can't be resolved from the pool id alone; netFlows() then rejects.
        if (l.topics[0]?.toLowerCase() !== SWAP_TOPIC.V4) {
          const t = await this.tokensOf(d.pool);
          if (t) [d.token0, d.token1] = t;
        }
      }
      deltas.push(d);
    }
    if (deltas.length < 2) return null;
    const net = netFlows(deltas);
    if (!net) return null;
    const gross = arbGross(net, this.usd);
    if (gross === null) return null;
    return { grossUsd: gross, pools: [...new Set(deltas.map((d) => d.pool))], trackedIds, outside: outside.size };
  }

  /** A Fill from a receipt (analysing its logs unless `pre` is given). Exposed for tests. */
  async toFill(rc: TransactionReceipt, pre?: Analysis): Promise<Fill | null> {
    if (rc.status !== 'success') return null;
    const a = pre ?? (await this.analyse(rc.logs as unknown as SwapLog[]));
    if (!a) return null;
    const native = this.o.nativeUsd() ?? 0;
    const l1 = (rc as { l1Fee?: bigint | null }).l1Fee ?? 0n;
    const cost = rc.gasUsed * rc.effectiveGasPrice + l1;
    const base = this.baseFees.get(rc.blockNumber);
    const tipPerGas = base !== undefined && rc.effectiveGasPrice > base ? rc.effectiveGasPrice - base : 0n;
    return {
      block: rc.blockNumber,
      tx: rc.transactionHash,
      operator: rc.from,
      contract: rc.to,
      ours: this.ours.has(rc.from.toLowerCase()),
      grossUsd: a.grossUsd,
      costUsd: (Number(cost) / 1e18) * native,
      tipUsd: (Number(rc.gasUsed * tipPerGas) / 1e18) * native,
      tipGwei: Number(formatGwei(tipPerGas)),
      gasUsed: rc.gasUsed,
      pools: a.pools,
      tracked: [...a.trackedIds.keys()],
      trackedAddrs: [...a.trackedIds.values()],
      outside: a.outside,
      complete: true,
    };
  }

  private async process(f: Fill, firstLog: number): Promise<void> {
    this.rollover();
    if (f.tracked.length === 0) return;
    this.stats.fills++;
    if (f.ours) this.stats.ourFills++;
    const key = f.operator.toLowerCase();
    let op = this.operators.get(key);
    if (!op) {
      op = { fills: 0, grossUsd: 0, costUsd: 0, gwei: new Rolling(100), contracts: new Map(), byGap: Object.fromEntries(GAP_BUCKETS.map((b) => [b, { fills: 0, grossUsd: 0, costUsd: 0 }])) as OperatorStats['byGap'], ours: f.ours };
      this.operators.set(key, op);
    }
    op.fills++;
    op.grossUsd += f.grossUsd;
    op.costUsd += f.costUsd;
    op.gwei.push(f.tipGwei);
    const g = op.byGap[bucketOf(f.grossUsd)];
    g.fills++;
    g.grossUsd += f.grossUsd;
    g.costUsd += f.costUsd;
    const c = f.contract?.toLowerCase();
    if (c && !op.contracts.has(c)) {
      op.contracts.set(c, f.block);
      if (op.lastContract && !f.ours) {
        this.stats.contractChanges++;
        this.o.logger.warn({ operator: f.operator, from: op.lastContract, to: c, block: f.block }, 'rival switched to a new contract');
      }
    }
    if (c) op.lastContract = c;
    if (!f.ours) for (const p of f.tracked) this.lastRivalFill.set(p, this.clock());
    if (!f.ours && f.grossUsd > 0) {
      const rec = { at: this.clock(), bucket: bucketOf(f.grossUsd), costPct: (f.costUsd / f.grossUsd) * 100 };
      for (const a of f.trackedAddrs) {
        const list = this.rivalByPool.get(a) ?? [];
        list.push(rec);
        if (list.length > 50) list.shift();
        this.rivalByPool.set(a, list);
      }
    }
    this.rollWeek();
    const w = this.weekOps.get(key) ?? { fills: 0, grossUsd: 0, costUsd: 0, ours: f.ours };
    w.fills++;
    w.grossUsd += f.grossUsd;
    w.costUsd += f.costUsd;
    this.weekOps.set(key, w);

    let reason: MissReason | undefined;
    let detail: string | undefined;
    if (!f.ours && f.grossUsd >= this.o.missedMinUsd) {
      ({ reason, detail } = this.why(f, firstLog));
      this.stats.missed++;
      this.missedByReason[reason] = (this.missedByReason[reason] ?? 0) + 1;
      this.missedUsd += f.grossUsd;
    }
    await this.write(f, reason, detail);
  }

  /** Why we didn't get this fill (field notes §6 categories). */
  private why(f: Fill, firstLog: number): { reason: MissReason; detail?: string } {
    if (f.outside > 0) return { reason: 'outside-universe', detail: `${f.outside} pool(s) we don't watch` };
    const t = this.touches.get(f.block);
    const earlier = f.tracked.some((p) => (t?.get(p) ?? []).some((x) => x.tx !== f.tx && x.logIndex < firstLog));
    if (earlier) return { reason: 'same-block-backrun', detail: 'gap was created earlier in the same block' };
    const from = f.block - 3n;
    const to = f.block - 1n;
    const a = this.o.attempt?.(f.trackedAddrs, from, f.block);
    if (a?.status === 'included') return { reason: 'lost-race', detail: a.detail };
    if (a) return { reason: 'saw-not-sent', detail: a.detail ?? a.status };
    const s = this.o.sight?.(f.tracked, from, to);
    if (!s?.looked) return { reason: 'no-scan' };
    if (s.stale) return { reason: 'data-stale' };
    if (s.bestNetUsd !== undefined && s.bestNetUsd >= this.o.minProfitUsd) return { reason: 'saw-not-sent', detail: `engine saw $${s.bestNetUsd.toFixed(2)} net` };
    if (s.bestNetUsd !== undefined && s.bestNetUsd > 0) return { reason: 'below-our-min', detail: `engine saw $${s.bestNetUsd.toFixed(2)} net` };
    return { reason: 'no-gap-seen', detail: s.bestNetUsd !== undefined ? `engine best $${s.bestNetUsd.toFixed(2)}` : undefined };
  }

  private async write(f: Fill, reason?: MissReason, detail?: string): Promise<void> {
    if (!this.o.dir) return;
    const day = new Date(this.clock()).toISOString().slice(0, 10);
    const row = [
      new Date(this.clock()).toISOString(),
      this.o.chain,
      f.block,
      f.tx,
      f.operator,
      f.contract ?? '',
      f.ours ? 'ours' : 'rival',
      f.grossUsd.toFixed(4),
      f.costUsd.toFixed(4),
      f.tipUsd.toFixed(4),
      f.grossUsd > 0 ? ((f.costUsd / f.grossUsd) * 100).toFixed(1) : '',
      f.tipGwei,
      f.gasUsed,
      f.pools.length,
      reason ?? '',
      scrubUrls(detail ?? '').replace(/[",\n]/g, ' '),
    ].join(',');
    const file = join(this.o.dir, `fills-${day}.csv`);
    try {
      await appendCsv(file, 'time,chain,block,tx,operator,contract,who,grossUsd,costUsd,tipUsd,costPctGross,tipGwei,gasUsed,swaps,missedReason,detail', `${row}\n`);
    } catch (e) {
      this.o.logger.warn({ err: (e as Error).message }, 'fills ledger write failed');
    }
  }

  // ------------------------------------------------------------------ views

  /** Pool id had a rival fill within `withinMs` (field notes §2.3 "contested"). */
  isContested(poolId: string, withinMs = 60 * 60_000): boolean {
    const t = this.lastRivalFill.get(poolId);
    return t !== undefined && this.clock() - t <= withinMs;
  }

  /**
   * Bid-policy view of a route's pools (addresses): contested = a rival filled one of them within
   * `contestedMs`; rivalCostPct = median rival cost as % of gross on them at this gap size over
   * `lookbackMs`, or undefined with fewer than `minFills` fills.
   */
  bidContext(pools: readonly string[], grossUsd: number, contestedMs = 60 * 60_000, lookbackMs = 7 * 86_400_000, minFills = 3): { contested: boolean; rivalCostPct?: number } {
    const now = this.clock();
    const bucket = bucketOf(grossUsd);
    let contested = false;
    const costs: number[] = [];
    for (const p of pools) {
      for (const r of this.rivalByPool.get(p.toLowerCase()) ?? []) {
        if (now - r.at <= contestedMs) contested = true;
        if (now - r.at <= lookbackMs && r.bucket === bucket) costs.push(r.costPct);
      }
    }
    costs.sort((a, b) => a - b);
    const rivalCostPct = costs.length >= minFills ? costs[Math.floor(costs.length / 2)] : undefined;
    return { contested, rivalCostPct };
  }

  private rollWeek(): void {
    const d = new Date(this.clock());
    const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7)));
    const w = monday.toISOString().slice(0, 10);
    if (w !== this.week) {
      this.week = w;
      this.weekOps = new Map();
    }
  }

  /** Weekly race board (field notes §6): the top operators since Monday 00:00 UTC. */
  weeklySummary(top = 5): string | undefined {
    this.rollWeek();
    const total = [...this.weekOps.values()].reduce((s, o) => s + o.fills, 0);
    if (!total) return undefined;
    const rows = [...this.weekOps.entries()]
      .sort((a, b) => b[1].fills - a[1].fills)
      .slice(0, top)
      .map(([k, o], i) => {
        const who = o.ours ? 'us' : k.slice(0, 6) + '…' + k.slice(-4);
        const cost = o.grossUsd > 0 ? ((o.costUsd / o.grossUsd) * 100).toFixed(1) : '0';
        return `${i + 1}. ${who}: ${o.fills} fills (${((o.fills / total) * 100).toFixed(1)}%), gross $${o.grossUsd.toFixed(2)}, paid ${cost}% in gas+tips`;
      });
    return [`Race board, week from ${this.week} (${total} fills on our pools):`, ...rows].join('\n');
  }

  rollover(): void {
    const d = new Date(this.clock()).toISOString().slice(0, 10);
    if (d === this.day) return;
    this.day = d;
    Object.assign(this.stats, { arbs: 0, arbsElsewhere: 0, arbsElsewhereUsd: 0, fills: 0, ourFills: 0, missed: 0, contractChanges: 0 });
    this.operators = new Map();
    this.missedByReason = {};
    this.missedUsd = 0;
  }

  /** Operators by fills today: share, cost as % of gross, median gwei, contracts seen. */
  board(top = 5): { operator: string; ours: boolean; fills: number; sharePct: number; grossUsd: number; costPct: number; medianGwei?: number; contracts: number; costPctByGap: Record<string, number> }[] {
    const total = [...this.operators.values()].reduce((s, o) => s + o.fills, 0) || 1;
    return [...this.operators.entries()]
      .sort((a, b) => b[1].fills - a[1].fills)
      .slice(0, top)
      .map(([k, o]) => ({
        operator: `${k.slice(0, 6)}…${k.slice(-4)}`,
        ours: o.ours,
        fills: o.fills,
        sharePct: Math.round((o.fills / total) * 1000) / 10,
        grossUsd: Math.round(o.grossUsd * 100) / 100,
        costPct: o.grossUsd > 0 ? Math.round((o.costUsd / o.grossUsd) * 1000) / 10 : 0,
        medianGwei: o.gwei.median(),
        contracts: o.contracts.size,
        costPctByGap: Object.fromEntries(
          Object.entries(o.byGap)
            .filter(([, v]) => v.fills > 0)
            .map(([b, v]) => [b, v.grossUsd > 0 ? Math.round((v.costUsd / v.grossUsd) * 1000) / 10 : 0]),
        ),
      }));
  }

  statusFields(): Record<string, unknown> {
    const board = this.board(3);
    return {
      race: {
        swapLogs: this.stats.swapLogs,
        arbsSeen: this.stats.arbs,
        arbsElsewhere: this.stats.arbsElsewhere,
        arbsElsewhereUsd: Math.round(this.stats.arbsElsewhereUsd * 100) / 100,
        fills: this.stats.fills,
        ourFills: this.stats.ourFills,
        missed: this.stats.missed,
        missedUsd: Math.round(this.missedUsd * 100) / 100,
        missedBy: this.missedByReason,
        contractChanges: this.stats.contractChanges,
        receipts: this.stats.receipts,
        droppedOverCap: this.stats.droppedOverCap,
        top: board.map((b) => `${b.ours ? 'US ' : ''}${b.operator} ${b.sharePct}% cost ${b.costPct}%`),
      },
    };
  }

  /** One paragraph for the daily summary. */
  summary(): string | undefined {
    const b = this.board(3);
    if (!b.length) return undefined;
    const parts = b.map((x) => `${x.ours ? 'us' : x.operator}: ${x.sharePct}% of fills, paid ${x.costPct}% of gross in gas+tips`);
    const missed = Object.entries(this.missedByReason)
      .sort((a, b2) => b2[1]! - a[1]!)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ');
    return `Race: ${this.stats.fills} arb fills on our pools (${this.stats.arbsElsewhere} more, $${this.stats.arbsElsewhereUsd.toFixed(2)} gross, on pools we don't watch). ${parts.join('; ')}.${missed ? ` Missed $${this.missedUsd.toFixed(2)} (${missed}).` : ''}${this.stats.contractChanges ? ` Rivals switched contracts ${this.stats.contractChanges}x.` : ''}`;
  }
}
