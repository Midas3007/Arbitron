/**
 * L1 data-fee estimation and execution cost accounting.
 *
 *   OP Stack (Base, OP):  GasPriceOracle.getL1Fee(unsigned RLP tx) -> wei, charged on top of L2 gas.
 *   Arbitrum:             the L1 component is folded into gasUsed. eth_estimateGas already includes
 *                         it, so nothing is added; NodeInterface.gasEstimateL1Component is exposed
 *                         for diagnostics / accounting.
 */
import { parseAbi, serializeTransaction, type Address, type Hex, type PublicClient } from 'viem';
import type { L1FeeModel } from '../config/types.js';

const GAS_PRICE_ORACLE_ABI = parseAbi(['function getL1Fee(bytes) view returns (uint256)']);
const NODE_INTERFACE_ABI = parseAbi([
  'function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)',
]);

export interface L1FeeInput {
  chainId: number;
  to: Address;
  data: Hex;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** Extra wei charged for L1 data on top of gasUsed * effectiveGasPrice. */
export async function estimateL1Fee(client: PublicClient, model: L1FeeModel, tx: L1FeeInput): Promise<bigint> {
  if (model.kind !== 'opStack') return 0n;
  const unsigned = serializeTransaction({ type: 'eip1559', ...tx, value: 0n });
  return client.readContract({ address: model.gasPriceOracle, abi: GAS_PRICE_ORACLE_ABI, functionName: 'getL1Fee', args: [unsigned] });
}

/** Arbitrum: the L1 share of gas (already inside eth_estimateGas). */
export async function arbitrumL1Gas(
  client: PublicClient,
  nodeInterface: Address,
  to: Address,
  data: Hex,
): Promise<{ gasForL1: bigint; baseFee: bigint; l1BaseFeeEstimate: bigint }> {
  const { result } = await client.simulateContract({
    address: nodeInterface,
    abi: NODE_INTERFACE_ABI,
    functionName: 'gasEstimateL1Component',
    args: [to, false, data],
  });
  const [gasForL1, baseFee, l1BaseFeeEstimate] = result;
  return { gasForL1, baseFee, l1BaseFeeEstimate };
}

export interface CostBreakdown {
  gasUsed: bigint;
  /** baseFee + tip, capped by maxFeePerGas. */
  effectiveGasPrice: bigint;
  l2FeeWei: bigint;
  l1FeeWei: bigint;
  totalWei: bigint;
}

export function costBreakdown(gasUsed: bigint, baseFee: bigint, tip: bigint, maxFee: bigint, l1FeeWei: bigint): CostBreakdown {
  const price = baseFee + tip < maxFee ? baseFee + tip : maxFee;
  const l2FeeWei = gasUsed * price;
  return { gasUsed, effectiveGasPrice: price, l2FeeWei, l1FeeWei, totalWei: l2FeeWei + l1FeeWei };
}

/**
 * Background-refreshed OP Stack L1 fee cache.
 *
 * Calling `GasPriceOracle.getL1Fee` sequentially after simulation adds a full RPC round trip
 * (~50-200 ms on free RPCs) to every Base/OP trade even though the L1 data fee is tiny (~1.5e-9 ETH)
 * and changes slowly with L1 blocks (~12 s). Refreshing one representative probe payload in the
 * background every 15-30 s lets `TxBroadcaster.assess()` price the L1 fee in 0 ms (0 RPC calls),
 * with a +15% safety cushion and automatic fallback when stale.
 */
export class OpL1FeeCache {
  private sampleFee?: bigint;
  private updatedAt = 0;
  private static readonly SAMPLE_BYTES = 800;
  private static readonly SAMPLE_TX: Hex = `0x${'ab'.repeat(OpL1FeeCache.SAMPLE_BYTES)}` as Hex;

  constructor(
    private readonly client: PublicClient,
    private readonly model: L1FeeModel,
    private readonly maxAgeMs = 120_000,
    private readonly clock: () => number = Date.now,
  ) {}

  async refresh(): Promise<void> {
    if (this.model.kind !== 'opStack') return;
    const fee = await this.client.readContract({
      address: this.model.gasPriceOracle,
      abi: GAS_PRICE_ORACLE_ABI,
      functionName: 'getL1Fee',
      args: [OpL1FeeCache.SAMPLE_TX],
    });
    this.sampleFee = fee;
    this.updatedAt = this.clock();
  }

  /** Synchronous L1 fee estimate scaled by calldata length (+15% cushion), or undefined if cold/stale. */
  estimate(dataHex: Hex): bigint | undefined {
    if (this.model.kind !== 'opStack') return 0n;
    if (this.sampleFee === undefined || this.clock() - this.updatedAt > this.maxAgeMs) return undefined;
    const bytes = Math.max(100, Math.floor((dataHex.length - 2) / 2) + 120);
    return (this.sampleFee * BigInt(bytes) * 115n) / (BigInt(OpL1FeeCache.SAMPLE_BYTES) * 100n) + 1n;
  }
}
