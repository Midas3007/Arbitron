/**
 * Why did a landed trade revert? (audit 12 Dec, M1)
 *
 * A receipt only says "reverted". To tell a lost race from a possible bug we replay the same call
 * with eth_call against the state at the end of the block it landed in. If the gap is gone there,
 * the replay fails with the executor's price-check / profit-floor errors (or Aave's "health factor
 * not below threshold" when another bot liquidated the borrower first): that's a lost race. Any
 * other error is a fault. If the replay now succeeds, the state changed under us in that block,
 * which is also a race. If the replay itself can't run (RPC error, state pruned), we fall back to
 * the gas heuristic on chains where gas means execution gas, and to "fault" on Arbitrum, where
 * gasUsed also carries the L1 calldata cost and the heuristic doesn't hold.
 */
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, toFunctionSelector, type Address, type Hex, type PublicClient } from 'viem';
import { UNIFIED_EXECUTOR_ABI } from './executorAbi.js';
import type { OutcomeKind } from './circuitBreaker.js';

/**
 * Executor errors that mean "the price moved before we got there". RepaymentShortfall: the loop came
 * back a little short of the flash loan, the same thing one step earlier than InsufficientProfit
 * (14 Dec: all 4 Base misses, ~0.02% short on EURC loops). Every unsimulated send is capped by its
 * own daily budget, and simulated ones would have failed simulation if the math were wrong.
 */
export const RACE_ERRORS = new Set(['GapGone', 'InsufficientProfit', 'InsufficientOutput', 'PartialFill', 'Expired', 'RepaymentShortfall']);

/** Aave v3 custom errors (v3.2+) and legacy string codes meaning another bot liquidated first. */
const AAVE_RACE_SELECTORS = new Set(
  ['HealthFactorNotBelowThreshold()', 'CollateralCannotBeLiquidated()', 'SpecifiedCurrencyNotBorrowedByUser()'].map((s) => toFunctionSelector(s).toLowerCase()),
);
const AAVE_RACE_STRINGS = new Set(['45', '46', '47']);

export function classifyRevertData(data: Hex | undefined, message = ''): 'lost-race' | 'fault' {
  if (data && data.length >= 10) {
    if (AAVE_RACE_SELECTORS.has(data.slice(0, 10).toLowerCase())) return 'lost-race';
    try {
      const d = decodeErrorResult({ abi: UNIFIED_EXECUTOR_ABI, data }) as { errorName: string; args?: readonly unknown[] };
      if (RACE_ERRORS.has(d.errorName)) return 'lost-race';
      if (d.errorName === 'Error') {
        const reason = String(d.args?.[0] ?? '');
        if (AAVE_RACE_STRINGS.has(reason)) return 'lost-race';
      }
      return 'fault';
    } catch {
      /* not one of ours */
    }
  }
  const named = /\b(GapGone|InsufficientProfit|InsufficientOutput|PartialFill|Expired|RepaymentShortfall|HealthFactorNotBelowThreshold)\b/.exec(message);
  return named ? 'lost-race' : 'fault';
}

function revertDataOf(e: unknown): { data?: Hex; message: string } {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (r?.data?.errorName) return { message: r.data.errorName, data: r.raw };
    const withData = e.walk((x) => typeof (x as { data?: unknown }).data === 'string') as { data?: Hex } | null;
    return { data: withData?.data, message: e.message };
  }
  return { message: (e as Error)?.message ?? String(e) };
}

export interface ReplayInput {
  client: PublicClient;
  wallet: Address;
  executor: Address;
  data: Hex;
  blockNumber: bigint;
  gasUsed: bigint;
  /** Arbitrum folds L1 cost into gasUsed; when available from the receipt, subtract it for L2 gas. */
  gasUsedForL1?: bigint;
  /** Arbitrum folds L1 cost into gasUsed, so high total gas alone doesn't prove execution reached swaps. */
  gasIncludesL1: boolean;
}

export async function classifyLandedRevert(i: ReplayInput, timeoutMs = 3_000): Promise<{ kind: OutcomeKind; why: string }> {
  const replay = async (atLatest: boolean): Promise<{ ok: true } | { ok: false; data?: Hex; message: string }> => {
    try {
      await Promise.race([
        i.client.call(
          atLatest
            ? { account: i.wallet, to: i.executor, data: i.data, blockTag: 'latest' }
            : { account: i.wallet, to: i.executor, data: i.data, blockNumber: i.blockNumber },
        ),
        new Promise((_, rej) => setTimeout(() => rej(new Error('replay timeout')), timeoutMs).unref?.()),
      ]);
      return { ok: true };
    } catch (e) {
      return { ok: false, ...revertDataOf(e) };
    }
  };

  let res = await replay(false);
  if (res.ok) return { kind: 'lost-race', why: 'replay at block end succeeds: state changed within the block' };

  if (res.data || /revert/i.test(res.message)) {
    const kind = classifyRevertData(res.data, res.message);
    return { kind, why: `replay: ${res.message.split('\n')[0]!.slice(0, 120)}` };
  }

  // Free public RPCs often prune historical state (missing trie node). Retry once at `latest`
  // right after the tx landed: a GapGone / InsufficientProfit / Expired revert still proves lost-race.
  const latest = await replay(true);
  if (latest.ok) return { kind: 'lost-race', why: 'replay at latest succeeds: state changed since inclusion' };
  if (latest.data || /revert/i.test(latest.message)) {
    const kind = classifyRevertData(latest.data, latest.message);
    return { kind, why: `replay(latest): ${latest.message.split('\n')[0]!.slice(0, 120)}` };
  }

  // If replay is unavailable, check L2 execution gas. Even when gasIncludesL1 is true (Arbitrum),
  // total gas < 100k mathematically guarantees L2 gas < 100k (reverted at pre-swap check).
  const execGas =
    i.gasUsedForL1 !== undefined && i.gasUsed > i.gasUsedForL1 ? i.gasUsed - i.gasUsedForL1 : i.gasUsed;
  if (execGas < 100_000n) {
    return { kind: 'lost-race', why: `replay unavailable (${res.message.slice(0, 60)}); cheap revert (${execGas} L2 gas)` };
  }
  return { kind: 'fault', why: `replay unavailable (${res.message.slice(0, 60)})` };
}
