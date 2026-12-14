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
  recoverTransactionAddress,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { simulateBlocks } from 'viem/actions';
import { UNIFIED_EXECUTOR_ABI } from '../core/executorAbi.js';

export interface SimRequest {
  from: Address;
  to: Address;
  data: Hex;
  blockTag?: 'latest' | 'pending';
  /**
   * A transaction that will land just before ours (a sequencer-feed tx not yet in a block, TODO §6).
   * When set, both run in one eth_simulateV1 block: first it, then ours.
   */
  preceding?: { from: Address; to: Address | null; data: Hex; value: bigint; gas: bigint; raw?: Hex };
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
    if (req.preceding) return this.simulateAfter(req, req.preceding);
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

  /** Ours after `pre` in one simulated block. The node must support eth_simulateV1. */
  private async simulateAfter(req: SimRequest, pre: NonNullable<SimRequest['preceding']>): Promise<SimResult> {
    try {
      const from =
        pre.from === zeroAddress && pre.raw
          ? await recoverTransactionAddress({ serializedTransaction: pre.raw as never })
          : pre.from;
      const [blk] = await simulateBlocks(this.client, {
        blockTag: req.blockTag ?? 'latest',
        blocks: [
          {
            calls: [
              { account: from, to: pre.to, data: pre.data, value: pre.value, gas: pre.gas },
              { account: req.from, to: req.to, data: req.data },
            ],
          },
        ],
      });
      const [first, ours] = blk?.calls ?? [];
      if (!first || first.status !== 'success') return { ok: false, error: 'the feed transaction itself fails in simulation' };
      if (!ours) return { ok: false, error: 'no result for our call' };
      if (ours.status !== 'success') {
        const err = (ours as { error?: unknown }).error;
        return { ok: false, ...describeRevert(err ?? new Error('reverted after the feed transaction')) };
      }
      const profit = decodeFunctionResult({ abi: UNIFIED_EXECUTOR_ABI, functionName: 'execute', data: ours.data }) as bigint;
      return { ok: true, profit, gasUsed: ours.gasUsed };
    } catch (e) {
      return { ok: false, error: `simulate after feed tx: ${describeRevert(e).error}` };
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
