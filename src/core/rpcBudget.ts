/**
 * Monthly & daily Compute Unit (CU) budget tracker and primary-node failover state.
 *
 * Designed for Alchemy's 30M CU/month free tier (configurable via RPC_MONTHLY_CU_LIMIT):
 *  - Counts every JSON-RPC call sent to the main (primary) node using Alchemy's method CU table.
 *  - Spreads 95% of the remaining monthly budget evenly across the days left in the UTC month
 *    (inclusive of today), recomputed at 00:00 UTC each day.
 *  - When today's share is used up, `canScanOnMain()` flips to false so price scanning moves to
 *    free public nodes until 00:00 UTC. Critical calls (pre-send simulation & tx broadcast) still
 *    go to the main node and are still counted against the monthly total.
 *  - Tracks consecutive primary-node failures: 2 failures in a row puts the primary in a 60-second
 *    cooldown (routing traffic to public nodes), after which the primary is retried automatically.
 *  - Optionally persists counters to disk (`CB_STATE_DIR/rpc-budget.json`) so Railway restarts
 *    never lose the monthly or daily count.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Standard Alchemy Compute Unit weights per JSON-RPC method. */
export const METHOD_CU_COSTS: Readonly<Record<string, number>> = {
  eth_call: 26,
  eth_estimateGas: 87,
  eth_sendRawTransaction: 250,
  eth_simulateV1: 250,
  eth_getLogs: 75,
  eth_getBlockByNumber: 16,
  eth_getBlockByHash: 16,
  eth_blockNumber: 10,
  eth_getTransactionReceipt: 15,
  eth_getTransactionByHash: 15,
  eth_getTransactionCount: 26,
  eth_getBalance: 19,
  eth_gasPrice: 19,
  eth_maxPriorityFeePerGas: 10,
  eth_feeHistory: 10,
  eth_chainId: 0,
  net_version: 0,
};

export const DEFAULT_METHOD_CU = 26;

export function methodCuCost(method: string): number {
  return METHOD_CU_COSTS[method] ?? DEFAULT_METHOD_CU;
}

/** Number of calendar days in the UTC month containing `ms` (28..31). */
export function daysInUtcMonth(ms: number): number {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
}

/** Days remaining in the UTC month containing `ms`, inclusive of today (1..31). */
export function daysLeftInUtcMonth(ms: number): number {
  const d = new Date(ms);
  return Math.max(1, daysInUtcMonth(ms) - d.getUTCDate() + 1);
}

export function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function utcMonthKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

export interface RpcBudgetOptions {
  /** Monthly CU cap (default 30,000,000 for Alchemy Free tier). */
  monthlyLimitCu?: number;
  /** Fraction of remaining monthly budget spread across remaining days (default 0.95). */
  utilization?: number;
  /** Consecutive primary failures before switching to public fallback (default 2). */
  failoverThreshold?: number;
  /** Cooldown before retrying primary after failover trips (default 60_000 ms). */
  failoverCooldownMs?: number;
  /** Optional JSON file path to persist monthly/daily usage across restarts. */
  stateFile?: string;
  /** Optional clock override for deterministic tests. */
  clock?: () => number;
}

export interface RpcBudgetSnapshot {
  month: string;
  day: string;
  monthlyLimitCu: number;
  utilization: number;
  daysLeftInMonth: number;
  dailyAllowanceCu: number;
  todayUsedCu: number;
  monthUsedCu: number;
  mainCallsToday: number;
  publicCallsToday: number;
  criticalCallsToday: number;
  scanCallsToday: number;
  backgroundCallsToday: number;
  dailyBudgetExhausted: boolean;
  primaryInCooldown: boolean;
  primaryCooldownRemainingMs: number;
  primaryConsecutiveFailures: number;
  primaryFailoversToday: number;
  scanningOnMain: boolean;
}

export type RpcTier = 'critical' | 'scan' | 'background';

interface PersistedBudget {
  month: string;
  day: string;
  monthUsedCu: number;
  monthUsedAtDayStartCu: number;
  todayUsedCu: number;
  mainCallsToday: number;
  publicCallsToday: number;
  criticalCallsToday: number;
  scanCallsToday: number;
  backgroundCallsToday: number;
  primaryFailoversToday: number;
}

export class RpcBudgetTracker {
  readonly monthlyLimitCu: number;
  readonly utilization: number;
  readonly failoverThreshold: number;
  readonly failoverCooldownMs: number;
  private readonly stateFile?: string;
  private readonly clock: () => number;

  private month = '';
  private day = '';
  private monthUsedCu = 0;
  private monthUsedAtDayStartCu = 0;
  private todayUsedCu = 0;
  private mainCallsToday = 0;
  private publicCallsToday = 0;
  private criticalCallsToday = 0;
  private scanCallsToday = 0;
  private backgroundCallsToday = 0;
  private primaryConsecutiveFailures = 0;
  private primaryCooldownUntil = 0;
  private primaryFailoversToday = 0;
  private lastSaveAt = 0;
  private dirty = false;

  constructor(opts: RpcBudgetOptions = {}) {
    this.monthlyLimitCu = opts.monthlyLimitCu ?? 30_000_000;
    this.utilization = opts.utilization ?? 0.95;
    this.failoverThreshold = opts.failoverThreshold ?? 2;
    this.failoverCooldownMs = opts.failoverCooldownMs ?? 60_000;
    this.stateFile = opts.stateFile;
    this.clock = opts.clock ?? Date.now;

    const now = this.clock();
    this.month = utcMonthKey(now);
    this.day = utcDayKey(now);
    this.load();
    this.rollover(now);
  }

  private rollover(now: number): void {
    const m = utcMonthKey(now);
    const d = utcDayKey(now);
    if (m !== this.month) {
      this.month = m;
      this.day = d;
      this.monthUsedCu = 0;
      this.monthUsedAtDayStartCu = 0;
      this.todayUsedCu = 0;
      this.mainCallsToday = 0;
      this.publicCallsToday = 0;
      this.criticalCallsToday = 0;
      this.scanCallsToday = 0;
      this.backgroundCallsToday = 0;
      this.primaryFailoversToday = 0;
      this.dirty = true;
      this.save(true);
      return;
    }
    if (d !== this.day) {
      this.day = d;
      this.monthUsedAtDayStartCu = this.monthUsedCu;
      this.todayUsedCu = 0;
      this.mainCallsToday = 0;
      this.publicCallsToday = 0;
      this.criticalCallsToday = 0;
      this.scanCallsToday = 0;
      this.backgroundCallsToday = 0;
      this.primaryFailoversToday = 0;
      this.dirty = true;
      this.save(true);
    }
  }

  /** Daily CU allowance = 95% of remaining monthly CU at UTC day start divided evenly over remaining days. */
  dailyAllowanceCu(now = this.clock()): number {
    this.rollover(now);
    const remainingMonth = Math.max(0, this.monthlyLimitCu - this.monthUsedAtDayStartCu);
    const daysLeft = daysLeftInUtcMonth(now);
    return Math.floor((remainingMonth * this.utilization) / daysLeft);
  }

  /** Whether the daily share (or monthly 95% ceiling) has been reached. */
  isDailyBudgetExhausted(now = this.clock()): boolean {
    this.rollover(now);
    if (this.monthlyLimitCu <= 0) return false;
    const allowance = this.dailyAllowanceCu(now);
    if (this.todayUsedCu >= allowance) return true;
    const monthlyCeiling = Math.floor(this.monthlyLimitCu * this.utilization);
    return this.monthUsedCu >= monthlyCeiling;
  }

  /** Whether the primary node is currently in its 60-second failure cooldown. */
  isPrimaryInCooldown(now = this.clock()): boolean {
    return now < this.primaryCooldownUntil;
  }

  /** True if price scanning calls should use the main node right now. */
  canScanOnMain(now = this.clock()): boolean {
    return !this.isDailyBudgetExhausted(now) && !this.isPrimaryInCooldown(now);
  }

  /**
   * True if a call for `tier` should attempt the primary (Alchemy) endpoint first.
   *  - `critical`: always true unless primary is in its 60s failure cooldown.
   *  - `scan`: true while daily budget remains and primary is not in cooldown.
   *  - `background`: false (always prefers free public nodes first).
   */
  shouldTryPrimaryFirst(tier: RpcTier, now = this.clock()): boolean {
    this.rollover(now);
    if (tier === 'background') return false;
    if (this.isPrimaryInCooldown(now)) return false;
    if (tier === 'critical') return true;
    return !this.isDailyBudgetExhausted(now);
  }

  /** Record a completed RPC call (either on the primary node or a public fallback node). */
  recordCall(opts: { method: string; target: 'main' | 'public'; tier: RpcTier; cuOverride?: number }): number {
    const now = this.clock();
    this.rollover(now);
    const cu = opts.cuOverride ?? methodCuCost(opts.method);

    if (opts.tier === 'critical') this.criticalCallsToday++;
    else if (opts.tier === 'scan') this.scanCallsToday++;
    else this.backgroundCallsToday++;

    if (opts.target === 'main') {
      this.mainCallsToday++;
      this.todayUsedCu += cu;
      this.monthUsedCu += cu;
      this.dirty = true;
      this.save(false);
      return cu;
    }
    this.publicCallsToday++;
    this.dirty = true;
    this.save(false);
    return 0;
  }

  /** Reset consecutive primary failure count on a successful primary response. */
  recordPrimarySuccess(): void {
    this.primaryConsecutiveFailures = 0;
    if (this.primaryCooldownUntil > 0 && this.clock() >= this.primaryCooldownUntil) {
      this.primaryCooldownUntil = 0;
    }
  }

  /**
   * Record a primary-node failure. Returns true if this failure tripped the 60s cooldown
   * (reached `failoverThreshold` consecutive failures).
   */
  recordPrimaryFailure(): boolean {
    const now = this.clock();
    this.rollover(now);
    this.primaryConsecutiveFailures++;
    if (this.primaryConsecutiveFailures >= this.failoverThreshold) {
      this.primaryCooldownUntil = now + this.failoverCooldownMs;
      this.primaryConsecutiveFailures = 0;
      this.primaryFailoversToday++;
      this.dirty = true;
      this.save(false);
      return true;
    }
    return false;
  }

  snapshot(now = this.clock()): RpcBudgetSnapshot {
    this.rollover(now);
    const dailyAllowanceCu = this.dailyAllowanceCu(now);
    const dailyBudgetExhausted = this.isDailyBudgetExhausted(now);
    const primaryInCooldown = this.isPrimaryInCooldown(now);
    return {
      month: this.month,
      day: this.day,
      monthlyLimitCu: this.monthlyLimitCu,
      utilization: this.utilization,
      daysLeftInMonth: daysLeftInUtcMonth(now),
      dailyAllowanceCu,
      todayUsedCu: this.todayUsedCu,
      monthUsedCu: this.monthUsedCu,
      mainCallsToday: this.mainCallsToday,
      publicCallsToday: this.publicCallsToday,
      criticalCallsToday: this.criticalCallsToday,
      scanCallsToday: this.scanCallsToday,
      backgroundCallsToday: this.backgroundCallsToday,
      dailyBudgetExhausted,
      primaryInCooldown,
      primaryCooldownRemainingMs: primaryInCooldown ? Math.max(0, this.primaryCooldownUntil - now) : 0,
      primaryConsecutiveFailures: this.primaryConsecutiveFailures,
      primaryFailoversToday: this.primaryFailoversToday,
      scanningOnMain: !dailyBudgetExhausted && !primaryInCooldown,
    };
  }

  /**
   * Exact once-a-minute Railway log line:
   *   `node budget: 0.42M of today's 1.90M (month 1.10M of 30M); price scanning on main node`
   * Switches to `public nodes` once the day's share runs out (or during primary cooldown).
   */
  formatLogLine(now = this.clock()): string {
    const s = this.snapshot(now);
    const fmtM = (cu: number) => `${(cu / 1_000_000).toFixed(2)}M`;
    const fmtLimitM = (cu: number) => (cu % 1_000_000 === 0 ? `${cu / 1_000_000}M` : `${(cu / 1_000_000).toFixed(2)}M`);
    const target = s.scanningOnMain ? 'main node' : 'public nodes';
    return `node budget: ${fmtM(s.todayUsedCu)} of today's ${fmtM(s.dailyAllowanceCu)} (month ${fmtM(s.monthUsedCu)} of ${fmtLimitM(s.monthlyLimitCu)}); price scanning on ${target}`;
  }

  /** Force an immediate flush to disk (called on shutdown and minute log ticks). */
  flush(): void {
    this.save(true);
  }

  private load(): void {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<PersistedBudget>;
      if (typeof raw.month === 'string') this.month = raw.month;
      if (typeof raw.day === 'string') this.day = raw.day;
      if (typeof raw.monthUsedCu === 'number' && Number.isFinite(raw.monthUsedCu)) this.monthUsedCu = Math.max(0, raw.monthUsedCu);
      if (typeof raw.monthUsedAtDayStartCu === 'number' && Number.isFinite(raw.monthUsedAtDayStartCu)) {
        this.monthUsedAtDayStartCu = Math.max(0, raw.monthUsedAtDayStartCu);
      } else {
        this.monthUsedAtDayStartCu = Math.max(0, this.monthUsedCu - (typeof raw.todayUsedCu === 'number' ? raw.todayUsedCu : 0));
      }
      if (typeof raw.todayUsedCu === 'number' && Number.isFinite(raw.todayUsedCu)) this.todayUsedCu = Math.max(0, raw.todayUsedCu);
      if (typeof raw.mainCallsToday === 'number') this.mainCallsToday = Math.max(0, raw.mainCallsToday);
      if (typeof raw.publicCallsToday === 'number') this.publicCallsToday = Math.max(0, raw.publicCallsToday);
      if (typeof raw.criticalCallsToday === 'number') this.criticalCallsToday = Math.max(0, raw.criticalCallsToday);
      if (typeof raw.scanCallsToday === 'number') this.scanCallsToday = Math.max(0, raw.scanCallsToday);
      if (typeof raw.backgroundCallsToday === 'number') this.backgroundCallsToday = Math.max(0, raw.backgroundCallsToday);
      if (typeof raw.primaryFailoversToday === 'number') this.primaryFailoversToday = Math.max(0, raw.primaryFailoversToday);
    } catch {
      /* corrupt file: start clean for the current day */
    }
  }

  private save(force: boolean): void {
    if (!this.stateFile || !this.dirty) return;
    const now = this.clock();
    if (!force && now - this.lastSaveAt < 5_000) return;
    this.lastSaveAt = now;
    this.dirty = false;
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true });
      const payload: PersistedBudget = {
        month: this.month,
        day: this.day,
        monthUsedCu: this.monthUsedCu,
        monthUsedAtDayStartCu: this.monthUsedAtDayStartCu,
        todayUsedCu: this.todayUsedCu,
        mainCallsToday: this.mainCallsToday,
        publicCallsToday: this.publicCallsToday,
        criticalCallsToday: this.criticalCallsToday,
        scanCallsToday: this.scanCallsToday,
        backgroundCallsToday: this.backgroundCallsToday,
        primaryFailoversToday: this.primaryFailoversToday,
      };
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      renameSync(tmp, this.stateFile);
    } catch {
      /* non-fatal: keep running in memory */
    }
  }
}
