import { describe, expect, it } from 'vitest';
import { nativeWeiToToken, toUsd, tokenToNativeWei } from '../../src/core/prices.js';

describe('price conversions', () => {
  it('USDC -> ETH wei', () => {
    // 100 USDC at ETH = $4000 -> 0.025 ETH
    expect(tokenToNativeWei(100_000_000n, 6, 1, 4000)).toBe(25_000_000_000_000_000n);
  });
  it('ETH wei -> USDC', () => {
    expect(nativeWeiToToken(25_000_000_000_000_000n, 6, 1, 4000)).toBe(100_000_000n);
  });
  it('WETH -> wei is identity at equal prices', () => {
    expect(tokenToNativeWei(123_456_789_000_000_000n, 18, 4000, 4000)).toBe(123_456_789_000_000_000n);
  });
  it('toUsd', () => {
    expect(toUsd(2_500_000n, 6, 1)).toBeCloseTo(2.5);
  });
});
