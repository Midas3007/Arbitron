/**
 * Pre-flight simulation. Every transaction is simulated against `latest` immediately before
 * signing; a reverting or unprofitable simulation never reaches the signer.
 *
 * EthCallSimulator: `execute()` returns the realised profit, so one eth_call from the operator
 * wallet yields the exact profit, and eth_estimateGas (run in parallel) yields the gas.
 * On Arbitrum the estimate includes the L1 component. A revm sidecar backend (Phase 5) plugs
 * into the same interface.
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeFunctionData,
  decodeFunctionResult,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { UNIFIED_EXECUTOR_ABI } from '../core/executorAbi.js';

export interface SimRequest {
  from: Address;
  to: Address;
  data: Hex;
  blockTag?: 'latest' | 'pending';
}

export type SimResult =
  | { ok: true; profit: bigint; gasUsed: bigint; blockNumber?: bigint }
  | { ok: false; error: string; errorName?: string };

export interface Simulator {
  simulate(req: SimRequest): Promise<SimResult>;
}

export function describeRevert(e: unknown): { error: string; errorName?: string } {
  if (e instanceof BaseError) {
    const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (reverted?.data?.errorName) {
      return { error: `${reverted.data.errorName}(${(reverted.data.args ?? []).map(String).join(', ')})`, errorName: reverted.data.errorName };
    }
    return { error: e.shortMessage };
  }
  return { error: (e as Error).message };
}

export class EthCallSimulator implements Simulator {
  constructor(private readonly client: PublicClient) {}

  async simulate(req: SimRequest): Promise<SimResult> {
    const blockTag = req.blockTag ?? 'latest';
    try {
      const [call, gas] = await Promise.all([
        this.client.call({ account: req.from, to: req.to, data: req.data, blockTag }),
        this.client.estimateGas({ account: req.from, to: req.to, data: req.data, blockTag }),
      ]);
      if (!call.data) return { ok: false, error: 'empty return data' };
      const profit = decodeFunctionResult({ abi: UNIFIED_EXECUTOR_ABI, functionName: 'execute', data: call.data }) as bigint;
      return { ok: true, profit, gasUsed: gas };
    } catch (e) {
      // Re-run as a contract simulation to get a decoded custom error.
      return { ok: false, ...(await this.decodeError(req, e)) };
    }
  }

  private async decodeError(req: SimRequest, original: unknown): Promise<{ error: string; errorName?: string }> {
    try {
      await this.client.simulateContract({
        account: req.from,
        address: req.to,
        abi: UNIFIED_EXECUTOR_ABI,
        functionName: 'execute',
        args: decodeExecuteArgs(req.data),
      });
    } catch (e) {
      return describeRevert(e);
    }
    return describeRevert(original);
  }
}

function decodeExecuteArgs(data: Hex): readonly [number, Hex] {
  const { args } = decodeFunctionData({ abi: UNIFIED_EXECUTOR_ABI, data });
  return args as readonly [number, Hex];
}
