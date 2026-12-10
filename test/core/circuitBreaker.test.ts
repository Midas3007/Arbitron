import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../../src/core/circuitBreaker.js';

const cfg = { revertRateThreshold: 0.3, revertWindow: 10, dailyGasCapUsd: 5, dailyDrawdownCapUsd: 10, sanityMaxProfitBps: 1_000 };

describe('CircuitBreaker', () => {
  it('latches on revert rate once the window is full', () => {
    const b = new CircuitBreaker(cfg);
    for (let i = 0; i < 6; i++) b.record({ reverted: false, gasCostUsd: 0.01, profitUsd: 1 });
    for (let i = 0; i < 3; i++) b.record({ reverted: true, gasCostUsd: 0.01, profitUsd: 0 });
    expect(b.haltReason()).toBeNull(); // window not full yet (9/10)
    b.record({ reverted: true, gasCostUsd: 0.01, profitUsd: 0 }); // 4/10 = 40%
    expect(b.haltReason()).toMatch(/revert rate 40%/);
    b.reset();
    expect(b.haltReason()).toBeNull();
  });

  it('halts on daily gas cap and resets at UTC midnight', () => {
    let now = Date.UTC(2026, 0, 1, 23, 0);
    const b = new CircuitBreaker(cfg, () => now);
    b.record({ reverted: false, gasCostUsd: 6, profitUsd: 20 });
    expect(b.haltReason()).toMatch(/daily gas/);
    now = Date.UTC(2026, 0, 2, 0, 1);
    expect(b.haltReason()).toBeNull();
  });

  it('halts on drawdown', () => {
    const b = new CircuitBreaker(cfg);
    b.record({ reverted: true, gasCostUsd: 1, profitUsd: 0 });
    b.record({ reverted: false, gasCostUsd: 1, profitUsd: -9.5 });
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
    a.record({ reverted: false, gasCostUsd: 2, profitUsd: 3 });
    const b = new CircuitBreaker({ ...cfg, stateFile });
    expect(b.haltReason()).toBe('stuck nonce');
    expect(b.snapshot().gasUsd).toBe(2);
  });
});
