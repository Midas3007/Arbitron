/**
 * Core configuration types for Arbitron.
 *
 * Everything the engine knows about a chain, token or venue is declared here as a
 * typed, immutable object. Nothing is discovered "by name" at runtime: a token or
 * venue that is not in the registry does not exist as far as the engine, the signer
 * and the on-chain executor are concerned.
 */
import type { Address, Hex } from 'viem';

export type ChainKey = 'base' | 'arbitrum' | 'polygon' | 'optimism' | 'avalanche';

/**
 * `verified`   – every address was checked on-chain by `npm run verify:registry`
 *                (bytecode present + protocol-level cross-checks such as
 *                router.factory() == factory, ERC20 symbol/decimals, 4626 asset()).
 * `template`   – addresses are populated but the chain is disabled by default and
 *                must pass `verify:registry` before `enabled` is flipped to true.
 */
export type VerificationStatus = 'verified' | 'template';

/** How the L1 data-availability component of the fee is computed. */
export type L1FeeModel =
  | {
      /** OP Stack (Base, OP): GasPriceOracle predeploy, `getL1Fee(bytes)` / `getL1FeeUpperBound(uint256)`. */
      kind: 'opStack';
      gasPriceOracle: Address;
    }
  | {
      /** Arbitrum Nitro: L1 cost is folded into gasUsed; estimate via NodeInterface.gasEstimateL1Component. */
      kind: 'arbitrum';
      arbGasInfo: Address;
      nodeInterface: Address;
    }
  | { kind: 'none' };

/** Sequencer / block-builder ordering semantics. Drives the broadcaster's bidding strategy. */
export type OrderingModel =
  /** Private sequencer mempool, ordered by priority fee within a block (Base, OP). */
  | 'priority-fee'
  /** First-come-first-served with an optional Timeboost express lane (Arbitrum). */
  | 'fcfs-timeboost'
  /** Public mempool, validator/builder ordering (Polygon PoS, Avalanche C-Chain). */
  | 'public-mempool';

export interface RpcEnvKeys {
  /** Comma-separated list of HTTP RPC URLs; first is primary, the rest are fallbacks. */
  http: string;
  /** WebSocket URL used for `newHeads` / `logs` subscriptions. */
  ws: string;
  /** Optional private / protected submission endpoint. */
  privateTx?: string;
}

export interface ChainConfig {
  key: ChainKey;
  chainId: number;
  name: string;
  enabled: boolean;
  status: VerificationStatus;
  nativeSymbol: 'ETH' | 'POL' | 'AVAX';
  /** Wrapped native token (WETH / WPOL / WAVAX). Must also be present in the token registry. */
  wrappedNative: Address;
  /** Target block interval. Base/Arbitrum values were measured on-chain over 20k blocks. */
  blockTimeMs: number;
  /**
   * Number of blocks behind head the watcher treats as "unsafe" and keeps rollback
   * snapshots for. Sequencer chains rarely reorg, but L1-derivation reorgs do happen.
   */
  reorgSafetyDepth: number;
  /** Max age of the newest head before the freshness gate trips. */
  maxHeadAgeMs: number;
  ordering: OrderingModel;
  l1Fee: L1FeeModel;
  rpcEnv: RpcEnvKeys;
  core: {
    multicall3: Address;
    permit2: Address;
  };
  explorer: string;
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

export type TokenClass =
  | 'wrapped-native'
  | 'stable'
  | 'major'
  /** Liquid staking / restaking token (wstETH, weETH, cbETH ...). */
  | 'lst'
  /** Yield-bearing receipt token that is NOT redeemable on this chain (e.g. bridged sUSDe). */
  | 'yield-bridged'
  /** Share token of an ERC-4626 vault deployed on this chain (redeemable on-chain). */
  | 'vault-share'
  | 'governance';

/**
 * Behaviour quirks that do not disqualify a token but that the executor / signer must
 * handle. Fee-on-transfer and rebasing tokens are NOT representable here on purpose:
 * they are rejected outright and live in the denylist instead.
 */
export type TokenQuirk =
  /** `transfer`/`approve` may not return bool (classic USDT). Use SafeERC20. */
  | 'non-bool-return'
  /** Approve from non-zero to non-zero reverts. Use `forceApprove`. */
  | 'approve-zero-first'
  /** Issuer can blocklist addresses (USDC, USDT). Executor wallet could be frozen. */
  | 'blocklist'
  /** Issuer can pause all transfers. */
  | 'pausable'
  /** Upgradeable proxy: behaviour can change. Watch for implementation changes. */
  | 'upgradeable'
  /** Bridged representation; price can de-peg from the canonical asset. */
  | 'bridged';

export interface TokenInfo {
  /** Internal, unique-per-chain symbol used throughout the engine. */
  symbol: string;
  /** On-chain `symbol()` when it differs from `symbol` (e.g. bridged USDC.e reports "USDC"). */
  onchainSymbol?: string;
  address: Address;
  decimals: number;
  class: TokenClass;
  /** Routing hub for triangular arbitrage (USDC / USDT / WETH). */
  hub?: boolean;
  quirks: readonly TokenQuirk[];
  /** Per-token notional risk cap for a single opportunity, in USD. */
  maxTradeUsd: number;
  notes?: string;
}

export interface DeniedToken {
  address: Address;
  symbol: string;
  reason: 'fee-on-transfer' | 'rebasing' | 'honeypot' | 'deprecated' | 'non-standard';
  notes?: string;
}

// ---------------------------------------------------------------------------
// Venues & protocols
// ---------------------------------------------------------------------------

export type VenueKind =
  | 'uniswapV2'
  | 'uniswapV3'
  | 'uniswapV4'
  | 'aerodromeV2'
  | 'slipstream'
  | 'pancakeV3'
  | 'curve'
  | 'balancerV2'
  | 'balancerV3'
  | 'erc4626';

export type FlashLoanProviderKind = 'uniswapV4' | 'balancerV2' | 'balancerV3' | 'aaveV3' | 'morphoBlue';

export interface UniswapV2Like {
  factory: Address;
  router: Address;
  /** keccak256 of pair init code, used to derive pair addresses and validate callbacks. */
  pairInitCodeHash: Hex;
  feeBps: number;
}

export interface UniswapV3Like {
  factory: Address;
  swapRouter: Address;
  quoterV2: Address;
  /**
   * CREATE2 deployer. For Uniswap V3 this is the factory; PancakeSwap V3 deploys pools
   * from a separate PoolDeployer contract.
   */
  poolDeployer: Address;
  poolInitCodeHash: Hex;
  /** fee (hundredths of a bip) -> tickSpacing */
  feeTiers: Readonly<Record<number, number>>;
}

export interface UniswapV4Deployment {
  poolManager: Address;
  stateView: Address;
  quoter: Address;
  universalRouter: Address;
}

export interface AerodromeV2Deployment {
  router: Address;
  poolFactory: Address;
  /** Aerodrome pools are minimal-proxy clones; addresses are resolved via factory.getPool(). */
}

export interface SlipstreamDeployment {
  /** Every CL factory whose pools we accept. Slipstream has had more than one. */
  factories: readonly Address[];
  swapRouter: Address;
  quoter: Address;
  /** Common tick spacings; fee is per-pool (and may be dynamic), read on-chain. */
  tickSpacings: readonly number[];
}

export interface CurvePool {
  address: Address;
  name: string;
  /** Coins in pool index order. Verified against pool.coins(i). */
  coins: readonly Address[];
  kind: 'stableswap' | 'stableswap-ng' | 'cryptoswap';
}

export interface AaveV3Deployment {
  pool: Address;
  addressesProvider: Address;
  oracle: Address;
  dataProvider: Address;
}

export interface MorphoBlueDeployment {
  /** Morpho Blue singleton: 0%-fee flash loans and per-market liquidations. */
  address: Address;
  /** AdaptiveCurveIrm (used by the fork test to open a test market). */
  adaptiveCurveIrm: Address;
  /** Block Morpho was deployed at: where market indexing starts. */
  deployBlock: number;
}

export interface Erc4626Vault {
  address: Address;
  symbol: string;
  /** Underlying asset; must be a registered token. Verified against vault.asset(). */
  asset: Address;
  /** Share decimals (ERC-4626 shares often have more decimals than the asset). */
  decimals: number;
  protocol: 'metamorpho' | 'fluid' | 'aave-static' | 'other';
  /** Vaults with sync deposit/redeem only; async (ERC-7540) vaults are excluded. */
  notes?: string;
}

export interface ChainProtocols {
  uniswapV2?: UniswapV2Like;
  uniswapV3?: UniswapV3Like;
  /**
   * SushiSwap V2 / V3: plain Uniswap forks (same swap, callback and maths), so they run as
   * uniV2 / uniV3 pools with their own factory as venue key. Inert until the owner registers the
   * key on the executor with setVenue: the engine drops venues the executor doesn't know.
   */
  sushiV2?: UniswapV2Like;
  sushiV3?: UniswapV3Like;
  /**
   * Ramses V3 (Arbitrum): a Uniswap V3 fork keyed by tick spacing instead of fee. CREATE2 salt is
   * keccak256(abi.encode(token0, token1, int24 tickSpacing)), which encodes exactly like a uint24
   * fee, so it runs as uniV3 with feeTiers mapping tickSpacing -> tickSpacing. Fees are per pool
   * and read on chain. Inert until the owner's setVenue.
   */
  ramsesV3?: UniswapV3Like;
  /** Camelot V2 (Arbitrum): pairs found by factory.getPair; fees per pair and direction. Needs the 12 Dec executor. */
  camelotV2?: { factory: Address; router: Address; pairInitCodeHash: Hex };
  /** Camelot V3 (Arbitrum): Algebra pools found by factory.poolByPair; directional dynamic fees. Needs the 12 Dec executor. */
  camelotV3?: { factory: Address; quoter: Address; swapRouter: Address };
  uniswapV4?: UniswapV4Deployment;
  pancakeV3?: UniswapV3Like;
  aerodromeV2?: AerodromeV2Deployment;
  slipstream?: SlipstreamDeployment;
  balancerV2?: { vault: Address };
  balancerV3?: { vault: Address };
  curve?: { pools: readonly CurvePool[] };
  aaveV3?: AaveV3Deployment;
  morphoBlue?: MorphoBlueDeployment;
  erc4626?: readonly Erc4626Vault[];
}

export interface FlashLoanSource {
  kind: FlashLoanProviderKind;
  /** The contract the executor calls (PoolManager / Vault / Aave Pool). */
  address: Address;
  /**
   * Expected fee in basis points. The live value is re-read on-chain at boot
   * (Balancer ProtocolFeesCollector, Aave FLASHLOAN_PREMIUM_TOTAL) and the engine
   * refuses to start if it differs.
   */
  expectedFeeBps: number;
}
