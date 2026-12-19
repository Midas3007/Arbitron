/**
 * Maps the validated engine env to the broadcaster config, so the settings in .env are the single
 * source of truth for every money/speed parameter.
 */
import type { EngineEnv } from '../config/env.js';
import type { BidPolicy } from './bidPolicy.js';
import type { BroadcasterConfig } from './txBroadcaster.js';

const gwei = (g: number): bigint => BigInt(Math.round(g * 1e9));

export function broadcasterConfigFromEnv(env: EngineEnv): BroadcasterConfig {
  return {
    dryRun: env.DRY_RUN,
    minProfitUsd: env.MIN_PROFIT_USD,
    maxProfitShareBps: env.PRIORITY_FEE_MAX_PROFIT_SHARE_BPS,
    maxPriorityFeePerGas: gwei(env.MAX_PRIORITY_FEE_GWEI),
    minPriorityFeePerGas: gwei(env.MIN_PRIORITY_FEE_GWEI),
    maxFeePerGas: gwei(env.MAX_FEE_GWEI),
    gasBufferBps: env.GAS_BUFFER_BPS,
    deadlineSec: env.TX_DEADLINE_SEC,
    replaceAfterMs: env.TX_REPLACE_AFTER_MS,
    maxBumps: env.TX_MAX_BUMPS,
    stuckTimeoutMs: env.TX_STUCK_TIMEOUT_MS,
    tipMode: env.TIP_MODE,
    useMeasuredGas: env.USE_MEASURED_GAS,
    priceCheckToleranceBps: env.PRICE_CHECK_TOLERANCE_BPS,
    uncheckedMaxPriorityFeePerGas: env.UNCHECKED_MAX_PRIORITY_FEE_GWEI === undefined ? undefined : gwei(env.UNCHECKED_MAX_PRIORITY_FEE_GWEI),
    bidPolicy: bidPolicyFromEnv(env),
    maxRouteGas: env.MAX_ROUTE_GAS > 0 ? BigInt(env.MAX_ROUTE_GAS) : undefined,
    feedFastSend:
      (env.ARBITRUM_FEED_TRADING && env.FEED_FAST_SEND) || env.FAST_SEND_BLOCK
        ? {
            maxRevertUsdPerDay: env.FEED_FAST_MAX_REVERT_USD_PER_DAY,
            blockTriggered: env.FAST_SEND_BLOCK,
            allowUnchecked: env.FAST_SEND_ALLOW_UNCHECKED,
          }
        : undefined,
  };
}

export function bidPolicyFromEnv(env: EngineEnv): BidPolicy {
  const t = [env.TIP_TIER_MID_GAP_USD, env.TIP_TIER_BIG_GAP_USD, env.TIP_TIER_FLOOR_GWEI, env.TIP_TIER_MID_GWEI];
  const [start, end] = env.TIP_NIGHT_HOURS_UTC.split('-').map(Number) as [number, number];
  return {
    contestedShareBps: env.TIP_SHARE_CONTESTED_BPS,
    quietShareBps: env.TIP_SHARE_QUIET_BPS,
    contestedWindowMs: env.TIP_CONTESTED_WINDOW_MIN * 60_000,
    rivalSkipCostPct: env.RIVAL_SKIP_COST_PCT,
    tiers: t.every((x) => x !== undefined)
      ? { midGapUsd: env.TIP_TIER_MID_GAP_USD!, bigGapUsd: env.TIP_TIER_BIG_GAP_USD!, floorCapWei: gwei(env.TIP_TIER_FLOOR_GWEI!), midCapWei: gwei(env.TIP_TIER_MID_GWEI!) }
      : undefined,
    night: env.TIP_NIGHT_CAP_GWEI === undefined ? undefined : { startHourUtc: start % 24, endHourUtc: end % 24, capWei: gwei(env.TIP_NIGHT_CAP_GWEI) },
  };
}
