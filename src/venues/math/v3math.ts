/**
 * Exact bigint ports of Uniswap V3/V4 core math (TickMath, FullMath, SqrtPriceMath, SwapMath).
 * Slipstream and PancakeSwap V3 use the same math. Exact-input only: that is all the executor does.
 * Pure: no I/O. Checked against the on-chain quoters by scripts/verify-math.ts.
 */
export const Q96 = 1n << 96n;
const Q32 = 1n << 32n;
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT160 = (1n << 160n) - 1n;
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
export const MIN_SQRT_RATIO = 4295128739n;
export const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;
export const FEE_DENOM = 1_000_000n;

export const mulDiv = (a: bigint, b: bigint, d: bigint): bigint => (a * b) / d;
export const mulDivUp = (a: bigint, b: bigint, d: bigint): bigint => {
  const p = a * b;
  return p / d + (p % d === 0n ? 0n : 1n);
};
const divUp = (a: bigint, b: bigint): bigint => a / b + (a % b === 0n ? 0n : 1n);

const TICK_MULS: readonly [number, bigint][] = [
  [0x2, 0xfff97272373d413259a46990580e213an],
  [0x4, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000, 0x48a170391f7dc42444e8fa2n],
];

const sqrtCache = new Map<number, bigint>();

export function getSqrtRatioAtTick(tick: number): bigint {
  const hit = sqrtCache.get(tick);
  if (hit !== undefined) return hit;
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error(`tick out of range: ${tick}`);
  const abs = Math.abs(tick);
  let ratio = abs & 1 ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  for (const [bit, mul] of TICK_MULS) if (abs & bit) ratio = (ratio * mul) >> 128n;
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  const r = (ratio >> 32n) + (ratio % Q32 === 0n ? 0n : 1n);
  if (sqrtCache.size > 100_000) sqrtCache.clear();
  sqrtCache.set(tick, r);
  return r;
}

export function getAmount0Delta(a: bigint, b: bigint, liquidity: bigint, roundUp: boolean): bigint {
  if (a > b) [a, b] = [b, a];
  const n1 = liquidity << 96n;
  const n2 = b - a;
  return roundUp ? divUp(mulDivUp(n1, n2, b), a) : mulDiv(n1, n2, b) / a;
}

export function getAmount1Delta(a: bigint, b: bigint, liquidity: bigint, roundUp: boolean): bigint {
  if (a > b) [a, b] = [b, a];
  return roundUp ? mulDivUp(liquidity, b - a, Q96) : mulDiv(liquidity, b - a, Q96);
}

function nextSqrtFromAmount0Up(sqrtP: bigint, liquidity: bigint, amount: bigint): bigint {
  if (amount === 0n) return sqrtP;
  const n1 = liquidity << 96n;
  const product = amount * sqrtP;
  if (product <= MAX_UINT256) {
    const denominator = n1 + product;
    if (denominator <= MAX_UINT256 && denominator >= n1) return mulDivUp(n1, sqrtP, denominator);
  }
  return divUp(n1, n1 / sqrtP + amount);
}

function nextSqrtFromAmount1Down(sqrtP: bigint, liquidity: bigint, amount: bigint): bigint {
  const quotient = amount <= MAX_UINT160 ? (amount << 96n) / liquidity : mulDiv(amount, Q96, liquidity);
  return sqrtP + quotient;
}

export function getNextSqrtPriceFromInput(sqrtP: bigint, liquidity: bigint, amountIn: bigint, zeroForOne: boolean): bigint {
  return zeroForOne ? nextSqrtFromAmount0Up(sqrtP, liquidity, amountIn) : nextSqrtFromAmount1Down(sqrtP, liquidity, amountIn);
}

export interface StepResult {
  sqrtNext: bigint;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
}

/** SwapMath.computeSwapStep for exact input (amountRemaining > 0). `fee` in pips (1e6 = 100%). */
export function computeSwapStep(current: bigint, target: bigint, liquidity: bigint, amountRemaining: bigint, fee: bigint): StepResult {
  const zeroForOne = current >= target;
  const lessFee = mulDiv(amountRemaining, FEE_DENOM - fee, FEE_DENOM);
  let amountIn = zeroForOne ? getAmount0Delta(target, current, liquidity, true) : getAmount1Delta(current, target, liquidity, true);
  const sqrtNext = lessFee >= amountIn ? target : getNextSqrtPriceFromInput(current, liquidity, lessFee, zeroForOne);
  const max = sqrtNext === target;
  let amountOut: bigint;
  if (zeroForOne) {
    if (!max) amountIn = getAmount0Delta(sqrtNext, current, liquidity, true);
    amountOut = getAmount1Delta(sqrtNext, current, liquidity, false);
  } else {
    if (!max) amountIn = getAmount1Delta(current, sqrtNext, liquidity, true);
    amountOut = getAmount0Delta(current, sqrtNext, liquidity, false);
  }
  const feeAmount = !max ? amountRemaining - amountIn : fee === FEE_DENOM ? amountIn : mulDivUp(amountIn, fee, FEE_DENOM - fee);
  return { sqrtNext, amountIn, amountOut, feeAmount };
}

/** floor(tick / spacing), as TickBitmap compresses ticks. */
export const compress = (tick: number, spacing: number): number => Math.floor(tick / spacing);

export interface ConcentratedState {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  /** Total swap fee in pips, as the swap loop applies it (V4: protocol + lp combined). */
  fee: bigint;
  tickSpacing: number;
  /** Initialized ticks (multiples of tickSpacing) -> liquidityNet, for every bitmap word in [wordLo, wordHi]. */
  ticks: ReadonlyMap<number, bigint>;
  /** Sorted ascending copy of ticks' keys (kept in sync by the watcher). */
  sortedTicks: readonly number[];
  wordLo: number;
  wordHi: number;
}

/** Largest/smallest element of a sorted array satisfying a bound (binary search). */
function lastAtMost(sorted: readonly number[], x: number): number | undefined {
  let lo = 0;
  let hi = sorted.length - 1;
  let ans: number | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! <= x) {
      ans = sorted[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}
function firstAtLeast(sorted: readonly number[], x: number): number | undefined {
  let lo = 0;
  let hi = sorted.length - 1;
  let ans: number | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! >= x) {
      ans = sorted[mid];
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return ans;
}

/**
 * TickBitmap.nextInitializedTickWithinOneWord over the loaded tick set.
 * Returns null when the word it would search is outside the loaded range (unknown liquidity).
 */
export function nextTickWithinWord(s: ConcentratedState, tick: number, lte: boolean): { next: number; initialized: boolean } | null {
  const ts = s.tickSpacing;
  const c = compress(tick, ts);
  if (lte) {
    const word = c >> 8;
    if (word < s.wordLo || word > s.wordHi) return null;
    const bitPos = c - word * 256;
    const lowest = (c - bitPos) * ts;
    const t = lastAtMost(s.sortedTicks, c * ts);
    if (t !== undefined && t >= lowest) return { next: t, initialized: true };
    return { next: lowest, initialized: false };
  }
  const c1 = c + 1;
  const word = c1 >> 8;
  if (word < s.wordLo || word > s.wordHi) return null;
  const bitPos = c1 - word * 256;
  const highest = (c1 + (255 - bitPos)) * ts;
  const t = firstAtLeast(s.sortedTicks, c1 * ts);
  if (t !== undefined && t <= highest) return { next: t, initialized: true };
  return { next: highest, initialized: false };
}

export interface SwapStateResult {
  amountOut: bigint;
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
}

/**
 * The pool's swap loop for exact input, returning both the output amount and the exact post-swap
 * price/tick/liquidity state (used for zero-RPC local prediction of sequencer-feed swaps).
 * Returns null if the swap would walk past the loaded tick words or hit the price limit with input left over.
 */
export function swapExactInWithState(
  s: ConcentratedState,
  zeroForOne: boolean,
  amountIn: bigint,
  fee: bigint = s.fee,
  sqrtPriceLimitX96?: bigint,
): SwapStateResult | null {
  if (amountIn <= 0n) return { amountOut: 0n, sqrtPriceX96: s.sqrtPriceX96, tick: s.tick, liquidity: s.liquidity };
  let remaining = amountIn;
  let out = 0n;
  let sqrtP = s.sqrtPriceX96;
  let tick = s.tick;
  let liquidity = s.liquidity;
  const hardLimit = zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n;
  const limit =
    sqrtPriceLimitX96 && sqrtPriceLimitX96 > 0n
      ? zeroForOne
        ? sqrtPriceLimitX96 > hardLimit
          ? sqrtPriceLimitX96
          : hardLimit
        : sqrtPriceLimitX96 < hardLimit
          ? sqrtPriceLimitX96
          : hardLimit
      : hardLimit;
  if (zeroForOne ? limit >= sqrtP : limit <= sqrtP) return null;
  for (let guard = 0; remaining > 0n; guard++) {
    if (sqrtP === limit || guard > 10_000) return null;
    const nt = nextTickWithinWord(s, tick, zeroForOne);
    if (!nt) return null;
    const tickNext = Math.min(Math.max(nt.next, MIN_TICK), MAX_TICK);
    const sqrtNextTick = getSqrtRatioAtTick(tickNext);
    const target = zeroForOne ? (sqrtNextTick < limit ? limit : sqrtNextTick) : sqrtNextTick > limit ? limit : sqrtNextTick;
    const step = computeSwapStep(sqrtP, target, liquidity, remaining, fee);
    sqrtP = step.sqrtNext;
    remaining -= step.amountIn + step.feeAmount;
    out += step.amountOut;
    if (sqrtP === sqrtNextTick) {
      if (nt.initialized) {
        const net = s.ticks.get(tickNext) ?? 0n;
        liquidity += zeroForOne ? -net : net;
        if (liquidity < 0n) return null;
      }
      tick = zeroForOne ? tickNext - 1 : tickNext;
    } else if (remaining > 0n) {
      return null; // stopped at the price limit with input left over
    } else {
      // Price stopped inside [tickNext, current]: keep tick consistent when sqrtP stayed within current tick range.
      tick = tickAtSqrtPriceApprox(sqrtP, tick);
    }
  }
  return { amountOut: out, sqrtPriceX96: sqrtP, tick, liquidity };
}

/** Exact tick for `sqrtP` using local search from `hint` (usually 0-2 steps, falls back to binary search). */
function tickAtSqrtPriceApprox(sqrtP: bigint, hint: number): number {
  let lo = MIN_TICK;
  let hi = MAX_TICK;
  // Fast check: still in the same tick?
  if (hint >= MIN_TICK && hint < MAX_TICK) {
    const a = getSqrtRatioAtTick(hint);
    const b = getSqrtRatioAtTick(hint + 1);
    if (sqrtP >= a && sqrtP < b) return hint;
    if (sqrtP >= b) lo = hint + 1;
    else hi = hint - 1;
  }
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (getSqrtRatioAtTick(mid) <= sqrtP) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The pool's swap loop for exact input. Returns null if the swap would walk past the loaded
 * tick words (we don't know the liquidity there) or past the price limits (partial fill: the
 * executor reverts on partial fills).
 */
export function swapExactIn(s: ConcentratedState, zeroForOne: boolean, amountIn: bigint, fee: bigint = s.fee): bigint | null {
  if (amountIn <= 0n) return 0n;
  let remaining = amountIn;
  let out = 0n;
  let sqrtP = s.sqrtPriceX96;
  let tick = s.tick;
  let liquidity = s.liquidity;
  const limit = zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n;
  for (let guard = 0; remaining > 0n; guard++) {
    if (sqrtP === limit || guard > 10_000) return null;
    const nt = nextTickWithinWord(s, tick, zeroForOne);
    if (!nt) return null;
    const tickNext = Math.min(Math.max(nt.next, MIN_TICK), MAX_TICK);
    const sqrtNextTick = getSqrtRatioAtTick(tickNext);
    const target = zeroForOne ? (sqrtNextTick < limit ? limit : sqrtNextTick) : sqrtNextTick > limit ? limit : sqrtNextTick;
    const step = computeSwapStep(sqrtP, target, liquidity, remaining, fee);
    sqrtP = step.sqrtNext;
    remaining -= step.amountIn + step.feeAmount;
    out += step.amountOut;
    if (sqrtP === sqrtNextTick) {
      if (nt.initialized) {
        const net = s.ticks.get(tickNext) ?? 0n;
        liquidity += zeroForOne ? -net : net;
        if (liquidity < 0n) return null;
      }
      tick = zeroForOne ? tickNext - 1 : tickNext;
    } else if (remaining > 0n) {
      return null; // stopped at the price limit with input left over
    }
  }
  return out;
}

/** V4: combined swap fee from the packed directional protocol fee and the lp fee (ProtocolFeeLibrary). */
export function v4SwapFee(protocolFee: number, lpFee: number, zeroForOne: boolean): bigint {
  const pf = BigInt(zeroForOne ? protocolFee & 0xfff : (protocolFee >> 12) & 0xfff);
  const lp = BigInt(lpFee);
  return pf === 0n ? lp : pf + lp - (pf * lp) / FEE_DENOM;
}
