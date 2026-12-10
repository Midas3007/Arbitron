import { describe, expect, it } from 'vitest';
import { bumpFees, computeBid } from '../../src/core/bidding.js';

const GWEI = 1_000_000_000n;
const base = {
  profitWei: 10n ** 15n, // 0.001 ETH
  gasUsed: 500_000n,
  baseFee: 5_000_000n, // 0.005 gwei (Base)
  l1FeeWei: 2_000_000_000n,
  maxProfitShareBps: 5_000,
  maxPriorityFeePerGas: 5n * GWEI,
  maxFeePerGas: 50n * GWEI,
};

describe('computeBid', () => {
  it('priority-fee chains: tip = share of net edge per gas', () => {
    const b = computeBid({ ...base, ordering: 'priority-fee' });
    const edge = base.profitWei - base.gasUsed * base.baseFee - base.l1FeeWei;
    expect(b.maxPriorityFeePerGas).toBe(edge / 2n / base.gasUsed);
    expect(b.maxFeePerGas).toBe(base.baseFee * 2n + b.maxPriorityFeePerGas);
    expect(b.gasLimit).toBe(625_000n);
    // Even if the whole tip is paid, at least (1 - share) of the edge remains.
    expect(b.expectedNetWei).toBeGreaterThanOrEqual(edge / 2n - base.gasUsed);
  });

  it('caps the tip', () => {
    const b = computeBid({ ...base, ordering: 'priority-fee', profitWei: 10n ** 19n });
    expect(b.maxPriorityFeePerGas).toBe(base.maxPriorityFeePerGas);
  });

  it('Arbitrum FCFS: no tip, 1.5x base fee headroom', () => {
    const b = computeBid({ ...base, ordering: 'fcfs-timeboost', baseFee: 10_000_000n });
    expect(b.maxPriorityFeePerGas).toBe(0n);
    expect(b.maxFeePerGas).toBe(15_000_000n);
  });

  it('no tip when the edge is negative; net reflects the loss', () => {
    const b = computeBid({ ...base, ordering: 'priority-fee', profitWei: 1n });
    expect(b.maxPriorityFeePerGas).toBe(0n);
    expect(b.expectedNetWei).toBeLessThan(0n);
  });

  it('respects the max fee cap', () => {
    const b = computeBid({ ...base, ordering: 'priority-fee', baseFee: 40n * GWEI });
    expect(b.maxFeePerGas).toBe(base.maxFeePerGas);
  });
});

describe('bumpFees', () => {
  it('raises both fields by > 10%', () => {
    const n = bumpFees({ maxFeePerGas: 1000n, maxPriorityFeePerGas: 100n }, { maxFeePerGas: 10_000n, maxPriorityFeePerGas: 10_000n })!;
    expect(n.maxFeePerGas * 10n).toBeGreaterThan(11_000n);
    expect(n.maxPriorityFeePerGas * 10n).toBeGreaterThan(1_100n);
  });

  it('returns null when the bump would exceed the caps', () => {
    expect(bumpFees({ maxFeePerGas: 1000n, maxPriorityFeePerGas: 100n }, { maxFeePerGas: 1100n, maxPriorityFeePerGas: 10_000n })).toBeNull();
  });
});

describe('all-in mode and measured gas (field notes §2)', () => {
  it('all-in: base fee + tip = share of gross', () => {
    const b = computeBid({ ...base, ordering: 'priority-fee', mode: 'all-in' });
    const l2Paid = b.expectedCostWei - base.l1FeeWei;
    const total = b.expectedCostWei;
    // total cost ≈ 50% of profit (integer rounding of the per-gas tip only)
    expect(Number(total) / Number(base.profitWei)).toBeCloseTo(0.5, 3);
    expect(l2Paid).toBeGreaterThan(0n);
  });

  it('all-in never pays more than edge-share', () => {
    for (const profitWei of [10n ** 13n, 5n * 10n ** 13n, 10n ** 15n, 10n ** 17n]) {
      const a = computeBid({ ...base, profitWei, ordering: 'priority-fee', mode: 'all-in' });
      const e = computeBid({ ...base, profitWei, ordering: 'priority-fee' });
      expect(a.expectedCostWei).toBeLessThanOrEqual(e.expectedCostWei);
    }
  });

  it('dividing by real (lower) gas bids more gwei for the same money', () => {
    const est = computeBid({ ...base, ordering: 'priority-fee' });
    const real = computeBid({ ...base, ordering: 'priority-fee', gasBurnt: 460_000n });
    expect(real.maxPriorityFeePerGas).toBeGreaterThan(est.maxPriorityFeePerGas);
  });

  it('unchecked cap', () => {
    expect(computeBid({ ...base, ordering: 'priority-fee', uncheckedMaxPriorityFeePerGas: 7n }).maxPriorityFeePerGas).toBe(7n);
  });
});

