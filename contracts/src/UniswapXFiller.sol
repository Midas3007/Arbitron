// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {
    IWETH9,
    IAlgebraFactory,
    ICamelotFactory,
    IUniswapV2Pair,
    IAerodromePool,
    IAerodromeFactory,
    IV3Pool,
    ISlipstreamFactory
} from "./interfaces/IExternal.sol";
import {FlashSource, Venue, Hop, Plan, PriceCheck, VenueConfig} from "./libraries/ExecutorTypes.sol";

// ------------------------------------------------------------------ UniswapX types (reactor ABI)

struct SignedOrder {
    bytes order;
    bytes sig;
}

struct OrderInfo {
    address reactor;
    address swapper;
    uint256 nonce;
    uint256 deadline;
    address additionalValidationContract;
    bytes additionalValidationData;
}

struct InputToken {
    address token;
    uint256 amount;
    uint256 maxAmount;
}

struct OutputToken {
    address token;
    uint256 amount;
    address recipient;
}

struct ResolvedOrder {
    OrderInfo info;
    InputToken input;
    OutputToken[] outputs;
    bytes sig;
    bytes32 hash;
}

interface IReactor {
    function executeWithCallback(SignedOrder calldata order, bytes calldata callbackData) external payable;
}

/// @notice Read-only view of the UnifiedExecutor's allowlists (the one place the owner allows tokens and venues).
interface IExecutorRegistry {
    function tokenAllowed(address token) external view returns (bool);
    function venues(address key) external view returns (VenueConfig memory);
}

/// @title UniswapXFiller
/// @notice Fills UniswapX orders and makes the other side of each fill in on-chain pools, in one transaction.
///
///   execute(UNISWAPX, abi.encode(Plan)) -> reactor.executeWithCallback(order)
///     reactor sends us the order's input tokens, then calls reactorCallback:
///       input -> plan.hops -> output token; approve the reactor for exactly what the order owes
///     reactor pulls what the swapper is owed
///   profit (what is left of the output token) must be >= plan.minProfit, else everything reverts.
///
/// Same interface and event as UnifiedExecutor, so the bot's simulation, gas floor, bidding and signer
/// handle it unchanged. Holds no float: profit goes to the owner in the same transaction.
/// Plan fields: flashSource NONE; flashToken = the token profit is measured in (the order's output token,
/// or WETH for native-ETH outputs); flashAmount = expected input (informational); hops = input -> flashToken;
/// extra = abi.encode(address reactor, bytes order, bytes sig).
contract UniswapXFiller is Ownable2Step {
    using SafeERC20 for IERC20;

    uint8 public constant STRATEGY_UNISWAPX = 5;
    uint256 internal constant MAX_HOPS = 4;
    uint256 internal constant MAX_CHECKS = 4;
    uint160 internal constant MIN_SQRT_PRICE_PLUS_ONE = 4295128740;
    uint160 internal constant MAX_SQRT_PRICE_MINUS_ONE = 1461446703485210103287273052203988822378723970341;

    address public immutable wrappedNative;
    IExecutorRegistry public registry;
    mapping(address => bool) public isOperator;
    mapping(address => bool) public reactorAllowed;
    bool public paused;

    // per-trade state (cleared before the trade ends)
    uint8 private _status;
    address private _reactor;
    bytes32 private _planHash;
    address private _swapPool;
    address private _swapToken;
    uint256 private _swapMaxIn;

    event Executed(uint8 indexed strategyId, uint8 indexed flashSource, address indexed token, uint256 profit);
    event OperatorSet(address indexed operator, bool allowed);
    event ReactorSet(address indexed reactor, bool allowed);
    event RegistrySet(address indexed registry);
    event PausedSet(bool paused);

    error NotOperator();
    error IsPaused();
    error Reentrancy();
    error Expired();
    error ZeroMinProfit();
    error BadStrategy();
    error BadHopCount();
    error BrokenRoute();
    error BadOrder();
    error ReactorNotAllowed(address reactor);
    error TokenNotAllowed(address token);
    error VenueNotAllowed(address key);
    error UnknownVenue(uint8 venue);
    error PoolMismatch(address expected, address given);
    error UnauthorizedCallback();
    error ExcessivePayment();
    error CallbackNotConsumed();
    error PartialFill();
    error InsufficientOutput(uint256 got, uint256 needed);
    error InsufficientProfit(uint256 balanceBefore, uint256 balanceAfter, uint256 minProfit);
    error TooManyChecks();
    error GapGone(address pool, uint256 sqrtPriceX96, uint256 min, uint256 max);
    error NativeSendFailed();
    error ZeroAddress();

    modifier onlyOperator() {
        if (!isOperator[msg.sender]) revert NotOperator();
        _;
    }

    constructor(address owner_, address operator_, address registry_, address wrappedNative_, address reactor_)
        Ownable(owner_)
    {
        if (registry_ == address(0) || wrappedNative_ == address(0) || reactor_ == address(0)) revert ZeroAddress();
        wrappedNative = wrappedNative_;
        registry = IExecutorRegistry(registry_);
        emit RegistrySet(registry_);
        reactorAllowed[reactor_] = true;
        emit ReactorSet(reactor_, true);
        if (operator_ != address(0)) {
            isOperator[operator_] = true;
            emit OperatorSet(operator_, true);
        }
    }

    /// @notice Only native ETH we unwrap ourselves, or a reactor's refund, is accepted.
    receive() external payable {
        if (msg.sender != wrappedNative && !reactorAllowed[msg.sender]) revert UnauthorizedCallback();
    }

    // ===================================================================== entry point

    /// @param strategyId STRATEGY_UNISWAPX
    /// @param payload    abi.encode(Plan)
    /// @return profit    Gain in plan.flashToken (>= plan.minProfit, else the call reverts).
    function execute(uint8 strategyId, bytes calldata payload) external onlyOperator returns (uint256 profit) {
        if (paused) revert IsPaused();
        if (_status != 0) revert Reentrancy();
        _status = 1;

        Plan memory plan = abi.decode(payload, (Plan));
        _checkPrices(plan.checks); // cheapest exit when the pools already moved
        if (strategyId != STRATEGY_UNISWAPX) revert BadStrategy();
        _validate(plan);
        (address reactor, bytes memory order, bytes memory sig) = abi.decode(plan.extra, (address, bytes, bytes));
        if (!reactorAllowed[reactor]) revert ReactorNotAllowed(reactor);

        IERC20 token = IERC20(plan.flashToken);
        uint256 balanceBefore = token.balanceOf(address(this));

        _reactor = reactor;
        _planHash = keccak256(payload);
        IReactor(reactor).executeWithCallback(SignedOrder(order, sig), payload);
        if (_reactor != address(0)) revert CallbackNotConsumed();
        _clearApproval(plan.flashToken, reactor);

        uint256 balanceAfter = token.balanceOf(address(this));
        if (balanceAfter < balanceBefore + plan.minProfit) {
            revert InsufficientProfit(balanceBefore, balanceAfter, plan.minProfit);
        }
        profit = balanceAfter - balanceBefore;
        token.safeTransfer(owner(), profit);
        emit Executed(strategyId, FlashSource.NONE, plan.flashToken, profit);
        _status = 0;
    }

    /// @notice UniswapX reactor callback: we now hold the order's input; deliver its outputs.
    function reactorCallback(ResolvedOrder[] calldata resolved, bytes calldata callbackData) external {
        if (_status != 1 || msg.sender != _reactor || keccak256(callbackData) != _planHash) {
            revert UnauthorizedCallback();
        }
        _reactor = address(0);
        if (resolved.length != 1) revert BadOrder();
        ResolvedOrder calldata o = resolved[0];
        Plan memory plan = abi.decode(callbackData, (Plan));

        // Input -> output through the plan's pools (exact-in, chained).
        if (o.input.token != plan.hops[0].tokenIn) revert BrokenRoute();
        uint256 amount = o.input.amount;
        if (IERC20(o.input.token).balanceOf(address(this)) < amount) revert BadOrder();
        uint256 n = plan.hops.length;
        for (uint256 i; i < n; ++i) {
            amount = _hop(plan.hops[i], amount);
        }

        // Every output must be the profit token (or native ETH when the profit token is WETH).
        uint256 owedToken;
        uint256 owedNative;
        uint256 m = o.outputs.length;
        if (m == 0) revert BadOrder();
        for (uint256 i; i < m; ++i) {
            address t = o.outputs[i].token;
            if (t == plan.flashToken) owedToken += o.outputs[i].amount;
            else if (t == address(0) && plan.flashToken == wrappedNative) owedNative += o.outputs[i].amount;
            else revert BadOrder();
        }
        if (owedNative != 0) {
            IWETH9(wrappedNative).withdraw(owedNative);
            (bool ok,) = msg.sender.call{value: owedNative}("");
            if (!ok) revert NativeSendFailed();
        }
        if (owedToken != 0) IERC20(plan.flashToken).forceApprove(msg.sender, owedToken);
        // The reactor pulls owedToken after this returns; execute() then checks what is left.
    }

    // ===================================================================== validation

    function _validate(Plan memory plan) internal view {
        if (plan.deadline < block.timestamp) revert Expired();
        if (plan.minProfit == 0) revert ZeroMinProfit();
        if (plan.flashSource != FlashSource.NONE || plan.flashNative) revert BadStrategy();
        if (!registry.tokenAllowed(plan.flashToken)) revert TokenNotAllowed(plan.flashToken);
        uint256 n = plan.hops.length;
        if (n == 0 || n > MAX_HOPS) revert BadHopCount();
        for (uint256 i; i < n; ++i) {
            if (i > 0 && plan.hops[i - 1].tokenOut != plan.hops[i].tokenIn) revert BrokenRoute();
        }
        if (plan.hops[n - 1].tokenOut != plan.flashToken) revert BrokenRoute();
    }

    function _checkPrices(PriceCheck[] memory checks) internal view {
        uint256 n = checks.length;
        if (n > MAX_CHECKS) revert TooManyChecks();
        for (uint256 i; i < n; ++i) {
            PriceCheck memory c = checks[i];
            (bool ok, bytes memory ret) = c.pool.staticcall{gas: 10_000}(abi.encodeWithSelector(0x3850c7bd)); // slot0()
            uint256 sqrtP = ok && ret.length >= 32 ? abi.decode(ret, (uint256)) : 0;
            if (sqrtP < c.minSqrtPriceX96 || sqrtP > c.maxSqrtPriceX96) {
                revert GapGone(c.pool, sqrtP, c.minSqrtPriceX96, c.maxSqrtPriceX96);
            }
        }
    }

    // ===================================================================== swaps

    function _hop(Hop memory hop, uint256 amountIn) internal returns (uint256 out) {
        if (!registry.tokenAllowed(hop.tokenIn)) revert TokenNotAllowed(hop.tokenIn);
        if (!registry.tokenAllowed(hop.tokenOut)) revert TokenNotAllowed(hop.tokenOut);
        uint8 v = hop.venue;
        if (v == Venue.UNIV2) out = _swapV2(hop, amountIn);
        else if (v == Venue.AERODROME_V2 || v == Venue.CAMELOT_V2) out = _swapAerodrome(hop, amountIn);
        else if (v == Venue.UNIV3 || v == Venue.PANCAKE_V3 || v == Venue.SLIPSTREAM || v == Venue.ALGEBRA) out = _swapV3Like(hop, amountIn);
        else revert UnknownVenue(v);
        if (out < hop.minOut) revert InsufficientOutput(out, hop.minOut);
    }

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
            pool = ISlipstreamFactory(hop.venueKey).getPool(t0, t1, abi.decode(hop.data, (int24)));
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
            address(this), zeroForOne, int256(amountIn), zeroForOne ? MIN_SQRT_PRICE_PLUS_ONE : MAX_SQRT_PRICE_MINUS_ONE, ""
        );
        if (_swapPool != address(0)) revert CallbackNotConsumed();
        if ((zeroForOne ? a0 : a1) != int256(amountIn)) revert PartialFill();
        int256 outDelta = zeroForOne ? a1 : a0;
        if (outDelta >= 0) revert InsufficientOutput(0, hop.minOut);
        out = uint256(-outDelta);
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        _v3Callback(amount0Delta, amount1Delta);
    }

    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        _v3Callback(amount0Delta, amount1Delta);
    }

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

    // ===================================================================== helpers

    function _requireVenue(address key, uint8 kind) internal view returns (VenueConfig memory cfg) {
        cfg = registry.venues(key);
        if (cfg.kind != kind) revert VenueNotAllowed(key);
    }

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

    function setOperator(address operator, bool allowed) external onlyOwner {
        if (operator == address(0)) revert ZeroAddress();
        isOperator[operator] = allowed;
        emit OperatorSet(operator, allowed);
    }

    function setReactor(address reactor, bool allowed) external onlyOwner {
        if (reactor == address(0)) revert ZeroAddress();
        reactorAllowed[reactor] = allowed;
        emit ReactorSet(reactor, allowed);
    }

    function setRegistry(address registry_) external onlyOwner {
        if (registry_ == address(0)) revert ZeroAddress();
        registry = IExecutorRegistry(registry_);
        emit RegistrySet(registry_);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    /// @notice Sweep anything left here (there should never be anything) to the owner.
    function rescue(address token) external onlyOwner {
        if (token == address(0)) {
            (bool ok,) = owner().call{value: address(this).balance}("");
            if (!ok) revert NativeSendFailed();
        } else {
            IERC20(token).safeTransfer(owner(), IERC20(token).balanceOf(address(this)));
        }
    }
}
