/** Constant-product exact-input output. Uniswap V2: fee 30 bps on the input. */
export function v2AmountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeBps: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inWithFee = amountIn * (10_000n - feeBps);
  return (inWithFee * reserveOut) / (reserveIn * 10_000n + inWithFee);
}

/**
 * Aerodrome volatile pool getAmountOut: the fee (in Aerodrome's fee units, see factory.getFee,
 * denominator 10_000) is taken off the input first, then x*y=k with no extra rounding.
 */
export function aerodromeVolatileOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, fee: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const net = amountIn - (amountIn * fee) / 10_000n;
  return (net * reserveOut) / (reserveIn + net);
}
