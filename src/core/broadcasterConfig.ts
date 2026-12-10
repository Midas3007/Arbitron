/**
 * Maps the validated engine env to the broadcaster config, so the settings in .env are the single
 * source of truth for every money/speed parameter.
 */
import type { EngineEnv } from '../config/env.js';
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
  };
}
