import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeFunctionResult, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { CHAINS } from '../../src/config/chains.js';
import { CircuitBreaker } from '../../src/core/circuitBreaker.js';
import { FLASH_SOURCE, STRATEGY, VENUE, type Plan } from '../../src/core/planCodec.js';
import {
  isMeteredProviderUrl,
  makeTieredClients,
  selectWatcherWsUrls,
  sendRawTransactionTiered,
  splitRpcUrls,
  startSequencerWarmer,
} from '../../src/core/rpc.js';
import { RpcBudgetTracker, daysLeftInUtcMonth } from '../../src/core/rpcBudget.js';
import { TxBroadcaster, type BroadcasterConfig } from '../../src/core/txBroadcaster.js';
import { nullLogger } from '../../src/utils/logger.js';
import { PollFeed } from '../../src/watcher/feeds.js';
import { PriceBook } from '../../src/watcher/universe.js';
import { USDC, WETH } from '../engine/helpers.js';

const MAIN_URL = 'https://arb-mainnet.g.alchemy.com/v2/test-key';
const PUB_A = 'https://arbitrum-one-rpc.publicnode.com';
const PUB_B = 'https://1rpc.io/arb';
const EXEC = '0x000000000000000000000000000000000000e1ec' as Address;
const WALLET = '0x000000000000000000000000000000000000b071' as Address;
const POOL_A = '0x000000000000000000000000000000000000a001' as Address;
const POOL_B = '0x000000000000000000000000000000000000b002' as Address;
const POOL_C = '0x000000000000000000000000000000000000c003' as Address;

describe('RpcBudgetTracker & tiered failover routing', () => {
  it('computes 95% daily allowance across remaining UTC days and formats exact Railway log line', () => {
    // 2026-12-17 UTC -> 15 days left in December (17..31 inclusive): 30M * 0.95 / 15 = 1.90M/day
    let now = Date.parse('2026-12-17T10:00:00Z');
    expect(daysLeftInUtcMonth(now)).toBe(15);

    const budget = new RpcBudgetTracker({
      monthlyLimitCu: 30_000_000,
      utilization: 0.95,
      clock: () => now,
    });
    expect(budget.dailyAllowanceCu()).toBe(1_900_000);

    // Simulate 0.42M used today
    budget.recordCall({ method: 'eth_call', target: 'main', tier: 'scan', cuOverride: 420_000 });
    expect(budget.formatLogLine()).toBe(
      "node budget: 0.42M of today's 1.90M (month 0.42M of 30M); price scanning on main node",
    );

    // Exhaust the rest of today's 1.90M allowance -> scanning switches to public nodes
    budget.recordCall({ method: 'eth_call', target: 'main', tier: 'scan', cuOverride: 1_480_000 });
    expect(budget.canScanOnMain()).toBe(false);
    expect(budget.formatLogLine()).toBe(
      "node budget: 1.90M of today's 1.90M (month 1.90M of 30M); price scanning on public nodes",
    );

    // Roll over to next UTC day (2026-12-18 00:00:01 UTC -> 14 days left)
    now = Date.parse('2026-12-18T00:00:01Z');
    expect(budget.canScanOnMain()).toBe(true);
    const snap = budget.snapshot();
    expect(snap.todayUsedCu).toBe(0);
    expect(snap.monthUsedCu).toBe(1_900_000);
    // (30M - 1.9M) * 0.95 / 14 = 1,906,785
    expect(snap.dailyAllowanceCu).toBe(Math.floor(((30_000_000 - 1_900_000) * 0.95) / 14));
    expect(budget.formatLogLine()).toContain('price scanning on main node');

    // Roll over to next UTC month (2027-01-01) -> monthly count resets too
    now = Date.parse('2027-01-01T00:00:01Z');
    expect(budget.snapshot().monthUsedCu).toBe(0);
    expect(budget.snapshot().todayUsedCu).toBe(0);
  });

  it('persists monthly & daily CU usage to disk across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'arbitron-budget-'));
    try {
      const stateFile = join(dir, 'rpc-budget.json');
      const now = Date.parse('2026-12-17T12:00:00Z');
      const b1 = new RpcBudgetTracker({ stateFile, clock: () => now });
      b1.recordCall({ method: 'eth_call', target: 'main', tier: 'scan', cuOverride: 420_000 });
      b1.flush();

      const b2 = new RpcBudgetTracker({ stateFile, clock: () => now + 30_000 });
      expect(b2.snapshot().todayUsedCu).toBe(420_000);
      expect(b2.snapshot().monthUsedCu).toBe(420_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes background to public nodes, shifts scan to public when daily budget runs out, and keeps critical on main', async () => {
    const now = Date.parse('2026-12-17T12:00:00Z');
    // Small budget so 1 eth_call (26 CU) exhausts today's allowance
    const budget = new RpcBudgetTracker({
      monthlyLimitCu: 400, // 400 * 0.95 / 15 = 25 CU/day
      utilization: 0.95,
      clock: () => now,
    });
    const hits: { url: string; method: string }[] = [];
    const post = async (url: string, method: string) => {
      hits.push({ url, method });
      if (method === 'eth_blockNumber') return '0x64';
      if (method === 'eth_call') return '0x01';
      return '0x1';
    };

    const clients = makeTieredClients({
      chain: 'arbitrum',
      urls: [MAIN_URL, PUB_A, PUB_B],
      budget,
      includeDefaultPublic: false,
      multicallBatch: false,
      logger: nullLogger,
      post,
    });

    // 1. Background watcher always uses public nodes (0 main CU used)
    await clients.background.getBlockNumber();
    expect(hits[0]!.url).toBe(PUB_A);
    expect(budget.snapshot().todayUsedCu).toBe(0);

    // 2. Scan uses main node while daily budget remains
    await clients.scan.call({ to: POOL_A, data: '0x1234' });
    expect(hits[1]!.url).toBe(MAIN_URL);
    expect(budget.snapshot().todayUsedCu).toBe(26);
    expect(budget.isDailyBudgetExhausted()).toBe(true);

    // 3. Next scan call automatically shifts to public nodes now that daily allowance is spent
    await clients.scan.call({ to: POOL_A, data: '0x1234' });
    expect(hits[2]!.url).not.toBe(MAIN_URL);

    // 4. Critical pre-send check ALWAYS stays on main node even after daily allowance is spent!
    await clients.critical.call({ to: EXEC, data: '0x1234' });
    expect(hits[3]!.url).toBe(MAIN_URL);
    expect(budget.snapshot().todayUsedCu).toBe(52);
  });

  it('switches to public nodes for 60 seconds after 2 consecutive main-node failures, then retries main', async () => {
    let now = Date.parse('2026-12-17T12:00:00Z');
    const budget = new RpcBudgetTracker({
      failoverThreshold: 2,
      failoverCooldownMs: 60_000,
      clock: () => now,
    });

    let failMain = true;
    const calls: string[] = [];
    const post = async (url: string) => {
      calls.push(url);
      if (url === MAIN_URL && failMain) throw new Error('HTTP 503 service unavailable');
      return '0x64';
    };

    const clients = makeTieredClients({
      chain: 'arbitrum',
      urls: [MAIN_URL, PUB_A],
      budget,
      includeDefaultPublic: false,
      multicallBatch: false,
      logger: nullLogger,
      post,
    });

    // Failure #1 on main -> falls back to public for this call, but does NOT trip cooldown yet
    await clients.critical.getBlockNumber();
    expect(calls).toEqual([MAIN_URL, PUB_A]);
    expect(budget.isPrimaryInCooldown()).toBe(false);

    // Failure #2 in a row on main -> falls back to public AND trips 60s cooldown
    calls.length = 0;
    await clients.critical.getBlockNumber();
    expect(calls).toEqual([MAIN_URL, PUB_A]);
    expect(budget.isPrimaryInCooldown()).toBe(true);

    // During the 60s cooldown -> goes straight to public without touching main
    calls.length = 0;
    now += 30_000;
    await clients.critical.getBlockNumber();
    expect(calls).toEqual([PUB_A]);

    // After 60s cooldown expires -> retries main node again!
    calls.length = 0;
    failMain = false;
    now += 31_000;
    await clients.critical.getBlockNumber();
    expect(calls).toEqual([MAIN_URL]);
    expect(budget.snapshot().primaryConsecutiveFailures).toBe(0);
  });

  it('does NOT trip main-node failover on deterministic EVM execution reverts', async () => {
    const budget = new RpcBudgetTracker({ failoverThreshold: 2, failoverCooldownMs: 60_000 });
    const post = async () => {
      const err = new Error('execution reverted: GapGone') as Error & { code?: number };
      err.code = 3;
      throw err;
    };
    const clients = makeTieredClients({
      chain: 'arbitrum',
      urls: [MAIN_URL, PUB_A],
      budget,
      includeDefaultPublic: false,
      multicallBatch: false,
      logger: nullLogger,
      post,
    });

    await expect(clients.critical.call({ to: EXEC, data: '0x1234' })).rejects.toThrow(/execution reverted/);
    await expect(clients.critical.call({ to: EXEC, data: '0x1234' })).rejects.toThrow(/execution reverted/);
    expect(budget.isPrimaryInCooldown()).toBe(false);
    expect(budget.snapshot().primaryConsecutiveFailures).toBe(0);
    expect(budget.snapshot().todayUsedCu).toBe(52); // 2 x 26 CU counted accurately
  });

  it('sendRawTransactionTiered stays on main after daily budget exhaustion and fails over after 2 consecutive errors', async () => {
    let now = Date.parse('2026-12-17T12:00:00Z');
    const budget = new RpcBudgetTracker({
      monthlyLimitCu: 100, // immediately exhausted
      failoverThreshold: 2,
      failoverCooldownMs: 60_000,
      clock: () => now,
    });
    budget.recordCall({ method: 'eth_call', target: 'main', tier: 'scan', cuOverride: 200 });
    expect(budget.isDailyBudgetExhausted()).toBe(true);

    const txHash = `0x${'ab'.repeat(32)}` as Hex;
    const sentTo: string[] = [];

    // Even though daily budget is exhausted, tx send still uses main node first
    const h1 = await sendRawTransactionTiered({
      primaryUrl: MAIN_URL,
      publicUrls: [PUB_A],
      rawTx: '0x02deadbeef',
      budget,
      sendFn: async (url) => {
        sentTo.push(url);
        return txHash;
      },
    });
    expect(h1).toBe(txHash);
    expect(sentTo).toEqual([MAIN_URL]);

    // 2 consecutive send failures trip 60s cooldown -> 3rd send goes straight to public
    sentTo.length = 0;
    const failingMain = async (url: string) => {
      sentTo.push(url);
      if (url === MAIN_URL) throw new Error('HTTP 502 bad gateway');
      return txHash;
    };
    await sendRawTransactionTiered({ primaryUrl: MAIN_URL, publicUrls: [PUB_A], rawTx: '0x02aa', budget, sendFn: failingMain });
    await sendRawTransactionTiered({ primaryUrl: MAIN_URL, publicUrls: [PUB_A], rawTx: '0x02bb', budget, sendFn: failingMain });
    expect(budget.isPrimaryInCooldown()).toBe(true);

    sentTo.length = 0;
    await sendRawTransactionTiered({ primaryUrl: MAIN_URL, publicUrls: [PUB_A], rawTx: '0x02cc', budget, sendFn: failingMain });
    expect(sentTo).toEqual([PUB_A]);

    // After 60s, main is tried again
    now += 61_000;
    sentTo.length = 0;
    await sendRawTransactionTiered({
      primaryUrl: MAIN_URL,
      publicUrls: [PUB_A],
      rawTx: '0x02dd',
      budget,
      sendFn: async (url) => {
        sentTo.push(url);
        return txHash;
      },
    });
    expect(sentTo).toEqual([MAIN_URL]);
  });

  it('batches concurrent readContract price quotes via Multicall3 into a single eth_call (26 CU)', async () => {
    const budget = new RpcBudgetTracker();
    const MC3_ABI = parseAbi([
      'struct Result { bool success; bytes returnData; }',
      'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns (Result[] returnData)',
    ]);
    const SLOT0_ABI = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96)']);
    const retWord = encodeFunctionResult({ abi: SLOT0_ABI, functionName: 'slot0', result: 2n ** 96n });

    let rpcCount = 0;
    const post = async (_url: string, method: string) => {
      rpcCount++;
      expect(method).toBe('eth_call');
      return encodeFunctionResult({
        abi: MC3_ABI,
        functionName: 'aggregate3',
        result: [
          { success: true, returnData: retWord },
          { success: true, returnData: retWord },
          { success: true, returnData: retWord },
        ],
      });
    };

    const clients = makeTieredClients({
      chain: 'arbitrum',
      urls: [MAIN_URL, PUB_A],
      budget,
      includeDefaultPublic: false,
      multicallBatch: true,
      post,
    });

    const [p1, p2, p3] = await Promise.all([
      clients.scan.readContract({ address: POOL_A, abi: SLOT0_ABI, functionName: 'slot0' }),
      clients.scan.readContract({ address: POOL_B, abi: SLOT0_ABI, functionName: 'slot0' }),
      clients.scan.readContract({ address: POOL_C, abi: SLOT0_ABI, functionName: 'slot0' }),
    ]);
    expect([p1, p2, p3]).toEqual([2n ** 96n, 2n ** 96n, 2n ** 96n]);
    expect(rpcCount).toBe(1); // 3 separate reads collapsed into ONE Multicall3 eth_call!
    expect(budget.snapshot().todayUsedCu).toBe(26);
  });

  it('TxBroadcaster.autoPriceChecks batches uncached V3 slot0 reads into one multicall', async () => {
    let multicallCalls = 0;
    let singleReadCalls = 0;
    const scanClient = {
      multicall: async ({ contracts }: { contracts: unknown[] }) => {
        multicallCalls++;
        return contracts.map(() => ({ status: 'success', result: 2n ** 96n }));
      },
      readContract: async () => {
        singleReadCalls++;
        return 2n ** 96n;
      },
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

    const b = new TxBroadcaster({
      chain: CHAINS.base,
      client: scanClient,
      scanClient,
      simulator: { simulate: async () => ({ ok: true, profit: 5n * 10n ** 6n, gasUsed: 250_000n }) },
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
        sqrt: () => undefined, // force RPC read
        l1Fee: () => 500_000_000_000n,
      },
    });

    const res = await b.submit({
      id: 'mc-checks',
      strategyId: STRATEGY.CROSS_DEX,
      plan,
      expectedProfit: 5n * 10n ** 6n,
      expectedGas: 280_000n,
      block: 100n,
    });
    expect(res.status).toBe('dry-run');
    expect(multicallCalls).toBe(1);
    expect(singleReadCalls).toBe(0);
  });

  it('PollFeed backs off from 1s to 4s in quiet markets and wakes immediately on wake()', async () => {
    let now = 10_000;
    let polls = 0;
    const mockClient = {
      request: async ({ method }: { method: string }) => {
        if (method === 'eth_getBlockByNumber') {
          polls++;
          return {
            number: `0x${(100 + polls).toString(16)}`,
            hash: `0x${String(polls).padStart(64, 'a')}`,
            parentHash: `0x${String(polls - 1).padStart(64, 'a')}`,
            timestamp: '0x65000000',
            baseFeePerGas: '0x1',
          };
        }
        return [];
      },
    } as unknown as PublicClient;

    const feed = new PollFeed({
      client: mockClient,
      label: 'http-poll',
      logger: nullLogger,
      intervalMs: 1_000,
      quietIntervalMs: 4_000,
      quietAfterMs: 4_000,
      clock: () => now,
      handlers: {
        onHead: () => undefined,
        onLog: () => undefined,
        onConnected: () => undefined,
        onDisconnected: () => undefined,
      },
    });

    feed.start();
    await new Promise((r) => setTimeout(r, 15));
    expect(feed.currentIntervalMs()).toBe(1_000); // active right after start

    // Quiet for 4+ seconds with no pool logs -> backs off to 4s
    now += 4_500;
    expect(feed.currentIntervalMs()).toBe(4_000);

    // Pool trade / price move calls wake() -> snaps back to 1s and polls immediately!
    const beforeWake = polls;
    feed.wake();
    await new Promise((r) => setTimeout(r, 15));
    expect(feed.currentIntervalMs()).toBe(1_000);
    expect(polls).toBeGreaterThan(beforeWake);
    feed.stop();
  });

  it('splitRpcUrls auto-populates free public fallbacks for mainnet URLs but stays isolated for localhost', () => {
    const arb = splitRpcUrls('arbitrum', [MAIN_URL]);
    expect(arb.primaryUrl).toBe(MAIN_URL);
    expect(arb.publicUrls.length).toBeGreaterThanOrEqual(3);
    expect(arb.publicUrls).toContain('https://arb1.arbitrum.io/rpc');

    const local = splitRpcUrls('arbitrum', ['http://127.0.0.1:8545']);
    expect(local.primaryUrl).toBe('http://127.0.0.1:8545');
    expect(local.publicUrls).toEqual([]);
  });

  it('startSequencerWarmer deduplicates URLs, pings immediately on interval, ignores errors, and stops cleanly', async () => {
    const pings: string[] = [];
    const stop = startSequencerWarmer([PUB_A, PUB_A, PUB_B, ''], 25, async (url) => {
      pings.push(url);
      if (url === PUB_B) throw new Error('transient timeout');
    });
    expect(pings).toEqual([PUB_A, PUB_B]);
    await new Promise((r) => setTimeout(r, 40));
    expect(pings.length).toBeGreaterThanOrEqual(4);
    stop();
    const countAfterStop = pings.length;
    await new Promise((r) => setTimeout(r, 40));
    expect(pings.length).toBe(countAfterStop);
  });

  it('selectWatcherWsUrls diverts Alchemy/metered WebSockets to free public WSS by default and blocks metered raceSwapWs', () => {
    expect(isMeteredProviderUrl('wss://base-mainnet.g.alchemy.com/v2/abc')).toBe(true);
    expect(isMeteredProviderUrl('wss://arbitrum-mainnet.infura.io/ws/v3/abc')).toBe(true);
    expect(isMeteredProviderUrl('wss://base-rpc.publicnode.com')).toBe(false);
    expect(isMeteredProviderUrl('ws://127.0.0.1:8545')).toBe(false);

    // Base configured with ONLY Alchemy WSS -> diverted to free public WSS
    const baseOnlyAlchemy = selectWatcherWsUrls('base', ['wss://base-mainnet.g.alchemy.com/v2/secret']);
    expect(baseOnlyAlchemy.strippedMetered).toBe(1);
    expect(baseOnlyAlchemy.wsUrls).toContain('wss://base-rpc.publicnode.com');
    expect(baseOnlyAlchemy.wsUrls.some(isMeteredProviderUrl)).toBe(false);
    expect(baseOnlyAlchemy.raceSwapWs && isMeteredProviderUrl(baseOnlyAlchemy.raceSwapWs)).toBe(false);

    // Arbitrum configured with Alchemy + PublicNode -> strips Alchemy and tops up with free Tenderly WS
    const arbMixed = selectWatcherWsUrls('arbitrum', [
      'wss://arb-mainnet.g.alchemy.com/v2/secret',
      'wss://arbitrum-one-rpc.publicnode.com',
    ]);
    expect(arbMixed.strippedMetered).toBe(1);
    expect(arbMixed.wsUrls).toEqual([
      'wss://arbitrum-one-rpc.publicnode.com',
      'wss://arbitrum.gateway.tenderly.co',
    ]);
    expect(arbMixed.raceSwapWs).toBe('wss://arbitrum.gateway.tenderly.co');

    // Opt-in allowMeteredWs=true with includeDefaultPublic=false keeps Alchemy only, still refuses metered raceSwapWs
    const arbAllowed = selectWatcherWsUrls('base', ['wss://base-mainnet.g.alchemy.com/v2/secret'], {
      allowMeteredWs: true,
      includeDefaultPublic: false,
    });
    expect(arbAllowed.strippedMetered).toBe(0);
    expect(arbAllowed.wsUrls).toEqual(['wss://base-mainnet.g.alchemy.com/v2/secret']);
    expect(arbAllowed.raceSwapWs).toBeUndefined();
  });

  it('sendRawTransaction reuses a persistent keep-alive TCP socket across calls', async () => {
    const http = await import('node:http');
    const { sendRawTransaction } = await import('../../src/core/rpc.js');
    let sockets = 0;
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'ab'.repeat(32)}` }));
      });
    });
    srv.on('connection', () => sockets++);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    try {
      const h1 = await sendRawTransaction(`http://127.0.0.1:${port}`, '0x02aa');
      const h2 = await sendRawTransaction(`http://127.0.0.1:${port}`, '0x02bb');
      expect(h1).toBe(`0x${'ab'.repeat(32)}`);
      expect(h2).toBe(`0x${'ab'.repeat(32)}`);
      expect(sockets).toBe(1);
    } finally {
      srv.close();
    }
  });
});
