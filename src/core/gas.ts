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
