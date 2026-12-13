/**
 * Morpho Blue liquidation worker (TODO 15 Dec §2, step 3).
 *
 * Miner: Borrow events (topic 1 = market id, topic 2 = onBehalf) over a recent window, cached on
 *   disk, give the markets that are in use and their borrowers. Each new market id is read once with
 *   idToMarketParams; only markets whose loan AND collateral tokens are both in our registry are kept
 *   (collateral we can't sell in the same transaction is a trap).
 * Sentry: per market, the market totals and the oracle price; per borrower, the position. A position
 *   is liquidatable when collateral x price x LLTV < debt (Morpho's own _isHealthy, without the
 *   interest accrued since the market's last update: the simulation settles that).
 *   A position (borrow shares, collateral) only changes when its owner or a liquidator acts, and
 *   every such action emits an event (Borrow, Repay, SupplyCollateral, WithdrawCollateral,
 *   Liquidate). So positions are read once and then only after such an event (13 Dec, to cut RPC
 *   traffic ~90%); health is recomputed locally from fresh market totals and oracle prices:
 *   markets with a position within 10% of the line on every check (price update, every 5 s),
 *   every market every 60 s, and every position again on the slow full sweep (safety net).
 * Plan (strategy MORPHO_LIQUIDATION, no flash loan): Morpho sends the seized collateral, calls the
 *   executor back, the executor sells it along our best route into the loan token, Morpho pulls the
 *   repayment. Morpho has no close factor; we try the whole position and smaller slices (by seized
 *   collateral) and keep the most profitable. Bonus: LIF = min(1.15, 1 / (0.3 x LLTV + 0.7)).
 *
 * The estimate only ranks and filters; the broadcaster simulates the exact transaction and that
 * simulated profit (after gas) decides whether it is sent.
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { getAddress, parseAbi, parseAbiItem, encodeEventTopics, type Address, type Hex, type PublicClient } from 'viem';
import type { MorphoBlueDeployment, TokenInfo } from '../config/types.js';
import { encodeMorphoLiquidation, FLASH_SOURCE, STRATEGY, VENUE, type Hop, type MorphoMarketParams, type Plan } from '../core/planCodec.js';
import type { ExecutionRequest } from '../core/txBroadcaster.js';
import type { Leg } from '../engine/cycles.js';
import type { Submitter } from '../engine/engine.js';
import type { Logger } from '../utils/logger.js';
import type { Pool } from '../venues/pools.js';
import { multi } from '../watcher/stateReader.js';
import { bestRoute } from './liquidationWorker.js';

const MORPHO_ABI = parseAbi([
  'function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)',
  'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
  'function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)',
]);
const ORACLE_ABI = parseAbi(['function price() view returns (uint256)']);
const BORROW = parseAbiItem('event Borrow(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)');
const BORROW_TOPIC = encodeEventTopics({ abi: [BORROW], eventName: 'Borrow' })[0]!;
// Every event that changes a position, and the topic holding its owner.
const POSITION_EVENTS = [
  { ev: BORROW, at: 2 },
  { ev: parseAbiItem('event Repay(bytes32 indexed id, address indexed caller, address indexed onBehalf, uint256 assets, uint256 shares)'), at: 3 },
  { ev: parseAbiItem('event SupplyCollateral(bytes32 indexed id, address indexed caller, address indexed onBehalf, uint256 assets)'), at: 3 },
  { ev: parseAbiItem('event WithdrawCollateral(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets)'), at: 2 },
  { ev: parseAbiItem('event Liquidate(bytes32 indexed id, address indexed caller, address indexed borrower, uint256 repaidAssets, uint256 repaidShares, uint256 seizedAssets, uint256 badDebtAssets, uint256 badDebtShares)'), at: 3 },
].map((x) => ({ topic: (encodeEventTopics({ abi: [x.ev], eventName: x.ev.name } as never)[0] as Hex).toLowerCase(), at: x.at }));
const OWNER_TOPIC = new Map(POSITION_EVENTS.map((x) => [x.topic, x.at]));
/** Markets with a position under this capacity/debt ratio are refreshed on every check. */
const HOT_RATIO = 1.1;
const HOT_MS = 5_000;
const ALL_MARKETS_MS = 60_000;

export const WAD = 10n ** 18n;
const ORACLE_SCALE = 10n ** 36n;
const VIRTUAL_SHARES = 10n ** 6n;
const VIRTUAL_ASSETS = 1n;
const MAX_LIF = (115n * WAD) / 100n;
const CURSOR = (3n * WAD) / 10n;

// ------------------------------------------------------------------ Morpho maths (MathLib/SharesMathLib)

const mulDivDown = (x: bigint, y: bigint, d: bigint) => (x * y) / d;
const mulDivUp = (x: bigint, y: bigint, d: bigint) => (x * y + (d - 1n)) / d;
export const toAssetsUp = (shares: bigint, totalAssets: bigint, totalShares: bigint) => mulDivUp(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES);
export const toSharesDown = (assets: bigint, totalAssets: bigint, totalShares: bigint) => mulDivDown(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS);

/** Liquidation incentive factor (WAD): min(1.15, 1 / (1 - 0.3 x (1 - LLTV))). */
export function liquidationIncentive(lltv: bigint): bigint {
  const lif = mulDivDown(WAD, WAD, WAD - mulDivDown(CURSOR, WAD - lltv, WAD));
  return lif < MAX_LIF ? lif : MAX_LIF;
}

/** Debt and borrowing capacity in loan-token units; healthy when capacity >= debt. */
export function health(p: { borrowShares: bigint; collateral: bigint }, m: { totalBorrowAssets: bigint; totalBorrowShares: bigint }, price: bigint, lltv: bigint) {
  const debt = toAssetsUp(p.borrowShares, m.totalBorrowAssets, m.totalBorrowShares);
  const capacity = mulDivDown(mulDivDown(p.collateral, price, ORACLE_SCALE), lltv, WAD);
  return { debt, capacity, liquidatable: p.borrowShares > 0n && capacity < debt };
}

/** Repaid assets for seizing `seized` collateral (Morpho's liquidate, seizedAssets path). */
export function repaidForSeized(seized: bigint, price: bigint, lif: bigint, m: { totalBorrowAssets: bigint; totalBorrowShares: bigint }): { repaidAssets: bigint; repaidShares: bigint } {
  const quoted = mulDivUp(seized, price, ORACLE_SCALE);
  const repaidShares = mulDivUp(mulDivUp(quoted, WAD, lif), m.totalBorrowShares + VIRTUAL_SHARES, m.totalBorrowAssets + VIRTUAL_ASSETS);
  return { repaidAssets: toAssetsUp(repaidShares, m.totalBorrowAssets, m.totalBorrowShares), repaidShares };
}

/** Seized collateral for repaying `shares` (repaidShares path). */
export function seizedForShares(shares: bigint, price: bigint, lif: bigint, m: { totalBorrowAssets: bigint; totalBorrowShares: bigint }): { repaidAssets: bigint; seized: bigint } {
  const repaidAssets = toAssetsUp(shares, m.totalBorrowAssets, m.totalBorrowShares);
  return { repaidAssets, seized: mulDivDown(mulDivDown(repaidAssets, lif, WAD), ORACLE_SCALE, price) };
}

// ------------------------------------------------------------------ worker

export interface MorphoConfig {
  minProfitUsd: number;
  maxTradeUsd: number;
  /** Full sweep of every position. */
  sweepMs: number;
  /** Positions within 5% of liquidation are re-read this often. */
  hotSweepMs: number;
  lookbackBlocks: bigint;
  logSpan: bigint;
  deadlineSec: number;
}

export interface MorphoWorkerOptions {
  chain: string;
  client: PublicClient;
  morpho: MorphoBlueDeployment;
  tokens: readonly TokenInfo[];
  /** USD per whole token (the engine's PriceBook). */
  prices: { get(token: Address): number | undefined };
  pools: () => Iterable<Pool>;
  isFresh: (p: Pool) => boolean;
  submitter: Submitter;
  logger: Logger;
  cfg: MorphoConfig;
  logsClient?: PublicClient;
  stateFile?: string;
  head: () => bigint | undefined;
  clock?: () => number;
}

interface MarketInfo {
  id: Hex;
  params: MorphoMarketParams;
  lif: bigint;
}

export interface MorphoOpportunity {
  market: MarketInfo;
  borrower: Address;
  seized: bigint;
  repaidAssets: bigint;
  /** Exactly one of these goes to Morpho. */
  seizedAssets: bigint;
  repaidShares: bigint;
  legs: Leg[];
  out: bigint;
  profitUsd: number;
  plan: Plan;
}

export class MorphoWorker {
  readonly stats = { markets: 0, tradeable: 0, borrowers: 0, liquidatable: 0, sweeps: 0, submitted: 0, noRoute: 0, belowMin: 0, errors: 0, scannedTo: 0n, checks: 0, positionReads: 0, marketReads: 0 };
  /** Last read position per `${id}:${borrower}`. */
  private readonly pos = new Map<string, { borrowShares: bigint; collateral: bigint }>();
  /** Positions touched by an event since their last read. */
  private readonly dirty = new Set<string>();
  /** Market totals and oracle price at the last read. */
  private readonly mstate = new Map<Hex, { totalBorrowAssets: bigint; totalBorrowShares: bigint; price: bigint }>();
  private lastAll = 0;
  private lastHot = 0;
  /** id -> market (null = known but not tradeable). */
  private readonly markets = new Map<Hex, MarketInfo | null>();
  /** `${id}:${borrower}` */
  private readonly positions = new Set<string>();
  private readonly pending = new Set<string>();
  private readonly retryAt = new Map<string, number>();
  /** `${id}:${borrower}` -> capacity / debt at the last read (1.0 = liquidation line). */
  private readonly ratio = new Map<string, number>();
  private readonly tok: Map<string, TokenInfo>;
  private lastBlock: bigint | undefined;
  private span: bigint;
  private readonly timers: NodeJS.Timeout[] = [];
  private running = false;
  private readonly clock: () => number;

  constructor(private readonly o: MorphoWorkerOptions) {
    this.clock = o.clock ?? Date.now;
    this.tok = new Map(o.tokens.map((t) => [t.address.toLowerCase(), t]));
    this.span = o.cfg.logSpan;
    if (o.stateFile && existsSync(o.stateFile)) {
      try {
        const s = JSON.parse(readFileSync(o.stateFile, 'utf8')) as { lastBlock: string; positions: string[] };
        this.lastBlock = BigInt(s.lastBlock);
        for (const p of s.positions) this.positions.add(p);
      } catch (e) {
        o.logger.warn({ err: (e as Error).message }, 'morpho borrower cache unreadable; rescanning');
      }
    }
  }

  async start(): Promise<void> {
    this.running = true;
    const loop = (ms: number, fn: () => Promise<void>) => {
      let busy = false;
      const t = setInterval(() => {
        if (busy || !this.running) return;
        busy = true;
        fn()
          .catch((e) => {
            this.stats.errors++;
            this.o.logger.debug({ err: (e as Error).message.split('\n')[0] }, 'morpho sweep failed');
          })
          .finally(() => (busy = false));
      }, ms);
      t.unref?.();
      this.timers.push(t);
    };
    void this.mine()
      .then(() => this.sweep(false))
      .catch((e) => this.o.logger.warn({ err: (e as Error).message.split('\n')[0] }, 'morpho indexing failed; will retry'));
    loop(this.o.cfg.sweepMs, () => this.sweep(false));
    loop(Math.max(this.o.cfg.hotSweepMs, 2_000), () => this.mine());
    // Cheap tick: only when a position is waiting to be read or a market refresh is due.
    loop(this.o.cfg.hotSweepMs, async () => {
      const t = this.clock();
      if (this.dirty.size || t - this.lastAll >= ALL_MARKETS_MS || t - this.lastHot >= HOT_MS) await this.sweep(true);
    });
  }

  stop(): void {
    this.running = false;
    for (const t of this.timers) clearInterval(t);
  }

  /** Price-feed update: check now (hot markets and any positions waiting to be read). */
  onPriceUpdate(): void {
    if (this.running) void this.sweep(true).catch(() => undefined);
  }

  // ------------------------------------------------------------------ miner

  private mining: Promise<void> | undefined;
  mine(): Promise<void> {
    this.mining ??= this.mineOnce().finally(() => (this.mining = undefined));
    return this.mining;
  }

  private async mineOnce(): Promise<void> {
    const head = this.o.head() ?? (await this.o.client.getBlockNumber());
    const deployed = BigInt(this.o.morpho.deployBlock);
    let floor = head > this.o.cfg.lookbackBlocks ? head - this.o.cfg.lookbackBlocks : 0n;
    if (floor < deployed) floor = deployed;
    const start = this.lastBlock === undefined || this.lastBlock + 1n < floor ? floor : this.lastBlock + 1n;
    if (start > head) return;
    const lc = this.o.logsClient ?? this.o.client;
    const newIds = new Set<Hex>();
    let added = 0;
    let from = start;
    while (from <= head && this.running) {
      const to = from + this.span - 1n < head ? from + this.span - 1n : head;
      let logs: { topics: Hex[] }[];
      try {
        logs = (await lc.request({
          method: 'eth_getLogs',
          params: [{ address: this.o.morpho.address, topics: [POSITION_EVENTS.map((x) => x.topic)], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }],
        } as never)) as { topics: Hex[] }[];
      } catch (e) {
        if (this.span > 500n) {
          this.span /= 2n;
          continue;
        }
        throw e;
      }
      for (const l of logs) {
        const t0 = l.topics[0]?.toLowerCase() ?? '';
        const id = l.topics[1]?.toLowerCase() as Hex | undefined;
        const who = l.topics[OWNER_TOPIC.get(t0) ?? 2];
        if (!id || !who) continue;
        const k = `${id}:${`0x${who.slice(26)}`.toLowerCase()}`;
        if (t0 === BORROW_TOPIC.toLowerCase() || !OWNER_TOPIC.has(t0)) {
          if (!this.markets.has(id)) newIds.add(id);
          if (!this.positions.has(k)) added++;
          this.positions.add(k);
        }
        if (this.positions.has(k)) this.dirty.add(k); // read again at the next check
      }
      this.lastBlock = to;
      this.stats.scannedTo = to;
      from = to + 1n;
    }
    // Markets referenced by cached positions but not yet read (after a restart).
    for (const k of this.positions) {
      const id = k.split(':')[0] as Hex;
      if (!this.markets.has(id)) newIds.add(id);
    }
    if (newIds.size) await this.loadMarkets([...newIds]);
    this.stats.borrowers = this.positions.size;
    if (added) await this.save();
  }

  private async loadMarkets(ids: Hex[]): Promise<void> {
    const res = await multi(
      { client: this.o.client, chunkSize: 200, concurrency: 2, retries: 2 },
      ids.map((id) => ({ address: this.o.morpho.address, abi: MORPHO_ABI, functionName: 'idToMarketParams', args: [id] })),
    );
    ids.forEach((id, i) => {
      const r = res[i];
      if (!r?.ok) return;
      const [loanToken, collateralToken, oracle, irm, lltv] = r.v as readonly [Address, Address, Address, Address, bigint];
      const ok = this.tok.has(loanToken.toLowerCase()) && this.tok.has(collateralToken.toLowerCase()) && lltv > 0n && lltv < WAD;
      const params = { loanToken: getAddress(loanToken), collateralToken: getAddress(collateralToken), oracle: getAddress(oracle), irm: getAddress(irm), lltv };
      this.markets.set(id, ok ? { id, params, lif: liquidationIncentive(lltv) } : null);
    });
    this.stats.markets = this.markets.size;
    this.stats.tradeable = [...this.markets.values()].filter(Boolean).length;
    this.o.logger.info({ markets: this.stats.markets, tradeable: this.stats.tradeable }, 'morpho markets indexed');
  }

  private async save(): Promise<void> {
    if (!this.o.stateFile) return;
    try {
      await mkdir(dirname(this.o.stateFile), { recursive: true });
      const tmp = `${this.o.stateFile}.tmp`;
      await writeFile(tmp, JSON.stringify({ lastBlock: (this.lastBlock ?? 0n).toString(), positions: [...this.positions] }));
      await rename(tmp, this.o.stateFile);
    } catch (e) {
      this.o.logger.warn({ err: (e as Error).message }, 'morpho borrower cache write failed');
    }
  }

  // ------------------------------------------------------------------ sentry

  private sweeping: Promise<void> | undefined;
  private again: boolean | undefined;
  /**
   * full: read every position and every market (safety net). Otherwise a check: read the positions
   * that had events (or were never read) and the markets that are due, then recompute health locally.
   * One at a time; a call during a run queues exactly one more (a full one wins).
   */
  sweep(hotOnly = false): Promise<void> {
    if (this.sweeping) {
      this.again = this.again === false ? false : hotOnly;
      return this.sweeping;
    }
    this.sweeping = (async () => {
      try {
        let full = !hotOnly;
        for (;;) {
          await this.sweepOnce(full);
          if (this.again === undefined || !this.running) break;
          full = !this.again;
          this.again = undefined;
        }
      } finally {
        this.sweeping = undefined;
        this.again = undefined;
      }
    })();
    return this.sweeping;
  }

  private async sweepOnce(full: boolean): Promise<void> {
    const t = this.clock();
    for (const k of this.dirty) if (this.markets.get(k.split(':')[0] as Hex) === null) this.dirty.delete(k); // not tradeable
    const keys = [...this.positions].filter((k) => this.markets.get(k.split(':')[0] as Hex));
    if (!keys.length) return;
    this.stats.sweeps++;
    if (!full) this.stats.checks++;
    const allDue = full || t - this.lastAll >= ALL_MARKETS_MS;
    const byMarket = new Map<Hex, string[]>();
    for (const k of keys) {
      const id = k.split(':')[0] as Hex;
      let l = byMarket.get(id);
      if (!l) byMarket.set(id, (l = []));
      l.push(k);
    }
    const toRead = full ? keys : keys.filter((k) => this.dirty.has(k) || !this.pos.has(k));
    const readSet = new Set(toRead);
    const ids = [...byMarket.keys()].filter(
      (id) => allDue || !this.mstate.has(id) || byMarket.get(id)!.some((k) => readSet.has(k) || (this.ratio.get(k) ?? Infinity) < HOT_RATIO),
    );
    this.lastHot = t;
    if (allDue) this.lastAll = t;
    for (const k of toRead) this.dirty.delete(k);
    if (!ids.length && !toRead.length) return;
    this.stats.marketReads += ids.length;
    this.stats.positionReads += toRead.length;
    const mk = ids.map((id) => this.markets.get(id)!);
    const parts = toRead.map((k) => k.split(':') as [Hex, string]);
    const [mres, pres, posres] = await Promise.all([
      multi({ client: this.o.client, chunkSize: 200, concurrency: 2, retries: 2 }, ids.map((id) => ({ address: this.o.morpho.address, abi: MORPHO_ABI, functionName: 'market', args: [id] }))),
      multi({ client: this.o.client, chunkSize: 200, concurrency: 2, retries: 2 }, mk.map((m) => ({ address: m.params.oracle, abi: ORACLE_ABI, functionName: 'price', args: [] }))),
      multi({ client: this.o.client, chunkSize: 400, concurrency: 2, retries: 2 }, parts.map(([id, u]) => ({ address: this.o.morpho.address, abi: MORPHO_ABI, functionName: 'position', args: [id, u as Address] }))),
    ]);
    ids.forEach((id, i) => {
      const m = mres[i];
      const p = pres[i];
      if (!m?.ok || !p?.ok || (p.v as bigint) <= 0n) {
        this.mstate.delete(id); // unknown: re-read next time
        return;
      }
      const v = m.v as readonly bigint[];
      this.mstate.set(id, { totalBorrowAssets: v[2]!, totalBorrowShares: v[3]!, price: p.v as bigint });
    });
    parts.forEach(([id, u], i) => {
      const r = posres[i];
      const k = `${id}:${u}`;
      if (!r?.ok) {
        this.dirty.add(k); // try again at the next check
        return;
      }
      const v = r.v as readonly bigint[];
      if (v[1]! === 0n) {
        this.positions.delete(k); // repaid: dropped until it borrows again
        this.pos.delete(k);
        this.ratio.delete(k);
        return;
      }
      this.pos.set(k, { borrowShares: v[1]!, collateral: v[2]! });
    });
    // Recompute health for every position in the markets just read, and for every position just read.
    const evalKeys = new Set<string>(toRead);
    for (const id of ids) for (const k of byMarket.get(id)!) evalKeys.add(k);
    for (const k of evalKeys) {
      const id = k.split(':')[0] as Hex;
      const p = this.pos.get(k);
      const s = this.mstate.get(id);
      if (!p || !s) continue;
      const h = health(p, s, s.price, this.markets.get(id)!.params.lltv);
      this.ratio.set(k, h.debt > 0n ? Number((h.capacity * 10_000n) / h.debt) / 10_000 : Infinity);
    }
    const under: { id: Hex; user: Address; borrowShares: bigint; collateral: bigint }[] = [];
    let liq = 0;
    for (const [k, r] of this.ratio) {
      if (r >= 1) continue;
      liq++;
      if (!evalKeys.has(k)) continue; // only act on fresh numbers
      const [id, u] = k.split(':') as [Hex, string];
      const p = this.pos.get(k);
      if (p) under.push({ id, user: getAddress(u), ...p });
    }
    this.stats.liquidatable = liq;
    this.stats.borrowers = this.positions.size;
    const now = this.clock();
    const ready = under.filter((x) => !this.pending.has(`${x.id}:${x.user.toLowerCase()}`) && now >= (this.retryAt.get(`${x.id}:${x.user.toLowerCase()}`) ?? 0)).slice(0, 5);
    for (const x of ready) {
      const key = `${x.id}:${x.user.toLowerCase()}`;
      const opp = this.build(this.markets.get(x.id)!, x.user, x, this.mstate.get(x.id)!);
      this.retryAt.set(key, this.clock() + (opp ? 2_000 : 15_000));
      if (opp) this.submit(opp, key);
    }
  }

  /** Most profitable slice of one position: whole, 1/2 or 1/4 of the collateral. Public for tests. */
  build(
    market: MarketInfo,
    borrower: Address,
    pos: { borrowShares: bigint; collateral: bigint },
    s: { totalBorrowAssets: bigint; totalBorrowShares: bigint; price: bigint },
  ): MorphoOpportunity | null {
    const loan = this.tok.get(market.params.loanToken.toLowerCase())!;
    const usd = this.o.prices.get(loan.address);
    if (!usd) return null;
    const cap = BigInt(Math.floor((Math.min(this.o.cfg.maxTradeUsd, loan.maxTradeUsd) / usd) * 10 ** loan.decimals));
    const cands: { seized: bigint; repaidAssets: bigint; seizedAssets: bigint; repaidShares: bigint }[] = [];
    // Whole position by shares, if the collateral covers it (no bad debt).
    const whole = seizedForShares(pos.borrowShares, s.price, market.lif, s);
    if (whole.seized <= pos.collateral) cands.push({ seized: whole.seized, repaidAssets: whole.repaidAssets, seizedAssets: 0n, repaidShares: pos.borrowShares });
    // Slices by seized collateral (also the bad-debt case: all of the collateral).
    for (const div of [1n, 2n, 4n]) {
      const seized = (whole.seized < pos.collateral ? whole.seized : pos.collateral) / div;
      if (seized <= 0n) continue;
      const r = repaidForSeized(seized, s.price, market.lif, s);
      if (r.repaidShares > pos.borrowShares) continue;
      cands.push({ seized, repaidAssets: r.repaidAssets, seizedAssets: seized, repaidShares: 0n });
    }
    let best: MorphoOpportunity | null = null;
    let routed = false;
    for (const c of cands) {
      if (c.repaidAssets > cap) continue;
      const route = bestRoute(this.o.pools(), this.o.isFresh, market.params.collateralToken, market.params.loanToken, c.seized);
      if (!route) continue;
      routed = true;
      const profitUsd = (Number(route.out - c.repaidAssets) / 10 ** loan.decimals) * usd;
      if (best && profitUsd <= best.profitUsd) continue;
      const hops: Hop[] = route.legs.map((l) => ({
        venue: l.pool.meta.venue,
        venueKey: l.pool.meta.venueKey,
        pool: l.pool.meta.address,
        tokenIn: l.tokenIn,
        tokenOut: l.tokenOut,
        minOut: 0n,
        data: l.pool.meta.hopData,
      }));
      if (hops.some((h) => h.venue === VENUE.UNIV4)) continue; // no v4 hops inside Morpho's callback (contract rule)
      const plan: Plan = {
        flashSource: FLASH_SOURCE.NONE,
        flashNative: false,
        flashToken: market.params.loanToken,
        flashAmount: c.repaidAssets > 0n ? c.repaidAssets : 1n, // informational; no loan is taken
        minProfit: 1n,
        deadline: BigInt(Math.floor(this.clock() / 1000) + this.o.cfg.deadlineSec),
        hops,
        extra: encodeMorphoLiquidation({ market: market.params, borrower, seizedAssets: c.seizedAssets, repaidShares: c.repaidShares }),
        checks: [],
      };
      best = { market, borrower, seized: c.seized, repaidAssets: c.repaidAssets, seizedAssets: c.seizedAssets, repaidShares: c.repaidShares, legs: route.legs, out: route.out, profitUsd, plan };
    }
    if (!routed) this.stats.noRoute++;
    if (!best || best.profitUsd < this.o.cfg.minProfitUsd) {
      if (best) this.stats.belowMin++;
      return null;
    }
    return best;
  }

  private sym(a: Address): string {
    return this.tok.get(a.toLowerCase())?.symbol ?? a.slice(0, 8);
  }

  private submit(o: MorphoOpportunity, key: string): void {
    this.pending.add(key);
    const block = this.o.head();
    const req: ExecutionRequest = {
      id: `${this.o.chain}:morpho:${o.borrower.slice(2, 10)}:${block ?? 0n}`,
      strategyId: STRATEGY.MORPHO_LIQUIDATION,
      plan: o.plan,
      pickedAt: this.clock(),
      block,
      route: `morpho liquidate ${o.borrower.slice(0, 10)}: ${this.sym(o.market.params.collateralToken)} -> ${o.legs.map((l) => `[${l.pool.meta.kind}]->${this.sym(l.tokenOut)}`).join(' ')}`,
    };
    this.stats.submitted++;
    this.o.logger.info({ id: req.id, route: req.route, estProfitUsd: Math.round(o.profitUsd * 100) / 100, market: o.market.id }, 'morpho liquidation opportunity');
    this.o.submitter
      .submit(req)
      .then(
        (r) => this.o.logger.info({ id: req.id, status: r.status, reason: r.reason }, 'morpho liquidation result'),
        (e) => this.o.logger.error({ id: req.id, err: (e as Error).message }, 'morpho liquidation submit threw'),
      )
      .finally(() => {
        this.pending.delete(key);
        this.retryAt.set(key, this.clock() + 2_000);
      });
  }

  statusFields(): Record<string, unknown> {
    const s = this.stats;
    return { morpho: { markets: s.markets, tradeable: s.tradeable, borrowers: s.borrowers, liquidatable: s.liquidatable, submitted: s.submitted, indexedTo: s.scannedTo, checks: s.checks, reads: { positions: s.positionReads, markets: s.marketReads }, skipped: { noRoute: s.noRoute, belowMin: s.belowMin } } };
  }
}
