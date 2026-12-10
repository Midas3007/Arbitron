import { describe, expect, it } from 'vitest';
import { aerodromeStableOut, aerodromeStableSpot, aerodromeVolatileOut } from '../../src/venues/math/v2math.js';
import { amountOut, spotRate, type Pool } from '../../src/venues/pools.js';

const D6 = 10n ** 6n;
const D18 = 10n ** 18n;

describe('Aerodrome stable math (verified exact against Base by scripts/verify-aero-stable.ts)', () => {
  it('a balanced USDC/USDT-style pool trades ~1:1 with far less slippage than x*y=k', () => {
    const r = 1_000_000n * D6;
    const amt = 100_000n * D6; // 10% of the reserve
    const stable = aerodromeStableOut(amt, true, r, r, D6, D6, 5n)!;
    const volatile = aerodromeVolatileOut(amt, r, r, 5n);
    expect(stable).toBeGreaterThan((amt * 99n) / 100n); // < 1% slippage incl. 0.05% fee
    expect(stable).toBeLessThan(amt);
    expect(stable).toBeGreaterThan(volatile + 8_000n * D6); // x*y=k loses ~9%
  });

  it('normalises mixed decimals (DAI 18 / USDC 6) both ways', () => {
    const out1 = aerodromeStableOut(1_000n * D18, true, 1_000_000n * D18, 1_000_000n * D6, D18, D6, 5n)!;
    const out2 = aerodromeStableOut(1_000n * D6, false, 1_000_000n * D18, 1_000_000n * D6, D18, D6, 5n)!;
    expect(Number(out1) / 1e6).toBeCloseTo(999.5, 0);
    expect(Number(out2) / 1e18).toBeCloseTo(999.5, 0);
  });

  it('returns null where the contract reverts (uint256 overflow on a lopsided pool)', () => {
    // live WETH/USDC "stable" pool state that reverts on chain with panic 0x11
    expect(aerodromeStableOut(1937216656447850n, true, 1937216656447843614n, 8498234799n, D18, D6, 5n)).toBeNull();
    expect(aerodromeStableOut(0n, true, D18, D18, D18, D18, 5n)).toBe(0n);
  });

  it('pool dispatch and screening rate use the stable curve', () => {
    const pool: Pool = {
      meta: { id: 'p', kind: 'aeroV2', address: '0x0000000000000000000000000000000000000001', token0: '0x0000000000000000000000000000000000000002', token1: '0x0000000000000000000000000000000000000003', venue: 2, venueKey: '0x0000000000000000000000000000000000000004', hopData: '0x', feeTier: 0, stable: true },
      state: { type: 'v2', reserve0: 2_000_000n * D6, reserve1: 1_000_000n * D6, fee: 5n, stable: { dec0: D6, dec1: D6 } },
      block: 1n,
      updatedAtMs: 0,
      dirty: false,
    };
    expect(amountOut(pool, true, 1_000n * D6)).toBe(aerodromeStableOut(1_000n * D6, true, 2_000_000n * D6, 1_000_000n * D6, D6, D6, 5n));
    const spot = spotRate(pool, true);
    expect(spot).toBeCloseTo(aerodromeStableSpot(true, 2_000_000n * D6, 1_000_000n * D6, D6, D6) * 0.9995, 12);
    expect(spot).toBeGreaterThan(0.6); // x*y=k would say 0.5
    expect(spot).toBeLessThan(1);
  });
});
