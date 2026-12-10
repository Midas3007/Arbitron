import { buildAllowlist } from '../../src/config/allowlist.js';
import { FLASH_SOURCE, STRATEGY, VENUE, encodeExecute, hopData, type Plan } from '../../src/core/planCodec.js';
import type { TxRequest } from '../../src/signer/protocol.js';

/** anvil account #0 (public test key). */
export const ANVIL_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
export const ANVIL_ADDR = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;
export const EXECUTOR = '0x1111111111111111111111111111111111111111' as const;
export const NOW = 1_800_000_000;

const a = buildAllowlist('base');
export const WETH = a.tokenMap.WETH!;
export const USDC = a.tokenMap.USDC!;
export const UNIV3_KEY = a.venues.find((v) => v.kind === VENUE.UNIV3)!.key;
export const SLIP_KEY = a.venues.find((v) => v.kind === VENUE.SLIPSTREAM)!.key;
export const ZERO = '0x0000000000000000000000000000000000000000' as const;

export function crossDexPlan(over: Partial<Plan> = {}): Plan {
  return {
    flashSource: FLASH_SOURCE.UNIV4,
    flashNative: false,
    flashToken: USDC,
    flashAmount: 20_000_000_000n,
    minProfit: 1_000_000n,
    deadline: BigInt(NOW + 10),
    hops: [
      { venue: VENUE.UNIV3, venueKey: UNIV3_KEY, pool: ZERO, tokenIn: USDC, tokenOut: WETH, minOut: 1n, data: hopData.v3Fee(500) },
      { venue: VENUE.SLIPSTREAM, venueKey: SLIP_KEY, pool: ZERO, tokenIn: WETH, tokenOut: USDC, minOut: 1n, data: hopData.tickSpacing(100) },
    ],
    extra: '0x',
    ...over,
    checks: over.checks ?? [],
  };
}

export function executeTx(plan: Plan = crossDexPlan(), over: Partial<TxRequest> = {}, strategy: number = STRATEGY.CROSS_DEX): TxRequest {
  return {
    type: 'eip1559',
    chainId: 8453,
    to: EXECUTOR,
    data: encodeExecute(strategy, plan),
    value: 0n,
    nonce: 5,
    gas: 600_000n,
    maxFeePerGas: 20_000_000n,
    maxPriorityFeePerGas: 1_000_000n,
    ...over,
  };
}

export const META = { kind: 'execute', flashToken: { symbol: 'USDC', decimals: 6 }, expectedProfit: 2_000_000n } as const;

export const LIMITS = {
  maxGas: 3_000_000n,
  maxPriorityFeePerGas: 5_000_000_000n,
  maxFeePerGas: 50_000_000_000n,
  maxDeadlineSec: 120,
  allowCancel: true,
};
