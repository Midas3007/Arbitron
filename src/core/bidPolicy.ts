/**
 * Per-trade adjustments to the tip, field notes §1, §2.3, §2.4 and §2.7 (TODO §4). Priority-fee
 * chains only (Base): on Arbitrum the tip buys nothing, so none of this applies there.
 *
 * Every part is off unless its setting is given, so with no settings the bid is exactly today's:
 *   - contested / quiet share: a different share of the edge when a rival filled one of the
 *     route's pools recently (contested) or not (quiet).
 *   - rival skip: don't race when rivals on these pools paid more than X% of gross at this gap size
 *     (median of their recent fills). Paying more than they do would lose money; paying less loses.
 *   - tip tiers: a lower tip cap for small gaps, a middle cap for mid gaps, the normal cap for big ones.
 *   - night cap: a separate cap for quiet UTC hours.
 * Pure; unit tested.
 */

export interface BidPolicy {
  contestedShareBps?: number;
  quietShareBps?: number;
  /** How recent a rival fill must be to call a pool contested. */
  contestedWindowMs: number;
  /** Skip when the rivals' median cost on these pools at this gap size is above this % of gross. */
  rivalSkipCostPct?: number;
  tiers?: { midGapUsd: number; bigGapUsd: number; floorCapWei: bigint; midCapWei: bigint };
  night?: { startHourUtc: number; endHourUtc: number; capWei: bigint };
}

export interface BidContext {
  now: number;
  /** Simulated gross profit of this trade, USD. */
  grossUsd: number;
  /** A rival filled one of the route's pools within contestedWindowMs. Undefined: unknown. */
  contested?: boolean;
  /** Median rival cost as % of gross on these pools at this gap size. Undefined: too few fills. */
  rivalCostPct?: number;
}

export interface PolicyResult {
  shareBps: number;
  maxTipWei: bigint;
  /** Set when the trade should not be raced. */
  skip?: string;
  /** What changed, for the log line. Empty when nothing did. */
  notes: string[];
}

export const policyActive = (p: BidPolicy): boolean =>
  p.contestedShareBps !== undefined || p.quietShareBps !== undefined || p.rivalSkipCostPct !== undefined || !!p.tiers || !!p.night;

const inNight = (hour: number, n: { startHourUtc: number; endHourUtc: number }): boolean =>
  n.startHourUtc <= n.endHourUtc ? hour >= n.startHourUtc && hour < n.endHourUtc : hour >= n.startHourUtc || hour < n.endHourUtc;

export function applyBidPolicy(base: { shareBps: number; maxTipWei: bigint }, p: BidPolicy, ctx: BidContext): PolicyResult {
  const notes: string[] = [];
  let shareBps = base.shareBps;
  let maxTipWei = base.maxTipWei;

  if (p.rivalSkipCostPct !== undefined && ctx.rivalCostPct !== undefined && ctx.rivalCostPct > p.rivalSkipCostPct) {
    return { shareBps, maxTipWei, skip: `rivals pay ${ctx.rivalCostPct.toFixed(0)}% of gross here (> ${p.rivalSkipCostPct}%)`, notes };
  }
  if (ctx.contested === true && p.contestedShareBps !== undefined) {
    shareBps = p.contestedShareBps;
    notes.push(`contested share ${shareBps}`);
  } else if (ctx.contested === false && p.quietShareBps !== undefined) {
    shareBps = p.quietShareBps;
    notes.push(`quiet share ${shareBps}`);
  }
  if (p.tiers) {
    const tierCap = ctx.grossUsd < p.tiers.midGapUsd ? p.tiers.floorCapWei : ctx.grossUsd < p.tiers.bigGapUsd ? p.tiers.midCapWei : maxTipWei;
    if (tierCap < maxTipWei) {
      maxTipWei = tierCap;
      notes.push(`tier cap ${tierCap}`);
    }
  }
  if (p.night && inNight(new Date(ctx.now).getUTCHours(), p.night) && p.night.capWei < maxTipWei) {
    maxTipWei = p.night.capWei;
    notes.push(`night cap ${maxTipWei}`);
  }
  return { shareBps, maxTipWei, notes };
}
