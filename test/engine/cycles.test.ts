import { describe, expect, it } from 'vitest';
import { enumerateCycles } from '../../src/engine/cycles.js';
import { STRATEGY } from '../../src/core/planCodec.js';
import { tok, v2Pool, WETH, USDC } from './helpers.js';

describe('enumerateCycles', () => {
  // Two WETH/USDC pools (2-hop cycles) plus a WETH/USDC/cbBTC triangle (3-hop cycles).
  const pools = [
    v2Pool(tok('WETH'), tok('USDC'), 2_000, 100),
    v2Pool(tok('WETH'), tok('USDC'), 2_001, 100),
    v2Pool(tok('WETH'), tok('cbBTC'), 0.03, 100),
    v2Pool(tok('cbBTC'), tok('USDC'), 66_000, 10),
  ];

  it('finds 2-hop and 3-hop cycles', () => {
    const { cycles } = enumerateCycles(pools, [WETH, USDC], { crossDex: true, triangular: true, maxCycles: 1_000 });
    expect(cycles.filter((c) => c.strategyId === STRATEGY.CROSS_DEX)).toHaveLength(4);
    expect(cycles.filter((c) => c.strategyId === STRATEGY.TRIANGULAR).length).toBeGreaterThan(0);
  });

  it('at the cap, 2-hop cycles of every start token are kept before any 3-hop cycle', () => {
    const { cycles } = enumerateCycles(pools, [WETH, USDC], { crossDex: true, triangular: true, maxCycles: 4 });
    expect(cycles).toHaveLength(4);
    expect(cycles.every((c) => c.strategyId === STRATEGY.CROSS_DEX)).toBe(true);
    expect(new Set(cycles.map((c) => c.start.toLowerCase()))).toEqual(new Set([WETH.toLowerCase(), USDC.toLowerCase()]));
  });

  it('4-hop loops only when switched on, through four distinct tokens and pools, after shorter loops', () => {
    const quad = [
      v2Pool(tok('WETH'), tok('USDC'), 2_000, 100),
      v2Pool(tok('USDC'), tok('cbBTC'), 1 / 66_000, 10),
      v2Pool(tok('cbBTC'), tok('AERO'), 200_000, 10),
      v2Pool(tok('AERO'), tok('WETH'), 0.0002, 100),
    ];
    const off = enumerateCycles(quad, [WETH], { crossDex: true, triangular: true, maxCycles: 1_000 });
    expect(off.cycles.some((c) => c.legs.length === 4)).toBe(false);
    const on = enumerateCycles(quad, [WETH], { crossDex: true, triangular: true, maxCycles: 1_000, fourHop: true });
    const four = on.cycles.filter((c) => c.legs.length === 4);
    expect(four).toHaveLength(2); // both directions
    for (const c of four) {
      expect(c.strategyId).toBe(STRATEGY.TRIANGULAR);
      expect(new Set(c.legs.map((l) => l.tokenIn.toLowerCase())).size).toBe(4);
      expect(new Set(c.legs.map((l) => l.pool.meta.id)).size).toBe(4);
      expect(c.legs[3]!.tokenOut.toLowerCase()).toBe(WETH.toLowerCase());
    }
    const firstFour = on.cycles.findIndex((c) => c.legs.length === 4);
    expect(on.cycles.slice(firstFour).every((c) => c.legs.length === 4)).toBe(true);
  });
});
