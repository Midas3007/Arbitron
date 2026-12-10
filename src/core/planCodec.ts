/**
 * TypeScript mirror of contracts/src/libraries/ExecutorTypes.sol plus calldata encoding/decoding.
 *
 * Pure (no I/O): imported by the engine to build transactions AND by the signer daemon to decode
 * them independently. test/core/planCodec.test.ts pins the numeric ids to the Solidity source.
 */
import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  type Address,
  type Hex,
} from 'viem';
import { UNIFIED_EXECUTOR_ABI } from './executorAbi.js';

export const MAX_PRICE_CHECKS = 4;

export const STRATEGY = { CROSS_DEX: 0, TRIANGULAR: 1, LIQUIDATION: 2, ERC4626: 3 } as const;
export const FLASH_SOURCE = { NONE: 0, UNIV4: 1, BALANCER_V2: 2, BALANCER_V3: 3, AAVE_V3: 4 } as const;
export const VENUE = {
  UNIV2: 1,
  AERODROME_V2: 2,
  UNIV3: 3,
  PANCAKE_V3: 4,
  SLIPSTREAM: 5,
  UNIV4: 6,
  CURVE: 7,
  BALANCER_V2: 8,
  ERC4626_DEPOSIT: 9,
  ERC4626_REDEEM: 10,
} as const;

export type StrategyId = (typeof STRATEGY)[keyof typeof STRATEGY];
export type FlashSourceId = (typeof FLASH_SOURCE)[keyof typeof FLASH_SOURCE];
export type VenueId = (typeof VENUE)[keyof typeof VENUE];

export interface Hop {
  venue: number;
  venueKey: Address;
  pool: Address;
  tokenIn: Address;
  tokenOut: Address;
  minOut: bigint;
  data: Hex;
}

export interface PriceCheck {
  pool: Address;
  minSqrtPriceX96: bigint;
  maxSqrtPriceX96: bigint;
}

export interface Plan {
  flashSource: number;
  flashNative: boolean;
  flashToken: Address;
  flashAmount: bigint;
  minProfit: bigint;
  deadline: bigint;
  hops: readonly Hop[];
  extra: Hex;
  /** Pre-swap sqrtPrice bands, checked on chain before the flash loan (GapGone on failure). */
  checks: readonly PriceCheck[];
}

export interface LiquidationParams {
  collateralAsset: Address;
  debtAsset: Address;
  user: Address;
  debtToCover: bigint;
}

export interface V4PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

const HOP_COMPONENTS = [
  { name: 'venue', type: 'uint8' },
  { name: 'venueKey', type: 'address' },
  { name: 'pool', type: 'address' },
  { name: 'tokenIn', type: 'address' },
  { name: 'tokenOut', type: 'address' },
  { name: 'minOut', type: 'uint256' },
  { name: 'data', type: 'bytes' },
] as const;

export const PLAN_ABI = [
  {
    name: 'plan',
    type: 'tuple',
    components: [
      { name: 'flashSource', type: 'uint8' },
      { name: 'flashNative', type: 'bool' },
      { name: 'flashToken', type: 'address' },
      { name: 'flashAmount', type: 'uint256' },
      { name: 'minProfit', type: 'uint256' },
      { name: 'deadline', type: 'uint64' },
      { name: 'hops', type: 'tuple[]', components: HOP_COMPONENTS },
      { name: 'extra', type: 'bytes' },
      {
        name: 'checks',
        type: 'tuple[]',
        components: [
          { name: 'pool', type: 'address' },
          { name: 'minSqrtPriceX96', type: 'uint160' },
          { name: 'maxSqrtPriceX96', type: 'uint160' },
        ],
      },
    ],
  },
] as const;

const LIQUIDATION_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'collateralAsset', type: 'address' },
      { name: 'debtAsset', type: 'address' },
      { name: 'user', type: 'address' },
      { name: 'debtToCover', type: 'uint256' },
    ],
  },
] as const;

const POOL_KEY_COMPONENTS = [
  { name: 'currency0', type: 'address' },
  { name: 'currency1', type: 'address' },
  { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' },
  { name: 'hooks', type: 'address' },
] as const;

// ------------------------------------------------------------------ hop data helpers

export const hopData = {
  v3Fee: (fee: number): Hex => encodeAbiParameters([{ type: 'uint24' }], [fee]),
  tickSpacing: (ts: number): Hex => encodeAbiParameters([{ type: 'int24' }], [ts]),
  aerodrome: (stable: boolean): Hex => encodeAbiParameters([{ type: 'bool' }], [stable]),
  curve: (i: number, j: number, uint256Indices = false): Hex =>
    encodeAbiParameters([{ type: 'int128' }, { type: 'int128' }, { type: 'bool' }], [BigInt(i), BigInt(j), uint256Indices]),
  balancerPoolId: (poolId: Hex): Hex => encodeAbiParameters([{ type: 'bytes32' }], [poolId]),
  v4: (key: V4PoolKey, hookData: Hex = '0x'): Hex =>
    encodeAbiParameters([{ type: 'tuple', components: POOL_KEY_COMPONENTS }, { type: 'bytes' }], [key, hookData]),
  none: '0x' as Hex,
};

export function decodeV4HopData(data: Hex): { key: V4PoolKey; hookData: Hex } {
  const [key, hookData] = decodeAbiParameters([{ type: 'tuple', components: POOL_KEY_COMPONENTS }, { type: 'bytes' }], data);
  return { key: { ...key, currency0: getAddress(key.currency0), currency1: getAddress(key.currency1), hooks: getAddress(key.hooks) }, hookData };
}

export function encodeLiquidation(p: LiquidationParams): Hex {
  return encodeAbiParameters(LIQUIDATION_ABI, [p]);
}

export function decodeLiquidation(extra: Hex): LiquidationParams {
  const [p] = decodeAbiParameters(LIQUIDATION_ABI, extra);
  return { ...p, collateralAsset: getAddress(p.collateralAsset), debtAsset: getAddress(p.debtAsset), user: getAddress(p.user) };
}

// ------------------------------------------------------------------ calldata

export function encodePlan(plan: Plan): Hex {
  return encodeAbiParameters(PLAN_ABI, [plan]);
}

export function decodePlan(payload: Hex): Plan {
  const [p] = decodeAbiParameters(PLAN_ABI, payload);
  return {
    ...p,
    flashToken: getAddress(p.flashToken),
    hops: p.hops.map((h) => ({
      ...h,
      venueKey: getAddress(h.venueKey),
      pool: getAddress(h.pool),
      tokenIn: getAddress(h.tokenIn),
      tokenOut: getAddress(h.tokenOut),
    })),
    checks: p.checks.map((c) => ({ ...c, pool: getAddress(c.pool) })),
  };
}

export function encodeExecute(strategyId: number, plan: Plan): Hex {
  return encodeFunctionData({ abi: UNIFIED_EXECUTOR_ABI, functionName: 'execute', args: [strategyId, encodePlan(plan)] });
}

/** Throws unless `data` is a call to `execute(uint8,bytes)`. */
export function decodeExecute(data: Hex): { strategyId: number; plan: Plan } {
  const { functionName, args } = decodeFunctionData({ abi: UNIFIED_EXECUTOR_ABI, data });
  if (functionName !== 'execute') throw new Error(`not an execute() call: ${functionName}`);
  const [strategyId, payload] = args as readonly [number, Hex];
  return { strategyId, plan: decodePlan(payload) };
}
