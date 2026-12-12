// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {UnifiedExecutor} from "../src/UnifiedExecutor.sol";
import {Strategy, FlashSource, Venue, Hop, Plan} from "../src/libraries/ExecutorTypes.sol";
import {MockToken} from "./UnifiedExecutor.unit.t.sol";

interface IAlgebraCallback {
    function algebraSwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

/// @dev Algebra-shaped pool: swap() pays out 1% more than it charges, through algebraSwapCallback.
contract MockAlgebraPool {
    address public token0;
    address public token1;

    constructor(address t0, address t1) {
        (token0, token1) = (t0, t1);
    }

    function swap(address recipient, bool zeroToOne, int256 amountRequired, uint160, bytes calldata)
        external
        returns (int256 a0, int256 a1)
    {
        uint256 amtIn = uint256(amountRequired);
        int256 out = int256((amtIn * 10_100) / 10_000);
        (a0, a1) = zeroToOne ? (int256(amtIn), -out) : (-out, int256(amtIn));
        MockToken(zeroToOne ? token1 : token0).transfer(recipient, uint256(out));
        uint256 before = MockToken(zeroToOne ? token0 : token1).balanceOf(address(this));
        IAlgebraCallback(msg.sender).algebraSwapCallback(a0, a1, "");
        require(MockToken(zeroToOne ? token0 : token1).balanceOf(address(this)) >= before + amtIn, "not paid");
    }
}

contract MockAlgebraFactory {
    mapping(address => mapping(address => address)) public poolByPair;

    function set(address t0, address t1, address pool) external {
        poolByPair[t0][t1] = pool;
        poolByPair[t1][t0] = pool;
    }
}

/// @dev Camelot V2-shaped pair: per-direction fee, priced by getAmountOut(amountIn, tokenIn).
contract MockCamelotPair {
    address public token0;
    address public token1;
    uint256 public fee0 = 300; // of 100_000 (0.3%) when token0 goes in
    uint256 public fee1 = 2_000; // 2% when token1 goes in

    constructor(address t0, address t1) {
        (token0, token1) = (t0, t1);
    }

    function getAmountOut(uint256 amountIn, address tokenIn) public view returns (uint256) {
        uint256 fee = tokenIn == token0 ? fee0 : fee1;
        return (amountIn * (100_000 - fee) * 102) / (100_000 * 100); // 2% better price, minus the fee
    }

    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata) external {
        if (amount0Out > 0) MockToken(token0).transfer(to, amount0Out);
        if (amount1Out > 0) MockToken(token1).transfer(to, amount1Out);
    }
}

contract MockCamelotFactory {
    mapping(address => mapping(address => address)) public getPair;

    function set(address t0, address t1, address pair) external {
        getPair[t0][t1] = pair;
        getPair[t1][t0] = pair;
    }
}

/// @notice Camelot V3 (Algebra) and Camelot V2 hops, added 12 Dec for the Morpho redeploy.
contract UnifiedExecutorNewVenuesTest is Test {
    UnifiedExecutor ex;
    MockToken t0;
    MockToken t1;
    MockAlgebraFactory algebraFactory;
    MockAlgebraPool algebraPool;
    MockCamelotFactory camelotFactory;
    MockCamelotPair camelotPair;
    address operator = makeAddr("operator");

    function setUp() public {
        ex = new UnifiedExecutor(address(this), address(0), address(0), address(0), address(0), address(0), address(0));
        ex.setOperator(operator, true);
        MockToken a = new MockToken();
        MockToken b = new MockToken();
        (t0, t1) = address(a) < address(b) ? (a, b) : (b, a);
        address[] memory toks = new address[](2);
        (toks[0], toks[1]) = (address(t0), address(t1));
        ex.setTokens(toks, true);

        algebraFactory = new MockAlgebraFactory();
        algebraPool = new MockAlgebraPool(address(t0), address(t1));
        algebraFactory.set(address(t0), address(t1), address(algebraPool));
        camelotFactory = new MockCamelotFactory();
        camelotPair = new MockCamelotPair(address(t0), address(t1));
        camelotFactory.set(address(t0), address(t1), address(camelotPair));
        ex.setVenue(address(algebraFactory), Venue.ALGEBRA, 0, bytes32(0));
        ex.setVenue(address(camelotFactory), Venue.CAMELOT_V2, 0, bytes32(0));

        t0.mint(address(algebraPool), 1e30);
        t1.mint(address(algebraPool), 1e30);
        t0.mint(address(camelotPair), 1e30);
        t1.mint(address(camelotPair), 1e30);
        t0.mint(address(ex), 1_000e18); // self-funded (FlashSource.NONE)
    }

    function _plan() internal view returns (Plan memory p) {
        Hop[] memory hops = new Hop[](2);
        hops[0] = Hop(Venue.ALGEBRA, address(algebraFactory), address(algebraPool), address(t0), address(t1), 0, "");
        hops[1] = Hop(Venue.CAMELOT_V2, address(camelotFactory), address(camelotPair), address(t1), address(t0), 0, "");
        p.flashSource = FlashSource.NONE;
        p.flashToken = address(t0);
        p.flashAmount = 100e18;
        p.minProfit = 1;
        p.deadline = uint64(block.timestamp + 60);
        p.hops = hops;
    }

    function test_algebraThenCamelotV2_profitableLoop() public {
        vm.prank(operator);
        uint256 profit = ex.execute(Strategy.CROSS_DEX, abi.encode(_plan()));
        // 100 -> 101 (Algebra +1%) -> 101 x 1.02 x (1 - 2%) = 100.9596 ... net of the token1-in fee
        uint256 mid = 101e18;
        uint256 back = (mid * (100_000 - 2_000) * 102) / (100_000 * 100);
        assertEq(profit, back - 100e18);
        assertEq(t1.balanceOf(address(ex)), 0);
    }

    function test_algebra_wrongPoolRejected() public {
        Plan memory p = _plan();
        p.hops[0].pool = makeAddr("impostor");
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.PoolMismatch.selector, address(algebraPool), p.hops[0].pool));
        ex.execute(Strategy.CROSS_DEX, abi.encode(p));
    }

    function test_camelot_unregisteredFactoryRejected() public {
        Plan memory p = _plan();
        MockCamelotFactory other = new MockCamelotFactory();
        other.set(address(t0), address(t1), address(camelotPair));
        p.hops[1].venueKey = address(other);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.VenueNotAllowed.selector, address(other)));
        ex.execute(Strategy.CROSS_DEX, abi.encode(p));
    }

    function test_algebraCallback_rejectsStrangers() public {
        vm.prank(address(algebraPool)); // not mid-swap
        vm.expectRevert(UnifiedExecutor.UnauthorizedCallback.selector);
        ex.algebraSwapCallback(1, 0, "");
    }

    function test_setVenue_kinds() public {
        ex.setVenue(makeAddr("k11"), Venue.ALGEBRA, 0, bytes32(0));
        ex.setVenue(makeAddr("k12"), Venue.CAMELOT_V2, 0, bytes32(0));
        for (uint8 k = 6; k <= 10; ++k) {
            vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.UnknownVenue.selector, k));
            ex.setVenue(makeAddr("bad"), k, 0, bytes32(0));
        }
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.UnknownVenue.selector, uint8(13)));
        ex.setVenue(makeAddr("bad"), 13, 0, bytes32(0));
    }
}
