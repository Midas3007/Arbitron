/**
 * Circuit breakers. Any of these halts live trading on the chain:
 *   - fault rate over the last N landed trades > threshold (latches; clears itself once after a
 *     cool-down, a second latch on the same UTC day waits for /resume)
 *   - daily gas spend (USD) > cap                           (resets at 00:00 UTC)
 *   - daily realised PnL < -drawdown cap                    (resets at 00:00 UTC)
 *   - a stuck nonce the broadcaster could not clear         (latches until /resume)
 * Plus a per-opportunity sanity ceiling: a simulated edge above SANITY_MAX_PROFIT_BPS of notional
 * is treated as a poisoned/manipulated pool and refused.
 *
 * What counts as a fault (audit 12 Dec, M1): only a trade that reverted for a reason other than
 * losing the race. A lost race (the price check or profit floor refused because someone else took
 * the gap first) and a deliberate cancel are normal on a competitive chain; they cost gas, which
 * the daily gas and drawdown caps already limit, but they say nothing about the bot being broken.
 * Before this change every lost race and cancel counted as a revert, so a busy hour latched the
 * breaker for good (reset() was never called).
 *
 * State is persisted to a JSON file so a restart doesn't silently reset the daily counters. A file
 * that can't be read starts the chain latched (fail-safe), rather than silently clearing a halt.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export interface BreakerConfig {
  /** Share of faults among the last `revertWindow` trades that latches the breaker. */
  revertRateThreshold: number;
  revertWindow: number;
  dailyGasCapUsd: number;
  dailyDrawdownCapUsd: number;
  sanityMaxProfitBps: number;
  /** Minutes before a fault-rate latch clears itself (once per UTC day). 0 = never by itself. */
  faultCooldownMin?: number;
  /** Consecutive lost races/faults before pausing to stop gas bleed during feed lag. 0/undefined = off. */
  maxConsecutiveLosses?: number;
  /** Minutes before a loss-streak pause clears itself. 0/undefined = manual /resume. */
  lossStreakCooldownMin?: number;
  /** Single-trade net loss USD ceiling that halts immediately. 0/undefined = off. */
  maxSingleTradeLossUsd?: number;
  stateFile?: string;
}

/**
 * How a landed transaction ended.
 *   won       executed and paid
 *   lost-race reverted at the price check / profit floor / price limit: someone was faster
 *   cancelled our own 0-value self-send that replaced a trade no longer worth sending
 *   fault     reverted for any other reason (or a reason we couldn't read): may be a bug
 */
export type OutcomeKind = 'won' | 'lost-race' | 'cancelled' | 'fault';

export interface Outcome {
  kind: OutcomeKind;
  gasCostUsd: number;
  /** Realised profit in USD before gas (0 unless won). */
  profitUsd: number;
}

const STATE_VERSION = 2;
const FAULT_LATCH = 'fault rate';
const STREAK_LATCH = 'consecutive losses';

interface State {
  v: number;
  day: string;
  gasUsd: number;
  pnlUsd: number;
  /** Last N trades that got past the price check: true = fault. Lost races and cancels are not in here. */
  recent: boolean[];
  latched?: string;
  /** When a fault-rate or loss-streak latch was set (ms), so it can clear itself after the cool-down. */
  latchedAt?: number;
  /** Fault-rate latches today; the second one doesn't clear by itself. */
  faultTripsToday?: number;
  /** Consecutive lost-race or fault outcomes (resets on a win). */
  consecutiveLosses?: number;
  /** Today's counts, for /status and the daily summary. */
  lostRaces?: number;
  cancels?: number;
  faults?: number;
}

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

export class CircuitBreaker {
  private state: State;

  constructor(
    private readonly cfg: BreakerConfig,
    private readonly clock: () => number = Date.now,
  ) {
    this.state = this.load() ?? this.fresh();
  }

  private fresh(): State {
    return { v: STATE_VERSION, day: utcDay(this.clock()), gasUsd: 0, pnlUsd: 0, recent: [] };
  }

  private rollDay(): void {
    const today = utcDay(this.clock());
    if (today !== this.state.day) {
      this.state = { ...this.state, day: today, gasUsd: 0, pnlUsd: 0, faultTripsToday: 0, lostRaces: 0, cancels: 0, faults: 0 };
    }
  }

  private coolDown(): void {
    const s = this.state;
    if (!s.latched || s.latchedAt === undefined) return;
    if (s.latched.startsWith(FAULT_LATCH)) {
      const mins = this.cfg.faultCooldownMin ?? 0;
      if (mins <= 0 || (s.faultTripsToday ?? 0) > 1) return; // second latch today: wait for a person
      if (this.clock() - s.latchedAt < mins * 60_000) return;
      s.latched = undefined;
      s.latchedAt = undefined;
      s.recent = [];
      this.save();
    } else if (s.latched.startsWith(STREAK_LATCH)) {
      const mins = this.cfg.lossStreakCooldownMin ?? 0;
      if (mins <= 0 || this.clock() - s.latchedAt < mins * 60_000) return;
      s.latched = undefined;
      s.latchedAt = undefined;
      s.consecutiveLosses = 0;
      this.save();
    }
  }

  /** null if trading is allowed, otherwise the halt reason. */
  haltReason(): string | null {
    this.rollDay();
    this.coolDown();
    const s = this.state;
    if (s.latched) return s.latched;
    if (s.gasUsd > this.cfg.dailyGasCapUsd) return `daily gas spend $${s.gasUsd.toFixed(2)} > cap $${this.cfg.dailyGasCapUsd}`;
    if (s.pnlUsd < -this.cfg.dailyDrawdownCapUsd) return `daily drawdown $${(-s.pnlUsd).toFixed(2)} > cap $${this.cfg.dailyDrawdownCapUsd}`;
    return null;
  }

  /** The latched halt, if any (what /resume can clear; daily caps clear at midnight UTC). */
  latched(): string | undefined {
    this.rollDay();
    this.coolDown();
    return this.state.latched;
  }

  /** Returns a reason if a simulated edge is implausibly large for its notional. */
  sanityCheck(profit: bigint, notional: bigint): string | null {
    if (notional <= 0n) return 'zero notional';
    const bps = (profit * 10_000n) / notional;
    return bps > BigInt(this.cfg.sanityMaxProfitBps) ? `simulated edge ${bps} bps > sanity ceiling ${this.cfg.sanityMaxProfitBps} bps` : null;
  }

  record(o: Outcome): void {
    this.rollDay();
    const s = this.state;
    const tradeNet = o.profitUsd - o.gasCostUsd;
    s.gasUsd += o.gasCostUsd;
    s.pnlUsd += tradeNet;
    if (o.kind === 'won' && tradeNet >= 0) {
      s.consecutiveLosses = 0;
    } else if (o.kind === 'lost-race' || o.kind === 'fault') {
      s.consecutiveLosses = (s.consecutiveLosses ?? 0) + 1;
    }
    if (o.kind === 'lost-race') s.lostRaces = (s.lostRaces ?? 0) + 1;
    else if (o.kind === 'cancelled') s.cancels = (s.cancels ?? 0) + 1;
    else {
      if (o.kind === 'fault') s.faults = (s.faults ?? 0) + 1;
      s.recent.push(o.kind === 'fault');
      while (s.recent.length > this.cfg.revertWindow) s.recent.shift();
      if (!s.latched && s.recent.length >= this.cfg.revertWindow) {
        const rate = s.recent.filter(Boolean).length / s.recent.length;
        if (rate > this.cfg.revertRateThreshold) {
          s.faultTripsToday = (s.faultTripsToday ?? 0) + 1;
          s.latched = `${FAULT_LATCH} ${(rate * 100).toFixed(0)}% over last ${s.recent.length} trades > ${(this.cfg.revertRateThreshold * 100).toFixed(0)}% (not counting lost races)`;
          s.latchedAt = this.clock();
        }
      }
    }
    const maxSingle = this.cfg.maxSingleTradeLossUsd ?? 0;
    if (!s.latched && maxSingle > 0 && tradeNet <= -maxSingle) {
      s.latched = `single trade loss $${(-tradeNet).toFixed(2)} >= cap $${maxSingle.toFixed(2)}`;
      s.latchedAt = undefined;
    }
    const maxStreak = this.cfg.maxConsecutiveLosses ?? 0;
    if (!s.latched && maxStreak > 0 && (s.consecutiveLosses ?? 0) >= maxStreak) {
      const mins = this.cfg.lossStreakCooldownMin ?? 0;
      const tail = mins > 0 ? ` (pausing ${mins}m)` : '';
      s.latched = `${STREAK_LATCH}: ${s.consecutiveLosses} straight${tail}`;
      s.latchedAt = mins > 0 ? this.clock() : undefined;
    }
    this.save();
  }

  trip(reason: string): void {
    this.state.latched = reason;
    this.state.latchedAt = undefined; // manual-only
    this.save();
  }

  /** Operator reset of latched halts (daily caps still apply). Called from Telegram /resume. */
  reset(): void {
    this.state.latched = undefined;
    this.state.latchedAt = undefined;
    this.state.recent = [];
    this.state.consecutiveLosses = 0;
    this.save();
  }

  snapshot(): Readonly<State> {
    this.rollDay();
    return { ...this.state, recent: [...this.state.recent] };
  }

  private load(): State | null {
    const f = this.cfg.stateFile;
    if (!f || !existsSync(f)) return null;
    let raw: Partial<State>;
    try {
      raw = JSON.parse(readFileSync(f, 'utf8')) as Partial<State>;
      if (typeof raw !== 'object' || raw === null || typeof raw.day !== 'string') throw new Error('bad shape');
    } catch {
      return { ...this.fresh(), latched: `breaker state file ${f} could not be read at start; /resume to clear` };
    }
    const s: State = {
      ...this.fresh(),
      ...raw,
      v: STATE_VERSION,
      gasUsd: Number(raw.gasUsd) || 0,
      pnlUsd: Number(raw.pnlUsd) || 0,
      recent: Array.isArray(raw.recent) ? raw.recent.map(Boolean) : [],
    };
    if ((raw.v ?? 1) < STATE_VERSION) {
      // v1 counted lost races and cancels as reverts: its window and any revert-rate latch were
      // built on that, so drop them. A stuck-nonce latch is kept.
      s.recent = [];
      if (s.latched?.startsWith('revert rate')) s.latched = undefined;
    }
    return s;
  }

  private save(): void {
    const f = this.cfg.stateFile;
    if (!f) return;
    writeFileSync(`${f}.tmp`, JSON.stringify(this.state));
    renameSync(`${f}.tmp`, f);
  }
}
