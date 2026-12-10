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

const E18 = 10n ** 18n;
const UINT_MAX = 2n ** 256n - 1n;
class Overflow extends Error {}
/** Solidity 0.8 checked arithmetic: any intermediate above uint256 reverts (panic 0x11). */
const u = (v: bigint): bigint => {
  if (v > UINT_MAX || v < 0n) throw new Overflow();
  return v;
};

/**
 * Aerodrome (Solidly) stable pool getAmountOut, ported line by line from aerodrome-finance/contracts
 * Pool.sol: curve x^3*y + x*y^3 >= k in 18-decimal normalised units, solved by Newton's method
 * (_get_y) with the contract's exact rounding. `dec0`/`dec1` are 10**decimals of token0/token1.
 * Returns null where the contract would revert ("!y" or underflow).
 */
export function aerodromeStableOut(amountIn: bigint, zeroForOne: boolean, reserve0: bigint, reserve1: bigint, dec0: bigint, dec1: bigint, fee: bigint): bigint | null {
  if (amountIn <= 0n || reserve0 <= 0n || reserve1 <= 0n) return 0n;
  const net = amountIn - (amountIn * fee) / 10_000n;
  // _k(x, y) normalises by decimals0 / decimals1 by position (also inside _get_y: a quirk we keep)
  const k = (x: bigint, y: bigint): bigint => {
    const _x = u(x * E18) / dec0;
    const _y = u(y * E18) / dec1;
    const a = u(_x * _y) / E18;
    const b = u(u(_x * _x) / E18 + u(_y * _y) / E18);
    return u(a * b) / E18;
  };
  const f = (x0: bigint, y: bigint): bigint => {
    const a = u(x0 * y) / E18;
    const b = u(u(x0 * x0) / E18 + u(y * y) / E18);
    return u(a * b) / E18;
  };
  const d = (x0: bigint, y: bigint): bigint => u(u(u(3n * x0) * (u(y * y) / E18)) / E18 + u((u(x0 * x0) / E18) * x0) / E18);
  const getY = (x0: bigint, xy: bigint, y0: bigint): bigint | null => {
    let y = y0;
    for (let i = 0; i < 255; i++) {
      const kk = f(x0, y);
      if (kk < xy) {
        const dd = d(x0, y);
        if (dd === 0n) return null;
        let dy = u((xy - kk) * E18) / dd;
        if (dy === 0n) {
          if (kk === xy) return y;
          if (k(x0, y + 1n) > xy) return y + 1n;
          dy = 1n;
        }
        y = u(y + dy);
      } else {
        const dd = d(x0, y);
        if (dd === 0n) return null;
        let dy = u((kk - xy) * E18) / dd;
        if (dy === 0n) {
          if (kk === xy) return y;
          if (y === 0n) return null; // y - 1 underflows in the contract
          if (f(x0, y - 1n) < xy) return y;
          dy = 1n;
        }
        if (dy > y) return null; // uint underflow in the contract
        y = y - dy;
      }
    }
    return null;
  };
  try {
    const xy = k(reserve0, reserve1);
    const n0 = u(reserve0 * E18) / dec0;
    const n1 = u(reserve1 * E18) / dec1;
    const [ra, rb] = zeroForOne ? [n0, n1] : [n1, n0];
    const ain = zeroForOne ? u(net * E18) / dec0 : u(net * E18) / dec1;
    const y = getY(u(ain + ra), xy, rb);
    if (y === null || y > rb) return null;
    return u((rb - y) * (zeroForOne ? dec1 : dec0)) / E18;
  } catch (e) {
    if (e instanceof Overflow) return null;
    throw e;
  }
}

/** Marginal rate (raw out per raw in, before fee) on the stable curve; float, for screening only. */
export function aerodromeStableSpot(zeroForOne: boolean, reserve0: bigint, reserve1: bigint, dec0: bigint, dec1: bigint): number {
  const x = Number(reserve0) / Number(dec0);
  const y = Number(reserve1) / Number(dec1);
  if (x <= 0 || y <= 0) return 0;
  const dydx = (3 * x * x * y + y * y * y) / (x * x * x + 3 * x * y * y); // whole token1 per whole token0
  const raw = (dydx * Number(dec1)) / Number(dec0);
  return zeroForOne ? raw : 1 / raw;
}
