import { encodeAbiParameters, encodeErrorResult, encodeEventTopics, keccak256, RawContractError, type Hex, type PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { CHAINS } from '../../src/config/chains.js';
import { CircuitBreaker } from '../../src/core/circuitBreaker.js';
import { UNIFIED_EXECUTOR_ABI } from '../../src/core/executorAbi.js';
import { GasTracker } from '../../src/core/gasTracker.js';
import { NonceManager } from '../../src/core/nonceManager.js';
import { STRATEGY, VENUE } from '../../src/core/planCodec.js';
import { StaticPriceSource } from '../../src/core/prices.js';
import { TxBroadcaster, type BroadcasterConfig } from '../../src/core/txBroadcaster.js';
import type { SimResult, Simulator } from '../../src/sim/simulator.js';
import { EnvKeySigner } from '../../src/signer/backends.js';
import type { Signer, UnsignedTx } from '../../src/signer/client.js';
import type { SignMeta } from '../../src/signer/protocol.js';
import { nullLogger } from '../../src/utils/logger.js';
import { sleep } from '../../src/utils/mutex.js';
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
  /** The included tx reverted; the replay at block end throws this. */
  revertedWith?: unknown;
}

function harness(h: Harness = {}, over: Partial<BroadcasterConfig> = {}, clockStart = 1_800_000_000_000, extra: Partial<ConstructorParameters<typeof TxBroadcaster>[0]> = {}) {
  const sent: { hash: Hex; to: string; meta: SignMeta; tx: UnsignedTx }[] = [];
  let now = clockStart;
  const clock = () => now;
  const advance = setInterval(() => (now += 10), 1); // time flows faster than real time
  const minedHash = () => (h.includeOnSend !== undefined ? sent[h.includeOnSend]?.hash : undefined);

  const client = {
    getBlock: async () => ({ baseFeePerGas: 5_000_000n }),
    getBalance: async () => 10n ** 18n,
    readContract: async ({ functionName }: { functionName: string }) =>
      functionName === 'slot0' ? 79_228_162_514_264_337_593_543_950_336n : 2_000_000_000n, // slot0 or L1 fee
    estimateGas: async () => 21_000n,
    call: async () => {
      throw h.revertedWith ?? new Error('no replay in this test');
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash !== minedHash()) throw new Error('not found');
      const s = sent.find((x) => x.hash === hash)!;
      const isCancel = s.meta.kind === 'cancel';
      return {
        transactionHash: hash,
        blockNumber: 1n,
        status: h.revertedWith && !isCancel ? 'reverted' : 'success',
        to: s.tx.to,
        gasUsed: isCancel ? 21_000n : 450_000n,
        effectiveGasPrice: 6_000_000n,
        l1Fee: 2_000_000_000n,
        logs: isCancel || h.revertedWith ? [] : [executedLog(9_000_000n)],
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
    ...extra,
  });
  return { b, sent, breaker, stop: () => clearInterval(advance) };
}

const POOL = '0xd0b53D9277642d899DF5C87A3966A349A798F224' as const;
const req = {
  id: 'opp-1',
  strategyId: STRATEGY.CROSS_DEX,
  plan: crossDexPlan({ minProfit: 1n, hops: crossDexPlan().hops.map((x, i) => (i === 0 ? { ...x, pool: POOL } : x)) }),
};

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

  it('live: a landed revert that replays as GapGone is a lost race, not a fault (audit M1)', async () => {
    const data = encodeErrorResult({ abi: UNIFIED_EXECUTOR_ABI, errorName: 'GapGone', args: [POOL, 1n, 2n, 3n] });
    const { b, breaker, stop } = harness({ includeOnSend: 0, revertedWith: new RawContractError({ data }) });
    const out = await b.submit(req);
    stop();
    expect(out).toMatchObject({ status: 'included', reverted: true, outcome: 'lost-race' });
    const s = breaker.snapshot();
    expect(s.lostRaces).toBe(1);
    expect(s.recent).toHaveLength(0);
    expect(s.gasUsd).toBeGreaterThan(0);
  });

  it('live: a landed revert with any other error is a fault', async () => {
    const data = encodeErrorResult({ abi: UNIFIED_EXECUTOR_ABI, errorName: 'UnauthorizedCallback', args: [] });
    const { b, breaker, stop } = harness({ includeOnSend: 0, revertedWith: new RawContractError({ data }) });
    const out = await b.submit(req);
    stop();
    expect(out).toMatchObject({ status: 'included', reverted: true, outcome: 'fault' });
    expect(breaker.snapshot().recent).toEqual([true]);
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

  it('live: a stuck cancel is re-sent with a higher fee on the same nonce', async () => {
    const { b, sent, stop } = harness({ includeOnSend: 4 });
    const out = await b.submit(req);
    stop();
    expect(sent.map((s) => s.meta.kind)).toEqual(['execute', 'execute', 'execute', 'cancel', 'cancel']);
    expect(sent[4]!.tx.nonce).toBe(12);
    expect(sent[4]!.tx.maxPriorityFeePerGas).toBeGreaterThan(sent[3]!.tx.maxPriorityFeePerGas);
    expect(out).toMatchObject({ status: 'included', cancelled: true });
  });

  it('a small gas wallet trims the tip to what it can afford instead of skipping', async () => {
    let tx: UnsignedTx | undefined;
    const { b, sent, stop } = harness({ includeOnSend: 0 }, {}, undefined, {});
    // worst case at full bid is gasLimit x maxFee; give the wallet a fraction of that
    (b as unknown as { d: { client: { getBalance: () => Promise<bigint> } } }).d.client.getBalance = async () => 10_000_000_000_000n; // 0.00001 ETH
    const out = await b.submit(req);
    stop();
    tx = sent[0]?.tx;
    expect(out).toMatchObject({ status: 'included' });
    expect(tx!.gas * tx!.maxFeePerGas).toBeLessThanOrEqual(10_000_000_000_000n - 2_000_000_000n); // minus the L1 fee
    expect(tx!.maxPriorityFeePerGas).toBeLessThan(tx!.maxFeePerGas);
  });

  it('a gas wallet that cannot cover even the base fee skips', async () => {
    const { b, stop } = harness();
    (b as unknown as { d: { client: { getBalance: () => Promise<bigint> } } }).d.client.getBalance = async () => 1n;
    const out = await b.submit(req);
    stop();
    expect(out).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/too low for gas/) });
  });

  it('live: trips the breaker on a stuck nonce', async () => {
    const { b, breaker, stop } = harness({}, { stuckTimeoutMs: 300 });
    const out = await b.submit(req);
    stop();
    expect(out.status).toBe('stuck');
    expect(breaker.haltReason()).toMatch(/stuck nonce/);
    expect(await b.submit(req)).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/circuit breaker/) });
  });

  it('kill switch stops live sending but not dry-run assessment', async () => {
    const { b, sent, stop } = harness({ includeOnSend: 0 }, {}, undefined, { killSwitch: () => 'LIVE=0' });
    expect(await b.submit(req)).toMatchObject({ status: 'skipped', reason: 'kill switch: LIVE=0' });
    expect(sent).toHaveLength(0);
    stop();
    const dry = harness({}, { dryRun: true }, undefined, { killSwitch: () => 'LIVE=0' });
    expect((await dry.b.submit(req)).status).toBe('dry-run');
    dry.stop();
  });

  it('narrows the price-check band to half the trade\'s own margin when that is smaller', async () => {
    const q = 79_228_162_514_264_337_593_543_950_336n;
    const band = async (expectedProfit?: bigint) => {
      const { b, stop } = harness({}, { dryRun: true, priceCheckToleranceBps: 10 });
      const out = await b.submit({ ...req, expectedProfit });
      stop();
      if (out.status !== 'dry-run') throw new Error(out.status);
      const c = out.assessment.plan.checks.find((x) => x.pool === POOL)!;
      return Number(((c.maxSqrtPriceX96 - q) * 1_000_000n) / q) * 2; // ppm of price ≈ 2 x ppm of sqrt
    };
    const flash = req.plan.flashAmount;
    expect(await band(undefined)).toBeCloseTo(1_000, -1); // no estimate: the full ±10 bps
    expect(await band((flash * 4n) / 10_000n)).toBeCloseTo(200, -1); // 4 bps margin -> ±2 bps
    expect(await band((flash * 100n) / 10_000n)).toBeCloseTo(1_000, -1); // 100 bps margin -> capped at ±10 bps
    expect(await band(1n)).toBeCloseTo(50, -1); // tiny margin -> floor ±0.5 bps
  });

  it('adds pre-swap price checks for V3-style hop pools when a tolerance is set', async () => {
    const { b, stop } = harness({}, { dryRun: true, priceCheckToleranceBps: 10 });
    const out = await b.submit(req);
    stop();
    if (out.status !== 'dry-run') throw new Error(out.status);
    const [c] = out.assessment.plan.checks;
    const q = 79_228_162_514_264_337_593_543_950_336n;
    expect(out.assessment.checked).toBe(true);
    expect(c!.pool).toBe(POOL);
    // ±10 bps in price ≈ ±5 bps in sqrtPrice
    expect(Number(((q - c!.minSqrtPriceX96) * 1_000_000n) / q)).toBeCloseTo(500, -1);
    expect(Number(((c!.maxSqrtPriceX96 - q) * 1_000_000n) / q)).toBeCloseTo(500, -1);
  });

  it('feed trading: simulates after the pending feed tx and checks prices after it', async () => {
    const seen: unknown[] = [];
    const q = 79_228_162_514_264_337_593_543_950_336n;
    const tx = { hash: `0x${'ab'.repeat(32)}` as Hex, from: ANVIL_ADDR, to: POOL, data: '0x' as Hex, value: 0n, gas: 100_000n };
    const { b, stop } = harness({}, { dryRun: true, priceCheckToleranceBps: 10 }, undefined, {
      simulator: { simulate: async (r) => (seen.push(r.preceding), { ok: true, profit: 10_000_000n, gasUsed: 450_000n }) },
      pendingFor: () => ({ tx, sqrtByPool: new Map([[POOL.toLowerCase(), q * 2n]]) }),
    });
    const out = await b.submit(req);
    if (out.status !== 'dry-run') throw new Error(out.status);
    expect(seen[0]).toBe(tx);
    const c = out.assessment.plan.checks.find((x) => x.pool === POOL)!;
    expect(c.minSqrtPriceX96 < q * 2n && c.maxSqrtPriceX96 > q * 2n).toBe(true);
    const { b: b2 } = harness({}, { dryRun: true }, undefined, { pendingFor: () => 'conflict' });
    const out2 = await b2.submit(req);
    stop();
    expect(out2.status).toBe('skipped');
  });

  describe('fast feed path (FEED_FAST_SEND)', () => {
    const q = 79_228_162_514_264_337_593_543_950_336n;
    const tx = { hash: `0x${'ab'.repeat(32)}` as Hex, from: ANVIL_ADDR, to: POOL, data: '0x' as Hex, value: 0n, gas: 100_000n };
    const feedReq = { ...req, expectedProfit: 10_000_000n, expectedGas: 400_000n };
    const cached = { baseFee: () => 5_000_000n, blockNumber: () => 7n, balance: () => 10n ** 18n, sqrt: () => q };
    const noSim: Simulator = { simulate: async () => { throw new Error('the fast path must not simulate'); } };
    const gapGone = new RawContractError({ data: encodeErrorResult({ abi: UNIFIED_EXECUTOR_ABI, errorName: 'GapGone', args: [POOL, 1n, 2n, 3n] }) });

    it('sends a feed trade without simulating, with price checks from memory', async () => {
      const { b, sent, stop } = harness({ includeOnSend: 0 }, { priceCheckToleranceBps: 10, feedFastSend: { maxRevertUsdPerDay: 0.5 } }, undefined, {
        simulator: noSim,
        cached,
        pendingFor: () => ({ tx, sqrtByPool: new Map([[POOL.toLowerCase(), q * 2n]]) }),
      });
      const out = await b.submit(feedReq);
      stop();
      if (out.status !== 'included') throw new Error(out.status);
      expect(out.assessment.fast).toBe(true);
      expect(out.assessment.checked).toBe(true);
      const c = out.assessment.plan.checks.find((x) => x.pool === POOL)!;
      expect(c.minSqrtPriceX96 < q * 2n && c.maxSqrtPriceX96 > q * 2n).toBe(true); // price after the feed tx
      expect(out.assessment.gasUsed).toBe(600_000n); // unsimulated: engine gas + 50%
      expect(sent).toHaveLength(1);
      expect(b.stats).toMatchObject({ fastSent: 1, fastWon: 1, fastReverted: 0 });
    });

    it('stops for the day once misses have cost the budget, then uses the simulated path', async () => {
      let sims = 0;
      const { b, stop } = harness({ includeOnSend: 0, revertedWith: gapGone }, { priceCheckToleranceBps: 10, feedFastSend: { maxRevertUsdPerDay: 0.01 } }, undefined, {
        simulator: { simulate: async () => (sims++, { ok: true, profit: 10_000_000n, gasUsed: 450_000n }) },
        cached,
        pendingFor: () => ({ tx, sqrtByPool: new Map() }),
      });
      const first = await b.submit(feedReq);
      if (first.status !== 'included') throw new Error(first.status);
      expect(first.assessment.fast).toBe(true);
      expect(first.outcome).toBe('lost-race'); // a miss is a lost race, not a fault
      expect(b.stats.fastRevertUsdToday).toBeGreaterThan(0.01); // ~ $0.011 of gas
      // The harness mines only the first send, so the second ends 'stuck'; what matters is how it was priced.
      const second = await b.submit({ ...feedReq, id: 'opp-2' });
      stop();
      if (!('assessment' in second)) throw new Error(second.status);
      expect(second.assessment.fast).toBe(false);
      expect(sims).toBeGreaterThanOrEqual(1); // simulated (and re-simulated on gas bumps)
      expect(b.stats.fastSent).toBe(1);
    });

    it('takes the simulated path when anything is missing from memory, or with no feed tx', async () => {
      let sims = 0;
      const simulator: Simulator = { simulate: async () => (sims++, { ok: true, profit: 10_000_000n, gasUsed: 450_000n }) };
      const fast = { feedFastSend: { maxRevertUsdPerDay: 0.5 }, priceCheckToleranceBps: 10 };
      const pend = () => ({ tx, sqrtByPool: new Map() });
      const runs = [
        harness({ includeOnSend: 0 }, fast, undefined, { simulator, cached: { ...cached, balance: () => undefined }, pendingFor: pend }),
        harness({ includeOnSend: 0 }, fast, undefined, { simulator, cached: { ...cached, sqrt: () => undefined }, pendingFor: pend }),
        harness({ includeOnSend: 0 }, fast, undefined, { simulator, cached }),
        harness({ includeOnSend: 0 }, fast, undefined, { simulator, cached, pendingFor: pend }),
        harness({ includeOnSend: 0 }, fast, undefined, { simulator, cached, pendingFor: pend }),
      ];
      // 5th: a Camelot (Algebra) leg, which the contract can't price-check.
      const algebraReq = { ...feedReq, plan: { ...feedReq.plan, hops: feedReq.plan.hops.map((h, i) => (i === 1 ? { ...h, venue: VENUE.ALGEBRA, pool: `0x${'77'.repeat(20)}` as const } : h)) } };
      const reqs = [feedReq, feedReq, feedReq, req, algebraReq]; // 4th: no engine estimate
      const outs = [];
      for (const [i, r] of runs.entries()) outs.push(await r.b.submit(reqs[i]!));
      runs.forEach((r) => r.stop());
      expect(outs.map((o) => (o.status === 'included' ? o.assessment.fast : o.status))).toEqual([false, false, false, false, false]);
      expect(sims).toBe(5);
    });

    it('falls back to live simulation when dataAgeMs exceeds maxHeadAgeMs', async () => {
      let sims = 0;
      const simulator: Simulator = { simulate: async () => (sims++, { ok: true, profit: 10_000_000n, gasUsed: 450_000n }) };
      const { b, stop } = harness(
        { includeOnSend: 0 },
        { feedFastSend: { maxRevertUsdPerDay: 0.5 }, priceCheckToleranceBps: 10 },
        undefined,
        { simulator, cached, pendingFor: () => ({ tx, sqrtByPool: new Map() }) },
      );
      const out = await b.submit({ ...feedReq, dataAgeMs: chain.maxHeadAgeMs + 1_000 });
      stop();
      if (out.status !== 'included') throw new Error(out.status);
      expect(out.assessment.fast).toBe(false);
      expect(sims).toBeGreaterThanOrEqual(1);
    });

    it('simulated path reads live slot0 from primary client instead of stale cached sqrt or lagging scanClient', async () => {
      const staleSqrt = 10_000_000_000_000_000_000_000n;
      const liveSqrt = q;
      let scanReads = 0;
      const scanClient = {
        readContract: async () => (scanReads++, staleSqrt),
        multicall: async () => (scanReads++, [{ status: 'success', result: staleSqrt }]),
      } as unknown as PublicClient;
      const { b, stop } = harness(
        {},
        { dryRun: true, priceCheckToleranceBps: 10 },
        undefined,
        { cached: { ...cached, sqrt: () => staleSqrt }, scanClient },
      );
      const out = await b.submit(req);
      stop();
      if (out.status !== 'dry-run') throw new Error(out.status);
      const c = out.assessment.plan.checks.find((x) => x.pool === POOL)!;
      expect(c.minSqrtPriceX96 < liveSqrt && c.maxSqrtPriceX96 > liveSqrt).toBe(true);
      expect(scanReads).toBe(0);
    });

    it('rejects and briefly quarantines routes exceeding maxRouteGas', async () => {
      let now = 1_800_000_000_000;
      let sims = 0;
      const simulator: Simulator = {
        simulate: async () => (sims++, { ok: true, profit: 10_000_000n, gasUsed: 1_500_000n }),
      };
      const { b, stop } = harness(
        {},
        { dryRun: true, maxRouteGas: 1_200_000n, badRouteCooldownMs: 60_000 },
        undefined,
        { simulator, clock: () => now },
      );
      const o1 = await b.submit(req);
      expect(o1.status).toBe('skipped');
      expect(o1.status === 'skipped' && o1.reason).toMatch(/MAX_ROUTE_GAS/);
      expect(b.stats.gasRejected).toBe(1);
      expect(sims).toBe(1);

      // Inside cooldown: skipped immediately without re-simulating.
      now += 30_000;
      const o2 = await b.submit(req);
      expect(o2.status).toBe('skipped');
      expect(o2.status === 'skipped' && o2.reason).toMatch(/quarantined/);
      expect(sims).toBe(1);

      // After cooldown expires: allowed to simulate again.
      now += 31_000;
      const o3 = await b.submit(req);
      stop();
      expect(o3.status).toBe('skipped');
      expect(sims).toBe(2);
    });
  });

  it('bid policy: skips where rivals pay too much; contested share sets the tip', async () => {
    const policy = { contestedWindowMs: 3_600_000, rivalSkipCostPct: 60, contestedShareBps: 2_000 };
    const { b, stop } = harness({}, { dryRun: true, bidPolicy: policy }, undefined, { bidContext: () => ({ contested: true, rivalCostPct: 80 }) });
    const out = await b.submit(req);
    expect(out.status).toBe('skipped');
    const low = harness({}, { dryRun: true, bidPolicy: policy }, undefined, { bidContext: () => ({ contested: true, rivalCostPct: 10 }) });
    const def = harness({}, { dryRun: true }, undefined, { bidContext: () => ({ contested: true, rivalCostPct: 10 }) });
    const [o1, o2] = [await low.b.submit(req), await def.b.submit(req)];
    stop();
    low.stop();
    def.stop();
    if (o1.status !== 'dry-run' || o2.status !== 'dry-run') throw new Error('expected dry runs');
    expect(o1.assessment.bid.maxPriorityFeePerGas).toBeLessThan(o2.assessment.bid.maxPriorityFeePerGas);
  });

  it('caps the tip on unchecked trades', async () => {
    const { b, stop } = harness({}, { dryRun: true, uncheckedMaxPriorityFeePerGas: 1_000n });
    const out = await b.submit(req);
    stop();
    if (out.status !== 'dry-run') throw new Error(out.status);
    expect(out.assessment.checked).toBe(false);
    expect(out.assessment.bid.maxPriorityFeePerGas).toBe(1_000n);
  });

  it('records a timing breakdown on included trades', async () => {
    const { b, stop } = harness({ includeOnSend: 0 });
    const out = await b.submit({ ...req, pickedAt: 1_800_000_000_000 - 50, dataAgeMs: 300 });
    stop();
    if (out.status !== 'included') throw new Error(out.status);
    const t = out.assessment.timing;
    expect(t.dataAgeMs).toBe(300);
    expect(t.signMs).toBeGreaterThanOrEqual(0);
    expect(t.sendToLandedMs).toBeGreaterThanOrEqual(0);
    expect(t.pickToLandedMs).toBeGreaterThanOrEqual(50);
    expect(t.blockLanded).toBe(1n);
  });

  it('feeds measured gas back into later bids', async () => {
    const tracker = new GasTracker();
    for (let i = 0; i < 3; i++) {
      const { b, stop } = harness({ includeOnSend: 0 }, {}, undefined, { gasTracker: tracker });
      await b.submit(req);
      stop();
    }
    const key = GasTracker.routeKey(1, [3, 5]);
    expect(tracker.count(key)).toBe(3);
    expect(tracker.estimate(key, 500_000n)).toBe(450_000n);
  });
});

describe('TxBroadcaster: send errors from several endpoints', () => {
  it('treats "already known" inside an AggregateError as sent, and tracks the tx', async () => {
    const { b, sent, stop } = harness({ includeOnSend: 0 }, {}, undefined, {
      send: async () => {
        throw new AggregateError([new Error('timeout'), new Error('already known')], 'All promises were rejected');
      },
    });
    const out = await b.submit(req);
    stop();
    expect(out.status).toBe('included');
    expect(sent[0]!.tx.nonce).toBe(12);
  });

  it('re-reads the nonce from the node after a signed tx fails to send', async () => {
    let reads = 0;
    let fail = true;
    const { b, sent, stop } = harness({ includeOnSend: 1 }, {}, undefined, {
      nonces: new NonceManager({ getTransactionCount: async () => (reads++ === 0 ? 12 : 13) }, ANVIL_ADDR),
      send: async (raw) => {
        if (fail) {
          fail = false;
          throw new AggregateError([new Error('fetch failed'), new Error('timeout')], 'All promises were rejected');
        }
        return keccak256(raw);
      },
    });
    expect((await b.submit(req)).status).toBe('send-failed');
    expect((await b.submit(req)).status).toBe('included');
    stop();
    // The first tx may have reached a node: the second must not blindly reuse nonce 12.
    expect(reads).toBe(2);
    expect(sent.map((s) => s.tx.nonce)).toEqual([12, 13]);
  });
});

describe('TxBroadcaster: two trades in flight', () => {
  it('sends a second trade on the next nonce while the first is landing, and refuses a third', async () => {
    const sent: { nonce: number; hash: Hex }[] = [];
    let mined = new Set<Hex>();
    const client = {
      getBlock: async () => ({ baseFeePerGas: 5_000_000n, number: 1n }),
      getBalance: async () => 10n ** 18n,
      readContract: async ({ functionName }: { functionName: string }) =>
        functionName === 'slot0' ? 79_228_162_514_264_337_593_543_950_336n : 2_000_000_000n,
      estimateGas: async () => 21_000n,
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (!mined.has(hash)) throw new Error('not found');
        return { transactionHash: hash, blockNumber: 2n, status: 'success', to: EXECUTOR, gasUsed: 450_000n, effectiveGasPrice: 6_000_000n, logs: [executedLog(9_000_000n)] };
      },
    } as unknown as PublicClient;
    const key = new EnvKeySigner(ANVIL_KEY);
    const nonces = new NonceManager({ getTransactionCount: async () => 40 }, ANVIL_ADDR, 2);
    const b = new TxBroadcaster({
      chain,
      client,
      simulator: { simulate: async () => ({ ok: true, profit: 10_000_000n, gasUsed: 450_000n }) },
      prices,
      breaker: new CircuitBreaker({ revertRateThreshold: 0.3, revertWindow: 20, dailyGasCapUsd: 50, dailyDrawdownCapUsd: 100, sanityMaxProfitBps: 1_000 }),
      executor: EXECUTOR,
      wallet: ANVIL_ADDR,
      cfg: { ...cfg, replaceAfterMs: 10_000 },
      logger: nullLogger,
      signer: {
        address: async () => ANVIL_ADDR,
        sign: async (tx) => {
          const rawTx = await key.signTransaction({ type: 'eip1559', value: 0n, ...tx });
          sent.push({ nonce: tx.nonce, hash: keccak256(rawTx) });
          return { rawTx, hash: keccak256(rawTx), from: ANVIL_ADDR };
        },
      },
      nonces,
      send: async (raw) => keccak256(raw),
    });
    const other = (pool: Hex) => ({ ...req, plan: { ...req.plan, hops: req.plan.hops.map((x, i) => (i === 0 ? { ...x, pool } : { ...x, pool: `0x${pool.slice(4)}ff` as Hex })) } });
    const p1 = b.submit(req);
    await sleep(5);
    // same pools as trade 1 -> refused
    expect(await b.submit(req)).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/shares a pool/) });
    const p2 = b.submit(other('0x1234567890123456789012345678901234567890'));
    await sleep(5);
    expect(await b.submit(other('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd'))).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/in flight/) });
    expect(sent.map((s) => s.nonce)).toEqual([40, 41]);
    mined = new Set(sent.map((s) => s.hash));
    expect((await p1).status).toBe('included');
    expect((await p2).status).toBe('included');
    expect(nonces.inFlightCount).toBe(0);
  });

  it('two trades on the same pool assessed at once: only one is sent', async () => {
    const sent: Hex[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const key = new EnvKeySigner(ANVIL_KEY);
    const b = new TxBroadcaster({
      chain,
      client: {
        getBlock: async () => ({ baseFeePerGas: 5_000_000n, number: 1n }),
        getBalance: async () => 10n ** 18n,
        readContract: async ({ functionName }: { functionName: string }) =>
          functionName === 'slot0' ? 79_228_162_514_264_337_593_543_950_336n : 2_000_000_000n,
        estimateGas: async () => 21_000n,
        getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
          if (hash !== sent[0]) throw new Error('not found');
          return { transactionHash: hash, blockNumber: 2n, status: 'success', to: EXECUTOR, gasUsed: 450_000n, effectiveGasPrice: 6_000_000n, logs: [executedLog(9_000_000n)] };
        },
      } as unknown as PublicClient,
      // Both submits pass the first pool check, then wait here together.
      simulator: { simulate: async () => (await gate, { ok: true, profit: 10_000_000n, gasUsed: 450_000n }) },
      prices,
      breaker: new CircuitBreaker({ revertRateThreshold: 0.3, revertWindow: 20, dailyGasCapUsd: 50, dailyDrawdownCapUsd: 100, sanityMaxProfitBps: 1_000 }),
      executor: EXECUTOR,
      wallet: ANVIL_ADDR,
      cfg: { ...cfg, replaceAfterMs: 10_000 },
      logger: nullLogger,
      signer: {
        address: async () => ANVIL_ADDR,
        sign: async (tx) => {
          const rawTx = await key.signTransaction({ type: 'eip1559', value: 0n, ...tx });
          sent.push(keccak256(rawTx));
          return { rawTx, hash: keccak256(rawTx), from: ANVIL_ADDR };
        },
      },
      nonces: new NonceManager({ getTransactionCount: async () => 40 }, ANVIL_ADDR, 2),
      send: async (raw) => keccak256(raw),
    });
    const p1 = b.submit(req);
    const p2 = b.submit({ ...req, id: 'opp-2' });
    release();
    const outs = await Promise.all([p1, p2]);
    expect(outs.map((o) => o.status).sort()).toEqual(['included', 'skipped']);
    expect(sent).toHaveLength(1);
  });
});
