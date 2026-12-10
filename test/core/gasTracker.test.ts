import { describe, expect, it } from 'vitest';
import { GasTracker } from '../../src/core/gasTracker.js';

describe('GasTracker', () => {
  it('uses the fallback until 3 samples, then the median, clamped to 0.5x-1.5x', () => {
    const t = new GasTracker();
    t.record('r', 300_000n);
    t.record('r', 280_000n);
    expect(t.estimate('r', 420_000n)).toBe(420_000n);
    t.record('r', 277_000n);
    expect(t.estimate('r', 420_000n)).toBe(280_000n);
    expect(t.estimate('r', 1_000_000n)).toBe(500_000n); // clamp low
    expect(t.estimate('r', 100_000n)).toBe(150_000n); // clamp high
  });
  it('keeps only the last 20', () => {
    const t = new GasTracker();
    for (let i = 0; i < 25; i++) t.record('r', BigInt(i));
    expect(t.count('r')).toBe(20);
  });
});
