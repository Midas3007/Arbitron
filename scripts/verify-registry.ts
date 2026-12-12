/**
 * On-chain registry verifier.
 *
 *   npm run verify:registry                 # all chains
 *   npm run verify:registry -- base arbitrum
 *   npm run verify:registry -- --strict     # template chains also fail the run
 *
 * Exit code is non-zero if any check fails on an `enabled` chain (or on any chain
 * with --strict). Run this in CI and before every deploy; the engine also runs a
 * subset of these checks at boot.
 */
import 'dotenv/config';
import {
  createPublicClient,
  encodeAbiParameters,
  getContractAddress,
  http,
  keccak256,
  parseAbi,
  type Address,
  type PublicClient,
} from 'viem';
import { CHAINS, CHAIN_KEYS } from '../src/config/chains.js';
import { TOKENS, getToken } from '../src/config/registry/tokens.js';
import { FLASH_LOAN_WATERFALL, PROTOCOLS } from '../src/config/registry/venues.js';
import type { ChainKey, ChainProtocols, TokenInfo, UniswapV2Like, UniswapV3Like } from '../src/config/types.js';

/** Public endpoints used only when the env var is unset — fine for read-only verification. */
const PUBLIC_RPC: Record<ChainKey, string> = {
  base: 'https://mainnet.base.org',
  arbitrum: 'https://arb1.arbitrum.io/rpc',
  polygon: 'https://polygon-bor-rpc.publicnode.com',
  optimism: 'https://mainnet.optimism.io',
  avalanche: 'https://api.avax.network/ext/bc/C/rpc',
};

const ABI = {
  erc20: parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']),
  erc4626: parseAbi([
    'function asset() view returns (address)',
    'function convertToAssets(uint256) view returns (uint256)',
    'function totalAssets() view returns (uint256)',
  ]),
  factoryGetter: parseAbi(['function factory() view returns (address)']),
  deployerGetter: parseAbi(['function deployer() view returns (address)']),
  v2Factory: parseAbi(['function getPair(address,address) view returns (address)']),
  v3Factory: parseAbi([
    'function getPool(address,address,uint24) view returns (address)',
    'function feeAmountTickSpacing(uint24) view returns (int24)',
  ]),
  v4Periphery: parseAbi(['function poolManager() view returns (address)']),
  aeroRouter: parseAbi(['function defaultFactory() view returns (address)']),
  clFactory: parseAbi(['function allPoolsLength() view returns (uint256)']),
  curve: parseAbi(['function coins(uint256) view returns (address)']),
  aaveProvider: parseAbi([
    'function getPool() view returns (address)',
    'function getPriceOracle() view returns (address)',
    'function getPoolDataProvider() view returns (address)',
  ]),
  aavePool: parseAbi(['function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)']),
  balV2Vault: parseAbi(['function getProtocolFeesCollector() view returns (address)']),
  balV2Fees: parseAbi(['function getFlashLoanFeePercentage() view returns (uint256)']),
  opGpo: parseAbi(['function getL1FeeUpperBound(uint256) view returns (uint256)']),
  arbGasInfo: parseAbi(['function getPricesInWei() view returns (uint256,uint256,uint256,uint256,uint256,uint256)']),
};

type Result = { chain: ChainKey; check: string; ok: boolean; detail: string };
const results: Result[] = [];

const eq = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
/** On-chain symbols sometimes use unicode (USD₮0) — compare on an ASCII-folded form. */
const foldSymbol = (s: string) => s.replace(/₮/g, 'T').toUpperCase();

async function check(chain: ChainKey, name: string, fn: () => Promise<string | true>) {
  try {
    const r = await fn();
    results.push({ chain, check: name, ok: r === true, detail: r === true ? 'ok' : r });
  } catch (e) {
    const msg = e instanceof Error ? e.message.split('\n')[0] : String(e);
    results.push({ chain, check: name, ok: false, detail: `error: ${msg}` });
  }
}

async function hasCode(c: PublicClient, a: Address) {
  const code = await c.getCode({ address: a });
  return !!code && code !== '0x';
}

function sortTokens(a: Address, b: Address): [Address, Address] {
  return a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
}

/** Probe pair for CREATE2 checks: wrapped native + the first stable hub. */
function probePair(chain: ChainKey): [Address, Address] {
  const list = TOKENS[chain] as readonly TokenInfo[];
  const native = CHAINS[chain].wrappedNative;
  const stable = list.find((t) => t.class === 'stable' && t.hub)!;
  return [native, stable.address];
}

async function verifyV2Like(c: PublicClient, chain: ChainKey, label: string, v2: UniswapV2Like) {
  await check(chain, `${label}.router -> factory`, async () => {
    const got = await c.readContract({ address: v2.router, abi: ABI.factoryGetter, functionName: 'factory' });
    return eq(got, v2.factory) ? true : `router.factory()=${got}`;
  });
  await check(chain, `${label}.CREATE2 pair derivation`, async () => {
    const [t0, t1] = sortTokens(...probePair(chain));
    const onchain = await c.readContract({ address: v2.factory, abi: ABI.v2Factory, functionName: 'getPair', args: [t0, t1] });
    if (onchain === '0x0000000000000000000000000000000000000000') return 'probe pair does not exist';
    // V2 salt = keccak256(abi.encodePacked(token0, token1))
    const salt = keccak256(`0x${t0.slice(2)}${t1.slice(2)}`);
    const derived = getContractAddress({ opcode: 'CREATE2', from: v2.factory, salt, bytecodeHash: v2.pairInitCodeHash });
    return eq(derived, onchain) ? true : `derived ${derived} != factory ${onchain}`;
  });
}

async function verifyV3Like(c: PublicClient, chain: ChainKey, label: string, v: UniswapV3Like, routerGetter: 'factory' | 'deployer') {
  const expected = routerGetter === 'factory' ? v.factory : v.poolDeployer;
  await check(chain, `${label}.factory code`, async () => ((await hasCode(c, v.factory)) ? true : 'no code'));
  if (!/^0x0{40}$/.test(v.swapRouter)) await check(chain, `${label}.swapRouter -> ${routerGetter}`, async () => {
    const abi = routerGetter === 'factory' ? ABI.factoryGetter : ABI.deployerGetter;
    const got = await c.readContract({ address: v.swapRouter, abi, functionName: routerGetter });
    return eq(got, expected) ? true : `router.${routerGetter}()=${got}`;
  });
  await check(chain, `${label}.quoterV2 -> ${routerGetter}`, async () => {
    const abi = routerGetter === 'factory' ? ABI.factoryGetter : ABI.deployerGetter;
    const got = await c.readContract({ address: v.quoterV2, abi, functionName: routerGetter });
    return eq(got, expected) ? true : `quoter.${routerGetter}()=${got}`;
  });
  for (const [fee, spacing] of Object.entries(v.feeTiers)) {
    await check(chain, `${label}.feeTier ${fee} spacing`, async () => {
      const got = await c.readContract({ address: v.factory, abi: ABI.v3Factory, functionName: 'feeAmountTickSpacing', args: [Number(fee)] });
      return got === spacing ? true : `spacing=${got}, expected ${spacing}`;
    });
  }
  // CREATE2 derivation: proves poolDeployer + init code hash are right, which the
  // executor relies on to authenticate swap callbacks.
  await check(chain, `${label}.CREATE2 pool derivation`, async () => {
    const [t0, t1] = sortTokens(...probePair(chain));
    for (const fee of Object.keys(v.feeTiers).map(Number)) {
      const onchain = await c.readContract({ address: v.factory, abi: ABI.v3Factory, functionName: 'getPool', args: [t0, t1, fee] });
      if (onchain === '0x0000000000000000000000000000000000000000') continue;
      const salt = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }], [t0, t1, fee]));
      const derived = getContractAddress({ opcode: 'CREATE2', from: v.poolDeployer, salt, bytecodeHash: v.poolInitCodeHash });
      return eq(derived, onchain) ? true : `fee ${fee}: derived ${derived} != factory ${onchain}`;
    }
    return 'no probe pool found to test against';
  });
}

async function verifyChain(chain: ChainKey) {
  const cfg = CHAINS[chain];
  const url = process.env[cfg.rpcEnv.http]?.split(',')[0]?.trim() || PUBLIC_RPC[chain];
  const c = createPublicClient({ transport: http(url, { timeout: 20_000, retryCount: 3 }), batch: { multicall: true } }) as PublicClient;
  const p = PROTOCOLS[chain] as ChainProtocols;

  await check(chain, 'chainId', async () => {
    const id = await c.getChainId();
    return id === cfg.chainId ? true : `rpc chainId ${id} != ${cfg.chainId}`;
  });
  await check(chain, 'multicall3 code', async () => ((await hasCode(c, cfg.core.multicall3)) ? true : 'no code'));
  await check(chain, 'permit2 code', async () => ((await hasCode(c, cfg.core.permit2)) ? true : 'no code'));
  await check(chain, 'wrappedNative registered', async () => (getToken(chain, cfg.wrappedNative) ? true : 'missing from TOKENS'));

  // L1 data fee oracle
  const l1 = cfg.l1Fee;
  if (l1.kind === 'opStack') {
    await check(chain, 'GasPriceOracle.getL1FeeUpperBound', async () => {
      const fee = await c.readContract({ address: l1.gasPriceOracle, abi: ABI.opGpo, functionName: 'getL1FeeUpperBound', args: [500n] });
      return fee > 0n ? true : 'returned 0';
    });
  } else if (l1.kind === 'arbitrum') {
    await check(chain, 'ArbGasInfo.getPricesInWei', async () => {
      const r = await c.readContract({ address: l1.arbGasInfo, abi: ABI.arbGasInfo, functionName: 'getPricesInWei' });
      return r[5] > 0n ? true : 'zero L2 gas price';
    });
  }

  // Tokens
  for (const t of TOKENS[chain] as readonly TokenInfo[]) {
    await check(chain, `token ${t.symbol}`, async () => {
      const [sym, dec] = await Promise.all([
        c.readContract({ address: t.address, abi: ABI.erc20, functionName: 'symbol' }),
        c.readContract({ address: t.address, abi: ABI.erc20, functionName: 'decimals' }),
      ]);
      if (dec !== t.decimals) return `decimals ${dec} != ${t.decimals}`;
      const want = t.onchainSymbol ?? t.symbol;
      if (foldSymbol(sym) !== foldSymbol(want)) return `symbol "${sym}" != "${want}"`;
      return true;
    });
  }

  // Uniswap V2
  if (p.uniswapV2) await verifyV2Like(c, chain, 'uniswapV2', p.uniswapV2);
  if (p.sushiV2) await verifyV2Like(c, chain, 'sushiV2', p.sushiV2);
  if (p.uniswapV3) await verifyV3Like(c, chain, 'uniswapV3', p.uniswapV3, 'factory');
  if (p.sushiV3) await verifyV3Like(c, chain, 'sushiV3', p.sushiV3, 'factory');
  if (p.ramsesV3) {
    const v = p.ramsesV3;
    await check(chain, 'ramsesV3.CREATE2 pool derivation (salt = token0, token1, int24 tickSpacing)', async () => {
      const [t0, t1] = sortTokens(...probePair(chain));
      for (const ts of Object.keys(v.feeTiers).map(Number)) {
        const onchain = await c.readContract({ address: v.factory, abi: parseAbi(['function getPool(address,address,int24) view returns (address)']), functionName: 'getPool', args: [t0, t1, ts] });
        if (onchain === '0x0000000000000000000000000000000000000000') continue;
        const salt = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'int24' }], [t0, t1, ts]));
        const derived = getContractAddress({ opcode: 'CREATE2', from: v.poolDeployer, salt, bytecodeHash: v.poolInitCodeHash });
        return eq(derived, onchain) ? true : `ts ${ts}: derived ${derived} != factory ${onchain}`;
      }
      return 'no probe pool found to test against';
    });
  }
  if (p.camelotV2) {
    const v = p.camelotV2;
    await check(chain, 'camelotV2.router -> factory', async () => {
      const got = await c.readContract({ address: v.router, abi: ABI.factoryGetter, functionName: 'factory' });
      return eq(got, v.factory) ? true : `router.factory()=${got}`;
    });
    await check(chain, 'camelotV2.getPair(probe) exists', async () => {
      const [t0, t1] = sortTokens(...probePair(chain));
      const got = await c.readContract({ address: v.factory, abi: ABI.v2Factory, functionName: 'getPair', args: [t0, t1] });
      return got !== '0x0000000000000000000000000000000000000000' ? true : 'no probe pair';
    });
  }
  if (p.camelotV3) {
    const v = p.camelotV3;
    await check(chain, 'camelotV3.poolByPair(probe) exists and has globalState()', async () => {
      const [t0, t1] = sortTokens(...probePair(chain));
      const pool = await c.readContract({ address: v.factory, abi: parseAbi(['function poolByPair(address,address) view returns (address)']), functionName: 'poolByPair', args: [t0, t1] });
      if (pool === '0x0000000000000000000000000000000000000000') return 'no probe pool';
      const g = await c.readContract({ address: pool, abi: parseAbi(['function globalState() view returns (uint160, int24, uint16, uint16)']), functionName: 'globalState' });
      // Directional-fee Algebra: words 2 and 3 are fees (pips). A single-fee pool would show a
      // timepoint index in word 3, usually far above any fee: the engine would then misprice 1->0.
      return g[2] <= 50_000 && g[3] <= 50_000 ? true : `globalState fees look wrong: ${g[2]}, ${g[3]} (single-fee Algebra?)`;
    });
  }
  if (p.pancakeV3) await verifyV3Like(c, chain, 'pancakeV3', p.pancakeV3, 'deployer');

  // Uniswap V4
  if (p.uniswapV4) {
    const v4 = p.uniswapV4;
    await check(chain, 'uniswapV4.poolManager code', async () => ((await hasCode(c, v4.poolManager)) ? true : 'no code'));
    await check(chain, 'uniswapV4.stateView -> poolManager', async () => {
      const got = await c.readContract({ address: v4.stateView, abi: ABI.v4Periphery, functionName: 'poolManager' });
      return eq(got, v4.poolManager) ? true : `stateView.poolManager()=${got}`;
    });
    await check(chain, 'uniswapV4.quoter -> poolManager', async () => {
      const got = await c.readContract({ address: v4.quoter, abi: ABI.v4Periphery, functionName: 'poolManager' });
      return eq(got, v4.poolManager) ? true : `quoter.poolManager()=${got}`;
    });
    await check(chain, 'uniswapV4.universalRouter code', async () => ((await hasCode(c, v4.universalRouter)) ? true : 'no code'));
  }

  if (p.aerodromeV2) {
    const a = p.aerodromeV2;
    await check(chain, 'aerodromeV2.router -> poolFactory', async () => {
      const got = await c.readContract({ address: a.router, abi: ABI.aeroRouter, functionName: 'defaultFactory' });
      return eq(got, a.poolFactory) ? true : `router.defaultFactory()=${got}`;
    });
  }

  if (p.slipstream) {
    const s = p.slipstream;
    for (const f of s.factories) {
      await check(chain, `slipstream.factory ${f.slice(0, 8)} pools`, async () => {
        const n = await c.readContract({ address: f, abi: ABI.clFactory, functionName: 'allPoolsLength' });
        return n > 0n ? true : 'no pools';
      });
    }
    for (const [name, a] of [['swapRouter', s.swapRouter], ['quoter', s.quoter]] as const) {
      await check(chain, `slipstream.${name} -> factory`, async () => {
        const got = await c.readContract({ address: a, abi: ABI.factoryGetter, functionName: 'factory' });
        return s.factories.some((f) => eq(f, got)) ? true : `${name}.factory()=${got} not allowlisted`;
      });
    }
  }

  if (p.balancerV2) {
    const vault = p.balancerV2.vault;
    await check(chain, 'balancerV2.flashLoanFee', async () => {
      const collector = await c.readContract({ address: vault, abi: ABI.balV2Vault, functionName: 'getProtocolFeesCollector' });
      const fee = await c.readContract({ address: collector, abi: ABI.balV2Fees, functionName: 'getFlashLoanFeePercentage' });
      const expected = FLASH_LOAN_WATERFALL[chain].find((s) => s.kind === 'balancerV2')?.expectedFeeBps ?? 0;
      const bps = Number((fee * 10_000n) / 10n ** 18n);
      return bps === expected ? true : `flash fee ${bps} bps != expected ${expected}`;
    });
  }
  if (p.balancerV3) {
    const vault = p.balancerV3.vault;
    await check(chain, 'balancerV3.vault code', async () => ((await hasCode(c, vault)) ? true : 'no code'));
  }

  for (const pool of p.curve?.pools ?? []) {
    await check(chain, `curve ${pool.name}`, async () => {
      for (let i = 0; i < pool.coins.length; i++) {
        const got = await c.readContract({ address: pool.address, abi: ABI.curve, functionName: 'coins', args: [BigInt(i)] });
        if (!eq(got, pool.coins[i])) return `coins(${i})=${got}`;
      }
      return true;
    });
  }

  if (p.aaveV3) {
    const a = p.aaveV3;
    await check(chain, 'aaveV3.provider.getPool', async () => {
      const got = await c.readContract({ address: a.addressesProvider, abi: ABI.aaveProvider, functionName: 'getPool' });
      return eq(got, a.pool) ? true : `getPool()=${got}`;
    });
    await check(chain, 'aaveV3.provider.getPriceOracle', async () => {
      const got = await c.readContract({ address: a.addressesProvider, abi: ABI.aaveProvider, functionName: 'getPriceOracle' });
      return eq(got, a.oracle) ? true : `getPriceOracle()=${got}`;
    });
    await check(chain, 'aaveV3.provider.getPoolDataProvider', async () => {
      const got = await c.readContract({ address: a.addressesProvider, abi: ABI.aaveProvider, functionName: 'getPoolDataProvider' });
      return eq(got, a.dataProvider) ? true : `getPoolDataProvider()=${got}`;
    });
    await check(chain, 'aaveV3.FLASHLOAN_PREMIUM_TOTAL', async () => {
      const got = await c.readContract({ address: a.pool, abi: ABI.aavePool, functionName: 'FLASHLOAN_PREMIUM_TOTAL' });
      const expected = FLASH_LOAN_WATERFALL[chain].find((s) => s.kind === 'aaveV3')?.expectedFeeBps;
      return Number(got) === expected ? true : `premium ${got} bps != expected ${expected}`;
    });
  }

  for (const v of p.erc4626 ?? []) {
    await check(chain, `erc4626 ${v.symbol}`, async () => {
      const [asset, sym, dec] = await Promise.all([
        c.readContract({ address: v.address, abi: ABI.erc4626, functionName: 'asset' }),
        c.readContract({ address: v.address, abi: ABI.erc20, functionName: 'symbol' }),
        c.readContract({ address: v.address, abi: ABI.erc20, functionName: 'decimals' }),
      ]);
      if (!eq(asset, v.asset)) return `asset()=${asset}`;
      if (!getToken(chain, v.asset)) return 'underlying asset not in token registry';
      if (dec !== v.decimals) return `decimals ${dec} != ${v.decimals}`;
      if (sym !== v.symbol) return `symbol "${sym}" != "${v.symbol}"`;
      const rate = await c.readContract({ address: v.address, abi: ABI.erc4626, functionName: 'convertToAssets', args: [10n ** BigInt(dec)] });
      return rate > 0n ? true : 'convertToAssets returned 0';
    });
  }

  for (const src of FLASH_LOAN_WATERFALL[chain]) {
    await check(chain, `flash source ${src.kind} code`, async () => ((await hasCode(c, src.address)) ? true : 'no code'));
  }
}

async function main() {
  const args = process.argv.slice(2);
  const strict = args.includes('--strict');
  const selected = (args.filter((a) => !a.startsWith('--')) as ChainKey[]).filter((k) => CHAIN_KEYS.includes(k));
  const chains = selected.length ? selected : CHAIN_KEYS;

  await Promise.all(chains.map((k) => verifyChain(k)));

  let blocking = 0;
  for (const chain of chains) {
    const cfg = CHAINS[chain];
    const rs = results.filter((r) => r.chain === chain);
    const failed = rs.filter((r) => !r.ok);
    const gating = cfg.enabled || strict;
    console.log(`\n=== ${cfg.name} (${cfg.status}${cfg.enabled ? ', enabled' : ', disabled'}) — ${rs.length - failed.length}/${rs.length} passed`);
    for (const r of rs) console.log(`  ${r.ok ? 'PASS' : gating ? 'FAIL' : 'WARN'}  ${r.check}${r.ok ? '' : `  — ${r.detail}`}`);
    if (gating) blocking += failed.length;
  }
  console.log(blocking ? `\n${blocking} blocking failure(s).` : '\nAll gating checks passed.');
  process.exit(blocking ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
