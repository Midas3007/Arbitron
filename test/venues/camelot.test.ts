import { describe, expect, it } from 'vitest';
import { amountOut, camelotVolatileOut, spotRate, type Pool } from '../../src/venues/pools.js';
import { VENUE } from '../../src/core/planCodec.js';
import { VENUE_KIND, buildAllowlist } from '../../src/config/allowlist.js';

const pair = (fee0: bigint, fee1: bigint): Pool => ({
  meta: { id: '0xp', kind: 'camelotV2', address: '0x0000000000000000000000000000000000000001', token0: '0x0000000000000000000000000000000000000002', token1: '0x0000000000000000000000000000000000000003', venue: VENUE.CAMELOT_V2, venueKey: '0x0000000000000000000000000000000000000004', hopData: '0x', feeTier: 0 },
  state: { type: 'v2', reserve0: 1_000_000n * 10n ** 18n, reserve1: 2_000_000n * 10n ** 6n, fee: fee0, fee1 },
  block: 1n,
  updatedAtMs: 0,
  dirty: false,
});

describe('Camelot V2 (per-direction fees, of 100_000)', () => {
  it('matches CamelotPair._getAmountOut for each direction', () => {
    const p = pair(300n, 2_000n);
    const x = 10n ** 18n;
    expect(amountOut(p, true, x)).toBe(camelotVolatileOut(x, 1_000_000n * 10n ** 18n, 2_000_000n * 10n ** 6n, 300n));
    expect(amountOut(p, false, 10n ** 6n)).toBe(camelotVolatileOut(10n ** 6n, 2_000_000n * 10n ** 6n, 1_000_000n * 10n ** 18n, 2_000n));
    expect(spotRate(p, true)).toBeCloseTo((2_000_000 * 1e6 / (1_000_000 * 1e18)) * (1 - 0.003), 18);
    expect(spotRate(p, false)).toBeGreaterThan(0);
  });

  it('zero input or empty reserves give zero', () => {
    expect(camelotVolatileOut(0n, 1n, 1n, 300n)).toBe(0n);
    expect(camelotVolatileOut(1n, 0n, 1n, 300n)).toBe(0n);
  });
});

describe('allowlist: Camelot and Ramses on Arbitrum only', () => {
  it('registers Camelot V2/V3 by factory and Ramses V3 by deployer', () => {
    const arb = buildAllowlist('arbitrum').venues;
    expect(arb.some((v) => v.kind === VENUE_KIND.CAMELOT_V2)).toBe(true);
    expect(arb.some((v) => v.kind === VENUE_KIND.ALGEBRA)).toBe(true);
    expect(arb.filter((v) => v.kind === VENUE_KIND.UNIV3).length).toBeGreaterThanOrEqual(3); // Uniswap, Sushi, Ramses
    const base = buildAllowlist('base').venues;
    expect(base.some((v) => v.kind === VENUE_KIND.CAMELOT_V2 || v.kind === VENUE_KIND.ALGEBRA)).toBe(false);
  });
});
