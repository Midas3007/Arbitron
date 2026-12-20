/**
 * Opportunity engine: re-prices the loops through pools that just changed, sizes the ones that
 * pay, and hands the best (non-overlapping) ones to the broadcaster.
 *
 *   net = output - input - gas (L2 execution; L1 data fee is ~0 on Base, and the broadcaster
 *         re-checks everything with a real simulation, the L1 fee and the bid before sending)
 *
 * Hard rejections here: stale or dirty pools, no price for the start token, size below $1,
 * state that can't answer (ticks not loaded), net below MIN_PROFIT_USD, implausible profit
 * (poisoned pool), no free flash source big enough.
 */
import { keccak256, toHex, type Address } from 'viem';
import type { ChainConfig, TokenInfo } from '../config/types.js';
import type { ExecutionRequest } from '../core/txBroadcaster.js';
import type { Plan, Hop } from '../core/planCodec.js';
import type { Logger } from '../utils/logger.js';
import type { ChainWatcher } from '../watcher/chainWatcher.js';
import type { Head } from '../watcher/feeds.js';
import type { PriceBook } from '../watcher/universe.js';
import { spotRate } from '../venues/pools.js';
import { enumerateCycles, type Cycle, type CycleIndex } from './cycles.js';
import type { FlashBook } from './flash.js';
import { sizeCycle } from './sizing.js';

export interface EngineConfig {
  minProfitUsd: number;
  maxTradeUsd: number;
  crossDex: boolean;
  triangular: boolean;
  /** Also enumerate 4-hop loops (needs an executor that accepts them). */
  fourHop?: boolean;
  maxCycles: number;
  deadlineSec: number;
  /** Rough gas for screening (the broadcaster uses measured gas): base + per hop. */
  gasBase: number;
  gasPerHop: number;
  /** Profit above this many bps of the trade size is treated as a poisoned/broken pool. */
  sanityMaxProfitBps: number;
  /** Submit at most this many non-overlapping trades per update. */
  maxSubmitPerUpdate: number;
  /** Immediate follow-up re-evaluations on the same corridor after a win (0 = off). */
  chaseMaxPerWin?: number;
  /** Minimum delay (ms) between follow-up chase evaluations on the same corridor. */
  chaseCooldownMs?: number;
  /**
   * Soft latency budget (ms) for sizing lower-ranked tail candidates once at least one profitable
   * opportunity is already ready to submit (default 12 ms; 0 = unlimited). Prevents 100-300 ms
   * CPU stalls sizing hundreds of overlapping 4-hop loops while a top arb sits waiting.
   */
  maxEvalMs?: number;
}

interface Sighting {
  block: bigint;
  stale: boolean;
  bestNetUsd: number | undefined;
}

export interface Submitter {
  submit(req: ExecutionRequest): Promise<{ status: string; reason?: string }>;
}

export interface Opportunity {
  cycle: Cycle;
  plan: Plan;
  amountUsd: number;
  profitUsd: number;
  gasUsd: number;
  netUsd: number;
  block: bigint;
  dataAgeMs: number;
  /** Exact predicted profit in flash-token units at the state we hold. */
  expectedProfit: bigint;
  /** Gas estimate for the route (units), from ENGINE_GAS_BASE / ENGINE_GAS_PER_HOP. */
  gas: bigint;
}

export interface EngineStats {
  updates: number;
  cyclesChecked: number;
  staleSkips: number;
  screened: number;
  sized: number;
  belowMin: number;
  insane: number;
  noFlash: number;
  noPrice: number;
  opportunities: number;
  /** Opportunities funded by the Aave fallback (paid flash). */
  viaAave: number;
  submitted: number;
  chaseTriggered: number;
  lastEvalMs: number;
  bestNetUsd: number;
}

export interface EngineOptions {
  chain: ChainConfig;
  watcher: ChainWatcher;
  prices: PriceBook;
  tokens: readonly TokenInfo[];
  flash: FlashBook;
  submitter: Submitter;
  logger: Logger;
  cfg: EngineConfig;
  clock?: () => number;
}

export class Engine {
  index: CycleIndex;
  readonly stats: EngineStats = { updates: 0, cyclesChecked: 0, staleSkips: 0, screened: 0, sized: 0, belowMin: 0, insane: 0, noFlash: 0, noPrice: 0, opportunities: 0, viaAave: 0, submitted: 0, chaseTriggered: 0, lastEvalMs: 0, bestNetUsd: 0 };
  private readonly tok: Map<string, TokenInfo>;
  private readonly submitted = new Set<string>();
  private readonly poolIdsByAddr = new Map<string, string[]>();
  private readonly chaseState = new Map<string, { count: number; lastAt: number }>();

  constructor(private readonly o: EngineOptions) {
    this.tok = new Map(o.tokens.map((t) => [t.address.toLowerCase(), t]));
    for (const p of o.watcher.pools.values()) {
      const k = p.meta.address.toLowerCase();
      let list = this.poolIdsByAddr.get(k);
      if (!list) this.poolIdsByAddr.set(k, (list = []));
      list.push(p.meta.id);
    }
    const starts = o.tokens.filter((t) => t.hub).map((t) => t.address);
    const crossDexStarts = o.tokens.map((t) => t.address);
    this.index = enumerateCycles([...o.watcher.pools.values()], starts, {
      crossDex: o.cfg.crossDex,
      triangular: o.cfg.triangular,
      maxCycles: o.cfg.maxCycles,
      fourHop: o.cfg.fourHop,
      crossDexStarts,
    });
    o.logger.info({ cycles: this.index.cycles.length, pools: o.watcher.pools.size, starts: starts.length, crossDexStarts: crossDexStarts.length }, 'route index built');
  }

  private now(): number {
    return (this.o.clock ?? Date.now)();
  }

  start(): void {
    this.o.watcher.onUpdate((changed, head) => this.onUpdate(changed, head));
  }

  /**
   * Hot-corridor chase trigger (Skew-style): right after a winning fill on `poolAddresses`,
   * clear per-block dedup for cycles touching those pools and immediately re-evaluate local state
   * so any remaining multi-clip liquidity is captured before slower rivals react.
   */
  notifyWin(poolAddresses: readonly string[], block?: bigint): void {
    const maxChase = this.o.cfg.chaseMaxPerWin ?? 0;
    if (maxChase <= 0 || poolAddresses.length === 0) return;
    const ids = new Set<string>();
    for (const a of poolAddresses) {
      const k = a.toLowerCase();
      for (const id of this.poolIdsByAddr.get(k) ?? []) ids.add(id);
      // Fallback if caller passed a pool ID directly (e.g., Uniswap V4 PoolId).
      if (this.o.watcher.pools.has(k)) ids.add(k);
    }
    if (ids.size === 0) return;

    const corridorKey = [...ids].sort().join('|');
    const now = this.now();
    const prev = this.chaseState.get(corridorKey);
    const stale = !prev || now - prev.lastAt > 15_000;
    const count = stale ? 1 : prev.count + 1;
    if (count > maxChase) return;

    const cooldownMs = this.o.cfg.chaseCooldownMs ?? 250;
    const waitMs = !stale && cooldownMs > 0 ? Math.max(0, cooldownMs - (now - prev.lastAt)) : 0;
    this.chaseState.set(corridorKey, { count, lastAt: now + waitMs });
    if (this.chaseState.size > 256) this.chaseState.clear();

    const run = () => {
      const head = this.o.watcher.head;
      if (!head) return;
      // Drop dedup keys for cycles on this corridor at the win block and current head block.
      const cycleIndices = new Set<number>();
      for (const id of ids) for (const i of this.index.byPool.get(id) ?? []) cycleIndices.add(i);
      for (const i of cycleIndices) {
        const key = this.index.cycles[i]!.key;
        if (block !== undefined) this.submitted.delete(`${key}@${block}`);
        this.submitted.delete(`${key}@${head.number}`);
      }
      this.stats.chaseTriggered++;
      this.o.logger.info({ corridor: corridorKey, attempt: count, maxChase, block: head.number }, 'hot-corridor chase re-eval');
      this.onUpdate(ids, head);
    };

    if (waitMs > 0) {
      const t = setTimeout(run, waitMs);
      t.unref?.();
    } else {
      run();
    }
  }

  /** Evaluates the loops through `changed` pools; returns the opportunities found (best first). */
  /** Per pool, what the engine saw in recent blocks (for missed-gap reasons). */
  private readonly sightings = new Map<string, Sighting[]>();

  private note(c: Cycle, block: bigint, netUsd: number | undefined, stale: boolean): void {
    for (const l of c.legs) {
      const id = l.pool.meta.id;
      let arr = this.sightings.get(id);
      if (!arr) this.sightings.set(id, (arr = []));
      let s = arr[arr.length - 1];
      if (!s || s.block !== block) {
        s = { block, stale: false, bestNetUsd: undefined };
        arr.push(s);
        if (arr.length > 32) arr.shift();
      }
      if (stale) s.stale = true;
      if (netUsd !== undefined && (s.bestNetUsd === undefined || netUsd > s.bestNetUsd)) s.bestNetUsd = netUsd;
    }
  }

  /**
   * What the engine saw for loops through any of `poolIds` in blocks [from, to]: whether any of
   * them was stale, the best net USD it priced (undefined = checked, no gap at spot), and whether
   * it looked at all.
   */
  sight(poolIds: readonly string[], from: bigint, to: bigint): { looked: boolean; stale: boolean; bestNetUsd?: number } {
    let looked = false;
    let stale = false;
    let best: number | undefined;
    for (const id of poolIds) {
      for (const s of this.sightings.get(id) ?? []) {
        if (s.block < from || s.block > to) continue;
        looked = true;
        if (s.stale) stale = true;
        if (s.bestNetUsd !== undefined && (best === undefined || s.bestNetUsd > best)) best = s.bestNetUsd;
      }
    }
    return { looked, stale, bestNetUsd: best };
  }

  evaluate(changed: Iterable<string>, head: Head): Opportunity[] {
    const tStart = this.now();
    const idx = new Set<number>();
    for (const id of changed) for (const i of this.index.byPool.get(id) ?? []) idx.add(i);
    // Cache pool freshness and directional spot rates for the duration of this update:
    // the same pool appears in dozens of cycles, so this avoids repeated BigInt/sqrt math.
    const freshCache = new Map<string, boolean>();
    const rate01 = new Map<string, number>();
    const rate10 = new Map<string, number>();
    const ethUsd = this.o.prices.get(this.o.chain.wrappedNative);
    const baseFeeNum = Number(head.baseFeePerGas);

    // Phase 1: fast float scan — collect every fresh cycle with spot rate > 1 and rank by
    // concave profit upper bound (fewer hops win ties so 2-hop/3-hop run before heavy 4-hop).
    const candidates: { c: Cycle; rate: number; upperUsd: number }[] = [];
    for (const i of idx) {
      const c = this.index.cycles[i]!;
      this.stats.cyclesChecked++;
      let allFresh = true;
      for (const l of c.legs) {
        const pid = l.pool.meta.id;
        let f = freshCache.get(pid);
        if (f === undefined) {
          f = this.o.watcher.isFresh(l.pool);
          freshCache.set(pid, f);
        }
        if (!f) {
          allFresh = false;
          break;
        }
      }
      if (!allFresh) {
        this.stats.staleSkips++;
        this.note(c, head.number, undefined, true);
        continue;
      }
      let rate = 1;
      for (const l of c.legs) {
        const pid = l.pool.meta.id;
        const cache = l.zeroForOne ? rate01 : rate10;
        let r = cache.get(pid);
        if (r === undefined) {
          r = spotRate(l.pool, l.zeroForOne);
          cache.set(pid, r);
        }
        rate *= r;
      }
      if (!(rate > 1)) {
        this.note(c, head.number, undefined, false);
        continue;
      }
      const t = this.tok.get(c.start.toLowerCase());
      const capUsd = t ? Math.min(this.o.cfg.maxTradeUsd, t.maxTradeUsd) : this.o.cfg.maxTradeUsd;
      const gas = this.o.cfg.gasBase + this.o.cfg.gasPerHop * c.legs.length;
      const gasUsd = ethUsd !== undefined ? ((gas * baseFeeNum) / 1e18) * ethUsd : 0;
      const upperUsd = (rate - 1) * capUsd - gasUsd;
      candidates.push({ c, rate, upperUsd });
    }
    if (candidates.length > 1) {
      candidates.sort((a, b) => b.upperUsd - a.upperUsd || a.c.legs.length - b.c.legs.length);
    }

    // Phase 2: exact BigInt sizing in priority order, stopping tail candidates if we already have
    // a ready opportunity and hit maxEvalMs so the top arb fires in milliseconds.
    const maxEvalMs = this.o.cfg.maxEvalMs ?? 12;
    const opps: Opportunity[] = [];
    for (const cand of candidates) {
      if (opps.length > 0 && maxEvalMs > 0 && this.now() - tStart >= maxEvalMs) break;
      this.stats.screened++;
      const opp = this.price(cand.c, head, cand.rate);
      if (opp) opps.push(opp);
    }
    return opps.sort((a, b) => b.netUsd - a.netUsd);
  }

  private onUpdate(changed: ReadonlySet<string>, head: Head | undefined): void {
    if (!head || changed.size === 0) return;
    this.stats.updates++;
    const t0 = this.now();
    const opps = this.evaluate(changed, head);
    this.stats.lastEvalMs = this.now() - t0;
    const used = new Set<string>();
    let sent = 0;
    for (const opp of opps) {
      if (sent >= this.o.cfg.maxSubmitPerUpdate) break;
      const pools = opp.cycle.legs.map((l) => l.pool.meta.id);
      if (pools.some((p) => used.has(p))) continue;
      // Include pending feed tx hash when speculative so multiple feed swaps within the same
      // head block are not mistakenly dropped as duplicates of an earlier trade.
      const pend = this.o.watcher.pendingHash?.(pools);
      const key = pend ? `${opp.cycle.key}@${opp.block}:${pend}` : `${opp.cycle.key}@${opp.block}`;
      if (this.submitted.has(key)) continue;
      this.submitted.add(key);
      if (this.submitted.size > 10_000) this.submitted.clear();
      for (const p of pools) used.add(p);
      sent++;
      this.stats.submitted++;
      this.submit(opp, t0);
    }
  }

  private submit(opp: Opportunity, pickedAt: number): void {
    const req: ExecutionRequest = {
      id: `${this.o.chain.key}:${opp.block}:${keccak256(toHex(opp.cycle.key)).slice(2, 10)}`,
      strategyId: opp.cycle.strategyId,
      plan: opp.plan,
      pickedAt,
      dataAgeMs: opp.dataAgeMs,
      expectedProfit: opp.expectedProfit,
      expectedGas: opp.gas,
      block: opp.block,
      route: opp.cycle.legs.map((l) => `${this.sym(l.tokenIn)}-[${l.pool.meta.kind}]->${this.sym(l.tokenOut)}`).join(' '),
      amountUsd: opp.amountUsd,
    };
    this.o.logger.info(
      {
        id: req.id,
        route: req.route,
        sizeUsd: round(opp.amountUsd),
        grossUsd: round(opp.profitUsd),
        gasUsd: round(opp.gasUsd),
        netUsd: round(opp.netUsd),
        dataAgeMs: opp.dataAgeMs,
      },
      'opportunity',
    );
    this.o.submitter.submit(req).then(
      (r) => this.o.logger.debug({ id: req.id, status: r.status, reason: r.reason }, 'broadcaster result'),
      (e) => this.o.logger.error({ id: req.id, err: (e as Error).message }, 'broadcaster threw'),
    );
  }

  private sym(a: Address): string {
    return this.tok.get(a.toLowerCase())?.symbol ?? a.slice(0, 8);
  }

  private price(c: Cycle, head: Head, spotRateRatio?: number): Opportunity | null {
    const t = this.tok.get(c.start.toLowerCase());
    const px = this.o.prices.get(c.start);
    const ethUsd = this.o.prices.get(this.o.chain.wrappedNative);
    if (!t || px === undefined || ethUsd === undefined) {
      this.stats.noPrice++;
      return null;
    }
    const unit = 10 ** t.decimals;
    const lo = BigInt(Math.ceil((1 / px) * unit));
    const hi = BigInt(Math.floor((Math.min(this.o.cfg.maxTradeUsd, t.maxTradeUsd) / px) * unit));
    // Free sources first; Aave (paid) only where it can lend more than they can, sized net of its
    // fee. Keep whichever nets more.
    const freeCap = (this.o.flash.maxAvailable(c.start) * 99n) / 100n;
    const aaveCap = (this.o.flash.aaveAvailable(c.start) * 99n) / 100n;
    const freeHi = freeCap < hi ? freeCap : hi;
    const aaveHi = aaveCap < hi ? aaveCap : hi;
    if (freeHi <= lo && aaveHi <= lo) {
      this.stats.noFlash++;
      return null;
    }
    const gas = this.o.cfg.gasBase + this.o.cfg.gasPerHop * c.legs.length;
    const gasUsd = ((gas * Number(head.baseFeePerGas)) / 1e18) * ethUsd;
    const minGrossUsd = gasUsd + this.o.cfg.minProfitUsd;
    const aaveFeeBps = this.o.flash.aaveFeeBps ?? 0;

    // Exact concave upper-bound check: AMM output is strictly concave with initial slope `rate`,
    // so gross profit at any size <= capUsd can never exceed (rate - 1) * capUsd (with 1% safety
    // slack for float rounding). Skips hopeless sub-gas spreads and pointless Aave fallback runs
    // with zero false negatives.
    const edge = spotRateRatio !== undefined ? Math.max(0, spotRateRatio - 1) * 1.01 : Number.POSITIVE_INFINITY;
    const freeHiUsd = (Number(freeHi) / unit) * px;
    const aaveHiUsd = (Number(aaveHi) / unit) * px;
    const canFreeClear = freeHi > lo && edge * freeHiUsd >= minGrossUsd;
    const aaveEdge = edge - aaveFeeBps / 10_000;
    const canAaveClear = aaveHi > freeHi && aaveHi > lo && aaveEdge > 0 && aaveEdge * aaveHiUsd >= minGrossUsd;
    if (!canFreeClear && !canAaveClear) {
      this.stats.belowMin++;
      this.note(c, head.number, undefined, false);
      return null;
    }

    let r = canFreeClear ? sizeCycle(c, lo, freeHi) : null;
    let viaAave = false;
    if (canAaveClear) {
      const ra = sizeCycle(c, lo, aaveHi, 20, aaveFeeBps);
      if (ra && (!r || ra.profit > r.profit)) {
        r = ra;
        viaAave = true;
      }
    }
    this.stats.sized++;
    if (!r) {
      this.note(c, head.number, undefined, false);
      return null;
    }
    const amountUsd = (Number(r.amountIn) / unit) * px;
    const profitUsd = (Number(r.profit) / unit) * px;
    const netUsd = profitUsd - gasUsd;
    this.note(c, head.number, netUsd, false);
    if (netUsd > this.stats.bestNetUsd) this.stats.bestNetUsd = netUsd;
    if (netUsd < this.o.cfg.minProfitUsd) {
      this.stats.belowMin++;
      return null;
    }
    if (amountUsd > 0 && (profitUsd / amountUsd) * 10_000 > this.o.cfg.sanityMaxProfitBps) {
      this.stats.insane++;
      this.o.logger.warn({ route: c.key, amountUsd: round(amountUsd), profitUsd: round(profitUsd) }, 'implausible profit; pool treated as poisoned');
      return null;
    }
    const flash = viaAave ? this.o.flash.chooseAave(c.start, r.amountIn) : this.o.flash.choose(c.start, r.amountIn, c.legs);
    if (!flash) {
      this.stats.noFlash++;
      return null;
    }
    const hops: Hop[] = c.legs.map((l) => ({
      venue: l.pool.meta.venue,
      venueKey: l.pool.meta.venueKey,
      pool: l.pool.meta.address,
      tokenIn: l.tokenIn,
      tokenOut: l.tokenOut,
      minOut: 0n, // the on-chain minProfit check after repayment is the guard
      data: l.pool.meta.hopData,
    }));
    const plan: Plan = {
      flashSource: flash.flashSource,
      flashNative: flash.flashNative,
      flashToken: c.start,
      flashAmount: r.amountIn,
      minProfit: 1n, // raised by the broadcaster to cover gas
      deadline: BigInt(Math.floor(this.now() / 1000) + this.o.cfg.deadlineSec),
      hops,
      extra: '0x',
      checks: [], // attached by the broadcaster from slot0
    };
    let newest = 0;
    for (const l of c.legs) newest = Math.max(newest, l.pool.updatedAtMs);
    this.stats.opportunities++;
    if (viaAave) this.stats.viaAave++;
    return { cycle: c, plan, amountUsd, profitUsd, gasUsd, netUsd, block: head.number, dataAgeMs: this.now() - newest, expectedProfit: r.profit, gas: BigInt(gas) };
  }
}

const round = (x: number) => Math.round(x * 100) / 100;
