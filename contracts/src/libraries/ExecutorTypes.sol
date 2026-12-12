// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

/// @notice Strategy ids dispatched by UnifiedExecutor.execute().
library Strategy {
    uint8 internal constant CROSS_DEX = 0; // 2-hop loop A -> B -> A across two venues
    uint8 internal constant TRIANGULAR = 1; // 3-hop loop A -> B -> C -> A across up to three venues
    uint8 internal constant LIQUIDATION = 2; // Aave V3 liquidationCall + collateral -> debt swap
    uint8 internal constant ERC4626 = 3; // loop containing at least one ERC-4626 deposit/redeem leg
    uint8 internal constant MORPHO_LIQUIDATION = 4; // Morpho Blue liquidate(); collateral sold inside its callback
}

/// @notice Where the trade capital comes from. Ordered by the off-chain waterfall preference.
library FlashSource {
    uint8 internal constant NONE = 0; // executor's own balance
    uint8 internal constant UNIV4 = 1; // PoolManager unlock/take/settle (0 fee)
    uint8 internal constant BALANCER_V2 = 2; // Vault.flashLoan (0 fee)
    uint8 internal constant BALANCER_V3 = 3; // Vault.unlock + sendTo/settle (0 fee)
    uint8 internal constant AAVE_V3 = 4; // Pool.flashLoanSimple (premium)
    uint8 internal constant MORPHO = 5; // Morpho Blue flashLoan (0 fee)
}

/// @notice Hop venue types. Values 1-5, 11 and 12 double as the `kind` of an allowlisted factory/deployer.
library Venue {
    uint8 internal constant UNIV2 = 1; // CREATE2-authenticated V2 pair (fee from venue config)
    uint8 internal constant AERODROME_V2 = 2; // Solidly pool, authenticated by factory.getPool()
    uint8 internal constant UNIV3 = 3; // CREATE2-authenticated V3 pool, uniswapV3SwapCallback
    uint8 internal constant PANCAKE_V3 = 4; // CREATE2 via PoolDeployer, pancakeV3SwapCallback
    uint8 internal constant SLIPSTREAM = 5; // CL pool, authenticated by factory.getPool()
    uint8 internal constant UNIV4 = 6; // PoolManager.swap inside unlock()
    uint8 internal constant CURVE = 7; // allowlisted pool address
    uint8 internal constant BALANCER_V2 = 8; // Vault.swap (GIVEN_IN)
    uint8 internal constant ERC4626_DEPOSIT = 9; // asset -> shares
    uint8 internal constant ERC4626_REDEEM = 10; // shares -> asset
    uint8 internal constant ALGEBRA = 11; // Algebra CL pool (Camelot V3), authenticated by factory.poolByPair(), algebraSwapCallback
    uint8 internal constant CAMELOT_V2 = 12; // Camelot V2 pair, authenticated by factory.getPair(), priced by pair.getAmountOut()
}

/// @notice One swap leg. Legs are chained exact-in: the output of hop i is the input of hop i+1.
struct Hop {
    uint8 venue;
    /// Factory / deployer for venues 1-5 (looked up in the venue allowlist). Unused otherwise.
    address venueKey;
    /// Pool / pair / Curve pool / ERC-4626 vault. Unused for UNIV4 and BALANCER_V2.
    address pool;
    address tokenIn;
    address tokenOut;
    /// Per-hop floor. May be 0 for intermediate hops; the final minProfit check is authoritative.
    uint256 minOut;
    /// Venue-specific data:
    ///   UNIV3 / PANCAKE_V3 : abi.encode(uint24 fee)
    ///   SLIPSTREAM         : abi.encode(int24 tickSpacing)
    ///   AERODROME_V2       : abi.encode(bool stable)
    ///   CURVE              : abi.encode(int128 i, int128 j, bool uint256Indices)
    ///   BALANCER_V2        : abi.encode(bytes32 poolId)
    ///   UNIV4              : abi.encode(PoolKey key, bytes hookData)
    ///   UNIV2 / ERC4626_* / ALGEBRA / CAMELOT_V2 : empty
    bytes data;
}

struct Plan {
    uint8 flashSource;
    /// UNIV4 only: borrow the native currency (address(0) in the PoolManager); it is wrapped
    /// into `flashToken` (which must then be the wrapped native token) when materialised.
    bool flashNative;
    /// Borrowed token; also the token profit is measured and asserted in.
    address flashToken;
    uint256 flashAmount;
    /// Required net profit in flashToken units, after repaying principal + flash fee.
    uint256 minProfit;
    /// Unix timestamp. (block.number is not portable: on Arbitrum it returns the L1 block.)
    uint64 deadline;
    Hop[] hops;
    /// LIQUIDATION: abi.encode(LiquidationParams). MORPHO_LIQUIDATION: abi.encode(MorphoLiquidationParams).
    /// Empty otherwise.
    bytes extra;
    /// Pre-swap price checks, run before the flash loan. If any pool has moved outside the
    /// band the bot simulated against, the call reverts with GapGone for a fraction of the gas
    /// a full failed route costs (the "beaten in the race" case).
    PriceCheck[] checks;
}

/// @notice sqrtPriceX96 band for a concentrated-liquidity pool (UniV3 / PancakeV3 / Slipstream:
/// any pool whose slot0() returns sqrtPriceX96 as its first word).
struct PriceCheck {
    address pool;
    uint160 minSqrtPriceX96;
    uint160 maxSqrtPriceX96;
}

struct LiquidationParams {
    address collateralAsset;
    address debtAsset;
    address user;
    uint256 debtToCover;
}

/// @notice Morpho Blue market identity (Morpho's own MarketParams layout).
struct MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

/// @notice MORPHO_LIQUIDATION plan.extra. Exactly one of seizedAssets / repaidShares is non-zero.
struct MorphoLiquidationParams {
    MarketParams market;
    address borrower;
    uint256 seizedAssets;
    uint256 repaidShares;
}

/// @notice Factory / deployer entry in the on-chain venue allowlist.
struct VenueConfig {
    uint8 kind; // Venue.UNIV2 .. Venue.SLIPSTREAM; 0 = not allowlisted
    uint16 feeBps; // UNIV2 only
    bytes32 initCodeHash; // CREATE2 kinds only
}

/// @dev Uniswap v4 PoolKey (Currency and IHooks are address-typed in the ABI).
struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}
