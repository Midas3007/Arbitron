/**
 * Builds the set of pools a chain watcher tracks, and the USD price book.
 *
 * 1. Discover every pool among registry tokens on every allowlisted venue (stateReader).
 * 2. Read full state at one block.
 * 3. Price tokens: Aave oracle first (Chainlink-backed), then the deepest pool to a priced token.
 * 4. Keep pools with at least MIN_POOL_DEPTH_USD of depth for a 1% price move, deepest first,
 *    at most MAX_POOLS. Thin pools are where fake gaps and poisoned prices live.
 */
import { parseAbi, type Address, type PublicClient } from 'viem';
import type { ChainProtocols, TokenInfo } from '../config/types.js';
import type { PriceSource } from '../core/prices.js';
import type { Logger } from '../utils/logger.js';
import { spotRate, type Pool, type PoolMeta } from '../venues/pools.js';
import { discoverPools, fetchStates } from './stateReader.js';

const ORACLE_ABI = parseAbi(['function getAssetPrice(address) view returns (uint256)']);
const SQRT_1_01 = Math.sqrt(1.01);

export class PriceBook implements PriceSource {
  private readonly px = new Map<string, number>();
  private readonly src = new Map<string, 'oracle' | 'pool'>();

  set(token: Address, usd: number, source: 'oracle' | 'pool'): void {
    if (!(usd > 0) || !Number.isFinite(usd)) return;
    this.px.set(token.toLowerCase(), usd);
    this.src.set(token.toLowerCase(), source);
  }
  get(token: Address): number | undefined {
    return this.px.get(token.toLowerCase());
  }
  source(token: Address): 'oracle' | 'pool' | undefined {
    return this.src.get(token.toLowerCase());
  }
  async usd(token: Address): Promise<number> {
    const p = this.get(token);
    if (p === undefined) throw new Error(`no price for ${token}`);
    return p;
  }
  get size(): number {
    return this.px.size;
  }
}

export async function refreshOraclePrices(client: PublicClient, oracle: Address | undefined, tokens: readonly TokenInfo[], book: PriceBook): Promise<void> {
  if (!oracle) return;
  const res = (await client.multicall({
    contracts: tokens.map((t) => ({ address: oracle, abi: ORACLE_ABI, functionName: 'getAssetPrice', args: [t.address] })),
    allowFailure: true,
  } as never)) as { status: string; result?: bigint }[];
  res.forEach((r, i) => {
    if (r.status === 'success' && r.result! > 0n) book.set(tokens[i]!.address, Number(r.result) / 1e8, 'oracle');
  });
}

/** Fill prices for tokens the oracle doesn't cover, from the deepest pool to a priced token. */
export function derivePoolPrices(pools: readonly Pool[], tokens: readonly TokenInfo[], book: PriceBook): void {
  const dec = new Map(tokens.map((t) => [t.address.toLowerCase(), t.decimals]));
  for (let pass = 0; pass < 3; pass++) {
    const best = new Map<string, { usd: number; depth: number }>();
    for (const p of pools) {
      if (!p.state) continue;
      const { token0, token1 } = p.meta;
      for (const [known, unknown, zf1] of [
        [token0, token1, true],
        [token1, token0, false],
      ] as const) {
        if (book.source(unknown) === 'oracle') continue;
        const kp = book.get(known);
        if (kp === undefined || book.source(known) !== 'oracle' && pass === 0) continue;
        const rate = spotRate({ ...p, state: p.state }, zf1); // raw unknown per raw known (after fee; fine for pricing)
        if (!(rate > 0)) continue;
        const dk = dec.get(known.toLowerCase());
        const du = dec.get(unknown.toLowerCase());
        if (dk === undefined || du === undefined) continue;
        const unknownPerKnown = (rate * 10 ** dk) / 10 ** du;
        const usd = kp / unknownPerKnown;
        const depth = depthUsd(p, tokens, book) ?? 0;
        const cur = best.get(unknown.toLowerCase());
        if (!cur || depth > cur.depth) best.set(unknown.toLowerCase(), { usd, depth });
      }
    }
    for (const [t, v] of best) if (book.source(t as Address) !== 'oracle') book.set(t as Address, v.usd, 'pool');
  }
}

/** USD needed to move the pool's price by 1%, using the cheaper side. undefined if unpriced. */
export function depthUsd(p: Pool, tokens: readonly TokenInfo[], book: PriceBook): number | undefined {
  const s = p.state;
  if (!s) return undefined;
  const d0 = tokens.find((t) => t.address.toLowerCase() === p.meta.token0.toLowerCase())?.decimals;
  const d1 = tokens.find((t) => t.address.toLowerCase() === p.meta.token1.toLowerCase())?.decimals;
  if (d0 === undefined || d1 === undefined) return undefined;
  let raw0: number;
  let raw1: number;
  if (s.type === 'v2') {
    raw0 = Number(s.reserve0) * (SQRT_1_01 - 1);
    raw1 = Number(s.reserve1) * (SQRT_1_01 - 1);
  } else {
    const sp = Number(s.sqrtPriceX96) / 2 ** 96;
    const L = Number(s.liquidity);
    raw1 = L * sp * (SQRT_1_01 - 1);
    raw0 = (L / sp) * (1 - 1 / SQRT_1_01);
  }
  const p0 = book.get(p.meta.token0);
  const p1 = book.get(p.meta.token1);
  const u0 = p0 === undefined ? undefined : (raw0 / 10 ** d0) * p0;
  const u1 = p1 === undefined ? undefined : (raw1 / 10 ** d1) * p1;
  if (u0 === undefined) return u1;
  if (u1 === undefined) return u0;
  return Math.min(u0, u1);
}

export interface UniverseOptions {
  client: PublicClient;
  protocols: ChainProtocols;
  tokens: readonly TokenInfo[];
  /** Discover pools only among these (default: tokens). `tokens` are still all priced. */
  poolTokens?: readonly TokenInfo[];
  weth: Address;
  oracle?: Address;
  minDepthUsd: number;
  maxPools: number;
  windowWords: number;
  logger: Logger;
  /** Multicall chunking/retry overrides (e.g. small chunks against a forked node). */
  reader?: { chunkSize?: number; concurrency?: number; retries?: number };
  /**
   * Discover and rank pools on this client instead (at the same block), then read only the kept
   * pools from `client`. Used by fork tests: a forked node fetches every slot lazily.
   */
  discoveryClient?: PublicClient;
  /**
   * With `discoveryClient`: keep the states it read instead of re-reading the kept pools from
   * `client`. Only valid when both serve the same chain state at `block` (a fork of that block).
   */
  trustDiscoveryStates?: boolean;
  /**
   * The block `discoveryClient` reads states at. For a fork: the block it was forked from. The
   * fork's own head is later (it mined our setup txs), and upstream that number holds other
   * people's trades the fork never saw.
   */
  discoveryBlock?: bigint;
}

export interface Universe {
  pools: Pool[];
  prices: PriceBook;
  block: bigint;
}

export async function buildUniverse(o: UniverseOptions): Promise<Universe> {
  const block = await o.client.getBlockNumber();
  const dc = o.discoveryClient ?? o.client;
  const dr = o.discoveryClient ? {} : o.reader;
  const t0 = Date.now();
  const metas = await discoverPools({ client: dc, ...dr }, o.protocols, (o.poolTokens ?? o.tokens).map((t) => t.address), o.weth);
  o.logger.debug({ discovered: metas.length, ms: Date.now() - t0 }, 'pools discovered');
  const states = await fetchStates({ client: dc, ...dr }, o.protocols, metas, o.discoveryClient ? (o.discoveryBlock ?? block) : block, o.windowWords);
  const now = Date.now();
  const all: Pool[] = metas.map((meta: PoolMeta) => ({ meta, state: states.get(meta.id) ?? null, block, updatedAtMs: now, dirty: false }));
  const prices = new PriceBook();
  await refreshOraclePrices(dc, o.oracle, o.tokens, prices);
  derivePoolPrices(all, o.tokens, prices);
  const ranked = all
    .map((p) => ({ p, d: depthUsd(p, o.tokens, prices) ?? 0 }))
    .filter((x) => x.p.state && x.d >= o.minDepthUsd)
    .sort((a, b) => b.d - a.d)
    .slice(0, o.maxPools);
  if (o.discoveryClient && !o.trustDiscoveryStates && ranked.length) {
    const own = await fetchStates({ client: o.client, ...o.reader }, o.protocols, ranked.map((x) => x.p.meta), block, o.windowWords);
    for (const x of ranked) x.p.state = own.get(x.p.meta.id) ?? null;
  }
  if (ranked.length < 2) throw new Error(`pool universe has ${ranked.length} pools (discovered ${metas.length}); refusing to run blind`);
  o.logger.info(
    { block, discovered: metas.length, withState: all.filter((p) => p.state).length, kept: ranked.length, minDepthUsd: o.minDepthUsd, priced: prices.size },
    'pool universe built',
  );
  return { pools: ranked.map((x) => x.p), prices, block };
}
