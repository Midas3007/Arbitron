/**
 * Circuit breakers. Any of these halts live trading on the chain:
 *   - revert rate over the last N landed txs > threshold   (latches until manual reset)
 *   - daily gas spend (USD) > cap                           (resets at 00:00 UTC)
 *   - daily realised PnL < -drawdown cap                    (resets at 00:00 UTC)
 *   - a stuck nonce the broadcaster could not clear         (latches until manual reset)
 * Plus a per-opportunity sanity ceiling: a simulated edge above SANITY_MAX_PROFIT_BPS of notional
 * is treated as a poisoned/manipulated pool and refused.
 *
 * State can be persisted to a JSON file so a restart doesn't silently reset the daily counters.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export interface BreakerConfig {
  revertRateThreshold: number;
  revertWindow: number;
  dailyGasCapUsd: number;
  dailyDrawdownCapUsd: number;
  sanityMaxProfitBps: number;
  stateFile?: string;
}

export interface Outcome {
  reverted: boolean;
  gasCostUsd: number;
  /** Realised profit in USD before gas (0 when reverted). */
  profitUsd: number;
}

interface State {
  day: string;
  gasUsd: number;
  pnlUsd: number;
  /** true = reverted */
  recent: boolean[];
  latched?: string;
}

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

export class CircuitBreaker {
  private state: State;

  constructor(
    private readonly cfg: BreakerConfig,
    private readonly clock: () => number = Date.now,
  ) {
    this.state = this.load() ?? { day: utcDay(clock()), gasUsd: 0, pnlUsd: 0, recent: [] };
  }

  private rollDay(): void {
    const today = utcDay(this.clock());
    if (today !== this.state.day) this.state = { ...this.state, day: today, gasUsd: 0, pnlUsd: 0 };
  }

  /** null if trading is allowed, otherwise the halt reason. */
  haltReason(): string | null {
    this.rollDay();
    const s = this.state;
    if (s.latched) return s.latched;
    if (s.gasUsd > this.cfg.dailyGasCapUsd) return `daily gas spend $${s.gasUsd.toFixed(2)} > cap $${this.cfg.dailyGasCapUsd}`;
    if (s.pnlUsd < -this.cfg.dailyDrawdownCapUsd) return `daily drawdown $${(-s.pnlUsd).toFixed(2)} > cap $${this.cfg.dailyDrawdownCapUsd}`;
    return null;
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
    s.gasUsd += o.gasCostUsd;
    s.pnlUsd += o.profitUsd - o.gasCostUsd;
    s.recent.push(o.reverted);
    while (s.recent.length > this.cfg.revertWindow) s.recent.shift();
    if (s.recent.length >= this.cfg.revertWindow) {
      const rate = s.recent.filter(Boolean).length / s.recent.length;
      if (rate > this.cfg.revertRateThreshold) {
        s.latched = `revert rate ${(rate * 100).toFixed(0)}% over last ${s.recent.length} txs > ${(this.cfg.revertRateThreshold * 100).toFixed(0)}%`;
      }
    }
    this.save();
  }

  trip(reason: string): void {
    this.state.latched = reason;
    this.save();
  }

  /** Manual operator reset of latched halts (daily caps still apply). */
  reset(): void {
    this.state.latched = undefined;
    this.state.recent = [];
    this.save();
  }

  snapshot(): Readonly<State> {
    this.rollDay();
    return { ...this.state, recent: [...this.state.recent] };
  }

  private load(): State | null {
    const f = this.cfg.stateFile;
    if (!f || !existsSync(f)) return null;
    try {
      return JSON.parse(readFileSync(f, 'utf8')) as State;
    } catch {
      return null;
    }
  }

  private save(): void {
    const f = this.cfg.stateFile;
    if (!f) return;
    writeFileSync(`${f}.tmp`, JSON.stringify(this.state));
    renameSync(`${f}.tmp`, f);
  }
}
