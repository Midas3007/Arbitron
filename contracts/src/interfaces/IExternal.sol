// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {PoolKey, MarketParams} from "../libraries/ExecutorTypes.sol";

// Minimal interfaces for the external protocols UnifiedExecutor talks to. Only the
// functions actually used are declared.

interface IWETH9 {
    function deposit() external payable;
    function withdraw(uint256) external;
}

// ------------------------------- Uniswap v4 -------------------------------

interface IPoolManager {
    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified; // negative = exact input
        uint160 sqrtPriceLimitX96;
    }

    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData)
        external
        returns (int256 balanceDelta);
    function take(address currency, address to, uint256 amount) external;
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
}

interface IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

// ------------------------------- Balancer -------------------------------

interface IBalancerV2Vault {
    struct SingleSwap {
        bytes32 poolId;
        uint8 kind; // 0 = GIVEN_IN
        address assetIn;
        address assetOut;
        uint256 amount;
        bytes userData;
    }

    struct FundManagement {
        address sender;
        bool fromInternalBalance;
        address payable recipient;
        bool toInternalBalance;
    }

    function flashLoan(address recipient, address[] memory tokens, uint256[] memory amounts, bytes memory userData)
        external;
    function swap(SingleSwap memory singleSwap, FundManagement memory funds, uint256 limit, uint256 deadline)
        external
        payable
        returns (uint256);
}

interface IBalancerV3Vault {
    function unlock(bytes calldata data) external returns (bytes memory);
    function sendTo(address token, address to, uint256 amount) external;
    function settle(address token, uint256 amountHint) external returns (uint256 credit);
}

// ------------------------------- Aave V3 -------------------------------

interface IAavePool {
    function flashLoanSimple(address receiver, address asset, uint256 amount, bytes calldata params, uint16 referral)
        external;
    function liquidationCall(address collateral, address debt, address user, uint256 debtToCover, bool receiveAToken)
        external;
}

/// @dev Morpho Blue (morpho-org/morpho-blue src/interfaces/IMorpho.sol). Callbacks:
///      onMorphoFlashLoan(uint256 assets, bytes data), onMorphoLiquidate(uint256 repaidAssets, bytes data).
interface IMorpho {
    function flashLoan(address token, uint256 assets, bytes calldata data) external;
    function liquidate(
        MarketParams memory marketParams,
        address borrower,
        uint256 seizedAssets,
        uint256 repaidShares,
        bytes memory data
    ) external returns (uint256, uint256);
}

// ------------------------------- AMMs -------------------------------

/// @dev Algebra (Camelot V3) factory and Camelot V2 factory: pool lookup by sorted pair.
interface IAlgebraFactory {
    function poolByPair(address tokenA, address tokenB) external view returns (address);
}

interface ICamelotFactory {
    function getPair(address tokenA, address tokenB) external view returns (address);
}

interface IUniswapV2Pair {
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 ts);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface IAerodromePool {
    function getAmountOut(uint256 amountIn, address tokenIn) external view returns (uint256);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface IAerodromeFactory {
    function getPool(address tokenA, address tokenB, bool stable) external view returns (address);
}

interface IV3Pool {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata)
        external
        returns (int256 amount0, int256 amount1);
}

interface ISlipstreamFactory {
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}

interface ICurvePool {
    function coins(uint256 i) external view returns (address);
    // Declared without return values: older Vyper pools return nothing. Output is measured by balance delta.
    function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) external;
}

interface ICurveCryptoPool {
    function exchange(uint256 i, uint256 j, uint256 dx, uint256 minDy) external;
}

interface IERC4626Minimal {
    function asset() external view returns (address);
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets);
}
