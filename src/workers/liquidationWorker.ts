/**
 * Aave V3 liquidation worker: Miner + Sentry.
 *
 * Miner: finds every address that ever borrowed (the pool's Borrow events, back to a start block,
 *   cached on disk so restarts only scan new blocks) and keeps the ones with debt.
 * Sentry: reads each borrower's health factor from the pool (getUserAccountData), but only when it
 *   can have changed (13 Dec, to cut RPC traffic ~90%):
 *   - the borrower acted (Borrow / Supply / Repay / Withdraw / LiquidationCall, from the index
 *     scan every ~2 s): re-read at the next check;
 *   - prices moved: each check reads the Aave oracle's prices for every reserve (one call). A
 *     borrower read when prices were P0, with health factor h, has at least h x (1-m)/(1+m) now,
 *     where m is the largest relative price change of any reserve since P0 (collateral can fall by
 *     at most m and debt rise by at most m). Only borrowers whose bound is under 1.002 are re-read.
 *   Checks run on every Chainlink price update, every 15 s, and every hotSweepMs while borrowers
 *   are waiting to be read. A full sweep of everyone every sweepMs is the safety net for what the
 *   bound can't see (aToken transfers, governance changes to thresholds, interest).
 *   When a health factor drops below 1, it builds a liquidation plan and hands it to the broadcaster.
 *
 * The plan (contract strategy LIQUIDATION):
 *   flash-borrow the debt token (free sources only: v4 / Balancer) -> liquidationCall(collateral,
 *   debt, user, debtToCover) -> swap the seized collateral back to the debt token through our own
 *   pools (best of direct or one hub hop, priced with the exact local math) -> repay -> the profit
 *   goes to the owner in the same transaction. debtToCover is the user's full debt in that token:
 *   Aave caps it at what may be liquidated, and anything unspent is simply repaid.
 *
 * The estimate here only ranks and filters; the broadcaster simulates the exact transaction and
 * that simulated profit (after gas) decides whether it is sent, as for every other trade.
 *
 * Health factors are read from the pool, not recomputed locally from oracle updates (the spec's
 * ideal). That is exact but adds up to hotSweepMs of delay after a price move; see README.
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { encodeEventTopics, getAddress, parseAbi, parseAbiItem, type Address, type Hex, type PublicClient } from 'viem';
import type { AaveV3Deployment, TokenInfo } from '../config/types.js';
import { encodeLiquidation, STRATEGY, type Hop, type Plan } from '../core/planCodec.js';
import type { ExecutionRequest } from '../core/txBroadcaster.js';
import type { Leg } from '../engine/cycles.js';
import type { Submitter } from '../engine/engine.js';
import type { FlashBook } from '../engine/flash.js';
import type { Logger } from '../utils/logger.js';
import { amountOut, type Pool } from '../venues/pools.js';
import { multi } from '../watcher/stateReader.js';

const POOL_ABI = parseAbi([
  'function getUserAccountData(address) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)',
  'function getReservesList() view returns (address[])',
  'function getUserEMode(address) view returns (uint256)',
  'function getReservesCount() view returns (uint256)',
  'function getReserveAddressById(uint16 id) view returns (address)',
  // Aave v3.2+: E-mode categories hold their own LT / bonus and a bitmap of the collateral reserves they cover.
  'function getEModeCategoryCollateralConfig(uint8 id) view returns ((uint16 ltv, uint16 liquidationThreshold, uint16 liquidationBonus))',
  'function getEModeCategoryCollateralBitmap(uint8 id) view returns (uint128)',
  // Aave v3.0 / v3.1: one category per reserve, and an optional category price source.
  'function getEModeCategoryData(uint8 id) view returns ((uint16 ltv, uint16 liquidationThreshold, uint16 liquidationBonus, address priceSource, string label))',
]);
const DP_ABI = parseAbi([
  'function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)',
  'function getReserveConfigurationData(address asset) view returns (uint256 decimals, uint256 ltv, uint256 liquidationThreshold, uint256 liquidationBonus, uint256 reserveFactor, bool usageAsCollateralEnabled, bool borrowingEnabled, bool stableBorrowRateEnabled, bool isActive, bool isFrozen)',
  'function getLiquidationProtocolFee(address asset) view returns (uint256)',
  'function getReserveEModeCategory(address asset) view returns (uint256)',
]);
/** Aave LiquidationLogic: MIN_BASE_MAX_CLOSE_FACTOR_THRESHOLD and MIN_LEFTOVER_BASE (USD, 8 decimals). */
const MIN_FULL_BASE = 2_000n * 10n ** 8n;
const MIN_LEFTOVER_BASE = 1_000n * 10n ** 8n;
const ORACLE_ABI = parseAbi(['function getAssetsPrices(address[]) view returns (uint256[])']);
// Every pool event that names the position owner in topic 2: anyone who borrows, supplies, repays
// or withdraws. Free nodes keep only ~10 days of logs, so this catches every *active* borrower;
// the cache keeps growing while the bot runs.
const USER_EVENTS = [
  parseAbiItem('event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode)'),
  parseAbiItem('event Supply(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint16 indexed referralCode)'),
  parseAbiItem('event Repay(address indexed reserve, address indexed user, address indexed repayer, uint256 amount, bool useATokens)'),
  parseAbiItem('event Withdraw(address indexed reserve, address indexed user, address indexed to, uint256 amount)'),
  // The liquidated borrower is topic 3 here.
  parseAbiItem('event LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed user, uint256 debtToCover, uint256 liquidatedCollateralAmount, address liquidator, bool receiveAToken)'),
];
const USER_TOPICS = USER_EVENTS.map((e) => encodeEventTopics({ abi: [e], eventName: e.name } as never)[0]!) as Hex[];
const LIQUIDATION_CALL_TOPIC = USER_TOPICS[4]!;
/** Re-read a borrower when its worst-case health factor (see header) is under this. */
const BOUND_LINE = 1_002_000n; // 1.002, in millionths
/** A price check runs at least this often even without Chainlink updates (non-Chainlink adapters). */
const DRIFT_CHECK_MS = 15_000;

const WAD = 10n ** 18n;
/** Chainlink AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt). */
const ANSWER_UPDATED = '0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f' as Hex;

export interface LiquidationConfig {
  minProfitUsd: number;
  maxTradeUsd: number;
  /** Health factor under which a borrower is re-read every hotSweepMs. */
  hotHf: number;
  hotSweepMs: number;
  sweepMs: number;
  /** How far back to index on first start (free nodes keep ~10 days of logs). */
  lookbackBlocks: bigint;
  /** eth_getLogs block span per call; halved automatically on refusal. */
  logSpan: bigint;
  deadlineSec: number;
}

export interface LiquidationWorkerOptions {
  chain: string;
  client: PublicClient;
  aave: AaveV3Deployment;
  tokens: readonly TokenInfo[];
  /** Pools available for the collateral -> debt swap (the watcher's tracked pools). */
  pools: () => Iterable<Pool>;
  isFresh: (p: Pool) => boolean;
  flash: FlashBook;
  submitter: Submitter;
  logger: Logger;
  cfg: LiquidationConfig;
  /** Client for the borrower index (eth_getLogs); defaults to `client`. */
  logsClient?: PublicClient;
  /** Borrower cache file (on the volume): { lastBlock, users }. */
  stateFile?: string;
  /** Extra borrowers to watch from the start (tests). */
  seedUsers?: readonly Address[];
  head: () => bigint | undefined;
  clock?: () => number;
}

interface ReserveInfo {
  asset: Address;
  decimals: number;
  bonusBps: number; // e.g. 500 = 5% (Aave stores 10500)
  protocolFeeBps: number; // share of the bonus kept by the protocol
  /** Aave reserve id (bit position in E-mode collateral bitmaps). */
  id?: number;
  /** Aave v3.0/3.1 only: the one E-mode category this reserve belongs to (0 = none). */
  legacyEMode?: number;
}

/**
 * An E-mode category as liquidation sees it (audit 12 Dec, M2). Aave's LiquidationLogic pays the
 * category's bonus instead of the reserve's when the borrower is in that category AND the
 * collateral being seized belongs to it (v3.2+: is set in the category's collateral bitmap;
 * v3.0/3.1: the reserve's own category equals the user's). Health factors already include E-mode,
 * because we read them from the pool.
 */
export interface EModeCategory {
  id: number;
  bonusBps: number;
  /** Reserve ids covered as collateral (v3.2+). */
  bitmap?: bigint;
  /** v3.0/3.1: a category price source we don't model; such users are skipped. */
  ownPriceSource?: boolean;
}

/** The bonus Aave pays for seizing `collateral` from a borrower in `cat` (undefined = not in E-mode). */
export function effectiveBonusBps(collateral: ReserveInfo, cat: EModeCategory | undefined): number {
  if (!cat || cat.id === 0) return collateral.bonusBps;
  const inCat =
    cat.bitmap !== undefined
      ? collateral.id !== undefined && ((cat.bitmap >> BigInt(collateral.id)) & 1n) === 1n
      : collateral.legacyEMode === cat.id;
  return inCat ? cat.bonusBps : collateral.bonusBps;
}

const EMODE_TTL_MS = 3_600_000;

export interface LiquidationOpportunity {
  user: Address;
  hf: number;
  debt: ReserveInfo;
  collateral: ReserveInfo;
  /** The liquidation bonus used (the E-mode category's where Aave applies it). */
  bonusBps: number;
  debtToCover: bigint;
  expectedCovered: bigint;
  expectedCollateral: bigint;
  legs: Leg[];
  expectedOut: bigint;
  profitUsd: number;
  plan: Plan;
}

export class LiquidationWorker {
  readonly stats = { users: 0, active: 0, hot: 0, liquidatable: 0, sweeps: 0, hotSweeps: 0, lastHfMin: Infinity, scannedTo: 0n, checks: 0, reads: 0, noRoute: 0, noFlash: 0, belowMin: 0, dust: 0, submitted: 0, errors: 0, priceTriggers: 0, eModeBuilt: 0, eModeSkipped: 0 };
  private users = new Set<string>();
  /** user -> last health factor (1e18 = 1.0); users with no debt are dropped after a full sweep. */
  private readonly hf = new Map<string, bigint>();
  private reserves = new Map<string, ReserveInfo>();
  private reserveList: Address[] = [];
  /** E-mode categories by id, re-read hourly (governance can change bonuses). */
  private readonly emodes = new Map<number, { cat: EModeCategory | null; at: number }>();
  private lastBlock: bigint | undefined;
  private span: bigint;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly retryAt = new Map<string, number>();
  /** Borrowers with a submission in flight: a second liquidation of the same position would revert. */
  private readonly pending = new Set<string>();
  /** HF at the last try: a further drop of 1% clears the back-off. */
  private readonly retryHf = new Map<string, bigint>();
  /** Tries in a row with no profitable plan: the back-off doubles each time (dust and bad debt). */
  private readonly noPlan = new Map<string, number>();
  private readonly tok: Map<string, TokenInfo>;
  private readonly clock: () => number;
  private running = false;
  /** Borrowers that acted (pool events) or are new: read at the next check. */
  private readonly dirty = new Set<string>();
  /** Oracle prices (reserve -> price) at each read; users point at the snapshot they were read with. */
  private readonly snapshots = new Map<number, Map<string, bigint>>();
  private readonly userSnap = new Map<string, number>();
  private snapSeq = 0;
  /** Snapshots whose reads are still in flight: never pruned (a parallel check must not drop them). */
  private readonly inFlight = new Set<number>();
  private lastCheck = 0;

  constructor(private readonly o: LiquidationWorkerOptions) {
    this.clock = o.clock ?? Date.now;
    this.tok = new Map(o.tokens.map((t) => [t.address.toLowerCase(), t]));
    this.span = o.cfg.logSpan;
    for (const u of o.seedUsers ?? []) this.users.add(u.toLowerCase());
    if (o.stateFile && existsSync(o.stateFile)) {
      try {
        const s = JSON.parse(readFileSync(o.stateFile, 'utf8')) as { lastBlock: string; users: string[] };
        this.lastBlock = BigInt(s.lastBlock);
        for (const u of s.users) this.users.add(u.toLowerCase());
      } catch (e) {
        o.logger.warn({ err: (e as Error).message }, 'liquidation borrower cache unreadable; rescanning');
      }
    }
  }

  async start(): Promise<void> {
    this.running = true;
    await this.loadReserves();
    // Index in the background; sweeps start with whatever is known and pick up the rest.
    void this.mine().catch((e) => this.o.logger.warn({ err: (e as Error).message.split('\n')[0] }, 'borrower indexing failed; will retry'));
    const loop = (ms: number, fn: () => Promise<void>) => {
      let busy = false;
      const t = setInterval(() => {
        if (busy || !this.running) return;
        busy = true;
        fn()
          .catch((e) => {
            this.stats.errors++;
            this.o.logger.debug({ err: (e as Error).message.split('\n')[0] }, 'liquidation sweep failed');
          })
          .finally(() => (busy = false));
      }, ms);
      t.unref?.();
      this.timers.push(t);
    };
    loop(this.o.cfg.sweepMs, () => this.sweep(false));
    // Cheap tick: a check only when someone is waiting to be read, a borrower is liquidatable
    // (retries), or the drift interval passed. Price updates call check() directly.
    loop(this.o.cfg.hotSweepMs, async () => {
      const due = this.clock() - this.lastCheck >= DRIFT_CHECK_MS;
      if (due || this.dirty.size || this.readyToRetry()) await this.hotSweep();
    });
    loop(Math.max(this.o.cfg.hotSweepMs, 2_000), () => this.mine());
    await this.sweep(false).catch(() => undefined);
  }

  stop(): void {
    this.running = false;
    for (const t of this.timers) clearInterval(t);
  }

  // ------------------------------------------------------------------ miner

  private async loadReserves(): Promise<void> {
    const c = this.o.client;
    const list = (await c.readContract({ address: this.o.aave.pool, abi: POOL_ABI, functionName: 'getReservesList' })) as Address[];
    const calls = list.flatMap((a) => [
      { address: this.o.aave.dataProvider, abi: DP_ABI, functionName: 'getReserveConfigurationData', args: [a] },
      { address: this.o.aave.dataProvider, abi: DP_ABI, functionName: 'getLiquidationProtocolFee', args: [a] },
    ]);
    const res = (await c.multicall({ contracts: calls, allowFailure: true } as never)) as { status: string; result?: unknown }[];
    this.reserves = new Map();
    list.forEach((asset, i) => {
      const cfg = res[2 * i];
      const fee = res[2 * i + 1];
      if (cfg?.status !== 'success') return;
      const r = cfg.result as readonly [bigint, bigint, bigint, bigint];
      this.reserves.set(asset.toLowerCase(), {
        asset: getAddress(asset),
        decimals: Number(r[0]),
        bonusBps: Number(r[3]) - 10_000,
        protocolFeeBps: fee?.status === 'success' ? Number(fee.result as bigint) : 0,
      });
    });
    this.reserveList = list.map((a) => getAddress(a));
    await this.loadReserveIds(list).catch((e) => this.o.logger.warn({ err: (e as Error).message.split('\n')[0] }, 'aave reserve ids not loaded; E-mode borrowers will be skipped'));
    this.o.logger.info({ reserves: this.reserves.size, tradeable: [...this.reserves.keys()].filter((a) => this.tok.has(a)).length }, 'aave reserves loaded');
  }

  /** Reserve ids (v3.2+ bitmaps) and, for older pools, each reserve's own E-mode category. */
  private async loadReserveIds(list: readonly Address[]): Promise<void> {
    const c = this.o.client;
    const count = Number(await c.readContract({ address: this.o.aave.pool, abi: POOL_ABI, functionName: 'getReservesCount' }));
    const ids = Array.from({ length: Math.min(count, 256) }, (_, i) => i);
    const addrs = (await c.multicall({
      contracts: ids.map((id) => ({ address: this.o.aave.pool, abi: POOL_ABI, functionName: 'getReserveAddressById', args: [id] })),
      allowFailure: true,
    } as never)) as { status: string; result?: unknown }[];
    ids.forEach((id, i) => {
      const a = addrs[i];
      if (a?.status !== 'success') return;
      const r = this.reserves.get(String(a.result).toLowerCase());
      if (r) r.id = id;
    });
    const legacy = (await c.multicall({
      contracts: list.map((a) => ({ address: this.o.aave.dataProvider, abi: DP_ABI, functionName: 'getReserveEModeCategory', args: [a] })),
      allowFailure: true,
    } as never)) as { status: string; result?: unknown }[];
    list.forEach((a, i) => {
      const r = this.reserves.get(a.toLowerCase());
      if (r && legacy[i]?.status === 'success') r.legacyEMode = Number(legacy[i]!.result as bigint);
    });
  }

  /** The E-mode category `id`, from cache or the pool. null = unreadable (skip such borrowers). */
  async eModeCategory(id: number): Promise<EModeCategory | null> {
    const hit = this.emodes.get(id);
    if (hit && this.clock() - hit.at < EMODE_TTL_MS) return hit.cat;
    const c = this.o.client;
    const pool = this.o.aave.pool;
    let cat: EModeCategory | null = null;
    try {
      const [cfg, bitmap] = await Promise.all([
        c.readContract({ address: pool, abi: POOL_ABI, functionName: 'getEModeCategoryCollateralConfig', args: [id] }) as Promise<{ liquidationBonus: number }>,
        c.readContract({ address: pool, abi: POOL_ABI, functionName: 'getEModeCategoryCollateralBitmap', args: [id] }) as Promise<bigint>,
      ]);
      cat = { id, bonusBps: Number(cfg.liquidationBonus) - 10_000, bitmap };
    } catch {
      try {
        const d = (await c.readContract({ address: pool, abi: POOL_ABI, functionName: 'getEModeCategoryData', args: [id] })) as { liquidationBonus: number; priceSource: Address };
        cat = { id, bonusBps: Number(d.liquidationBonus) - 10_000, ownPriceSource: d.priceSource !== '0x0000000000000000000000000000000000000000' };
      } catch (e) {
        this.o.logger.warn({ id, err: (e as Error).message.split('\n')[0] }, 'aave E-mode category unreadable');
      }
    }
    if (cat && cat.bonusBps < 0) cat = null; // a category with no bonus set can't be liquidated into
    this.emodes.set(id, { cat, at: this.clock() });
    return cat;
  }

  private mining: Promise<void> | undefined;

  /** Indexes position owners from lastBlock+1 (or head - lookback) to the head. One pass at a time. */
  private mine(): Promise<void> {
    this.mining ??= this.mineOnce().finally(() => (this.mining = undefined));
    return this.mining;
  }

  private async mineOnce(): Promise<void> {
    const head = this.o.head() ?? (await this.o.client.getBlockNumber());
    const floor = head > this.o.cfg.lookbackBlocks ? head - this.o.cfg.lookbackBlocks : 0n;
    const start = this.lastBlock === undefined || this.lastBlock + 1n < floor ? floor : this.lastBlock + 1n;
    if (start > head) return;
    const lc = this.o.logsClient ?? this.o.client;
    const big = head - start > this.span * 4n;
    const firstRun = this.lastBlock === undefined;
    if (big) this.o.logger.info({ from: start, to: head, calls: Number((head - start) / this.span) + 1 }, 'indexing Aave borrowers (first run; cached afterwards)');
    let added = 0;
    let from = start;
    while (from <= head && this.running) {
      const to = from + this.span - 1n < head ? from + this.span - 1n : head;
      let logs: { topics: Hex[] }[];
      try {
        logs = (await lc.request({
          method: 'eth_getLogs',
          params: [{ address: this.o.aave.pool, topics: [USER_TOPICS], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }],
        } as never)) as { topics: Hex[] }[];
      } catch (e) {
        if (this.span > 500n) {
          this.span /= 2n; // provider range limit: learn it
          continue;
        }
        throw e;
      }
      for (const l of logs) {
        const t = l.topics[0]?.toLowerCase() === LIQUIDATION_CALL_TOPIC ? l.topics[3] : l.topics[2];
        if (!t) continue;
        const u = `0x${t.slice(26)}`.toLowerCase();
        if (!this.users.has(u)) added++;
        this.users.add(u);
        // Borrowers that acted are read at the next check; the first-run backfill is read by the full sweep.
        if (!firstRun) this.dirty.add(u);
      }
      this.lastBlock = to;
      this.stats.scannedTo = to;
      from = to + 1n;
    }
    this.stats.users = this.users.size;
    if (big) this.o.logger.info({ users: this.users.size, span: this.span }, 'Aave borrower index up to date');
    if (big || added) await this.save();
    // A backfill (first run, or catching up after downtime) isn't marked for reading: read everyone
    // now instead of waiting up to LIQ_SWEEP_MS for the safety-net sweep.
    if ((firstRun || big) && added && this.running) void this.sweep(false).catch(() => undefined);
  }

  private async save(): Promise<void> {
    if (!this.o.stateFile) return;
    try {
      await mkdir(dirname(this.o.stateFile), { recursive: true });
      // Write then rename: a crash mid-write leaves the old cache intact instead of a torn file.
      const tmp = `${this.o.stateFile}.tmp`;
      await writeFile(tmp, JSON.stringify({ lastBlock: (this.lastBlock ?? 0n).toString(), users: [...this.users] }));
      await rename(tmp, this.o.stateFile);
    } catch (e) {
      this.o.logger.warn({ err: (e as Error).message }, 'borrower cache write failed');
    }
  }

  // ------------------------------------------------------------------ sentry

  private hotRun: Promise<void> | undefined;
  private hotAgain = false;

  /**
   * A price feed updated (Chainlink AnswerUpdated, chain-wide): re-read the near-edge borrowers now
   * instead of waiting for the next hot tick, so a liquidation can land in the next block or two.
   */
  onPriceUpdate(): void {
    if (!this.running) return;
    this.stats.priceTriggers++;
    void this.hotSweep();
  }

  /** One hot sweep at a time; a trigger during a sweep queues exactly one more. */
  private hotSweep(): Promise<void> {
    if (this.hotRun) {
      this.hotAgain = true;
      return this.hotRun;
    }
    this.hotRun = (async () => {
      try {
        do {
          this.hotAgain = false;
          await this.check().catch((e) => {
            this.stats.errors++;
            this.o.logger.debug({ err: (e as Error).message.split('\n')[0] }, 'liquidation check failed');
          });
        } while (this.hotAgain && this.running);
      } finally {
        this.hotRun = undefined;
      }
    })();
    return this.hotRun;
  }

  /** Topic filter for the chain-wide price-update subscription. */
  static priceUpdateFilter(): { topics: Hex[][] } {
    return { topics: [[ANSWER_UPDATED]] };
  }

  private async readPrices(): Promise<Map<string, bigint> | undefined> {
    if (!this.reserveList.length) return undefined;
    try {
      const v = (await this.o.client.readContract({ address: this.o.aave.oracle, abi: ORACLE_ABI, functionName: 'getAssetsPrices', args: [this.reserveList] })) as readonly bigint[];
      return new Map(this.reserveList.map((a, i) => [a.toLowerCase(), v[i] ?? 0n]));
    } catch {
      return undefined;
    }
  }

  /** Largest relative price change between two snapshots, in millionths (any zero price = unknown). */
  static maxMove(a: Map<string, bigint>, b: Map<string, bigint>): bigint {
    let m = 0n;
    for (const [k, p0] of a) {
      const p1 = b.get(k);
      if (p1 === undefined) continue;
      if (p0 <= 0n || p1 <= 0n) return 1_000_000n;
      const d = p1 > p0 ? p1 - p0 : p0 - p1;
      const r = (d * 1_000_000n + p0 - 1n) / p0; // rounded up
      if (r > m) m = r;
    }
    return m;
  }

  /** Worst-case health factor now (1e18 = 1.0) of a borrower read with `h` when prices moved by m (millionths). */
  static worstCaseHf(h: bigint, m: bigint): bigint {
    if (m >= 1_000_000n) return 0n;
    return (h * (1_000_000n - m)) / (1_000_000n + m);
  }

  /**
   * One price check: read the oracle, then read only the borrowers that may have moved: those that
   * acted, new ones, the liquidatable ones (retries), and those whose worst-case HF is under 1.002.
   */
  private async check(): Promise<void> {
    this.lastCheck = this.clock();
    const now = await this.readPrices();
    if (!now) return this.sweep(true); // no oracle: the old way (re-read the near-edge borrowers)
    const id = ++this.snapSeq;
    this.snapshots.set(id, now);
    const moves = new Map<number, bigint>();
    for (const [sid, snap] of this.snapshots) moves.set(sid, sid === id ? 0n : LiquidationWorker.maxMove(snap, now));
    const line = BOUND_LINE * 10n ** 12n;
    const list = new Set<string>();
    for (const u of this.dirty) if (this.users.has(u)) list.add(u);
    const t = this.clock();
    for (const [u, h] of this.hf) {
      // Underwater but backing off (no plan, usually dust) or in flight: not re-read until due.
      if (h < WAD && (this.pending.has(u) || t < (this.retryAt.get(u) ?? 0))) continue;
      const sid = this.userSnap.get(u);
      const m = sid === undefined ? 1_000_000n : (moves.get(sid) ?? 1_000_000n);
      if (h < WAD || LiquidationWorker.worstCaseHf(h, m) < line) list.add(u);
    }
    this.dirty.clear();
    this.stats.checks++;
    this.inFlight.add(id);
    try {
      if (list.size) await this.readUsers([...list], true, id);
    } finally {
      this.inFlight.delete(id);
    }
    this.pruneSnapshots(id);
  }

  /** An underwater borrower whose back-off has run out. */
  private readyToRetry(): boolean {
    const t = this.clock();
    for (const [u, h] of this.hf) if (h < WAD && !this.pending.has(u) && t >= (this.retryAt.get(u) ?? 0)) return true;
    return false;
  }

  private pruneSnapshots(keep: number): void {
    const used = new Set(this.userSnap.values());
    for (const sid of this.snapshots.keys()) if (sid !== keep && !used.has(sid) && !this.inFlight.has(sid)) this.snapshots.delete(sid);
  }

  private async sweep(hotOnly: boolean): Promise<void> {
    const hotLine = BigInt(Math.floor(this.o.cfg.hotHf * 1e6)) * 10n ** 12n;
    const list = hotOnly ? [...this.hf.entries()].filter(([, h]) => h < hotLine).map(([u]) => u) : [...this.users];
    if (!list.length) return;
    // Prices first: the snapshot a borrower is stamped with must not be newer than its read.
    const prices = await this.readPrices();
    let sid: number | undefined;
    if (prices) {
      sid = ++this.snapSeq;
      this.snapshots.set(sid, prices);
    }
    if (!hotOnly) for (const u of list) this.dirty.delete(u);
    if (sid !== undefined) this.inFlight.add(sid);
    try {
      await this.readUsers(list, hotOnly, sid);
    } finally {
      if (sid !== undefined) this.inFlight.delete(sid);
    }
    if (sid !== undefined) this.pruneSnapshots(sid);
  }

  /** Reads `list`'s health factors, records them (with the price snapshot `sid`) and acts on the underwater ones. */
  private async readUsers(list: string[], hotOnly: boolean, sid: number | undefined): Promise<void> {
    const hotLine = BigInt(Math.floor(this.o.cfg.hotHf * 1e6)) * 10n ** 12n;
    if (hotOnly) this.stats.hotSweeps++;
    else this.stats.sweeps++;
    this.stats.reads += list.length;
    // Throttled Multicall3 (2 requests in flight): a full sweep must not crowd out trading reads.
    const raw = await multi(
      { client: this.o.client, chunkSize: 400, concurrency: 2, retries: 2 },
      list.map((u) => ({ address: this.o.aave.pool, abi: POOL_ABI, functionName: 'getUserAccountData', args: [u as Address] })),
    );
    const res = raw.map((r) => (r.ok ? { status: 'success', result: r.v as readonly bigint[] } : { status: 'failure' }));
    const under: { user: string; hf: bigint; debtBase: bigint }[] = [];
    let min = Infinity;
    list.forEach((u, i) => {
      const r = res[i];
      if (r?.status !== 'success') return;
      const debtBase = r.result![1]!;
      const h = r.result![5]!;
      if (debtBase === 0n) {
        this.hf.delete(u);
        this.userSnap.delete(u);
        if (!hotOnly) this.users.delete(u); // no debt: dropped until it borrows again (Borrow event)
        return;
      }
      this.hf.set(u, h);
      if (sid === undefined) this.userSnap.delete(u);
      else this.userSnap.set(u, sid);
      const prev = this.retryHf.get(u);
      if (prev !== undefined && h * 100n < prev * 99n) {
        this.retryAt.delete(u);
        this.noPlan.delete(u); // its position changed: start the back-off again
      }
      const f = Number(h) / 1e18;
      if (f < min) min = f;
      if (h < WAD) under.push({ user: u, hf: h, debtBase });
    });
    this.stats.active = this.hf.size;
    this.stats.hot = [...this.hf.values()].filter((h) => h < hotLine).length;
    if (!hotOnly) {
      this.stats.lastHfMin = min;
      this.stats.users = this.users.size;
    }
    this.stats.liquidatable = [...this.hf.values()].filter((h) => h < WAD).length;
    under.sort((a, b) => (b.debtBase > a.debtBase ? 1 : -1));
    // Filter before taking the top 5, so borrowers in flight or backing off don't crowd out the rest.
    const now = this.clock();
    const ready = under.filter((u) => !this.pending.has(u.user) && now >= (this.retryAt.get(u.user) ?? 0));
    // Claim all five first (no await in between), then build them in parallel: each build is a
    // round trip to the node, so five in a row would delay the last one by four round trips.
    const batch = ready.slice(0, 5).filter((u) => !this.pending.has(u.user));
    for (const u of batch) this.pending.add(u.user); // a parallel sweep now skips these borrowers
    await Promise.all(
      batch.map(async (u) => {
        const opp = await this.build(getAddress(u.user), u.hf).catch((e) => {
          this.stats.errors++;
          this.o.logger.debug({ user: u.user, err: (e as Error).message.split('\n')[0] }, 'liquidation build failed');
          return null;
        });
        if (!opp) this.pending.delete(u.user);
        // At most one try per user per ~10 blocks; a borrower with no profitable plan (usually dust)
        // is re-priced after a growing back-off, or sooner if their health factor falls further.
        // No plan: 15 s, then 30 s, 1 min ... up to 10 min (positions that stay underwater are
        // mostly dust or bad debt nobody can liquidate at a profit).
        const n = opp ? 0 : (this.noPlan.get(u.user) ?? 0);
        if (opp) this.noPlan.delete(u.user);
        else this.noPlan.set(u.user, n + 1);
        this.retryAt.set(u.user, this.clock() + (opp ? 2_000 : Math.min(600_000, 15_000 * 2 ** n)));
        this.retryHf.set(u.user, u.hf);
        if (opp) this.submit(opp);
      }),
    );
  }

  /** Builds the most profitable liquidation for `user` (top 2 debts x top 2 collaterals by value). Exposed for tests. */
  async build(user: Address, hf: bigint): Promise<LiquidationOpportunity | null> {
    const assets = this.reserveList.filter((a) => this.tok.has(a.toLowerCase()) && this.reserves.has(a.toLowerCase()));
    if (!assets.length) return null;
    const c = this.o.client;
    const [data, prices, eModeId] = await Promise.all([
      c.multicall({ contracts: assets.map((a) => ({ address: this.o.aave.dataProvider, abi: DP_ABI, functionName: 'getUserReserveData', args: [a, user] })), allowFailure: true } as never) as Promise<{ status: string; result?: readonly unknown[] }[]>,
      c.readContract({ address: this.o.aave.oracle, abi: ORACLE_ABI, functionName: 'getAssetsPrices', args: [assets] }) as Promise<readonly bigint[]>,
      c.readContract({ address: this.o.aave.pool, abi: POOL_ABI, functionName: 'getUserEMode', args: [user] }).then(
        (x) => Number(x as bigint),
        () => -1,
      ),
    ]);
    // E-mode (audit M2): price the seized collateral with the category's bonus where Aave does.
    let cat: EModeCategory | undefined;
    if (eModeId < 0) {
      this.stats.eModeSkipped++;
      return null; // can't tell: a wrong bonus would misprice the plan
    }
    if (eModeId > 0) {
      const got = await this.eModeCategory(eModeId);
      if (!got || got.ownPriceSource) {
        this.stats.eModeSkipped++;
        return null;
      }
      cat = got;
      this.stats.eModeBuilt++;
    }
    type Pos = { r: ReserveInfo; price: bigint; coll: bigint; debt: bigint; collEnabled: boolean };
    const pos: Pos[] = [];
    assets.forEach((a, i) => {
      const d = data[i];
      if (d?.status !== 'success') return;
      const v = d.result as readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, number, boolean];
      pos.push({ r: this.reserves.get(a.toLowerCase())!, price: prices[i]!, coll: v[0], debt: v[1] + v[2], collEnabled: v[8] });
    });
    // A zero price means a broken feed: every value below would be wrong. Don't trade on it.
    if (pos.some((p) => p.price <= 0n && (p.debt > 0n || p.coll > 0n))) return null;
    const valueBase = (amt: bigint, p: Pos) => (amt * p.price) / 10n ** BigInt(p.r.decimals);
    const debts = pos.filter((p) => p.debt > 0n).sort((a, b) => (valueBase(b.debt, b) > valueBase(a.debt, a) ? 1 : -1));
    const colls = pos.filter((p) => p.coll > 0n && p.collEnabled).sort((a, b) => (valueBase(b.coll, b) > valueBase(a.coll, a) ? 1 : -1));
    const totalDebtBase = debts.reduce((s, p) => s + valueBase(p.debt, p), 0n);
    let best: LiquidationOpportunity | null = null;
    for (const d of debts.slice(0, 2)) {
      for (const k of colls.slice(0, 2)) {
        if (d.r.asset === k.r.asset) continue;
        if (cat?.bitmap !== undefined && k.r.id === undefined) continue; // can't tell which bonus applies
        const opp = this.price(user, hf, d, k, totalDebtBase, effectiveBonusBps(k.r, cat));
        if (opp && (!best || opp.profitUsd > best.profitUsd)) best = opp;
      }
    }
    return best;
  }

  private price(
    user: Address,
    hf: bigint,
    d: { r: ReserveInfo; price: bigint; debt: bigint },
    k: { r: ReserveInfo; price: bigint; coll: bigint },
    totalDebtBase: bigint,
    bonusBps: number = k.r.bonusBps,
  ): LiquidationOpportunity | null {
    const debtTok = this.tok.get(d.r.asset.toLowerCase())!;
    const usdPerDebt = Number(d.price) / 1e8; // Aave V3 base currency: USD, 8 decimals
    const val = (amt: bigint, price: bigint, decimals: number) => (amt * price) / 10n ** BigInt(decimals);
    const debtBase = val(d.debt, d.price, d.r.decimals);
    const collBase = val(k.coll, k.price, k.r.decimals);
    // Aave's own close factor (LiquidationLogic, v3.3+): the whole reserve debt, unless this
    // collateral and this debt are both >= $2,000 and HF > 0.95; then at most 50% of the user's
    // TOTAL debt (all reserves), converted to this asset.
    let maxDebt = d.debt;
    if (collBase >= MIN_FULL_BASE && debtBase >= MIN_FULL_BASE && hf > (95n * WAD) / 100n) {
      const half = totalDebtBase / 2n;
      if (debtBase > half) maxDebt = (half * 10n ** BigInt(d.r.decimals)) / d.price;
    }
    // Cap by MAX_TRADE_USD and by what the free flash sources can lend.
    let covered = maxDebt;
    const capRaw = BigInt(Math.floor((this.o.cfg.maxTradeUsd / usdPerDebt) * 10 ** d.r.decimals));
    if (capRaw < covered) covered = capRaw;
    const avail = (this.o.flash.maxAvailable(d.r.asset) * 99n) / 100n;
    if (avail < covered) covered = avail;
    if (covered <= 0n) {
      this.stats.noFlash++;
      return null;
    }
    // Collateral for `covered` incl. bonus; limited by what the user holds.
    const bonus = 10_000n + BigInt(bonusBps);
    const collFor = (amt: bigint) => (amt * d.price * bonus * 10n ** BigInt(k.r.decimals)) / (k.price * 10_000n * 10n ** BigInt(d.r.decimals));
    const allColl = collFor(covered) >= k.coll;
    if (allColl) covered = (k.coll * k.price * 10_000n * 10n ** BigInt(d.r.decimals)) / (d.price * bonus * 10n ** BigInt(k.r.decimals));
    // Aave reverts (MustNotLeaveDust) a partial liquidation that leaves under $1,000 of this debt
    // or this collateral. Don't build what can't land.
    if (covered < d.debt && !allColl) {
      const leftDebt = val(d.debt - covered, d.price, d.r.decimals);
      const leftColl = val(k.coll - collFor(covered), k.price, k.r.decimals);
      if (leftDebt < MIN_LEFTOVER_BASE || leftColl < MIN_LEFTOVER_BASE) {
        this.stats.dust++;
        return null;
      }
    }
    // Ask Aave for a hair more than planned: interest accrues between our read and the block, and
    // Aave clamps to what it allows. Without this, a "repay everything" liquidation would leave a
    // few wei of interest behind and revert as dust. The unused part is returned with the flash loan.
    const debtToCover = covered + covered / 10_000n + 1n;
    const gross = collFor(covered);
    const fee = ((gross - (gross * 10_000n) / bonus) * BigInt(k.r.protocolFeeBps)) / 10_000n; // protocol's cut of the bonus
    const received = gross - fee;
    if (received <= 0n) return null;
    const route = this.bestRoute(k.r.asset, d.r.asset, received);
    if (!route) {
      this.stats.noRoute++;
      return null;
    }
    const profitRaw = route.out - covered;
    const profitUsd = (Number(profitRaw) / 10 ** debtTok.decimals) * usdPerDebt;
    if (profitUsd < this.o.cfg.minProfitUsd) {
      this.stats.belowMin++;
      return null;
    }
    const flash = this.o.flash.choose(d.r.asset, debtToCover, route.legs);
    if (!flash) {
      this.stats.noFlash++;
      return null;
    }
    const hops: Hop[] = route.legs.map((l) => ({
      venue: l.pool.meta.venue,
      venueKey: l.pool.meta.venueKey,
      pool: l.pool.meta.address,
      tokenIn: l.tokenIn,
      tokenOut: l.tokenOut,
      minOut: 0n,
      data: l.pool.meta.hopData,
    }));
    const plan: Plan = {
      flashSource: flash.flashSource,
      flashNative: flash.flashNative,
      flashToken: d.r.asset,
      flashAmount: debtToCover,
      minProfit: 1n,
      deadline: BigInt(Math.floor(this.clock() / 1000) + this.o.cfg.deadlineSec),
      hops,
      extra: encodeLiquidation({ collateralAsset: k.r.asset, debtAsset: d.r.asset, user, debtToCover }),
      checks: [],
    };
    return { user, hf: Number(hf) / 1e18, debt: d.r, collateral: k.r, bonusBps, debtToCover, expectedCovered: covered, expectedCollateral: received, legs: route.legs, expectedOut: route.out, profitUsd, plan };
  }

  /** Best collateral -> debt route through tracked, fresh pools: direct, or one hop via any token. */
  bestRoute(from: Address, to: Address, amountIn: bigint): { legs: Leg[]; out: bigint } | null {
    return bestRoute(this.o.pools(), this.o.isFresh, from, to, amountIn);
  }

  private sym(a: Address): string {
    return this.tok.get(a.toLowerCase())?.symbol ?? a.slice(0, 8);
  }

  private submit(o: LiquidationOpportunity): void {
    const block = this.o.head();
    const req: ExecutionRequest = {
      id: `${this.o.chain}:liq:${o.user.slice(2, 10)}:${block ?? 0n}`,
      strategyId: STRATEGY.LIQUIDATION,
      plan: o.plan,
      pickedAt: this.clock(),
      block,
      route: `liquidate ${o.user.slice(0, 10)} (HF ${o.hf.toFixed(4)}): ${this.sym(o.collateral.asset)} -> ${o.legs.map((l) => `[${l.pool.meta.kind}]->${this.sym(l.tokenOut)}`).join(' ')}`,
      amountUsd: undefined,
    };
    this.stats.submitted++;
    this.o.logger.info({ id: req.id, route: req.route, estProfitUsd: Math.round(o.profitUsd * 100) / 100, debtToCover: o.debtToCover }, 'liquidation opportunity');
    const key = o.user.toLowerCase(); // already in `pending` (claimed by sweep)
    this.o.submitter
      .submit(req)
      .then(
        (r) => this.o.logger.info({ id: req.id, status: r.status, reason: r.reason }, 'liquidation result'),
        (e) => this.o.logger.error({ id: req.id, err: (e as Error).message }, 'liquidation submit threw'),
      )
      .finally(() => {
        this.pending.delete(key);
        this.retryAt.set(key, this.clock() + 2_000); // let the next block show the new health factor
      });
  }

  statusFields(): Record<string, unknown> {
    return {
      liquidations: {
        borrowers: this.stats.users,
        withDebt: this.stats.active,
        hot: this.stats.hot,
        liquidatable: this.stats.liquidatable,
        minHf: Number.isFinite(this.stats.lastHfMin) ? Math.round(this.stats.lastHfMin * 1e4) / 1e4 : undefined,
        indexedTo: this.stats.scannedTo,
        checks: this.stats.checks,
        reads: this.stats.reads,
        submitted: this.stats.submitted,
        priceTriggers: this.stats.priceTriggers,
        eMode: { priced: this.stats.eModeBuilt, skipped: this.stats.eModeSkipped },
        skipped: { noRoute: this.stats.noRoute, noFlash: this.stats.noFlash, belowMin: this.stats.belowMin, dust: this.stats.dust },
      },
    };
  }
}

/** Best `from` -> `to` route through tracked, fresh pools: direct, or one hop via any token. */
export function bestRoute(pools: Iterable<Pool>, isFresh: (p: Pool) => boolean, from: Address, to: Address, amountIn: bigint): { legs: Leg[]; out: bigint } | null {
  const f = from.toLowerCase();
  const t = to.toLowerCase();
  const byToken = new Map<string, Pool[]>();
  for (const p of pools) {
    if (!p.state || !isFresh(p)) continue;
    for (const x of [p.meta.token0, p.meta.token1]) {
      const k = x.toLowerCase();
      const arr = byToken.get(k) ?? [];
      arr.push(p);
      byToken.set(k, arr);
    }
  }
  const leg = (p: Pool, tin: string): Leg => {
    const zeroForOne = p.meta.token0.toLowerCase() === tin;
    return { pool: p, zeroForOne, tokenIn: zeroForOne ? p.meta.token0 : p.meta.token1, tokenOut: zeroForOne ? p.meta.token1 : p.meta.token0 };
  };
  const other = (p: Pool, x: string) => (p.meta.token0.toLowerCase() === x ? p.meta.token1 : p.meta.token0).toLowerCase();
  let best: { legs: Leg[]; out: bigint } | null = null;
  for (const p of byToken.get(f) ?? []) {
    const mid = other(p, f);
    const l1 = leg(p, f);
    const o1 = amountOut(p, l1.zeroForOne, amountIn);
    if (o1 === null || o1 <= 0n) continue;
    if (mid === t) {
      if (!best || o1 > best.out) best = { legs: [l1], out: o1 };
      continue;
    }
    for (const q of byToken.get(mid) ?? []) {
      if (q === p || other(q, mid) !== t) continue;
      const l2 = leg(q, mid);
      const o2 = amountOut(q, l2.zeroForOne, o1);
      if (o2 !== null && o2 > 0n && (!best || o2 > best.out)) best = { legs: [l1, l2], out: o2 };
    }
  }
  return best;
}
