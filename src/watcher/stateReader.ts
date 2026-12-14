/**
 * Bulk on-chain reads through Multicall3 (viem's client.multicall): pool discovery and full pool
 * state (reserves / slot0 + liquidity + fee + the tick words around the price).
 *
 * Three round trips for a full concentrated-liquidity read: header, bitmap words, tick liquidity.
 * Return types are declared with only the fields we use; the extra words some forks return
 * (PancakeSwap's uint32 feeProtocol, Slipstream's extra tick fields) are ignored by the decoder.
 */
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getContractAddress,
  keccak256,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { hopData } from '../core/planCodec.js';
import { compress } from '../venues/math/v3math.js';
import { makeClState, v4State, VENUE_OF, type PoolKind, type PoolMeta, type PoolState } from '../venues/pools.js';
import type { ChainProtocols } from '../config/types.js';

export const V2_ABI = parseAbi(['function getReserves() view returns (uint256 r0, uint256 r1)']);
export const V3_ABI = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick)',
  'function liquidity() view returns (uint128)',
  'function fee() view returns (uint24)',
  'function tickBitmap(int16) view returns (uint256)',
  'function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet)',
]);
export const AERO_FACTORY_ABI = parseAbi([
  'function getPool(address,address,bool) view returns (address)',
  'function getFee(address,bool) view returns (uint256)',
]);
export const AERO_POOL_ABI = parseAbi(['function metadata() view returns (uint256 dec0, uint256 dec1, uint256 r0, uint256 r1, bool st, address t0, address t1)']);
export const SLIP_FACTORY_ABI = parseAbi(['function getPool(address,address,int24) view returns (address)']);
/** Camelot V2 pairs: getReserves also returns the per-direction fees (of 100_000). */
export const CAMELOT_PAIR_ABI = parseAbi([
  'function getReserves() view returns (uint112 r0, uint112 r1, uint16 fee0, uint16 fee1)',
  'function stableSwap() view returns (bool)',
]);
export const CAMELOT_FACTORY_ABI = parseAbi(['function getPair(address,address) view returns (address)']);
/** Algebra (Camelot V3): globalState's first four words; tickTable is over raw ticks. */
export const ALGEBRA_ABI = parseAbi([
  'function globalState() view returns (uint160 price, int24 tick, uint16 feeZto, uint16 feeOtz)',
  'function liquidity() view returns (uint128)',
  'function tickTable(int16) view returns (uint256)',
  'function ticks(int24) view returns (uint128 liquidityTotal, int128 liquidityDelta)',
]);
export const ALGEBRA_FACTORY_ABI = parseAbi(['function poolByPair(address,address) view returns (address)']);
/** Algebra pools are modelled on raw ticks (spacing 1): load this many more bitmap words each side. */
export const ALGEBRA_WINDOW_FACTOR = 4;
export const STATE_VIEW_ABI = parseAbi([
  'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32) view returns (uint128)',
  'function getTickBitmap(bytes32,int16) view returns (uint256)',
  'function getTickLiquidity(bytes32,int24) view returns (uint128 liquidityGross, int128 liquidityNet)',
]);

/** v4 fee tiers seeded for discovery (fee pips -> tick spacing), hookless pools only. */
export const V4_TIERS: readonly [number, number][] = [
  [100, 1],
  [500, 10],
  [1500, 30], // e.g. Base cNGN/USDC
  [3000, 60],
  [10000, 200],
];

export type Call = { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] };

export interface Reader {
  client: PublicClient;
  /** Calls per aggregate3 request (default 400). */
  chunkSize?: number;
  /** Parallel aggregate3 requests (default 4). */
  concurrency?: number;
  /** Retries on RPC failure before throwing (default 3). */
  retries?: number;
}

const MC3_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);

/**
 * Multicall3.aggregate3 in chunks. A call that reverts comes back as { ok: false }; an RPC failure
 * (timeout, rate limit, node error) is retried and then THROWN, never mistaken for "pool absent".
 */
export async function multi(r: Reader, calls: Call[], blockNumber?: bigint): Promise<({ ok: true; v: unknown } | { ok: false })[]> {
  if (calls.length === 0) return [];
  const mc3 = r.client.chain?.contracts?.multicall3?.address;
  if (!mc3) throw new Error('chain has no multicall3 address');
  const chunk = r.chunkSize ?? 400;
  const out: ({ ok: true; v: unknown } | { ok: false })[] = new Array(calls.length);
  const chunks: [number, Call[]][] = [];
  for (let i = 0; i < calls.length; i += chunk) chunks.push([i, calls.slice(i, i + chunk)]);
  const run = async ([off, cs]: [number, Call[]]) => {
    const data = encodeFunctionData({
      abi: MC3_ABI,
      functionName: 'aggregate3',
      args: [cs.map((c) => ({ target: c.address, allowFailure: true, callData: (encodeFunctionData as (x: unknown) => Hex)({ abi: c.abi, functionName: c.functionName, args: c.args }) }))],
    });
    let res: Hex | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        res = (await r.client.call({ to: mc3, data, blockNumber })).data;
        break;
      } catch (e) {
        if (attempt >= (r.retries ?? 3)) throw e;
        await new Promise((ok) => setTimeout(ok, 300 * 2 ** attempt));
      }
    }
    const results = decodeFunctionResult({ abi: MC3_ABI, functionName: 'aggregate3', data: res! }) as readonly { success: boolean; returnData: Hex }[];
    results.forEach((x, j) => {
      const c = cs[j]!;
      if (!x.success || x.returnData === '0x') return void (out[off + j] = { ok: false });
      try {
        out[off + j] = { ok: true, v: (decodeFunctionResult as (x: unknown) => unknown)({ abi: c.abi, functionName: c.functionName, data: x.returnData }) };
      } catch {
        out[off + j] = { ok: false };
      }
    });
  };
  const conc = r.concurrency ?? 4;
  for (let i = 0; i < chunks.length; i += conc) await Promise.all(chunks.slice(i, i + conc).map(run));
  return out;
}

const sortTokens = (a: Address, b: Address): [Address, Address] => (a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a]);

export function v4PoolId(key: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}
export const v4PseudoAddress = (poolId: Hex): Address => `0x${poolId.slice(-40)}` as Address;

/**
 * Candidate pools for every token pair, filtered to the ones that exist on chain.
 * `weth` enables the native-ETH variant of v4 pools (currency0 = address(0)).
 */
export async function discoverPools(r: Reader, p: ChainProtocols, tokens: readonly Address[], weth: Address): Promise<PoolMeta[]> {
  const cands: { meta: PoolMeta; probe: Call | null; viaFactory?: true }[] = [];
  const push = (meta: Omit<PoolMeta, 'id' | 'venue'>, probe: Call | null) =>
    cands.push({ meta: { ...meta, id: meta.address.toLowerCase(), venue: VENUE_OF[meta.kind] }, probe });

  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j < tokens.length; j++) {
      const [t0, t1] = sortTokens(tokens[i]!, tokens[j]!);
      for (const v of [p.uniswapV2, p.sushiV2]) {
        if (!v) continue;
        const pair = getContractAddress({ opcode: 'CREATE2', from: v.factory, salt: keccak256(encodePacked(['address', 'address'], [t0, t1])), bytecodeHash: v.pairInitCodeHash });
        push({ kind: 'uniV2', address: pair, token0: t0, token1: t1, venueKey: v.factory, hopData: hopData.none, feeTier: v.feeBps }, { address: pair, abi: V2_ABI, functionName: 'getReserves' });
      }
      for (const [kind, v] of [['uniV3', p.uniswapV3], ['uniV3', p.sushiV3], ['uniV3', p.ramsesV3], ['pancakeV3', p.pancakeV3]] as const) {
        if (!v) continue;
        for (const [feeStr, ts] of Object.entries(v.feeTiers)) {
          const fee = Number(feeStr);
          const salt = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }], [t0, t1, fee]));
          const pool = getContractAddress({ opcode: 'CREATE2', from: v.poolDeployer, salt, bytecodeHash: v.poolInitCodeHash });
          push({ kind, address: pool, token0: t0, token1: t1, venueKey: v.poolDeployer, hopData: hopData.v3Fee(fee), feeTier: fee, tickSpacing: ts }, { address: pool, abi: V3_ABI, functionName: 'liquidity' });
        }
      }
      if (p.uniswapV4) {
        const variants: [Address, Address, boolean][] = [[t0, t1, false]];
        if (t0.toLowerCase() === weth.toLowerCase()) variants.push([zeroAddress, t1, true]);
        if (t1.toLowerCase() === weth.toLowerCase()) variants.push([zeroAddress, t0, true]);
        for (const [c0, c1] of variants) {
          for (const [fee, ts] of V4_TIERS) {
            const key = { currency0: c0, currency1: c1, fee, tickSpacing: ts, hooks: zeroAddress };
            const poolId = v4PoolId(key);
            const pseudo = v4PseudoAddress(poolId);
            push(
              // token0/token1 follow the PoolKey's order (native ETH stands for WETH and sorts first),
              // so they match the pool's sqrtPrice direction even when the paired token sorts below WETH.
              { kind: 'uniV4', address: pseudo, token0: c0 === zeroAddress ? weth : c0, token1: c1, venueKey: p.uniswapV4.poolManager, hopData: hopData.v4(key), feeTier: fee, tickSpacing: ts, v4: { poolId, key } },
              { address: p.uniswapV4.stateView, abi: STATE_VIEW_ABI, functionName: 'getLiquidity', args: [poolId] },
            );
          }
        }
      }
    }
  }

  // Factory-resolved pools (Aerodrome, Slipstream): one getPool call each, then probe.
  const factoryCalls: { call: Call; build: (pool: Address) => Omit<PoolMeta, 'id' | 'venue'> }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j < tokens.length; j++) {
      const [t0, t1] = sortTokens(tokens[i]!, tokens[j]!);
      if (p.aerodromeV2) {
        const f = p.aerodromeV2.poolFactory;
        for (const stable of [false, true]) {
          factoryCalls.push({
            call: { address: f, abi: AERO_FACTORY_ABI, functionName: 'getPool', args: [t0, t1, stable] },
            build: (pool) => ({ kind: 'aeroV2', address: pool, token0: t0, token1: t1, venueKey: f, hopData: hopData.aerodrome(stable), feeTier: 0, ...(stable ? { stable: true } : {}) }),
          });
        }
      }
      if (p.camelotV2) {
        const f = p.camelotV2.factory;
        factoryCalls.push({ call: { address: f, abi: CAMELOT_FACTORY_ABI, functionName: 'getPair', args: [t0, t1] }, build: (pool) => ({ kind: 'camelotV2', address: pool, token0: t0, token1: t1, venueKey: f, hopData: hopData.none, feeTier: 0 }) });
      }
      if (p.camelotV3) {
        const f = p.camelotV3.factory;
        factoryCalls.push({ call: { address: f, abi: ALGEBRA_FACTORY_ABI, functionName: 'poolByPair', args: [t0, t1] }, build: (pool) => ({ kind: 'algebra', address: pool, token0: t0, token1: t1, venueKey: f, hopData: hopData.none, feeTier: 0, tickSpacing: 1 }) });
      }
      for (const f of p.slipstream?.factories ?? []) {
        for (const ts of p.slipstream!.tickSpacings) {
          factoryCalls.push({ call: { address: f, abi: SLIP_FACTORY_ABI, functionName: 'getPool', args: [t0, t1, ts] }, build: (pool) => ({ kind: 'slipstream', address: pool, token0: t0, token1: t1, venueKey: f, hopData: hopData.tickSpacing(ts), feeTier: 0, tickSpacing: ts }) });
        }
      }
    }
  }
  const fres = await multi(r, factoryCalls.map((f) => f.call));
  fres.forEach((x, k) => {
    if (!x.ok || x.v === zeroAddress) return;
    const pool = x.v as Address;
    const meta = factoryCalls[k]!.build(pool);
    push(meta, meta.kind === 'aeroV2' || meta.kind === 'camelotV2' ? { address: pool, abi: V2_ABI, functionName: 'getReserves' } : { address: pool, abi: V3_ABI, functionName: 'liquidity' });
  });

  const probes = await multi(r, cands.map((c) => c.probe!));
  const out: PoolMeta[] = [];
  const seen = new Set<string>();
  probes.forEach((x, k) => {
    if (!x.ok) return;
    const v = x.v;
    const alive = Array.isArray(v) ? (v[0] as bigint) > 0n && (v[1] as bigint) > 0n : (v as bigint) > 0n;
    const meta = cands[k]!.meta;
    if (alive && !seen.has(meta.id)) {
      seen.add(meta.id);
      out.push(meta);
    }
  });
  return out;
}

/**
 * Full state for each pool at `blockNumber`. `windowWords` bitmap words are loaded each side of
 * the current one. Pools whose reads fail map to null.
 */
/**
 * headsOnly: price, liquidity and fees only (one round, no tick bitmap or tick reads); concentrated-
 * liquidity states come back with an empty tick map. For cheap drift checks only: never store them.
 */
export async function fetchStates(r: Reader, p: ChainProtocols, pools: readonly PoolMeta[], blockNumber: bigint, windowWords = 1, headsOnly = false): Promise<Map<string, PoolState | null>> {
  const out = new Map<string, PoolState | null>();
  const sv = p.uniswapV4?.stateView;

  // ---- round 1: headers
  const calls: Call[] = [];
  const idx: number[] = [];
  for (const m of pools) {
    idx.push(calls.length);
    if (m.kind === 'uniV2') calls.push({ address: m.address, abi: V2_ABI, functionName: 'getReserves' });
    else if (m.kind === 'aeroV2') {
      // stable pools: metadata() gives the token decimals the curve needs along with the reserves
      calls.push(m.stable ? { address: m.address, abi: AERO_POOL_ABI, functionName: 'metadata' } : { address: m.address, abi: V2_ABI, functionName: 'getReserves' });
      calls.push({ address: m.venueKey, abi: AERO_FACTORY_ABI, functionName: 'getFee', args: [m.address, !!m.stable] });
    } else if (m.kind === 'camelotV2') {
      calls.push({ address: m.address, abi: CAMELOT_PAIR_ABI, functionName: 'getReserves' });
      calls.push({ address: m.address, abi: CAMELOT_PAIR_ABI, functionName: 'stableSwap' });
    } else if (m.kind === 'algebra') {
      calls.push({ address: m.address, abi: ALGEBRA_ABI, functionName: 'globalState' });
      calls.push({ address: m.address, abi: ALGEBRA_ABI, functionName: 'liquidity' });
    } else if (m.kind === 'uniV4') {
      calls.push({ address: sv!, abi: STATE_VIEW_ABI, functionName: 'getSlot0', args: [m.v4!.poolId] });
      calls.push({ address: sv!, abi: STATE_VIEW_ABI, functionName: 'getLiquidity', args: [m.v4!.poolId] });
    } else {
      calls.push({ address: m.address, abi: V3_ABI, functionName: 'slot0' });
      calls.push({ address: m.address, abi: V3_ABI, functionName: 'liquidity' });
      calls.push({ address: m.address, abi: V3_ABI, functionName: 'fee' });
    }
  }
  const h = await multi(r, calls, blockNumber);

  interface ClHead { m: PoolMeta; sqrt: bigint; tick: number; liq: bigint; fee: number; fee1to0?: number; protocolFee?: number; words: number[] }
  const cl: ClHead[] = [];
  pools.forEach((m, k) => {
    const i = idx[k]!;
    const a = h[i]!;
    const b = h[i + 1];
    if (!a.ok) return out.set(m.id, null);
    if (m.kind === 'camelotV2') {
      // Stable (Solidly-curve) Camelot pairs aren't modelled: left out rather than mispriced.
      if (!b?.ok || b.v === true) return out.set(m.id, null);
      const [r0, r1, f0, f1] = a.v as [bigint, bigint, number, number];
      return out.set(m.id, { type: 'v2', reserve0: r0, reserve1: r1, fee: BigInt(f0), fee1: BigInt(f1) });
    }
    if (m.kind === 'uniV2' || m.kind === 'aeroV2') {
      let fee = BigInt(m.feeTier);
      if (m.kind === 'aeroV2') {
        if (!b?.ok) return out.set(m.id, null);
        fee = b.v as bigint;
      }
      if (m.stable) {
        const [dec0, dec1, r0, r1, st] = a.v as [bigint, bigint, bigint, bigint, boolean];
        if (!st) return out.set(m.id, null);
        return out.set(m.id, { type: 'v2', reserve0: r0, reserve1: r1, fee, stable: { dec0, dec1 } });
      }
      const [r0, r1] = a.v as [bigint, bigint];
      return out.set(m.id, { type: 'v2', reserve0: r0, reserve1: r1, fee });
    }
    if (!b?.ok) return out.set(m.id, null);
    let sqrt: bigint, tick: number, fee: number, protocolFee: number | undefined;
    let fee1to0: number | undefined;
    if (m.kind === 'algebra') {
      const g = a.v as [bigint, number, number, number];
      [sqrt, tick, fee, fee1to0] = g;
    } else if (m.kind === 'uniV4') {
      const s0 = a.v as [bigint, number, number, number];
      [sqrt, tick, protocolFee, fee] = s0;
      if (fee & 0x800000) return out.set(m.id, null); // dynamic-fee pools need a hook; excluded
    } else {
      const s0 = a.v as [bigint, number];
      [sqrt, tick] = s0;
      const f = h[i + 2]!;
      if (!f.ok) return out.set(m.id, null);
      fee = Number(f.v);
    }
    if (sqrt === 0n) return out.set(m.id, null);
    const ts = m.tickSpacing!;
    const w = compress(tick, ts) >> 8;
    const words: number[] = [];
    const span = m.kind === 'algebra' ? windowWords * ALGEBRA_WINDOW_FACTOR : windowWords;
    for (let d = -span; d <= span; d++) words.push(w + d);
    cl.push({ m, sqrt, tick, liq: b.v as bigint, fee, fee1to0, protocolFee, words });
  });

  if (headsOnly) {
    for (const c of cl) {
      const common = { sqrtPriceX96: c.sqrt, tick: c.tick, liquidity: c.liq, tickSpacing: c.m.tickSpacing!, ticks: new Map<number, bigint>(), wordLo: c.words[0]!, wordHi: c.words[c.words.length - 1]! };
      out.set(
        c.m.id,
        c.m.kind === 'uniV4'
          ? v4State({ ...common, protocolFee: c.protocolFee ?? 0, lpFee: c.fee })
          : makeClState({ ...common, fee0to1: BigInt(c.fee), fee1to0: BigInt(c.fee1to0 ?? c.fee) }),
      );
    }
    return out;
  }

  // ---- round 2: bitmap words
  const bmCalls: Call[] = [];
  for (const c of cl) {
    for (const w of c.words) {
      bmCalls.push(
        c.m.kind === 'uniV4'
          ? { address: sv!, abi: STATE_VIEW_ABI, functionName: 'getTickBitmap', args: [c.m.v4!.poolId, w] }
          : c.m.kind === 'algebra'
            ? { address: c.m.address, abi: ALGEBRA_ABI, functionName: 'tickTable', args: [w] }
            : { address: c.m.address, abi: V3_ABI, functionName: 'tickBitmap', args: [w] },
      );
    }
  }
  const bm = await multi(r, bmCalls, blockNumber);

  // ---- round 3: tick liquidity for every set bit
  const tickCalls: Call[] = [];
  const tickOwners: { c: ClHead; tick: number }[] = [];
  const failed = new Set<ClHead>();
  let k = 0;
  for (const c of cl) {
    const ts = c.m.tickSpacing!;
    for (const w of c.words) {
      const res = bm[k++]!;
      if (!res.ok) {
        failed.add(c);
        continue;
      }
      let bits = res.v as bigint;
      for (let bit = 0; bits > 0n; bit++, bits >>= 1n) {
        if ((bits & 1n) === 0n) continue;
        const tick = (w * 256 + bit) * ts;
        tickOwners.push({ c, tick });
        tickCalls.push(
          c.m.kind === 'uniV4'
            ? { address: sv!, abi: STATE_VIEW_ABI, functionName: 'getTickLiquidity', args: [c.m.v4!.poolId, tick] }
            : { address: c.m.address, abi: c.m.kind === 'algebra' ? ALGEBRA_ABI : V3_ABI, functionName: 'ticks', args: [tick] },
        );
      }
    }
  }
  const tr = await multi(r, tickCalls, blockNumber);
  const ticksOf = new Map<ClHead, Map<number, bigint>>(cl.map((c) => [c, new Map()]));
  tr.forEach((x, n) => {
    const { c, tick } = tickOwners[n]!;
    if (!x.ok) return failed.add(c);
    ticksOf.get(c)!.set(tick, (x.v as [bigint, bigint])[1]);
  });

  for (const c of cl) {
    if (failed.has(c)) {
      out.set(c.m.id, null);
      continue;
    }
    const common = {
      sqrtPriceX96: c.sqrt,
      tick: c.tick,
      liquidity: c.liq,
      tickSpacing: c.m.tickSpacing!,
      ticks: ticksOf.get(c)!,
      wordLo: c.words[0]!,
      wordHi: c.words[c.words.length - 1]!,
    };
    out.set(
      c.m.id,
      c.m.kind === 'uniV4'
        ? v4State({ ...common, protocolFee: c.protocolFee ?? 0, lpFee: c.fee })
        : makeClState({ ...common, fee0to1: BigInt(c.fee), fee1to0: BigInt(c.fee1to0 ?? c.fee) }),
    );
  }
  return out;
}

export const kindLabel = (k: PoolKind): string => k;
