import { encodeAbiParameters, encodeEventTopics, keccak256, type Hex, type PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { CHAINS } from '../../src/config/chains.js';
import { CircuitBreaker } from '../../src/core/circuitBreaker.js';
import { UNIFIED_EXECUTOR_ABI } from '../../src/core/executorAbi.js';
import { NonceManager } from '../../src/core/nonceManager.js';
import { STRATEGY } from '../../src/core/planCodec.js';
import { StaticPriceSource } from '../../src/core/prices.js';
import { TxBroadcaster, type BroadcasterConfig } from '../../src/core/txBroadcaster.js';
import type { SimResult, Simulator } from '../../src/sim/simulator.js';
import { EnvKeySigner } from '../../src/signer/backends.js';
import type { Signer, UnsignedTx } from '../../src/signer/client.js';
import type { SignMeta } from '../../src/signer/protocol.js';
import { nullLogger } from '../../src/utils/logger.js';
import { ANVIL_ADDR, ANVIL_KEY, EXECUTOR, USDC, crossDexPlan } from '../signer/fixtures.js';

const chain = CHAINS.base;
const GWEI = 1_000_000_000n;

const cfg: BroadcasterConfig = {
  dryRun: false,
  minProfitUsd: 2,
  maxProfitShareBps: 5_000,
  maxPriorityFeePerGas: 5n * GWEI,
  minPriorityFeePerGas: 0n,
  maxFeePerGas: 50n * GWEI,
  gasBufferBps: 2_500,
  deadlineSec: 10,
  replaceAfterMs: 20,
  maxBumps: 2,
  stuckTimeoutMs: 2_000,
  pollMs: 5,
};

const prices = new StaticPriceSource({ [USDC.toLowerCase()]: 1, [chain.wrappedNative.toLowerCase()]: 4_000 });

function executedLog(profit: bigint) {
  return {
    address: EXECUTOR,
    topics: encodeEventTopics({ abi: UNIFIED_EXECUTOR_ABI, eventName: 'Executed', args: { strategyId: 0, flashSource: 1, token: USDC } }),
    data: encodeAbiParameters([{ type: 'uint256' }], [profit]),
  };
}

interface Harness {
  includeOnSend?: number; // include the Nth sent tx (0-based)
  sim?: SimResult;
}

function harness(h: Harness = {}, over: Partial<BroadcasterConfig> = {}, clockStart = 1_800_000_000_000) {
  const sent: { hash: Hex; to: string; meta: SignMeta; tx: UnsignedTx }[] = [];
  let now = clockStart;
  const clock = () => now;
  const advance = setInterval(() => (now += 10), 1); // time flows faster than real time
  const minedHash = () => (h.includeOnSend !== undefined ? sent[h.includeOnSend]?.hash : undefined);

  const client = {
    getBlock: async () => ({ baseFeePerGas: 5_000_000n }),
    getBalance: async () => 10n ** 18n,
    readContract: async () => 2_000_000_000n, // L1 fee
    estimateGas: async () => 21_000n,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash !== minedHash()) throw new Error('not found');
      const s = sent.find((x) => x.hash === hash)!;
      const isCancel = s.meta.kind === 'cancel';
      return {
        transactionHash: hash,
        blockNumber: 1n,
        status: 'success',
        to: s.tx.to,
        gasUsed: isCancel ? 21_000n : 450_000n,
        effectiveGasPrice: 6_000_000n,
        l1Fee: 2_000_000_000n,
        logs: isCancel ? [] : [executedLog(9_000_000n)],
      };
    },
  } as unknown as PublicClient;

  const sim: Simulator = { simulate: async () => h.sim ?? { ok: true, profit: 10_000_000n, gasUsed: 450_000n } };
  const key = new EnvKeySigner(ANVIL_KEY);
  const signer: Signer = {
    address: async () => ANVIL_ADDR,
    sign: async (tx, meta) => {
      const rawTx = await key.signTransaction({ type: 'eip1559', value: 0n, ...tx });
      const hash = keccak256(rawTx);
      sent.push({ hash, to: tx.to, meta, tx });
      return { rawTx, hash, from: ANVIL_ADDR };
    },
  };
  const breaker = new CircuitBreaker({ revertRateThreshold: 0.3, revertWindow: 20, dailyGasCapUsd: 50, dailyDrawdownCapUsd: 100, sanityMaxProfitBps: 1_000 }, clock);
  const b = new TxBroadcaster({
    chain,
    client,
    simulator: sim,
    prices,
    breaker,
    executor: EXECUTOR,
    wallet: ANVIL_ADDR,
    cfg: { ...cfg, ...over },
    logger: nullLogger,
    signer,
    nonces: new NonceManager({ getTransactionCount: async () => 12 }, ANVIL_ADDR),
    send: async (raw) => keccak256(raw),
    clock,
  });
  return { b, sent, breaker, stop: () => clearInterval(advance) };
}

const req = { id: 'opp-1', strategyId: STRATEGY.CROSS_DEX, plan: crossDexPlan({ minProfit: 1n }) };

describe('TxBroadcaster', () => {
  it('DRY_RUN: assesses and never signs', async () => {
    const { b, sent, stop } = harness({}, { dryRun: true });
    const out = await b.submit(req);
    stop();
    expect(out.status).toBe('dry-run');
    if (out.status !== 'dry-run') return;
    expect(sent).toHaveLength(0);
    // $10 gross, gas ~ (450k * ~0.0075 gwei + 2 gwei L1) ≈ $0.02 -> net ≈ $9.98 minus tip.
    expect(out.assessment.netUsd).toBeGreaterThan(2);
    expect(out.assessment.minProfit).toBeGreaterThan(1n); // raised to cover gas
    expect(out.assessment.minProfit).toBeLessThan(out.assessment.simProfit);
    expect(out.assessment.plan.deadline).toBe(BigInt(1_800_000_000 + 10));
  });

  it('skips when net profit < MIN_PROFIT_USD', async () => {
    const { b, stop } = harness({ sim: { ok: true, profit: 1_500_000n, gasUsed: 450_000n } });
    const out = await b.submit(req);
    stop();
    expect(out).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/MIN_PROFIT_USD/) });
  });

  it('skips a reverting simulation', async () => {
    const { b, stop } = harness({ sim: { ok: false, error: 'InsufficientProfit(1, 2, 3)' } });
    const out = await b.submit(req);
    stop();
    expect(out).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/InsufficientProfit/) });
  });

  it('refuses implausible edges (sanity ceiling)', async () => {
    const { b, stop } = harness({ sim: { ok: true, profit: 5_000_000_000n, gasUsed: 450_000n } });
    const out = await b.submit(req);
    stop();
    expect(out).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/sanity/) });
  });

  it('live: sends, gets included, reads realised profit, records outcome', async () => {
    const { b, sent, breaker, stop } = harness({ includeOnSend: 0 });
    const out = await b.submit(req);
    stop();
    expect(out.status).toBe('included');
    if (out.status !== 'included') return;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.tx.nonce).toBe(12);
    expect(out.realizedProfit).toBe(9_000_000n);
    expect(out.reverted).toBe(false);
    expect(breaker.snapshot().pnlUsd).toBeGreaterThan(8.9);
  });

  it('live: bumps fees when not included, replacement lands', async () => {
    const { b, sent, stop } = harness({ includeOnSend: 1 });
    const out = await b.submit(req);
    stop();
    expect(out).toMatchObject({ status: 'included', bumps: 1, cancelled: false });
    expect(sent[1]!.tx.nonce).toBe(sent[0]!.tx.nonce);
    expect(sent[1]!.tx.maxFeePerGas).toBeGreaterThan(sent[0]!.tx.maxFeePerGas);
  });

  it('live: cancels after max bumps with a self-transfer on the same nonce', async () => {
    const { b, sent, stop } = harness({ includeOnSend: 3 });
    const out = await b.submit(req);
    stop();
    expect(sent.map((s) => s.meta.kind)).toEqual(['execute', 'execute', 'execute', 'cancel']);
    expect(sent[3]!.tx.to).toBe(ANVIL_ADDR);
    expect(sent[3]!.tx.nonce).toBe(12);
    expect(out).toMatchObject({ status: 'included', cancelled: true });
  });

  it('live: trips the breaker on a stuck nonce', async () => {
    const { b, breaker, stop } = harness({}, { stuckTimeoutMs: 300 });
    const out = await b.submit(req);
    stop();
    expect(out.status).toBe('stuck');
    expect(breaker.haltReason()).toMatch(/stuck nonce/);
    expect(await b.submit(req)).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/circuit breaker/) });
  });
});
