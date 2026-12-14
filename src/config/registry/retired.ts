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
  // 0xE0e6…1Ade (deployed 11 Dec) and 0x27e6…844c (13 Dec): replaced by 0x7276…2DE3 on 14 Dec.
  base: ['0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade', '0x27e6F69C66AEC1295F4Cbcc2A0d841b5C1f6844c'],
  arbitrum: ['0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade', '0x27e6F69C66AEC1295F4Cbcc2A0d841b5C1f6844c'],
  polygon: [],
  optimism: [],
  avalanche: [],
};

export function isRetiredExecutor(chain: ChainKey, executor: Address): boolean {
  return RETIRED_EXECUTORS[chain].some((a) => a.toLowerCase() === executor.toLowerCase());
}
