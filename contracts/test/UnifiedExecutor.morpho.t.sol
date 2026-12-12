// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {UnifiedExecutor} from "../src/UnifiedExecutor.sol";
import {
    Strategy,
    FlashSource,
    Venue,
    Hop,
    Plan,
    MarketParams,
    MorphoLiquidationParams
} from "../src/libraries/ExecutorTypes.sol";
import {MockV3Pool, MockV3Deployer} from "./UnifiedExecutor.unit.t.sol";

/// @dev ERC-20 stand-in with transferFrom (Morpho pulls repayments with it).
contract PullToken {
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

    function transferFrom(address from, address to, uint256 amt) external returns (bool) {
        allowance[from][msg.sender] -= amt;
        balanceOf[from] -= amt;
        balanceOf[to] += amt;
        return true;
    }
}

interface IMorphoCallbacks {
    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external;
    function onMorphoLiquidate(uint256 repaidAssets, bytes calldata data) external;
}

/// @dev Morpho Blue stand-in with the real call order: send first, call back, then pull.
contract MockMorpho {
    uint256 public seizeAmount;
    uint256 public repayAmount;

    function configure(uint256 seize, uint256 repay) external {
        (seizeAmount, repayAmount) = (seize, repay);
    }

    function flashLoan(address token, uint256 assets, bytes calldata data) external {
        PullToken(token).transfer(msg.sender, assets);
        IMorphoCallbacks(msg.sender).onMorphoFlashLoan(assets, data);
        PullToken(token).transferFrom(msg.sender, address(this), assets);
    }

    function liquidate(MarketParams memory mp, address, uint256, uint256, bytes memory data)
        external
        returns (uint256, uint256)
    {
        PullToken(mp.collateralToken).transfer(msg.sender, seizeAmount);
        if (data.length > 0) IMorphoCallbacks(msg.sender).onMorphoLiquidate(repayAmount, data);
        PullToken(mp.loanToken).transferFrom(msg.sender, address(this), repayAmount);
        return (seizeAmount, repayAmount);
    }
}

contract UnifiedExecutorMorphoTest is Test {
    UnifiedExecutor ex;
    MockMorpho morpho;
    MockV3Deployer deployer;
    MockV3Pool pool;
    PullToken loan; // token0
    PullToken coll; // token1
    address operator = makeAddr("operator");
    address owner = makeAddr("owner");
    address borrower = makeAddr("borrower");
    address oracle = makeAddr("oracle");
    address irm = makeAddr("irm");

    function setUp() public {
        morpho = new MockMorpho();
        ex = new UnifiedExecutor(owner, address(0), address(0), address(0), address(0), address(0), address(morpho));
        PullToken a = new PullToken();
        PullToken b = new PullToken();
        (loan, coll) = address(a) < address(b) ? (a, b) : (b, a);
        deployer = new MockV3Deployer();
        vm.startPrank(owner);
        ex.setOperator(operator, true);
        address[] memory toks = new address[](2);
        (toks[0], toks[1]) = (address(loan), address(coll));
        ex.setTokens(toks, true);
        ex.setVenue(address(deployer), Venue.UNIV3, 0, keccak256(type(MockV3Pool).creationCode));
        vm.stopPrank();
        pool = MockV3Pool(deployer.deploy(keccak256(abi.encode(address(loan), address(coll), uint24(500)))));
        pool.setTokens(address(loan), address(coll));
        loan.mint(address(pool), 1e30);
        coll.mint(address(pool), 1e30);
        loan.mint(address(morpho), 1e30); // Morpho's lendable liquidity
        coll.mint(address(morpho), 1e30); // collateral it holds for borrowers
    }

    function _market() internal view returns (MarketParams memory) {
        return MarketParams(address(loan), address(coll), oracle, irm, 0.86e18);
    }

    function _liqPlan() internal view returns (Plan memory p) {
        Hop[] memory hops = new Hop[](1);
        hops[0] = Hop(Venue.UNIV3, address(deployer), address(pool), address(coll), address(loan), 0, abi.encode(uint24(500)));
        p.flashSource = FlashSource.NONE;
        p.flashToken = address(loan);
        p.flashAmount = 95e18; // informational for Morpho liquidations (no loan is taken)
        p.minProfit = 1;
        p.deadline = uint64(block.timestamp + 60);
        p.hops = hops;
        p.extra = abi.encode(MorphoLiquidationParams(_market(), borrower, 0, 1e24));
    }

    function test_morphoLiquidation_sellsCollateralInCallback_profitToOwner_zeroFloat() public {
        morpho.configure(100e18, 95e18); // seize 100 collateral, repay 95 loan token
        vm.prank(operator);
        uint256 profit = ex.execute(Strategy.MORPHO_LIQUIDATION, abi.encode(_liqPlan()));
        // 100 collateral -> 101 loan token (pool pays +1%), minus 95 repaid
        assertEq(profit, 6e18);
        assertEq(loan.balanceOf(owner), 6e18);
        assertEq(loan.balanceOf(address(ex)), 0);
        assertEq(coll.balanceOf(address(ex)), 0);
        assertEq(loan.allowance(address(ex), address(morpho)), 0);
    }

    function test_morphoLiquidation_unprofitableReverts() public {
        morpho.configure(100e18, 102e18); // repay more than the collateral sells for
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.RepaymentShortfall.selector, address(loan), 102e18, 101e18));
        ex.execute(Strategy.MORPHO_LIQUIDATION, abi.encode(_liqPlan()));
    }

    function test_morphoLiquidation_minProfitEnforced() public {
        morpho.configure(100e18, 95e18);
        Plan memory p = _liqPlan();
        p.minProfit = 7e18;
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.InsufficientProfit.selector, 0, 6e18, 7e18));
        ex.execute(Strategy.MORPHO_LIQUIDATION, abi.encode(p));
    }

    function test_morphoLiquidation_validation() public {
        Plan memory p = _liqPlan();
        p.flashSource = FlashSource.MORPHO; // no flash loan allowed around a Morpho liquidation
        vm.prank(operator);
        vm.expectRevert(UnifiedExecutor.BadStrategy.selector);
        ex.execute(Strategy.MORPHO_LIQUIDATION, abi.encode(p));

        p = _liqPlan();
        MarketParams memory m = _market();
        m.loanToken = address(coll); // loan token must be the profit token
        p.extra = abi.encode(MorphoLiquidationParams(m, borrower, 0, 1));
        vm.prank(operator);
        vm.expectRevert(UnifiedExecutor.BadStrategy.selector);
        ex.execute(Strategy.MORPHO_LIQUIDATION, abi.encode(p));

        p = _liqPlan();
        address junk = address(0xBEEF);
        m = _market();
        m.collateralToken = junk;
        p.extra = abi.encode(MorphoLiquidationParams(m, borrower, 0, 1));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UnifiedExecutor.TokenNotAllowed.selector, junk));
        ex.execute(Strategy.MORPHO_LIQUIDATION, abi.encode(p));
    }

    function test_morphoLiquidation_notConfigured() public {
        UnifiedExecutor bare = new UnifiedExecutor(owner, address(0), address(0), address(0), address(0), address(0), address(0));
        vm.startPrank(owner);
        bare.setOperator(operator, true);
        address[] memory toks = new address[](2);
        (toks[0], toks[1]) = (address(loan), address(coll));
        bare.setTokens(toks, true);
        vm.stopPrank();
        vm.prank(operator);
        vm.expectRevert(UnifiedExecutor.NotConfigured.selector);
        bare.execute(Strategy.MORPHO_LIQUIDATION, abi.encode(_liqPlan()));
    }

    function test_morphoCallbacks_rejectStrangers() public {
        vm.prank(makeAddr("attacker"));
        vm.expectRevert(UnifiedExecutor.UnauthorizedCallback.selector);
        ex.onMorphoLiquidate(1, abi.encodePacked(Strategy.MORPHO_LIQUIDATION, abi.encode(_liqPlan())));
        vm.prank(address(morpho)); // even Morpho, when we didn't call it
        vm.expectRevert(UnifiedExecutor.UnauthorizedCallback.selector);
        ex.onMorphoFlashLoan(1, "");
    }

    function test_morphoFlashLoan_zeroFeeLoop() public {
        Hop[] memory hops = new Hop[](2);
        hops[0] = Hop(Venue.UNIV3, address(deployer), address(pool), address(loan), address(coll), 0, abi.encode(uint24(500)));
        hops[1] = Hop(Venue.UNIV3, address(deployer), address(pool), address(coll), address(loan), 0, abi.encode(uint24(500)));
        Plan memory p;
        p.flashSource = FlashSource.MORPHO;
        p.flashToken = address(loan);
        p.flashAmount = 100e18;
        p.minProfit = 1;
        p.deadline = uint64(block.timestamp + 60);
        p.hops = hops;
        uint256 before = loan.balanceOf(address(morpho));
        vm.prank(operator);
        uint256 profit = ex.execute(Strategy.CROSS_DEX, abi.encode(p));
        assertEq(profit, 2.01e18); // 100 -> 101 -> 102.01, principal back to Morpho at 0 fee
        assertEq(loan.balanceOf(address(morpho)), before);
        assertEq(loan.balanceOf(owner), 2.01e18);
        assertEq(loan.allowance(address(ex), address(morpho)), 0);
    }
}
