/**
 * Zero-RPC local swap decoder and state predictor for sequencer-feed transactions.
 *
 * On Arbitrum (and any chain with a pre-block transaction feed), waiting for an RPC's
 * `eth_simulateV1` adds 50-300 ms and fails completely on free public RPCs that disable
 * `eth_simulateV1` or throttle callers. Since we already hold exact live pool state and
 * verified-to-the-wei local AMM math (V2, V3, Pancake V3, Slipstream, Algebra, V4), we can
 * decode standard router and direct-pool calldata locally in <0.2 ms and compute the exact
 * post-swap pool state with zero RPC calls.
 *
 * Conservative by design:
 *  - Only exact-input swaps with concrete amounts (or deterministically chained outputs) are predicted.
 *  - Unknown commands, exact-out swaps, or ambiguous pool lookups return `{ kind: 'unsupported' }`.
 *  - Slippage failures (`amountOut < amountOutMinimum`) return `{ kind: 'reverts' }` so we never
 *    trade behind a reverting swap or waste an RPC call simulating it.
 */
import { decodeAbiParameters, decodeFunctionData, parseAbi, zeroAddress, type Address, type Hex } from 'viem';
import type { ChainProtocols } from '../config/types.js';
import { directionOf, simulatePoolSwap, type Pool, type PoolState } from '../venues/pools.js';
import { v4PoolId } from './stateReader.js';

export type LocalDecodeResult =
  | { kind: 'predicted'; updates: Map<string, PoolState> }
  | { kind: 'reverts'; reason: string }
  | { kind: 'no-op' }
  | { kind: 'unsupported' };

export interface RawFeedTxInput {
  to: Address | null;
  data: Hex;
  value: bigint;
}

const CONTRACT_BALANCE = 1n << 255n;
const ONE_FOR_ZERO_MASK = 1n << 255n;
const ADDR_MASK = (1n << 160n) - 1n;
const ZERO_ADDR = zeroAddress.toLowerCase();
/** Universal Router Constants.ADDRESS_THIS sentinel (recipient = router itself). */
const UR_ADDRESS_THIS = '0x0000000000000000000000000000000000000002';
const MAX_EVAL_DEPTH = 5;

const ROUTER_ABI = parseAbi([
  // Multicall wrappers (SwapRouter, SwapRouter02, PancakeSmartRouter)
  'function multicall(bytes[] data)',
  'function multicall(uint256 deadline, bytes[] data)',
  'function multicall(bytes32 previousBlockhash, bytes[] data)',
  // Universal Router
  'function execute(bytes commands, bytes[] inputs, uint256 deadline)',
  'function execute(bytes commands, bytes[] inputs)',
  // ERC-4337 EntryPoint v0.7 & v0.8 (PackedUserOperation)
  'function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)',
  // ERC-4337 EntryPoint v0.6 (UserOperation)
  'function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, uint256 callGasLimit, uint256 verificationGasLimit, uint256 preVerificationGas, uint256 maxFeePerGas, uint256 maxPriorityFeePerGas, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)',
  // ERC-7579 Modular Smart Account (Kernel v3, Biconomy Nexus, Safe7579, etc.)
  'function execute(bytes32 mode, bytes executionCalldata)',
  // SimpleAccount / LightAccount / Kernel v2 / Coinbase Smart Wallet
  'function execute(address dest, uint256 value, bytes func)',
  'function executeBatch(address[] dest, bytes[] func)',
  'function executeBatch(address[] dest, uint256[] value, bytes[] func)',
  'function executeBatch((address target, uint256 value, bytes data)[] calls)',
  // 1inch AggregationRouter V4/V5 direct Uniswap V3 pool swaps
  'function uniswapV3Swap(uint256 amount, uint256 minReturn, uint256[] pools)',
  'function uniswapV3SwapTo(address recipient, uint256 amount, uint256 minReturn, uint256[] pools)',
  'function uniswapV3SwapToWithPermit(address recipient, address srcToken, uint256 amount, uint256 minReturn, uint256[] pools, bytes permit)',
  // SwapRouter02 / PancakeSmartRouter exactInputSingle (7 fields)
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)',
  // SwapRouter v1 exactInputSingle (8 fields, with deadline)
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)',
  // Camelot V3 / Algebra exactInputSingle (7 fields, dynamic fee — no fee param)
  'function exactInputSingle((address tokenIn, address tokenOut, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 limitSqrtPrice) params)',
  // Aerodrome Slipstream exactInputSingle (8 fields, keyed by int24 tickSpacing instead of uint24 fee)
  'function exactInputSingle((address tokenIn, address tokenOut, int24 tickSpacing, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)',
  // SwapRouter02 exactInput (4 fields)
  'function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params)',
  // SwapRouter v1 / Algebra exactInput (5 fields, with deadline)
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params)',
  // SwapRouter02 V2 swap
  'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to)',
  // UniswapV2Router02 / SushiV2 / CamelotV2
  'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
  'function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline)',
  'function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
  // Direct V3-style / Algebra pool swap
  'function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data)',
  // Benign SwapRouter02 / PeripheryPayments / ERC-20 / WETH inner batch helpers (never mutate pool state)
  'function wrapETH(uint256 value)',
  'function unwrapWETH9(uint256 amountMinimum)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient)',
  'function unwrapWETH9WithFee(uint256 amountMinimum, address recipient, uint256 feeBips, address feeRecipient)',
  'function refundETH()',
  'function sweepToken(address token, uint256 amountMinimum)',
  'function sweepToken(address token, uint256 amountMinimum, address recipient)',
  'function sweepTokenWithFee(address token, uint256 amountMinimum, address recipient, uint256 feeBips, address feeRecipient)',
  'function pull(address token, uint256 value)',
  'function selfPermit(address token, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
  'function selfPermitIfNecessary(address token, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
  'function selfPermitAllowed(address token, uint256 nonce, uint256 expiry, uint8 v, bytes32 r, bytes32 s)',
  'function selfPermitAllowedIfNecessary(address token, uint256 nonce, uint256 expiry, uint8 v, bytes32 r, bytes32 s)',
  'function approveMax(address token)',
  'function approveMaxMinusOne(address token)',
  'function approveZeroThenMax(address token)',
  'function approveZeroThenMaxMinusOne(address token)',
  'function approve(address spender, uint256 amount)',
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function transfer(address to, uint256 amount)',
  'function transferFrom(address from, address to, uint256 amount)',
  'function deposit()',
  'function withdraw(uint256 wad)',
]);

const BENIGN_MULTICALL_FNS = new Set<string>([
  'wrapETH',
  'unwrapWETH9',
  'unwrapWETH9WithFee',
  'refundETH',
  'sweepToken',
  'sweepTokenWithFee',
  'pull',
  'selfPermit',
  'selfPermitIfNecessary',
  'selfPermitAllowed',
  'selfPermitAllowedIfNecessary',
  'approveMax',
  'approveMaxMinusOne',
  'approveZeroThenMax',
  'approveZeroThenMaxMinusOne',
  'approve',
  'transfer',
  'transferFrom',
  'deposit',
  'withdraw',
]);

/** Universal Router command IDs (low 6 bits; bit 0x80 is FLAG_ALLOW_REVERT — Uniswap Commands.sol). */
const UR_CMD = {
  V3_SWAP_EXACT_IN: 0x00,
  V3_SWAP_EXACT_OUT: 0x01,
  PERMIT2_TRANSFER_FROM: 0x02,
  PERMIT2_PERMIT_BATCH: 0x03,
  SWEEP: 0x04,
  TRANSFER: 0x05,
  PAY_PORTION: 0x06,
  PAY_PORTION_FULL_PRECISION: 0x07,
  V2_SWAP_EXACT_IN: 0x08,
  V2_SWAP_EXACT_OUT: 0x09,
  PERMIT2_PERMIT: 0x0a,
  WRAP_ETH: 0x0b,
  UNWRAP_WETH: 0x0c,
  PERMIT2_TRANSFER_FROM_BATCH: 0x0d,
  BALANCE_CHECK_ERC20: 0x0e,
  V4_SWAP: 0x10,
  EXECUTE_SUB_PLAN: 0x21,
} as const;

/** Uniswap V4 Universal Router Actions (v4-periphery Actions.sol). */
const V4_ACTION = {
  SWAP_EXACT_IN_SINGLE: 0x06,
  SWAP_EXACT_IN: 0x07,
  SWAP_EXACT_OUT_SINGLE: 0x08,
  SWAP_EXACT_OUT: 0x09,
  SETTLE: 0x0b,
  SETTLE_ALL: 0x0c,
  SETTLE_PAIR: 0x0d,
  TAKE: 0x0e,
  TAKE_ALL: 0x0f,
  TAKE_PORTION: 0x10,
  TAKE_PAIR: 0x11,
  CLOSE_CURRENCY: 0x12,
  CLEAR_OR_TAKE: 0x13,
  SWEEP: 0x14,
  WRAP: 0x15,
  UNWRAP: 0x16,
} as const;

/** Universal Router benign non-swap commands that don't invalidate local prediction. */
const BENIGN_UR_CMDS = new Set<number>([
  UR_CMD.PERMIT2_PERMIT_BATCH,
  UR_CMD.SWEEP,
  UR_CMD.TRANSFER,
  UR_CMD.PAY_PORTION,
  UR_CMD.PAY_PORTION_FULL_PRECISION,
  UR_CMD.PERMIT2_PERMIT,
  UR_CMD.UNWRAP_WETH,
  UR_CMD.PERMIT2_TRANSFER_FROM_BATCH,
  UR_CMD.BALANCE_CHECK_ERC20,
]);

const BENIGN_V4_ACTIONS = new Set<number>([
  V4_ACTION.SETTLE,
  V4_ACTION.SETTLE_ALL,
  V4_ACTION.SETTLE_PAIR,
  V4_ACTION.TAKE,
  V4_ACTION.TAKE_ALL,
  V4_ACTION.TAKE_PORTION,
  V4_ACTION.TAKE_PAIR,
  V4_ACTION.CLOSE_CURRENCY,
  V4_ACTION.CLEAR_OR_TAKE,
  V4_ACTION.SWEEP,
  V4_ACTION.UNWRAP,
]);

const lc = (a: string) => a.toLowerCase();
const pairKey = (a: string, b: string) => (lc(a) < lc(b) ? `${lc(a)}:${lc(b)}` : `${lc(b)}:${lc(a)}`);

/** Known Uniswap Universal Router addresses across Arbitrum & Base (v1 + v1.2 + v2). */
const KNOWN_UNIVERSAL_ROUTERS = new Set<string>([
  '0xa51afafe0263b40edaef0df8781ea9aa03e381a3', // Arbitrum UniversalRouter v2
  '0x2d01411773c8c24805306e89a41f7855c3c4fe65', // Arbitrum UniversalRouter v2 deployment
  '0x5e325eda8064b456f4781070c0738d849c824258', // Arbitrum UniversalRouter v1.2
  '0xec8b0f7ffe3ae75d7ffab09429e3675bb63503e4', // Arbitrum UniversalRouter v1
  '0x6ff5693b99212da76ad316178a184ab56d299b43', // Base UniversalRouter v2
  '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad', // Base UniversalRouter v1.2
]);

/** Known PancakeSwap V3/SmartRouter addresses across Arbitrum & Base. */
const KNOWN_PANCAKE_ROUTERS = new Set<string>([
  '0x32226588378236fd0c7c4053999f88ac0e5cac77', // PancakeSwap SmartRouter (Arbitrum)
  '0x1b81d678ffb9c0263b24a97847620c99d213eb14', // PancakeSwap V3 SwapRouter
]);

/** Major DEX aggregators & AA entrypoints whose large swaps move pools and benefit from selective pre-block eth_simulateV1. */
export const KNOWN_AGGREGATOR_ROUTERS: ReadonlySet<string> = new Set<string>([
  '0x111111125421ca6dc452d289314280a0f8842a65', // 1inch v6
  '0x1111111254eeb25477b68fb85ed929f73a960582', // 1inch v5
  '0x1111111254fb6c44bac0bed2854e76f90643097d', // 1inch v4
  '0xa669e7a0d4b3e4fa48af2de86bd4cd7126be4e13', // Odos v2 (Arbitrum)
  '0x19ceead7105607cd444f5ad10dd51356436095a1', // Odos v2 (Base)
  '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', // KyberSwap MetaRouter
  '0xdef171fe48cf0115b1d80b88dc8eab59176fee57', // ParaSwap Augustus v5
  '0x6a000f20005980200259b80c5102003040001068', // ParaSwap Augustus v6
  '0x0000000000001ff3684f28c67538d4d072c22734', // 0x AllowanceHolder
  '0xdef1c0ded9bec7f1a1670819833240f027b25eff', // 0x Exchange Proxy
  '0x6352a56caadc4f1e25cd6c75970fa768a3304e64', // OpenOcean v2
  '0x9dda6ef3d919c9bc8885d5560999a3640431e8e6', // MetaMask Swap Router
  '0xb300000b72deaeb607a12d5f54773d1c19c7028d', // Arbitrum major DEX router
  '0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae', // LI.FI Diamond
  '0x000000000022d473030f116ddee9f6b43ac78ba3', // Permit2 / routed swaps
  '0x0000000071727de22e5e9d8baf0edac6f37da032', // ERC-4337 EntryPoint v0.7
  '0x4337084d9e255ff0702461cf8895ce9e3b5ff108', // ERC-4337 EntryPoint v0.8
  '0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789', // ERC-4337 EntryPoint v0.6
  '0x2d01411773c8c24805306e89a41f7855c3c4fe65', // Arbitrum UniversalRouter v2 deployment
  '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45', // Uniswap SwapRouter02 (Arbitrum)
  '0x2626664c2603336e57b271c5c0b26f421741e481', // Uniswap SwapRouter02 (Base)
  '0x1f721e2e82f6676fce4ea07a59a7cf0987a89f5b', // Camelot V3 Router
  '0x32226588378236fd0c7c4053999f88ac0e5cac77', // PancakeSwap SmartRouter (Arbitrum)
  '0x1b81d678ffb9c0263b24a97847620c99d213eb14', // PancakeSwap V3 Router
]);

interface V3Hop {
  tokenIn: Address;
  tokenOut: Address;
  fee: number;
}

/** Decodes a packed Uniswap V3 path: token0 (20B) + fee (3B) + token1 (20B) [+ fee (3B) + token2 (20B)...]. */
export function decodeV3Path(path: Hex): V3Hop[] | null {
  const hex = path.slice(2);
  // Minimum 1 hop = 20 + 3 + 20 = 43 bytes = 86 hex chars; each additional hop adds 23 bytes = 46 hex chars.
  if (hex.length < 86 || (hex.length - 40) % 46 !== 0) return null;
  const hops: V3Hop[] = [];
  for (let off = 0; off + 86 <= hex.length; off += 46) {
    const tokenIn = `0x${hex.slice(off, off + 40)}` as Address;
    const fee = parseInt(hex.slice(off + 40, off + 46), 16);
    const tokenOut = `0x${hex.slice(off + 46, off + 86)}` as Address;
    if (!Number.isFinite(fee)) return null;
    hops.push({ tokenIn, tokenOut, fee });
  }
  return hops;
}

/** Decodes a packed Algebra/Camelot V3 path: token0 (20B) + token1 (20B) [+ token2 (20B)...]. */
export function decodeAlgebraPath(path: Hex): Address[] | null {
  const hex = path.slice(2);
  if (hex.length < 80 || hex.length % 40 !== 0) return null;
  const tokens: Address[] = [];
  for (let off = 0; off < hex.length; off += 40) {
    tokens.push(`0x${hex.slice(off, off + 40)}` as Address);
  }
  return tokens;
}

export class LocalSwapDecoder {
  private readonly byAddr = new Map<string, Pool>();
  private readonly byV4 = new Map<string, Pool>();
  /** `${venueKey}:${t0}:${t1}:${fee}` -> Pool */
  private readonly v3ByVenue = new Map<string, Pool>();
  /** `${t0}:${t1}:${fee}` -> Pool[] (fallback when router isn't explicitly mapped) */
  private readonly v3ByPairFee = new Map<string, Pool[]>();
  /** `${venueKey}:${t0}:${t1}` -> Pool (Algebra / Camelot V3 — 1 dynamic-fee pool per pair) */
  private readonly algebraByVenue = new Map<string, Pool>();
  /** `${t0}:${t1}` -> Pool[] */
  private readonly algebraByPair = new Map<string, Pool[]>();
  /** `${venueKey}:${t0}:${t1}` -> Pool */
  private readonly v2ByVenue = new Map<string, Pool>();
  /** `${t0}:${t1}` -> Pool[] */
  private readonly v2ByPair = new Map<string, Pool[]>();
  /** router address -> preferred V3 venueKey (factory/deployer) */
  private readonly routerToV3Venue = new Map<string, string>();
  /** router address -> preferred Algebra venueKey (factory) */
  private readonly routerToAlgebraVenue = new Map<string, string>();
  /** router address -> preferred V2 venueKey (factory) */
  private readonly routerToV2Venue = new Map<string, string>();
  private readonly weth: string;

  constructor(
    pools: Iterable<Pool>,
    protocols: ChainProtocols,
    weth: Address,
    private readonly isFresh: (p: Pool) => boolean = (p) => !p.dirty && p.state !== null,
  ) {
    this.weth = lc(weth);
    // Map known routers to their venue keys so V3/V2 pool lookups are unambiguous.
    const mapV3Router = (router: Address | undefined, venueKey: Address | undefined) => {
      if (router && venueKey && lc(router) !== ZERO_ADDR) this.routerToV3Venue.set(lc(router), lc(venueKey));
    };
    const mapV2Router = (router: Address | undefined, venueKey: Address | undefined) => {
      if (router && venueKey && lc(router) !== ZERO_ADDR) this.routerToV2Venue.set(lc(router), lc(venueKey));
    };
    mapV3Router(protocols.uniswapV3?.swapRouter, protocols.uniswapV3?.poolDeployer);
    mapV3Router(protocols.uniswapV4?.universalRouter, protocols.uniswapV3?.poolDeployer);
    for (const ur of KNOWN_UNIVERSAL_ROUTERS) {
      if (protocols.uniswapV3?.poolDeployer) this.routerToV3Venue.set(ur, lc(protocols.uniswapV3.poolDeployer));
      if (protocols.uniswapV2?.factory) this.routerToV2Venue.set(ur, lc(protocols.uniswapV2.factory));
    }
    // Uniswap SwapRouter v1 (0xE592427A0AEce92De3Edee1F18E0157C05861564) is canonical on Arbitrum/OP/Polygon.
    if (protocols.uniswapV3?.poolDeployer) {
      this.routerToV3Venue.set('0xe592427a0aece92de3edee1f18e0157c05861564', lc(protocols.uniswapV3.poolDeployer));
    }
    mapV3Router(protocols.pancakeV3?.swapRouter, protocols.pancakeV3?.poolDeployer);
    for (const pr of KNOWN_PANCAKE_ROUTERS) {
      if (protocols.pancakeV3?.poolDeployer) this.routerToV3Venue.set(pr, lc(protocols.pancakeV3.poolDeployer));
    }
    mapV3Router(protocols.sushiV3?.swapRouter, protocols.sushiV3?.poolDeployer);
    mapV3Router(protocols.ramsesV3?.swapRouter, protocols.ramsesV3?.poolDeployer);
    mapV3Router(protocols.slipstream?.swapRouter, protocols.slipstream?.factories[0]);
    if (protocols.camelotV3?.swapRouter && protocols.camelotV3?.factory && lc(protocols.camelotV3.swapRouter) !== ZERO_ADDR) {
      this.routerToAlgebraVenue.set(lc(protocols.camelotV3.swapRouter), lc(protocols.camelotV3.factory));
    }
    mapV2Router(protocols.uniswapV2?.router, protocols.uniswapV2?.factory);
    mapV2Router(protocols.sushiV2?.router, protocols.sushiV2?.factory);
    mapV2Router(protocols.camelotV2?.router, protocols.camelotV2?.factory);
    mapV2Router(protocols.aerodromeV2?.router, protocols.aerodromeV2?.poolFactory);

    for (const p of pools) {
      if (p.meta.v4) {
        this.byV4.set(lc(p.meta.v4.poolId), p);
      } else {
        this.byAddr.set(lc(p.meta.address), p);
      }
      const pk = pairKey(p.meta.token0, p.meta.token1);
      const vk = lc(p.meta.venueKey);
      if (p.meta.kind === 'uniV3' || p.meta.kind === 'pancakeV3' || p.meta.kind === 'slipstream') {
        const keyParam = p.meta.kind === 'slipstream' ? p.meta.tickSpacing : p.meta.feeTier;
        const feeKey = `${pk}:${keyParam}`;
        this.v3ByVenue.set(`${vk}:${feeKey}`, p);
        const list = this.v3ByPairFee.get(feeKey) ?? [];
        list.push(p);
        this.v3ByPairFee.set(feeKey, list);
      } else if (p.meta.kind === 'algebra') {
        this.algebraByVenue.set(`${vk}:${pk}`, p);
        const list = this.algebraByPair.get(pk) ?? [];
        list.push(p);
        this.algebraByPair.set(pk, list);
      } else if (p.meta.kind === 'uniV2' || p.meta.kind === 'camelotV2') {
        this.v2ByVenue.set(`${vk}:${pk}`, p);
        const list = this.v2ByPair.get(pk) ?? [];
        list.push(p);
        this.v2ByPair.set(pk, list);
      }
    }
  }

  /** Known swap router addresses (lowercase, no 0x prefix) for fast native-ETH/V4 feed flagging. */
  knownRoutersNoPrefix(): Set<string> {
    const out = new Set<string>();
    for (const r of KNOWN_UNIVERSAL_ROUTERS) out.add(r.slice(2));
    for (const r of KNOWN_AGGREGATOR_ROUTERS) out.add(r.slice(2));
    for (const r of this.routerToV3Venue.keys()) out.add(r.slice(2));
    for (const r of this.routerToAlgebraVenue.keys()) out.add(r.slice(2));
    for (const r of this.routerToV2Venue.keys()) out.add(r.slice(2));
    return out;
  }

  /** Known DEX routers, aggregators, and tracked pool addresses (0x-prefixed lowercase) eligible for selective eth_simulateV1. */
  knownSimTargets(extraTargets?: Iterable<string>): Set<string> {
    const out = new Set<string>();
    for (const r of KNOWN_UNIVERSAL_ROUTERS) out.add(r);
    for (const r of KNOWN_AGGREGATOR_ROUTERS) out.add(r);
    for (const r of this.routerToV3Venue.keys()) out.add(r);
    for (const r of this.routerToAlgebraVenue.keys()) out.add(r);
    for (const r of this.routerToV2Venue.keys()) out.add(r);
    for (const p of this.byAddr.keys()) out.add(p);
    if (extraTargets) for (const e of extraTargets) out.add(lc(e));
    return out;
  }

  /**
   * Attempts to decode `tx` and compute exact post-swap pool state(s) locally with zero RPC calls.
   */
  predict(tx: RawFeedTxInput): LocalDecodeResult {
    if (!tx.to || !tx.data || tx.data.length < 10) return { kind: 'no-op' };
    const toLc = lc(tx.to);
    const working = new Map<string, PoolState>();
    const res = this.evalCall(toLc, tx.data, tx.value, working, 0);
    if (res.kind !== 'ok') return res;
    if (working.size === 0) return { kind: 'no-op' };
    return { kind: 'predicted', updates: working };
  }

  private getState(pool: Pool, working: Map<string, PoolState>): PoolState | null {
    const cur = working.get(pool.meta.id);
    if (cur) return cur;
    if (!this.isFresh(pool)) return null;
    return pool.state;
  }

  private resolveV3(routerLc: string, tokenIn: Address, tokenOut: Address, fee: number): Pool | null | 'ambiguous' {
    const feeKey = `${pairKey(tokenIn, tokenOut)}:${fee}`;
    const vk = this.routerToV3Venue.get(routerLc);
    if (vk) return this.v3ByVenue.get(`${vk}:${feeKey}`) ?? null;
    const list = this.v3ByPairFee.get(feeKey);
    if (!list || list.length === 0) return null;
    if (list.length === 1) return list[0]!;
    return 'ambiguous';
  }

  private resolveV2(routerLc: string, tokenIn: Address, tokenOut: Address): Pool | null | 'ambiguous' {
    const pk = pairKey(tokenIn, tokenOut);
    const vk = this.routerToV2Venue.get(routerLc);
    if (vk) return this.v2ByVenue.get(`${vk}:${pk}`) ?? null;
    const list = this.v2ByPair.get(pk);
    if (!list || list.length === 0) return null;
    if (list.length === 1) return list[0]!;
    return 'ambiguous';
  }

  private resolveAlgebra(routerLc: string, tokenIn: Address, tokenOut: Address): Pool | null | 'ambiguous' {
    const pk = pairKey(tokenIn, tokenOut);
    const vk = this.routerToAlgebraVenue.get(routerLc);
    if (vk) return this.algebraByVenue.get(`${vk}:${pk}`) ?? null;
    const list = this.algebraByPair.get(pk);
    if (!list || list.length === 0) return null;
    if (list.length === 1) return list[0]!;
    return 'ambiguous';
  }

  private applySingleSwap(
    pool: Pool,
    zeroForOne: boolean,
    amountIn: bigint,
    working: Map<string, PoolState>,
    sqrtPriceLimitX96?: bigint,
  ): bigint | null {
    const state = this.getState(pool, working);
    if (!state) return null;
    const sim = simulatePoolSwap({ meta: pool.meta, state }, zeroForOne, amountIn, sqrtPriceLimitX96);
    if (!sim) return null;
    working.set(pool.meta.id, sim.nextState);
    return sim.amountOut;
  }

  private evalCall(
    toLc: string,
    data: Hex,
    value: bigint,
    working: Map<string, PoolState>,
    depth: number,
    chainedAmt?: bigint,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    if (depth > MAX_EVAL_DEPTH || data.length < 10) return { kind: 'unsupported' };
    let decoded: { functionName: string; args: readonly unknown[] };
    try {
      decoded = decodeFunctionData({ abi: ROUTER_ABI, data }) as { functionName: string; args: readonly unknown[] };
    } catch {
      return { kind: 'unsupported' };
    }

    if (BENIGN_MULTICALL_FNS.has(decoded.functionName)) {
      return { kind: 'ok', lastOut: chainedAmt };
    }

    switch (decoded.functionName) {
      case 'multicall': {
        const calls = (decoded.args.length === 1 ? decoded.args[0] : decoded.args[1]) as readonly Hex[];
        let sawUnsupported = false;
        let lastOut = chainedAmt;
        for (const sub of calls) {
          const r = this.evalCall(toLc, sub, value, working, depth + 1, lastOut);
          if (r.kind === 'reverts') return r;
          if (r.kind === 'ok') {
            if (r.lastOut !== undefined) lastOut = r.lastOut;
          } else {
            sawUnsupported = true;
          }
        }
        if (sawUnsupported) return { kind: 'unsupported' };
        return { kind: 'ok', lastOut };
      }

      case 'handleOps': {
        const ops = decoded.args[0] as readonly { sender: Address; callData: Hex }[];
        return this.evalHandleOps(ops, working, depth);
      }

      case 'executeBatch': {
        return this.evalExecuteBatch(decoded.args, working, depth);
      }

      case 'uniswapV3Swap': {
        const [amount, minReturn, pools] = decoded.args as [bigint, bigint, readonly bigint[]];
        return this.eval1inchV3Pools(amount, minReturn, pools, working);
      }

      case 'uniswapV3SwapTo': {
        const [, amount, minReturn, pools] = decoded.args as [Address, bigint, bigint, readonly bigint[]];
        return this.eval1inchV3Pools(amount, minReturn, pools, working);
      }

      case 'uniswapV3SwapToWithPermit': {
        const [, , amount, minReturn, pools] = decoded.args as [Address, Address, bigint, bigint, readonly bigint[], Hex];
        return this.eval1inchV3Pools(amount, minReturn, pools, working);
      }

      case 'swap': {
        const pool = this.byAddr.get(toLc);
        if (!pool) return { kind: 'unsupported' };
        const [, zeroForOne, amountSpecified, sqrtPriceLimitX96] = decoded.args as [Address, boolean, bigint, bigint, Hex];
        if (amountSpecified <= 0n) return { kind: 'unsupported' }; // exact-output not modelled locally
        const out = this.applySingleSwap(pool, zeroForOne, amountSpecified, working, sqrtPriceLimitX96);
        if (out === null) return { kind: 'unsupported' };
        return { kind: 'ok', lastOut: out };
      }

      case 'exactInputSingle': {
        const p = decoded.args[0] as {
          tokenIn: Address;
          tokenOut: Address;
          fee?: number;
          tickSpacing?: number;
          amountIn: bigint;
          amountOutMinimum: bigint;
          sqrtPriceLimitX96?: bigint;
          limitSqrtPrice?: bigint;
        };
        const amtIn = p.amountIn === 0n ? (chainedAmt ?? value) : p.amountIn;
        if (amtIn <= 0n) return { kind: 'unsupported' };
        const feeOrSpacing = p.fee ?? p.tickSpacing;
        const pool =
          feeOrSpacing === undefined
            ? this.resolveAlgebra(toLc, p.tokenIn, p.tokenOut)
            : this.resolveV3(toLc, p.tokenIn, p.tokenOut, Number(feeOrSpacing));
        if (pool === 'ambiguous') return { kind: 'unsupported' };
        if (!pool) return { kind: 'ok' }; // pool not tracked by us
        const zf1 = directionOf(pool.meta, p.tokenIn);
        const limit = p.sqrtPriceLimitX96 ?? p.limitSqrtPrice ?? 0n;
        const out = this.applySingleSwap(pool, zf1, amtIn, working, limit);
        if (out === null) return { kind: 'unsupported' };
        if (out < p.amountOutMinimum) return { kind: 'reverts', reason: 'slippage' };
        return { kind: 'ok', lastOut: out };
      }

      case 'exactInput': {
        const p = decoded.args[0] as { path: Hex; amountIn: bigint; amountOutMinimum: bigint };
        const amtIn = p.amountIn === 0n ? (chainedAmt ?? value) : p.amountIn;
        if (amtIn <= 0n) return { kind: 'unsupported' };
        if (this.routerToAlgebraVenue.has(toLc) || (decodeV3Path(p.path) === null && decodeAlgebraPath(p.path) !== null)) {
          return this.evalAlgebraPath(toLc, p.path, amtIn, p.amountOutMinimum, working);
        }
        return this.evalV3Path(toLc, p.path, amtIn, p.amountOutMinimum, working);
      }

      case 'swapExactTokensForTokens':
      case 'swapExactTokensForETH': {
        const [amountIn, amountOutMin, path] = decoded.args as [bigint, bigint, readonly Address[]];
        const amtIn = amountIn === 0n ? (chainedAmt ?? 0n) : amountIn;
        if (amtIn <= 0n) return { kind: 'unsupported' };
        return this.evalV2Path(toLc, path, amtIn, amountOutMin, working);
      }

      case 'swapExactETHForTokens': {
        const [amountOutMin, path] = decoded.args as [bigint, readonly Address[]];
        if (value <= 0n) return { kind: 'unsupported' };
        return this.evalV2Path(toLc, path, value, amountOutMin, working);
      }

      case 'execute': {
        // 1. Universal Router: execute(bytes commands, bytes[] inputs[, uint256 deadline])
        if (Array.isArray(decoded.args[1])) {
          const [commands, inputs] = decoded.args as [Hex, readonly Hex[]];
          return this.evalUniversalRouter(toLc, commands, inputs, value, working, depth);
        }
        // 2. SimpleAccount / LightAccount: execute(address dest, uint256 value, bytes func)
        if (decoded.args.length === 3 && typeof decoded.args[1] === 'bigint') {
          const [dest, val, func] = decoded.args as [Address, bigint, Hex];
          return this.evalSingleExecution(dest, val, func, working, depth + 1);
        }
        // 3. ERC-7579 Modular Smart Account: execute(bytes32 mode, bytes executionCalldata)
        if (decoded.args.length === 2 && typeof decoded.args[0] === 'string' && typeof decoded.args[1] === 'string') {
          const [mode, execData] = decoded.args as [Hex, Hex];
          return this.evalErc7579Execute(mode, execData, working, depth);
        }
        return { kind: 'unsupported' };
      }

      default:
        return { kind: 'unsupported' };
    }
  }

  private evalSingleExecution(
    target: Address,
    val: bigint,
    callData: Hex,
    working: Map<string, PoolState>,
    depth: number,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    if (!callData || callData.length < 10) return { kind: 'ok' }; // plain ETH transfer
    return this.evalCall(lc(target), callData, val, working, depth);
  }

  private evalHandleOps(
    ops: readonly { sender: Address; callData: Hex }[],
    working: Map<string, PoolState>,
    depth: number,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    if (ops.length === 0) return { kind: 'ok' };
    let revertedCount = 0;
    for (const op of ops) {
      if (!op.callData || op.callData.length < 10) continue;
      const snap = new Map(working);
      const r = this.evalCall(lc(op.sender), op.callData, 0n, working, depth + 1);
      if (r.kind === 'reverts') {
        working.clear();
        for (const [k, v] of snap) working.set(k, v);
        revertedCount++;
        continue;
      }
      if (r.kind === 'unsupported') return { kind: 'unsupported' };
    }
    if (revertedCount === ops.length) return { kind: 'reverts', reason: 'userop-revert' };
    return { kind: 'ok' };
  }

  private evalErc7579Execute(
    mode: Hex,
    executionCalldata: Hex,
    working: Map<string, PoolState>,
    depth: number,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    if (mode.length < 6) return { kind: 'unsupported' };
    const callType = parseInt(mode.slice(2, 4), 16);
    const execType = parseInt(mode.slice(4, 6), 16);
    const tryExec = execType === 0x01;
    if (execType !== 0x00 && execType !== 0x01) return { kind: 'unsupported' };

    // CALLTYPE_SINGLE (0x00): abi.encodePacked(address target (20B), uint256 value (32B), bytes callData)
    if (callType === 0x00) {
      const hex = executionCalldata.slice(2);
      if (hex.length < 104) return { kind: 'unsupported' };
      const target = `0x${hex.slice(0, 40)}` as Address;
      const val = BigInt(`0x${hex.slice(40, 104)}`);
      const callData = `0x${hex.slice(104)}` as Hex;
      const snap = tryExec ? new Map(working) : undefined;
      const r = this.evalSingleExecution(target, val, callData, working, depth + 1);
      if (r.kind === 'reverts' && tryExec && snap) {
        working.clear();
        for (const [k, v] of snap) working.set(k, v);
        return { kind: 'ok' };
      }
      return r;
    }

    // CALLTYPE_BATCH (0x01): abi.encode(Execution[] { target, value, callData })
    if (callType === 0x01) {
      let executions: readonly { target: Address; value: bigint; callData: Hex }[];
      try {
        [executions] = decodeAbiParameters(
          [
            {
              type: 'tuple[]',
              components: [
                { name: 'target', type: 'address' },
                { name: 'value', type: 'uint256' },
                { name: 'callData', type: 'bytes' },
              ],
            },
          ],
          executionCalldata,
        );
      } catch {
        return { kind: 'unsupported' };
      }
      for (const ex of executions) {
        const snap = tryExec ? new Map(working) : undefined;
        const r = this.evalSingleExecution(ex.target, ex.value, ex.callData, working, depth + 1);
        if (r.kind === 'reverts') {
          if (tryExec && snap) {
            working.clear();
            for (const [k, v] of snap) working.set(k, v);
            continue;
          }
          return r;
        }
        if (r.kind === 'unsupported') return { kind: 'unsupported' };
      }
      return { kind: 'ok' };
    }

    return { kind: 'unsupported' };
  }

  private evalExecuteBatch(
    args: readonly unknown[],
    working: Map<string, PoolState>,
    depth: number,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    const items: { target: Address; value: bigint; callData: Hex }[] = [];
    if (args.length === 1) {
      // Coinbase Smart Wallet: executeBatch((address target, uint256 value, bytes data)[] calls)
      const calls = args[0] as readonly { target: Address; value: bigint; data: Hex }[];
      for (const c of calls) items.push({ target: c.target, value: c.value, callData: c.data });
    } else if (args.length === 2) {
      // SimpleAccount: executeBatch(address[] dest, bytes[] func)
      const [dests, funcs] = args as [readonly Address[], readonly Hex[]];
      if (dests.length !== funcs.length) return { kind: 'unsupported' };
      for (let i = 0; i < dests.length; i++) items.push({ target: dests[i]!, value: 0n, callData: funcs[i]! });
    } else if (args.length === 3) {
      // SimpleAccount v0.7: executeBatch(address[] dest, uint256[] value, bytes[] func)
      const [dests, vals, funcs] = args as [readonly Address[], readonly bigint[], readonly Hex[]];
      if (dests.length !== funcs.length || (vals.length !== 0 && vals.length !== dests.length)) {
        return { kind: 'unsupported' };
      }
      for (let i = 0; i < dests.length; i++) {
        items.push({ target: dests[i]!, value: vals[i] ?? 0n, callData: funcs[i]! });
      }
    } else {
      return { kind: 'unsupported' };
    }
    for (const item of items) {
      const r = this.evalSingleExecution(item.target, item.value, item.callData, working, depth + 1);
      if (r.kind === 'reverts' || r.kind === 'unsupported') return r;
    }
    return { kind: 'ok' };
  }

  private eval1inchV3Pools(
    amount: bigint,
    minReturn: bigint,
    pools: readonly bigint[],
    working: Map<string, PoolState>,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    if (amount <= 0n || pools.length === 0) return { kind: 'unsupported' };
    let cur = amount;
    let touchedTracked = false;
    for (let i = 0; i < pools.length; i++) {
      const packed = pools[i]!;
      const addr = `0x${(packed & ADDR_MASK).toString(16).padStart(40, '0')}`;
      const zeroForOne = (packed & ONE_FOR_ZERO_MASK) === 0n;
      const pool = this.byAddr.get(addr);
      if (!pool) {
        if (i < pools.length - 1) return { kind: 'unsupported' };
        return { kind: 'ok' };
      }
      if (pool.meta.kind !== 'uniV3' && pool.meta.kind !== 'pancakeV3' && pool.meta.kind !== 'slipstream' && pool.meta.kind !== 'algebra') {
        return { kind: 'unsupported' };
      }
      touchedTracked = true;
      const out = this.applySingleSwap(pool, zeroForOne, cur, working);
      if (out === null) return { kind: 'unsupported' };
      cur = out;
    }
    if (touchedTracked && cur < minReturn) return { kind: 'reverts', reason: 'slippage' };
    return { kind: 'ok', lastOut: cur };
  }

  private evalV3Path(
    routerLc: string,
    path: Hex,
    amountIn: bigint,
    amountOutMin: bigint,
    working: Map<string, PoolState>,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    const hops = decodeV3Path(path);
    if (!hops || hops.length === 0) return { kind: 'unsupported' };
    let cur = amountIn;
    let touchedTracked = false;
    for (let i = 0; i < hops.length; i++) {
      const h = hops[i]!;
      const pool = this.resolveV3(routerLc, h.tokenIn, h.tokenOut, h.fee);
      if (pool === 'ambiguous') return { kind: 'unsupported' };
      if (!pool) {
        // Untracked intermediate pool: we can't know its output for subsequent hops.
        if (i < hops.length - 1) return touchedTracked ? { kind: 'unsupported' } : { kind: 'unsupported' };
        return touchedTracked ? { kind: 'ok' } : { kind: 'ok' };
      }
      touchedTracked = true;
      const zf1 = directionOf(pool.meta, h.tokenIn);
      const out = this.applySingleSwap(pool, zf1, cur, working);
      if (out === null) return { kind: 'unsupported' };
      cur = out;
    }
    if (cur < amountOutMin) return { kind: 'reverts', reason: 'slippage' };
    return { kind: 'ok', lastOut: cur };
  }

  private evalAlgebraPath(
    routerLc: string,
    path: Hex,
    amountIn: bigint,
    amountOutMin: bigint,
    working: Map<string, PoolState>,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    const tokens = decodeAlgebraPath(path);
    if (!tokens || tokens.length < 2) return { kind: 'unsupported' };
    let cur = amountIn;
    let touchedTracked = false;
    for (let i = 0; i < tokens.length - 1; i++) {
      const tIn = tokens[i]!;
      const tOut = tokens[i + 1]!;
      const pool = this.resolveAlgebra(routerLc, tIn, tOut);
      if (pool === 'ambiguous') return { kind: 'unsupported' };
      if (!pool) {
        if (i < tokens.length - 2) return { kind: 'unsupported' };
        return { kind: 'ok' };
      }
      touchedTracked = true;
      const zf1 = directionOf(pool.meta, tIn);
      const out = this.applySingleSwap(pool, zf1, cur, working);
      if (out === null) return { kind: 'unsupported' };
      cur = out;
    }
    if (touchedTracked && cur < amountOutMin) return { kind: 'reverts', reason: 'slippage' };
    return { kind: 'ok', lastOut: cur };
  }

  private evalV2Path(
    routerLc: string,
    path: readonly Address[],
    amountIn: bigint,
    amountOutMin: bigint,
    working: Map<string, PoolState>,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    if (path.length < 2) return { kind: 'unsupported' };
    let cur = amountIn;
    let touchedTracked = false;
    for (let i = 0; i < path.length - 1; i++) {
      const tIn = path[i]!;
      const tOut = path[i + 1]!;
      const pool = this.resolveV2(routerLc, tIn, tOut);
      if (pool === 'ambiguous') return { kind: 'unsupported' };
      if (!pool) {
        if (i < path.length - 2) return { kind: 'unsupported' };
        return { kind: 'ok' };
      }
      touchedTracked = true;
      const zf1 = directionOf(pool.meta, tIn);
      const out = this.applySingleSwap(pool, zf1, cur, working);
      if (out === null) return { kind: 'unsupported' };
      cur = out;
    }
    if (touchedTracked && cur < amountOutMin) return { kind: 'reverts', reason: 'slippage' };
    return { kind: 'ok', lastOut: cur };
  }

  private evalUniversalRouter(
    routerLc: string,
    commandsHex: Hex,
    inputs: readonly Hex[],
    txValue: bigint,
    working: Map<string, PoolState>,
    depth: number,
    initialBalance?: bigint,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    if (depth > MAX_EVAL_DEPTH) return { kind: 'unsupported' };
    const cmdBytes = Buffer.from(commandsHex.slice(2), 'hex');
    if (cmdBytes.length !== inputs.length) return { kind: 'unsupported' };
    let contractBalance: bigint | undefined = initialBalance;
    for (let i = 0; i < cmdBytes.length; i++) {
      const rawCmd = cmdBytes[i]!;
      const allowRevert = (rawCmd & 0x80) !== 0;
      const cmd = rawCmd & 0x3f;
      const input = inputs[i]!;

      if (cmd === UR_CMD.WRAP_ETH) {
        try {
          const [, amountMin] = decodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], input);
          contractBalance = amountMin === CONTRACT_BALANCE ? txValue : txValue > 0n ? txValue : amountMin;
        } catch {
          return { kind: 'unsupported' };
        }
        continue;
      }

      if (cmd === UR_CMD.PERMIT2_TRANSFER_FROM) {
        try {
          const [, recipient, amount] = decodeAbiParameters(
            [{ type: 'address' }, { type: 'address' }, { type: 'uint160' }],
            input,
          );
          const recLc = lc(recipient);
          if (recLc === UR_ADDRESS_THIS || recLc === routerLc) {
            contractBalance = amount;
          }
        } catch {
          return { kind: 'unsupported' };
        }
        continue;
      }

      if (cmd === UR_CMD.EXECUTE_SUB_PLAN) {
        try {
          const [subCommands, subInputs] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], input);
          const snap = allowRevert ? new Map(working) : undefined;
          const r = this.evalUniversalRouter(routerLc, subCommands, subInputs, txValue, working, depth + 1, contractBalance);
          if (r.kind === 'reverts') {
            if (allowRevert && snap) {
              working.clear();
              for (const [k, v] of snap) working.set(k, v);
              continue;
            }
            return r;
          }
          if (r.kind === 'unsupported') return r;
          if (r.lastOut !== undefined) contractBalance = r.lastOut;
        } catch {
          return { kind: 'unsupported' };
        }
        continue;
      }

      if (BENIGN_UR_CMDS.has(cmd)) continue;

      if (cmd === UR_CMD.V3_SWAP_EXACT_IN) {
        try {
          const [, rawAmtIn, amountOutMin, path] = decodeAbiParameters(
            [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }, { type: 'bool' }],
            input,
          );
          const amtIn = rawAmtIn === CONTRACT_BALANCE ? contractBalance : rawAmtIn;
          if (!amtIn || amtIn <= 0n) return { kind: 'unsupported' };
          const snap = allowRevert ? new Map(working) : undefined;
          const r = this.evalV3Path(routerLc, path, amtIn, amountOutMin, working);
          if (r.kind === 'reverts') {
            if (allowRevert && snap) {
              working.clear();
              for (const [k, v] of snap) working.set(k, v);
              continue;
            }
            return r;
          }
          if (r.kind === 'unsupported') return r;
          if (r.lastOut !== undefined) contractBalance = r.lastOut;
        } catch {
          return { kind: 'unsupported' };
        }
        continue;
      }

      if (cmd === UR_CMD.V2_SWAP_EXACT_IN) {
        try {
          const [, rawAmtIn, amountOutMin, path] = decodeAbiParameters(
            [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address[]' }, { type: 'bool' }],
            input,
          );
          const amtIn = rawAmtIn === CONTRACT_BALANCE ? contractBalance : rawAmtIn;
          if (!amtIn || amtIn <= 0n) return { kind: 'unsupported' };
          const snap = allowRevert ? new Map(working) : undefined;
          const r = this.evalV2Path(routerLc, path, amtIn, amountOutMin, working);
          if (r.kind === 'reverts') {
            if (allowRevert && snap) {
              working.clear();
              for (const [k, v] of snap) working.set(k, v);
              continue;
            }
            return r;
          }
          if (r.kind === 'unsupported') return r;
          if (r.lastOut !== undefined) contractBalance = r.lastOut;
        } catch {
          return { kind: 'unsupported' };
        }
        continue;
      }

      if (cmd === UR_CMD.V4_SWAP) {
        const snap = allowRevert ? new Map(working) : undefined;
        const r = this.evalV4Swap(input, txValue, contractBalance, working);
        if (r.kind === 'reverts') {
          if (allowRevert && snap) {
            working.clear();
            for (const [k, v] of snap) working.set(k, v);
            continue;
          }
          return r;
        }
        if (r.kind === 'unsupported') return r;
        if (r.lastOut !== undefined) contractBalance = r.lastOut;
        continue;
      }

      // Unknown or exact-out Universal Router command: don't guess.
      return { kind: 'unsupported' };
    }
    return { kind: 'ok', lastOut: contractBalance };
  }

  private evalV4Swap(
    input: Hex,
    txValue: bigint,
    contractBalance: bigint | undefined,
    working: Map<string, PoolState>,
  ): { kind: 'ok'; lastOut?: bigint } | { kind: 'reverts'; reason: string } | { kind: 'unsupported' } {
    let actionsHex: Hex;
    let params: readonly Hex[];
    try {
      [actionsHex, params] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], input);
    } catch {
      return { kind: 'unsupported' };
    }
    const actions = Buffer.from(actionsHex.slice(2), 'hex');
    if (actions.length !== params.length) return { kind: 'unsupported' };
    let lastOut = contractBalance;
    for (let i = 0; i < actions.length; i++) {
      const act = actions[i]!;
      const p = params[i]!;
      if (BENIGN_V4_ACTIONS.has(act)) continue;

      if (act === V4_ACTION.WRAP) {
        try {
          const [amount] = decodeAbiParameters([{ type: 'uint256' }], p);
          if (amount === 0n || amount === CONTRACT_BALANCE) {
            if (lastOut === undefined && txValue > 0n) lastOut = txValue;
          } else {
            lastOut = amount;
          }
        } catch {
          // Non-standard WRAP param encoding; treat as benign without mutating lastOut
        }
        continue;
      }

      if (act === V4_ACTION.SWAP_EXACT_IN_SINGLE) {
        try {
          const [swapParams] = decodeAbiParameters(
            [
              {
                type: 'tuple',
                components: [
                  {
                    name: 'poolKey',
                    type: 'tuple',
                    components: [
                      { name: 'currency0', type: 'address' },
                      { name: 'currency1', type: 'address' },
                      { name: 'fee', type: 'uint24' },
                      { name: 'tickSpacing', type: 'int24' },
                      { name: 'hooks', type: 'address' },
                    ],
                  },
                  { name: 'zeroForOne', type: 'bool' },
                  { name: 'amountIn', type: 'uint128' },
                  { name: 'amountOutMinimum', type: 'uint128' },
                  { name: 'hookData', type: 'bytes' },
                ],
              },
            ],
            p,
          );
          const amtIn = swapParams.amountIn === 0n ? (lastOut ?? txValue) : swapParams.amountIn;
          if (!amtIn || amtIn <= 0n) return { kind: 'unsupported' };
          const pid = lc(
            v4PoolId({
              currency0: swapParams.poolKey.currency0,
              currency1: swapParams.poolKey.currency1,
              fee: Number(swapParams.poolKey.fee),
              tickSpacing: Number(swapParams.poolKey.tickSpacing),
              hooks: swapParams.poolKey.hooks,
            }),
          );
          const pool = this.byV4.get(pid);
          if (!pool) continue;
          const out = this.applySingleSwap(pool, swapParams.zeroForOne, amtIn, working);
          if (out === null) return { kind: 'unsupported' };
          if (out < swapParams.amountOutMinimum) return { kind: 'reverts', reason: 'slippage' };
          lastOut = out;
        } catch {
          return { kind: 'unsupported' };
        }
        continue;
      }

      if (act === V4_ACTION.SWAP_EXACT_IN) {
        try {
          const [swapParams] = decodeAbiParameters(
            [
              {
                type: 'tuple',
                components: [
                  { name: 'currencyIn', type: 'address' },
                  {
                    name: 'path',
                    type: 'tuple[]',
                    components: [
                      { name: 'intermediateCurrency', type: 'address' },
                      { name: 'fee', type: 'uint24' },
                      { name: 'tickSpacing', type: 'int24' },
                      { name: 'hooks', type: 'address' },
                      { name: 'hookData', type: 'bytes' },
                    ],
                  },
                  { name: 'amountIn', type: 'uint128' },
                  { name: 'amountOutMinimum', type: 'uint128' },
                ],
              },
            ],
            p,
          );
          let curAmt = swapParams.amountIn === 0n ? (lastOut ?? txValue) : swapParams.amountIn;
          if (!curAmt || curAmt <= 0n) return { kind: 'unsupported' };
          let curToken = swapParams.currencyIn;
          let touchedTracked = false;
          for (let j = 0; j < swapParams.path.length; j++) {
            const hop = swapParams.path[j]!;
            const cInLc = lc(curToken);
            const cOutLc = lc(hop.intermediateCurrency);
            const [c0, c1, zf1] = cInLc < cOutLc ? [curToken, hop.intermediateCurrency, true] : [hop.intermediateCurrency, curToken, false];
            const pid = lc(
              v4PoolId({
                currency0: c0,
                currency1: c1,
                fee: Number(hop.fee),
                tickSpacing: Number(hop.tickSpacing),
                hooks: hop.hooks,
              }),
            );
            const pool = this.byV4.get(pid);
            if (!pool) {
              if (j < swapParams.path.length - 1) return { kind: 'unsupported' };
              break;
            }
            touchedTracked = true;
            const out = this.applySingleSwap(pool, zf1, curAmt, working);
            if (out === null) return { kind: 'unsupported' };
            curAmt = out;
            curToken = hop.intermediateCurrency;
          }
          if (touchedTracked && curAmt < swapParams.amountOutMinimum) return { kind: 'reverts', reason: 'slippage' };
          lastOut = curAmt;
        } catch {
          return { kind: 'unsupported' };
        }
        continue;
      }

      return { kind: 'unsupported' };
    }
    return { kind: 'ok', lastOut };
  }

  /** Normalized wrapped-native address (for diagnostics). */
  get wrappedNative(): string {
    return this.weth;
  }
}
