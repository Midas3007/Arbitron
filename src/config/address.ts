import { getAddress, type Address } from 'viem';

/**
 * Checksum-normalises an address literal at module load. A typo in a registry
 * address therefore crashes the process on import instead of silently routing
 * funds to the wrong contract.
 */
export function addr(value: string): Address {
  return getAddress(value);
}

export const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

/** Addresses that are identical on every EVM chain they are deployed to. */
export const CANONICAL = {
  multicall3: addr('0xcA11bde05977b3631167028862bE2a173976CA11'),
  permit2: addr('0x000000000022D473030F116dDEE9F6B43aC78BA3'),
  balancerV2Vault: addr('0xBA12222222228d8Ba445958a75a0704d566BF2C8'),
  balancerV3Vault: addr('0xbA1333333333a1BA1108E8412f11850A5C319bA9'),
  /** OP Stack predeploy. */
  opGasPriceOracle: addr('0x420000000000000000000000000000000000000F'),
  /** Arbitrum precompiles. */
  arbGasInfo: addr('0x000000000000000000000000000000000000006C'),
  arbNodeInterface: addr('0x00000000000000000000000000000000000000C8'),
} as const;
