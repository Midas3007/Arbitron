/**
 * Exact sizing of a loop. out(x) is computed with the pools' own math (tick walks included), so
 * profit(x) = out(x) - x is exact for the state we hold. AMM output is concave in input, so
 * profit is unimodal on [0, hi] and golden-section search finds the best size (field notes:
 * size big gaps by golden-section search instead of fixed steps).
 */
import { amountOut } from '../venues/pools.js';
import type { Cycle } from './cycles.js';

/** Runs the loop with `amountIn`; returns every leg's output, or null if any leg can't answer. */
export function simulateCycle(c: Cycle, amountIn: bigint): bigint[] | null {
  const outs: bigint[] = [];
  let x = amountIn;
  for (const l of c.legs) {
    const o = amountOut(l.pool, l.zeroForOne, x);
    if (o === null || o <= 0n) return null;
    outs.push(o);
    x = o;
  }
  return outs;
}

export interface SizeResult {
  amountIn: bigint;
  outs: bigint[];
  profit: bigint;
  evals: number;
}

const PHI = (Math.sqrt(5) - 1) / 2;

/** Flash fee on `amount` at `bps`, rounded up (never under-counts Aave's percentMul). */
export function flashFee(amount: bigint, bps: number): bigint {
  return bps > 0 ? (amount * BigInt(bps) + 9_999n) / 10_000n : 0n;
}

/**
 * Best input in [lo, hi] (raw units). Returns null if no size in range is profitable.
 * `feeBps` is the flash fee (0 for v4/Balancer); profit is net of it.
 * `hi` shrinks automatically when the loaded state can't answer for large inputs.
 */
export function sizeCycle(c: Cycle, lo: bigint, hi: bigint, iterations = 24, feeBps = 0): SizeResult | null {
  let evals = 0;
  const profitAt = (x: number): number => {
    evals++;
    const amt = BigInt(Math.floor(x));
    const outs = simulateCycle(c, amt);
    return outs ? Number(outs[outs.length - 1]! - amt - flashFee(amt, feeBps)) : Number.NEGATIVE_INFINITY;
  };
  let a = Number(lo);
  let b = Number(hi);
  if (!(b > a) || a <= 0) return null;
  if (profitAt(a) <= 0) return null; // concave: if the smallest size loses, every size loses
  // Pull hi in until the state can answer (unknown ticks beyond the loaded window).
  for (let i = 0; i < 40 && profitAt(b) === Number.NEGATIVE_INFINITY; i++) b = a + (b - a) / 2;
  let x1 = b - PHI * (b - a);
  let x2 = a + PHI * (b - a);
  let f1 = profitAt(x1);
  let f2 = profitAt(x2);
  for (let i = 0; i < iterations; i++) {
    if (b - a <= Math.max(1, a * 1e-4)) break;
    if (f1 < f2) {
      a = x1;
      x1 = x2;
      f1 = f2;
      x2 = a + PHI * (b - a);
      f2 = profitAt(x2);
    } else {
      b = x2;
      x2 = x1;
      f2 = f1;
      x1 = b - PHI * (b - a);
      f1 = profitAt(x1);
    }
  }
  // Best of the converged bracket and endpoints (deduplicated so we don't re-run identical sizes).
  let best: SizeResult | null = null;
  const seen = new Set<bigint>();
  for (const x of [x1, x2, a, b]) {
    const amt = BigInt(Math.floor(x));
    if (amt < lo || seen.has(amt)) continue;
    seen.add(amt);
    const outs = simulateCycle(c, amt);
    evals++;
    if (!outs) continue;
    const profit = outs[outs.length - 1]! - amt - flashFee(amt, feeBps);
    if (profit > 0n && (!best || profit > best.profit)) best = { amountIn: amt, outs, profit, evals };
  }
  if (best) best.evals = evals;
  return best;
}
