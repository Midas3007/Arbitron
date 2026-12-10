/**
 * Rival operators to track (field notes §1: the "race meter"). Keyed by the EOA that SENDS the
 * transactions, because rivals redeploy their contracts every week or two while the sending wallet
 * stays. Contracts are recorded as they're observed, so contract changes show up as upgrades.
 *
 * Empty until the Phase 5 race meter has indexed fills on our venues; entries are added from
 * on-chain observation only, never from claims.
 */
import type { Address } from 'viem';
import type { ChainKey } from '../types.js';

export interface Rival {
  /** Short label for logs and race boards. */
  label: string;
  /** Sending wallets (operators). */
  operators: readonly Address[];
  /** Trading contracts seen so far, oldest first. */
  contracts: readonly { address: Address; firstSeenBlock: bigint }[];
  notes?: string;
}

export const RIVALS: Record<ChainKey, readonly Rival[]> = {
  base: [],
  arbitrum: [],
  polygon: [],
  optimism: [],
  avalanche: [],
};
