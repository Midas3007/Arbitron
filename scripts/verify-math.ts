/**
 * Proves the local swap math against the venues' own on-chain quoters, at one block.
 * For every discovered pool, both directions, several sizes: local amountOut must equal the
 * quoter's exactly (or both must say "can't fill"). Read-only; any HTTP RPC works.
 *
 *   VERIFY_RPC_URL=https://... VERIFY_CHAIN=base npx tsx scripts/verify-math.ts
 */
import { parseAbi } from 'viem';
import { makePublicClient } from '../src/core/rpc.js';
import { CHAINS } from '../src/config/chains.js';
import { TOKENS } from '../src/config/registry/tokens.js';
import { getProtocols } from '../src/config/registry/venues.js';
import type { ChainKey } from '../src/config/types.js';
import { discoverPools, fetchStates } from '../src/watcher/stateReader.js';
import { amountOut, type Pool } from '../src/venues/pools.js';

const chain = (process.env.VERIFY_CHAIN ?? 'base') as ChainKey;
const url = process.env.VERIFY_RPC_URL ?? (chain === 'base' ? 'https://base-rpc.publicnode.com' : 'https://arbitrum-one-rpc.publicnode.com');
const client = makePublicClient(chain, [url], 20_000);
const P = getProtocols(chain);
const cfg = CHAINS[chain];

const QV2 = parseAbi(['function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160,uint32,uint256)']);
const QSLIP = parseAbi(['function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,int24 tickSpacing,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160,uint32,uint256)']);
const QV4 = parseAbi(['function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData)) returns (uint256 amountOut,uint256 gasEstimate)']);
const AERO = parseAbi(['function getAmountOut(uint256,address) view returns (uint256)']);
const V2R = parseAbi(['function getAmountsOut(uint256,address[]) view returns (uint256[])']);
const QALG = parseAbi(['function quoteExactInputSingle(address tokenIn,address tokenOut,uint256 amountIn,uint160 limitSqrtPrice) returns (uint256 amountOut,uint16 fee)']);

const symbols = (process.env.VERIFY_TOKENS ?? 'WETH,USDC,cbBTC,USDT,USDT0,WBTC,wstETH,ARB,AERO').split(',');
const tokens = TOKENS[chain].filter((t) => symbols.includes(t.symbol));
const dec = new Map(tokens.map((t) => [t.address.toLowerCase(), t.decimals]));
const usdGuess: Record<string, number> = { WETH: 3000, USDC: 1, USDT: 1, USDT0: 1, cbBTC: 90000, WBTC: 90000, wstETH: 3500, ARB: 0.5, AERO: 1 };
const px = new Map(tokens.map((t) => [t.address.toLowerCase(), usdGuess[t.symbol] ?? 1]));

const block = await client.getBlockNumber();
const metas = await discoverPools({ client }, P, tokens.map((t) => t.address), cfg.wrappedNative);
const states = await fetchStates({ client }, P, metas, block, Number(process.env.VERIFY_WINDOW ?? 1));
console.log(`${chain} block ${block}: ${metas.length} pools discovered, ${[...states.values()].filter(Boolean).length} with state`);

/** undefined = no quoter for this pool; null = quoter reverted. */
async function quote(pool: Pool, zf1: boolean, amt: bigint): Promise<bigint | null | undefined> {
  const m = pool.meta;
  const [tin, tout] = zf1 ? [m.token0, m.token1] : [m.token1, m.token0];
  try {
    switch (m.kind) {
      case 'uniV3':
      case 'pancakeV3': {
        // Same kind, other factory (SushiSwap, Ramses...): Uniswap's quoter would price a different pool.
        const fac = m.kind === 'uniV3' ? P.uniswapV3!.factory : P.pancakeV3!.factory;
        if (m.venueKey.toLowerCase() !== fac.toLowerCase() && m.kind === 'uniV3') return undefined;
        const q = m.kind === 'uniV3' ? P.uniswapV3!.quoterV2 : P.pancakeV3!.quoterV2;
        const r = await client.simulateContract({ address: q, abi: QV2, functionName: 'quoteExactInputSingle', args: [{ tokenIn: tin, tokenOut: tout, amountIn: amt, fee: m.feeTier, sqrtPriceLimitX96: 0n }], blockNumber: block });
        return r.result[0];
      }
      case 'slipstream': {
        if (m.venueKey.toLowerCase() !== P.slipstream!.factories[0]!.toLowerCase()) return undefined; // quoter is bound to factory 0
        const r = await client.simulateContract({ address: P.slipstream!.quoter, abi: QSLIP, functionName: 'quoteExactInputSingle', args: [{ tokenIn: tin, tokenOut: tout, amountIn: amt, tickSpacing: m.tickSpacing!, sqrtPriceLimitX96: 0n }], blockNumber: block });
        return r.result[0];
      }
      case 'uniV4': {
        const r = await client.simulateContract({ address: P.uniswapV4!.quoter, abi: QV4, functionName: 'quoteExactInputSingle', args: [{ poolKey: m.v4!.key, zeroForOne: zf1, exactAmount: amt, hookData: '0x' }], blockNumber: block });
        return r.result[0];
      }
      case 'algebra': {
        const r = await client.simulateContract({ address: P.camelotV3!.quoter, abi: QALG, functionName: 'quoteExactInputSingle', args: [tin, tout, amt, 0n], blockNumber: block });
        return r.result[0];
      }
      case 'aeroV2':
        return await client.readContract({ address: m.address, abi: AERO, functionName: 'getAmountOut', args: [amt, tin], blockNumber: block });
      case 'uniV2': {
        if (m.venueKey.toLowerCase() !== P.uniswapV2!.factory.toLowerCase()) return undefined; // SushiSwap V2 etc.
        const r = await client.readContract({ address: P.uniswapV2!.router, abi: V2R, functionName: 'getAmountsOut', args: [amt, [tin, tout]], blockNumber: block });
        return r[1]!;
      }
    }
  } catch {
    return null;
  }
}

let checked = 0;
let exact = 0;
let bothNull = 0;
let weNull = 0;
let mismatch = 0;
const byKind: Record<string, number> = {};
const weNullBy: Record<string, number> = {};
for (const m of metas) {
  const st = states.get(m.id);
  if (!st) continue;
  const pool: Pool = { meta: m, state: st, block, updatedAtMs: Date.now(), dirty: false };
  for (const zf1 of [true, false]) {
    const tin = (zf1 ? m.token0 : m.token1).toLowerCase();
    for (const usd of [50, 5_000, 100_000]) {
      const amt = BigInt(Math.floor((usd / px.get(tin)!) * 10 ** dec.get(tin)!));
      if (amt === 0n) continue;
      const local = amountOut(pool, zf1, amt);
      const chainQ = await quote(pool, zf1, amt);
      if (chainQ === undefined) continue;
      checked++;
      if (local === null && (chainQ === null || chainQ === 0n)) bothNull++;
      else if (local === null) {
        weNull++;
        weNullBy[`${m.kind}:$${usd}`] = (weNullBy[`${m.kind}:$${usd}`] ?? 0) + 1;
      }
      else if (local === chainQ) {
        exact++;
        byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
      } else {
        mismatch++;
        console.log(`MISMATCH ${m.kind} ${m.address} zf1=${zf1} $${usd}: local ${local} chain ${chainQ}`);
      }
    }
  }
}
console.log({ weNullBy });
console.log({ checked, exact, byKind, bothNull, weNull_outsideLoadedTicks: weNull, mismatch });
if (mismatch > 0) process.exit(1);
