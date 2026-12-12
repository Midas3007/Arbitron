import { describe, expect, it } from 'vitest';
import { applyBidPolicy, policyActive, type BidPolicy } from '../../src/core/bidPolicy.js';

const base = { shareBps: 5_000, maxTipWei: 5_000_000_000n };
const off: BidPolicy = { contestedWindowMs: 3_600_000 };
const noonUtc = Date.UTC(2026, 11, 12, 12);
const threeAmUtc = Date.UTC(2026, 11, 12, 3);

describe('bid policy', () => {
  it('with no settings the bid is unchanged', () => {
    expect(policyActive(off)).toBe(false);
    const r = applyBidPolicy(base, off, { now: noonUtc, grossUsd: 3, contested: true, rivalCostPct: 90 });
    expect(r).toEqual({ ...base, notes: [] });
  });

  it('contested and quiet shares', () => {
    const p = { ...off, contestedShareBps: 5_000, quietShareBps: 3_500 };
    expect(applyBidPolicy(base, p, { now: noonUtc, grossUsd: 3, contested: false }).shareBps).toBe(3_500);
    expect(applyBidPolicy(base, p, { now: noonUtc, grossUsd: 3, contested: true }).shareBps).toBe(5_000);
    // Unknown (no race meter): keep the base share.
    expect(applyBidPolicy({ ...base, shareBps: 4_000 }, p, { now: noonUtc, grossUsd: 3 }).shareBps).toBe(4_000);
  });

  it('skips a race where rivals pay more than the limit', () => {
    const p = { ...off, rivalSkipCostPct: 60 };
    expect(applyBidPolicy(base, p, { now: noonUtc, grossUsd: 3, rivalCostPct: 75 }).skip).toMatch(/75%/);
    expect(applyBidPolicy(base, p, { now: noonUtc, grossUsd: 3, rivalCostPct: 40 }).skip).toBeUndefined();
    expect(applyBidPolicy(base, p, { now: noonUtc, grossUsd: 3 }).skip).toBeUndefined();
  });

  it('tip tiers by gap size, never above the normal cap', () => {
    const p = { ...off, tiers: { midGapUsd: 1, bigGapUsd: 5, floorCapWei: 100_000_000n, midCapWei: 1_000_000_000n } };
    expect(applyBidPolicy(base, p, { now: noonUtc, grossUsd: 0.5 }).maxTipWei).toBe(100_000_000n);
    expect(applyBidPolicy(base, p, { now: noonUtc, grossUsd: 3 }).maxTipWei).toBe(1_000_000_000n);
    expect(applyBidPolicy(base, p, { now: noonUtc, grossUsd: 10 }).maxTipWei).toBe(5_000_000_000n);
    expect(applyBidPolicy({ ...base, maxTipWei: 50_000_000n }, p, { now: noonUtc, grossUsd: 3 }).maxTipWei).toBe(50_000_000n);
  });

  it('night cap applies inside the hours, including ranges over midnight', () => {
    const p = { ...off, night: { startHourUtc: 0, endHourUtc: 6, capWei: 200_000_000n } };
    expect(applyBidPolicy(base, p, { now: threeAmUtc, grossUsd: 3 }).maxTipWei).toBe(200_000_000n);
    expect(applyBidPolicy(base, p, { now: noonUtc, grossUsd: 3 }).maxTipWei).toBe(5_000_000_000n);
    const wrap = { ...off, night: { startHourUtc: 22, endHourUtc: 6, capWei: 200_000_000n } };
    expect(applyBidPolicy(base, wrap, { now: threeAmUtc, grossUsd: 3 }).maxTipWei).toBe(200_000_000n);
  });
});
