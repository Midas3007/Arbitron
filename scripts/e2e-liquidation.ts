/**
 * End-to-end check of the Aave liquidation worker on a local anvil fork of Base.
 *
 *   1. anvil fork (automine for setup, then 1 s blocks); deploy + seed the executor (anvil keys only)
 *   2. a test borrower supplies WETH on Aave and borrows USDC close to the limit
 *   3. the WETH price source is replaced by a test feed a few % lower: HF 0.995, now underwater
 *   4. the worker (seeded with nothing but the borrower's address) reads the health factor,
 *      builds the plan, and the broadcaster simulates, signs (isolated signer) and sends it
 *   5. assert: included, profit reached the owner, zero float left in the executor, the
 *      borrower's debt went down
 *
 *   PATH=$HOME/.foundry/bin:$PATH npx tsx scripts/e2e-liquidation.ts
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWalletClient, http, maxUint256, pad, parseAbi, parseEther, toHex, type Address, type Hex } from 'viem';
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
import { LiquidationWorker } from '../src/workers/liquidationWorker.js';

const FORK_RPC = process.env.BASE_FORK_RPC_URL ?? 'https://base-rpc.publicnode.com';
const PORT = 8549;
const RPC = `http://127.0.0.1:${PORT}`;
const OWNER_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OPERATOR_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const BORROWER_KEY: Hex = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';
// Price drop is sized so HF lands at 0.995: a realistic just-underwater borrower whose edge is
// about the liquidation bonus (the breaker's 10% sanity ceiling stays at its real value).
const TARGET_HF = BigInt(Math.round(Number(process.env.E2E_TARGET_HF ?? '0.995') * 1e6)) * 10n ** 12n;
// Below HF 0.95 Aave lets the whole debt go: run with E2E_TARGET_HF=0.93 to test that path.
const FULL = TARGET_HF <= 95n * 10n ** 16n;

const log = createLogger('e2e-liquidation');
const chain = CHAINS.base;
const P = PROTOCOLS.base;
const AAVE = P.aaveV3!;
const tokens: readonly TokenInfo[] = TOKENS.base.filter((t) => ['WETH', 'USDC', 'USDT', 'cbBTC', 'cbETH'].includes(t.symbol));
const READER = { chunkSize: 100, concurrency: 1, retries: 6 };
const WETH = tokens.find((t) => t.symbol === 'WETH')!.address;
const USDC = tokens.find((t) => t.symbol === 'USDC')!.address;

const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function deposit() payable']);
const aavePool = parseAbi([
  'function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)',
  'function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)',
  'function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)',
]);
const oracle = parseAbi(['function getSourceOfAsset(address) view returns (address)', 'function getAssetPrice(address) view returns (uint256)']);
const dp = parseAbi(['function getUserReserveData(address,address) view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint40,bool)']);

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

async function deploy(client: ReturnType<typeof makePublicClient>): Promise<Address> {
  const owner = privateKeyToAccount(OWNER_KEY).address;
  const operator = privateKeyToAccount(OPERATOR_KEY).address;
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync('forge', ['script', 'contracts/script/Deploy.s.sol', '--rpc-url', RPC, '--broadcast', '--private-key', OWNER_KEY, '--slow'], {
      env: { ...process.env, CHAIN: 'base', OWNER_ADDRESS: owner, EXECUTION_WALLET: operator },
      encoding: 'utf8',
    });
    const m = /UnifiedExecutor:\s+(0x[0-9a-fA-F]{40})/.exec(r.stdout);
    // forge sometimes asks the fork's upstream for the receipt and gets refused; the deploy
    // itself is local and usually mined, so accept it if the code is there.
    if (m && (r.status === 0 || ((await client.getCode({ address: m[1] as Address })) ?? '0x').length > 2)) return m[1] as Address;
    if (attempt >= 3) throw new Error(`deploy failed:\n${r.stdout}\n${r.stderr}`);
    log.warn({ attempt }, 'deploy receipt lookup failed, retrying');
  }
}

async function main(): Promise<void> {
  const anvil = await startAnvil();
  const tmp = mkdtempSync(join(tmpdir(), 'arbitron-e2e-liq-'));
  let daemon: SignerDaemon | undefined;
  let signerClient: SignerClient | undefined;
  let watcher: ChainWatcher | undefined;
  let worker: LiquidationWorker | undefined;
  try {
    const client = makePublicClient('base', [RPC], 30_000);
    const forkBlock = await client.getBlockNumber(); // nothing mined yet: the block the fork copies
    log.info({ block: forkBlock }, 'anvil fork up');
    const executor = await deploy(client);
    const owner = privateKeyToAccount(OWNER_KEY).address;
    const operator = privateKeyToAccount(OPERATOR_KEY).address;
    // Anvil's public test key has a sweeper contract attached on real Base (EIP-7702). Strip it:
    // a real execution wallet is a plain account, and the sweeper would forward away any refill.
    await client.request({ method: 'anvil_setCode' as never, params: [operator, '0x'] as never });
    log.info({ executor }, 'executor deployed');

    // --- 2. a borrower at the limit: supply 20 WETH, borrow 99.9% of what Aave allows in USDC
    const borrower = privateKeyToAccount(BORROWER_KEY);
    const bw = createWalletClient({ account: borrower, chain: base, transport: http(RPC) });
    const wait = async (h: Hex, what: string) => must((await client.waitForTransactionReceipt({ hash: h })).status === 'success', `${what} reverted`);
    await wait(await bw.writeContract({ address: WETH, abi: erc20, functionName: 'deposit', value: parseEther('20') }), 'wrap');
    await wait(await bw.writeContract({ address: WETH, abi: erc20, functionName: 'approve', args: [AAVE.pool, maxUint256] }), 'approve');
    await wait(await bw.writeContract({ address: AAVE.pool, abi: aavePool, functionName: 'supply', args: [WETH, parseEther('20'), borrower.address, 0] }), 'supply');
    const [, , availBase] = await client.readContract({ address: AAVE.pool, abi: aavePool, functionName: 'getUserAccountData', args: [borrower.address] });
    const usdcPx = await client.readContract({ address: AAVE.oracle, abi: oracle, functionName: 'getAssetPrice', args: [USDC] });
    const borrowAmt = (availBase * 999n * 10n ** 6n) / (1000n * usdcPx);
    await wait(await bw.writeContract({ address: AAVE.pool, abi: aavePool, functionName: 'borrow', args: [USDC, borrowAmt, 2n, 0, borrower.address] }), 'borrow');
    const debtBefore = (await client.readContract({ address: AAVE.dataProvider, abi: dp, functionName: 'getUserReserveData', args: [USDC, borrower.address] }))[2];
    log.info({ borrower: borrower.address, debtUsdc: Number(debtBefore) / 1e6 }, 'test borrower opened');

    // --- 3. drop the WETH oracle price just enough for HF 0.995 (test feed at the price source)
    const hf0 = (await client.readContract({ address: AAVE.pool, abi: aavePool, functionName: 'getUserAccountData', args: [borrower.address] }))[5];
    const src = await client.readContract({ address: AAVE.oracle, abi: oracle, functionName: 'getSourceOfAsset', args: [WETH] });
    const px = await client.readContract({ address: AAVE.oracle, abi: oracle, functionName: 'getAssetPrice', args: [WETH] });
    const code = JSON.parse(readFileSync('contracts/out/FixedPriceFeed.sol/FixedPriceFeed.json', 'utf8')).deployedBytecode.object as Hex;
    await client.request({ method: 'anvil_setCode' as never, params: [src, code] as never });
    const newPx = (px * TARGET_HF) / hf0;
    await client.request({ method: 'anvil_setStorageAt' as never, params: [src, pad('0x0', { size: 32 }), pad(toHex(newPx), { size: 32 })] as never });
    const hf = (await client.readContract({ address: AAVE.pool, abi: aavePool, functionName: 'getUserAccountData', args: [borrower.address] }))[5];
    log.info({ oldPrice: Number(px) / 1e8, newPrice: Number(newPx) / 1e8, hfBefore: Number(hf0) / 1e18, hf: Number(hf) / 1e18 }, 'WETH oracle price dropped');
    must(hf < 10n ** 18n, `borrower not liquidatable after the drop (HF ${Number(hf) / 1e18})`);

    // 1 s blocks from here on, so heads stay fresh for the watcher (setup above ran in automine)
    await client.request({ method: 'evm_setIntervalMining' as never, params: [1] as never });

    // --- 4. universe + watcher, signer, broadcaster, worker
    const universe = await buildUniverse({ client, protocols: P, tokens, weth: WETH, oracle: AAVE.oracle, minDepthUsd: 1_000, maxPools: 150, windowWords: 2, logger: log, reader: READER, discoveryClient: makePublicClient('base', [FORK_RPC], 30_000), trustDiscoveryStates: true, discoveryBlock: forkBlock });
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
    watcher.start();
    // Universe prices came from the live oracle; the engine-side USD values don't matter here.

    const socketPath = join(tmp, 'signer.sock');
    daemon = new SignerDaemon({
      env: parseSignerEnv({ SIGNER_BACKEND: 'env', EXECUTOR_PRIVATE_KEY: OPERATOR_KEY, SIGNER_SOCKET_PATH: socketPath, BASE_EXECUTOR_ADDRESS: executor }),
      backend: new EnvKeySigner(OPERATOR_KEY),
      logger: createLogger('signer', 'warn'),
    });
    await daemon.start();
    signerClient = new SignerClient(socketPath);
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
      breaker: new CircuitBreaker({ revertRateThreshold: 0.5, revertWindow: 20, dailyGasCapUsd: 50, dailyDrawdownCapUsd: 100, sanityMaxProfitBps: FULL ? 2_500 : 1_000 }), // FULL: the test drops the oracle 7% but not DEX prices, a fake extra edge
      executor,
      wallet: operator,
      cfg,
      logger: log,
      signer: signerClient,
      nonces: new NonceManager(client, operator, 2),
      publicTxUrls: [RPC],
    });
    const flash = new FlashBook(client, FLASH_LOAN_WATERFALL.base, tokens.map((t) => t.address), WETH, log, false);
    await flash.refresh();
    const results: { req: ExecutionRequest; out: ExecutionOutcome }[] = [];
    const usdcOwnerBefore = await client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [owner] });
    for (let i = 0; i < 50 && !watcher.head; i++) await sleep(100);
    worker = new LiquidationWorker({
      chain: 'base',
      client,
      aave: AAVE,
      tokens,
      pools: () => watcher!.pools.values(),
      isFresh: (p) => watcher!.isFresh(p),
      flash,
      submitter: {
        submit: async (req) => {
          const out = await broadcaster.submit(req);
          results.push({ req, out });
          return out;
        },
      },
      logger: log,
      head: () => watcher!.head?.number,
      seedUsers: [borrower.address],
      cfg: { minProfitUsd: 1, maxTradeUsd: 250_000, hotHf: 1.05, hotSweepMs: 500, sweepMs: 30_000, lookbackBlocks: 5n, logSpan: 1_000n, deadlineSec: 60 },
    });
    const t0 = Date.now();
    await worker.start();

    // --- 5. wait for an included liquidation
    let won: { req: ExecutionRequest; out: ExecutionOutcome } | undefined;
    for (let i = 0; i < 120 && !won; i++) {
      won = results.find((r) => r.out.status === 'included');
      if (!won) await sleep(250);
    }
    must(won, `no liquidation included (${results.length} tries: ${results.map((r) => ('reason' in r.out ? r.out.reason : r.out.status)).join('; ')})`);
    await sleep(3_000); // let any second try land before judging
    const reverted = results.filter((r) => r.out.status === 'included' && r.out.reverted);
    must(reverted.length === 0, `${reverted.length} liquidation tx(s) reverted on chain (wasted gas)`);
    const usdcOwnerAfter = await client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [owner] });
    const debtAfter = (await client.readContract({ address: AAVE.dataProvider, abi: dp, functionName: 'getUserReserveData', args: [USDC, borrower.address] }))[2];
    const floats = await Promise.all([USDC, WETH].map((t) => client.readContract({ address: t, abi: erc20, functionName: 'balanceOf', args: [executor] })));
    const profit = usdcOwnerAfter - usdcOwnerBefore;
    log.info(
      {
        route: won.req.route,
        flashSource: won.req.plan.flashSource,
        debtToCover: won.req.plan.flashAmount,
        profitUsdc: Number(profit) / 1e6,
        realizedProfit: won.out.status === 'included' ? won.out.realizedProfit : undefined,
        gasUsed: won.out.status === 'included' ? won.out.gasUsed : undefined,
        debtBefore: Number(debtBefore) / 1e6,
        debtAfter: Number(debtAfter) / 1e6,
        detectToIncludedMs: Date.now() - t0,
        worker: worker.stats,
      },
      'liquidation included',
    );
    must(profit > 0n, 'owner did not receive profit');
    must(won.out.status === 'included' && profit === won.out.realizedProfit, `owner received ${profit}, executor reported ${won.out.status === 'included' ? won.out.realizedProfit : '?'}`);
    must(floats.every((f) => f === 0n), `executor kept a float: ${floats.join(', ')}`);
    must(debtAfter < debtBefore, 'borrower debt did not go down');
    if (FULL) must(debtAfter === 0n, `full liquidation left ${debtAfter} of debt (Aave would revert on dust)`);
    log.info('E2E LIQUIDATION PASSED');
  } finally {
    worker?.stop();
    watcher?.stop();
    await daemon?.stop?.();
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
