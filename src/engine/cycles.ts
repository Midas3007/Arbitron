/**
 * Route enumeration.
 *
 * The spec asked for a log-price graph with negative-cycle search (SPFA). With the executor's limits
 * (2-hop cross-DEX and 3-hop triangular loops that start and end at a flash-loanable token) the set
 * of possible loops is small and fixed per pool universe, so it is enumerated once and indexed by
 * pool. Each block only the loops through pools that changed are re-priced: the same "incremental"
 * result as SPFA from touched nodes, but exact and with no false negatives from float log-weights.
 */
import type { Address } from 'viem';
import { STRATEGY } from '../core/planCodec.js';
import type { Pool } from '../venues/pools.js';

export interface Leg {
  pool: Pool;
  zeroForOne: boolean;
  tokenIn: Address;
  tokenOut: Address;
}

export interface Cycle {
  key: string;
  strategyId: number;
  start: Address;
  legs: Leg[];
}

export interface CycleIndex {
  cycles: Cycle[];
  /** pool id -> indices into cycles */
  byPool: Map<string, number[]>;
}

const lc = (a: string) => a.toLowerCase();

export function enumerateCycles(
  pools: readonly Pool[],
  startTokens: readonly Address[],
  opts: { crossDex: boolean; triangular: boolean; maxCycles: number; fourHop?: boolean; crossDexStarts?: readonly Address[] },
): CycleIndex {
  const edges = new Map<string, Leg[]>();
  for (const p of pools) {
    const { token0, token1 } = p.meta;
    for (const [tin, tout, zf1] of [
      [token0, token1, true],
      [token1, token0, false],
    ] as const) {
      let arr = edges.get(lc(tin));
      if (!arr) edges.set(lc(tin), (arr = []));
      arr.push({ pool: p, zeroForOne: zf1, tokenIn: tin, tokenOut: tout });
    }
  }
  const cycles: Cycle[] = [];
  const add = (strategyId: number, legs: Leg[]) => {
    if (cycles.length >= opts.maxCycles) return;
    cycles.push({ key: legs.map((l) => `${l.pool.meta.id}${l.zeroForOne ? '>' : '<'}`).join('|'), strategyId, start: legs[0]!.tokenIn, legs });
  };
  // For 2-hop cross-DEX loops, prioritize `startTokens` (hubs) first and then include any extra
  // flash-loanable tokens (e.g. WBTC/cbBTC, wstETH/weETH, DAI/USDC.e) so non-hub pairs aren't blind.
  const crossStarts: Address[] = [];
  const seenCross = new Set<string>();
  for (const t of startTokens) {
    const k = lc(t);
    if (!seenCross.has(k)) {
      seenCross.add(k);
      crossStarts.push(t);
    }
  }
  for (const t of opts.crossDexStarts ?? []) {
    const k = lc(t);
    if (!seenCross.has(k)) {
      seenCross.add(k);
      crossStarts.push(t);
    }
  }
  // Two passes: every 2-hop cycle first (cheapest, most common), then 3-hop ones. If MAX_CYCLES
  // is reached, it cuts the longer cycles, not the 2-hop cycles of later start tokens.
  for (const pass of [2, 3] as const) {
    if (pass === 2 ? !opts.crossDex : !opts.triangular) continue;
    const passStarts = pass === 2 ? crossStarts : startTokens;
    for (const h of passStarts) {
      for (const a of edges.get(lc(h)) ?? []) {
        const x = lc(a.tokenOut);
        for (const b of edges.get(x) ?? []) {
          if (b.pool === a.pool) continue;
          const y = lc(b.tokenOut);
          if (y === lc(h)) {
            if (pass === 2) add(STRATEGY.CROSS_DEX, [a, b]);
            continue;
          }
          if (pass === 2 || y === x) continue;
          for (const c of edges.get(y) ?? []) {
            if (lc(c.tokenOut) !== lc(h) || c.pool === a.pool || c.pool === b.pool) continue;
            add(STRATEGY.TRIANGULAR, [a, b, c]);
          }
        }
      }
    }
  }
  // 4-hop loops (h -> x -> y -> z -> h, four distinct tokens and pools) last, so the cap trims them first.
  // Needs an executor that accepts 4-hop TRIANGULAR plans.
  if (opts.fourHop) {
    for (const h of startTokens) {
      for (const a of edges.get(lc(h)) ?? []) {
        const x = lc(a.tokenOut);
        if (x === lc(h)) continue;
        for (const b of edges.get(x) ?? []) {
          const y = lc(b.tokenOut);
          if (b.pool === a.pool || y === lc(h) || y === x) continue;
          for (const c of edges.get(y) ?? []) {
            const z = lc(c.tokenOut);
            if (c.pool === a.pool || c.pool === b.pool || z === lc(h) || z === x || z === y) continue;
            for (const d of edges.get(z) ?? []) {
              if (lc(d.tokenOut) !== lc(h) || d.pool === a.pool || d.pool === b.pool || d.pool === c.pool) continue;
              add(STRATEGY.TRIANGULAR, [a, b, c, d]);
            }
          }
        }
      }
    }
  }
  const byPool = new Map<string, number[]>();
  cycles.forEach((c, i) => {
    for (const l of c.legs) {
      let arr = byPool.get(l.pool.meta.id);
      if (!arr) byPool.set(l.pool.meta.id, (arr = []));
      arr.push(i);
    }
  });
  return { cycles, byPool };
}
