// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {UnifiedExecutor} from "../../src/UnifiedExecutor.sol";
import {Venue, Hop, Plan, PoolKey} from "../../src/libraries/ExecutorTypes.sol";
import {IV3Pool} from "../../src/interfaces/IExternal.sol";
import {AllowlistSeeder} from "../../script/AllowlistSeeder.sol";

interface ICurveExchange {
    function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) external;
}

/// @notice Shared mainnet-fork harness.
///  - Deploys UnifiedExecutor through the production seeding path (AllowlistSeeder + generated JSON).
///  - Induces real price dislocations by swapping directly against live pools.
///  - Sizes trades by trying candidate amounts in EVM snapshots (what the engine's sizer does off-chain).
///
/// RPCs: BASE_FORK_RPC_URL / ARBITRUM_FORK_RPC_URL (public endpoints by default; use a paid
/// archive node for speed). Pin a block with FORK_BLOCK for reproducibility.
abstract contract ForkFixture is Test, AllowlistSeeder {
    using SafeERC20 for IERC20;

    uint160 internal constant MIN_SQRT_PLUS_ONE = 4295128740;
    uint160 internal constant MAX_SQRT_MINUS_ONE = 1461446703485210103287273052203988822378723970341;

    UnifiedExecutor internal ex;
    string internal json;
    address internal operator = makeAddr("operator");
    address internal attacker = makeAddr("attacker");
    address private _manipPool;

    function _setUpFork(string memory chain, string memory rpcEnv, string memory defaultRpc) internal {
        string memory rpc = vm.envOr(rpcEnv, defaultRpc);
        uint256 blockNumber = vm.envOr("FORK_BLOCK", uint256(0));
        if (blockNumber == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blockNumber);

        // Forge's default deployment addresses (e.g. 0x5615…72f) hold real-world dust on mainnets,
        // which would pollute balance assertions. Move to a fresh nonce => fresh executor address.
        vm.setNonce(address(this), 424_242);
        json = _loadAllowlist(chain);
        assertEq(vm.parseJsonUint(json, ".chainId"), block.chainid, "fork chainId != allowlist chainId");
        ex = _deployAndSeed(json, address(this));
        ex.setOperator(operator, true);
        vm.label(address(ex), "UnifiedExecutor");
    }

    // ------------------------------------------------------------------ registry lookups

    function _token(string memory symbol) internal view returns (address) {
        return vm.parseJsonAddress(json, string.concat(".tokenMap.", symbol));
    }

    function _addr(string memory path) internal view returns (address) {
        return vm.parseJsonAddress(json, path);
    }

    // ------------------------------------------------------------------ hop builders

    function _hopV3(uint8 venue, address key, address pool, address tin, address tout, uint24 fee)
        internal
        pure
        returns (Hop memory)
    {
        return Hop(venue, key, pool, tin, tout, 0, abi.encode(fee));
    }

    function _hopSlipstream(address factory, address pool, address tin, address tout, int24 tickSpacing)
        internal
        pure
        returns (Hop memory)
    {
        return Hop(Venue.SLIPSTREAM, factory, pool, tin, tout, 0, abi.encode(tickSpacing));
    }

    function _hopV2(address factory, address pair, address tin, address tout) internal pure returns (Hop memory) {
        return Hop(Venue.UNIV2, factory, pair, tin, tout, 0, "");
    }

    function _hopAerodrome(address factory, address pool, address tin, address tout, bool stable)
        internal
        pure
        returns (Hop memory)
    {
        return Hop(Venue.AERODROME_V2, factory, pool, tin, tout, 0, abi.encode(stable));
    }

    function _hopV4(PoolKey memory key, address tin, address tout) internal pure returns (Hop memory) {
        return Hop(Venue.UNIV4, address(0), address(0), tin, tout, 0, abi.encode(key, bytes("")));
    }

    function _hopCurve(address pool, address tin, address tout, int128 i, int128 j) internal pure returns (Hop memory) {
        return Hop(Venue.CURVE, address(0), pool, tin, tout, 0, abi.encode(i, j, false));
    }

    function _hop4626(bool deposit, address vault, address tin, address tout) internal pure returns (Hop memory) {
        return Hop(deposit ? Venue.ERC4626_DEPOSIT : Venue.ERC4626_REDEEM, address(0), vault, tin, tout, 0, "");
    }

    function _plan(uint8 src, address token, Hop[] memory hops) internal view returns (Plan memory p) {
        p.flashSource = src;
        p.flashToken = token;
        p.minProfit = 1;
        p.deadline = uint64(block.timestamp + 120);
        p.hops = hops;
    }

    // ------------------------------------------------------------------ execution helpers

    /// @dev Try each candidate size in a snapshot, then execute the most profitable one for real.
    function _executeBest(uint8 strategyId, Plan memory p, uint256[] memory sizes)
        internal
        returns (uint256 profit, uint256 size, uint256 gasUsed)
    {
        uint256 best;
        bytes memory lastReason;
        for (uint256 i; i < sizes.length; ++i) {
            uint256 snap = vm.snapshotState();
            p.flashAmount = sizes[i];
            vm.prank(operator);
            try ex.execute(strategyId, abi.encode(p)) returns (uint256 pr) {
                if (pr > best) (best, size) = (pr, sizes[i]);
            } catch (bytes memory reason) {
                if (lastReason.length == 0) lastReason = reason; // keep the smallest size's reason
            }
            vm.revertToState(snap);
        }
        if (size == 0) {
            // Bubble the smallest size's failure so a real bug is not mistaken for "no edge".
            assembly ("memory-safe") {
                revert(add(lastReason, 0x20), mload(lastReason))
            }
        }
        p.flashAmount = size;
        (profit, gasUsed) = _execute(strategyId, p);
        assertEq(profit, best, "profit differs from sized simulation");
    }

    function _execute(uint8 strategyId, Plan memory p) internal returns (uint256 profit, uint256 gasUsed) {
        IERC20 t = IERC20(p.flashToken);
        uint256 exBefore = t.balanceOf(address(ex));
        uint256 ownerBefore = t.balanceOf(ex.owner());
        vm.prank(operator);
        uint256 g = gasleft();
        profit = ex.execute(strategyId, abi.encode(p));
        gasUsed = g - gasleft();
        assertGt(profit, 0, "no profit");
        assertEq(t.balanceOf(ex.owner()) - ownerBefore, profit, "profit not swept to owner");
        assertEq(t.balanceOf(address(ex)), exBefore, "executor kept a float");
        assertEq(address(ex).balance, 0, "native dust left in executor");
    }

    function _log(string memory label, uint256 profit, uint256 size, uint256 gasUsed, uint8 decimals) internal pure {
        console2.log(label);
        console2.log("  size   :", size / 10 ** decimals);
        console2.log("  profit :", profit);
        console2.log("  gas    :", gasUsed);
    }

    /// @dev Intermediate tokens must be fully consumed and no approval may survive the tx.
    function _assertClean(address[] memory tokens, address[] memory spenders) internal view {
        for (uint256 i; i < tokens.length; ++i) {
            for (uint256 j; j < spenders.length; ++j) {
                assertEq(IERC20(tokens[i]).allowance(address(ex), spenders[j]), 0, "standing approval left");
            }
        }
    }

    function _sizes(uint256 unit, uint256[6] memory multiples) internal pure returns (uint256[] memory out) {
        out = new uint256[](6);
        for (uint256 i; i < 6; ++i) out[i] = multiples[i] * unit;
    }

    // ------------------------------------------------------------------ market manipulation

    /// @dev Move a V3-style pool's price by exactly `bps` (tokenIn becomes cheaper there) by swapping
    ///      against it with a sqrtPriceLimit. Independent of how much liquidity sits in range.
    function _dislocateV3(address pool, address tokenIn, address tokenOut, uint256 bps) internal {
        (bool ok, bytes memory ret) = pool.staticcall(abi.encodeWithSignature("slot0()"));
        require(ok && ret.length >= 32, "slot0");
        uint256 sqrtP = abi.decode(ret, (uint256)); // first word of slot0 on UniV3/Pancake/Slipstream
        bool zeroForOne = tokenIn < tokenOut;
        // price = sqrtP^2, so a bps move in price is ~bps/2 in sqrtP
        uint160 limit = uint160(zeroForOne ? (sqrtP * (20_000 - bps)) / 20_000 : (sqrtP * (20_000 + bps)) / 20_000);
        uint256 budget = type(uint128).max / 4;
        deal(tokenIn, address(this), budget);
        _manipPool = pool;
        IV3Pool(pool).swap(address(this), zeroForOne, int256(budget), limit, abi.encode(tokenIn));
        _manipPool = address(0);
    }

    function _dumpCurve(address pool, address tokenIn, int128 i, int128 j, uint256 amountIn) internal {
        deal(tokenIn, address(this), amountIn);
        IERC20(tokenIn).forceApprove(pool, amountIn);
        ICurveExchange(pool).exchange(i, j, amountIn, 0);
    }

    function uniswapV3SwapCallback(int256 a0, int256 a1, bytes calldata data) external {
        require(msg.sender == _manipPool, "unexpected callback");
        IERC20(abi.decode(data, (address))).safeTransfer(msg.sender, uint256(a0 > 0 ? a0 : a1));
    }

    function pancakeV3SwapCallback(int256 a0, int256 a1, bytes calldata data) external {
        require(msg.sender == _manipPool, "unexpected callback");
        IERC20(abi.decode(data, (address))).safeTransfer(msg.sender, uint256(a0 > 0 ? a0 : a1));
    }
}
