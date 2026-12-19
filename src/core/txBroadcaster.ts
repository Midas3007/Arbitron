/**
 * Transaction broadcaster: the only path from an opportunity to the chain.
 *
 *   breaker gate -> fresh simulation at `latest` -> sanity ceiling -> L2 + L1 cost -> bid
 *   -> net-profit gate (MIN_PROFIT_USD) -> on-chain minProfit floor = gas cost
 *   -> DRY_RUN? log theoretical PnL and stop
 *   -> nonce lock -> signer daemon -> send (private endpoint or fan-out)
 *   -> track inclusion -> re-simulate + gas-bump replacement, or cancel after the deadline
 *   -> record outcome in the circuit breaker
 *
 * One broadcaster instance per chain. One in-flight tx per chain (see nonceManager.ts).
 */
import {
  decodeEventLog,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import type { ChainConfig, TokenInfo } from '../config/types.js';
import { getToken } from '../config/registry/tokens.js';
import type { Simulator } from '../sim/simulator.js';
import type { Signer } from '../signer/client.js';
import type { Logger } from '../utils/logger.js';
import { sleep } from '../utils/mutex.js';
import { bumpFees, computeBid, type Bid } from './bidding.js';
import { applyBidPolicy, policyActive, type BidPolicy } from './bidPolicy.js';
import type { CircuitBreaker, OutcomeKind } from './circuitBreaker.js';
import { classifyLandedRevert } from './revertCause.js';
import { UNIFIED_EXECUTOR_ABI } from './executorAbi.js';
import { estimateL1Fee } from './gas.js';
import type { NonceManager } from './nonceManager.js';
import { GasTracker } from './gasTracker.js';
import { MAX_PRICE_CHECKS, VENUE, encodeExecute, type Plan, type PriceCheck } from './planCodec.js';
import { nativeWeiToToken, toUsd, tokenToNativeWei, type PriceSource } from './prices.js';
import { sendRawTransaction, sendRawTransactionTiered } from './rpc.js';
import type { RpcBudgetTracker } from './rpcBudget.js';

export interface BroadcasterConfig {
  dryRun: boolean;
  minProfitUsd: number;
  maxProfitShareBps: number;
  maxPriorityFeePerGas: bigint;
  minPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasBufferBps: number;
  deadlineSec: number;
  replaceAfterMs: number;
  maxBumps: number;
  stuckTimeoutMs: number;
  /** Receipt polling interval; defaults to half the block time (min 100 ms). */
  pollMs?: number;
  /** Tip formula; see bidding.ts. Default 'edge-share' (unchanged behaviour). */
  tipMode?: 'edge-share' | 'all-in';
  /** Bid per measured gas (rolling median of real fills) instead of the simulated estimate. Default off. */
  useMeasuredGas?: boolean;
  /** Tip cap when the plan carries no on-chain price check. Default: maxPriorityFeePerGas (no extra cap). */
  uncheckedMaxPriorityFeePerGas?: bigint;
  /** Per-trade tip adjustments (TODO §4); every part off unless set. Priority-fee chains only. */
  bidPolicy?: BidPolicy;
  /**
   * Band for the automatic pre-swap price checks, in price bps (±). 0 disables automatic checks.
   * Wider = fewer trades aborted by unrelated small swaps, but more full-cost reverts when beaten.
   */
  priceCheckToleranceBps?: number;
  /**
   * Zero-RPC-read fast path: skip pre-flight simulation and send on the engine's own exact math,
   * with every input read from memory (no RPC round trip before signing).
   * The on-chain price checks and minProfit floor still guard the trade; a miss costs only gas.
   * Off for the rest of the UTC day once reverted fast trades have cost `maxRevertUsdPerDay`.
   *  - `blockTriggered`: also use fast path on normal block-triggered gaps (not just feed txs).
   *  - `allowUnchecked`: also use fast path on routes containing V4 / V2 / Algebra legs (still
   *    attaches price checks for every V3-like leg on the route; guarded by minProfit + budget).
   */
  feedFastSend?: { maxRevertUsdPerDay: number; blockTriggered?: boolean; allowUnchecked?: boolean };
  /** Reject simulated routes exceeding this gas and briefly quarantine them (blocks malformed V3 tick walks). */
  maxRouteGas?: bigint;
  /** Cooldown (ms) before re-simulating a route that blew past maxRouteGas (default 300_000 ms). */
  badRouteCooldownMs?: number;
}

export interface BroadcasterDeps {
  chain: ChainConfig;
  client: PublicClient;
  /** Optional scan-tier client for uncached price-check reads (shifts to public nodes once daily CU budget is spent). */
  scanClient?: PublicClient;
  /** Optional shared CU budget & failover tracker (enables primary-first sendRawTransaction with 2-failure 60s failover). */
  rpcBudget?: RpcBudgetTracker;
  simulator: Simulator;
  prices: PriceSource;
  breaker: CircuitBreaker;
  executor: Address;
  wallet: Address;
  cfg: BroadcasterConfig;
  logger: Logger;
  /** Required unless dryRun. */
  signer?: Signer;
  nonces?: NonceManager;
  /**
   * Private submission endpoint. On sequencer chains (Base, OP, Arbitrum) there is no public
   * mempool to leak to, so the tx goes to the private endpoint AND every public URL at once;
   * first acceptance wins (field notes §4.1). On public-mempool chains it goes ONLY here.
   */
  privateTxUrl?: string;
  publicTxUrls?: readonly string[];
  /** Returns a reason to halt live trading (kill switch), or null. */
  killSwitch?: () => string | null;
  gasTracker?: GasTracker;
  /**
   * Sequencer-feed tx a route's pools are already priced after (TODO §6): the trade is simulated
   * after it, and its price checks use the pools' state after it. 'conflict': two different ones.
   */
  pendingFor?: (pools: readonly string[]) => { tx: { hash: Hex; from: Address; to: Address | null; data: Hex; value: bigint; gas: bigint; raw?: Hex }; sqrtByPool: Map<string, bigint> } | 'conflict' | undefined;
  /** Race-meter view for the bid policy: is a route's pool contested, what do rivals pay there. */
  bidContext?: (pools: readonly string[], grossUsd: number) => { contested?: boolean; rivalCostPct?: number };
  /** In-memory reads (used on all trades when fresh to avoid redundant RPC round trips). */
  cached?: {
    baseFee(): bigint | undefined;
    blockNumber(): bigint | undefined;
    balance(): bigint | undefined;
    sqrt(pool: string): bigint | undefined;
    l1Fee?(dataHex: Hex): bigint | undefined;
  };
  /** Injectable for tests. */
  send?: (rawTx: Hex) => Promise<Hex>;
  clock?: () => number;
}

export interface ExecutionRequest {
  id: string;
  strategyId: number;
  plan: Plan;
  /** When the engine picked this opportunity (ms); start of the timing breakdown. */
  pickedAt?: number;
  /** Age of the price data at pick time (ms), if the engine knows it. */
  dataAgeMs?: number;
  /** The engine's own profit prediction (flash-token units), compared with the simulation. */
  expectedProfit?: bigint;
  /** Human-readable route, for logs and the trade ledger. */
  route?: string;
  /** Trade size in USD at pick time. */
  amountUsd?: number;
  /** Block whose state the opportunity was priced on. */
  block?: bigint;
  /** The engine's gas estimate for the route (units); used when the fast feed path skips the simulation. */
  expectedGas?: bigint;
}

/** Field notes §4: where the milliseconds go, per trade. */
export interface Timing {
  dataAgeMs?: number;
  pickToSubmitMs?: number;
  assessMs: number;
  signMs?: number;
  sendMs?: number;
  sendToLandedMs?: number;
  pickToLandedMs?: number;
  blockAtSend?: bigint;
  blockLanded?: bigint;
}

export interface Assessment {
  simProfit: bigint;
  gasUsed: bigint;
  baseFee: bigint;
  l1FeeWei: bigint;
  bid: Bid;
  netUsd: number;
  profitUsd: number;
  minProfit: bigint;
  /** Prices used for this assessment (accounting thresholds, not P&L of record). */
  tokenUsd: number;
  nativeUsd: number;
  plan: Plan;
  data: Hex;
  routeKey: string;
  /** True if the final plan carries at least one on-chain price check. */
  checked: boolean;
  /** Sent on the fast feed path: priced from memory, not simulated. */
  fast?: boolean;
  timing: Timing;
}

export type ExecutionOutcome =
  | { status: 'skipped'; reason: string }
  | { status: 'dry-run'; assessment: Assessment }
  | { status: 'send-failed'; reason: string; assessment: Assessment }
  | {
      status: 'included';
      hash: Hex;
      reverted: boolean;
      cancelled: boolean;
      bumps: number;
      gasUsed: bigint;
      costWei: bigint;
      realizedProfit: bigint;
      netUsd: number;
      /** won / lost-race / cancelled / fault (what the circuit breaker counted). */
      outcome?: OutcomeKind;
      assessment: Assessment;
    }
  | { status: 'stuck'; reason: string; assessment: Assessment };

const ZERO = '0x0000000000000000000000000000000000000000';
const SLOT0_ABI = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96)']);
const V3_LIKE = new Set<number>([VENUE.UNIV3, VENUE.PANCAKE_V3, VENUE.SLIPSTREAM]);

/** sqrt(1 ± bps/1e4) band around sqrtP, computed in 1e9 fixed point. */
function sqrtBand(sqrtP: bigint, bps: number): { min: bigint; max: bigint } {
  const lo = BigInt(Math.floor(Math.sqrt(1 - bps / 10_000) * 1e9));
  const hi = BigInt(Math.ceil(Math.sqrt(1 + bps / 10_000) * 1e9));
  return { min: (sqrtP * lo) / 1_000_000_000n, max: (sqrtP * hi) / 1_000_000_000n };
}

const RETRYABLE_SEND = /already known|nonce too low|replacement transaction underpriced|known transaction/i;
const ALREADY_SENT = /already known|known transaction/i;

/** Every endpoint's error message: Promise.any wraps them in an AggregateError whose own message says nothing. */
export function sendErrorMessages(e: unknown): string[] {
  if (e instanceof AggregateError) return e.errors.flatMap(sendErrorMessages);
  return [e instanceof Error ? e.message : String(e)];
}

export class TxBroadcaster {
  readonly stats = { behindFeed: 0, fastSent: 0, fastWon: 0, fastReverted: 0, fastRevertUsdToday: 0, submitted: 0, skipped: 0, dryRun: 0, dryRunNetUsd: 0, included: 0, reverted: 0, realizedNetUsd: 0, gasRejected: 0 };
  private readonly clock: () => number;
  private readonly inFlightPools = new Set<string>();
  /** Exact pool-path key -> expiry timestamp (ms) for routes that exceeded maxRouteGas. */
  private readonly badRoutes = new Map<string, number>();
  private readonly gasTracker: GasTracker;
  private fastDay = '';
  private fastOffLogged = false;

  constructor(private readonly d: BroadcasterDeps) {
    this.clock = d.clock ?? Date.now;
    this.gasTracker = d.gasTracker ?? new GasTracker();
    if (!d.cfg.dryRun && (!d.signer || !d.nonces)) throw new Error('live mode requires a signer and a nonce manager');
  }

  private skip(req: ExecutionRequest, reason: string, extra: Record<string, unknown> = {}): ExecutionOutcome {
    this.stats.skipped++;
    this.d.logger.debug({ id: req.id, reason, ...extra }, 'opportunity skipped');
    return { status: 'skipped', reason };
  }

  async submit(req: ExecutionRequest): Promise<ExecutionOutcome> {
    const { breaker, logger, cfg } = this.d;
    this.stats.submitted++;

    const halt = breaker.haltReason();
    if (halt) return this.skip(req, `circuit breaker: ${halt}`);
    const killed = cfg.dryRun ? null : (this.d.killSwitch?.() ?? null);
    if (killed) return this.skip(req, `kill switch: ${killed}`);
    if (!cfg.dryRun && this.d.nonces!.busy) return this.skip(req, `${this.d.nonces!.maxInFlight} tx(s) already in flight`);
    // Two trades in flight must not touch the same pool: the second was simulated without the
    // first's effect and would revert (or worse, fill at a stale price).
    const pools = req.plan.hops.map((h) => h.pool.toLowerCase()).filter((p) => p !== ZERO);
    if (!cfg.dryRun && pools.some((p) => this.inFlightPools.has(p))) return this.skip(req, 'route shares a pool with a trade in flight');

    const token = getToken(this.d.chain.key, req.plan.flashToken);
    if (!token) return this.skip(req, `flash token ${req.plan.flashToken} not in registry`);

    let a: Assessment | ExecutionOutcome;
    try {
      a = await this.assess(req, token);
    } catch (e) {
      return this.skip(req, `assessment failed: ${(e as Error).message}`);
    }
    if ('status' in a) return a;

    if (cfg.dryRun) {
      this.stats.dryRun++;
      this.stats.dryRunNetUsd += a.netUsd;
      logger.info(
        {
          id: req.id,
          strategyId: req.strategyId,
          token: token.symbol,
          simProfit: a.simProfit,
          profitUsd: a.profitUsd.toFixed(4),
          gasUsed: a.gasUsed,
          l1FeeWei: a.l1FeeWei,
          tip: a.bid.maxPriorityFeePerGas,
          costWei: a.bid.expectedCostWei,
          netUsd: a.netUsd.toFixed(4),
          checked: a.checked,
          timing: a.timing,
          dryRunTotalNetUsd: this.stats.dryRunNetUsd.toFixed(4),
        },
        'DRY_RUN: would execute',
      );
      return { status: 'dry-run', assessment: a };
    }

    // Re-check after the await: another trade on the same pool may have gone out while we were
    // simulating. Nothing below until the pools are claimed awaits, so the check and claim are atomic.
    if (pools.some((p) => this.inFlightPools.has(p))) return this.skip(req, 'route shares a pool with a trade in flight');
    const release = this.d.nonces!.tryAcquireSlot();
    if (!release) return this.skip(req, 'no in-flight slot free');
    for (const p of pools) this.inFlightPools.add(p);
    try {
      if (a.fast) this.stats.fastSent++;
      return await this.sendAndTrack(req, token, a);
    } finally {
      for (const p of pools) this.inFlightPools.delete(p);
      release();
    }
  }

  /** Simulation + costing + bidding. Returns an Assessment or a skip outcome. */
  async assess(req: ExecutionRequest, token: TokenInfo): Promise<Assessment | ExecutionOutcome> {
    const { client, simulator, prices, breaker, chain, cfg } = this.d;
    const t0 = this.clock();
    const nowSec = Math.floor(t0 / 1000);
    const draft: Plan = { ...req.plan, deadline: BigInt(nowSec + cfg.deadlineSec) };
    const draftData = encodeExecute(req.strategyId, draft);
    const routePools = draft.hops.map((h) => h.pool.toLowerCase()).filter((p) => p !== ZERO);
    const routePathKey = draft.hops.map((h) => `${h.venue}:${h.pool.toLowerCase()}`).join('>');
    const quarantinedUntil = this.badRoutes.get(routePathKey);
    if (quarantinedUntil !== undefined) {
      if (t0 < quarantinedUntil) return this.skip(req, 'route quarantined: exceeded gas ceiling');
      this.badRoutes.delete(routePathKey);
    }
    const pend = this.d.pendingFor?.(routePools);
    if (pend === 'conflict') return this.skip(req, 'two different feed transactions pending on this route');
    if (pend) this.stats.behindFeed++;
    if (pend) this.d.logger.debug({ id: req.id, after: pend.tx.hash }, 'pricing after a sequencer-feed transaction');

    const canFast = Boolean(pend || cfg.feedFastSend?.blockTriggered);
    const fast = canFast ? this.fastInputs(req, draft, pend?.sqrtByPool) : undefined;
    const c = this.d.cached;
    const cachedBaseFee = c?.baseFee();
    const cachedBlockNum = c?.blockNumber();
    const cachedBalance = c?.balance();
    const [sim, block, tokenUsd, nativeUsd, balance, autoChecks] = fast
      ? await Promise.all([
          Promise.resolve(fast.sim),
          Promise.resolve(fast.block),
          prices.usd(token.address),
          prices.usd(chain.wrappedNative),
          Promise.resolve(fast.balance),
          Promise.resolve(fast.checks),
        ])
      : await Promise.all([
          simulator.simulate({ from: this.d.wallet, to: this.d.executor, data: draftData, preceding: pend?.tx }),
          cachedBaseFee !== undefined && cachedBlockNum !== undefined
            ? Promise.resolve({ baseFeePerGas: cachedBaseFee, number: cachedBlockNum })
            : client.getBlock({ blockTag: 'latest' }),
          prices.usd(token.address),
          prices.usd(chain.wrappedNative),
          cachedBalance !== undefined ? Promise.resolve(cachedBalance) : client.getBalance({ address: this.d.wallet }),
          req.plan.checks.length > 0
            ? Promise.resolve(req.plan.checks)
            : this.autoPriceChecks(req.plan, this.checkBandBps(req), pend?.sqrtByPool, true),
        ]);
    if (!sim.ok) return this.skip(req, `simulation reverted: ${sim.error}`);
    if (cfg.maxRouteGas !== undefined && cfg.maxRouteGas > 0n && sim.gasUsed > cfg.maxRouteGas) {
      const cd = cfg.badRouteCooldownMs ?? 300_000;
      if (cd > 0) {
        if (this.badRoutes.size > 512) this.badRoutes.clear();
        this.badRoutes.set(routePathKey, t0 + cd);
      }
      this.stats.gasRejected++;
      this.d.logger.warn({ id: req.id, route: req.route, gasUsed: sim.gasUsed, maxRouteGas: cfg.maxRouteGas, cooldownMs: cd }, 'route exceeded gas ceiling; quarantined');
      return this.skip(req, `simulated gas ${sim.gasUsed} > MAX_ROUTE_GAS ${cfg.maxRouteGas}`);
    }
    if (req.expectedProfit !== undefined && req.expectedProfit > 0n) {
      // Engine model vs the real execution. Non-zero drift means the watcher's state was behind
      // the chain (or the math is off): worth seeing, not a reason to skip on its own.
      const driftBps = Number(((sim.profit - req.expectedProfit) * 10_000n) / req.expectedProfit);
      if (driftBps !== 0) this.d.logger.info({ id: req.id, expected: req.expectedProfit, simulated: sim.profit, driftBps }, 'engine model drift');
    }
    if (sim.profit <= 0n) return this.skip(req, 'simulated profit <= 0');

    const insane = breaker.sanityCheck(sim.profit, draft.flashAmount);
    if (insane) {
      this.d.logger.warn({ id: req.id, simProfit: sim.profit, flashAmount: draft.flashAmount }, `sanity ceiling: ${insane}`);
      return this.skip(req, insane);
    }

    const baseFee = block.baseFeePerGas ?? 0n;
    const cachedL1 = c?.l1Fee?.(draftData);
    const l1FeeWei =
      cachedL1 !== undefined
        ? cachedL1
        : await estimateL1Fee(client, chain.l1Fee, {
            chainId: chain.chainId,
            to: this.d.executor,
            data: draftData,
            nonce: 0,
            gas: sim.gasUsed,
            maxFeePerGas: baseFee * 2n,
            maxPriorityFeePerGas: baseFee,
          });

    const routeKey = GasTracker.routeKey(draft.flashSource, draft.hops.map((h) => h.venue));
    const checked = autoChecks.length > 0;
    const gasBurnt = cfg.useMeasuredGas ? this.gasTracker.estimate(routeKey, sim.gasUsed) : sim.gasUsed;

    const profitWei = tokenToNativeWei(sim.profit, token.decimals, tokenUsd, nativeUsd);
    let shareBps = cfg.maxProfitShareBps;
    let maxTip = cfg.maxPriorityFeePerGas;
    if (chain.ordering !== 'fcfs-timeboost' && cfg.bidPolicy && policyActive(cfg.bidPolicy)) {
      const grossUsd = toUsd(sim.profit, token.decimals, tokenUsd);
      const ctx = this.d.bidContext?.(routePools, grossUsd) ?? {};
      const pol = applyBidPolicy({ shareBps, maxTipWei: maxTip }, cfg.bidPolicy, { now: t0, grossUsd, ...ctx });
      if (pol.skip) return this.skip(req, pol.skip);
      if (pol.notes.length) this.d.logger.debug({ id: req.id, policy: pol.notes }, 'bid policy');
      shareBps = pol.shareBps;
      maxTip = pol.maxTipWei;
    }
    const bid = computeBid({
      ordering: chain.ordering,
      profitWei,
      gasUsed: sim.gasUsed,
      baseFee,
      l1FeeWei,
      maxProfitShareBps: shareBps,
      maxPriorityFeePerGas: maxTip,
      minPriorityFeePerGas: cfg.minPriorityFeePerGas,
      maxFeePerGas: cfg.maxFeePerGas,
      gasBufferBps: cfg.gasBufferBps,
      mode: cfg.tipMode ?? 'edge-share',
      gasBurnt,
      uncheckedMaxPriorityFeePerGas: checked ? undefined : cfg.uncheckedMaxPriorityFeePerGas,
    });
    if (bid.maxFeePerGas < baseFee) return this.skip(req, `base fee ${baseFee} above MAX_FEE cap`);

    const profitUsd = toUsd(sim.profit, token.decimals, tokenUsd);
    const netUsd = toUsd(bid.expectedNetWei, 18, nativeUsd);
    if (netUsd < cfg.minProfitUsd) {
      return this.skip(req, `net $${netUsd.toFixed(4)} < MIN_PROFIT_USD $${cfg.minProfitUsd}`, { simProfit: sim.profit, gasUsed: sim.gasUsed });
    }

    // The node refuses a tx unless the wallet covers gasLimit x maxFee (+ L1 fee). If our full bid
    // doesn't fit, bid what the wallet can afford instead of skipping: a smaller tip may still win,
    // a skip never does. Keep 1/8 of the base fee as headroom for the next block's rise.
    if (balance < bid.gasLimit * bid.maxFeePerGas + l1FeeWei) {
      const affordable = balance > l1FeeWei ? (balance - l1FeeWei) / bid.gasLimit : 0n;
      const tipRoom = affordable - baseFee - baseFee / 8n;
      const minTip = cfg.minPriorityFeePerGas ?? 0n;
      if (tipRoom <= 0n || tipRoom < minTip) {
        return this.skip(req, `execution wallet balance ${balance} too low for gas (needs > ${(baseFee + baseFee / 8n + minTip) * bid.gasLimit + l1FeeWei})`);
      }
      bid.maxPriorityFeePerGas = bid.maxPriorityFeePerGas < tipRoom ? bid.maxPriorityFeePerGas : tipRoom;
      bid.maxFeePerGas = affordable;
      this.d.logger.debug({ id: req.id, balance, tip: bid.maxPriorityFeePerGas }, 'bid trimmed to what the gas wallet can afford');
    }

    // On-chain floor: the tx reverts unless the realised profit at least pays for its own gas.
    // The off-chain gate above already demanded net >= MIN_PROFIT_USD at simulation time.
    const costInToken = nativeWeiToToken(bid.expectedCostWei, token.decimals, tokenUsd, nativeUsd) + 1n;
    const minProfit = costInToken > req.plan.minProfit ? costInToken : req.plan.minProfit;
    if (minProfit > sim.profit) return this.skip(req, 'minProfit floor exceeds simulated profit');

    const plan: Plan = { ...draft, minProfit, checks: autoChecks };
    return {
      simProfit: sim.profit,
      gasUsed: sim.gasUsed,
      baseFee,
      l1FeeWei,
      bid,
      netUsd,
      profitUsd,
      minProfit,
      tokenUsd,
      nativeUsd,
      plan,
      data: encodeExecute(req.strategyId, plan),
      routeKey,
      checked,
      fast: fast !== undefined,
      timing: {
        dataAgeMs: req.dataAgeMs,
        pickToSubmitMs: req.pickedAt !== undefined ? t0 - req.pickedAt : undefined,
        assessMs: this.clock() - t0,
        blockAtSend: block.number ?? undefined,
      },
    };
  }

  /**
   * Price-check band for one trade: PRICE_CHECK_TOLERANCE_BPS, narrowed to half the trade's own
   * expected margin (profit / loan) when that is smaller. A wide band let thin-gap trades (Base
   * EURC loops, ~2-5 bps) run the whole route and revert at repayment (~700k gas) instead of at
   * the price check (~50k gas). Floor 0.5 bps, so a tiny tick never aborts by rounding.
   */
  private checkBandBps(req: ExecutionRequest): number {
    const tol = this.d.cfg.priceCheckToleranceBps ?? 0;
    if (tol <= 0 || !req.expectedProfit || req.expectedProfit <= 0n || req.plan.flashAmount <= 0n) return tol;
    const marginBps = Number((req.expectedProfit * 1_000_000n) / req.plan.flashAmount) / 100;
    return Math.max(0.5, Math.min(tol, marginBps / 2));
  }

  /** UTC day key; resets the fast path's revert budget at midnight UTC. */
  private fastBudgetLeft(): boolean {
    const day = new Date(this.clock()).toISOString().slice(0, 10);
    if (day !== this.fastDay) {
      this.fastDay = day;
      this.stats.fastRevertUsdToday = 0;
      this.fastOffLogged = false;
    }
    return this.stats.fastRevertUsdToday < (this.d.cfg.feedFastSend?.maxRevertUsdPerDay ?? 0);
  }

  /**
   * Inputs for a feed trade with no RPC round trip: the engine's own profit and gas, the head's
   * base fee, the last known wallet balance, and price checks from the pools' in-memory prices
   * (after the feed tx). undefined = something is missing or the day's budget is spent: take the
   * normal, simulated path.
   */
  private fastInputs(req: ExecutionRequest, plan: Plan, sqrtAfterFeed?: Map<string, bigint>) {
    const c = this.d.cached;
    const fcfg = this.d.cfg.feedFastSend;
    if (!fcfg || !c || this.d.cfg.dryRun) return undefined;
    if (!req.expectedProfit || req.expectedProfit <= 0n || !req.expectedGas) return undefined;
    // Never fire an unsimulated trade off stale watcher state: fall back to live simulation.
    if (req.dataAgeMs !== undefined && req.dataAgeMs > this.d.chain.maxHeadAgeMs) return undefined;
    if (!this.fastBudgetLeft()) {
      if (!this.fastOffLogged) {
        this.fastOffLogged = true;
        this.d.logger.warn({ spentUsd: this.stats.fastRevertUsdToday.toFixed(4) }, 'fast feed trades off for the rest of the UTC day: revert budget spent');
      }
      return undefined;
    }
    const baseFee = c.baseFee();
    const number = c.blockNumber();
    const balance = c.balance();
    if (baseFee === undefined || number === undefined || balance === undefined) return undefined;
    const bps = this.checkBandBps(req);
    const allV3 = plan.hops.every((h) => V3_LIKE.has(h.venue));
    // By default, require every hop to be V3-like (on-chain slot0 price check). When allowUnchecked
    // is enabled (e.g. low-gas Arbitrum where ~70% of volume goes through V4), allow mixed/V4 routes
    // while still attaching checks for any V3-like legs on the route.
    if (!allV3 && !fcfg.allowUnchecked) return undefined;
    if (allV3 && bps <= 0) return undefined;
    const v3Pools = [...new Set(plan.hops.filter((h) => V3_LIKE.has(h.venue)).map((h) => h.pool))].slice(0, MAX_PRICE_CHECKS);
    if (allV3 && v3Pools.length > MAX_PRICE_CHECKS) return undefined;
    const checks: PriceCheck[] = [];
    if (bps > 0) {
      for (const pool of v3Pools) {
        const sqrtP = sqrtAfterFeed?.get(pool.toLowerCase()) ?? c.sqrt(pool);
        if (sqrtP === undefined) {
          if (allV3) return undefined; // every V3 pool must be checked on strict fast path
          continue;
        }
        const { min, max } = sqrtBand(sqrtP, bps);
        checks.push({ pool, minSqrtPriceX96: min, maxSqrtPriceX96: max });
      }
    }
    const routeKey = GasTracker.routeKey(plan.flashSource, plan.hops.map((h) => h.venue));
    // Unsimulated: pad the gas by half. It only raises the profit floor and the gas limit.
    const gasUsed = (this.gasTracker.estimate(routeKey, req.expectedGas) * 3n) / 2n;
    return {
      sim: { ok: true as const, profit: req.expectedProfit, gasUsed },
      block: { baseFeePerGas: baseFee, number },
      balance,
      checks: checks as readonly PriceCheck[],
    };
  }

  /**
   * Builds pre-swap price checks for V3-style pools on the route.
   *
   * On the simulated path (`preferLive = true`), reads live `slot0()` from `this.d.client` (the
   * same head-fresh node running simulation) in a single batched Multicall3 call IN PARALLEL with
   * simulation — zero added latency, and never attaches stale in-memory watcher prices (which can
   * lag 6–30 blocks when a public WS drops swap logs and cause self-inflicted GapGone reverts).
   * Pending feed-tx predictions (`sqrtAfterFeed`) are still honored because simulation also runs
   * right after `pend.tx`.
   */
  private async autoPriceChecks(
    plan: Plan,
    bps: number,
    sqrtAfterFeed?: Map<string, bigint>,
    preferLive = false,
  ): Promise<readonly PriceCheck[]> {
    if (bps <= 0) return [];
    const pools = [...new Set(plan.hops.filter((h) => V3_LIKE.has(h.venue)).map((h) => h.pool))].slice(0, MAX_PRICE_CHECKS);
    const out: PriceCheck[] = [];
    const toRead: Address[] = [];
    for (const pool of pools) {
      const feedSqrt = sqrtAfterFeed?.get(pool.toLowerCase());
      if (feedSqrt !== undefined) {
        const { min, max } = sqrtBand(feedSqrt, bps);
        out.push({ pool, minSqrtPriceX96: min, maxSqrtPriceX96: max });
        continue;
      }
      if (!preferLive) {
        const cachedSqrt = this.d.cached?.sqrt(pool);
        if (cachedSqrt !== undefined) {
          const { min, max } = sqrtBand(cachedSqrt, bps);
          out.push({ pool, minSqrtPriceX96: min, maxSqrtPriceX96: max });
          continue;
        }
      }
      toRead.push(pool);
    }
    if (toRead.length === 0) return out;

    // On simulated trades, read from `this.d.client` (head-fresh Alchemy/primary), not a lagging public scanClient.
    const readClient = preferLive ? this.d.client : (this.d.scanClient ?? this.d.client);
    if (toRead.length > 1 && typeof readClient.multicall === 'function') {
      try {
        const res = (await readClient.multicall({
          contracts: toRead.map((pool) => ({ address: pool, abi: SLOT0_ABI, functionName: 'slot0' })),
          allowFailure: true,
        } as never)) as { status: string; result?: bigint }[];
        res.forEach((r, i) => {
          if (r.status === 'success' && typeof r.result === 'bigint' && r.result > 0n) {
            const { min, max } = sqrtBand(r.result, bps);
            out.push({ pool: toRead[i]!, minSqrtPriceX96: min, maxSqrtPriceX96: max });
          }
        });
        return out;
      } catch {
        /* fall through to individual reads below */
      }
    }

    await Promise.all(
      toRead.map(async (pool) => {
        try {
          const sqrtP = await readClient.readContract({ address: pool, abi: SLOT0_ABI, functionName: 'slot0' });
          const { min, max } = sqrtBand(sqrtP, bps);
          out.push({ pool, minSqrtPriceX96: min, maxSqrtPriceX96: max });
        } catch {
          /* omit check rather than attaching a stale cached price that would self-revert */
        }
      }),
    );
    return out;
  }

  private async broadcast(rawTx: Hex): Promise<Hex> {
    if (this.d.send) return this.d.send(rawTx);
    const publicUrls = this.d.publicTxUrls ?? [];
    const sequencer = this.d.chain.ordering !== 'public-mempool';
    const rawUrls = this.d.privateTxUrl ? (sequencer ? [this.d.privateTxUrl, ...publicUrls] : [this.d.privateTxUrl]) : publicUrls;
    const urls = [...new Set(rawUrls.filter(Boolean))];
    if (urls.length === 0) throw new Error('no submission endpoint configured');
    // On sequencer chains (Arbitrum, Base, OP) there is no public mempool to leak to:
    // race every configured endpoint + official sequencer in parallel so the fastest node wins.
    if (sequencer) {
      const budget = this.d.rpcBudget;
      const primaryUrl = publicUrls[0];
      const skipPrimary = Boolean(budget && primaryUrl && urls.length > 1 && budget.isPrimaryInCooldown());
      const raceUrls = skipPrimary ? urls.filter((u) => u !== primaryUrl) : urls;
      const hash = await Promise.any(raceUrls.map((u) => sendRawTransaction(u, rawTx)));
      budget?.recordCall({
        method: 'eth_sendRawTransaction',
        target: !skipPrimary && primaryUrl ? 'main' : 'public',
        tier: 'critical',
      });
      return hash;
    }
    if (this.d.rpcBudget && !this.d.privateTxUrl && urls.length > 1) {
      return sendRawTransactionTiered({
        primaryUrl: urls[0]!,
        publicUrls: urls.slice(1),
        rawTx,
        budget: this.d.rpcBudget,
        logger: this.d.logger,
      });
    }
    return Promise.any(urls.map((u) => sendRawTransaction(u, rawTx)));
  }

  private async sendAndTrack(
    req: ExecutionRequest,
    token: TokenInfo,
    a: Assessment,
  ): Promise<ExecutionOutcome> {
    const { signer, logger, cfg, chain } = this.d;
    const caps = { maxFeePerGas: cfg.maxFeePerGas, maxPriorityFeePerGas: cfg.maxPriorityFeePerGas };
    let nonce = -1;
    let log = logger.child({ id: req.id });

    const signExecute = (fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) =>
      signer!.sign(
        { chainId: chain.chainId, to: this.d.executor, data: a.data, nonce, gas: a.bid.gasLimit, ...fees },
        { kind: 'execute', flashToken: { symbol: token.symbol, decimals: token.decimals }, expectedProfit: a.simProfit, opportunityId: req.id },
      );

    // --- initial send: under the nonce lock, so we know the nonce was consumed before the next trade ---
    let fees = { maxFeePerGas: a.bid.maxFeePerGas, maxPriorityFeePerGas: a.bid.maxPriorityFeePerGas };
    const hashes: Hex[] = [];
    const failure = await this.d.nonces!.withNonce(async (n) => {
      nonce = n;
      log = logger.child({ id: req.id, nonce });
      let signedHash: Hex | undefined;
      try {
        const ts = this.clock();
        const signed = await signExecute(fees);
        signedHash = signed.hash;
        const tSigned = this.clock();
        await this.broadcast(signed.rawTx);
        a.timing.signMs = tSigned - ts;
        a.timing.sendMs = this.clock() - tSigned;
        hashes.push(signed.hash);
        log.info({ hash: signed.hash, tip: fees.maxPriorityFeePerGas, maxFee: fees.maxFeePerGas, netUsd: a.netUsd.toFixed(4) }, 'tx sent');
        return { consumed: true, value: null };
      } catch (e) {
        const msgs = sendErrorMessages(e);
        const msg = msgs.join('; ');
        if (signedHash && msgs.some((m) => ALREADY_SENT.test(m))) {
          // A node already holds this exact tx: it was sent, so the nonce is used. Track it.
          hashes.push(signedHash);
          log.info({ hash: signedHash, err: msg }, 'tx sent (node already had it)');
          return { consumed: true, value: null };
        }
        // After signing, a timeout or dropped connection may still have delivered the tx. Re-read
        // the nonce from the node rather than risk reusing it.
        if (signedHash || msgs.some((m) => /nonce too low/i.test(m))) this.d.nonces!.invalidate();
        log.warn({ err: msg }, 'send failed');
        return { consumed: false, value: msg };
      }
    });
    if (failure !== null) return { status: 'send-failed', reason: failure, assessment: a };

    // --- track, bump, cancel ---
    const started = this.clock();
    const pickedAt = req.pickedAt;
    const deadlineMs = Number(a.plan.deadline) * 1000;
    const pollMs = cfg.pollMs ?? Math.max(100, Math.floor(chain.blockTimeMs / 2));
    let lastSend = started;
    let bumps = 0;
    let cancelled = false;
    let cancelBumps = 0;

    for (;;) {
      const receipt = await this.findReceipt(hashes);
      if (receipt) {
        const landed = this.clock();
        a.timing.sendToLandedMs = landed - started;
        if (pickedAt !== undefined) a.timing.pickToLandedMs = landed - pickedAt;
        a.timing.blockLanded = receipt.blockNumber;
        return await this.settle(a, token, receipt, bumps, log);
      }

      const now = this.clock();
      if (now - started > cfg.stuckTimeoutMs) {
        const reason = `nonce ${nonce} not cleared after ${cfg.stuckTimeoutMs} ms`;
        this.d.breaker.trip(`stuck nonce on ${chain.key}: ${reason}`);
        this.d.nonces!.invalidate();
        log.error({ hashes }, reason);
        return { status: 'stuck', reason, assessment: a };
      }

      if (now - lastSend >= cfg.replaceAfterMs) {
        const pastDeadline = now >= deadlineMs;
        const next = bumpFees(fees, caps);
        try {
          if (!cancelled && (pastDeadline || bumps >= cfg.maxBumps || !next || !(await this.stillProfitable(a)))) {
            // Burn the nonce with a 0-value self-transfer so later txs aren't blocked behind it.
            const cancelFees = next ?? fees;
            const signed = await signer!.sign(
              { chainId: chain.chainId, to: this.d.wallet, data: '0x', nonce, gas: await this.cancelGas(), ...cancelFees },
              { kind: 'cancel', opportunityId: req.id },
            );
            await this.broadcast(signed.rawTx).catch((e: unknown) => {
              if (!sendErrorMessages(e).some((m) => RETRYABLE_SEND.test(m))) throw e;
            });
            hashes.push(signed.hash);
            fees = cancelFees;
            cancelled = true;
            log.warn({ hash: signed.hash, pastDeadline, bumps }, 'cancel sent');
          } else if (cancelled && next && cancelBumps < cfg.maxBumps) {
            // The cancel itself is stuck: re-send it with a higher fee (within the fee caps). It is
            // a 21k-gas self-transfer, so each bump costs cents and frees the wallet sooner.
            const signed = await signer!.sign(
              { chainId: chain.chainId, to: this.d.wallet, data: '0x', nonce, gas: await this.cancelGas(), ...next },
              { kind: 'cancel', opportunityId: req.id },
            );
            await this.broadcast(signed.rawTx).catch((e: unknown) => {
              if (!sendErrorMessages(e).some((m) => RETRYABLE_SEND.test(m))) throw e;
            });
            hashes.push(signed.hash);
            fees = next;
            cancelBumps++;
            log.warn({ hash: signed.hash, cancelBumps, tip: next.maxPriorityFeePerGas }, 'cancel re-sent with a higher fee');
          } else if (!cancelled && next) {
            const signed = await signExecute(next);
            await this.broadcast(signed.rawTx).catch((e: unknown) => {
              if (!sendErrorMessages(e).some((m) => RETRYABLE_SEND.test(m))) throw e;
            });
            hashes.push(signed.hash);
            fees = next;
            bumps++;
            log.info({ hash: signed.hash, bump: bumps, tip: next.maxPriorityFeePerGas, maxFee: next.maxFeePerGas }, 'replacement sent');
          }
        } catch (e) {
          log.warn({ err: (e as Error).message }, 'replacement/cancel failed; still tracking');
        }
        lastSend = this.clock();
      }
      await sleep(pollMs);
    }
  }

  private async stillProfitable(a: Assessment): Promise<boolean> {
    const sim = await this.d.simulator.simulate({ from: this.d.wallet, to: this.d.executor, data: a.data });
    return sim.ok && sim.profit >= a.minProfit;
  }

  private async cancelGas(): Promise<bigint> {
    if (this.d.chain.l1Fee.kind !== 'arbitrum') return 21_000n;
    // Arbitrum folds L1 calldata cost into gas; estimate and keep under the signer's 100k cancel cap.
    const est = await this.d.client.estimateGas({ account: this.d.wallet, to: this.d.wallet, value: 0n });
    const g = (est * 3n) / 2n;
    return g > 100_000n ? 100_000n : g;
  }

  private async findReceipt(hashes: readonly Hex[]): Promise<TransactionReceipt | null> {
    const results = await Promise.all(
      hashes.map((hash) => this.d.client.getTransactionReceipt({ hash }).catch(() => null)),
    );
    return results.find((r) => r !== null) ?? null;
  }

  private async settle(
    a: Assessment,
    token: TokenInfo,
    receipt: TransactionReceipt,
    bumps: number,
    log: Logger,
  ): Promise<ExecutionOutcome> {
    const isCancel = receipt.to?.toLowerCase() === this.d.wallet.toLowerCase();
    const reverted = receipt.status !== 'success';
    const l1Fee = (receipt as TransactionReceipt & { l1Fee?: bigint | null }).l1Fee ?? 0n;
    const costWei = receipt.gasUsed * receipt.effectiveGasPrice + l1Fee;

    let realizedProfit = 0n;
    if (!reverted && !isCancel) {
      for (const l of receipt.logs) {
        if (l.address.toLowerCase() !== this.d.executor.toLowerCase()) continue;
        try {
          const ev = decodeEventLog({ abi: UNIFIED_EXECUTOR_ABI, data: l.data, topics: l.topics });
          if (ev.eventName === 'Executed') realizedProfit = (ev.args as { profit: bigint }).profit;
        } catch {
          /* other executor events */
        }
      }
    }

    const profitUsd = toUsd(realizedProfit, token.decimals, a.tokenUsd);
    const gasCostUsd = toUsd(costWei, 18, a.nativeUsd);
    const netUsd = profitUsd - gasCostUsd;

    let kind: OutcomeKind = 'won';
    let revertWhy: string | undefined;
    if (isCancel) kind = 'cancelled';
    else if (reverted) {
      const rawL1Gas = (receipt as TransactionReceipt & { gasUsedForL1?: bigint | string | null }).gasUsedForL1;
      const gasUsedForL1 = typeof rawL1Gas === 'bigint' ? rawL1Gas : typeof rawL1Gas === 'string' ? BigInt(rawL1Gas) : undefined;
      const c = await classifyLandedRevert({
        client: this.d.client,
        wallet: this.d.wallet,
        executor: this.d.executor,
        data: a.data,
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed,
        gasUsedForL1,
        gasIncludesL1: this.d.chain.l1Fee.kind === 'arbitrum',
      });
      kind = c.kind;
      revertWhy = c.why;
    }
    this.d.breaker.record({ kind, gasCostUsd, profitUsd });
    if (a.fast && !isCancel) {
      if (reverted) {
        this.fastBudgetLeft(); // roll the day over first
        this.stats.fastReverted++;
        this.stats.fastRevertUsdToday += gasCostUsd;
      } else this.stats.fastWon++;
    }
    if (!reverted && !isCancel) this.gasTracker.record(a.routeKey, receipt.gasUsed);
    this.stats.included++;
    if (reverted) this.stats.reverted++;
    this.stats.realizedNetUsd += netUsd;

    const fields = {
      hash: receipt.transactionHash,
      block: receipt.blockNumber,
      reverted,
      cancelled: isCancel,
      bumps,
      gasUsed: receipt.gasUsed,
      costWei,
      realizedProfit,
      netUsd: netUsd.toFixed(4),
      outcome: kind,
      revertWhy,
      checked: a.checked,
      timing: a.timing,
    };
    if (reverted || isCancel) log.warn(fields, 'tx included without profit');
    else log.info(fields, 'tx included: profit realised');

    return {
      status: 'included',
      hash: receipt.transactionHash,
      reverted,
      cancelled: isCancel,
      bumps,
      gasUsed: receipt.gasUsed,
      costWei,
      realizedProfit,
      netUsd,
      outcome: kind,
      assessment: a,
    };
  }
}
