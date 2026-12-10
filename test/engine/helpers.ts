import type { Address, PublicClient } from 'viem';
import { CHAINS } from '../../src/config/chains.js';
import { TOKENS } from '../../src/config/registry/tokens.js';
import type { TokenInfo } from '../../src/config/types.js';
import { hopData, VENUE } from '../../src/core/planCodec.js';
import { nullLogger } from '../../src/utils/logger.js';
import type { Pool } from '../../src/venues/pools.js';
import { ChainWatcher } from '../../src/watcher/chainWatcher.js';
import { getProtocols } from '../../src/config/registry/venues.js';

export const tokens: readonly TokenInfo[] = TOKENS.base;
export const tok = (sym: string): TokenInfo => tokens.find((t) => t.symbol === sym)!;
export const WETH = tok('WETH').address;
export const USDC = tok('USDC').address;
export const cbBTC = tok('cbBTC').address;

const sorted = (a: Address, b: Address): [Address, Address] => (a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a]);

let n = 0;
/** A Uniswap-V2-style pool where 1 `a` (whole) = `price` `b` (whole), with `depthA` whole `a` in reserve. */
export function v2Pool(a: TokenInfo, b: TokenInfo, price: number, depthA: number, feeBps = 30n): Pool {
  const [t0, t1] = sorted(a.address, b.address);
  const ra = BigInt(Math.round(depthA * 10 ** a.decimals));
  const rb = BigInt(Math.round(depthA * price * 10 ** b.decimals));
  const [r0, r1] = t0 === a.address ? [ra, rb] : [rb, ra];
  const address = `0x${(++n).toString(16).padStart(40, '0')}` as Address;
  return {
    meta: { id: address.toLowerCase(), kind: 'uniV2', address, token0: t0, token1: t1, venue: VENUE.UNIV2, venueKey: '0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6', hopData: hopData.none, feeTier: Number(feeBps) },
    state: { type: 'v2', reserve0: r0, reserve1: r1, fee: feeBps },
    block: 1n,
    updatedAtMs: Date.now(),
    dirty: false,
  };
}

export function makeWatcher(pools: Pool[]): ChainWatcher {
  return new ChainWatcher({
    chain: CHAINS.base,
    client: {} as PublicClient,
    protocols: getProtocols('base'),
    pools,
    makeFeeds: () => [],
    logger: nullLogger,
    windowWords: 2,
    reconcileMs: 0,
  });
}

export const head = (number = 10n) => ({
  number,
  hash: `0x${number.toString(16).padStart(64, '0')}` as const,
  parentHash: `0x${(number - 1n).toString(16).padStart(64, '0')}` as const,
  timestamp: 0n,
  baseFeePerGas: 5_000_000n,
  receivedAt: Date.now(),
  feed: 'test',
});
