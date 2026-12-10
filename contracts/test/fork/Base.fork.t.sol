// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ForkFixture} from "./ForkFixture.sol";
import {console2} from "forge-std/console2.sol";
import {UnifiedExecutor} from "../../src/UnifiedExecutor.sol";
import {Strategy, FlashSource, Venue, Hop, Plan, LiquidationParams, PoolKey, PriceCheck} from "../../src/libraries/ExecutorTypes.sol";
import {IBalancerV2Vault, IAavePool} from "../../src/interfaces/IExternal.sol";

interface IV3FactoryView {
    function getPool(address, address, uint24) external view returns (address);
}

interface ISlipFactoryView {
    function getPool(address, address, int24) external view returns (address);
}

interface IAeroFactoryView {
    function getPool(address, address, bool) external view returns (address);
}

interface IV2FactoryView {
    function getPair(address, address) external view returns (address);
}

interface IAaveFull {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referral) external;
    function borrow(address asset, uint256 amount, uint256 rateMode, uint16 referral, address onBehalfOf) external;
    function getUserAccountData(address user)
        external
        view
        returns (uint256 collateralBase, uint256 debtBase, uint256 availableBase, uint256 lt, uint256 ltv, uint256 hf);
}

interface IAaveOracle {
    function getAssetPrice(address asset) external view returns (uint256);
}

/// @notice Base mainnet-fork tests for every flash source, every Base venue type, all four strategies,
///         and the attack surface. Dislocations are induced on the real UniV3 WETH/USDC 0.05% pool.
contract BaseForkTest is ForkFixture {
    address WETH;
    address USDC;
    address CBBTC;
    address steakUSDC;

    address uniV3Factory;
    address pcsDeployer;
    address slipFactory;
    address aeroFactory;
    address uniV2Factory;
    address aavePool;
    address aaveOracle;
    address balV2;
    address pm;

    address uniPool; // UniV3 WETH/USDC 0.05% — the pool we dislocate
    address pcsPool;
    address slipPool;
    address aeroPool;
    address v2Pair;
    address slipWethCbbtc;
    address slipUsdcCbbtc;
    PoolKey ethUsdcV4;

    function setUp() public {
        _setUpFork("base", "BASE_FORK_RPC_URL", "https://mainnet.base.org");

        WETH = _token("WETH");
        USDC = _token("USDC");
        CBBTC = _token("cbBTC");
        steakUSDC = _addr(".protocols.erc4626[3].address");

        uniV3Factory = _addr(".protocols.uniswapV3.factory");
        pcsDeployer = _addr(".protocols.pancakeV3.poolDeployer");
        slipFactory = _addr(".protocols.slipstream.factories[0]");
        aeroFactory = _addr(".protocols.aerodromeV2.poolFactory");
        uniV2Factory = _addr(".protocols.uniswapV2.factory");
        aavePool = _addr(".protocols.aaveV3.pool");
        aaveOracle = _addr(".protocols.aaveV3.oracle");
        balV2 = _addr(".protocols.balancerV2.vault");
        pm = _addr(".protocols.uniswapV4.poolManager");

        uniPool = IV3FactoryView(uniV3Factory).getPool(WETH, USDC, 500);
        pcsPool = IV3FactoryView(_addr(".protocols.pancakeV3.factory")).getPool(WETH, USDC, 500);
        slipPool = ISlipFactoryView(slipFactory).getPool(WETH, USDC, 100);
        aeroPool = IAeroFactoryView(aeroFactory).getPool(WETH, USDC, false);
        v2Pair = IV2FactoryView(uniV2Factory).getPair(WETH, USDC);
        slipWethCbbtc = ISlipFactoryView(slipFactory).getPool(WETH, CBBTC, 100);
        slipUsdcCbbtc = ISlipFactoryView(slipFactory).getPool(USDC, CBBTC, 100);
        ethUsdcV4 = PoolKey(address(0), USDC, 500, 10, address(0));
    }

    /// 1.5% dislocation on the UniV3 WETH/USDC 0.05% pool.
    function _wethCheapOnUni() internal {
        _dislocateV3(uniPool, WETH, USDC, 150);
    }

    function _wethExpensiveOnUni() internal {
        _dislocateV3(uniPool, USDC, WETH, 150);
    }

    function _usdcSizes() internal pure returns (uint256[] memory) {
        return _sizes(1e6, [uint256(5_000), 20_000, 50_000, 100_000, 250_000, 500_000]);
    }

    /// The v4 ETH/USDC 0.05% pool is shallow on Base; size accordingly.
    function _v4UsdcSizes() internal pure returns (uint256[] memory) {
        return _sizes(1e6, [uint256(250), 500, 1_000, 2_000, 3_500, 5_000]);
    }

    function _assertNoWeth() internal view {
        assertEq(IERC20(WETH).balanceOf(address(ex)), 0, "intermediate WETH left");
    }

    // ================================================================== strategy 0: cross-DEX

    /// v4 flash (ERC-20 USDC) -> UniV3 -> Slipstream
    function test_crossDex_v4Flash_uniV3_slipstream() public {
        _wethCheapOnUni();
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, USDC, WETH, 500);
        h[1] = _hopSlipstream(slipFactory, slipPool, WETH, USDC, 100);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.CROSS_DEX, _plan(FlashSource.UNIV4, USDC, h), _usdcSizes());
        _log("crossDex v4-flash UniV3->Slipstream (USDC)", profit, size, gasUsed, 6);
        _assertNoWeth();
    }

    /// Balancer V2 flash -> UniV3 -> PancakeV3 (Balancer V2 holds only ~50k USDC on Base)
    function test_crossDex_balancerV2Flash_uniV3_pancakeV3() public {
        _wethCheapOnUni();
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, USDC, WETH, 500);
        h[1] = _hopV3(Venue.PANCAKE_V3, pcsDeployer, pcsPool, WETH, USDC, 500);
        uint256 cap = IERC20(USDC).balanceOf(balV2);
        uint256[] memory sizes = new uint256[](4);
        (sizes[0], sizes[1], sizes[2], sizes[3]) = (cap / 20, cap / 5, cap / 2, (cap * 9) / 10);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.CROSS_DEX, _plan(FlashSource.BALANCER_V2, USDC, h), sizes);
        _log("crossDex balancerV2-flash UniV3->PancakeV3 (USDC)", profit, size, gasUsed, 6);
        _assertNoWeth();
    }

    /// Balancer V3 flash -> UniV3 -> Aerodrome V2 (volatile)
    function test_crossDex_balancerV3Flash_uniV3_aerodrome() public {
        _wethCheapOnUni();
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, USDC, WETH, 500);
        h[1] = _hopAerodrome(aeroFactory, aeroPool, WETH, USDC, false);
        uint256 cap = IERC20(USDC).balanceOf(_addr(".protocols.balancerV3.vault"));
        uint256[] memory sizes = new uint256[](4);
        (sizes[0], sizes[1], sizes[2], sizes[3]) = (cap / 20, cap / 5, cap / 2, (cap * 9) / 10);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.CROSS_DEX, _plan(FlashSource.BALANCER_V3, USDC, h), sizes);
        _log("crossDex balancerV3-flash UniV3->AerodromeV2 (USDC)", profit, size, gasUsed, 6);
        _assertNoWeth();
    }

    /// Aave V3 flash (5 bps premium) -> UniV3 -> UniV2
    function test_crossDex_aaveFlash_uniV3_uniV2() public {
        _wethCheapOnUni();
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, USDC, WETH, 500);
        h[1] = _hopV2(uniV2Factory, v2Pair, WETH, USDC);
        uint256[] memory sizes = _sizes(1e6, [uint256(1_000), 5_000, 20_000, 50_000, 100_000, 250_000]);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.CROSS_DEX, _plan(FlashSource.AAVE_V3, USDC, h), sizes);
        _log("crossDex aave-flash UniV3->UniV2 (USDC)", profit, size, gasUsed, 6);
        address[] memory toks = new address[](1);
        address[] memory spenders = new address[](1);
        (toks[0], spenders[0]) = (USDC, aavePool);
        _assertClean(toks, spenders);
        _assertNoWeth();
    }

    /// v4 flash USDC -> UniV3 -> v4 native ETH/USDC pool. Exercises take() of the flash, WETH unwrap +
    /// native settle into the v4 hop, and netting the final in-PoolManager USDC against the flash debt.
    function test_crossDex_v4Flash_uniV3_v4NativePool() public {
        _wethCheapOnUni();
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, USDC, WETH, 500);
        h[1] = _hopV4(ethUsdcV4, WETH, USDC);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.CROSS_DEX, _plan(FlashSource.UNIV4, USDC, h), _v4UsdcSizes());
        _log("crossDex v4-flash UniV3->v4(ETH/USDC) (USDC)", profit, size, gasUsed, 6);
        _assertNoWeth();
    }

    /// v4 flash USDC spent directly by a v4 first hop (no take, no transfer), ETH output taken + wrapped.
    function test_crossDex_v4Flash_virtualFirstHop() public {
        _wethExpensiveOnUni();
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV4(ethUsdcV4, USDC, WETH);
        h[1] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, WETH, USDC, 500);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.CROSS_DEX, _plan(FlashSource.UNIV4, USDC, h), _v4UsdcSizes());
        _log("crossDex v4-flash v4(ETH/USDC)->UniV3 (USDC)", profit, size, gasUsed, 6);
        _assertNoWeth();
    }

    /// v4 flash of *native* ETH, wrapped on demand; profit realised in WETH.
    function test_crossDex_v4NativeFlash() public {
        _wethExpensiveOnUni();
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, WETH, USDC, 500);
        h[1] = _hopV4(ethUsdcV4, USDC, WETH);
        Plan memory p = _plan(FlashSource.UNIV4, WETH, h);
        p.flashNative = true;
        uint256[] memory sizes = _sizes(1 ether, [uint256(1), 3, 10, 25, 60, 150]);
        (uint256 profit, uint256 size, uint256 gasUsed) = _executeBest(Strategy.CROSS_DEX, p, sizes);
        _log("crossDex v4-native-ETH-flash UniV3->v4 (WETH)", profit, size, gasUsed, 18);
        assertEq(IERC20(USDC).balanceOf(address(ex)), 0, "intermediate USDC left");
    }

    // ================================================================== strategy 1: triangular

    /// Aave flash USDC -> WETH (UniV3) -> cbBTC (Slipstream) -> USDC (Slipstream)
    function test_triangular_aaveFlash_uniV3_slipstream_slipstream() public {
        _wethCheapOnUni();
        Hop[] memory h = new Hop[](3);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, USDC, WETH, 500);
        h[1] = _hopSlipstream(slipFactory, slipWethCbbtc, WETH, CBBTC, 100);
        h[2] = _hopSlipstream(slipFactory, slipUsdcCbbtc, CBBTC, USDC, 100);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.TRIANGULAR, _plan(FlashSource.AAVE_V3, USDC, h), _usdcSizes());
        _log("triangular aave-flash USDC->WETH->cbBTC->USDC", profit, size, gasUsed, 6);
        _assertNoWeth();
        assertEq(IERC20(CBBTC).balanceOf(address(ex)), 0, "intermediate cbBTC left");
    }

    // ================================================================== strategy 3: ERC-4626

    /// USDC -> steakUSDC (deposit) -> USDC (redeem) -> WETH (UniV3) -> USDC (Slipstream)
    function test_erc4626_depositRedeemLegs_inProfitableLoop() public {
        _wethCheapOnUni();
        Hop[] memory h = new Hop[](4);
        h[0] = _hop4626(true, steakUSDC, USDC, steakUSDC);
        h[1] = _hop4626(false, steakUSDC, steakUSDC, USDC);
        h[2] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, USDC, WETH, 500);
        h[3] = _hopSlipstream(slipFactory, slipPool, WETH, USDC, 100);
        (uint256 profit, uint256 size, uint256 gasUsed) =
            _executeBest(Strategy.ERC4626, _plan(FlashSource.UNIV4, USDC, h), _usdcSizes());
        _log("erc4626 v4-flash steakUSDC deposit/redeem + UniV3->Slipstream", profit, size, gasUsed, 6);
        assertEq(IERC20(steakUSDC).balanceOf(address(ex)), 0, "vault shares left");
        address[] memory toks = new address[](1);
        address[] memory spenders = new address[](1);
        (toks[0], spenders[0]) = (USDC, steakUSDC);
        _assertClean(toks, spenders);
    }

    /// A pure deposit/redeem round trip only loses rounding: must revert on the profit check.
    function test_erc4626_roundTripIsUnprofitable() public {
        Hop[] memory h = new Hop[](2);
        h[0] = _hop4626(true, steakUSDC, USDC, steakUSDC);
        h[1] = _hop4626(false, steakUSDC, steakUSDC, USDC);
        Plan memory p = _plan(FlashSource.UNIV4, USDC, h);
        p.flashAmount = 100_000e6;
        // Empty executor: the rounding loss makes the flash unrepayable.
        vm.prank(operator);
        vm.expectPartialRevert(UnifiedExecutor.RepaymentShortfall.selector);
        ex.execute(Strategy.ERC4626, abi.encode(p));
        // Funded executor: repayment succeeds, the profit assertion catches the loss.
        deal(USDC, address(ex), 1_000e6);
        vm.prank(operator);
        vm.expectPartialRevert(UnifiedExecutor.InsufficientProfit.selector);
        ex.execute(Strategy.ERC4626, abi.encode(p));
    }

    // ================================================================== strategy 2: liquidation

    function test_liquidation_v4Flash_aaveV3_wethCollateral() public {
        address user = makeAddr("borrower");
        deal(WETH, user, 20 ether);
        vm.startPrank(user);
        IERC20(WETH).approve(aavePool, 20 ether);
        IAaveFull(aavePool).supply(WETH, 20 ether, user, 0);
        (,, uint256 availableBase,,,) = IAaveFull(aavePool).getUserAccountData(user);
        uint256 borrowAmt = (availableBase * 99) / 100 / 100; // 8-dec USD base -> 6-dec USDC
        IAaveFull(aavePool).borrow(USDC, borrowAmt, 2, 0, user);
        vm.stopPrank();

        // Oracle update: WETH -15% => HF < 1. (The Phase 5 Sentry watches for exactly this.)
        uint256 price = IAaveOracle(aaveOracle).getAssetPrice(WETH);
        vm.mockCall(
            aaveOracle, abi.encodeWithSelector(IAaveOracle.getAssetPrice.selector, WETH), abi.encode((price * 85) / 100)
        );
        (,,,,, uint256 hfBefore) = IAaveFull(aavePool).getUserAccountData(user);
        assertLt(hfBefore, 1e18, "position should be liquidatable");

        uint256 debtToCover = borrowAmt / 2;
        Hop[] memory h = new Hop[](1);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, WETH, USDC, 500);
        Plan memory p = _plan(FlashSource.UNIV4, USDC, h);
        p.flashAmount = debtToCover;
        p.extra = abi.encode(LiquidationParams(WETH, USDC, user, debtToCover));

        (uint256 profit, uint256 gasUsed) = _execute(Strategy.LIQUIDATION, p);
        _log("liquidation v4-flash Aave WETH/USDC -> UniV3", profit, debtToCover, gasUsed, 6);

        (,,,,, uint256 hfAfter) = IAaveFull(aavePool).getUserAccountData(user);
        assertGt(hfAfter, hfBefore, "liquidation did not improve HF");
        _assertNoWeth();
        address[] memory toks = new address[](1);
        address[] memory spenders = new address[](1);
        (toks[0], spenders[0]) = (USDC, aavePool);
        _assertClean(toks, spenders);
    }

    // ================================================================== rejection paths

    function test_unprofitableLoop_reverts() public {
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, USDC, WETH, 500);
        h[1] = _hopSlipstream(slipFactory, slipPool, WETH, USDC, 100);
        uint8[4] memory sources = [FlashSource.UNIV4, FlashSource.BALANCER_V2, FlashSource.BALANCER_V3, FlashSource.AAVE_V3];
        for (uint256 i; i < sources.length; ++i) {
            Plan memory p = _plan(sources[i], USDC, h);
            p.flashAmount = 500e6; // fits every provider on Base
            vm.prank(operator);
            vm.expectPartialRevert(UnifiedExecutor.RepaymentShortfall.selector);
            ex.execute(Strategy.CROSS_DEX, abi.encode(p));
        }
        deal(USDC, address(ex), 1_000e6);
        Plan memory funded = _plan(FlashSource.UNIV4, USDC, h);
        funded.flashAmount = 500e6;
        vm.prank(operator);
        vm.expectPartialRevert(UnifiedExecutor.InsufficientProfit.selector);
        ex.execute(Strategy.CROSS_DEX, abi.encode(funded));
    }

    function test_rejectsCounterfeitPool() public {
        address fake = address(new FakePool());
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, fake, USDC, WETH, 500);
        h[1] = _hopSlipstream(slipFactory, slipPool, WETH, USDC, 100);
        Plan memory p = _plan(FlashSource.UNIV4, USDC, h);
        p.flashAmount = 1_000e6;
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.PoolMismatch.selector, uniPool, fake));
        ex.execute(Strategy.CROSS_DEX, abi.encode(p));
    }

    function test_rejectsVenueKindMismatch() public {
        // A real Uniswap pool presented as a Pancake hop: the Pancake deployer derives a different address.
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.PANCAKE_V3, pcsDeployer, uniPool, USDC, WETH, 500);
        h[1] = _hopSlipstream(slipFactory, slipPool, WETH, USDC, 100);
        Plan memory p = _plan(FlashSource.UNIV4, USDC, h);
        p.flashAmount = 1_000e6;
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.PoolMismatch.selector, pcsPool, uniPool));
        ex.execute(Strategy.CROSS_DEX, abi.encode(p));

        h[0] = _hopV3(Venue.UNIV3, pcsDeployer, uniPool, USDC, WETH, 500); // right venue, wrong key
        p.hops = h;
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.VenueNotAllowed.selector, pcsDeployer));
        ex.execute(Strategy.CROSS_DEX, abi.encode(p));
    }

    function test_attacker_cannotTriggerBalancerFlashCallback() public {
        deal(USDC, address(ex), 1_000e6); // executor holds funds an attacker would like to move
        address[] memory toks = new address[](1);
        uint256[] memory amts = new uint256[](1);
        (toks[0], amts[0]) = (USDC, 100e6);
        vm.prank(attacker);
        vm.expectRevert();
        IBalancerV2Vault(balV2).flashLoan(address(ex), toks, amts, "");
        assertEq(IERC20(USDC).balanceOf(address(ex)), 1_000e6);
    }

    function test_attacker_cannotTriggerAaveFlashCallback() public {
        deal(USDC, address(ex), 1_000e6);
        vm.prank(attacker);
        vm.expectRevert();
        IAavePool(aavePool).flashLoanSimple(address(ex), USDC, 100e6, "", 0);
        assertEq(IERC20(USDC).balanceOf(address(ex)), 1_000e6);
    }

    // ================================================================== losing the race

    /// A rival lands the same arbitrage first. Compare what our beaten tx burns with and without
    /// the pre-swap price check (the field-notes "GapGone" early exit).
    function test_raceLost_priceCheckCutsWastedGas() public {
        _wethCheapOnUni();
        Hop[] memory h = new Hop[](2);
        h[0] = _hopV3(Venue.UNIV3, uniV3Factory, uniPool, USDC, WETH, 500);
        h[1] = _hopSlipstream(slipFactory, slipPool, WETH, USDC, 100);
        Plan memory p = _plan(FlashSource.UNIV4, USDC, h);
        p.flashAmount = 20_000e6;

        (bool ok, bytes memory ret) = uniPool.staticcall(abi.encodeWithSignature("slot0()"));
        require(ok);
        uint160 q = uint160(abi.decode(ret, (uint256)));
        Plan memory checked = _plan(FlashSource.UNIV4, USDC, h);
        checked.flashAmount = 20_000e6;
        checked.checks = new PriceCheck[](1);
        checked.checks[0] = PriceCheck(uniPool, q - q / 100_000, q + q / 100_000); // ±0.1 bp band

        // Rival closes the gap.
        _dislocateV3(uniPool, USDC, WETH, 150);

        uint256 snap = vm.snapshotState();
        vm.prank(operator);
        uint256 g = gasleft();
        try ex.execute(Strategy.CROSS_DEX, abi.encode(p)) {
            fail();
        } catch {}
        uint256 noCheck = g - gasleft();
        vm.revertToState(snap);

        vm.prank(operator);
        g = gasleft();
        try ex.execute(Strategy.CROSS_DEX, abi.encode(checked)) {
            fail();
        } catch (bytes memory err) {
            assertEq(bytes4(err), UnifiedExecutor.GapGone.selector);
        }
        uint256 withCheck = g - gasleft();

        console2.log("beaten tx gas, no price check  :", noCheck);
        console2.log("beaten tx gas, with price check:", withCheck);
        assertLt(withCheck * 5, noCheck, "price check should cut a lost race's gas by > 80%");
    }

    function test_owner_canRescueFunds() public {
        deal(USDC, address(ex), 1_000e6);
        address cold = makeAddr("coldWallet");
        ex.withdraw(USDC, cold, 1_000e6);
        assertEq(IERC20(USDC).balanceOf(cold), 1_000e6);
        assertEq(IERC20(USDC).balanceOf(address(ex)), 0);
    }
}

/// @dev Looks like a V3 pool and would "swap" by asking the executor for funds in the callback.
contract FakePool {
    function swap(address recipient, bool, int256 amountSpecified, uint160, bytes calldata)
        external
        returns (int256, int256)
    {
        (bool ok,) = recipient.call(
            abi.encodeWithSignature("uniswapV3SwapCallback(int256,int256,bytes)", amountSpecified, int256(0), "")
        );
        require(ok, "callback refused");
        return (amountSpecified, 0);
    }
}
