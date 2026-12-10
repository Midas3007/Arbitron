/**
 * Why a try ended, in a handful of buckets (field notes §6), from the broadcaster's reason text.
 * Buckets, not free text, so the status line and daily summary can count them.
 */
export type EndReason =
  | 'gap-gone' // simulation reverted: the price moved before we could send
  | 'below-min' // profit after gas under MIN_PROFIT_USD, or not positive
  | 'busy' // in-flight slots full or the route shares a pool with a pending trade
  | 'halted' // circuit breaker or kill switch
  | 'gas-cap' // base fee above the MAX_FEE cap, or the wallet can't cover worst-case gas
  | 'implausible' // sanity ceiling (poisoned pool)
  | 'error' // assessment / RPC failure
  | 'watch-only'
  | 'other';

const RULES: [RegExp, EndReason][] = [
  [/^simulation reverted/, 'gap-gone'],
  [/MIN_PROFIT_USD|simulated profit <= 0|minProfit floor/, 'below-min'],
  [/in flight|in-flight|slot free/, 'busy'],
  [/^circuit breaker|^kill switch/, 'halted'],
  [/MAX_FEE cap|worst-case gas/, 'gas-cap'],
  [/implausible|sanity|poison/i, 'implausible'],
  [/^assessment failed|not in registry/, 'error'],
  [/^watch-only$/, 'watch-only'],
];

export function classifyEnd(reason: string): EndReason {
  for (const [re, r] of RULES) if (re.test(reason)) return r;
  return 'other';
}

/**
 * An included-but-reverted trade, by gas burnt: the pre-swap price check reverts for ~40k gas
 * (measured 19.3k + 21k base on Base); anything heavier failed after swapping.
 */
export function classifyRevert(gasUsed: bigint, cancelled: boolean): 'cancelled' | 'beaten-at-check' | 'reverted-after-swap' {
  if (cancelled) return 'cancelled';
  return gasUsed < 100_000n ? 'beaten-at-check' : 'reverted-after-swap';
}
