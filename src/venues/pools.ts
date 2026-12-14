/**
 * Pool model shared by the watcher (which keeps state fresh) and the engine (which prices routes).
 *
 * Every pool is a pair of directed edges token0->token1 / token1->token0. A v4 pool whose currency
 * is native ETH is modelled with WETH as the token, matching the executor (it wraps/unwraps).
 */
import type { Address, Hex } from 'viem';
import { hopData, VENUE, type V4PoolKey } from '../core/planCodec.js';
import { aerodromeStableOut, aerodromeStableSpot, aerodromeVolatileOut, v2AmountOut } from './math/v2math.js';
import { swapExactIn, swapExactInWithState, v4SwapFee, type ConcentratedState } from './math/v3math.js';

export type PoolKind = 'uniV2' | 'aeroV2' | 'uniV3' | 'pancakeV3' | 'slipstream' | 'uniV4' | 'algebra' | 'camelotV2';

/** algebra (Camelot V3): its tick bitmap is over raw ticks, so the engine models it with tickSpacing 1. */
export const CL_KINDS: readonly PoolKind[] = ['uniV3', 'pancakeV3', 'slipstream', 'uniV4', 'algebra'];
export const isCl = (k: PoolKind): boolean => CL_KINDS.includes(k);

export interface PoolMeta {
  /** Lower-cased unique id: pool address, or the v4 pseudo-address (last 20 bytes of the pool id). */
  id: string;
  kind: PoolKind;
  /** Address used in Hop.pool (v4: the pseudo-address; the executor ignores it for v4 hops). */
  address: Address;
  token0: Address;
  token1: Address;
  /** Executor venue id and venue key (factory / CREATE2 deployer / PoolManager). */
  venue: number;
  venueKey: Address;
  hopData: Hex;
  /** Aerodrome only: a stable (x^3y + xy^3) pool rather than a volatile one. */
  stable?: boolean;
  /** Fee tier (pips) for V3-likes and v4, bps for V2; informational. */
  feeTier: number;
  tickSpacing?: number;
  v4?: { poolId: Hex; key: V4PoolKey };
}

export interface V2State {
  type: 'v2';
  reserve0: bigint;
  reserve1: bigint;
  /** Uniswap V2: fee bps. Aerodrome: factory.getFee() units (denominator 10_000). Camelot V2: token0-in fee, of 100_000. */
  fee: bigint;
  /** Camelot V2 only: token1-in fee, of 100_000 (fees are per direction). */
  fee1?: bigint;
  /** Aerodrome stable pools only: 10**decimals of token0 / token1 (curve x^3y + xy^3). */
  stable?: { dec0: bigint; dec1: bigint };
}

export interface ClState extends ConcentratedState {
  type: 'cl';
  /** Direction-specific fee (v4 protocol fee is directional); equal for V3-likes. */
  fee0to1: bigint;
  fee1to0: bigint;
  /** v4 only: raw fee fields from StateView, kept for reconciliation. */
  protocolFee?: number;
  lpFee?: number;
}

export type PoolState = V2State | ClState;

export interface Pool {
  meta: PoolMeta;
  state: PoolState | null;
  /** Block the state is valid at. */
  block: bigint;
  updatedAtMs: number;
  /** True while a refetch is pending (state may be behind the chain). */
  dirty: boolean;
}

export function directionOf(meta: PoolMeta, tokenIn: Address): boolean {
  if (tokenIn.toLowerCase() === meta.token0.toLowerCase()) return true;
  if (tokenIn.toLowerCase() === meta.token1.toLowerCase()) return false;
  throw new Error(`${tokenIn} is not in pool ${meta.id}`);
}

/** Exact output for an exact input, or null when the loaded state can't answer it. */
export function amountOut(pool: Pool, zeroForOne: boolean, amountIn: bigint): bigint | null {
  const s = pool.state;
  if (!s) return null;
  if (s.type === 'v2') {
    if (s.stable) return aerodromeStableOut(amountIn, zeroForOne, s.reserve0, s.reserve1, s.stable.dec0, s.stable.dec1, s.fee);
    const [rin, rout] = zeroForOne ? [s.reserve0, s.reserve1] : [s.reserve1, s.reserve0];
    if (pool.meta.kind === 'camelotV2') return camelotVolatileOut(amountIn, rin, rout, zeroForOne ? s.fee : (s.fee1 ?? s.fee));
    return pool.meta.kind === 'aeroV2' ? aerodromeVolatileOut(amountIn, rin, rout, s.fee) : v2AmountOut(amountIn, rin, rout, s.fee);
  }
  return swapExactIn(s, zeroForOne, amountIn, zeroForOne ? s.fee0to1 : s.fee1to0);
}

/**
 * Simulates an exact-input swap on `pool` locally, returning both the output amount and the exact
 * resulting PoolState (reserves for V2, sqrtPriceX96/tick/liquidity for CL). Returns null if the
 * state can't answer or the swap would fail (e.g. zero output, out-of-window ticks, limit hit).
 */
export function simulatePoolSwap(
  pool: Pick<Pool, 'meta' | 'state'>,
  zeroForOne: boolean,
  amountIn: bigint,
  sqrtPriceLimitX96?: bigint,
): { amountOut: bigint; nextState: PoolState } | null {
  const s = pool.state;
  if (!s || amountIn <= 0n) return null;
  if (s.type === 'v2') {
    const out = amountOut(pool as Pool, zeroForOne, amountIn);
    if (out === null || out <= 0n) return null;
    if (zeroForOne) {
      if (out >= s.reserve1) return null;
      return { amountOut: out, nextState: { ...s, reserve0: s.reserve0 + amountIn, reserve1: s.reserve1 - out } };
    }
    if (out >= s.reserve0) return null;
    return { amountOut: out, nextState: { ...s, reserve0: s.reserve0 - out, reserve1: s.reserve1 + amountIn } };
  }
  const r = swapExactInWithState(s, zeroForOne, amountIn, zeroForOne ? s.fee0to1 : s.fee1to0, sqrtPriceLimitX96);
  if (!r || r.amountOut <= 0n) return null;
  return {
    amountOut: r.amountOut,
    nextState: { ...s, sqrtPriceX96: r.sqrtPriceX96, tick: r.tick, liquidity: r.liquidity },
  };
}

const TWO96 = 2 ** 96;

/** Marginal output per unit input after fee, in raw units (float; for screening only). */
export function spotRate(pool: Pool, zeroForOne: boolean): number {
  const s = pool.state;
  if (!s) return 0;
  if (s.type === 'v2') {
    if (s.reserve0 === 0n || s.reserve1 === 0n) return 0;
    const keep = pool.meta.kind === 'camelotV2' ? 1 - Number(zeroForOne ? s.fee : (s.fee1 ?? s.fee)) / 100_000 : 1 - Number(s.fee) / 10_000;
    if (s.stable) return aerodromeStableSpot(zeroForOne, s.reserve0, s.reserve1, s.stable.dec0, s.stable.dec1) * keep;
    const r = Number(s.reserve1) / Number(s.reserve0);
    return (zeroForOne ? r : 1 / r) * keep;
  }
  if (s.liquidity === 0n) return 0;
  const sp = Number(s.sqrtPriceX96) / TWO96;
  const p = sp * sp;
  const keep = 1 - Number(zeroForOne ? s.fee0to1 : s.fee1to0) / 1e6;
  return (zeroForOne ? p : 1 / p) * keep;
}

export function makeClState(fields: Omit<ClState, 'type' | 'fee' | 'sortedTicks'> & { fee?: bigint }): ClState {
  const sortedTicks = [...fields.ticks.keys()].sort((a, b) => a - b);
  return { ...fields, type: 'cl', fee: fields.fee ?? fields.fee0to1, sortedTicks };
}

export function v4State(base: Omit<ClState, 'type' | 'fee' | 'fee0to1' | 'fee1to0' | 'sortedTicks'> & { protocolFee: number; lpFee: number }): ClState {
  return makeClState({ ...base, fee0to1: v4SwapFee(base.protocolFee, base.lpFee, true), fee1to0: v4SwapFee(base.protocolFee, base.lpFee, false) });
}

export const VENUE_OF: Record<PoolKind, number> = {
  uniV2: VENUE.UNIV2,
  aeroV2: VENUE.AERODROME_V2,
  uniV3: VENUE.UNIV3,
  pancakeV3: VENUE.PANCAKE_V3,
  slipstream: VENUE.SLIPSTREAM,
  uniV4: VENUE.UNIV4,
  algebra: VENUE.ALGEBRA,
  camelotV2: VENUE.CAMELOT_V2,
};

/** Camelot V2 volatile pair (CamelotPair._getAmountOut): fee per direction, denominator 100_000. */
export function camelotVolatileOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feePercent: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inWithFee = amountIn * (100_000n - feePercent);
  return (inWithFee * reserveOut) / (reserveIn * 100_000n + inWithFee);
}

export const hopDataFor = {
  v3: (fee: number): Hex => hopData.v3Fee(fee),
  slipstream: (ts: number): Hex => hopData.tickSpacing(ts),
  aero: (): Hex => hopData.aerodrome(false),
  none: (): Hex => hopData.none,
};
