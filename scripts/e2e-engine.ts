/**
 * End-to-end Phase 4 check on a local anvil fork of Base. Nothing is hand-built: the engine finds
 * the trade on its own.
 *
 *   1. anvil --fork-url $BASE_FORK_RPC_URL; deploy + seed the executor (anvil keys only)
 *   2. build the pool universe from the fork; start the watcher on anvil's WebSocket
 *   3. start the engine wired to the real broadcaster -> signer daemon (Unix socket) -> anvil
 *   4. a whale dumps WETH into one WETH/USDC pool (a real price gap)
 *   5. assert: the watcher saw it, the engine found and sized a loop, the broadcaster simulated,
 *      signed and sent it, it was included, and the profit swept to the owner equals the engine's
 *      own prediction to the last unit (zero model drift), with zero float left in the executor.
 *
 *   PATH=$HOME/.foundry/bin:$PATH npx tsx scripts/e2e-engine.ts
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWalletClient, decodeEventLog, http, maxUint256, parseAbi, parseEther, type Address, type Hex } from 'viem';
import { UNIFIED_EXECUTOR_ABI } from '../src/core/executorAbi.js';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { CHAINS } from '../src/config/chains.js';
import { TOKENS } from '../src/config/registry/tokens.js';
import { FLASH_LOAN_WATERFALL, PROTOCOLS } from '../src/config/registry/venues.js';
import type { TokenInfo } from '../src/config/types.js';
import { CircuitBreaker } from '../src/core/circuitBreaker.js';
import { NonceManager } from '../src/core/nonceManager.js';
import { makePublicClient } from '../src/core/rpc.js';
import { TxBroadcaster, type BroadcasterConfig, type ExecutionOutcome, type ExecutionRequest } from '../src/core/txBroadcaster.js';
import { Engine } from '../src/engine/engine.js';
import { FlashBook } from '../src/engine/flash.js';
import { EthCallSimulator } from '../src/sim/simulator.js';
import { EnvKeySigner } from '../src/signer/backends.js';
import { SignerClient } from '../src/signer/client.js';
import { parseSignerEnv } from '../src/signer/env.js';
import { SignerDaemon } from '../src/signer/signerDaemon.js';
import { createLogger } from '../src/utils/logger.js';
import { sleep } from '../src/utils/mutex.js';
import { ChainWatcher } from '../src/watcher/chainWatcher.js';
import { WsFeed } from '../src/watcher/feeds.js';
import { buildUniverse } from '../src/watcher/universe.js';

/** E2E_FLASH=aave: only the paid Aave source is offered, to prove the fallback path end to end. */
const AAVE_ONLY = process.env.E2E_FLASH === 'aave';
const FORK_RPC = process.env.BASE_FORK_RPC_URL ?? 'https://base-rpc.publicnode.com';
const PORT = 8548;
const RPC = `http://127.0.0.1:${PORT}`;
const OWNER_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OPERATOR_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const WHALE_KEY: Hex = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';

// E2E_LOW_GAS=1: start the gas wallet at 0.0015 ETH and expect the contract to refill it to 0.004.
const LOW_GAS = process.env.E2E_LOW_GAS === '1';

const log = createLogger('e2e-engine');
const chain = CHAINS.base;
const P = PROTOCOLS.base;
// A handful of tokens keeps the fork's upstream fetches within a public RPC's rate limit.
const tokens: readonly TokenInfo[] = TOKENS.base.filter((t) => ['WETH', 'USDC', 'USDT', 'cbBTC', 'cbETH'].includes(t.symbol));
const READER = { chunkSize: 100, concurrency: 1, retries: 6 };
const WETH = tokens.find((t) => t.symbol === 'WETH')!.address;
const USDC = tokens.find((t) => t.symbol === 'USDC')!.address;

const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function deposit() payable']);
const v3Factory = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const v3Pool = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96, int24 tick)']);
const router02 = parseAbi([
  'struct P { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(P params) payable returns (uint256)',
]);

function must(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`E2E FAILED: ${msg}`);
}

async function startAnvil(): Promise<ChildProcess> {
  const p = spawn('anvil', ['--fork-url', FORK_RPC, '--port', String(PORT), '--silent', '--chain-id', '8453', '--retries', '10', '--fork-retry-backoff', '1000'], { stdio: 'inherit' });
  const client = makePublicClient('base', [RPC]);
  for (let i = 0; i < 150; i++) {
    try {
      await client.getBlockNumber();
      return p;
    } catch {
      await sleep(200);
    }
  }
  p.kill();
  throw new Error('anvil did not start');
}

function deploy(): Address {
  const owner = privateKeyToAccount(OWNER_KEY).address;
  const operator = privateKeyToAccount(OPERATOR_KEY).address;
  const r = spawnSync(
    'forge',
    ['script', 'contracts/script/Deploy.s.sol', '--rpc-url', RPC, '--broadcast', '--private-key', OWNER_KEY, '--slow'],
    { env: { ...process.env, CHAIN: 'base', OWNER_ADDRESS: owner, EXECUTION_WALLET: operator }, encoding: 'utf8' },
  );
  const m = /UnifiedExecutor:\s+(0x[0-9a-fA-F]{40})/.exec(r.stdout);
  if (r.status !== 0 || !m) throw new Error(`deploy failed:\n${r.stdout}\n${r.stderr}`);
  return m[1] as Address;
}

async function main(): Promise<void> {
  const anvil = await startAnvil();
  const tmp = mkdtempSync(join(tmpdir(), 'arbitron-e2e-engine-'));
  let daemon: SignerDaemon | undefined;
  let signerClient: SignerClient | undefined;
  let watcher: ChainWatcher | undefined;
  try {
    const client = makePublicClient('base', [RPC], 30_000);
    const forkBlock = await client.getBlockNumber(); // nothing mined yet: the block the fork copies
    log.info({ block: forkBlock }, 'anvil fork up');
    const executor = deploy();
    const owner = privateKeyToAccount(OWNER_KEY).address;
    const operator = privateKeyToAccount(OPERATOR_KEY).address;
    // Anvil's public test key has a sweeper contract attached on real Base (EIP-7702). Strip it:
    // a real execution wallet is a plain account, and the sweeper would forward away any refill.
    await client.request({ method: 'anvil_setCode' as never, params: [operator, '0x'] as never });
    log.info({ executor }, 'executor deployed');

    // --- 2. universe + watcher on anvil's WebSocket
    const universe = await buildUniverse({ client, protocols: P, tokens, weth: WETH, oracle: P.aaveV3.oracle, minDepthUsd: 1_000, maxPools: 150, windowWords: 2, logger: log, reader: READER, discoveryClient: makePublicClient('base', [FORK_RPC], 30_000), trustDiscoveryStates: true, discoveryBlock: forkBlock });
    watcher = new ChainWatcher({
      chain,
      client,
      protocols: P,
      pools: universe.pools,
      logger: log,
      windowWords: 2,
      reconcileMs: 0,
      reader: READER,
      makeFeeds: (handlers) => [new WsFeed({ url: `ws://127.0.0.1:${PORT}`, label: 'anvil-ws', handlers, logger: log, staleMs: 600_000 })],
    });

    // --- 3. signer daemon + broadcaster + engine
    const socketPath = join(tmp, 'signer.sock');
    daemon = new SignerDaemon({
      env: parseSignerEnv({ SIGNER_BACKEND: 'env', EXECUTOR_PRIVATE_KEY: OPERATOR_KEY, SIGNER_SOCKET_PATH: socketPath, BASE_EXECUTOR_ADDRESS: executor }),
      backend: new EnvKeySigner(OPERATOR_KEY),
      logger: createLogger('signer', 'warn'),
    });
    await daemon.start();
    signerClient = new SignerClient(socketPath);
    must((await signerClient.address()) === operator, 'signer address mismatch');

    const cfg: BroadcasterConfig = {
      dryRun: false,
      minProfitUsd: 1,
      maxProfitShareBps: 5_000,
      maxPriorityFeePerGas: 5_000_000_000n,
      minPriorityFeePerGas: 0n,
      maxFeePerGas: 50_000_000_000n,
      gasBufferBps: 2_500,
      deadlineSec: 60,
      replaceAfterMs: 10_000,
      maxBumps: 0,
      stuckTimeoutMs: 60_000,
      tipMode: 'all-in',
      useMeasuredGas: true,
      priceCheckToleranceBps: 10,
      uncheckedMaxPriorityFeePerGas: 500_000_000n,
    };
    const broadcaster = new TxBroadcaster({
      chain,
      client,
      simulator: new EthCallSimulator(client),
      prices: universe.prices,
      breaker: new CircuitBreaker({ revertRateThreshold: 0.5, revertWindow: 20, dailyGasCapUsd: 50, dailyDrawdownCapUsd: 100, sanityMaxProfitBps: 1_000 }),
      executor,
      wallet: operator,
      cfg,
      logger: log,
      signer: signerClient,
      nonces: new NonceManager(client, operator, 2),
      publicTxUrls: [RPC],
    });
    const results: { req: ExecutionRequest; out: ExecutionOutcome }[] = [];
    const flash = new FlashBook(client, AAVE_ONLY ? FLASH_LOAN_WATERFALL.base.filter((s) => s.kind === 'aaveV3') : FLASH_LOAN_WATERFALL.base, tokens.filter((t) => t.hub).map((t) => t.address), WETH, log);
    await flash.refresh();
    const engine = new Engine({
      chain,
      watcher,
      prices: universe.prices,
      tokens,
      flash,
      logger: log,
      submitter: {
        submit: async (req) => {
          const out = await broadcaster.submit(req);
          results.push({ req, out });
          return out;
        },
      },
      cfg: { minProfitUsd: 1, maxTradeUsd: 250_000, crossDex: true, triangular: true, maxCycles: 20_000, deadlineSec: 60, gasBase: 150_000, gasPerHop: 130_000, sanityMaxProfitBps: 1_000, maxSubmitPerUpdate: 1 },
    });
    engine.start();
    watcher.start();
    for (let i = 0; i < 50 && !watcher.head; i++) await sleep(100);
    must(watcher.stats.feedsUp === 1, 'watcher WebSocket did not connect');

    // --- 4. dislocate UniV3 WETH/USDC 0.05% by ~150 bps
    const whale = privateKeyToAccount(WHALE_KEY);
    const wallet = createWalletClient({ account: whale, chain: base, transport: http(RPC) });
    await client.request({ method: 'anvil_setBalance' as never, params: [whale.address, `0x${parseEther('1000000').toString(16)}`] as never });
    const uniPool = await client.readContract({ address: P.uniswapV3.factory, abi: v3Factory, functionName: 'getPool', args: [WETH, USDC, 500] });
    must(watcher.pools.has(uniPool.toLowerCase()), 'UniV3 WETH/USDC 0.05% not in the tracked universe');
    const [sqrtP] = await client.readContract({ address: uniPool, abi: v3Pool, functionName: 'slot0' });
    const zeroForOne = WETH.toLowerCase() < USDC.toLowerCase();
    const limit = zeroForOne ? (sqrtP * (20_000n - 150n)) / 20_000n : (sqrtP * (20_000n + 150n)) / 20_000n;
    const dump = parseEther('200000');
    for (const h of [
      await wallet.writeContract({ address: WETH, abi: erc20, functionName: 'deposit', value: dump }),
      await wallet.writeContract({ address: WETH, abi: erc20, functionName: 'approve', args: [P.uniswapV3.swapRouter, maxUint256] }),
    ]) must((await client.waitForTransactionReceipt({ hash: h })).status === 'success', 'setup tx reverted');

    if (LOW_GAS) {
      // Gas wallet nearly empty: the contract should refill it from this trade's WETH profit.
      await client.request({ method: 'anvil_setBalance' as never, params: [operator, `0x${parseEther('0.0015').toString(16)}`] as never });
    }
    const before = await client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [owner] });
    const beforeWeth = await client.readContract({ address: WETH, abi: erc20, functionName: 'balanceOf', args: [owner] });
    const t0 = Date.now();
    const h = await wallet.writeContract({
      address: P.uniswapV3.swapRouter,
      abi: router02,
      functionName: 'exactInputSingle',
      args: [{ tokenIn: WETH, tokenOut: USDC, fee: 500, recipient: whale.address, amountIn: dump, amountOutMinimum: 0n, sqrtPriceLimitX96: limit }],
    });
    must((await client.waitForTransactionReceipt({ hash: h })).status === 'success', 'dislocation swap reverted');
    log.info('pool dislocated; waiting for the engine');

    // --- 5. wait for an included trade
    for (let i = 0; i < 300 && !results.some((r) => r.out.status === 'included'); i++) await sleep(100);
    const won = results.find((r) => r.out.status === 'included');
    for (const r of results) log.info({ id: r.req.id, status: r.out.status, reason: (r.out as { reason?: string }).reason }, 'broadcaster outcome');
    must(won, `no trade included (${results.length} submitted)`);
    const tookMs = Date.now() - t0;

    const after = await client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [owner] });
    const afterWeth = await client.readContract({ address: WETH, abi: erc20, functionName: 'balanceOf', args: [owner] });
    const flashToken = won.req.plan.flashToken.toLowerCase();
    const realised = flashToken === USDC.toLowerCase() ? after - before : flashToken === WETH.toLowerCase() ? afterWeth - beforeWeth : -1n;
    const floatLeft = await client.readContract({ address: won.req.plan.flashToken, abi: erc20, functionName: 'balanceOf', args: [executor] });
    log.info(
      {
        route: won.req.plan.hops.map((x) => `${x.tokenIn.slice(0, 6)}->${x.tokenOut.slice(0, 6)}@v${x.venue}`).join(' '),
        flashToken: won.req.plan.flashToken,
        flashAmount: won.req.plan.flashAmount,
        expected: won.req.expectedProfit,
        realised,
        dislocationToIncludedMs: tookMs,
        watcher: watcher.stats,
        engine: engine.stats,
      },
      'trade included',
    );
    must(realised > 0n, 'owner did not receive profit');
    if (AAVE_ONLY) {
      must(won.req.plan.flashSource === 4, `expected an Aave-funded trade, got flash source ${won.req.plan.flashSource}`);
      // The engine rounds Aave's fee up, so it may under-predict by at most 1 unit, never over.
      const exp = won.req.expectedProfit ?? -1n;
      must(exp > 0n && realised >= exp && realised - exp <= 1n, `realised ${realised} vs engine prediction ${won.req.expectedProfit}`);
    } else {
      // With a gas refill, the owner receives the profit less what went to the gas wallet.
      let refill = 0n;
      if (won.out.status === 'included') {
        const rc = await client.getTransactionReceipt({ hash: won.out.hash });
        for (const l of rc.logs) {
          if (l.address.toLowerCase() !== executor.toLowerCase()) continue;
          try {
            const ev = decodeEventLog({ abi: UNIFIED_EXECUTOR_ABI, data: l.data, topics: l.topics });
            if (ev.eventName === 'TopUp') refill += (ev.args as { amount: bigint }).amount;
          } catch {}
        }
      }
      if (LOW_GAS) {
        const bal = await client.getBalance({ address: operator });
        log.info({ refillWei: refill, operatorBalanceWei: bal }, 'gas wallet refilled from profit');
        must(refill > 0n && bal >= parseEther('0.0039'), `gas wallet not refilled (refill ${refill}, balance ${bal})`);
      } else must(refill === 0n, 'unexpected top-up');
      must(realised + refill === won.req.expectedProfit, `realised ${realised} + refill ${refill} != engine prediction ${won.req.expectedProfit}`);
    }
    must(floatLeft === 0n, `executor kept a float of ${floatLeft}`);
    log.info('E2E ENGINE PASSED');
  } finally {
    watcher?.stop();
    signerClient?.close();
    await daemon?.stop();
    anvil.kill();
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    log.error({ err: (e as Error).message }, 'e2e failed');
    process.exit(1);
  },
);
