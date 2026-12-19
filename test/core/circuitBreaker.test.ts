import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeErrorResult, parseAbi, toFunctionSelector } from 'viem';
import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../../src/core/circuitBreaker.js';
import { classifyRevertData } from '../../src/core/revertCause.js';
import { UNIFIED_EXECUTOR_ABI } from '../../src/core/executorAbi.js';

const cfg = { revertRateThreshold: 0.3, revertWindow: 10, dailyGasCapUsd: 5, dailyDrawdownCapUsd: 10, sanityMaxProfitBps: 1_000 };
const won = { kind: 'won' as const, gasCostUsd: 0.01, profitUsd: 1 };
const fault = { kind: 'fault' as const, gasCostUsd: 0.01, profitUsd: 0 };
const lost = { kind: 'lost-race' as const, gasCostUsd: 0.01, profitUsd: 0 };
const cancel = { kind: 'cancelled' as const, gasCostUsd: 0.01, profitUsd: 0 };

describe('CircuitBreaker', () => {
  it('latches on fault rate once the window is full', () => {
    const b = new CircuitBreaker(cfg);
    for (let i = 0; i < 6; i++) b.record(won);
    for (let i = 0; i < 3; i++) b.record(fault);
    expect(b.haltReason()).toBeNull(); // window not full yet (9/10)
    b.record(fault); // 4/10 = 40%
    expect(b.haltReason()).toMatch(/fault rate 40%/);
    b.reset();
    expect(b.haltReason()).toBeNull();
  });

  it('does not count lost races or cancels toward a halt (audit M1)', () => {
    const b = new CircuitBreaker(cfg);
    for (let i = 0; i < 100; i++) b.record(i % 2 ? lost : cancel);
    expect(b.haltReason()).toBeNull();
    const s = b.snapshot();
    expect(s.lostRaces).toBe(50);
    expect(s.cancels).toBe(50);
    expect(s.recent).toHaveLength(0);
    // ...but their gas still counts toward the daily gas cap
    expect(s.gasUsd).toBeCloseTo(1);
  });

  it('a fault-rate latch clears itself after the cool-down, once per day', () => {
    let now = Date.UTC(2026, 0, 1, 10, 0);
    const b = new CircuitBreaker({ ...cfg, faultCooldownMin: 60 }, () => now);
    for (let i = 0; i < 10; i++) b.record(fault);
    expect(b.haltReason()).toMatch(/fault rate/);
    now += 59 * 60_000;
    expect(b.haltReason()).toMatch(/fault rate/);
    now += 2 * 60_000;
    expect(b.haltReason()).toBeNull();
    // second latch the same day waits for a person
    for (let i = 0; i < 10; i++) b.record(fault);
    expect(b.haltReason()).toMatch(/fault rate/);
    now += 3 * 3_600_000;
    expect(b.haltReason()).toMatch(/fault rate/);
    b.reset();
    expect(b.haltReason()).toBeNull();
  });

  it('a stuck-nonce trip never clears by itself', () => {
    let now = Date.UTC(2026, 0, 1, 10, 0);
    const b = new CircuitBreaker({ ...cfg, faultCooldownMin: 1 }, () => now);
    b.trip('stuck nonce');
    now += 10 * 3_600_000;
    expect(b.haltReason()).toBe('stuck nonce');
  });

  it('halts on daily gas cap and resets at UTC midnight', () => {
    let now = Date.UTC(2026, 0, 1, 23, 0);
    const b = new CircuitBreaker(cfg, () => now);
    b.record({ kind: 'won', gasCostUsd: 6, profitUsd: 20 });
    expect(b.haltReason()).toMatch(/daily gas/);
    now = Date.UTC(2026, 0, 2, 0, 1);
    expect(b.haltReason()).toBeNull();
  });

  it('halts on drawdown', () => {
    const b = new CircuitBreaker(cfg);
    b.record({ kind: 'fault', gasCostUsd: 1, profitUsd: 0 });
    b.record({ kind: 'won', gasCostUsd: 1, profitUsd: -9.5 });
    expect(b.haltReason()).toMatch(/drawdown/);
  });

  it('sanity ceiling', () => {
    const b = new CircuitBreaker(cfg);
    expect(b.sanityCheck(99n, 1_000n)).toBeNull();
    expect(b.sanityCheck(101n, 1_000n)).toMatch(/sanity/);
  });

  it('persists state across restarts', () => {
    const stateFile = join(mkdtempSync(join(tmpdir(), 'cb-')), 'base.json');
    const a = new CircuitBreaker({ ...cfg, stateFile });
    a.trip('stuck nonce');
    a.record({ kind: 'won', gasCostUsd: 2, profitUsd: 3 });
    const b = new CircuitBreaker({ ...cfg, stateFile });
    expect(b.haltReason()).toBe('stuck nonce');
    expect(b.snapshot().gasUsd).toBe(2);
  });

  it('migrates a v1 file: drops the old revert window and revert-rate latch, keeps a stuck nonce', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cb-'));
    const day = new Date().toISOString().slice(0, 10);
    const f1 = join(dir, 'a.json');
    writeFileSync(f1, JSON.stringify({ day, gasUsd: 1, pnlUsd: -1, recent: [true, true, true], latched: 'revert rate 100% over last 20 txs > 30%' }));
    const a = new CircuitBreaker({ ...cfg, stateFile: f1 });
    expect(a.haltReason()).toBeNull();
    expect(a.snapshot().recent).toHaveLength(0);
    expect(a.snapshot().gasUsd).toBe(1);
    const f2 = join(dir, 'b.json');
    writeFileSync(f2, JSON.stringify({ day, gasUsd: 0, pnlUsd: 0, recent: [], latched: 'stuck nonce on base: x' }));
    expect(new CircuitBreaker({ ...cfg, stateFile: f2 }).haltReason()).toBe('stuck nonce on base: x');
  });

  it('starts latched when the state file is unreadable (fail-safe)', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'cb-')), 'bad.json');
    writeFileSync(f, '{not json');
    const b = new CircuitBreaker({ ...cfg, stateFile: f });
    expect(b.haltReason()).toMatch(/could not be read/);
    b.reset();
    expect(b.haltReason()).toBeNull();
  });

  it('pauses after consecutive lost races/faults, resets on a win, and clears after cooldown', () => {
    let now = Date.UTC(2026, 0, 1, 12, 0);
    const b = new CircuitBreaker({ ...cfg, maxConsecutiveLosses: 3, lossStreakCooldownMin: 5 }, () => now);
    b.record(lost);
    b.record(lost);
    b.record(won); // resets streak
    expect(b.haltReason()).toBeNull();
    b.record(lost);
    b.record(fault);
    expect(b.haltReason()).toBeNull();
    b.record(lost); // 3 straight
    expect(b.haltReason()).toMatch(/consecutive losses: 3 straight/);
    now += 4 * 60_000;
    expect(b.haltReason()).toMatch(/consecutive losses/);
    now += 61_000;
    expect(b.haltReason()).toBeNull();
    // Fresh streak after auto-clear takes another 3 losses
    b.record(lost);
    expect(b.haltReason()).toBeNull();
  });

  it('halts immediately on a single trade loss above maxSingleTradeLossUsd', () => {
    const b = new CircuitBreaker({ ...cfg, maxSingleTradeLossUsd: 0.5 });
    b.record({ kind: 'lost-race', gasCostUsd: 0.4, profitUsd: 0 });
    expect(b.haltReason()).toBeNull();
    b.record({ kind: 'lost-race', gasCostUsd: 0.6, profitUsd: 0 });
    expect(b.haltReason()).toMatch(/single trade loss \$0\.60/);
  });
});

describe('classifyRevertData', () => {
  const enc = (errorName: string, args: readonly unknown[]) =>
    encodeErrorResult({ abi: UNIFIED_EXECUTOR_ABI, errorName, args } as never);

  it('executor price-check / profit errors are lost races', () => {
    expect(classifyRevertData(enc('GapGone', ['0x0000000000000000000000000000000000000001', 1n, 2n, 3n]))).toBe('lost-race');
    expect(classifyRevertData(enc('InsufficientProfit', [1n, 1n, 5n]))).toBe('lost-race');
    expect(classifyRevertData(enc('Expired', []))).toBe('lost-race');
    // 14 Dec Base misses: the loop came back ~0.02% short of the loan (USDC 1,212.08 owed, 1,211.88 back).
    expect(classifyRevertData('0x82e51763000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda0291300000000000000000000000000000000000000000000000000000000483ee2d100000000000000000000000000000000000000000000000000000000483bca88')).toBe('lost-race');
  });

  it('other executor errors are faults', () => {
    expect(classifyRevertData(enc('UnauthorizedCallback', []))).toBe('fault');
    expect(classifyRevertData(enc('VenueNotAllowed', ['0x0000000000000000000000000000000000000001']))).toBe('fault');
  });

  it("Aave's 'already liquidated' answers are lost races", () => {
    expect(classifyRevertData(toFunctionSelector('HealthFactorNotBelowThreshold()'))).toBe('lost-race');
    const legacy = encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: ['45'] });
    expect(classifyRevertData(legacy)).toBe('lost-race');
  });

  it('unknown data is a fault', () => {
    expect(classifyRevertData('0xdeadbeef')).toBe('fault');
    expect(classifyRevertData(undefined, 'execution reverted')).toBe('fault');
  });
});
