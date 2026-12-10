/**
 * Fee bidding per ordering model. Pure functions, unit tested.
 *
 * priority-fee (Base, OP): the sequencer orders by priority fee per gas, so the tip is the bid.
 *   tip = min(cap, shareBps * (profit - baseCost) / gasUsed). We never bid more than a share of
 *   the net edge, so a won auction is still profitable by construction.
 * fcfs-timeboost (Arbitrum): ordering is first-come-first-served (outside the express lane);
 *   the priority fee buys nothing, so tip = 0 and latency is what matters.
 * public-mempool (Polygon, Avalanche): same tip logic as priority-fee; submit privately where possible.
 */
import type { OrderingModel } from '../config/types.js';

export interface BidInput {
  ordering: OrderingModel;
  /** Simulated gross profit converted to native wei. */
  profitWei: bigint;
  gasUsed: bigint;
  baseFee: bigint;
  l1FeeWei: bigint;
  /** Max share of the pre-tip net edge given to the tip, in bps. */
  maxProfitShareBps: number;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  /** Floor tip so we aren't the last tx in a block on priority-fee chains. */
  minPriorityFeePerGas?: bigint;
  /** Gas limit = gasUsed * (10000 + bufferBps) / 10000. */
  gasBufferBps?: number;
  /**
   * 'edge-share' (default, current behaviour): tip = share × (profit − base cost) / gas.
   *   Total paid = base + share × (profit − base), which is MORE than `share` of gross when the
   *   base cost is a big part of a small gap.
   * 'all-in' (field notes §2.2): base fee + tip together = share × profit.
   *   tip = (share × profit − base cost) / gas, never negative.
   */
  mode?: 'edge-share' | 'all-in';
  /**
   * Gas the tx is expected to actually burn (rolling median of real fills, field notes §2.1).
   * Bids are per gas, so dividing by an overestimate (eth_estimateGas runs ~5-10% high) under-bids.
   * Defaults to gasUsed.
   */
  gasBurnt?: bigint;
  /** Hard tip cap for trades sent without an on-chain pre-swap price check (field notes §2.6). */
  uncheckedMaxPriorityFeePerGas?: bigint;
}

export interface Bid {
  gasLimit: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  /** Expected cost if included at the current base fee. */
  expectedCostWei: bigint;
  /** profitWei - expectedCostWei. */
  expectedNetWei: bigint;
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

export function computeBid(i: BidInput): Bid {
  const gasLimit = (i.gasUsed * BigInt(10_000 + (i.gasBufferBps ?? 2_500))) / 10_000n;
  const burnt = i.gasBurnt ?? i.gasUsed;
  const baseCost = burnt * i.baseFee + i.l1FeeWei;
  const edge = i.profitWei - baseCost;
  const share = BigInt(i.maxProfitShareBps);

  let tip = 0n;
  if (i.ordering !== 'fcfs-timeboost' && edge > 0n && burnt > 0n) {
    if (i.mode === 'all-in') {
      const budget = (i.profitWei * share) / 10_000n - baseCost;
      tip = budget > 0n ? budget / burnt : 0n;
    } else {
      tip = (edge * share) / 10_000n / burnt;
    }
    tip = max(tip, i.minPriorityFeePerGas ?? 0n);
    tip = min(tip, i.maxPriorityFeePerGas);
    if (i.uncheckedMaxPriorityFeePerGas !== undefined) tip = min(tip, i.uncheckedMaxPriorityFeePerGas);
  }

  // Headroom for base-fee movement: 2x on priority-fee chains, 1.5x on Arbitrum (base fee is
  // nearly flat and unused headroom is never charged anyway).
  const headroom = i.ordering === 'fcfs-timeboost' ? (i.baseFee * 3n) / 2n : i.baseFee * 2n;
  let maxFee = headroom + tip;
  if (maxFee > i.maxFeePerGas) maxFee = i.maxFeePerGas;
  if (tip > maxFee) tip = maxFee;

  const expectedCostWei = burnt * min(i.baseFee + tip, maxFee) + i.l1FeeWei;
  return { gasLimit, maxPriorityFeePerGas: tip, maxFeePerGas: maxFee, expectedCostWei, expectedNetWei: i.profitWei - expectedCostWei };
}

/** Replacement fees: geth/op-geth/nitro require >= +10% on both fields; we use +12.5%. */
export function bumpFees(
  prev: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
  caps: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
  bumpBps = 1_250,
): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | null {
  const up = (x: bigint) => (x * BigInt(10_000 + bumpBps)) / 10_000n + 1n;
  const maxFeePerGas = up(prev.maxFeePerGas);
  const maxPriorityFeePerGas = up(prev.maxPriorityFeePerGas);
  // A replacement above the caps can't be signed; the caller abandons instead.
  if (maxFeePerGas > caps.maxFeePerGas || maxPriorityFeePerGas > caps.maxPriorityFeePerGas) return null;
  return { maxFeePerGas, maxPriorityFeePerGas };
}
