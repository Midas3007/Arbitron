import { describe, expect, it } from 'vitest';
import {
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getProtocols } from '../../src/config/registry/venues.js';
import { VENUE } from '../../src/core/planCodec.js';
import { nullLogger } from '../../src/utils/logger.js';
import { amountOut, simulatePoolSwap, type Pool } from '../../src/venues/pools.js';
import { swapExactInWithState } from '../../src/venues/math/v3math.js';
import { FeedSpeculator } from '../../src/watcher/feedSpeculator.js';
import { decodeAlgebraPath, decodeV3Path, LocalSwapDecoder } from '../../src/watcher/localSwapDecoder.js';
import { flagTx } from '../../src/watcher/sequencerFeed.js';
import { v4PoolId } from '../../src/watcher/stateReader.js';
import { head, makeWatcher, tok, USDC, WETH } from '../engine/helpers.js';

const ROUTER_ABI = parseAbi([
  'function multicall(uint256 deadline, bytes[] data)',
  'function execute(bytes commands, bytes[] inputs, uint256 deadline)',
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)',
  'function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params)',
  'function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data)',
]);

const SQRT_1 = 2n ** 96n;

function makeV3Pool(address: Address, token0: Address, token1: Address, feeTier: number, venueKey: Address): Pool {
  const [t0, t1] = token0.toLowerCase() < token1.toLowerCase() ? [token0, token1] : [token1, token0];
  return {
    meta: {
      id: address.toLowerCase(),
      address,
      kind: 'uniV3',
      venue: VENUE.UNIV3,
      venueKey,
      token0: t0,
      token1: t1,
      feeTier,
      tickSpacing: 10,
      hopData: '0x',
    },
    state: {
      type: 'cl',
      sqrtPriceX96: SQRT_1,
      tick: 0,
      liquidity: 10n ** 22n,
      fee: BigInt(feeTier),
      fee0to1: BigInt(feeTier),
      fee1to0: BigInt(feeTier),
      tickSpacing: 10,
      ticks: new Map([
        [-600, 10n ** 22n],
        [600, -(10n ** 22n)],
      ]),
      sortedTicks: [-600, 600],
      wordLo: -2,
      wordHi: 2,
    },
    block: 100n,
    updatedAtMs: Date.now(),
    dirty: false,
  };
}

function makeV4EthUsdcPool(poolManager: Address, usdc: Address): Pool {
  const key = { currency0: zeroAddress, currency1: usdc, fee: 500, tickSpacing: 10, hooks: zeroAddress };
  const pid = v4PoolId(key);
  return {
    meta: {
      id: pid.toLowerCase(),
      address: poolManager,
      kind: 'uniV4',
      venue: VENUE.UNIV4,
      venueKey: poolManager,
      token0: zeroAddress,
      token1: usdc,
      feeTier: 500,
      tickSpacing: 10,
      hopData: '0x',
      v4: { poolId: pid, key },
    },
    state: {
      type: 'cl',
      sqrtPriceX96: SQRT_1,
      tick: 0,
      liquidity: 10n ** 22n,
      fee: 500n,
      fee0to1: 500n,
      fee1to0: 500n,
      tickSpacing: 10,
      ticks: new Map([
        [-600, 10n ** 22n],
        [600, -(10n ** 22n)],
      ]),
      sortedTicks: [-600, 600],
      wordLo: -2,
      wordHi: 2,
    },
    block: 100n,
    updatedAtMs: Date.now(),
    dirty: false,
  };
}

function makeV2Pool(address: Address, token0: Address, token1: Address, venueKey: Address): Pool {
  const [t0, t1] = token0.toLowerCase() < token1.toLowerCase() ? [token0, token1] : [token1, token0];
  return {
    meta: {
      id: address.toLowerCase(),
      address,
      kind: 'uniV2',
      venue: VENUE.UNIV2,
      venueKey,
      token0: t0,
      token1: t1,
      feeTier: 3000,
      tickSpacing: 0,
      hopData: '0x',
    },
    state: { type: 'v2', reserve0: 10n ** 22n, reserve1: 10n ** 22n, fee: 3000n },
    block: 100n,
    updatedAtMs: Date.now(),
    dirty: false,
  };
}

describe('LocalSwapDecoder & zero-RPC feed speculation', () => {
  const protocols = getProtocols('arbitrum');
  const uniV3Deployer = protocols.uniswapV3!.poolDeployer;
  const uniV3Router = protocols.uniswapV3!.swapRouter;
  const uniV2Factory = protocols.uniswapV2!.factory;
  const uniV4Manager = protocols.uniswapV4!.poolManager;
  const universalRouter = protocols.uniswapV4!.universalRouter;

  const v3Addr = '0x1111111111111111111111111111111111111111' as Address;
  const v2Addr = '0x2222222222222222222222222222222222222222' as Address;
  const arbWeth = '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1' as Address;
  const arbUsdc = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' as Address;

  it('decodes packed V3 paths accurately', () => {
    const packed = encodePacked(['address', 'uint24', 'address', 'uint24', 'address'], [arbWeth, 500, arbUsdc, 3000, WETH]);
    const hops = decodeV3Path(packed);
    expect(hops).toHaveLength(2);
    expect(hops![0]!.fee).toBe(500);
    expect(hops![1]!.fee).toBe(3000);
    expect(decodeV3Path('0x1234')).toBeNull();
  });

  it('swapExactInWithState matches amountOut and moves sqrtPriceX96 consistently', () => {
    const pool = makeV3Pool(v3Addr, arbWeth, arbUsdc, 500, uniV3Deployer);
    const amountIn = 5n * 10n ** 19n;
    const out = amountOut(pool, true, amountIn);
    const res = simulatePoolSwap(pool, true, amountIn);
    expect(res).not.toBeNull();
    expect(res!.amountOut).toBe(out);
    expect(res!.nextState.type).toBe('cl');
    if (res!.nextState.type === 'cl' && pool.state?.type === 'cl') {
      expect(res!.nextState.sqrtPriceX96 < pool.state.sqrtPriceX96).toBe(true);
      const direct = swapExactInWithState(pool.state, true, amountIn);
      expect(direct!.sqrtPriceX96).toBe(res!.nextState.sqrtPriceX96);
    }
  });

  it('predicts SwapRouter02 multicall(exactInputSingle) locally with zero RPC', () => {
    const pool = makeV3Pool(v3Addr, arbWeth, arbUsdc, 500, uniV3Deployer);
    const decoder = new LocalSwapDecoder([pool], protocols, arbWeth);
    const amountIn = 2n * 10n ** 19n;
    const inner = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: pool.meta.token0,
          tokenOut: pool.meta.token1,
          fee: 500,
          recipient: '0x3333333333333333333333333333333333333333',
          amountIn,
          amountOutMinimum: 1n,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    const data = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'multicall',
      args: [9999999999n, [inner]],
    });
    const res = decoder.predict({ to: uniV3Router, data, value: 0n });
    expect(res.kind).toBe('predicted');
    if (res.kind === 'predicted') {
      const next = res.updates.get(pool.meta.id);
      expect(next?.type).toBe('cl');
      const expected = simulatePoolSwap(pool, true, amountIn)!;
      expect(next).toEqual(expected.nextState);
    }
  });

  it('detects slippage revert locally without wasting RPC simulation', () => {
    const pool = makeV3Pool(v3Addr, arbWeth, arbUsdc, 500, uniV3Deployer);
    const decoder = new LocalSwapDecoder([pool], protocols, arbWeth);
    const data = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: pool.meta.token0,
          tokenOut: pool.meta.token1,
          fee: 500,
          recipient: '0x3333333333333333333333333333333333333333',
          amountIn: 10n ** 18n,
          amountOutMinimum: 10n ** 30n, // impossible minOut
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    expect(decoder.predict({ to: uniV3Router, data, value: 0n })).toEqual({ kind: 'reverts', reason: 'slippage' });
  });

  it('predicts Universal Router WRAP_ETH + V3_SWAP_EXACT_IN (with CONTRACT_BALANCE) and V2_SWAP_EXACT_IN', () => {
    const v3 = makeV3Pool(v3Addr, arbWeth, arbUsdc, 500, uniV3Deployer);
    const v2 = makeV2Pool(v2Addr, arbWeth, arbUsdc, uniV2Factory);
    const decoder = new LocalSwapDecoder([v3, v2], protocols, arbWeth);

    const wrapInput = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [universalRouter, 1n << 255n]);
    const path = encodePacked(['address', 'uint24', 'address'], [arbWeth, 500, arbUsdc]);
    const v3Input = encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }, { type: 'bool' }],
      [universalRouter, 1n << 255n, 1n, path, false],
    );
    const v2Input = encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address[]' }, { type: 'bool' }],
      ['0x3333333333333333333333333333333333333333', 1n << 255n, 1n, [arbUsdc, arbWeth], false],
    );
    // commands: WRAP_ETH (0x0b), V3_SWAP_EXACT_IN (0x00), V2_SWAP_EXACT_IN (0x08)
    const data = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'execute',
      args: ['0x0b0008', [wrapInput, v3Input, v2Input], 9999999999n],
    });
    const res = decoder.predict({ to: universalRouter, data, value: 5n * 10n ** 18n });
    expect(res.kind).toBe('predicted');
    if (res.kind === 'predicted') {
      expect(res.updates.has(v3.meta.id)).toBe(true);
      expect(res.updates.has(v2.meta.id)).toBe(true);
    }
  });

  it('predicts Universal Router V4_SWAP (SWAP_EXACT_IN_SINGLE) on native ETH/USDC and flags it in flagTx', async () => {
    const v4 = makeV4EthUsdcPool(uniV4Manager, arbUsdc);
    const decoder = new LocalSwapDecoder([v4], protocols, arbWeth);
    const amountIn = 10n ** 19n;

    const swapParam = encodeAbiParameters(
      [
        {
          type: 'tuple',
          components: [
            {
              type: 'tuple',
              name: 'poolKey',
              components: [
                { type: 'address', name: 'currency0' },
                { type: 'address', name: 'currency1' },
                { type: 'uint24', name: 'fee' },
                { type: 'int24', name: 'tickSpacing' },
                { type: 'address', name: 'hooks' },
              ],
            },
            { type: 'bool', name: 'zeroForOne' },
            { type: 'uint128', name: 'amountIn' },
            { type: 'uint128', name: 'amountOutMinimum' },
            { type: 'bytes', name: 'hookData' },
          ],
        },
      ],
      [
        {
          poolKey: v4.meta.v4!.key,
          zeroForOne: true,
          amountIn,
          amountOutMinimum: 1n,
          hookData: '0x',
        },
      ],
    );
    // V4_SWAP input: (bytes actions, bytes[] params), action 0x06 = SWAP_EXACT_IN_SINGLE
    const v4Input = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], ['0x06', [swapParam]]);
    const data = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'execute',
      args: ['0x10', [v4Input], 9999999999n],
    });
    const res = decoder.predict({ to: universalRouter, data, value: amountIn });
    expect(res.kind).toBe('predicted');
    if (res.kind === 'predicted') {
      expect(res.updates.has(v4.meta.id)).toBe(true);
    }

    // Verify flagTx catches native ETH + 1 tracked token (USDC) to Universal Router!
    const acct = privateKeyToAccount(`0x${'22'.repeat(32)}`);
    const raw = await acct.signTransaction({
      chainId: 42161,
      type: 'eip1559',
      to: universalRouter,
      data,
      value: amountIn,
      nonce: 0,
      gas: 300_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 0n,
    });
    const flagged = flagTx(
      Buffer.from(raw.slice(2), 'hex'),
      new Set([uniV4Manager.toLowerCase().slice(2)]),
      new Set([arbUsdc.toLowerCase().slice(2)]),
      { routers: decoder.knownRoutersNoPrefix() },
    );
    expect(flagged).toBe(true);
  });

  it('FeedSpeculator uses LocalSwapDecoder with 0 RPC calls and updates ChainWatcher including V4 pools', async () => {
    const v4 = makeV4EthUsdcPool(uniV4Manager, arbUsdc);
    const watcher = makeWatcher([v4]);
    watcher.onHead(head(50n));
    const decoder = new LocalSwapDecoder([v4], protocols, arbWeth);
    let rpcSimCalled = 0;
    const spec = new FeedSpeculator({
      client: {} as never,
      watcher,
      localDecoder: decoder,
      localOnly: true,
      logger: nullLogger,
      simulate: async () => {
        rpcSimCalled++;
        return { ok: true, logs: [] };
      },
    });
    const amountIn = 5n * 10n ** 18n;
    const swapParam = encodeAbiParameters(
      [
        {
          type: 'tuple',
          components: [
            {
              type: 'tuple',
              name: 'poolKey',
              components: [
                { type: 'address', name: 'currency0' },
                { type: 'address', name: 'currency1' },
                { type: 'uint24', name: 'fee' },
                { type: 'int24', name: 'tickSpacing' },
                { type: 'address', name: 'hooks' },
              ],
            },
            { type: 'bool', name: 'zeroForOne' },
            { type: 'uint128', name: 'amountIn' },
            { type: 'uint128', name: 'amountOutMinimum' },
            { type: 'bytes', name: 'hookData' },
          ],
        },
      ],
      [{ poolKey: v4.meta.v4!.key, zeroForOne: true, amountIn, amountOutMinimum: 1n, hookData: '0x' }],
    );
    const v4Input = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], ['0x06', [swapParam]]);
    const data = encodeFunctionData({ abi: ROUTER_ABI, functionName: 'execute', args: ['0x10', [v4Input], 9999999999n] });
    const acct = privateKeyToAccount(`0x${'33'.repeat(32)}`);
    const raw = await acct.signTransaction({
      chainId: 42161,
      type: 'eip1559',
      to: universalRouter,
      data,
      value: amountIn,
      nonce: 0,
      gas: 300_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 0n,
    });
    const txHash = `0x${'ab'.repeat(32)}` as Hex;
    await spec.onFlagged({ seq: 1, hash: txHash, raw: Buffer.from(raw.slice(2), 'hex') });

    expect(rpcSimCalled).toBe(0);
    expect(spec.stats.localPredicted).toBe(1);
    expect(spec.stats.applied).toBe(1);
    // Verify ChainWatcher tracks pending state for V4 pool ID too!
    const pend = watcher.pendingFor([v4.meta.id]);
    expect(pend !== 'conflict' && pend?.tx.hash).toBe(txHash);
    expect(watcher.pendingHash([v4.meta.id])).toBe(txHash);
    expect(spec.summaryLine()).toContain('1 local 0-RPC');
    watcher.stop();
  });

  it('auto-disables unsupported eth_simulateV1 fallback after 3 consecutive unsupported errors', async () => {
    let calls = 0;
    const spec = new FeedSpeculator({
      client: {} as never,
      watcher: { applySpeculative: () => [] },
      logger: nullLogger,
      simulate: async () => {
        calls++;
        throw new Error('Method eth_simulateV1 not found');
      },
    });
    const acct = privateKeyToAccount(`0x${'44'.repeat(32)}`);
    const raw = await acct.signTransaction({
      chainId: 42161,
      type: 'eip1559',
      to: '0x9999999999999999999999999999999999999999',
      data: '0xdeadbeef',
      nonce: 0,
      gas: 100_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 0n,
    });
    const bytes = Buffer.from(raw.slice(2), 'hex');
    for (let i = 0; i < 6; i++) {
      await spec.onFlagged({ seq: i, hash: `0x${String(i).repeat(64).slice(0, 64)}` as Hex, raw: bytes });
    }
    expect(calls).toBe(3); // stopped calling broken RPC after 3 failures
    expect(spec.stats.rpcErrors).toBe(3);
  });

  it('returns unsupported for unknown router calls rather than guessing', () => {
    const pool = makeV3Pool(v3Addr, WETH, USDC, 500, uniV3Deployer);
    const decoder = new LocalSwapDecoder([pool], protocols, WETH);
    expect(decoder.predict({ to: '0x9999999999999999999999999999999999999999', data: '0x12345678', value: 0n })).toEqual({
      kind: 'unsupported',
    });
  });

  it('decodes Camelot V3 (Algebra) exactInputSingle, exactInput packed paths, and registers its router', () => {
    const algPath = encodePacked(['address', 'address', 'address'], [arbWeth, arbUsdc, WETH]);
    const tokens = decodeAlgebraPath(algPath);
    expect(tokens).toHaveLength(3);
    expect(decodeAlgebraPath('0x1234')).toBeNull();

    const camelotFactory = protocols.camelotV3!.factory;
    const camelotRouter = protocols.camelotV3!.swapRouter;
    const basePool = makeV3Pool('0x4444444444444444444444444444444444444444' as Address, arbWeth, arbUsdc, 0, camelotFactory);
    const algPool: Pool = {
      ...basePool,
      meta: { ...basePool.meta, kind: 'algebra', venue: VENUE.ALGEBRA, feeTier: 0 },
      state: { ...(basePool.state as Extract<Pool['state'], { type: 'cl' }>), fee: 500n, fee0to1: 500n, fee1to0: 500n },
    };
    const decoder = new LocalSwapDecoder([algPool], protocols, arbWeth);
    expect(decoder.knownRoutersNoPrefix().has(camelotRouter.toLowerCase().slice(2))).toBe(true);

    const ALG_ABI = parseAbi([
      'function exactInputSingle((address tokenIn, address tokenOut, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 limitSqrtPrice) params)',
      'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params)',
    ]);
    const amountIn = 3n * 10n ** 19n;
    const singleData = encodeFunctionData({
      abi: ALG_ABI,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: algPool.meta.token0,
          tokenOut: algPool.meta.token1,
          recipient: '0x3333333333333333333333333333333333333333',
          deadline: 9999999999n,
          amountIn,
          amountOutMinimum: 1n,
          limitSqrtPrice: 0n,
        },
      ],
    });
    const res1 = decoder.predict({ to: camelotRouter, data: singleData, value: 0n });
    expect(res1.kind).toBe('predicted');
    if (res1.kind === 'predicted') {
      expect(res1.updates.get(algPool.meta.id)).toEqual(simulatePoolSwap(algPool, true, amountIn)!.nextState);
    }

    const pathData = encodeFunctionData({
      abi: ALG_ABI,
      functionName: 'exactInput',
      args: [
        {
          path: encodePacked(['address', 'address'], [algPool.meta.token0, algPool.meta.token1]),
          recipient: '0x3333333333333333333333333333333333333333',
          deadline: 9999999999n,
          amountIn,
          amountOutMinimum: 1n,
        },
      ],
    });
    const res2 = decoder.predict({ to: camelotRouter, data: pathData, value: 0n });
    expect(res2.kind).toBe('predicted');
    if (res2.kind === 'predicted') {
      expect(res2.updates.get(algPool.meta.id)).toEqual(simulatePoolSwap(algPool, true, amountIn)!.nextState);
    }
  });

  it('decodes Aerodrome Slipstream exactInputSingle keyed by int24 tickSpacing', () => {
    const baseProtocols = getProtocols('base');
    const slipFactory = baseProtocols.slipstream!.factories[0]!;
    const slipRouter = baseProtocols.slipstream!.swapRouter;
    const basePool = makeV3Pool('0x5555555555555555555555555555555555555555' as Address, arbWeth, arbUsdc, 0, slipFactory);
    const slipPool: Pool = {
      ...basePool,
      meta: { ...basePool.meta, kind: 'slipstream', venue: VENUE.SLIPSTREAM, feeTier: 0, tickSpacing: 100 },
      state: { ...(basePool.state as Extract<Pool['state'], { type: 'cl' }>), fee: 500n, fee0to1: 500n, fee1to0: 500n, tickSpacing: 100 },
    };
    const decoder = new LocalSwapDecoder([slipPool], baseProtocols, arbWeth);
    expect(decoder.knownRoutersNoPrefix().has(slipRouter.toLowerCase().slice(2))).toBe(true);

    const SLIP_ABI = parseAbi([
      'function exactInputSingle((address tokenIn, address tokenOut, int24 tickSpacing, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)',
    ]);
    const amountIn = 2n * 10n ** 19n;
    const data = encodeFunctionData({
      abi: SLIP_ABI,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: slipPool.meta.token0,
          tokenOut: slipPool.meta.token1,
          tickSpacing: 100,
          recipient: '0x3333333333333333333333333333333333333333',
          deadline: 9999999999n,
          amountIn,
          amountOutMinimum: 1n,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    const res = decoder.predict({ to: slipRouter, data, value: 0n });
    expect(res.kind).toBe('predicted');
    if (res.kind === 'predicted') {
      expect(res.updates.get(slipPool.meta.id)).toEqual(simulatePoolSwap(slipPool, true, amountIn)!.nextState);
    }
  });
});
