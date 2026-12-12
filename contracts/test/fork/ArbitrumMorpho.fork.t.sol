// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {console2} from "forge-std/Test.sol";
import {ForkFixture} from "./ForkFixture.sol";
import {UnifiedExecutor} from "../../src/UnifiedExecutor.sol";
import {
    Strategy,
    FlashSource,
    Venue,
    Hop,
    Plan,
    MarketParams,
    MorphoLiquidationParams
} from "../../src/libraries/ExecutorTypes.sol";

interface IMorphoFork {
    function createMarket(MarketParams memory marketParams) external;
    function supply(MarketParams memory, uint256 assets, uint256 shares, address onBehalf, bytes memory data)
        external
        returns (uint256, uint256);
    function supplyCollateral(MarketParams memory, uint256 assets, address onBehalf, bytes memory data) external;
    function borrow(MarketParams memory, uint256 assets, uint256 shares, address onBehalf, address receiver)
        external
        returns (uint256, uint256);
    function liquidate(MarketParams memory, address borrower, uint256 seizedAssets, uint256 repaidShares, bytes memory)
        external
        returns (uint256, uint256);
    function position(bytes32 id, address user)
        external
        view
        returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral);
}

interface ISlot0 {
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
}

interface IV3FactoryLookup {
    function getPool(address, address, uint24) external view returns (address);
}

/// @dev Morpho oracle: price of 1 collateral unit in loan units, scaled by 1e36.
contract SettableMorphoOracle {
    uint256 public price;

    function set(uint256 p) external {
        price = p;
    }
}

/// @notice Morpho Blue on an Arbitrum fork (TODO 15 Dec §2): a real Morpho, a real Uniswap pool.
///         A test market (WETH collateral, USDC loan, LLTV 86%) gets a lender and a borrower; the
///         oracle then drops 8% and the executor liquidates, selling the WETH inside Morpho's callback.
///   ARBITRUM_FORK_RPC_URL=... forge test --match-path contracts/test/fork/ArbitrumMorpho.fork.t.sol -vv
contract ArbitrumMorphoForkTest is ForkFixture {
    address WETH;
    address USDC;
    address morpho;
    address uniV3Factory;
    address uniWethUsdc;
    SettableMorphoOracle oracle;
    MarketParams mp;
    address lender = makeAddr("lender");
    address borrower = makeAddr("borrower");

    function setUp() public {
        _setUpFork("arbitrum", "ARBITRUM_FORK_RPC_URL", "https://arb1.arbitrum.io/rpc");
        WETH = _token("WETH");
        USDC = _token("USDC");
        morpho = _addr(".morpho");
        assertEq(ex.morpho(), morpho, "executor not wired to Morpho");
        uniV3Factory = _addr(".protocols.uniswapV3.factory");
        uniWethUsdc = IV3FactoryLookup(uniV3Factory).getPool(WETH, USDC, 500);

        oracle = new SettableMorphoOracle();
        oracle.set(_spotPrice1e36());
        mp = MarketParams(USDC, WETH, address(oracle), _addr(".protocols.morphoBlue.adaptiveCurveIrm"), 0.86e18);
        IMorphoFork(morpho).createMarket(mp);

        // Lender: 1M USDC. Borrower: 10 WETH collateral, borrows 80% of its value (LLTV 86%).
        deal(USDC, lender, 1_000_000e6);
        vm.startPrank(lender);
        IERC20(USDC).approve(morpho, type(uint256).max);
        IMorphoFork(morpho).supply(mp, 1_000_000e6, 0, lender, "");
        vm.stopPrank();
        deal(WETH, borrower, 10e18);
        vm.startPrank(borrower);
        IERC20(WETH).approve(morpho, type(uint256).max);
        IMorphoFork(morpho).supplyCollateral(mp, 10e18, borrower, "");
        uint256 value = (10e18 * oracle.price()) / 1e36;
        IMorphoFork(morpho).borrow(mp, (value * 80) / 100, 0, borrower, borrower);
        vm.stopPrank();
    }

    /// USDC (6 dp) per WETH (18 dp), scaled 1e36, from the live Uniswap pool (WETH is token0).
    function _spotPrice1e36() internal view returns (uint256) {
        (uint160 sqrtP,,,,,,) = ISlot0(uniWethUsdc).slot0();
        uint256 s = uint256(sqrtP);
        return (((s * s) >> 96) * 1e36) >> 96;
    }

    function _id() internal view returns (bytes32) {
        return keccak256(abi.encode(mp));
    }

    function _liqPlan(uint256 repaidShares) internal view returns (Plan memory p) {
        Hop[] memory h = new Hop[](1);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniWethUsdc, WETH, USDC, 500);
        p.flashSource = FlashSource.NONE;
        p.flashToken = USDC;
        p.flashAmount = 1; // no loan is taken; must be non-zero
        p.minProfit = 1;
        p.deadline = uint64(block.timestamp + 60);
        p.hops = h;
        p.extra = abi.encode(MorphoLiquidationParams(mp, borrower, 0, repaidShares));
    }

    function test_morphoLiquidation_fullPosition_profitToOwner() public {
        oracle.set((oracle.price() * 92) / 100); // -8%: 80 / 92 = 87% > LLTV 86%
        (, uint128 shares,) = IMorphoFork(morpho).position(_id(), borrower);
        uint256 ownerBefore = IERC20(USDC).balanceOf(address(this));
        vm.prank(operator);
        uint256 g = gasleft();
        uint256 profit = ex.execute(Strategy.MORPHO_LIQUIDATION, abi.encode(_liqPlan(shares)));
        uint256 gasUsed = g - gasleft();
        console2.log("morpho liquidation: profit (USDC, 6dp)", profit);
        console2.log("morpho liquidation: gas used", gasUsed);
        assertGt(profit, 0);
        assertEq(IERC20(USDC).balanceOf(address(this)) - ownerBefore, profit, "profit not with the owner");
        (, uint128 left,) = IMorphoFork(morpho).position(_id(), borrower);
        assertEq(left, 0, "debt left");
        assertEq(IERC20(WETH).balanceOf(address(ex)), 0, "collateral left in executor");
        assertEq(IERC20(USDC).balanceOf(address(ex)), 0, "USDC left in executor");
        assertEq(IERC20(USDC).allowance(address(ex), morpho), 0, "standing approval");
    }

    function test_morphoLiquidation_lostRace_costsLittle() public {
        oracle.set((oracle.price() * 92) / 100);
        (, uint128 shares,) = IMorphoFork(morpho).position(_id(), borrower);
        // A rival liquidates the whole position first.
        address rival = makeAddr("rival");
        deal(USDC, rival, 1_000_000e6);
        vm.startPrank(rival);
        IERC20(USDC).approve(morpho, type(uint256).max);
        IMorphoFork(morpho).liquidate(mp, borrower, 0, shares, "");
        vm.stopPrank();
        bytes memory payload = abi.encode(_liqPlan(shares));
        vm.prank(operator);
        uint256 g = gasleft();
        (bool ok,) = address(ex).call(abi.encodeCall(UnifiedExecutor.execute, (Strategy.MORPHO_LIQUIDATION, payload)));
        console2.log("morpho lost race: gas used by the revert", g - gasleft());
        assertFalse(ok);
    }

    function test_morphoLiquidation_healthyPositionReverts() public {
        (, uint128 shares,) = IMorphoFork(morpho).position(_id(), borrower);
        vm.prank(operator);
        vm.expectRevert();
        ex.execute(Strategy.MORPHO_LIQUIDATION, abi.encode(_liqPlan(shares)));
    }

    function test_morphoFlashLoan_zeroFee() public {
        _dislocateV3(uniWethUsdc, WETH, USDC, 150); // WETH cheap on UniV3
        address pcsDeployer = _addr(".protocols.pancakeV3.poolDeployer");
        address pcsWethUsdc500 = IV3FactoryLookup(_addr(".protocols.pancakeV3.factory")).getPool(WETH, USDC, 500);
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniWethUsdc, USDC, WETH, 500);
        h[1] = _hopV3(Venue.PANCAKE_V3, pcsDeployer, pcsWethUsdc500, WETH, USDC, 500);
        uint256[] memory sizes = _sizes(1e6, [uint256(1_000), 5_000, 20_000, 50_000, 100_000, 250_000]);
        uint256 morphoBefore = IERC20(USDC).balanceOf(morpho);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.CROSS_DEX, _plan(FlashSource.MORPHO, USDC, h), sizes);
        _log("arb crossDex morpho-flash UniV3->PancakeV3 (USDC)", profit, size, gasUsed, 6);
        assertEq(IERC20(USDC).balanceOf(morpho), morphoBefore, "Morpho not repaid exactly (0 fee)");
        assertEq(IERC20(USDC).allowance(address(ex), morpho), 0, "standing approval");
    }
}
