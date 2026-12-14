// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {UniswapXFiller, ResolvedOrder} from "../src/UniswapXFiller.sol";
import {Hop, Plan, PriceCheck} from "../src/libraries/ExecutorTypes.sol";

/// Access and shape checks. The full fill path (real reactor, real pools, SDK-signed orders) is
/// covered by contracts/test/uniswapx-fork (an anvil fork of Arbitrum).
contract UniswapXFillerUnitTest is Test {
    UniswapXFiller f;
    address owner = makeAddr("owner");
    address operator = makeAddr("operator");
    address registry = makeAddr("registry");
    address weth = makeAddr("weth");
    address reactor = makeAddr("reactor");

    function setUp() public {
        f = new UniswapXFiller(owner, operator, registry, weth, reactor);
    }

    function _plan() internal view returns (Plan memory p) {
        p.flashToken = weth;
        p.minProfit = 1;
        p.deadline = uint64(block.timestamp + 60);
        p.hops = new Hop[](1);
        p.extra = abi.encode(reactor, bytes(""), bytes(""));
        p.checks = new PriceCheck[](0);
    }

    function test_constructorState() public view {
        assertEq(f.owner(), owner);
        assertTrue(f.isOperator(operator));
        assertTrue(f.reactorAllowed(reactor));
        assertEq(address(f.registry()), registry);
        assertEq(f.wrappedNative(), weth);
    }

    function test_onlyOperatorExecutes() public {
        vm.expectRevert(UniswapXFiller.NotOperator.selector);
        f.execute(5, abi.encode(_plan()));
    }

    function test_wrongStrategyRejected() public {
        vm.prank(operator);
        vm.expectRevert(UniswapXFiller.BadStrategy.selector);
        f.execute(1, abi.encode(_plan()));
    }

    function test_expiredRejected() public {
        Plan memory p = _plan();
        p.deadline = uint64(block.timestamp - 1);
        vm.prank(operator);
        vm.expectRevert(UniswapXFiller.Expired.selector);
        f.execute(5, abi.encode(p));
    }

    function test_flashSourceMustBeNone() public {
        Plan memory p = _plan();
        p.flashSource = 1;
        vm.prank(operator);
        vm.expectRevert(UniswapXFiller.BadStrategy.selector);
        f.execute(5, abi.encode(p));
    }

    function test_pausedRejects() public {
        vm.prank(owner);
        f.setPaused(true);
        vm.prank(operator);
        vm.expectRevert(UniswapXFiller.IsPaused.selector);
        f.execute(5, abi.encode(_plan()));
    }

    function test_callbackOutsideATradeRejected() public {
        ResolvedOrder[] memory none = new ResolvedOrder[](0);
        vm.prank(reactor);
        vm.expectRevert(UniswapXFiller.UnauthorizedCallback.selector);
        f.reactorCallback(none, "");
    }

    function test_v3CallbackOutsideASwapRejected() public {
        vm.expectRevert(UniswapXFiller.UnauthorizedCallback.selector);
        f.uniswapV3SwapCallback(1, 0, "");
    }

    function test_strangerCannotSendEth() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(f).call{value: 1}("");
        assertFalse(ok);
    }

    function test_adminIsOwnerOnly() public {
        vm.expectRevert();
        f.setOperator(address(1), true);
        vm.expectRevert();
        f.setReactor(address(1), true);
        vm.expectRevert();
        f.setRegistry(address(1));
        vm.expectRevert();
        f.setPaused(true);
        vm.expectRevert();
        f.rescue(weth);
    }
}
