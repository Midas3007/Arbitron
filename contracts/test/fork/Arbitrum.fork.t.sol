// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ForkFixture} from "./ForkFixture.sol";
import {UnifiedExecutor} from "../../src/UnifiedExecutor.sol";
import {Strategy, FlashSource, Venue, Hop, Plan} from "../../src/libraries/ExecutorTypes.sol";

interface IV3FactoryView {
    function getPool(address, address, uint24) external view returns (address);
}

/// @notice Arbitrum One mainnet-fork tests: Curve, Pancake V3, Fluid ERC-4626, Balancer V2/V3 and Aave flash.
contract ArbitrumForkTest is ForkFixture {
    address WETH;
    address USDC;
    address USDCe;
    address USDT0;
    address fUSDC;

    address uniV3Factory;
    address pcsDeployer;
    address curve2pool;
    address balV2;
    address balV3;

    address uniWethUsdc; // dislocated pool
    address pcsWethUsdc100;
    address pcsWethUsdc500;
    address uniUsdcUsdt0;
    address uniUsdcUsdce;

    function setUp() public {
        _setUpFork("arbitrum", "ARBITRUM_FORK_RPC_URL", "https://arb1.arbitrum.io/rpc");

        WETH = _token("WETH");
        USDC = _token("USDC");
        USDCe = _token("USDC_e");
        USDT0 = _token("USDT0");
        fUSDC = _addr(".protocols.erc4626[0].address");

        uniV3Factory = _addr(".protocols.uniswapV3.factory");
        pcsDeployer = _addr(".protocols.pancakeV3.poolDeployer");
        curve2pool = _addr(".protocols.curve.pools[0].address");
        balV2 = _addr(".protocols.balancerV2.vault");
        balV3 = _addr(".protocols.balancerV3.vault");

        address pcsFactory = _addr(".protocols.pancakeV3.factory");
        uniWethUsdc = IV3FactoryView(uniV3Factory).getPool(WETH, USDC, 500);
        pcsWethUsdc100 = IV3FactoryView(pcsFactory).getPool(WETH, USDC, 100);
        pcsWethUsdc500 = IV3FactoryView(pcsFactory).getPool(WETH, USDC, 500);
        uniUsdcUsdt0 = IV3FactoryView(uniV3Factory).getPool(USDC, USDT0, 100);
        uniUsdcUsdce = IV3FactoryView(uniV3Factory).getPool(USDC, USDCe, 100);
    }

    function _capSizes(address token, address provider) internal view returns (uint256[] memory sizes) {
        uint256 cap = IERC20(token).balanceOf(provider);
        sizes = new uint256[](5);
        (sizes[0], sizes[1], sizes[2], sizes[3], sizes[4]) = (cap / 100, cap / 20, cap / 5, cap / 2, (cap * 9) / 10);
    }

    // ================================================================== cross-DEX

    /// Balancer V2 flash WETH -> USDC (UniV3, WETH rich) -> WETH (PancakeV3 0.05%)
    function test_crossDex_balancerV2Flash_uniV3_pancakeV3() public {
        _dislocateV3(uniWethUsdc, USDC, WETH, 150); // WETH expensive on UniV3
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniWethUsdc, WETH, USDC, 500);
        h[1] = _hopV3(Venue.PANCAKE_V3, pcsDeployer, pcsWethUsdc500, USDC, WETH, 500);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.CROSS_DEX, _plan(FlashSource.BALANCER_V2, WETH, h), _capSizes(WETH, balV2));
        _log("arb crossDex balancerV2-flash UniV3->PancakeV3 (WETH)", profit, size, gasUsed, 18);
        assertEq(IERC20(USDC).balanceOf(address(ex)), 0, "intermediate USDC left");
    }

    /// Balancer V3 flash WETH (only a fraction of an ETH available) through the same dislocation.
    function test_crossDex_balancerV3Flash_uniV3_pancakeV3() public {
        _dislocateV3(uniWethUsdc, USDC, WETH, 150);
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniWethUsdc, WETH, USDC, 500);
        h[1] = _hopV3(Venue.PANCAKE_V3, pcsDeployer, pcsWethUsdc500, USDC, WETH, 500);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.CROSS_DEX, _plan(FlashSource.BALANCER_V3, WETH, h), _capSizes(WETH, balV3));
        _log("arb crossDex balancerV3-flash UniV3->PancakeV3 (milli-WETH)", profit, size, gasUsed, 15);
    }

    /// Aave flash USDC -> WETH (UniV3, WETH cheap) -> USDC (PancakeV3 0.01%)
    function test_crossDex_aaveFlash_uniV3_pancakeV3() public {
        _dislocateV3(uniWethUsdc, WETH, USDC, 150);
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniWethUsdc, USDC, WETH, 500);
        h[1] = _hopV3(Venue.PANCAKE_V3, pcsDeployer, pcsWethUsdc500, WETH, USDC, 500);
        uint256[] memory sizes = _sizes(1e6, [uint256(1_000), 5_000, 20_000, 50_000, 100_000, 250_000]);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.CROSS_DEX, _plan(FlashSource.AAVE_V3, USDC, h), sizes);
        _log("arb crossDex aave-flash UniV3->PancakeV3 (USDC)", profit, size, gasUsed, 6);
        assertEq(IERC20(WETH).balanceOf(address(ex)), 0, "intermediate WETH left");
    }

    // ================================================================== triangular through Curve

    /// v4 flash USDC -> USDC.e (UniV3) -> USDT0 (Curve 2pool, USDT0 cheap) -> USDC (UniV3)
    function test_triangular_v4Flash_uniV3_curve_uniV3() public {
        _dumpCurve(curve2pool, USDT0, 1, 0, 60_000e6); // skew the (shallow) 2pool further toward USDT0
        Hop[] memory h = new Hop[](3);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniUsdcUsdce, USDC, USDCe, 100);
        h[1] = _hopCurve(curve2pool, USDCe, USDT0, 0, 1);
        h[2] = _hopV3(Venue.UNIV3, uniV3Factory, uniUsdcUsdt0, USDT0, USDC, 100);
        uint256[] memory sizes = _sizes(1e6, [uint256(500), 1_000, 2_500, 5_000, 10_000, 25_000]);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.TRIANGULAR, _plan(FlashSource.UNIV4, USDC, h), sizes);
        _log("arb triangular v4-flash USDC->USDC.e->USDT0(Curve)->USDC", profit, size, gasUsed, 6);

        address[] memory toks = new address[](1);
        address[] memory spenders = new address[](1);
        (toks[0], spenders[0]) = (USDCe, curve2pool);
        _assertClean(toks, spenders);
        assertEq(IERC20(USDCe).balanceOf(address(ex)), 0, "intermediate USDC.e left");
        assertEq(IERC20(USDT0).balanceOf(address(ex)), 0, "intermediate USDT0 left");
    }

    /// 4-hop loop (14 Dec): v4 flash USDC -> WETH (UniV3, WETH cheap) -> USDT0 (UniV3) -> USDC.e (Curve 2pool) -> USDC (UniV3)
    function test_fourHop_v4Flash_uniV3_uniV3_curve_uniV3() public {
        _dislocateV3(uniWethUsdc, WETH, USDC, 150); // WETH cheap on UniV3 WETH/USDC
        address uniWethUsdt0 = IV3FactoryView(uniV3Factory).getPool(WETH, USDT0, 500);
        require(uniWethUsdt0 != address(0), "no WETH/USDT0 0.05% pool");
        Hop[] memory h = new Hop[](4);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniWethUsdc, USDC, WETH, 500);
        h[1] = _hopV3(Venue.UNIV3, uniV3Factory, uniWethUsdt0, WETH, USDT0, 500);
        h[2] = _hopCurve(curve2pool, USDT0, USDCe, 1, 0);
        h[3] = _hopV3(Venue.UNIV3, uniV3Factory, uniUsdcUsdce, USDCe, USDC, 100);
        uint256[] memory sizes = _sizes(1e6, [uint256(500), 1_000, 2_500, 5_000, 10_000, 25_000]);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.TRIANGULAR, _plan(FlashSource.UNIV4, USDC, h), sizes);
        _log("arb 4-hop v4-flash USDC->WETH->USDT0->USDC.e(Curve)->USDC", profit, size, gasUsed, 6);
        assertEq(IERC20(WETH).balanceOf(address(ex)), 0, "intermediate WETH left");
        assertEq(IERC20(USDT0).balanceOf(address(ex)), 0, "intermediate USDT0 left");
        assertEq(IERC20(USDCe).balanceOf(address(ex)), 0, "intermediate USDC.e left");
    }

    // ================================================================== ERC-4626 (Fluid)

    /// USDC -> fUSDC -> USDC -> WETH (UniV3, cheap) -> USDC (PancakeV3)
    function test_erc4626_fluid_inProfitableLoop() public {
        _dislocateV3(uniWethUsdc, WETH, USDC, 150);
        Hop[] memory h = new Hop[](4);
        h[0] = _hop4626(true, fUSDC, USDC, fUSDC);
        h[1] = _hop4626(false, fUSDC, fUSDC, USDC);
        h[2] = _hopV3(Venue.UNIV3, uniV3Factory, uniWethUsdc, USDC, WETH, 500);
        h[3] = _hopV3(Venue.PANCAKE_V3, pcsDeployer, pcsWethUsdc500, WETH, USDC, 500);
        uint256[] memory sizes = _sizes(1e6, [uint256(1_000), 5_000, 20_000, 50_000, 100_000, 250_000]);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.ERC4626, _plan(FlashSource.UNIV4, USDC, h), sizes);
        _log("arb erc4626 v4-flash fUSDC deposit/redeem + UniV3->PancakeV3", profit, size, gasUsed, 6);
        assertEq(IERC20(fUSDC).balanceOf(address(ex)), 0, "vault shares left");
    }

    // ================================================================== rejection

    function test_unprofitableLoop_reverts() public {
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniWethUsdc, USDC, WETH, 500);
        h[1] = _hopV3(Venue.PANCAKE_V3, pcsDeployer, pcsWethUsdc100, WETH, USDC, 100);
        Plan memory p = _plan(FlashSource.AAVE_V3, USDC, h);
        p.flashAmount = 10_000e6;
        vm.prank(operator);
        vm.expectPartialRevert(UnifiedExecutor.RepaymentShortfall.selector);
        ex.execute(Strategy.CROSS_DEX, abi.encode(p));
    }
}
