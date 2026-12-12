/**
 * Which zero-fee flash source can lend how much of each start token, refreshed in the background.
 *
 * Order (registry waterfall): Uniswap v4 PoolManager, Balancer V2, Balancer V3, Morpho Blue (0%, only
 * once the executor supports it: main.ts drops it otherwise). Aave V3 is the paid
 * fallback (fee read on chain, 5 bps when checked) for routes that need more than the free sources
 * hold; the engine sizes those with the fee included and keeps whichever nets more. When a route trades through a v4 pool the
 * loan comes from the PoolManager too: one unlock covers both, the leanest path.
 */
import { parseAbi, type Address, type PublicClient } from 'viem';
import type { FlashLoanSource } from '../config/types.js';
import { FLASH_SOURCE, VENUE } from '../core/planCodec.js';
import type { Logger } from '../utils/logger.js';
import type { Leg } from './cycles.js';

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const MC3 = parseAbi(['function getEthBalance(address) view returns (uint256)']);
const AAVE = parseAbi(['function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)', 'function getReserveAToken(address) view returns (address)']);
const ZERO = '0x0000000000000000000000000000000000000000';

const ID: Partial<Record<FlashLoanSource['kind'], number>> = {
  uniswapV4: FLASH_SOURCE.UNIV4,
  balancerV2: FLASH_SOURCE.BALANCER_V2,
  balancerV3: FLASH_SOURCE.BALANCER_V3,
  morphoBlue: FLASH_SOURCE.MORPHO,
};

export interface FlashChoice {
  flashSource: number;
  flashNative: boolean;
}

export class FlashBook {
  /** `${sourceId}:${token}` -> balance; `${UNIV4}:native` for the PoolManager's ETH. */
  private readonly bal = new Map<string, bigint>();
  private readonly sources: { id: number; address: Address }[];
  private readonly aavePool: Address | undefined;
  /** underlying -> aToken (Aave lends what the aToken holds). Resolved once. */
  private aTokens: Map<string, Address> | undefined;
  /** Aave flash premium in bps as read on chain; undefined until read (Aave unused until then). */
  aaveFeeBps: number | undefined;
  lastRefresh = 0;

  constructor(
    private readonly client: PublicClient,
    waterfall: readonly FlashLoanSource[],
    private readonly tokens: readonly Address[],
    private readonly weth: Address,
    private readonly logger: Logger,
    useAave = true,
  ) {
    this.sources = waterfall.filter((s) => ID[s.kind] !== undefined && s.expectedFeeBps === 0).map((s) => ({ id: ID[s.kind]!, address: s.address }));
    this.aavePool = useAave ? waterfall.find((s) => s.kind === 'aaveV3')?.address : undefined;
  }

  private async refreshAaveMeta(): Promise<void> {
    if (!this.aavePool || this.aTokens) return;
    const calls = [
      { address: this.aavePool, abi: AAVE, functionName: 'FLASHLOAN_PREMIUM_TOTAL', args: [] },
      ...this.tokens.map((t) => ({ address: this.aavePool!, abi: AAVE, functionName: 'getReserveAToken', args: [t] })),
    ];
    const res = (await this.client.multicall({ contracts: calls, allowFailure: true } as never)) as { status: string; result?: unknown }[];
    if (res[0]?.status !== 'success') throw new Error('Aave premium read failed');
    const fee = Number(res[0].result as bigint);
    if (!(fee >= 0 && fee <= 100)) throw new Error(`Aave flash premium ${fee} bps outside 0-100; not using Aave`);
    const m = new Map<string, Address>();
    this.tokens.forEach((t, i) => {
      const r = res[i + 1];
      if (r?.status === 'success' && r.result !== ZERO) m.set(t.toLowerCase(), r.result as Address);
    });
    this.aaveFeeBps = fee;
    this.aTokens = m;
    this.logger.info({ feeBps: fee, reserves: m.size }, 'aave flash fallback ready');
  }

  async refresh(): Promise<void> {
    try {
      await this.refreshAaveMeta();
    } catch (e) {
      this.logger.warn({ err: (e as Error).message.split('\n')[0] }, 'aave flash setup failed; free sources only');
    }
    const calls: { address: Address; abi: unknown; functionName: string; args: unknown[] }[] = [];
    const keys: string[] = [];
    for (const s of this.sources) {
      for (const t of this.tokens) {
        calls.push({ address: t, abi: ERC20, functionName: 'balanceOf', args: [s.address] });
        keys.push(`${s.id}:${t.toLowerCase()}`);
      }
    }
    for (const [t, a] of this.aTokens ?? []) {
      calls.push({ address: t as Address, abi: ERC20, functionName: 'balanceOf', args: [a] });
      keys.push(`${FLASH_SOURCE.AAVE_V3}:${t}`);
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

  /** What Aave can lend of `token` (0 if Aave is off, unread or doesn't list it). */
  aaveAvailable(token: Address): bigint {
    return this.aaveFeeBps === undefined ? 0n : this.balance(FLASH_SOURCE.AAVE_V3, token);
  }

  /** Aave as the source for `amount` of `token`, or null. Keeps 1% headroom. */
  chooseAave(token: Address, amount: bigint): FlashChoice | null {
    return this.aaveAvailable(token) >= amount + amount / 100n ? { flashSource: FLASH_SOURCE.AAVE_V3, flashNative: false } : null;
  }

  /** A free source that can lend `amount` of `token` for this route, or null. Keeps 1% headroom. */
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
