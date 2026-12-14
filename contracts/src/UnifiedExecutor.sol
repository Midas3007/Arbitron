// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {
    IWETH9,
    IPoolManager,
    IUnlockCallback,
    IBalancerV2Vault,
    IBalancerV3Vault,
    IAavePool,
    IMorpho,
    IUniswapV2Pair,
    IAerodromePool,
    IAerodromeFactory,
    IAlgebraFactory,
    ICamelotFactory,
    IV3Pool,
    ISlipstreamFactory,
    ICurvePool,
    ICurveCryptoPool,
    IERC4626Minimal
} from "./interfaces/IExternal.sol";
import {
    Strategy,
    FlashSource,
    Venue,
    Hop,
    Plan,
    LiquidationParams,
    MorphoLiquidationParams,
    PriceCheck,
    VenueConfig,
    PoolKey
} from "./libraries/ExecutorTypes.sol";

/// @title UnifiedExecutor
/// @notice Single-entry atomic executor for cross-DEX, triangular, ERC-4626 and Aave V3 liquidation
///         strategies, Aave V3 and Morpho Blue liquidations, funded by a zero-fee-first flash-loan
///         waterfall (Uniswap v4 -> Balancer V2 -> Balancer V3 -> Morpho -> Aave V3).
///
/// Security model
///  - Only operators (the execution wallet) can call `execute`; only the owner (cold wallet) can
///    change allowlists or move funds out.
///  - Every token touched must be allowlisted. Every pool is authenticated: CREATE2 derivation from
///    an allowlisted factory/deployer + init-code hash (V2/V3/Pancake), an allowlisted clone
///    factory's getPool() (Aerodrome/Slipstream), an allowlisted address (Curve/ERC-4626), or a
///    trusted singleton (v4 PoolManager with allowlisted hooks, Balancer V2 Vault).
///  - All flash/swap callbacks are gated by EIP-1153 transient state: the executor must be mid-
///    `execute`, msg.sender must be the exact contract it just called, and (for flash callbacks)
///    the echoed data must hash to what was sent. Each arm is single-use.
///  - Approvals are exact and verified back to zero after use. No standing approvals exist.
///  - Profit is asserted as the flash token balance delta across the whole call, i.e. after
///    principal, flash fee, and every swap fee have been paid. The tx reverts otherwise.
contract UnifiedExecutor is Ownable2Step, IUnlockCallback {
    using SafeERC20 for IERC20;

    // --------------------------------------------------------------------- constants

    uint160 internal constant MIN_SQRT_PRICE_PLUS_ONE = 4295128740;
    uint160 internal constant MAX_SQRT_PRICE_MINUS_ONE = 1461446703485210103287273052203988822378723970341;
    uint256 internal constant MAX_HOPS = 6;
    uint256 internal constant MAX_CHECKS = 4;
    uint8 internal constant MODE_V4_FLASH = 1;
    uint8 internal constant MODE_V4_HOPS = 2;

    // --------------------------------------------------------------------- immutables

    address public immutable wrappedNative;
    address public immutable poolManager;
    address public immutable balancerV2Vault;
    address public immutable balancerV3Vault;
    address public immutable aavePool;
    /// Morpho Blue singleton (flash loans at 0% fee, and liquidations). address(0) = not used.
    address public immutable morpho;
    /// The wallet that deployed this contract. It may hand ownership over once, in one step (see
    /// handOverFromDeployer); every later ownership change is two-step.
    address private immutable _deployer;

    // --------------------------------------------------------------------- storage

    mapping(address => bool) public isOperator;
    mapping(address => bool) public tokenAllowed;
    /// Curve pools and ERC-4626 vaults.
    mapping(address => bool) public directPoolAllowed;
    /// Uniswap v4 hook contracts (address(0) = no hooks, always allowed).
    mapping(address => bool) public v4HookAllowed;
    /// Factory / deployer => config.
    mapping(address => VenueConfig) internal _venues;
    bool public paused;
    /// Gas wallet self-refill (field notes §7). When a trade's profit is in wrapped native and the
    /// calling operator holds less than `topUpBelow` wei, up to `topUpTo - balance` of that profit
    /// is unwrapped and sent to the operator; the rest goes to the owner. 0/0 = off.
    uint128 public topUpBelow;
    uint128 public topUpTo;

    // --------------------------------------------------------------------- transient (EIP-1153)

    uint256 private transient _status; // 0 idle, 1 inside execute()
    address private transient _expectedCaller; // flash provider / PoolManager we are waiting on
    bytes32 private transient _expectedDataHash;
    address private transient _swapPool; // V3-style pool whose swap callback we expect
    address private transient _swapToken;
    uint256 private transient _swapMaxIn;
    uint256 private transient _morphoCollBefore; // collateral held before a Morpho liquidate()

    /// @dev Where the current input amount lives: in the executor (ERC-20 `asset`) or as a positive
    ///      delta inside the v4 PoolManager (`asset` is the PM currency, address(0) = native).
    struct Holding {
        bool inPM;
        address asset;
        uint256 amount;
    }

    // --------------------------------------------------------------------- events / errors

    event Executed(uint8 indexed strategyId, uint8 indexed flashSource, address indexed token, uint256 profit);
    event OperatorSet(address indexed operator, bool allowed);
    event TokenAllowedSet(address indexed token, bool allowed);
    event DirectPoolSet(address indexed pool, bool allowed);
    event V4HookSet(address indexed hook, bool allowed);
    event VenueSet(address indexed key, uint8 kind, uint16 feeBps, bytes32 initCodeHash);
    event PausedSet(bool paused);
    event TopUp(address indexed operator, uint256 amount);
    event TopUpSet(uint256 below, uint256 to);

    error NotOperator();
    error IsPaused();
    error Reentrancy();
    error UnauthorizedCallback();
    error CallbackNotConsumed();
    error Expired();
    error ZeroMinProfit();
    error ZeroAmount();
    error BadHopCount();
    error BrokenRoute();
    error BadStrategy();
    error BadFlashSource();
    error FlashVenueConflict();
    error NotConfigured();
    error TokenNotAllowed(address token);
    error VenueNotAllowed(address venue);
    error PoolMismatch(address expected, address given);
    error HookNotAllowed(address hook);
    error UnknownVenue(uint8 venue);
    error ExcessivePayment();
    error PartialFill();
    error InsufficientOutput(uint256 out, uint256 minOut);
    error InsufficientProfit(uint256 balanceBefore, uint256 balanceAfter, uint256 minProfit);
    /// @notice A pre-swap price check failed: someone moved the pool first.
    error GapGone(address pool, uint256 sqrtPriceX96, uint256 minSqrtPriceX96, uint256 maxSqrtPriceX96);
    error TooManyChecks();
    /// The route lost money: the executor cannot repay the flash principal (+ fee).
    error RepaymentShortfall(address token, uint256 needed, uint256 available);
    error NativeSenderNotAllowed();
    error BadTopUp();

    // --------------------------------------------------------------------- construction

    constructor(
        address owner_,
        address wrappedNative_,
        address poolManager_,
        address balancerV2Vault_,
        address balancerV3Vault_,
        address aavePool_,
        address morpho_
    ) Ownable(owner_) {
        wrappedNative = wrappedNative_;
        poolManager = poolManager_;
        balancerV2Vault = balancerV2Vault_;
        balancerV3Vault = balancerV3Vault_;
        aavePool = aavePool_;
        morpho = morpho_;
        _deployer = msg.sender;
    }

    modifier onlyOperator() {
        if (!isOperator[msg.sender]) revert NotOperator();
        _;
    }

    /// @dev Native currency only arrives from WETH.withdraw or PoolManager.take.
    receive() external payable {
        if (msg.sender != wrappedNative && msg.sender != poolManager) revert NativeSenderNotAllowed();
    }

    // ===================================================================== entry point

    /// @param strategyId Strategy.CROSS_DEX | TRIANGULAR | LIQUIDATION | ERC4626 | MORPHO_LIQUIDATION
    /// @param payload    abi.encode(Plan)
    /// @return profit    Net gain in plan.flashToken (>= plan.minProfit, else the call reverts).
    function execute(uint8 strategyId, bytes calldata payload) external onlyOperator returns (uint256 profit) {
        if (paused) revert IsPaused();
        if (_status != 0) revert Reentrancy();
        _status = 1;

        Plan memory plan = abi.decode(payload, (Plan));
        // Cheapest possible exit when we've lost the race: before validation, before the flash loan.
        _checkPrices(plan.checks);
        bool usesV4 = _validate(strategyId, plan);

        IERC20 token = IERC20(plan.flashToken);
        uint256 balanceBefore = token.balanceOf(address(this));
        // Callback data is the original payload prefixed with the strategy id: the plan is never
        // re-encoded, and each callback decodes it straight from calldata exactly once.
        bytes memory data = abi.encodePacked(strategyId, payload);
        uint8 src = plan.flashSource;

        if (strategyId == Strategy.MORPHO_LIQUIDATION) {
            // No capital needed: Morpho hands over the collateral first, we sell it inside its
            // callback, and it then pulls the repayment. flashSource is NONE (checked in _validate).
            MorphoLiquidationParams memory mlp = abi.decode(plan.extra, (MorphoLiquidationParams));
            _morphoCollBefore = IERC20(mlp.market.collateralToken).balanceOf(address(this));
            _arm(morpho, data);
            IMorpho(morpho).liquidate(mlp.market, mlp.borrower, mlp.seizedAssets, mlp.repaidShares, data);
            _clearApproval(plan.flashToken, morpho);
        } else if (src == FlashSource.NONE) {
            _runWithFunds(strategyId, plan, usesV4, data);
        } else if (src == FlashSource.MORPHO) {
            _arm(morpho, data);
            IMorpho(morpho).flashLoan(plan.flashToken, plan.flashAmount, data);
            _clearApproval(plan.flashToken, morpho); // Morpho pulled the principal back
        } else if (src == FlashSource.UNIV4) {
            bytes memory unlockData = abi.encodePacked(MODE_V4_FLASH, data);
            _arm(poolManager, unlockData);
            IPoolManager(poolManager).unlock(unlockData);
        } else if (src == FlashSource.BALANCER_V2) {
            address[] memory tokens = new address[](1);
            uint256[] memory amounts = new uint256[](1);
            tokens[0] = plan.flashToken;
            amounts[0] = plan.flashAmount;
            _arm(balancerV2Vault, data);
            IBalancerV2Vault(balancerV2Vault).flashLoan(address(this), tokens, amounts, data);
        } else if (src == FlashSource.BALANCER_V3) {
            _arm(balancerV3Vault, data);
            IBalancerV3Vault(balancerV3Vault).unlock(abi.encodeCall(this.balancerV3Callback, (data)));
        } else {
            _arm(aavePool, data);
            IAavePool(aavePool).flashLoanSimple(address(this), plan.flashToken, plan.flashAmount, data, 0);
            _clearApproval(plan.flashToken, aavePool); // Aave pulled principal + premium
        }
        if (_expectedCaller != address(0)) revert CallbackNotConsumed();

        uint256 balanceAfter = token.balanceOf(address(this));
        if (balanceAfter < balanceBefore + plan.minProfit) {
            revert InsufficientProfit(balanceBefore, balanceAfter, plan.minProfit);
        }
        profit = balanceAfter - balanceBefore;
        // Zero float: profit leaves the contract in the same transaction, to the owner, less any
        // gas-wallet refill (only ever paid out of this trade's own profit, capped by the owner).
        uint256 refill = plan.flashToken == wrappedNative ? _topUpAmount(profit) : 0;
        if (refill != 0) {
            IWETH9(wrappedNative).withdraw(refill);
            // Stipend only (gas: 0): a plain wallet needs none; code at the operator can't run on
            // our gas. If the send fails, re-wrap and give it to the owner instead: a refill must
            // never cost us the trade.
            (bool ok,) = msg.sender.call{value: refill, gas: 0}("");
            if (ok) {
                emit TopUp(msg.sender, refill);
            } else {
                IWETH9(wrappedNative).deposit{value: refill}();
                refill = 0;
            }
        }
        token.safeTransfer(owner(), profit - refill);
        emit Executed(strategyId, src, plan.flashToken, profit);
        _status = 0;
    }

    function _topUpAmount(uint256 profit) internal view returns (uint256) {
        uint256 to = topUpTo;
        uint256 bal = msg.sender.balance;
        if (to == 0 || bal >= topUpBelow) return 0;
        uint256 want = to - bal;
        return want < profit ? want : profit;
    }

    function _checkPrices(PriceCheck[] memory checks) internal view {
        uint256 n = checks.length;
        if (n > MAX_CHECKS) revert TooManyChecks();
        for (uint256 i; i < n; ++i) {
            PriceCheck memory c = checks[i];
            // Bounded-gas staticcall: a bogus pool can't burn the tx budget.
            (bool ok, bytes memory ret) = c.pool.staticcall{gas: 10_000}(abi.encodeWithSelector(0x3850c7bd)); // slot0()
            uint256 sqrtP = ok && ret.length >= 32 ? abi.decode(ret, (uint256)) : 0;
            if (sqrtP < c.minSqrtPriceX96 || sqrtP > c.maxSqrtPriceX96) {
                revert GapGone(c.pool, sqrtP, c.minSqrtPriceX96, c.maxSqrtPriceX96);
            }
        }
    }

    // ===================================================================== flash callbacks

    /// @notice Uniswap v4 PoolManager unlock callback (flash source and/or v4 hops).
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        _consumeArm(data);
        uint8 mode = uint8(data[0]);
        uint8 strategyId = uint8(data[1]);
        Plan memory plan = abi.decode(data[2:], (Plan));

        if (mode == MODE_V4_FLASH) {
            // The borrowed amount starts life as a positive delta inside the PoolManager: if the
            // first hop is a v4 swap it is spent there directly, with no take()/transfer at all.
            address currency = plan.flashNative ? address(0) : plan.flashToken;
            Holding memory h = _runStrategy(strategyId, plan, Holding(true, currency, plan.flashAmount));
            _v4CloseDebt(currency, plan.flashAmount, h);
        } else {
            Holding memory h = _runStrategy(strategyId, plan, Holding(false, plan.flashToken, plan.flashAmount));
            if (h.inPM) _materialize(h);
        }
        return "";
    }

    /// @notice Balancer V2 IFlashLoanRecipient.
    function receiveFlashLoan(
        address[] calldata tokens,
        uint256[] calldata amounts,
        uint256[] calldata feeAmounts,
        bytes calldata userData
    ) external {
        _consumeArm(userData);
        (uint8 strategyId, Plan memory plan) = _decodeFlashData(userData);
        if (tokens.length != 1 || tokens[0] != plan.flashToken || amounts[0] != plan.flashAmount) {
            revert UnauthorizedCallback();
        }
        _runWithFunds(strategyId, plan, _hasV4Hop(plan), userData);
        _ensureBalance(tokens[0], amounts[0] + feeAmounts[0]);
        IERC20(tokens[0]).safeTransfer(balancerV2Vault, amounts[0] + feeAmounts[0]);
    }

    /// @notice Balancer V3 Vault.unlock() target.
    function balancerV3Callback(bytes calldata data) external {
        _consumeArm(data);
        (uint8 strategyId, Plan memory plan) = _decodeFlashData(data);
        IBalancerV3Vault(balancerV3Vault).sendTo(plan.flashToken, address(this), plan.flashAmount);
        _runWithFunds(strategyId, plan, _hasV4Hop(plan), data);
        _ensureBalance(plan.flashToken, plan.flashAmount);
        IERC20(plan.flashToken).safeTransfer(balancerV3Vault, plan.flashAmount);
        IBalancerV3Vault(balancerV3Vault).settle(plan.flashToken, plan.flashAmount);
    }

    /// @notice Aave V3 IFlashLoanSimpleReceiver.
    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params)
        external
        returns (bool)
    {
        _consumeArm(params);
        if (initiator != address(this)) revert UnauthorizedCallback();
        (uint8 strategyId, Plan memory plan) = _decodeFlashData(params);
        if (asset != plan.flashToken || amount != plan.flashAmount) revert UnauthorizedCallback();
        _runWithFunds(strategyId, plan, _hasV4Hop(plan), params);
        _ensureBalance(asset, amount + premium);
        _approveExact(asset, aavePool, amount + premium);
        return true;
    }

    /// @notice Morpho Blue flash loan callback (0 fee). Morpho pulls `assets` back afterwards.
    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        _consumeArm(data);
        (uint8 strategyId, Plan memory plan) = _decodeFlashData(data);
        if (assets != plan.flashAmount) revert UnauthorizedCallback();
        _runWithFunds(strategyId, plan, _hasV4Hop(plan), data);
        _ensureBalance(plan.flashToken, assets);
        _approveExact(plan.flashToken, morpho, assets);
    }

    /// @notice Morpho Blue liquidate callback: the seized collateral is already here; sell it along
    ///         the plan's hops into the loan token and approve exactly what Morpho will pull.
    function onMorphoLiquidate(uint256 repaidAssets, bytes calldata data) external {
        _consumeArm(data);
        (, Plan memory plan) = _decodeFlashData(data);
        address collateral = plan.hops[0].tokenIn; // == market.collateralToken (checked in _validate)
        uint256 received = IERC20(collateral).balanceOf(address(this)) - _morphoCollBefore;
        if (received == 0) revert InsufficientOutput(0, 1);
        _runHops(plan, Holding(false, collateral, received));
        _ensureBalance(plan.flashToken, repaidAssets);
        _approveExact(plan.flashToken, morpho, repaidAssets);
    }

    // ===================================================================== swap callbacks

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        _v3Callback(amount0Delta, amount1Delta);
    }

    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        _v3Callback(amount0Delta, amount1Delta);
    }

    /// @notice Algebra (Camelot V3) pools pay through this callback.
    function algebraSwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        _v3Callback(amount0Delta, amount1Delta);
    }

    function _v3Callback(int256 amount0Delta, int256 amount1Delta) internal {
        if (_status != 1 || msg.sender != _swapPool) revert UnauthorizedCallback();
        uint256 owed = amount0Delta > 0 ? uint256(amount0Delta) : uint256(amount1Delta);
        if (owed > _swapMaxIn) revert ExcessivePayment();
        _swapPool = address(0);
        IERC20(_swapToken).safeTransfer(msg.sender, owed);
    }

    // ===================================================================== strategy core

    /// @dev Funds for plan.flashAmount of plan.flashToken are now held by the executor.
    /// @dev `data` = abi.encodePacked(strategyId, payload), forwarded to a nested v4 unlock as-is.
    function _runWithFunds(uint8 strategyId, Plan memory plan, bool usesV4, bytes memory data) internal {
        if (usesV4) {
            bytes memory unlockData = abi.encodePacked(MODE_V4_HOPS, data);
            _arm(poolManager, unlockData);
            IPoolManager(poolManager).unlock(unlockData);
        } else {
            _runStrategy(strategyId, plan, Holding(false, plan.flashToken, plan.flashAmount));
        }
    }

    function _runStrategy(uint8 strategyId, Plan memory plan, Holding memory h) internal returns (Holding memory) {
        if (strategyId == Strategy.LIQUIDATION) h = _liquidate(plan, h);
        return _runHops(plan, h);
    }

    function _runHops(Plan memory plan, Holding memory h) internal returns (Holding memory) {
        uint256 n = plan.hops.length;
        for (uint256 i; i < n; ++i) {
            h = _hop(plan.hops[i], h);
        }
        return h;
    }

    function _liquidate(Plan memory plan, Holding memory h) internal returns (Holding memory) {
        if (h.inPM) h = _materialize(h);
        LiquidationParams memory lp = abi.decode(plan.extra, (LiquidationParams));
        IERC20 collateral = IERC20(lp.collateralAsset);
        uint256 before = collateral.balanceOf(address(this));
        _approveExact(lp.debtAsset, aavePool, lp.debtToCover);
        IAavePool(aavePool).liquidationCall(lp.collateralAsset, lp.debtAsset, lp.user, lp.debtToCover, false);
        _clearApproval(lp.debtAsset, aavePool); // Aave may repay less than debtToCover (close factor)
        uint256 received = collateral.balanceOf(address(this)) - before;
        if (received == 0) revert InsufficientOutput(0, 1);
        // Any unspent debt asset stays in the executor and counts toward the final profit check.
        return Holding(false, lp.collateralAsset, received);
    }

    function _hop(Hop memory hop, Holding memory h) internal returns (Holding memory) {
        if (!tokenAllowed[hop.tokenIn]) revert TokenNotAllowed(hop.tokenIn);
        if (!tokenAllowed[hop.tokenOut]) revert TokenNotAllowed(hop.tokenOut);

        if (hop.venue == Venue.UNIV4) return _hopV4(hop, h);

        if (h.inPM) h = _materialize(h);
        if (h.asset != hop.tokenIn) revert BrokenRoute();

        uint256 out;
        uint8 v = hop.venue;
        if (v == Venue.UNIV2) out = _swapV2(hop, h.amount);
        else if (v == Venue.AERODROME_V2 || v == Venue.CAMELOT_V2) out = _swapAerodrome(hop, h.amount);
        else if (v == Venue.UNIV3 || v == Venue.PANCAKE_V3 || v == Venue.SLIPSTREAM || v == Venue.ALGEBRA) out = _swapV3Like(hop, h.amount);
        else if (v == Venue.CURVE) out = _swapCurve(hop, h.amount);
        else if (v == Venue.BALANCER_V2) out = _swapBalancerV2(hop, h.amount);
        else if (v == Venue.ERC4626_DEPOSIT) out = _erc4626Deposit(hop, h.amount);
        else if (v == Venue.ERC4626_REDEEM) out = _erc4626Redeem(hop, h.amount);
        else revert UnknownVenue(v);

        if (out < hop.minOut) revert InsufficientOutput(out, hop.minOut);
        return Holding(false, hop.tokenOut, out);
    }

    // ===================================================================== venues

    function _swapV2(Hop memory hop, uint256 amountIn) internal returns (uint256 out) {
        VenueConfig memory cfg = _requireVenue(hop.venueKey, Venue.UNIV2);
        (address t0, address t1) = _sort(hop.tokenIn, hop.tokenOut);
        address pair = _create2(hop.venueKey, keccak256(abi.encodePacked(t0, t1)), cfg.initCodeHash);
        if (pair != hop.pool) revert PoolMismatch(pair, hop.pool);

        (uint256 r0, uint256 r1,) = IUniswapV2Pair(pair).getReserves();
        bool zeroForOne = hop.tokenIn == t0;
        (uint256 rIn, uint256 rOut) = zeroForOne ? (r0, r1) : (r1, r0);
        uint256 inWithFee = amountIn * (10_000 - cfg.feeBps);
        out = (inWithFee * rOut) / (rIn * 10_000 + inWithFee);

        IERC20(hop.tokenIn).safeTransfer(pair, amountIn);
        IUniswapV2Pair(pair).swap(zeroForOne ? 0 : out, zeroForOne ? out : 0, address(this), "");
    }

    /// @dev Aerodrome V2 and Camelot V2: both authenticated by their factory's lookup and priced by
    ///      the pair's own getAmountOut(amountIn, tokenIn) (Camelot fees are per pair and direction).
    function _swapAerodrome(Hop memory hop, uint256 amountIn) internal returns (uint256 out) {
        _requireVenue(hop.venueKey, hop.venue);
        address pool = hop.venue == Venue.CAMELOT_V2
            ? ICamelotFactory(hop.venueKey).getPair(hop.tokenIn, hop.tokenOut)
            : IAerodromeFactory(hop.venueKey).getPool(hop.tokenIn, hop.tokenOut, abi.decode(hop.data, (bool)));
        if (pool == address(0) || pool != hop.pool) revert PoolMismatch(pool, hop.pool);

        out = IAerodromePool(pool).getAmountOut(amountIn, hop.tokenIn);
        bool zeroForOne = hop.tokenIn < hop.tokenOut;
        IERC20(hop.tokenIn).safeTransfer(pool, amountIn);
        IAerodromePool(pool).swap(zeroForOne ? 0 : out, zeroForOne ? out : 0, address(this), "");
    }

    function _swapV3Like(Hop memory hop, uint256 amountIn) internal returns (uint256 out) {
        VenueConfig memory cfg = _requireVenue(hop.venueKey, hop.venue);
        (address t0, address t1) = _sort(hop.tokenIn, hop.tokenOut);

        address pool;
        if (hop.venue == Venue.SLIPSTREAM) {
            int24 tickSpacing = abi.decode(hop.data, (int24));
            pool = ISlipstreamFactory(hop.venueKey).getPool(t0, t1, tickSpacing);
        } else if (hop.venue == Venue.ALGEBRA) {
            pool = IAlgebraFactory(hop.venueKey).poolByPair(t0, t1);
        } else {
            uint24 fee = abi.decode(hop.data, (uint24));
            pool = _create2(hop.venueKey, keccak256(abi.encode(t0, t1, fee)), cfg.initCodeHash);
        }
        if (pool == address(0) || pool != hop.pool) revert PoolMismatch(pool, hop.pool);

        bool zeroForOne = hop.tokenIn == t0;
        _swapPool = pool;
        _swapToken = hop.tokenIn;
        _swapMaxIn = amountIn;
        (int256 a0, int256 a1) = IV3Pool(pool).swap(
            address(this),
            zeroForOne,
            int256(amountIn),
            zeroForOne ? MIN_SQRT_PRICE_PLUS_ONE : MAX_SQRT_PRICE_MINUS_ONE,
            ""
        );
        if (_swapPool != address(0)) revert CallbackNotConsumed();
        // Exact-in chaining requires the whole input to be consumed. A pool that runs out of
        // liquidity fills partially and would strand the remainder in the executor.
        if ((zeroForOne ? a0 : a1) != int256(amountIn)) revert PartialFill();
        int256 outDelta = zeroForOne ? a1 : a0;
        if (outDelta >= 0) revert InsufficientOutput(0, hop.minOut);
        out = uint256(-outDelta);
    }

    function _swapCurve(Hop memory hop, uint256 amountIn) internal returns (uint256 out) {
        if (!directPoolAllowed[hop.pool]) revert VenueNotAllowed(hop.pool);
        (int128 i, int128 j, bool uint256Indices) = abi.decode(hop.data, (int128, int128, bool));
        if (i < 0 || j < 0) revert BrokenRoute();
        ICurvePool pool = ICurvePool(hop.pool);
        if (pool.coins(uint256(int256(i))) != hop.tokenIn || pool.coins(uint256(int256(j))) != hop.tokenOut) {
            revert BrokenRoute();
        }

        uint256 before = IERC20(hop.tokenOut).balanceOf(address(this));
        _approveExact(hop.tokenIn, hop.pool, amountIn);
        if (uint256Indices) {
            ICurveCryptoPool(hop.pool).exchange(uint256(int256(i)), uint256(int256(j)), amountIn, hop.minOut);
        } else {
            pool.exchange(i, j, amountIn, hop.minOut);
        }
        _clearApproval(hop.tokenIn, hop.pool);
        out = IERC20(hop.tokenOut).balanceOf(address(this)) - before;
    }

    function _swapBalancerV2(Hop memory hop, uint256 amountIn) internal returns (uint256 out) {
        if (balancerV2Vault == address(0)) revert NotConfigured();
        bytes32 poolId = abi.decode(hop.data, (bytes32));
        uint256 before = IERC20(hop.tokenOut).balanceOf(address(this));
        _approveExact(hop.tokenIn, balancerV2Vault, amountIn);
        IBalancerV2Vault(balancerV2Vault).swap(
            IBalancerV2Vault.SingleSwap(poolId, 0, hop.tokenIn, hop.tokenOut, amountIn, ""),
            IBalancerV2Vault.FundManagement(address(this), false, payable(address(this)), false),
            hop.minOut,
            block.timestamp
        );
        _clearApproval(hop.tokenIn, balancerV2Vault);
        out = IERC20(hop.tokenOut).balanceOf(address(this)) - before;
    }

    function _erc4626Deposit(Hop memory hop, uint256 assets) internal returns (uint256 shares) {
        if (!directPoolAllowed[hop.pool] || hop.pool != hop.tokenOut) revert VenueNotAllowed(hop.pool);
        if (IERC4626Minimal(hop.pool).asset() != hop.tokenIn) revert BrokenRoute();
        uint256 before = IERC20(hop.pool).balanceOf(address(this));
        _approveExact(hop.tokenIn, hop.pool, assets);
        IERC4626Minimal(hop.pool).deposit(assets, address(this));
        _clearApproval(hop.tokenIn, hop.pool);
        shares = IERC20(hop.pool).balanceOf(address(this)) - before;
    }

    function _erc4626Redeem(Hop memory hop, uint256 shares) internal returns (uint256 assets) {
        if (!directPoolAllowed[hop.pool] || hop.pool != hop.tokenIn) revert VenueNotAllowed(hop.pool);
        if (IERC4626Minimal(hop.pool).asset() != hop.tokenOut) revert BrokenRoute();
        uint256 before = IERC20(hop.tokenOut).balanceOf(address(this));
        IERC4626Minimal(hop.pool).redeem(shares, address(this), address(this));
        assets = IERC20(hop.tokenOut).balanceOf(address(this)) - before;
    }

    // ===================================================================== Uniswap v4

    function _hopV4(Hop memory hop, Holding memory h) internal returns (Holding memory) {
        (PoolKey memory key, bytes memory hookData) = abi.decode(hop.data, (PoolKey, bytes));
        if (key.hooks != address(0) && !v4HookAllowed[key.hooks]) revert HookNotAllowed(key.hooks);

        bool zeroForOne;
        address inCur;
        address outCur;
        if (_currencyMatches(key.currency0, hop.tokenIn)) {
            (zeroForOne, inCur, outCur) = (true, key.currency0, key.currency1);
        } else if (_currencyMatches(key.currency1, hop.tokenIn)) {
            (zeroForOne, inCur, outCur) = (false, key.currency1, key.currency0);
        } else {
            revert BrokenRoute();
        }
        if (!_currencyMatches(outCur, hop.tokenOut)) revert BrokenRoute();

        // Consecutive v4 hops (and a v4 flash feeding a v4 hop) chain through PoolManager deltas
        // with zero token transfers. Otherwise pay the input in first.
        if (!(h.inPM && h.asset == inCur)) {
            if (h.inPM) h = _materialize(h);
            if (h.asset != hop.tokenIn) revert BrokenRoute();
            _v4Settle(inCur, h.amount);
        }

        int256 delta = IPoolManager(poolManager).swap(
            key,
            IPoolManager.SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(h.amount),
                sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_PLUS_ONE : MAX_SQRT_PRICE_MINUS_ONE
            }),
            hookData
        );
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        (int128 dIn, int128 dOut) = zeroForOne ? (d0, d1) : (d1, d0);
        // Reject partial fills and hooks that skim the input via return deltas.
        if (int256(dIn) != -int256(h.amount)) revert PartialFill();
        if (dOut <= 0) revert InsufficientOutput(0, hop.minOut);
        uint256 out = uint256(uint128(dOut));
        if (out < hop.minOut) revert InsufficientOutput(out, hop.minOut);
        return Holding(true, outCur, out);
    }

    /// @dev Repay a v4 flash of `owed` units of `currency`, netting against a final in-PM balance.
    function _v4CloseDebt(address currency, uint256 owed, Holding memory h) internal {
        if (h.inPM && h.asset == currency) {
            if (h.amount >= owed) {
                if (h.amount > owed) _v4Take(currency, h.amount - owed);
            } else {
                _ensureBalance(_erc20(currency), owed - h.amount);
                _v4Settle(currency, owed - h.amount);
            }
        } else {
            if (h.inPM) _materialize(h);
            _ensureBalance(_erc20(currency), owed);
            _v4Settle(currency, owed);
        }
    }

    function _materialize(Holding memory h) internal returns (Holding memory) {
        _v4Take(h.asset, h.amount);
        return Holding(false, _erc20(h.asset), h.amount);
    }

    /// @dev PoolManager currency -> the ERC-20 the executor holds it as.
    function _erc20(address currency) internal view returns (address) {
        return currency == address(0) ? wrappedNative : currency;
    }

    function _v4Take(address currency, uint256 amount) internal {
        IPoolManager(poolManager).take(currency, address(this), amount);
        if (currency == address(0)) IWETH9(wrappedNative).deposit{value: amount}();
    }

    function _v4Settle(address currency, uint256 amount) internal {
        IPoolManager pm = IPoolManager(poolManager);
        if (currency == address(0)) {
            IWETH9(wrappedNative).withdraw(amount);
            pm.sync(address(0));
            pm.settle{value: amount}();
        } else {
            pm.sync(currency);
            IERC20(currency).safeTransfer(poolManager, amount);
            pm.settle();
        }
    }

    function _currencyMatches(address currency, address token) internal view returns (bool) {
        return currency == token || (currency == address(0) && token == wrappedNative);
    }

    // ===================================================================== validation

    /// @return usesV4 whether a PoolManager unlock is needed (v4 flash or any v4 hop)
    function _validate(uint8 strategyId, Plan memory plan) internal view returns (bool usesV4) {
        if (plan.deadline < block.timestamp) revert Expired();
        if (plan.minProfit == 0) revert ZeroMinProfit();
        if (plan.flashAmount == 0) revert ZeroAmount();
        if (!tokenAllowed[plan.flashToken]) revert TokenNotAllowed(plan.flashToken);

        Hop[] memory hops = plan.hops;
        uint256 n = hops.length;
        if (n == 0 || n > MAX_HOPS) revert BadHopCount();

        uint8 src = plan.flashSource;
        usesV4 = src == FlashSource.UNIV4;
        bool has4626;
        bool hasBalancerV2;
        for (uint256 i; i < n; ++i) {
            uint8 v = hops[i].venue;
            if (v == Venue.UNIV4) usesV4 = true;
            else if (v == Venue.ERC4626_DEPOSIT || v == Venue.ERC4626_REDEEM) has4626 = true;
            else if (v == Venue.BALANCER_V2) hasBalancerV2 = true;
            if (i > 0 && hops[i - 1].tokenOut != hops[i].tokenIn) revert BrokenRoute();
        }
        if (hops[n - 1].tokenOut != plan.flashToken) revert BrokenRoute();

        if (strategyId == Strategy.CROSS_DEX) {
            if (n != 2 || hops[0].tokenIn != plan.flashToken) revert BadStrategy();
        } else if (strategyId == Strategy.TRIANGULAR) {
            // 3- or 4-hop loop through distinct tokens (each token entered once).
            if (n < 3 || n > 4 || hops[0].tokenIn != plan.flashToken) revert BadStrategy();
            for (uint256 i; i < n; ++i) {
                for (uint256 j = i + 1; j < n; ++j) {
                    if (hops[i].tokenIn == hops[j].tokenIn) revert BadStrategy();
                }
            }
        } else if (strategyId == Strategy.ERC4626) {
            if (n < 2 || n > 4 || !has4626 || hops[0].tokenIn != plan.flashToken) revert BadStrategy();
        } else if (strategyId == Strategy.LIQUIDATION) {
            if (aavePool == address(0)) revert NotConfigured();
            LiquidationParams memory lp = abi.decode(plan.extra, (LiquidationParams));
            if (lp.debtAsset != plan.flashToken || lp.collateralAsset == lp.debtAsset) revert BadStrategy();
            if (!tokenAllowed[lp.collateralAsset]) revert TokenNotAllowed(lp.collateralAsset);
            if (hops[0].tokenIn != lp.collateralAsset || lp.debtToCover == 0) revert BadStrategy();
        } else if (strategyId == Strategy.MORPHO_LIQUIDATION) {
            if (morpho == address(0)) revert NotConfigured();
            // Collateral is sold inside Morpho's callback, outside any PoolManager unlock.
            if (src != FlashSource.NONE || usesV4) revert BadStrategy();
            MorphoLiquidationParams memory mlp = abi.decode(plan.extra, (MorphoLiquidationParams));
            address coll = mlp.market.collateralToken;
            if (mlp.market.loanToken != plan.flashToken || coll == plan.flashToken) revert BadStrategy();
            if (!tokenAllowed[coll]) revert TokenNotAllowed(coll);
            if (hops[0].tokenIn != coll) revert BadStrategy();
        } else {
            revert BadStrategy();
        }

        if (src > FlashSource.MORPHO) revert BadFlashSource();
        if (src != FlashSource.NONE && _flashProvider(src) == address(0)) revert NotConfigured();
        if (plan.flashNative && (src != FlashSource.UNIV4 || plan.flashToken != wrappedNative)) {
            revert BadFlashSource();
        }
        // Balancer V2's vault is nonReentrant: it cannot be used for a swap inside its own flash loan.
        if (src == FlashSource.BALANCER_V2 && hasBalancerV2) revert FlashVenueConflict();
        if (usesV4 && poolManager == address(0)) revert NotConfigured();
    }

    function _flashProvider(uint8 src) internal view returns (address) {
        if (src == FlashSource.UNIV4) return poolManager;
        if (src == FlashSource.BALANCER_V2) return balancerV2Vault;
        if (src == FlashSource.BALANCER_V3) return balancerV3Vault;
        if (src == FlashSource.MORPHO) return morpho;
        return aavePool;
    }

    function _decodeFlashData(bytes calldata data) internal pure returns (uint8 strategyId, Plan memory plan) {
        strategyId = uint8(data[0]);
        plan = abi.decode(data[1:], (Plan));
    }

    function _hasV4Hop(Plan memory plan) internal pure returns (bool) {
        for (uint256 i; i < plan.hops.length; ++i) {
            if (plan.hops[i].venue == Venue.UNIV4) return true;
        }
        return false;
    }

    // ===================================================================== helpers

    function _arm(address caller, bytes memory data) internal {
        _expectedCaller = caller;
        _expectedDataHash = keccak256(data);
    }

    function _consumeArm(bytes calldata data) internal {
        if (_status != 1 || msg.sender != _expectedCaller || keccak256(data) != _expectedDataHash) {
            revert UnauthorizedCallback();
        }
        _expectedCaller = address(0);
        _expectedDataHash = bytes32(0);
    }

    function _requireVenue(address key, uint8 kind) internal view returns (VenueConfig memory cfg) {
        cfg = _venues[key];
        if (cfg.kind != kind) revert VenueNotAllowed(key);
    }

    function _ensureBalance(address token, uint256 needed) internal view {
        uint256 available = IERC20(token).balanceOf(address(this));
        if (available < needed) revert RepaymentShortfall(token, needed, available);
    }

    function _approveExact(address token, address spender, uint256 amount) internal {
        IERC20(token).forceApprove(spender, amount);
    }

    /// @dev Cheap when the spender pulled the exact amount (allowance already 0).
    function _clearApproval(address token, address spender) internal {
        if (IERC20(token).allowance(address(this), spender) != 0) IERC20(token).forceApprove(spender, 0);
    }

    function _sort(address a, address b) internal pure returns (address, address) {
        return a < b ? (a, b) : (b, a);
    }

    function _create2(address deployer, bytes32 salt, bytes32 initCodeHash) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(hex"ff", deployer, salt, initCodeHash)))));
    }

    // ===================================================================== admin

    function venues(address key) external view returns (VenueConfig memory) {
        return _venues[key];
    }

    function setOperator(address operator, bool allowed) external onlyOwner {
        isOperator[operator] = allowed;
        emit OperatorSet(operator, allowed);
    }

    function setTokens(address[] calldata tokens, bool allowed) external onlyOwner {
        for (uint256 i; i < tokens.length; ++i) {
            tokenAllowed[tokens[i]] = allowed;
            emit TokenAllowedSet(tokens[i], allowed);
        }
    }

    function setDirectPools(address[] calldata pools, bool allowed) external onlyOwner {
        for (uint256 i; i < pools.length; ++i) {
            directPoolAllowed[pools[i]] = allowed;
            emit DirectPoolSet(pools[i], allowed);
        }
    }

    function setV4Hooks(address[] calldata hooks, bool allowed) external onlyOwner {
        for (uint256 i; i < hooks.length; ++i) {
            v4HookAllowed[hooks[i]] = allowed;
            emit V4HookSet(hooks[i], allowed);
        }
    }

    /// @param kind Venue.UNIV2..Venue.SLIPSTREAM, or 0 to remove.
    function setVenue(address key, uint8 kind, uint16 feeBps, bytes32 initCodeHash) external onlyOwner {
        if ((kind > Venue.SLIPSTREAM && kind < Venue.ALGEBRA) || kind > Venue.CAMELOT_V2 || feeBps >= 10_000) {
            revert UnknownVenue(kind);
        }
        _venues[key] = VenueConfig(kind, feeBps, initCodeHash);
        emit VenueSet(key, kind, feeBps, initCodeHash);
    }

    /// @notice One-step handover from the deploying wallet to the owner wallet at the end of the deploy
    ///         script, so the owner wallet has nothing to accept. Only callable while the deploying
    ///         wallet is still the owner; after that, only the two-step transferOwnership works.
    function handOverFromDeployer(address newOwner) external onlyOwner {
        if (msg.sender != _deployer) revert OwnableUnauthorizedAccount(msg.sender);
        if (newOwner == address(0) || newOwner == msg.sender) revert OwnableInvalidOwner(newOwner);
        _transferOwnership(newOwner);
    }

    /// @notice Owner can pause/unpause; operators can only pause (incident response from the hot wallet).
    function setPaused(bool paused_) external {
        if (msg.sender != owner() && !(paused_ && isOperator[msg.sender])) revert NotOperator();
        paused = paused_;
        emit PausedSet(paused_);
    }

    /// @param below refill when the operator holds less than this (wei); @param to refill up to this.
    function setTopUp(uint128 below, uint128 to) external onlyOwner {
        if (below > to) revert BadTopUp();
        topUpBelow = below;
        topUpTo = to;
        emit TopUpSet(below, to);
    }

    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        IERC20(token).safeTransfer(to, amount);
    }

    function withdrawNative(address payable to, uint256 amount) external onlyOwner {
        (bool ok,) = to.call{value: amount}("");
        require(ok, "native transfer failed");
    }
}
