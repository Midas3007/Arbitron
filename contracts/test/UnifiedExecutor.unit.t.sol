// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {UnifiedExecutor} from "../src/UnifiedExecutor.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Strategy, FlashSource, Venue, Hop, Plan, LiquidationParams, PoolKey, PriceCheck} from "../src/libraries/ExecutorTypes.sol";
import {IUnlockCallback} from "../src/interfaces/IExternal.sol";

/// @dev Stand-in PoolManager: unlock() calls straight back, like the real one.
contract MockPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory) {
        return IUnlockCallback(msg.sender).unlockCallback(data);
    }
}

/// @notice Fork-free tests: access control, callback gating, plan validation, admin.
///         Everything here reverts before any external protocol is touched.
contract UnifiedExecutorUnitTest is Test {
    UnifiedExecutor ex;
    address operator = makeAddr("operator");
    address attacker = makeAddr("attacker");
    address weth = makeAddr("weth");
    address pm = makeAddr("poolManager");
    address balV2 = makeAddr("balancerV2");
    address balV3 = makeAddr("balancerV3");
    address aave = makeAddr("aave");
    address A = makeAddr("tokenA");
    address B = makeAddr("tokenB");
    address C = makeAddr("tokenC");
    address bad = makeAddr("notAllowlisted");

    function setUp() public {
        ex = new UnifiedExecutor(address(this), weth, pm, balV2, balV3, aave, address(0));
        ex.setOperator(operator, true);
        address[] memory toks = new address[](4);
        (toks[0], toks[1], toks[2], toks[3]) = (A, B, C, weth);
        ex.setTokens(toks, true);

        vm.etch(pm, address(new MockPoolManager()).code);
        for (uint256 i; i < toks.length; ++i) {
            vm.mockCall(toks[i], abi.encodeWithSelector(IERC20.balanceOf.selector), abi.encode(uint256(0)));
        }
    }

    // ------------------------------------------------------------------ helpers

    function _hop(uint8 venue, address tin, address tout) internal pure returns (Hop memory h) {
        h.venue = venue;
        h.tokenIn = tin;
        h.tokenOut = tout;
        h.data = abi.encode(uint24(500));
    }

    function _plan(uint8 src, address token, Hop[] memory hops) internal view returns (Plan memory p) {
        p.flashSource = src;
        p.flashToken = token;
        p.flashAmount = 1e18;
        p.minProfit = 1;
        p.deadline = uint64(block.timestamp + 60);
        p.hops = hops;
    }

    function _loop2() internal view returns (Hop[] memory hops) {
        hops = new Hop[](2);
        hops[0] = _hop(Venue.UNIV3, A, B);
        hops[1] = _hop(Venue.UNIV3, B, A);
    }

    function _exec(uint8 sid, Plan memory p) internal {
        vm.prank(operator);
        ex.execute(sid, abi.encode(p));
    }

    function _expectExec(uint8 sid, Plan memory p, bytes memory err) internal {
        vm.expectRevert(err);
        _exec(sid, p);
    }

    // ------------------------------------------------------------------ access control

    function test_execute_onlyOperator() public {
        Plan memory p = _plan(FlashSource.UNIV4, A, _loop2());
        vm.prank(attacker);
        vm.expectRevert(UnifiedExecutor.NotOperator.selector);
        ex.execute(Strategy.CROSS_DEX, abi.encode(p));
    }

    function test_admin_onlyOwner() public {
        address[] memory list = new address[](1);
        list[0] = bad;
        vm.startPrank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        ex.setOperator(attacker, true);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        ex.setTokens(list, true);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        ex.setDirectPools(list, true);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        ex.setV4Hooks(list, true);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        ex.setVenue(bad, Venue.UNIV3, 0, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        ex.withdraw(A, attacker, 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        ex.withdrawNative(payable(attacker), 1);
        vm.stopPrank();
    }

    function test_ownership_isTwoStep() public {
        address newOwner = makeAddr("cold");
        ex.transferOwnership(newOwner);
        assertEq(ex.owner(), address(this));
        vm.prank(newOwner);
        ex.acceptOwnership();
        assertEq(ex.owner(), newOwner);
    }

    function test_handOverFromDeployer_oneStepOnce() public {
        address cold = makeAddr("cold");
        // Not to zero or to itself.
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        ex.handOverFromDeployer(address(0));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(this)));
        ex.handOverFromDeployer(address(this));
        // A stranger can't.
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        ex.handOverFromDeployer(attacker);
        // Pending two-step offers are cleared by the handover.
        ex.transferOwnership(attacker);
        ex.handOverFromDeployer(cold);
        assertEq(ex.owner(), cold);
        assertEq(ex.pendingOwner(), address(0));
        // The new owner (not the deployer) can't use it: later transfers are two-step only.
        vm.prank(cold);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, cold));
        ex.handOverFromDeployer(attacker);
        // The old deployer has no rights left.
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        ex.handOverFromDeployer(attacker);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        ex.acceptOwnership();
    }

    function test_setVenue_rejectsInvalidKindOrFee() public {
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.UnknownVenue.selector, Venue.UNIV4));
        ex.setVenue(bad, Venue.UNIV4, 0, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.UnknownVenue.selector, Venue.UNIV2));
        ex.setVenue(bad, Venue.UNIV2, 10_000, bytes32(0));
    }

    function test_pause_operatorCanPauseButNotUnpause() public {
        vm.prank(operator);
        ex.setPaused(true);
        assertTrue(ex.paused());

        vm.prank(operator);
        vm.expectRevert(UnifiedExecutor.NotOperator.selector);
        ex.setPaused(false);

        vm.prank(attacker);
        vm.expectRevert(UnifiedExecutor.NotOperator.selector);
        ex.setPaused(true);

        _expectExec(Strategy.CROSS_DEX, _plan(FlashSource.UNIV4, A, _loop2()), abi.encodeWithSelector(UnifiedExecutor.IsPaused.selector));

        ex.setPaused(false);
        assertFalse(ex.paused());
    }

    function test_receive_onlyFromWethOrPoolManager() public {
        vm.deal(attacker, 1 ether);
        vm.prank(attacker);
        (bool ok,) = address(ex).call{value: 1}("");
        assertFalse(ok);

        vm.deal(weth, 1 ether);
        vm.prank(weth);
        (ok,) = address(ex).call{value: 1}("");
        assertTrue(ok);
    }

    // ------------------------------------------------------------------ callback gating

    function test_callbacks_rejectUnsolicitedCalls() public {
        bytes memory data = abi.encode(uint8(0));
        address[] memory toks = new address[](1);
        uint256[] memory amts = new uint256[](1);

        // Even from the "right" contract address, outside execute() every callback must fail.
        vm.startPrank(pm);
        vm.expectRevert(UnifiedExecutor.UnauthorizedCallback.selector);
        ex.unlockCallback(data);
        vm.stopPrank();

        vm.startPrank(balV2);
        vm.expectRevert(UnifiedExecutor.UnauthorizedCallback.selector);
        ex.receiveFlashLoan(toks, amts, amts, data);
        vm.stopPrank();

        vm.startPrank(balV3);
        vm.expectRevert(UnifiedExecutor.UnauthorizedCallback.selector);
        ex.balancerV3Callback(data);
        vm.stopPrank();

        vm.startPrank(aave);
        vm.expectRevert(UnifiedExecutor.UnauthorizedCallback.selector);
        ex.executeOperation(A, 1, 0, address(ex), data);
        vm.stopPrank();

        vm.startPrank(attacker);
        vm.expectRevert(UnifiedExecutor.UnauthorizedCallback.selector);
        ex.uniswapV3SwapCallback(1, 0, "");
        vm.expectRevert(UnifiedExecutor.UnauthorizedCallback.selector);
        ex.pancakeV3SwapCallback(1, 0, "");
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ plan validation

    function test_validate_commonGuards() public {
        Plan memory p = _plan(FlashSource.UNIV4, A, _loop2());

        p.minProfit = 0;
        _expectExec(0, p, abi.encodeWithSelector(UnifiedExecutor.ZeroMinProfit.selector));
        p.minProfit = 1;

        p.deadline = uint64(block.timestamp - 1);
        _expectExec(0, p, abi.encodeWithSelector(UnifiedExecutor.Expired.selector));
        p.deadline = uint64(block.timestamp + 60);

        p.flashAmount = 0;
        _expectExec(0, p, abi.encodeWithSelector(UnifiedExecutor.ZeroAmount.selector));
        p.flashAmount = 1e18;

        p.flashToken = bad;
        _expectExec(0, p, abi.encodeWithSelector(UnifiedExecutor.TokenNotAllowed.selector, bad));
        p.flashToken = A;

        p.flashSource = 6; // first unused id (5 is MORPHO)
        _expectExec(0, p, abi.encodeWithSelector(UnifiedExecutor.BadFlashSource.selector));
    }

    function test_validate_routeMustChainAndClose() public {
        Hop[] memory hops = _loop2();
        hops[1].tokenIn = C; // A->B then C->A: broken chain
        _expectExec(0, _plan(FlashSource.UNIV4, A, hops), abi.encodeWithSelector(UnifiedExecutor.BrokenRoute.selector));

        hops = _loop2();
        hops[1].tokenOut = C; // does not return to the flash token
        _expectExec(0, _plan(FlashSource.UNIV4, A, hops), abi.encodeWithSelector(UnifiedExecutor.BrokenRoute.selector));

        _expectExec(0, _plan(FlashSource.UNIV4, A, new Hop[](0)), abi.encodeWithSelector(UnifiedExecutor.BadHopCount.selector));
        _expectExec(0, _plan(FlashSource.UNIV4, A, new Hop[](7)), abi.encodeWithSelector(UnifiedExecutor.BadHopCount.selector));
    }

    function test_validate_strategyShapes() public {
        // CROSS_DEX needs exactly two hops.
        Hop[] memory three = new Hop[](3);
        three[0] = _hop(Venue.UNIV3, A, B);
        three[1] = _hop(Venue.UNIV3, B, C);
        three[2] = _hop(Venue.UNIV3, C, A);
        _expectExec(Strategy.CROSS_DEX, _plan(FlashSource.UNIV4, A, three), abi.encodeWithSelector(UnifiedExecutor.BadStrategy.selector));

        // TRIANGULAR needs three distinct assets.
        Hop[] memory degenerate = new Hop[](3);
        degenerate[0] = _hop(Venue.UNIV3, A, B);
        degenerate[1] = _hop(Venue.UNIV3, B, A);
        degenerate[2] = _hop(Venue.UNIV3, A, A);
        _expectExec(Strategy.TRIANGULAR, _plan(FlashSource.UNIV4, A, degenerate), abi.encodeWithSelector(UnifiedExecutor.BadStrategy.selector));

        // TRIANGULAR: four distinct assets is fine; a repeated asset in a 4-hop loop is not; 5 hops is too many.
        address D = makeAddr("tokenD");
        Hop[] memory four = new Hop[](4);
        four[0] = _hop(Venue.UNIV3, A, B);
        four[1] = _hop(Venue.UNIV3, B, C);
        four[2] = _hop(Venue.UNIV3, C, D);
        four[3] = _hop(Venue.UNIV3, D, A);
        Plan memory ok4 = _plan(FlashSource.UNIV4, A, four);
        vm.prank(operator);
        try ex.execute(Strategy.TRIANGULAR, abi.encode(ok4)) {} catch (bytes memory err) {
            assertTrue(keccak256(err) != keccak256(abi.encodeWithSelector(UnifiedExecutor.BadStrategy.selector)), "4-hop rejected by shape");
        }
        Hop[] memory rep = new Hop[](4);
        rep[0] = _hop(Venue.UNIV3, A, B);
        rep[1] = _hop(Venue.UNIV3, B, C);
        rep[2] = _hop(Venue.UNIV3, C, B);
        rep[3] = _hop(Venue.UNIV3, B, A);
        _expectExec(Strategy.TRIANGULAR, _plan(FlashSource.UNIV4, A, rep), abi.encodeWithSelector(UnifiedExecutor.BadStrategy.selector));
        Hop[] memory five = new Hop[](5);
        five[0] = _hop(Venue.UNIV3, A, B);
        five[1] = _hop(Venue.UNIV3, B, C);
        five[2] = _hop(Venue.UNIV3, C, D);
        five[3] = _hop(Venue.UNIV3, D, makeAddr("tokenE"));
        five[4] = _hop(Venue.UNIV3, makeAddr("tokenE"), A);
        _expectExec(Strategy.TRIANGULAR, _plan(FlashSource.UNIV4, A, five), abi.encodeWithSelector(UnifiedExecutor.BadStrategy.selector));

        // ERC4626 needs a vault leg.
        _expectExec(Strategy.ERC4626, _plan(FlashSource.UNIV4, A, _loop2()), abi.encodeWithSelector(UnifiedExecutor.BadStrategy.selector));

        // Unknown strategy id.
        _expectExec(9, _plan(FlashSource.UNIV4, A, _loop2()), abi.encodeWithSelector(UnifiedExecutor.BadStrategy.selector));
    }

    function test_validate_liquidationShape() public {
        Hop[] memory hops = new Hop[](1);
        hops[0] = _hop(Venue.UNIV3, B, A); // collateral B -> debt A
        Plan memory p = _plan(FlashSource.UNIV4, A, hops);

        p.extra = abi.encode(LiquidationParams(B, C, attacker, 1e18)); // debt != flash token
        _expectExec(Strategy.LIQUIDATION, p, abi.encodeWithSelector(UnifiedExecutor.BadStrategy.selector));

        p.extra = abi.encode(LiquidationParams(bad, A, attacker, 1e18)); // collateral not allowlisted
        _expectExec(Strategy.LIQUIDATION, p, abi.encodeWithSelector(UnifiedExecutor.TokenNotAllowed.selector, bad));

        p.extra = abi.encode(LiquidationParams(C, A, attacker, 1e18)); // first hop must sell collateral
        _expectExec(Strategy.LIQUIDATION, p, abi.encodeWithSelector(UnifiedExecutor.BadStrategy.selector));

        p.extra = abi.encode(LiquidationParams(B, A, attacker, 0));
        _expectExec(Strategy.LIQUIDATION, p, abi.encodeWithSelector(UnifiedExecutor.BadStrategy.selector));
    }

    function test_validate_flashSourceRules() public {
        // flashNative only with the v4 source and the wrapped native token.
        Plan memory p = _plan(FlashSource.BALANCER_V2, A, _loop2());
        p.flashNative = true;
        _expectExec(0, p, abi.encodeWithSelector(UnifiedExecutor.BadFlashSource.selector));

        // Balancer V2 vault is nonReentrant: no Balancer V2 swap inside its own flash loan.
        Hop[] memory hops = _loop2();
        hops[1].venue = Venue.BALANCER_V2;
        _expectExec(0, _plan(FlashSource.BALANCER_V2, A, hops), abi.encodeWithSelector(UnifiedExecutor.FlashVenueConflict.selector));
    }

    function test_validate_unconfiguredProviders() public {
        UnifiedExecutor bare = new UnifiedExecutor(address(this), weth, address(0), address(0), address(0), address(0), address(0));
        bare.setOperator(operator, true);
        address[] memory toks = new address[](2);
        (toks[0], toks[1]) = (A, B);
        bare.setTokens(toks, true);

        uint8[5] memory sources = [FlashSource.UNIV4, FlashSource.BALANCER_V2, FlashSource.BALANCER_V3, FlashSource.AAVE_V3, FlashSource.MORPHO];
        for (uint256 i; i < sources.length; ++i) {
            vm.prank(operator);
            vm.expectRevert(UnifiedExecutor.NotConfigured.selector);
            bare.execute(0, abi.encode(_plan(sources[i], A, _loop2())));
        }
        // A v4 hop without a PoolManager.
        Hop[] memory hops = _loop2();
        hops[0].venue = Venue.UNIV4;
        hops[0].data = abi.encode(PoolKey(A, B, 500, 10, address(0)), bytes(""));
        vm.prank(operator);
        vm.expectRevert(UnifiedExecutor.NotConfigured.selector);
        bare.execute(0, abi.encode(_plan(FlashSource.NONE, A, hops)));
    }

    function test_hop_rejectsUnknownVenueAndUnallowlistedFactory() public {
        // Self-funded (NONE) so execution reaches the hop dispatcher without a flash provider.
        Hop[] memory hops = _loop2();
        hops[0].venue = 42;
        _expectExec(0, _plan(FlashSource.NONE, A, hops), abi.encodeWithSelector(UnifiedExecutor.UnknownVenue.selector, 42));

        hops = _loop2();
        hops[0].venueKey = bad; // factory not in the venue allowlist
        _expectExec(0, _plan(FlashSource.NONE, A, hops), abi.encodeWithSelector(UnifiedExecutor.VenueNotAllowed.selector, bad));

        hops = _loop2();
        hops[0].venue = Venue.CURVE;
        hops[0].pool = bad; // pool not allowlisted
        _expectExec(0, _plan(FlashSource.NONE, A, hops), abi.encodeWithSelector(UnifiedExecutor.VenueNotAllowed.selector, bad));
    }

    function test_hop_rejectsNonAllowlistedIntermediateToken() public {
        Hop[] memory hops = _loop2();
        hops[0].tokenOut = bad;
        hops[1].tokenIn = bad;
        _expectExec(0, _plan(FlashSource.NONE, A, hops), abi.encodeWithSelector(UnifiedExecutor.TokenNotAllowed.selector, bad));
    }

    function test_hop_rejectsUnallowlistedV4Hook() public {
        address hook = makeAddr("hook");
        Hop[] memory hops = _loop2();
        hops[0].venue = Venue.UNIV4;
        hops[0].data = abi.encode(PoolKey(A, B, 500, 10, hook), bytes(""));
        _expectExec(0, _plan(FlashSource.NONE, A, hops), abi.encodeWithSelector(UnifiedExecutor.HookNotAllowed.selector, hook));
    }
}

// ======================================================================== V3 hop with mock pools

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amt) external {
        balanceOf[to] += amt;
    }

    function transfer(address to, uint256 amt) external returns (bool) {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        return true;
    }

    function approve(address s, uint256 amt) external returns (bool) {
        allowance[msg.sender][s] = amt;
        return true;
    }
}

/// @dev V3-shaped pool whose behaviour is configurable: how much of the input it charges in the
///      callback (partial fill / overcharge) and how much output it pays.
contract MockV3Pool {
    uint256 public chargeBps = 10_000;
    uint256 public outMultiplierBps = 10_100; // pays 1% more than it takes

    function configure(uint256 chargeBps_, uint256 outMultiplierBps_) external {
        (chargeBps, outMultiplierBps) = (chargeBps_, outMultiplierBps_);
    }

    // Token addresses are set after deployment so constructor args don't alter the init code hash.
    address public tokenIn0;
    address public tokenIn1;

    function setTokens(address t0, address t1) external {
        (tokenIn0, tokenIn1) = (t0, t1);
    }

    uint160 public sqrtP = 79228162514264337593543950336; // 1.0 in Q96

    function setSqrtPrice(uint160 p) external {
        sqrtP = p;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtP, 0, 0, 0, 0, 0, true);
    }

    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160, bytes calldata)
        external
        returns (int256 a0, int256 a1)
    {
        uint256 amtIn = uint256(amountSpecified);
        int256 charged = int256((amtIn * chargeBps) / 10_000);
        int256 out = int256((amtIn * outMultiplierBps) / 10_000);
        (a0, a1) = zeroForOne ? (charged, -out) : (-out, charged);
        MockToken(zeroForOne ? tokenIn1 : tokenIn0).transfer(recipient, uint256(out));
        UnifiedExecutor(payable(msg.sender)).uniswapV3SwapCallback(a0, a1, "");
    }
}

contract MockV3Deployer {
    function deploy(bytes32 salt) external returns (address pool) {
        pool = address(new MockV3Pool{salt: salt}());
    }
}

contract UnifiedExecutorV3HopTest is Test {
    UnifiedExecutor ex;
    MockV3Deployer deployer;
    MockToken t0;
    MockToken t1;
    MockV3Pool pool;
    address operator = makeAddr("operator");

    function setUp() public {
        ex = new UnifiedExecutor(address(this), address(0), address(0), address(0), address(0), address(0), address(0));
        ex.setOperator(operator, true);
        deployer = new MockV3Deployer();
        MockToken a = new MockToken();
        MockToken b = new MockToken();
        (t0, t1) = address(a) < address(b) ? (a, b) : (b, a);
        address[] memory toks = new address[](2);
        (toks[0], toks[1]) = (address(t0), address(t1));
        ex.setTokens(toks, true);

        // Register the mock deployer as a UNIV3-kind venue with the mock's real init code hash, so the
        // executor's CREATE2 authentication accepts exactly the pool deployed below.
        ex.setVenue(address(deployer), Venue.UNIV3, 0, keccak256(type(MockV3Pool).creationCode));
        pool = MockV3Pool(deployer.deploy(keccak256(abi.encode(address(t0), address(t1), uint24(500)))));
        pool.setTokens(address(t0), address(t1));
        t0.mint(address(pool), 1e30);
        t1.mint(address(pool), 1e30);
        t0.mint(address(ex), 1_000e18); // self-funded (FlashSource.NONE)
    }

    function _plan() internal view returns (Plan memory p) {
        Hop[] memory hops = new Hop[](2);
        hops[0] = Hop(Venue.UNIV3, address(deployer), address(pool), address(t0), address(t1), 0, abi.encode(uint24(500)));
        hops[1] = Hop(Venue.UNIV3, address(deployer), address(pool), address(t1), address(t0), 0, abi.encode(uint24(500)));
        p.flashSource = FlashSource.NONE;
        p.flashToken = address(t0);
        p.flashAmount = 100e18;
        p.minProfit = 1;
        p.deadline = uint64(block.timestamp + 60);
        p.hops = hops;
    }

    function test_v3Hop_create2AuthenticatedPool_profitableLoop() public {
        vm.prank(operator);
        uint256 profit = ex.execute(Strategy.CROSS_DEX, abi.encode(_plan()));
        // 100 -> 101 -> 102.01
        assertEq(profit, 2.01e18);
        assertEq(t1.balanceOf(address(ex)), 0);
        // Zero float: profit went to the owner in the same tx; the executor keeps only its start balance.
        assertEq(t0.balanceOf(address(this)), 2.01e18);
        assertEq(t0.balanceOf(address(ex)), 1_000e18);
    }

    function _check(uint160 lo, uint160 hi) internal view returns (Plan memory p) {
        p = _plan();
        p.checks = new PriceCheck[](1);
        p.checks[0] = PriceCheck(address(pool), lo, hi);
    }

    function test_priceCheck_passesInsideBand() public {
        uint160 q = pool.sqrtP();
        vm.prank(operator);
        assertEq(ex.execute(Strategy.CROSS_DEX, abi.encode(_check(q - 1, q + 1))), 2.01e18);
    }

    function test_priceCheck_gapGoneRevertsEarlyAndCheaply() public {
        uint160 q = pool.sqrtP();
        pool.setSqrtPrice(q + 1_000); // a rival moved the pool after our simulation
        bytes memory payload = abi.encode(_check(q - 1, q + 1));
        vm.prank(operator);
        uint256 g = gasleft();
        try ex.execute(Strategy.CROSS_DEX, payload) {
            fail();
        } catch (bytes memory err) {
            assertEq(err, abi.encodeWithSelector(UnifiedExecutor.GapGone.selector, address(pool), uint256(q + 1_000), uint256(q - 1), uint256(q + 1)));
        }
        uint256 used = g - gasleft();
        emit log_named_uint("gas used by a GapGone revert (excl. 21k base + calldata)", used);
        assertLt(used, 30_000);
    }

    function test_priceCheck_missingPoolTreatedAsGone() public {
        Plan memory p = _plan();
        p.checks = new PriceCheck[](1);
        p.checks[0] = PriceCheck(makeAddr("nopool"), 1, type(uint160).max);
        vm.prank(operator);
        vm.expectRevert();
        ex.execute(Strategy.CROSS_DEX, abi.encode(p));
    }

    function test_priceCheck_atMostFour() public {
        Plan memory p = _plan();
        p.checks = new PriceCheck[](5);
        vm.prank(operator);
        vm.expectRevert(UnifiedExecutor.TooManyChecks.selector);
        ex.execute(Strategy.CROSS_DEX, abi.encode(p));
    }

    function test_v3Hop_partialFillReverts() public {
        pool.configure(5_000, 10_100); // takes only half the input
        vm.prank(operator);
        vm.expectRevert(UnifiedExecutor.PartialFill.selector);
        ex.execute(Strategy.CROSS_DEX, abi.encode(_plan()));
    }

    function test_v3Hop_overchargingCallbackReverts() public {
        pool.configure(15_000, 10_100); // asks for 150% of the input in the callback
        vm.prank(operator);
        vm.expectRevert(UnifiedExecutor.ExcessivePayment.selector);
        ex.execute(Strategy.CROSS_DEX, abi.encode(_plan()));
    }

    function test_v3Hop_minProfitEnforced() public {
        Plan memory p = _plan();
        p.minProfit = 3e18; // loop only makes 2.01
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.InsufficientProfit.selector, 1_000e18, 1_002.01e18, 3e18));
        ex.execute(Strategy.CROSS_DEX, abi.encode(p));
    }
}

/// @dev Wrapped-native stand-in: withdraw() burns tokens and pays out ETH it was dealt.
contract MockWETH is MockToken {
    function deposit() external payable {
        this.mintTo(msg.sender, msg.value);
    }

    function mintTo(address to, uint256 amt) external {
        require(msg.sender == address(this), "only self");
        balanceOf[to] += amt;
    }

    function withdraw(uint256 amt) external {
        this.burnFrom(msg.sender, amt);
        (bool ok,) = msg.sender.call{value: amt}("");
        require(ok, "eth send");
    }

    function burnFrom(address from, uint256 amt) external {
        require(msg.sender == address(this), "only self");
        balanceOf[from] -= amt;
    }
}

/// @notice Gas-wallet self-refill: paid only from wrapped-native profit, only when the operator is
///         low, never more than `topUpTo - balance`, and the executor still keeps zero float.
contract UnifiedExecutorTopUpTest is Test {
    UnifiedExecutor ex;
    MockV3Deployer deployer;
    MockToken t0;
    MockToken t1;
    MockWETH weth;
    MockV3Pool pool;
    address operator = makeAddr("operator");
    address owner = makeAddr("owner");

    function setUp() public {
        weth = new MockWETH();
        MockToken other = new MockToken();
        (t0, t1) = address(weth) < address(other) ? (MockToken(weth), other) : (other, MockToken(weth));
        ex = new UnifiedExecutor(owner, address(weth), address(0), address(0), address(0), address(0), address(0));
        vm.startPrank(owner);
        ex.setOperator(operator, true);
        address[] memory toks = new address[](2);
        (toks[0], toks[1]) = (address(t0), address(t1));
        ex.setTokens(toks, true);
        deployer = new MockV3Deployer();
        ex.setVenue(address(deployer), Venue.UNIV3, 0, keccak256(type(MockV3Pool).creationCode));
        ex.setTopUp(0.002 ether, 0.004 ether);
        vm.stopPrank();
        pool = MockV3Pool(deployer.deploy(keccak256(abi.encode(address(t0), address(t1), uint24(500)))));
        pool.setTokens(address(t0), address(t1));
        t0.mint(address(pool), 1e30);
        t1.mint(address(pool), 1e30);
        weth.mint(address(ex), 1e18); // self-funded loop in WETH: 1 -> 1.01 -> 1.0201 (profit 0.0201)
        vm.deal(address(weth), 100 ether);
    }

    function _plan(address token, uint256 amount) internal view returns (Plan memory p) {
        address o = token == address(t0) ? address(t1) : address(t0);
        Hop[] memory hops = new Hop[](2);
        hops[0] = Hop(Venue.UNIV3, address(deployer), address(pool), token, o, 0, abi.encode(uint24(500)));
        hops[1] = Hop(Venue.UNIV3, address(deployer), address(pool), o, token, 0, abi.encode(uint24(500)));
        p.flashSource = FlashSource.NONE;
        p.flashToken = token;
        p.flashAmount = amount;
        p.minProfit = 1;
        p.deadline = uint64(block.timestamp + 60);
        p.hops = hops;
    }

    function test_topUp_refillsLowOperatorFromWethProfit() public {
        vm.deal(operator, 0.0015 ether); // below 0.002
        vm.prank(operator);
        uint256 profit = ex.execute(Strategy.CROSS_DEX, abi.encode(_plan(address(weth), 1e18)));
        assertEq(profit, 0.0201e18);
        assertEq(operator.balance, 0.004 ether); // topped up to exactly 0.004
        assertEq(weth.balanceOf(owner), profit - 0.0025 ether); // owner gets the rest
        assertEq(weth.balanceOf(address(ex)), 1e18); // zero float
        assertEq(address(ex).balance, 0);
    }

    function test_topUp_notWhenOperatorHasEnough() public {
        vm.deal(operator, 0.002 ether);
        vm.prank(operator);
        uint256 profit = ex.execute(Strategy.CROSS_DEX, abi.encode(_plan(address(weth), 1e18)));
        assertEq(operator.balance, 0.002 ether);
        assertEq(weth.balanceOf(owner), profit);
    }

    function test_topUp_neverMoreThanTheProfit() public {
        vm.deal(operator, 0);
        vm.prank(operator);
        // 0.1 WETH loop: profit 0.00201 < the 0.004 wanted
        uint256 profit = ex.execute(Strategy.CROSS_DEX, abi.encode(_plan(address(weth), 0.1e18)));
        assertEq(operator.balance, profit);
        assertEq(weth.balanceOf(owner), 0);
        assertEq(address(ex).balance, 0);
    }

    function test_topUp_onlyFromWrappedNativeProfit() public {
        MockToken other = address(t0) == address(weth) ? t1 : t0;
        other.mint(address(ex), 1e18);
        vm.deal(operator, 0);
        vm.prank(operator);
        uint256 profit = ex.execute(Strategy.CROSS_DEX, abi.encode(_plan(address(other), 1e18)));
        assertEq(operator.balance, 0);
        assertEq(other.balanceOf(owner), profit);
    }

    function test_topUp_offByDefaultAndOwnerOnly() public {
        UnifiedExecutor fresh = new UnifiedExecutor(owner, address(weth), address(0), address(0), address(0), address(0), address(0));
        assertEq(fresh.topUpTo(), 0);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        ex.setTopUp(1, 2);
        vm.prank(owner);
        vm.expectRevert(UnifiedExecutor.BadTopUp.selector);
        ex.setTopUp(2, 1);
    }

    function test_topUp_failedSendGoesToOwnerNotRevert() public {
        Rejecter r = new Rejecter();
        vm.prank(owner);
        ex.setOperator(address(r), true);
        vm.deal(address(r), 0);
        vm.prank(address(r));
        uint256 profit = ex.execute(Strategy.CROSS_DEX, abi.encode(_plan(address(weth), 1e18)));
        assertEq(address(r).balance, 0);
        assertEq(weth.balanceOf(owner), profit); // the whole profit, nothing lost
        assertEq(address(ex).balance, 0);
        assertEq(weth.balanceOf(address(ex)), 1e18);
    }
}

/// @dev An operator that refuses ETH (or burns gas trying): the trade must still go through.
contract Rejecter {
    receive() external payable {
        revert("no");
    }
}
