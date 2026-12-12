/**
 * On-chain checks for the token candidates (TODO 15 Dec §5, step 1). Read-only.
 *
 *   npm run check:candidates                 # both chains
 *   npm run check:candidates -- arbitrum     # one chain
 *
 * RPC: ARBITRUM_HTTP_RPC_URLS / BASE_HTTP_RPC_URLS (first URL), else the chains' public RPCs.
 *
 * For each candidate:
 *   - code, symbol() and decimals() match the registry entry; Aave oracle price shown when there is one
 *   - upgradeable proxy? (EIP-1967 implementation slot) -> 'upgradeable' quirk
 *   - plain transfer: eth_simulateV1 moves 1 token from its deepest pool to a fresh address and
 *     reads the balance back; anything but the exact amount (fee, rebase) = FAIL
 *   - depth: the hub token's balance in each Uniswap V3 / Sushi V3 / Uniswap V2 / Sushi V2 pool
 *     against the chain's hubs, x2, in USD (hubs priced by the Aave oracle, so candidates without an
 *     Aave reserve work too). PASS needs one pool >= MIN_DEPTH_USD (default 25,000).
 *     The engine also drops pools under MIN_POOL_DEPTH_USD at runtime.
 * 30-day volume isn't measured here (that needs a log scan per pool); the dry run's "would
 * execute" before/after comparison is the volume check.
 */
import 'dotenv/config';
import { createPublicClient, encodeFunctionData, http, parseAbi, type Address, type PublicClient } from 'viem';
import { simulateCalls } from 'viem/actions';
import { CHAINS } from '../src/config/chains.js';
import { CANDIDATE_TOKENS, type Candidate } from '../src/config/registry/candidates.js';
import { TOKENS } from '../src/config/registry/tokens.js';
import { getProtocols } from '../src/config/registry/venues.js';
import type { TokenInfo } from '../src/config/types.js';

const PUBLIC_RPC = { arbitrum: 'https://arb1.arbitrum.io/rpc', base: 'https://mainnet.base.org' } as const;
const MIN_DEPTH_USD = Number(process.env.MIN_DEPTH_USD ?? 25_000);
const PROBE = '0x000000000000000000000000000000000000dEaD' as Address;
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

const ERC20 = parseAbi([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address,uint256) returns (bool)',
]);
const V3F = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const V2F = parseAbi(['function getPair(address,address) view returns (address)']);
const ORACLE = parseAbi(['function getAssetPrice(address) view returns (uint256)']);
const ZERO = '0x0000000000000000000000000000000000000000';

type Chain = 'arbitrum' | 'base';
interface PoolDepth {
  venue: string;
  pool: Address;
  hub: string;
  usd: number;
}

async function depthFor(c: PublicClient, chain: Chain, cand: Candidate, oracle: Address | undefined): Promise<PoolDepth[]> {
  const p = getProtocols(chain);
  const hubs = (TOKENS[chain] as readonly TokenInfo[]).filter((t) => t.hub);
  const out: PoolDepth[] = [];
  for (const hub of hubs) {
    const hubPrice = oracle ? Number(await c.readContract({ address: oracle, abi: ORACLE, functionName: 'getAssetPrice', args: [hub.address] }).catch(() => 0n)) / 1e8 : 0;
    if (!(hubPrice > 0)) continue;
    const lookups: { venue: string; get: () => Promise<Address> }[] = [];
    for (const [name, v] of [['uniV3', p.uniswapV3], ['sushiV3', p.sushiV3]] as const) {
      if (!v) continue;
      for (const fee of Object.keys(v.feeTiers).map(Number)) {
        lookups.push({ venue: `${name} ${fee / 10_000}%`, get: () => c.readContract({ address: v.factory, abi: V3F, functionName: 'getPool', args: [cand.address, hub.address, fee] }) });
      }
    }
    for (const [name, v] of [['uniV2', p.uniswapV2], ['sushiV2', p.sushiV2]] as const) {
      if (v) lookups.push({ venue: name, get: () => c.readContract({ address: v.factory, abi: V2F, functionName: 'getPair', args: [cand.address, hub.address] }) });
    }
    for (const l of lookups) {
      const pool = await l.get().catch(() => ZERO as Address);
      if (pool === ZERO) continue;
      const bal = await c.readContract({ address: hub.address, abi: ERC20, functionName: 'balanceOf', args: [pool] }).catch(() => 0n);
      // Two-sided depth ~ 2x the hub side.
      out.push({ venue: l.venue, pool, hub: hub.symbol, usd: (2 * Number(bal) * hubPrice) / 10 ** hub.decimals });
    }
  }
  return out.sort((a, b) => b.usd - a.usd);
}

async function transferIsPlain(c: PublicClient, cand: Candidate, holder: Address): Promise<string | true> {
  const amount = 10n ** BigInt(cand.decimals);
  try {
    const { results } = await simulateCalls(c, {
      account: holder,
      calls: [
        { to: cand.address, data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [PROBE, amount] }) },
        { to: cand.address, data: encodeFunctionData({ abi: ERC20, functionName: 'balanceOf', args: [PROBE] }) },
      ],
    });
    const before = await c.readContract({ address: cand.address, abi: ERC20, functionName: 'balanceOf', args: [PROBE] });
    if (results[0]?.status !== 'success') return `transfer reverted in simulation`;
    const after = BigInt(results[1]?.data ?? '0x0');
    const got = after - before;
    return got === amount ? true : `received ${got} of ${amount} (fee or rebase)`;
  } catch (e) {
    return `could not simulate (${(e as Error).message.split('\n')[0]!.slice(0, 80)}); check by hand on the explorer`;
  }
}

async function checkChain(chain: Chain): Promise<{ pass: Candidate[]; lines: string[] }> {
  const cfg = CHAINS[chain];
  const url = process.env[cfg.rpcEnv.http]?.split(',')[0]?.trim() || PUBLIC_RPC[chain];
  const c = createPublicClient({ transport: http(url, { timeout: 15_000 }) }) as PublicClient;
  const oracle = getProtocols(chain).aaveV3?.oracle;
  const lines: string[] = [`\n=== ${cfg.name} (min depth $${MIN_DEPTH_USD.toLocaleString('en-US')})`];
  const pass: Candidate[] = [];
  for (const cand of CANDIDATE_TOKENS[chain]) {
    const problems: string[] = [];
    const notes: string[] = [];
    const code = await c.getCode({ address: cand.address });
    if (!code || code === '0x') {
      lines.push(`  FAIL  ${cand.symbol.padEnd(7)} no contract at ${cand.address}`);
      continue;
    }
    const [sym, dec] = await Promise.all([
      c.readContract({ address: cand.address, abi: ERC20, functionName: 'symbol' }).catch(() => '?'),
      c.readContract({ address: cand.address, abi: ERC20, functionName: 'decimals' }).catch(() => -1),
    ]);
    if (sym !== cand.symbol) notes.push(`on-chain symbol "${sym}"`);
    if (Number(dec) !== cand.decimals) problems.push(`decimals ${dec} != ${cand.decimals}`);
    const impl = await c.getStorageAt({ address: cand.address, slot: IMPL_SLOT }).catch(() => undefined);
    const isProxy = !!impl && BigInt(impl) !== 0n;
    if (isProxy && !cand.quirks.includes('upgradeable')) notes.push("proxy: add the 'upgradeable' quirk");
    const price = oracle ? Number(await c.readContract({ address: oracle, abi: ORACLE, functionName: 'getAssetPrice', args: [cand.address] }).catch(() => 0n)) / 1e8 : 0;
    if (!(price > 0)) notes.push('no Aave oracle price: the engine will price it from its deepest pool');
    const pools = await depthFor(c, chain, cand, oracle);
    const best = pools[0];
    if (!best || best.usd < MIN_DEPTH_USD) problems.push(`thin: best pool $${Math.round(best?.usd ?? 0).toLocaleString('en-US')}`);
    if (best) {
      const t = await transferIsPlain(c, cand, best.pool);
      if (t !== true) problems.push(t);
    }
    const top = pools.slice(0, 3).map((p) => `${p.venue} vs ${p.hub} $${Math.round(p.usd).toLocaleString('en-US')}`).join('; ');
    lines.push(`  ${problems.length ? 'FAIL' : 'PASS'}  ${cand.symbol.padEnd(7)} ${price > 0 ? `$${price.toFixed(4)}` : 'no oracle'}  ${top || 'no pools'}${problems.length ? `  — ${problems.join('; ')}` : ''}${notes.length ? `  (${notes.join('; ')})` : ''}`);
    if (!problems.length) pass.push(cand);
  }
  return { pass, lines };
}

async function main() {
  const args = process.argv.slice(2).filter((a): a is Chain => a === 'arbitrum' || a === 'base');
  const chains: Chain[] = args.length ? args : ['arbitrum', 'base'];
  for (const chain of chains) {
    const { pass, lines } = await checkChain(chain);
    console.log(lines.join('\n'));
    if (pass.length) {
      console.log(`\n  Passed on ${chain}: ${pass.map((p) => p.symbol).join(', ')}`);
      console.log(`  Owner call: npx tsx scripts/owner-calls.ts ${chain} tokens ${pass.map((p) => p.symbol).join(',')}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
