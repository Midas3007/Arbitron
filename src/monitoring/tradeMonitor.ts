/**
 * Wraps the broadcaster: every try passes through here on its way out, so this is where tries are
 * counted by how they ended, trades are written to the ledger, and the day's totals and timing
 * medians for the status line and the daily summary are kept (field notes §4, §6).
 *
 * Nothing here is on the hot path: the trade is already decided and sent when record() runs, and
 * the extra RPC reads (receipt, block base fee, revert replay) happen after it lands.
 */
import { decodeErrorResult, formatGwei, type Address, type Hex, type PublicClient } from 'viem';
import type { ExecutionOutcome, ExecutionRequest } from '../core/txBroadcaster.js';
import type { Submitter } from '../engine/engine.js';
import { UNIFIED_EXECUTOR_ABI } from '../core/executorAbi.js';
import type { Logger } from '../utils/logger.js';
import type { LedgerRow, TradeLedger } from './ledger.js';
import { classifyEnd, classifyRevert, type EndReason } from './reasons.js';
import { Rolling } from './rolling.js';

const STRATEGY_NAME = ['cross-dex', 'triangular', 'liquidation', 'erc4626'];

export interface DayTotals {
  day: string;
  tries: number;
  ended: Partial<Record<EndReason, number>>;
  sent: number;
  wins: number;
  reverts: { 'beaten-at-check': number; 'reverted-after-swap': number; cancelled: number };
  stuck: number;
  sendFailed: number;
  grossUsd: number;
  costUsd: number;
  tipUsd: number;
  netUsd: number;
  /** Every "would execute" (dry run). One gap that nobody takes repeats on every block. */
  dryRuns: number;
  dryRunNetUsd: number;
  /** Dry runs grouped into separate opportunities: same route, no gap over DRY_GROUP_MS. */
  dryOpps: number;
  /** Sum over opportunities of each one's best simulated net: the honest dry-run figure. */
  dryOppNetUsd: number;
  dryByRoute: Record<string, DryRoute>;
  bestWinUsd: number;
  byRoute: Record<string, { wins: number; netUsd: number }>;
}

export interface DryRoute {
  opps: number;
  netUsd: number;
  bestUsd: number;
  bestAt: number;
  bestSizeUsd?: number;
}

/** Repeats of one route closer together than this count as the same opportunity. */
export const DRY_GROUP_MS = 60_000;

/** One line of /last: a would-execute or a sent trade. */
export interface RecentTry {
  at: number;
  status: string;
  route: string;
  sizeUsd?: number;
  netUsd: number;
  tx?: string;
  revert?: string;
}

const emptyDay = (day: string): DayTotals => ({
  day,
  tries: 0,
  ended: {},
  sent: 0,
  wins: 0,
  reverts: { 'beaten-at-check': 0, 'reverted-after-swap': 0, cancelled: 0 },
  stuck: 0,
  sendFailed: 0,
  grossUsd: 0,
  costUsd: 0,
  tipUsd: 0,
  netUsd: 0,
  dryRuns: 0,
  dryRunNetUsd: 0,
  dryOpps: 0,
  dryOppNetUsd: 0,
  dryByRoute: {},
  bestWinUsd: 0,
  byRoute: {},
});

export interface TradeMonitorOptions {
  chain: string;
  inner: Submitter & { submit(req: ExecutionRequest): Promise<ExecutionOutcome | { status: string; reason?: string }> };
  client: PublicClient;
  executor?: Address;
  wallet?: Address;
  ledger?: TradeLedger;
  logger: Logger;
  /** Median head lag (ms) from the watcher, written into each ledger row. */
  headLagMs?: () => number | undefined;
  /** Called with the finished day's totals when the UTC day rolls over. */
  onDayEnd?: (d: DayTotals) => void;
  /** Called for every included trade (alerts can use it). */
  onTrade?: (row: LedgerRow) => void;
  /** Called right after a winning fill with the route's pool addresses and block number. */
  onWin?: (pools: readonly string[], block?: bigint) => void;
  clock?: () => number;
}

export interface Attempt {
  block?: bigint;
  pools: string[];
  status: string;
  /** Skip bucket, or revert class for an included-but-reverted trade. */
  detail?: string;
  at: number;
}

export class TradeMonitor implements Submitter {
  today: DayTotals;
  /** Recent tries (newest last), for the race meter's missed-gap reasons. */
  private readonly attempts: Attempt[] = [];
  lastEnd?: { reason: EndReason; text: string; at: number };
  /** Newest last: recent would-executes and sent trades, for the Telegram /last command. */
  readonly recent: RecentTry[] = [];
  /** Open dry-run opportunity per route: when it was last seen and its best net so far. */
  private readonly dryOpen = new Map<string, { lastAt: number; best: number }>();
  readonly timing = {
    dataAgeMs: new Rolling(),
    pickToSubmitMs: new Rolling(),
    assessMs: new Rolling(),
    signMs: new Rolling(),
    sendToLandedMs: new Rolling(),
    pickToLandedMs: new Rolling(),
    blocksToLand: new Rolling(),
  };
  private readonly clock: () => number;

  constructor(private readonly o: TradeMonitorOptions) {
    this.clock = o.clock ?? Date.now;
    this.today = emptyDay(this.dayOf(this.clock()));
  }

  /**
   * Re-reads today's trades for this chain from the ledger after a restart, so /today and the
   * daily summary count the whole UTC day. Only what the ledger holds comes back: sent trades and
   * dry runs, not the "tries not sent" counts. Returns the number of rows restored.
   */
  async restoreFromLedger(): Promise<number> {
    if (!this.o.ledger) return 0;
    const rows = (await this.o.ledger.readDay(new Date(this.clock()))).filter((r) => r.chain === this.o.chain && r.time?.slice(0, 10) === this.today.day);
    const t = this.today;
    const num = (v: string | undefined) => (v === undefined || v === '' ? 0 : Number(v) || 0);
    for (const r of rows) {
      if (r.status === 'included') {
        t.sent++;
        const gross = num(r.grossUsd);
        const net = num(r.netUsd);
        t.grossUsd += gross;
        t.costUsd += gross - net;
        t.tipUsd += num(r.tipUsd);
        t.netUsd += net;
        const rc = r.revert as keyof DayTotals['reverts'] | '';
        if (rc && rc in t.reverts) t.reverts[rc]++;
        else {
          t.wins++;
          if (net > t.bestWinUsd) t.bestWinUsd = net;
        }
      } else if (r.status === 'stuck') t.stuck++;
      else if (r.status === 'send-failed') t.sendFailed++;
      else if (r.status === 'dry-run') {
        t.dryRuns++;
        t.dryRunNetUsd += num(r.netUsd);
      } else continue;
      t.tries++;
      if (r.status === 'included' || r.status === 'dry-run') {
        this.recent.push({ at: Date.parse(r.time!), status: r.status, route: r.route ?? '', sizeUsd: r.amountUsd ? num(r.amountUsd) : undefined, netUsd: num(r.netUsd), tx: r.tx || undefined, revert: r.revert || undefined });
        if (this.recent.length > 20) this.recent.shift();
      }
    }
    return rows.length;
  }

  private dayOf(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
  }

  /** Rolls the day over if the UTC date changed; returns the finished day, if any. */
  rollover(): DayTotals | undefined {
    const d = this.dayOf(this.clock());
    if (d === this.today.day) return undefined;
    const done = this.today;
    this.today = emptyDay(d);
    this.dryOpen.clear();
    this.o.onDayEnd?.(done);
    return done;
  }

  async submit(req: ExecutionRequest): Promise<ExecutionOutcome | { status: string; reason?: string }> {
    const out = await this.o.inner.submit(req);
    try {
      await this.record(req, out as ExecutionOutcome);
    } catch (e) {
      this.o.logger.warn({ err: (e as Error).message }, 'trade monitor failed to record');
    }
    return out;
  }

  private route(req: ExecutionRequest): string {
    return `${STRATEGY_NAME[req.strategyId] ?? req.strategyId}:${req.plan.hops.map((h) => h.venue).join('-')}`;
  }

  /** The most relevant recent try through any of `pools` priced on a block in [from, to]. */
  attempt(pools: readonly string[], from: bigint, to: bigint): Attempt | undefined {
    const want = new Set(pools.map((p) => p.toLowerCase()));
    const rank = (a: Attempt) => (a.status === 'included' ? 3 : a.status === 'skipped' ? 1 : 2);
    let best: Attempt | undefined;
    for (const a of this.attempts) {
      if (a.block === undefined || a.block < from || a.block > to) continue;
      if (!a.pools.some((p) => want.has(p))) continue;
      if (!best || rank(a) >= rank(best)) best = a;
    }
    return best;
  }

  private remember(req: ExecutionRequest, status: string, detail?: string): void {
    this.attempts.push({ block: req.block, pools: req.plan.hops.map((h) => h.pool.toLowerCase()), status, detail, at: this.clock() });
    if (this.attempts.length > 500) this.attempts.shift();
  }

  async record(req: ExecutionRequest, out: ExecutionOutcome): Promise<void> {
    this.rollover();
    const t = this.today;
    t.tries++;
    if (out.status === 'skipped') {
      const r = classifyEnd(out.reason);
      this.remember(req, 'skipped', r);
      t.ended[r] = (t.ended[r] ?? 0) + 1;
      this.lastEnd = { reason: r, text: out.reason, at: this.clock() };
      return;
    }

    const a = out.assessment;
    for (const k of Object.keys(this.timing) as (keyof typeof this.timing)[]) {
      if (k === 'blocksToLand') continue;
      this.timing[k].push(a.timing[k as keyof typeof a.timing] as number | undefined);
    }
    if (a.timing.blockAtSend !== undefined && a.timing.blockLanded !== undefined) {
      this.timing.blocksToLand.push(Number(a.timing.blockLanded - a.timing.blockAtSend));
    }

    const row: LedgerRow = {
      chain: this.o.chain,
      id: req.id,
      status: out.status,
      strategy: STRATEGY_NAME[req.strategyId] ?? String(req.strategyId),
      route: req.route ?? this.route(req),
      flashSource: req.plan.flashSource,
      flashToken: req.plan.flashToken,
      amountUsd: req.amountUsd,
      checked: a.checked,
      predictedNetUsd: a.netUsd,
      dataAgeMs: a.timing.dataAgeMs,
      pickToSubmitMs: a.timing.pickToSubmitMs,
      assessMs: a.timing.assessMs,
      signMs: a.timing.signMs,
      sendToLandedMs: a.timing.sendToLandedMs,
      pickToLandedMs: a.timing.pickToLandedMs,
      blockAtSend: a.timing.blockAtSend,
      blockLanded: a.timing.blockLanded,
      headLagMs: this.o.headLagMs?.(),
      tipGwei: formatGwei(a.bid.maxPriorityFeePerGas),
    };

    this.remember(req, out.status, out.status === 'included' && (out.reverted || out.cancelled) ? classifyRevert(out.gasUsed, out.cancelled) : undefined);
    if (out.status === 'dry-run') {
      t.dryRuns++;
      t.dryRunNetUsd += a.netUsd;
      this.dryOpportunity(row.route as string, a.netUsd, req.amountUsd);
      Object.assign(row, { grossUsd: a.profitUsd, netUsd: a.netUsd, gasUsed: a.gasUsed });
    } else if (out.status === 'send-failed' || out.status === 'stuck') {
      if (out.status === 'stuck') t.stuck++;
      else t.sendFailed++;
      Object.assign(row, { reason: out.reason });
    } else if (out.status === 'included') {
      t.sent++;
      Object.assign(row, await this.split(out, a.nativeUsd));
      const gross = (row.grossUsd as number) ?? 0;
      const cost = gross - out.netUsd;
      t.grossUsd += gross;
      t.costUsd += cost;
      t.tipUsd += (row.tipUsd as number) ?? 0;
      t.netUsd += out.netUsd;
      const rk = this.route(req);
      const br = (t.byRoute[rk] ??= { wins: 0, netUsd: 0 });
      br.netUsd += out.netUsd;
      if (out.reverted || out.cancelled) {
        const rc = classifyRevert(out.gasUsed, out.cancelled);
        t.reverts[rc]++;
        row.revert = rc;
        if (!out.cancelled) row.reason = await this.replayError(a.data, out.hash);
      } else {
        t.wins++;
        br.wins++;
        if (out.netUsd > t.bestWinUsd) t.bestWinUsd = out.netUsd;
        const winPools = req.plan.hops.map((h) => h.pool).filter((p) => p !== '0x0000000000000000000000000000000000000000');
        this.o.onWin?.(winPools, a.timing.blockLanded ?? a.timing.blockAtSend);
      }
      this.o.onTrade?.(row);
    }
    if (out.status === 'dry-run' || out.status === 'included') {
      this.recent.push({ at: this.clock(), status: out.status, route: row.route as string, sizeUsd: req.amountUsd, netUsd: out.status === 'included' ? out.netUsd : a.netUsd, tx: row.tx as string | undefined, revert: row.revert as string | undefined });
      if (this.recent.length > 20) this.recent.shift();
    }
    await this.o.ledger?.record(row, new Date(this.clock()));
  }

  /** Folds one would-execute into today's dry-run opportunities (repeats of one gap count once). */
  private dryOpportunity(route: string, net: number, sizeUsd?: number): void {
    const t = this.today;
    const now = this.clock();
    const r = (t.dryByRoute[route] ??= { opps: 0, netUsd: 0, bestUsd: -Infinity, bestAt: now });
    const open = this.dryOpen.get(route);
    if (open && now - open.lastAt <= DRY_GROUP_MS) {
      open.lastAt = now;
      if (net > open.best) {
        t.dryOppNetUsd += net - open.best;
        r.netUsd += net - open.best;
        open.best = net;
      }
    } else {
      this.dryOpen.set(route, { lastAt: now, best: net });
      t.dryOpps++;
      t.dryOppNetUsd += net;
      r.opps++;
      r.netUsd += net;
    }
    if (net > r.bestUsd) Object.assign(r, { bestUsd: net, bestAt: now, bestSizeUsd: sizeUsd });
  }

  /** Splits an included trade's cost into base gas, tip and L1 fee (USD), from receipt + block. */
  private async split(out: Extract<ExecutionOutcome, { status: 'included' }>, nativeUsd: number): Promise<LedgerRow> {
    const row: LedgerRow = { tx: out.hash, gasUsed: out.gasUsed, netUsd: out.netUsd };
    // gross = realised profit (USD) = net + all-in cost, at the prices the broadcaster used
    const grossUsd = out.netUsd + (Number(out.costWei) / 1e18) * nativeUsd;
    row.grossUsd = grossUsd;
    row.costPctGross = grossUsd > 0 ? ((Number(out.costWei) / 1e18) * nativeUsd * 100) / grossUsd : undefined;
    try {
      const rc = await this.o.client.getTransactionReceipt({ hash: out.hash });
      const blk = await this.o.client.getBlock({ blockNumber: rc.blockNumber });
      const base = blk.baseFeePerGas ?? 0n;
      const l1 = (rc as { l1Fee?: bigint | null }).l1Fee ?? 0n;
      const tipPerGas = rc.effectiveGasPrice > base ? rc.effectiveGasPrice - base : 0n;
      row.block = rc.blockNumber;
      row.baseGasUsd = (Number(rc.gasUsed * base) / 1e18) * nativeUsd;
      row.tipUsd = (Number(rc.gasUsed * tipPerGas) / 1e18) * nativeUsd;
      row.l1FeeUsd = (Number(l1) / 1e18) * nativeUsd;
      row.tipGwei = formatGwei(tipPerGas);
    } catch (e) {
      this.o.logger.debug({ err: (e as Error).message }, 'cost split unavailable');
    }
    return row;
  }

  /**
   * Best-effort named error for a reverted trade: replays the call on the landing block's state.
   * That state already includes whoever beat us, so it usually reproduces GapGone / NoProfit.
   */
  private async replayError(data: Hex, hash: Hex): Promise<string | undefined> {
    if (!this.o.executor || !this.o.wallet) return undefined;
    try {
      const rc = await this.o.client.getTransactionReceipt({ hash });
      await this.o.client.call({ account: this.o.wallet, to: this.o.executor, data, blockNumber: rc.blockNumber });
      return 'replay succeeded (reverted for an ordering reason)';
    } catch (e) {
      const raw = findRevertData(e);
      if (!raw) return undefined;
      try {
        return `replay: ${decodeErrorResult({ abi: UNIFIED_EXECUTOR_ABI, data: raw }).errorName}`;
      } catch {
        return `replay: ${raw.slice(0, 10)}`;
      }
    }
  }

  /** Fields for the 30 s status line. */
  statusFields(): Record<string, unknown> {
    const t = this.today;
    const med = (r: Rolling) => {
      const m = r.median();
      return m === undefined ? undefined : Math.round(m);
    };
    return {
      today: {
        tries: t.tries,
        sent: t.sent,
        wins: t.wins,
        netUsd: round(t.netUsd),
        grossUsd: round(t.grossUsd),
        costUsd: round(t.costUsd),
        reverts: t.reverts,
        ended: t.ended,
        dryRuns: t.dryRuns,
        dryRunNetUsd: round(t.dryRunNetUsd),
        dryOpps: t.dryOpps,
        dryOppNetUsd: round(t.dryOppNetUsd),
      },
      lastEnd: this.lastEnd ? `${this.lastEnd.reason}: ${this.lastEnd.text}` : undefined,
      timingMedianMs: {
        dataAge: med(this.timing.dataAgeMs),
        pickToSubmit: med(this.timing.pickToSubmitMs),
        assess: med(this.timing.assessMs),
        sign: med(this.timing.signMs),
        sendToLanded: med(this.timing.sendToLandedMs),
        pickToLanded: med(this.timing.pickToLandedMs),
        blocksToLand: med(this.timing.blocksToLand),
      },
    };
  }
}

function findRevertData(e: unknown): Hex | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur; i++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === 'string' && d.startsWith('0x') && d.length >= 10) return d as Hex;
    if (d && typeof d === 'object' && typeof (d as { data?: unknown }).data === 'string') return (d as { data: Hex }).data;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

const round = (x: number) => Math.round(x * 100) / 100;
