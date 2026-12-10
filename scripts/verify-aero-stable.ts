/**
 * Checks the local Aerodrome stable-pool math against the pools' own getAmountOut on Base, at one
 * block: every stable pool among the registry tokens, both directions, sizes from dust to ~30% of
 * the reserve. Exits non-zero on any mismatch.
 *
 *   npx tsx scripts/verify-aero-stable.ts
 */
import { parseAbi, type Address } from 'viem';
import { TOKENS } from '../src/config/registry/tokens.js';
import { PROTOCOLS } from '../src/config/registry/venues.js';
import { makePublicClient } from '../src/core/rpc.js';
import { amountOut, type Pool } from '../src/venues/pools.js';
import { discoverPools, fetchStates, multi } from '../src/watcher/stateReader.js';

const RPC = process.env.BASE_HTTP_RPC_URL ?? 'https://base-rpc.publicnode.com';
const P = PROTOCOLS.base;
const tokens = TOKENS.base;
const weth = tokens.find((t) => t.symbol === 'WETH')!.address;
const POOL = parseAbi(['function getAmountOut(uint256,address) view returns (uint256)']);
const sym = (a: Address) => tokens.find((t) => t.address.toLowerCase() === a.toLowerCase())?.symbol ?? a.slice(0, 8);

async function main(): Promise<void> {
  const client = makePublicClient('base', [RPC], 30_000);
  const r = { client, chunkSize: 200, concurrency: 2, retries: 4 };
  const block = await client.getBlockNumber();
  const metas = (await discoverPools(r, { ...P, uniswapV2: undefined, uniswapV3: undefined, pancakeV3: undefined, slipstream: undefined, uniswapV4: undefined } as unknown as typeof P, tokens.map((t) => t.address), weth)).filter((m) => m.stable);
  const states = await fetchStates(r, P, metas, block);
  const pools: Pool[] = metas.map((meta) => ({ meta, state: states.get(meta.id) ?? null, block, updatedAtMs: Date.now(), dirty: false }));
  const cases: { pool: Pool; zf1: boolean; amt: bigint }[] = [];
  for (const pool of pools) {
    const s = pool.state;
    if (s?.type !== 'v2' || !s.stable) continue;
    for (const zf1 of [true, false]) {
      const rin = zf1 ? s.reserve0 : s.reserve1;
      for (const frac of [1e-9, 1e-6, 1e-4, 1e-3, 0.01, 0.05, 0.1, 0.3]) {
        const amt = BigInt(Math.max(1, Math.floor(Number(rin) * frac)));
        cases.push({ pool, zf1, amt }, { pool, zf1, amt: amt + 7n });
      }
    }
  }
  const onchain = await multi(r, cases.map((c) => ({ address: c.pool.meta.address, abi: POOL, functionName: 'getAmountOut', args: [c.amt, c.zf1 ? c.pool.meta.token0 : c.pool.meta.token1] })), block);
  let bad = 0;
  let checked = 0;
  cases.forEach((c, i) => {
    const o = onchain[i]!;
    const local = amountOut(c.pool, c.zf1, c.amt);
    if (!o.ok) {
      if (local !== null && local !== 0n) console.log(`  on-chain reverted, local ${local}: ${sym(c.pool.meta.token0)}/${sym(c.pool.meta.token1)} amt ${c.amt}`);
      return;
    }
    checked++;
    if (o.v !== local) {
      bad++;
      console.log(`MISMATCH ${sym(c.pool.meta.token0)}/${sym(c.pool.meta.token1)} ${c.zf1 ? '0->1' : '1->0'} amt ${c.amt}: chain ${o.v} local ${local}`);
    }
  });
  for (const p of pools) {
    const s = p.state;
    if (s?.type === 'v2') console.log(`  ${sym(p.meta.token0)}/${sym(p.meta.token1)} stable ${p.meta.address} fee ${s.fee} reserves ${s.reserve0}/${s.reserve1}`);
  }
  console.log(`${pools.length} stable pools, ${checked} quotes at block ${block}: ${bad === 0 ? 'ALL EXACT' : `${bad} MISMATCHES`}`);
  process.exit(bad === 0 && checked > 0 ? 0 : 1);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
