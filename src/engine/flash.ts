/**
 * Which zero-fee flash source can lend how much of each start token, refreshed in the background.
 *
 * Order (registry waterfall): Uniswap v4 PoolManager, Balancer V2, Balancer V3. Aave (5 bps) is left
 * out until a route needs more than the free sources hold. When a route trades through a v4 pool the
 * loan comes from the PoolManager too: one unlock covers both, the leanest path.
 */
import { parseAbi, type Address, type PublicClient } from 'viem';
import type { FlashLoanSource } from '../config/types.js';
import { FLASH_SOURCE, VENUE } from '../core/planCodec.js';
import type { Logger } from '../utils/logger.js';
import type { Leg } from './cycles.js';

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const MC3 = parseAbi(['function getEthBalance(address) view returns (uint256)']);

const ID: Partial<Record<FlashLoanSource['kind'], number>> = {
  uniswapV4: FLASH_SOURCE.UNIV4,
  balancerV2: FLASH_SOURCE.BALANCER_V2,
  balancerV3: FLASH_SOURCE.BALANCER_V3,
};

export interface FlashChoice {
  flashSource: number;
  flashNative: boolean;
}

export class FlashBook {
  /** `${sourceId}:${token}` -> balance; `${UNIV4}:native` for the PoolManager's ETH. */
  private readonly bal = new Map<string, bigint>();
  private readonly sources: { id: number; address: Address }[];
  lastRefresh = 0;

  constructor(
    private readonly client: PublicClient,
    waterfall: readonly FlashLoanSource[],
    private readonly tokens: readonly Address[],
    private readonly weth: Address,
    private readonly logger: Logger,
  ) {
    this.sources = waterfall.filter((s) => ID[s.kind] !== undefined && s.expectedFeeBps === 0).map((s) => ({ id: ID[s.kind]!, address: s.address }));
  }

  async refresh(): Promise<void> {
    const calls: { address: Address; abi: unknown; functionName: string; args: unknown[] }[] = [];
    const keys: string[] = [];
    for (const s of this.sources) {
      for (const t of this.tokens) {
        calls.push({ address: t, abi: ERC20, functionName: 'balanceOf', args: [s.address] });
        keys.push(`${s.id}:${t.toLowerCase()}`);
      }
    }
    const pm = this.sources.find((s) => s.id === FLASH_SOURCE.UNIV4);
    const mc3 = this.client.chain?.contracts?.multicall3?.address;
    if (pm && mc3) {
      calls.push({ address: mc3, abi: MC3, functionName: 'getEthBalance', args: [pm.address] });
      keys.push(`${FLASH_SOURCE.UNIV4}:native`);
    }
    try {
      const res = (await this.client.multicall({ contracts: calls, allowFailure: true } as never)) as { status: string; result?: bigint }[];
      res.forEach((r, i) => this.bal.set(keys[i]!, r.status === 'success' ? r.result! : 0n));
      this.lastRefresh = Date.now();
    } catch (e) {
      this.logger.warn({ err: (e as Error).message.split('\n')[0] }, 'flash balance refresh failed');
    }
  }

  balance(sourceId: number, token: Address | 'native'): bigint {
    return this.bal.get(`${sourceId}:${token === 'native' ? 'native' : token.toLowerCase()}`) ?? 0n;
  }

  /** Largest single loan available for `token` from any free source. */
  maxAvailable(token: Address): bigint {
    let best = 0n;
    for (const s of this.sources) {
      const b = this.balance(s.id, token);
      if (b > best) best = b;
      if (s.id === FLASH_SOURCE.UNIV4 && token.toLowerCase() === this.weth.toLowerCase()) {
        const n = this.balance(s.id, 'native');
        if (n > best) best = n;
      }
    }
    return best;
  }

  /** A source that can lend `amount` of `token` for this route, or null. Keeps 1% headroom. */
  choose(token: Address, amount: bigint, legs: readonly Leg[]): FlashChoice | null {
    const need = amount + amount / 100n;
    const usesV4 = legs.some((l) => l.pool.meta.venue === VENUE.UNIV4);
    const order = usesV4 ? [...this.sources].sort((a, b) => (a.id === FLASH_SOURCE.UNIV4 ? -1 : b.id === FLASH_SOURCE.UNIV4 ? 1 : 0)) : this.sources;
    const isWeth = token.toLowerCase() === this.weth.toLowerCase();
    for (const s of order) {
      if (this.balance(s.id, token) >= need) return { flashSource: s.id, flashNative: false };
      if (s.id === FLASH_SOURCE.UNIV4 && isWeth && this.balance(s.id, 'native') >= need) return { flashSource: s.id, flashNative: true };
    }
    return null;
  }
}
