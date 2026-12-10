/**
 * USD pricing for risk accounting (MIN_PROFIT_USD, gas caps, drawdown).
 *
 * Default source: the chain's Aave V3 oracle (Chainlink-backed, 8-decimal USD), which covers
 * every hub token we trade on Base and Arbitrum. Prices are cached briefly; they only gate
 * thresholds and are never used to compute on-chain amounts.
 */
import { parseAbi, type Address, type PublicClient } from 'viem';

const AAVE_ORACLE_ABI = parseAbi(['function getAssetPrice(address) view returns (uint256)']);

export interface PriceSource {
  /** USD price of one whole token. Throws if unknown. */
  usd(token: Address): Promise<number>;
}

export class AaveOraclePriceSource implements PriceSource {
  private readonly cache = new Map<string, { price: number; at: number }>();

  constructor(
    private readonly client: PublicClient,
    private readonly oracle: Address,
    private readonly ttlMs = 15_000,
    private readonly clock: () => number = Date.now,
  ) {}

  async usd(token: Address): Promise<number> {
    const key = token.toLowerCase();
    const hit = this.cache.get(key);
    if (hit && this.clock() - hit.at < this.ttlMs) return hit.price;
    const raw = await this.client.readContract({ address: this.oracle, abi: AAVE_ORACLE_ABI, functionName: 'getAssetPrice', args: [token] });
    if (raw === 0n) throw new Error(`no oracle price for ${token}`);
    const price = Number(raw) / 1e8;
    this.cache.set(key, { price, at: this.clock() });
    return price;
  }
}

export class StaticPriceSource implements PriceSource {
  constructor(private readonly prices: Record<string, number>) {}

  async usd(token: Address): Promise<number> {
    const p = this.prices[token.toLowerCase()];
    if (p === undefined) throw new Error(`no static price for ${token}`);
    return p;
  }
}

/** amount (base units) of a token with `decimals` -> USD. Float math is fine for thresholds. */
export function toUsd(amount: bigint, decimals: number, priceUsd: number): number {
  return (Number(amount) / 10 ** decimals) * priceUsd;
}

/** Converts a token amount to native wei using USD prices of both. */
export function tokenToNativeWei(amount: bigint, decimals: number, tokenUsd: number, nativeUsd: number): bigint {
  if (nativeUsd <= 0) throw new Error('native price must be positive');
  // Scale through 1e18 with integer math where possible to keep precision on large amounts.
  const ratio = tokenUsd / nativeUsd; // native per token
  const SCALE = 1_000_000_000_000n;
  const scaledRatio = BigInt(Math.round(ratio * 1e12));
  return (amount * scaledRatio * 10n ** 18n) / (10n ** BigInt(decimals) * SCALE);
}

/** Converts native wei to a token amount (base units). */
export function nativeWeiToToken(wei: bigint, decimals: number, tokenUsd: number, nativeUsd: number): bigint {
  if (tokenUsd <= 0) throw new Error('token price must be positive');
  const ratio = nativeUsd / tokenUsd; // tokens per native
  const SCALE = 1_000_000_000_000n;
  const scaledRatio = BigInt(Math.round(ratio * 1e12));
  return (wei * scaledRatio * 10n ** BigInt(decimals)) / (10n ** 18n * SCALE);
}
