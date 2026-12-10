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
  opts: { crossDex: boolean; triangular: boolean; maxCycles: number },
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
  for (const h of startTokens) {
    const out1 = edges.get(lc(h)) ?? [];
    for (const a of out1) {
      const x = lc(a.tokenOut);
      for (const b of edges.get(x) ?? []) {
        if (b.pool === a.pool) continue;
        const y = lc(b.tokenOut);
        if (y === lc(h)) {
          if (opts.crossDex) add(STRATEGY.CROSS_DEX, [a, b]);
          continue;
        }
        if (!opts.triangular || y === x) continue;
        for (const c of edges.get(y) ?? []) {
          if (lc(c.tokenOut) !== lc(h) || c.pool === a.pool || c.pool === b.pool) continue;
          add(STRATEGY.TRIANGULAR, [a, b, c]);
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
