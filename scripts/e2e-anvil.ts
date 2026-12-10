/**
 * End-to-end Phase 3 check on a local anvil fork of Base:
 *
 *   1. anvil --fork-url $BASE_FORK_RPC_URL
 *   2. forge script Deploy.s.sol  (owner = anvil #0, operator/execution wallet = anvil #1)
 *   3. dislocate the UniV3 WETH/USDC 0.05% pool by ~150 bps with a real swap
 *   4. size the UniV3 -> Slipstream loop with the real simulator
 *   5. DRY_RUN broadcaster: assessment only, nothing signed
 *   6. live broadcaster -> signer daemon over a Unix socket -> anvil; assert realised profit on-chain
 *
 *   npm run e2e:anvil
 *
 * Uses only anvil's public test keys. Nothing here touches a real network except the read-only fork.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWalletClient,
  http,
  maxUint256,
  parseAbi,
  parseEther,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { buildAllowlist } from '../src/config/allowlist.js';
import { CHAINS } from '../src/config/chains.js';
import { PROTOCOLS } from '../src/config/registry/venues.js';
import { CircuitBreaker } from '../src/core/circuitBreaker.js';
import { NonceManager } from '../src/core/nonceManager.js';
import { FLASH_SOURCE, STRATEGY, VENUE, encodeExecute, hopData, type Plan } from '../src/core/planCodec.js';
import { AaveOraclePriceSource } from '../src/core/prices.js';
import { makePublicClient } from '../src/core/rpc.js';
import { TxBroadcaster, type BroadcasterConfig } from '../src/core/txBroadcaster.js';
import { EthCallSimulator } from '../src/sim/simulator.js';
import { EnvKeySigner } from '../src/signer/backends.js';
import { SignerClient } from '../src/signer/client.js';
import { parseSignerEnv } from '../src/signer/env.js';
import { SignerDaemon } from '../src/signer/signerDaemon.js';
import { createLogger } from '../src/utils/logger.js';
import { sleep } from '../src/utils/mutex.js';

const FORK_RPC = process.env.BASE_FORK_RPC_URL ?? 'https://mainnet.base.org';
const PORT = 8547;
const RPC = `http://127.0.0.1:${PORT}`;
// anvil's well-known public dev keys
const OWNER_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OPERATOR_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const WHALE_KEY: Hex = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';

const log = createLogger('e2e');
const chain = CHAINS.base;
const P = PROTOCOLS.base;
const A = buildAllowlist('base');
const WETH = A.tokenMap.WETH!;
const USDC = A.tokenMap.USDC!;

const erc20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function deposit() payable',
]);
const v3Factory = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const slipFactory = parseAbi(['function getPool(address,address,int24) view returns (address)']);
const v3Pool = parseAbi(['function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)']);
const router02 = parseAbi([
  'struct P { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(P params) payable returns (uint256)',
]);

function must(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`E2E FAILED: ${msg}`);
}

async function startAnvil(): Promise<ChildProcess> {
  const p = spawn('anvil', ['--fork-url', FORK_RPC, '--port', String(PORT), '--silent', '--chain-id', '8453'], { stdio: 'inherit' });
  const client = makePublicClient('base', [RPC]);
  for (let i = 0; i < 100; i++) {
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
  const tmp = mkdtempSync(join(tmpdir(), 'arbitron-e2e-'));
  let daemon: SignerDaemon | undefined;
  let signerClient: SignerClient | undefined;
  try {
    const client = makePublicClient('base', [RPC]);
    log.info({ block: await client.getBlockNumber(), fork: FORK_RPC }, 'anvil fork up');

    const executor = deploy();
    log.info({ executor }, 'executor deployed and seeded from registry allowlist');

    // --- 3. dislocate UniV3 WETH/USDC 0.05% (WETH becomes cheap on Uni) ---
    const whale = privateKeyToAccount(WHALE_KEY);
    const wallet = createWalletClient({ account: whale, chain: base, transport: http(RPC) });
    await client.request({ method: 'anvil_setBalance' as never, params: [whale.address, `0x${parseEther('1000000').toString(16)}`] as never });
    const uniPool = await client.readContract({ address: P.uniswapV3!.factory, abi: v3Factory, functionName: 'getPool', args: [WETH, USDC, 500] });
    const slipPool = await client.readContract({ address: P.slipstream!.factories[0]!, abi: slipFactory, functionName: 'getPool', args: [WETH, USDC, 100] });
    const [sqrtP] = await client.readContract({ address: uniPool, abi: v3Pool, functionName: 'slot0' });
    const zeroForOne = WETH.toLowerCase() < USDC.toLowerCase();
    const limit = zeroForOne ? (sqrtP * (20_000n - 150n)) / 20_000n : (sqrtP * (20_000n + 150n)) / 20_000n;
    const dump = parseEther('200000');
    for (const h of [
      await wallet.writeContract({ address: WETH, abi: erc20, functionName: 'deposit', value: dump }),
      await wallet.writeContract({ address: WETH, abi: erc20, functionName: 'approve', args: [P.uniswapV3!.swapRouter, maxUint256] }),
      await wallet.writeContract({
        address: P.uniswapV3!.swapRouter,
        abi: router02,
        functionName: 'exactInputSingle',
        args: [{ tokenIn: WETH, tokenOut: USDC, fee: 500, recipient: whale.address, amountIn: dump, amountOutMinimum: 0n, sqrtPriceLimitX96: limit }],
      }),
    ]) {
      const r = await client.waitForTransactionReceipt({ hash: h });
      must(r.status === 'success', `setup tx ${h} reverted`);
    }
    log.info({ uniPool, slipPool }, 'UniV3 WETH/USDC dislocated ~150 bps');

    // --- 4. size the loop with the real simulator ---
    const operator = privateKeyToAccount(OPERATOR_KEY).address;
    const sim = new EthCallSimulator(client);
    const mkPlan = (size: bigint): Plan => ({
      flashSource: FLASH_SOURCE.UNIV4,
      flashNative: false,
      flashToken: USDC,
      flashAmount: size,
      minProfit: 1n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 60),
      hops: [
        { venue: VENUE.UNIV3, venueKey: P.uniswapV3!.factory, pool: uniPool, tokenIn: USDC, tokenOut: WETH, minOut: 0n, data: hopData.v3Fee(500) },
        { venue: VENUE.SLIPSTREAM, venueKey: P.slipstream!.factories[0]!, pool: slipPool, tokenIn: WETH, tokenOut: USDC, minOut: 0n, data: hopData.tickSpacing(100) },
      ],
      extra: '0x',
      checks: [],
    });
    let best: { size: bigint; profit: bigint } | undefined;
    for (const usd of [2_000n, 5_000n, 10_000n, 20_000n, 40_000n, 80_000n]) {
      const size = usd * 1_000_000n;
      const r = await sim.simulate({ from: operator, to: executor, data: encodeExecute(STRATEGY.CROSS_DEX, mkPlan(size)) });
      log.info({ sizeUsdc: usd, ...(r.ok ? { profit: r.profit, gas: r.gasUsed } : { revert: r.error }) }, 'sizing');
      if (r.ok && (!best || r.profit > best.profit)) best = { size, profit: r.profit };
    }
    must(best, 'no profitable size found');

    const cfg: BroadcasterConfig = {
      dryRun: true,
      minProfitUsd: 2,
      maxProfitShareBps: 5_000,
      maxPriorityFeePerGas: 5_000_000_000n,
      minPriorityFeePerGas: 0n,
      maxFeePerGas: 50_000_000_000n,
      gasBufferBps: 2_500,
      deadlineSec: 30,
      replaceAfterMs: 2_000,
      maxBumps: 3,
      stuckTimeoutMs: 30_000,
      pollMs: 200,
    };
    const common = {
      chain,
      client,
      simulator: sim,
      prices: new AaveOraclePriceSource(client, P.aaveV3!.oracle),
      executor,
      wallet: operator,
      logger: log.child({ mod: 'broadcaster' }),
      publicTxUrls: [RPC],
    };
    const req = { id: 'e2e-1', strategyId: STRATEGY.CROSS_DEX, plan: mkPlan(best.size) };
    const breakerCfg = { revertRateThreshold: 0.3, revertWindow: 20, dailyGasCapUsd: 50, dailyDrawdownCapUsd: 100, sanityMaxProfitBps: 1_000 };

    // --- 5. DRY_RUN ---
    const dry = await new TxBroadcaster({ ...common, breaker: new CircuitBreaker(breakerCfg), cfg }).submit(req);
    must(dry.status === 'dry-run', `dry run returned ${dry.status}: ${'reason' in dry ? dry.reason : ''}`);

    // --- 6. live through the signer daemon ---
    const socketPath = join(tmp, 'signer.sock');
    const env = parseSignerEnv({ SIGNER_BACKEND: 'env', EXECUTOR_PRIVATE_KEY: OPERATOR_KEY, SIGNER_SOCKET_PATH: socketPath, BASE_EXECUTOR_ADDRESS: executor });
    daemon = new SignerDaemon({ env, backend: new EnvKeySigner(OPERATOR_KEY), logger: createLogger('signer') });
    await daemon.start();
    signerClient = new SignerClient(socketPath);
    must((await signerClient.address()) === operator, 'signer address mismatch');

    const ownerAddr = privateKeyToAccount(OWNER_KEY).address;
    const before = await client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [ownerAddr] });
    const breaker = new CircuitBreaker(breakerCfg);
    const live = await new TxBroadcaster({
      ...common,
      breaker,
      cfg: { ...cfg, dryRun: false, priceCheckToleranceBps: 10 },
      signer: signerClient,
      nonces: new NonceManager(client, operator),
    }).submit(req);
    must(live.status === 'included', `live returned ${live.status}: ${'reason' in live ? live.reason : ''}`);
    must(!live.reverted, 'tx reverted');
    must(live.realizedProfit > 0n, 'no realised profit');
    must(live.assessment.checked, 'live trade carried no pre-swap price check');
    const after = await client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [ownerAddr] });
    must(after - before === live.realizedProfit, 'owner balance delta != Executed.profit');
    const float = await client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [executor] });
    must(float === 0n, `executor kept a float of ${float}`);

    // A tx the signer must refuse: arbitrary calldata to the executor.
    const refused = await signerClient
      .sign({ chainId: 8453, to: executor, data: '0xa9059cbb', nonce: 99, gas: 100_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n }, { kind: 'execute' })
      .then(() => false)
      .catch((e: { code?: string }) => e.code === 'REJECTED');
    must(refused, 'signer signed arbitrary calldata');

    log.info(
      {
        sizeUsdc: Number(best.size) / 1e6,
        dryRunNetUsd: dry.assessment.netUsd.toFixed(2),
        hash: live.hash,
        gasUsed: live.gasUsed,
        realizedProfitUsdc: Number(live.realizedProfit) / 1e6,
        netUsd: live.netUsd.toFixed(2),
        timing: live.assessment.timing,
        breaker: breaker.snapshot(),
      },
      'E2E PASSED',
    );
  } finally {
    signerClient?.close();
    await daemon?.stop();
    anvil.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
