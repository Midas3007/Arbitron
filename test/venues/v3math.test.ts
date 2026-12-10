import { describe, expect, it } from 'vitest';
import {
  compress,
  getSqrtRatioAtTick,
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
  nextTickWithinWord,
  Q96,
  swapExactIn,
  v4SwapFee,
  type ConcentratedState,
} from '../../src/venues/math/v3math.js';
import { aerodromeVolatileOut, v2AmountOut } from '../../src/venues/math/v2math.js';

const cl = (over: Partial<ConcentratedState> & { ticks?: Map<number, bigint> }): ConcentratedState => {
  const ticks = over.ticks ?? new Map<number, bigint>();
  return {
    sqrtPriceX96: Q96,
    tick: 0,
    liquidity: 10n ** 18n,
    fee: 500n,
    tickSpacing: 10,
    wordLo: -1,
    wordHi: 1,
    ...over,
    ticks,
    sortedTicks: [...ticks.keys()].sort((a, b) => a - b),
  };
};

/** Reference: Uniswap's TickBitmap.nextInitializedTickWithinOneWord over a word->bits map. */
function refNext(bitmap: Map<number, bigint>, tick: number, ts: number, lte: boolean): { next: number; initialized: boolean } {
  const c = compress(tick, ts);
  if (lte) {
    const word = c >> 8;
    const bitPos = c - word * 256;
    const mask = (1n << BigInt(bitPos)) - 1n + (1n << BigInt(bitPos));
    const masked = (bitmap.get(word) ?? 0n) & mask;
    if (masked !== 0n) return { next: (c - (bitPos - (masked.toString(2).length - 1))) * ts, initialized: true };
    return { next: (c - bitPos) * ts, initialized: false };
  }
  const c1 = c + 1;
  const word = c1 >> 8;
  const bitPos = c1 - word * 256;
  const mask = ~((1n << BigInt(bitPos)) - 1n) & ((1n << 256n) - 1n);
  const masked = (bitmap.get(word) ?? 0n) & mask;
  if (masked !== 0n) {
    let lsb = 0;
    while (((masked >> BigInt(lsb)) & 1n) === 0n) lsb++;
    return { next: (c1 + (lsb - bitPos)) * ts, initialized: true };
  }
  return { next: (c1 + (255 - bitPos)) * ts, initialized: false };
}

describe('TickMath', () => {
  it('matches the known boundary values', () => {
    expect(getSqrtRatioAtTick(0)).toBe(Q96);
    expect(getSqrtRatioAtTick(MIN_TICK)).toBe(MIN_SQRT_RATIO);
    expect(getSqrtRatioAtTick(MAX_TICK)).toBe(MAX_SQRT_RATIO);
  });
  it('is strictly increasing', () => {
    let prev = 0n;
    for (const t of [-887272, -200000, -1, 0, 1, 60, 200000, 887272]) {
      const s = getSqrtRatioAtTick(t);
      expect(s > prev).toBe(true);
      prev = s;
    }
  });
});

describe('nextTickWithinWord', () => {
  it('agrees with the reference bitmap walk on random tick sets (incl. negative ticks)', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (const ts of [1, 10, 60, 200]) {
      for (let round = 0; round < 40; round++) {
        const bitmap = new Map<number, bigint>();
        const ticks = new Map<number, bigint>();
        for (let i = 0; i < 30; i++) {
          const comp = Math.floor((rnd() - 0.5) * 3 * 256);
          if (comp >> 8 < -1 || comp >> 8 > 1) continue;
          ticks.set(comp * ts, 1n);
          const w = comp >> 8;
          bitmap.set(w, (bitmap.get(w) ?? 0n) | (1n << BigInt(comp - w * 256)));
        }
        const s = cl({ tickSpacing: ts, ticks });
        for (let k = 0; k < 20; k++) {
          const tick = Math.floor((rnd() - 0.5) * 2 * 256 * ts);
          for (const lte of [true, false]) {
            const got = nextTickWithinWord(s, tick, lte);
            const c = compress(tick, ts);
            const w = lte ? c >> 8 : (c + 1) >> 8;
            if (w < -1 || w > 1) expect(got).toBeNull();
            else expect(got).toEqual(refNext(bitmap, tick, ts, lte));
          }
        }
      }
    }
  });
});

describe('swapExactIn', () => {
  it('crosses an initialized tick and picks up its liquidity', () => {
    // Liquidity only between ticks -100 and 100.
    const ticks = new Map<number, bigint>([
      [-100, 10n ** 18n],
      [100, -(10n ** 18n)],
    ]);
    const s = cl({ ticks, liquidity: 10n ** 18n });
    const small = swapExactIn(s, false, 10n ** 12n)!;
    const big = swapExactIn(s, false, 10n ** 17n);
    expect(small > 0n).toBe(true);
    // 1e17 of token1 pushes price past tick 100 where liquidity drops to 0; the swap then walks to the
    // edge of the loaded words with input left over -> unknown, not a made-up number.
    expect(big).toBeNull();
  });

  it('refuses to answer past the loaded words', () => {
    const s = cl({ liquidity: 10n ** 9n, wordLo: 0, wordHi: 0 });
    expect(swapExactIn(s, true, 10n ** 18n)).toBeNull();
  });

  it('a larger fee never gives more output', () => {
    const s = cl({});
    const a = swapExactIn(s, true, 10n ** 15n, 100n)!;
    const b = swapExactIn(s, true, 10n ** 15n, 3000n)!;
    expect(a > b).toBe(true);
  });
});

describe('v4 fee', () => {
  it('adds the directional protocol fee to the lp fee (verified on Base: 0x7D07D = 125 pips each way)', () => {
    expect(v4SwapFee(0x7d07d, 500, true)).toBe(625n);
    expect(v4SwapFee(0x7d07d, 500, false)).toBe(625n);
    expect(v4SwapFee(0, 3000, true)).toBe(3000n);
    expect(v4SwapFee(0x000064, 3000, false)).toBe(3000n); // only zeroForOne has a protocol fee
    expect(v4SwapFee(0x000064, 3000, true)).toBe(3100n - 0n); // 100 + 3000 - 100*3000/1e6 (=0)
  });
});

describe('V2 math', () => {
  it('Uniswap V2 0.3%', () => {
    expect(v2AmountOut(1_000n, 1_000_000n, 2_000_000n, 30n)).toBe((997n * 1_000n * 2_000_000n) / (1_000_000n * 1_000n + 997n * 1_000n));
  });
  it('Aerodrome volatile takes the fee off the input first', () => {
    const net = 1_000_000n - (1_000_000n * 30n) / 10_000n;
    expect(aerodromeVolatileOut(1_000_000n, 10n ** 9n, 2n * 10n ** 9n, 30n)).toBe((net * 2n * 10n ** 9n) / (10n ** 9n + net));
  });
});
