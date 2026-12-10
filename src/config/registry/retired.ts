/**
 * Retired executor contracts, per chain. When a new UnifiedExecutor is deployed:
 *   1. pause the old one and withdraw anything left (owner),
 *   2. add its address here,
 *   3. point <CHAIN>_EXECUTOR_ADDRESS at the new one (engine AND signer env).
 * The engine refuses to start, and the signer refuses to sign, for any address on this list,
 * so a stale env file can never send trades to an old contract.
 */
import type { Address } from 'viem';
import type { ChainKey } from '../types.js';

export const RETIRED_EXECUTORS: Record<ChainKey, readonly Address[]> = {
  base: [],
  arbitrum: [],
  polygon: [],
  optimism: [],
  avalanche: [],
};

export function isRetiredExecutor(chain: ChainKey, executor: Address): boolean {
  return RETIRED_EXECUTORS[chain].some((a) => a.toLowerCase() === executor.toLowerCase());
}
