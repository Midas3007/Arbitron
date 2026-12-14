/**
 * Independent transaction validation inside the signer daemon.
 *
 * The engine is treated as untrusted: a compromised watcher/detector must not be able to get
 * anything signed except an `execute()` on our own executor whose route only touches
 * allowlisted tokens and venues, with minProfit > 0, value == 0 and bounded gas fees.
 * This mirrors (and does not replace) the executor's on-chain checks.
 *
 * Pure apart from the injected clock; unit tested in test/signer/validator.test.ts.
 */
import { CHAINS } from '../config/chains.js';
import { getAddress, isAddressEqual, type Address } from 'viem';
import { buildAllowlist } from '../config/allowlist.js';
import { ZERO_ADDRESS } from '../config/address.js';
import { TOKENS } from '../config/registry/tokens.js';
import { PROTOCOLS } from '../config/registry/venues.js';
import { isRetiredExecutor } from '../config/registry/retired.js';
import type { ChainKey, ChainProtocols, TokenInfo } from '../config/types.js';
import {
  FLASH_SOURCE,
  MAX_PRICE_CHECKS,
  STRATEGY,
  VENUE,
  decodeExecute,
  decodeLiquidation,
  decodeMorphoLiquidation,
  decodeV4HopData,
  type Plan,
} from '../core/planCodec.js';
import type { SignMeta, TxRequest } from './protocol.js';

export const MAX_HOPS = 6;

export class SignerRejection extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignerRejection';
  }
}

export interface ValidatorLimits {
  maxGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  maxDeadlineSec: number;
  allowCancel: boolean;
}

/** Everything the validator needs to know about one chain, frozen at daemon start. */
export interface ChainPolicy {
  chain: ChainKey;
  chainId: number;
  executor: Address;
  /** lowercase address -> decimals (registry tokens + ERC-4626 share tokens). */
  tokenDecimals: Map<string, number>;
  /** lowercase address -> registry symbol. */
  tokenSymbols: Map<string, string>;
  /** lowercase venue key -> venue kind. */
  venues: Map<string, number>;
  directPools: Set<string>;
  v4Hooks: Set<string>;
  poolManager: Address;
  balancerV2Vault: Address;
  balancerV3Vault: Address;
  aavePool: Address;
  morpho: Address;
  wrappedNative: Address;
}

const lc = (a: string) => a.toLowerCase();

export function buildChainPolicy(chain: ChainKey, executor: Address): ChainPolicy {
  if (isRetiredExecutor(chain, executor)) throw new Error(`${executor} is a retired executor on ${chain}`);
  const a = buildAllowlist(chain);
  const tokens = TOKENS[chain] as readonly TokenInfo[];
  const vaults = (PROTOCOLS[chain] as ChainProtocols).erc4626 ?? [];
  const tokenDecimals = new Map<string, number>();
  const tokenSymbols = new Map<string, string>();
  for (const t of tokens) {
    tokenDecimals.set(lc(t.address), t.decimals);
    tokenSymbols.set(lc(t.address), t.symbol);
  }
  for (const v of vaults) {
    tokenDecimals.set(lc(v.address), v.decimals);
    tokenSymbols.set(lc(v.address), v.symbol);
  }
  // The on-chain token allowlist and the registry must agree exactly.
  for (const t of a.tokens) {
    if (!tokenDecimals.has(lc(t))) throw new Error(`allowlist token ${t} missing from registry`);
  }
  return {
    chain,
    chainId: a.chainId,
    executor: getAddress(executor),
    tokenDecimals,
    tokenSymbols,
    venues: new Map(a.venues.map((v) => [lc(v.key), v.kind])),
    directPools: new Set(a.directPools.map(lc)),
    v4Hooks: new Set(a.v4Hooks.map(lc)),
    poolManager: a.poolManager,
    balancerV2Vault: a.balancerV2Vault,
    balancerV3Vault: a.balancerV3Vault,
    aavePool: a.aavePool,
    morpho: a.morpho,
    wrappedNative: CHAINS[chain].wrappedNative,
  };
}

export interface ValidationResult {
  kind: 'execute' | 'cancel';
  strategyId?: number;
  plan?: Plan;
}

function reject(msg: string): never {
  throw new SignerRejection(msg);
}

function flashProvider(p: ChainPolicy, src: number): Address {
  switch (src) {
    case FLASH_SOURCE.UNIV4:
      return p.poolManager;
    case FLASH_SOURCE.BALANCER_V2:
      return p.balancerV2Vault;
    case FLASH_SOURCE.BALANCER_V3:
      return p.balancerV3Vault;
    case FLASH_SOURCE.AAVE_V3:
      return p.aavePool;
    case FLASH_SOURCE.MORPHO:
      return p.morpho;
    default:
      return ZERO_ADDRESS;
  }
}

export function validateTx(
  policy: ChainPolicy,
  tx: TxRequest,
  meta: SignMeta,
  signerAddress: Address,
  limits: ValidatorLimits,
  nowSec: number = Math.floor(Date.now() / 1000),
): ValidationResult {
  if (tx.chainId !== policy.chainId) reject(`chainId ${tx.chainId} does not match policy ${policy.chainId}`);
  if (tx.value !== 0n) reject('msg.value must be 0');
  if (tx.gas <= 0n || tx.gas > limits.maxGas) reject(`gas ${tx.gas} outside (0, ${limits.maxGas}]`);
  if (tx.maxFeePerGas < 0n || tx.maxPriorityFeePerGas < 0n) reject('fees must be non-negative');
  if (tx.maxPriorityFeePerGas > limits.maxPriorityFeePerGas) {
    reject(`maxPriorityFeePerGas ${tx.maxPriorityFeePerGas} > cap ${limits.maxPriorityFeePerGas}`);
  }
  if (tx.maxFeePerGas > limits.maxFeePerGas) reject(`maxFeePerGas ${tx.maxFeePerGas} > cap ${limits.maxFeePerGas}`);
  if (tx.maxPriorityFeePerGas > tx.maxFeePerGas) reject('maxPriorityFeePerGas > maxFeePerGas');

  const to = getAddress(tx.to);

  // --- cancel: zero-value, empty-data self-transfer that burns a stuck nonce ---
  if (meta.kind === 'cancel') {
    if (!limits.allowCancel) reject('cancel transactions disabled');
    if (!isAddressEqual(to, signerAddress)) reject('cancel must be a self-transfer');
    if (tx.data !== '0x') reject('cancel must carry empty calldata');
    if (tx.gas > 100_000n) reject('cancel gas too high');
    return { kind: 'cancel' };
  }

  // --- execute ---
  if (!isAddressEqual(to, policy.executor)) reject(`to ${to} is not the allowlisted executor ${policy.executor}`);

  let strategyId: number;
  let plan: Plan;
  try {
    ({ strategyId, plan } = decodeExecute(tx.data as `0x${string}`));
  } catch (e) {
    reject(`calldata is not a decodable execute(): ${(e as Error).message.split('\n')[0]}`);
  }

  const knownToken = (t: Address) => policy.tokenDecimals.has(lc(t));

  if (plan.minProfit <= 0n) reject('minProfit must be > 0');
  if (plan.flashAmount <= 0n) reject('flashAmount must be > 0');
  if (plan.minProfit >= plan.flashAmount) reject('minProfit >= flashAmount (nonsensical plan)');
  if (plan.deadline <= BigInt(nowSec)) reject('plan deadline already passed');
  if (plan.deadline > BigInt(nowSec + limits.maxDeadlineSec)) reject(`plan deadline more than ${limits.maxDeadlineSec}s ahead`);
  if (!knownToken(plan.flashToken)) reject(`flashToken ${plan.flashToken} not in registry`);

  // The engine's claims about the flash token must match the registry.
  const decimals = policy.tokenDecimals.get(lc(plan.flashToken));
  const symbol = policy.tokenSymbols.get(lc(plan.flashToken));
  if (!meta.flashToken) reject('meta.flashToken is required for execute');
  if (meta.flashToken.decimals !== decimals || meta.flashToken.symbol !== symbol) {
    reject(`flash token claim ${meta.flashToken.symbol}/${meta.flashToken.decimals} != registry ${symbol}/${decimals}`);
  }
  if (meta.expectedProfit !== undefined && meta.expectedProfit < plan.minProfit) {
    reject('expectedProfit < minProfit');
  }

  if (plan.flashSource > FLASH_SOURCE.MORPHO) reject(`unknown flashSource ${plan.flashSource}`);
  if (plan.flashSource !== FLASH_SOURCE.NONE && flashProvider(policy, plan.flashSource) === ZERO_ADDRESS) {
    reject(`flash source ${plan.flashSource} not configured on ${policy.chain}`);
  }
  if (plan.flashNative && plan.flashSource !== FLASH_SOURCE.UNIV4) reject('flashNative requires the v4 flash source');
  if (plan.flashNative && !isAddressEqual(plan.flashToken, policy.wrappedNative)) reject('flashNative requires flashToken = wrapped native');

  const hops = plan.hops;
  if (hops.length === 0 || hops.length > MAX_HOPS) reject(`hop count ${hops.length} outside 1..${MAX_HOPS}`);

  let has4626 = false;
  hops.forEach((h, i) => {
    if (!knownToken(h.tokenIn)) reject(`hop ${i}: tokenIn ${h.tokenIn} not allowlisted`);
    if (!knownToken(h.tokenOut)) reject(`hop ${i}: tokenOut ${h.tokenOut} not allowlisted`);
    if (isAddressEqual(h.tokenIn, h.tokenOut)) reject(`hop ${i}: tokenIn == tokenOut`);
    if (i > 0 && !isAddressEqual(hops[i - 1]!.tokenOut, h.tokenIn)) reject(`hop ${i}: broken route`);

    switch (h.venue) {
      case VENUE.UNIV2:
      case VENUE.AERODROME_V2:
      case VENUE.UNIV3:
      case VENUE.PANCAKE_V3:
      case VENUE.SLIPSTREAM:
      case VENUE.ALGEBRA:
      case VENUE.CAMELOT_V2:
        if (policy.venues.get(lc(h.venueKey)) !== h.venue) reject(`hop ${i}: venue key ${h.venueKey} not allowlisted for kind ${h.venue}`);
        break;
      case VENUE.CURVE:
        if (!policy.directPools.has(lc(h.pool))) reject(`hop ${i}: curve pool ${h.pool} not allowlisted`);
        break;
      case VENUE.ERC4626_DEPOSIT:
        has4626 = true;
        if (!policy.directPools.has(lc(h.pool)) || !isAddressEqual(h.pool, h.tokenOut)) reject(`hop ${i}: vault ${h.pool} not allowlisted`);
        break;
      case VENUE.ERC4626_REDEEM:
        has4626 = true;
        if (!policy.directPools.has(lc(h.pool)) || !isAddressEqual(h.pool, h.tokenIn)) reject(`hop ${i}: vault ${h.pool} not allowlisted`);
        break;
      case VENUE.BALANCER_V2:
        if (policy.balancerV2Vault === ZERO_ADDRESS) reject(`hop ${i}: balancer v2 not configured`);
        if (plan.flashSource === FLASH_SOURCE.BALANCER_V2) reject(`hop ${i}: balancer v2 swap inside balancer v2 flash`);
        break;
      case VENUE.UNIV4: {
        if (policy.poolManager === ZERO_ADDRESS) reject(`hop ${i}: uniswap v4 not configured`);
        let key: ReturnType<typeof decodeV4HopData>['key'];
        try {
          key = decodeV4HopData(h.data).key;
        } catch {
          reject(`hop ${i}: undecodable v4 pool key`);
        }
        const hooks = key.hooks;
        if (hooks !== ZERO_ADDRESS && !policy.v4Hooks.has(lc(hooks))) reject(`hop ${i}: v4 hook ${hooks} not allowlisted`);
        // The pool's two currencies (native ETH standing for wrapped native) must be this hop's tokens.
        const cur = (c: Address) => lc(c === ZERO_ADDRESS ? policy.wrappedNative : c);
        const pair = new Set([cur(key.currency0), cur(key.currency1)]);
        if (lc(key.currency0) >= lc(key.currency1) && key.currency0 !== ZERO_ADDRESS) reject(`hop ${i}: v4 currencies not sorted`);
        if (!pair.has(lc(h.tokenIn)) || !pair.has(lc(h.tokenOut))) reject(`hop ${i}: v4 pool currencies do not match the hop tokens`);
        break;
      }
      default:
        reject(`hop ${i}: unknown venue ${h.venue}`);
    }
  });
  if (!isAddressEqual(hops[hops.length - 1]!.tokenOut, plan.flashToken)) reject('route does not end in flashToken');

  // Price checks may only read pools the route itself trades on (the executor authenticates those).
  if (plan.checks.length > MAX_PRICE_CHECKS) reject(`more than ${MAX_PRICE_CHECKS} price checks`);
  // Only V3-style hops: their pool address is authenticated by the executor (CREATE2 / factory) and
  // has slot0(). A v4 / Balancer / Curve hop's `pool` field isn't, so it may not be a check target.
  const V3_LIKE = new Set<number>([VENUE.UNIV3, VENUE.PANCAKE_V3, VENUE.SLIPSTREAM]);
  const hopPools = new Set(hops.filter((h) => V3_LIKE.has(h.venue)).map((h) => lc(h.pool)));
  plan.checks.forEach((c, i) => {
    if (!hopPools.has(lc(c.pool)) || c.pool === ZERO_ADDRESS) reject(`price check ${i}: pool ${c.pool} is not a hop pool`);
    if (c.minSqrtPriceX96 > c.maxSqrtPriceX96) reject(`price check ${i}: min > max`);
  });

  switch (strategyId) {
    case STRATEGY.CROSS_DEX:
      if (hops.length !== 2 || !isAddressEqual(hops[0]!.tokenIn, plan.flashToken)) reject('cross-dex shape');
      break;
    case STRATEGY.TRIANGULAR: {
      if (hops.length < 3 || hops.length > 4 || !isAddressEqual(hops[0]!.tokenIn, plan.flashToken)) reject('triangular shape');
      const ins = new Set(hops.map((h) => lc(h.tokenIn)));
      if (ins.size !== hops.length) reject('loop legs must use distinct tokens');
      break;
    }
    case STRATEGY.ERC4626:
      if (hops.length < 2 || hops.length > 4 || !has4626 || !isAddressEqual(hops[0]!.tokenIn, plan.flashToken)) reject('erc4626 shape');
      break;
    case STRATEGY.LIQUIDATION: {
      if (policy.aavePool === ZERO_ADDRESS) reject('aave not configured');
      let lp;
      try {
        lp = decodeLiquidation(plan.extra);
      } catch {
        reject('undecodable liquidation params');
      }
      if (!isAddressEqual(lp.debtAsset, plan.flashToken)) reject('liquidation debtAsset != flashToken');
      if (isAddressEqual(lp.collateralAsset, lp.debtAsset)) reject('liquidation collateral == debt');
      if (!knownToken(lp.collateralAsset)) reject('liquidation collateral not allowlisted');
      if (!isAddressEqual(hops[0]!.tokenIn, lp.collateralAsset)) reject('liquidation route must start with collateral');
      if (lp.debtToCover <= 0n) reject('debtToCover must be > 0');
      if (lp.debtToCover > plan.flashAmount) reject('debtToCover exceeds flashAmount');
      break;
    }
    case STRATEGY.MORPHO_LIQUIDATION: {
      if (policy.morpho === ZERO_ADDRESS) reject('morpho not configured');
      if (plan.flashSource !== FLASH_SOURCE.NONE) reject('morpho liquidation takes no flash loan');
      if (hops.some((h) => h.venue === VENUE.UNIV4)) reject('morpho liquidation cannot use v4 hops');
      let mp;
      try {
        mp = decodeMorphoLiquidation(plan.extra);
      } catch {
        reject('undecodable morpho liquidation params');
      }
      const m = mp.market;
      if (!isAddressEqual(m.loanToken, plan.flashToken)) reject('morpho loanToken != flashToken');
      if (isAddressEqual(m.collateralToken, m.loanToken)) reject('morpho collateral == loan');
      if (!knownToken(m.collateralToken)) reject('morpho collateral not allowlisted');
      if (!isAddressEqual(hops[0]!.tokenIn, m.collateralToken)) reject('morpho liquidation route must start with collateral');
      if ((mp.seizedAssets === 0n) === (mp.repaidShares === 0n)) reject('morpho: exactly one of seizedAssets / repaidShares');
      break;
    }
    default:
      reject(`unknown strategy ${strategyId}`);
  }

  return { kind: 'execute', strategyId, plan };
}

/** Sliding-window rate limiter + per-nonce signature cap. */
export class SignBudget {
  private stamps: number[] = [];
  private perNonce = new Map<string, number>();

  constructor(
    private readonly perMinute: number,
    private readonly maxPerNonce: number,
  ) {}

  /** Throws SignerRejection if the request would exceed a budget; records it otherwise. */
  take(chainId: number, nonce: number, now = Date.now()): void {
    this.stamps = this.stamps.filter((t) => now - t < 60_000);
    if (this.stamps.length >= this.perMinute) throw new SignerRejection('rate limit exceeded');
    const key = `${chainId}:${nonce}`;
    const n = this.perNonce.get(key) ?? 0;
    if (n >= this.maxPerNonce) throw new SignerRejection(`signature cap reached for nonce ${nonce} on chain ${chainId}`);
    this.stamps.push(now);
    this.perNonce.set(key, n + 1);
    if (this.perNonce.size > 10_000) {
      // Old nonces are irrelevant once mined; drop the oldest half.
      for (const k of [...this.perNonce.keys()].slice(0, 5_000)) this.perNonce.delete(k);
    }
  }
}
