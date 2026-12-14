import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, type Address, type Hex, type PublicClient } from 'viem';
import { CHAINS } from '../../src/config/chains.js';
import { FLASH_LOAN_WATERFALL } from '../../src/config/registry/venues.js';
import { CircuitBreaker } from '../../src/core/circuitBreaker.js';
import { OpL1FeeCache } from '../../src/core/gas.js';
import { NonceManager } from '../../src/core/nonceManager.js';
import { FLASH_SOURCE, STRATEGY, VENUE, type Plan } from '../../src/core/planCodec.js';
import { classifyLandedRevert } from '../../src/core/revertCause.js';
import { mergeTxUrls } from '../../src/core/rpc.js';
import { TxBroadcaster, type BroadcasterConfig, type ExecutionRequest } from '../../src/core/txBroadcaster.js';
import { enumerateCycles } from '../../src/engine/cycles.js';
import { Engine, type Submitter } from '../../src/engine/engine.js';
import { FlashBook } from '../../src/engine/flash.js';
import { nullLogger } from '../../src/utils/logger.js';
import { TOPIC } from '../../src/watcher/chainWatcher.js';
import { PriceBook } from '../../src/watcher/universe.js';
import { cbBTC, head, makeWatcher, tok, tokens, USDC, v2Pool, WETH } from '../engine/helpers.js';

const WBTC = '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f' as Address;
const EXEC = '0x000000000000000000000000000000000000e1ec' as Address;
const WALLET = '0x000000000000000000000000000000000000b071' as Address;
const POOL_A = '0x000000000000000000000000000000000000a001' as Address;
const POOL_B = '0x000000000000000000000000000000000000b002' as Address;

describe('free-RPC latency & gap-capture optimizations', () => {
  it('mergeTxUrls deduplicates user endpoints and appends the free official sequencer RPC', () => {
    const arb = mergeTxUrls('arbitrum', ['https://arb1.arbitrum.io/rpc/', 'https://1rpc.io/arb']);
    expect(arb).toEqual(['https://arb1.arbitrum.io/rpc/', 'https://1rpc.io/arb']);
    const arbAdded = mergeTxUrls('arbitrum', ['https://1rpc.io/arb']);
    expect(arbAdded).toEqual(['https://1rpc.io/arb', 'https://arb1.arbitrum.io/rpc']);
    const baseAdded = mergeTxUrls('base', ['https://base-rpc.publicnode.com']);
    expect(baseAdded).toEqual(['https://base-rpc.publicnode.com', 'https://mainnet.base.org']);
  });

  it('NonceManager.warm() pre-loads pending nonce so first withNonce does zero RPC reads', async () => {
    let reads = 0;
    const nm = new NonceManager(
      { getTransactionCount: async () => (++reads, 42) },
      WALLET,
    );
    expect(await nm.warm()).toBe(42);
    expect(reads).toBe(1);
    const n = await nm.withNonce(async (nonce) => ({ consumed: true, value: nonce }));
    expect(n).toBe(42);
    expect(reads).toBe(1); // zero RPC calls on the first trade!
  });

  it('OpL1FeeCache answers synchronously after refresh and returns undefined when stale', async () => {
    let now = 10_000;
    let oracleCalls = 0;
    const client = {
      readContract: async () => (++oracleCalls, 1_000_000_000_000n), // 1e12 wei for 256B probe
    } as unknown as PublicClient;
    const cache = new OpL1FeeCache(client, CHAINS.base.l1Fee, 30_000, () => now);
    expect(cache.estimate('0x1234')).toBeUndefined();
    await cache.refresh();
    expect(oracleCalls).toBe(1);
    // 256-byte calldata + 120B tx envelope = 376B scaled vs 800B probe with +15% cushion
    const est = cache.estimate(`0x${'ab'.repeat(256)}` as Hex);
    expect(est).toBe(540_500_000_001n);
    // Larger calldata scales linearly
    const big = cache.estimate(`0x${'ab'.repeat(512)}` as Hex)!;
    expect(big).toBeGreaterThan(est!);
    // Expires past maxAgeMs
    now += 40_000;
    expect(cache.estimate('0x1234')).toBeUndefined();
  });

  it('TxBroadcaster uses cached baseFee, balance, slot0, and L1 fee to eliminate hot-path RPCs', async () => {
    let rpcCalls = 0;
    const client = {
      getBlock: async () => (++rpcCalls, { number: 100n, baseFeePerGas: 10_000_000n }),
      getBalance: async () => (++rpcCalls, 10n ** 18n),
      readContract: async () => (++rpcCalls, 0n),
      multicall: async () => (++rpcCalls, []),
    } as unknown as PublicClient;

    const prices = new PriceBook();
    prices.set(WETH, 3000, 'oracle');
    prices.set(USDC, 1, 'oracle');

    const cfg: BroadcasterConfig = {
      dryRun: true,
      minProfitUsd: 0.1,
      maxProfitShareBps: 2500,
      minPriorityFeePerGas: 1_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 5_000_000_000n,
      gasBufferBps: 1500,
      deadlineSec: 30,
      replaceAfterMs: 1_000,
      maxBumps: 0,
      stuckTimeoutMs: 5_000,
      priceCheckToleranceBps: 10,
      uncheckedMaxPriorityFeePerGas: 500_000_000n,
      useMeasuredGas: true,
      tipMode: 'all-in',
    };

    const plan: Plan = {
      flashSource: FLASH_SOURCE.UNIV4,
      flashNative: false,
      flashToken: USDC,
      flashAmount: 1000n * 10n ** 6n,
      minProfit: 1n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 30),
      hops: [
        { venue: VENUE.UNIV3, venueKey: POOL_A, pool: POOL_A, tokenIn: USDC, tokenOut: WETH, minOut: 0n, data: '0x' },
        { venue: VENUE.UNIV3, venueKey: POOL_B, pool: POOL_B, tokenIn: WETH, tokenOut: USDC, minOut: 0n, data: '0x' },
      ],
      extra: '0x',
      checks: [],
    };
    const req: ExecutionRequest = {
      id: 'cached-test',
      strategyId: STRATEGY.CROSS_DEX,
      plan,
      pickedAt: Date.now(),
      dataAgeMs: 5,
      expectedProfit: 5n * 10n ** 6n,
      expectedGas: 280_000n,
      block: 100n,
    };

    const b = new TxBroadcaster({
      chain: CHAINS.base,
      client,
      simulator: {
        simulate: async () => ({ ok: true, profit: 5n * 10n ** 6n, gasUsed: 250_000n, latencyMs: 10 }),
      },
      prices,
      breaker: new CircuitBreaker({ revertRateThreshold: 0.5, revertWindow: 20, dailyGasCapUsd: 10, dailyDrawdownCapUsd: 10, sanityMaxProfitBps: 1000, faultCooldownMin: 5 }),
      executor: EXEC,
      wallet: WALLET,
      cfg,
      logger: nullLogger,
      cached: {
        baseFee: () => 10_000_000n,
        blockNumber: () => 100n,
        balance: () => 10n ** 18n,
        sqrt: () => 2n ** 96n,
        l1Fee: () => 500_000_000_000n,
      },
    });
    const res = await b.submit(req);
    expect(res.status).toBe('dry-run');
    expect(rpcCalls).toBe(0); // ZERO RPC calls for block, balance, slot0, or L1 fee!
  });

  it('FAST_SEND_BLOCK and FAST_SEND_ALLOW_UNCHECKED allow skipping eth_call on block-triggered V4 routes', async () => {
    let simCalls = 0;
    let sentRaw: Hex | undefined;
    const prices = new PriceBook();
    prices.set(WETH, 3000, 'oracle');
    prices.set(USDC, 1, 'oracle');

    const cfg: BroadcasterConfig = {
      dryRun: false,
      minProfitUsd: 0.1,
      maxProfitShareBps: 2500,
      minPriorityFeePerGas: 1_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 5_000_000_000n,
      gasBufferBps: 1500,
      deadlineSec: 30,
      replaceAfterMs: 1_000,
      maxBumps: 0,
      stuckTimeoutMs: 5_000,
      pollMs: 10,
      priceCheckToleranceBps: 10,
      uncheckedMaxPriorityFeePerGas: 500_000_000n,
      useMeasuredGas: true,
      tipMode: 'all-in',
      feedFastSend: { maxRevertUsdPerDay: 0.5, blockTriggered: true, allowUnchecked: true },
    };

    const plan: Plan = {
      flashSource: FLASH_SOURCE.UNIV4,
      flashNative: false,
      flashToken: USDC,
      flashAmount: 1000n * 10n ** 6n,
      minProfit: 1n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 30),
      hops: [
        { venue: VENUE.UNIV4, venueKey: POOL_A, pool: POOL_A, tokenIn: USDC, tokenOut: WETH, minOut: 0n, data: '0x' },
        { venue: VENUE.UNIV3, venueKey: POOL_B, pool: POOL_B, tokenIn: WETH, tokenOut: USDC, minOut: 0n, data: '0x' },
      ],
      extra: '0x',
      checks: [],
    };

    const txHash = `0x${'cc'.repeat(32)}` as Hex;
    const client = {
      getTransactionReceipt: async () => ({
        transactionHash: txHash,
        status: 'success',
        gasUsed: 260_000n,
        effectiveGasPrice: 11_000_000n,
        logs: [],
      }),
    } as unknown as PublicClient;

    const nonces = new NonceManager({ getTransactionCount: async () => 7 }, WALLET);
    await nonces.warm();

    const b = new TxBroadcaster({
      chain: CHAINS.base,
      client,
      simulator: {
        simulate: async () => (++simCalls, { ok: true, profit: 5n * 10n ** 6n, gasUsed: 250_000n, latencyMs: 10 }),
      },
      prices,
      breaker: new CircuitBreaker({ revertRateThreshold: 0.5, revertWindow: 20, dailyGasCapUsd: 10, dailyDrawdownCapUsd: 10, sanityMaxProfitBps: 1000, faultCooldownMin: 5 }),
      executor: EXEC,
      wallet: WALLET,
      cfg,
      logger: nullLogger,
      signer: {
        address: async () => WALLET,
        sign: async () => ({ rawTx: '0x02deadbeef' as Hex, hash: txHash, from: WALLET }),
      },
      nonces,
      send: async (raw) => {
        sentRaw = raw;
        return txHash;
      },
      cached: {
        baseFee: () => 10_000_000n,
        blockNumber: () => 100n,
        balance: () => 10n ** 18n,
        sqrt: () => 2n ** 96n,
        l1Fee: () => 500_000_000_000n,
      },
    });

    const res = await b.submit({
      id: 'fast-v4-block',
      strategyId: STRATEGY.CROSS_DEX,
      plan,
      pickedAt: Date.now(),
      dataAgeMs: 5,
      expectedProfit: 5n * 10n ** 6n,
      expectedGas: 300_000n,
      block: 100n,
    });
    expect(res.status).toBe('included');
    expect(sentRaw).toBe('0x02deadbeef');
    expect(simCalls).toBe(0); // skipped eth_call completely!
    expect(b.stats.fastSent).toBe(1);
    expect(b.stats.fastWon).toBe(1);
  });

  it('enumerateCycles unlocks non-hub 2-hop pairs while keeping hubs prioritized', () => {
    const wbtcTok = { ...tok('cbBTC'), address: WBTC, symbol: 'WBTC', hub: false };
    const p1 = v2Pool(wbtcTok, tok('cbBTC'), 1.0, 10);
    const p2 = v2Pool(wbtcTok, tok('cbBTC'), 1.01, 10);
    // Without crossDexStarts: 0 cycles because neither WBTC nor cbBTC is a hub
    expect(enumerateCycles([p1, p2], [WETH, USDC], { crossDex: true, triangular: true, maxCycles: 100 }).cycles).toHaveLength(0);
    // With crossDexStarts: finds both WBTC and cbBTC 2-hop cross-DEX loops!
    const idx = enumerateCycles([p1, p2], [WETH, USDC], {
      crossDex: true,
      triangular: true,
      maxCycles: 100,
      crossDexStarts: [WETH, USDC, WBTC, cbBTC],
    });
    expect(idx.cycles.length).toBe(4);
    expect(idx.cycles.every((c) => c.strategyId === STRATEGY.CROSS_DEX)).toBe(true);
  });

  it('Engine submits distinct speculative feed opportunities on the same head block', async () => {
    const cheap = v2Pool(tok('WETH'), tok('USDC'), 3000, 100);
    const dear = v2Pool(tok('WETH'), tok('USDC'), 3060, 100);
    const watcher = makeWatcher([cheap, dear]);
    watcher.onHead(head(10n));

    const prices = new PriceBook();
    prices.set(WETH, 3000, 'oracle');
    prices.set(USDC, 1, 'oracle');
    const pm = FLASH_LOAN_WATERFALL.base[0]!.address.toLowerCase();
    const balances: Record<string, bigint> = {
      [`${pm}:${USDC.toLowerCase()}`]: 10n ** 15n,
      [`${pm}:${WETH.toLowerCase()}`]: 10n ** 24n,
    };
    const flash = new FlashBook(
      {
        chain: { contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } },
        multicall: async ({ contracts }: { contracts: { address: string; functionName: string; args: string[] }[] }) =>
          contracts.map((c) => {
            if (c.functionName === 'getEthBalance') return { status: 'success', result: 0n };
            return { status: 'success', result: balances[`${c.args[0]!.toLowerCase()}:${c.address.toLowerCase()}`] ?? 0n };
          }),
      } as unknown as PublicClient,
      FLASH_LOAN_WATERFALL.base,
      [WETH, USDC],
      WETH,
      nullLogger,
      false,
    );
    await flash.refresh();

    const sent: Parameters<Submitter['submit']>[0][] = [];
    const engine = new Engine({
      chain: CHAINS.base,
      watcher,
      prices,
      tokens,
      flash,
      submitter: { submit: async (r) => (sent.push(r), { status: 'skipped' }) },
      logger: nullLogger,
      cfg: { minProfitUsd: 1, maxTradeUsd: 250_000, crossDex: true, triangular: false, maxCycles: 100, deadlineSec: 10, gasBase: 150_000, gasPerHop: 130_000, sanityMaxProfitBps: 1000, maxSubmitPerUpdate: 2 },
    });
    engine.start();

    // First: block-triggered opportunity on block 11
    (watcher as unknown as { changed: Set<string> }).changed.add(cheap.meta.id);
    watcher.onHead(head(11n));
    await new Promise((r) => setImmediate(r));
    expect(sent).toHaveLength(1);

    // Now a speculative feed tx arrives STILL at head 11n — must NOT be dropped as a duplicate of block 11!
    const words = (...xs: bigint[]): Hex => encodeAbiParameters(xs.map(() => ({ type: 'uint256' })), xs);
    const r0 = cheap.state?.type === 'v2' ? cheap.state.reserve0 : 0n;
    const r1 = cheap.state?.type === 'v2' ? cheap.state.reserve1 : 0n;
    watcher.applySpeculative(
      [{ address: cheap.meta.address, topics: [TOPIC.UNIV2_SYNC as Hex], data: words(r0, r1) }],
      { hash: `0x${'f'.repeat(64)}`, from: WALLET, to: cheap.meta.address, data: '0x', value: 0n, gas: 100_000n, seenAt: Date.now() },
    );
    await new Promise((r) => setImmediate(r));
    expect(sent).toHaveLength(2);
    watcher.stop();
  });

  it('classifyLandedRevert classifies Arbitrum beaten-at-check reverts as lost-race on pruned free RPCs', async () => {
    // Real Arbitrum receipt: gasUsed 62,353, gasUsedForL1 10,679 -> L2 exec gas 51,674 (<100k)
    const prunedClient = {
      call: async () => {
        throw new Error('missing trie node');
      },
    } as unknown as PublicClient;
    const res = await classifyLandedRevert({
      client: prunedClient,
      wallet: WALLET,
      executor: EXEC,
      data: '0x1234',
      blockNumber: 533_370_138n,
      gasUsed: 62_353n,
      gasUsedForL1: 10_679n,
      gasIncludesL1: true,
    });
    expect(res.kind).toBe('lost-race');
    expect(res.why).toContain('51674 L2 gas');
  });
});
