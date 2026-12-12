import { describe, expect, it } from 'vitest';
import { FLASH_SOURCE, STRATEGY, VENUE, encodeLiquidation, encodeMorphoLiquidation, hopData } from '../../src/core/planCodec.js';
import { SignBudget, buildChainPolicy, validateTx } from '../../src/signer/validator.js';
import { ANVIL_ADDR, EXECUTOR, LIMITS, META, NOW, SLIP_KEY, UNIV3_KEY, USDC, WETH, ZERO, crossDexPlan, executeTx } from './fixtures.js';

const policy = buildChainPolicy('base', EXECUTOR);
const run = (tx = executeTx(), meta: Parameters<typeof validateTx>[2] = META) => validateTx(policy, tx, meta, ANVIL_ADDR, LIMITS, NOW);

describe('signer validator: accepts', () => {
  it('a well-formed cross-dex execute', () => {
    const r = run();
    expect(r.kind).toBe('execute');
    expect(r.plan?.hops).toHaveLength(2);
  });

  it('a liquidation with matching params', () => {
    const plan = crossDexPlan({
      flashSource: FLASH_SOURCE.UNIV4,
      hops: [{ venue: VENUE.UNIV3, venueKey: UNIV3_KEY, pool: ZERO, tokenIn: WETH, tokenOut: USDC, minOut: 1n, data: hopData.v3Fee(500) }],
      extra: encodeLiquidation({ collateralAsset: WETH, debtAsset: USDC, user: '0x2222222222222222222222222222222222222222', debtToCover: 10n ** 9n }),
    });
    expect(run(executeTx(plan, {}, STRATEGY.LIQUIDATION)).strategyId).toBe(STRATEGY.LIQUIDATION);
  });

  it('a cancel self-transfer', () => {
    expect(run(executeTx(undefined, { to: ANVIL_ADDR, data: '0x', gas: 21_000n }), { kind: 'cancel' }).kind).toBe('cancel');
  });
});

describe('signer validator: rejects', () => {
  const cases: [string, () => unknown, RegExp][] = [
    ['wrong target', () => run(executeTx(undefined, { to: '0x3333333333333333333333333333333333333333' })), /not the allowlisted executor/],
    ['non-zero value', () => run(executeTx(undefined, { value: 1n })), /msg.value/],
    ['wrong chain', () => run(executeTx(undefined, { chainId: 42161 })), /chainId/],
    ['gas over cap', () => run(executeTx(undefined, { gas: 3_000_001n })), /gas/],
    ['tip over cap', () => run(executeTx(undefined, { maxPriorityFeePerGas: 6_000_000_000n, maxFeePerGas: 7_000_000_000n })), /maxPriorityFeePerGas/],
    ['tip > maxFee', () => run(executeTx(undefined, { maxPriorityFeePerGas: 30_000_000n })), /> maxFeePerGas/],
    ['arbitrary calldata', () => run(executeTx(undefined, { data: '0xa9059cbb' })), /not a decodable execute/],
    ['zero minProfit', () => run(executeTx(crossDexPlan({ minProfit: 0n }))), /minProfit must be > 0/],
    ['expired plan', () => run(executeTx(crossDexPlan({ deadline: BigInt(NOW - 1) }))), /deadline already passed/],
    ['far-future deadline', () => run(executeTx(crossDexPlan({ deadline: BigInt(NOW + 3600) }))), /more than 120s/],
    ['unknown flash token', () => run(executeTx(crossDexPlan({ flashToken: '0x4444444444444444444444444444444444444444' }))), /not in registry/],
    ['decimals mismatch claim', () => run(executeTx(), { ...META, flashToken: { symbol: 'USDC', decimals: 18 } }), /registry USDC\/6/],
    ['symbol mismatch claim', () => run(executeTx(), { ...META, flashToken: { symbol: 'USDT', decimals: 6 } }), /claim/],
    [
      'non-allowlisted intermediate token',
      () =>
        run(
          executeTx(
            crossDexPlan({
              hops: [
                { venue: VENUE.UNIV3, venueKey: UNIV3_KEY, pool: ZERO, tokenIn: USDC, tokenOut: '0x5555555555555555555555555555555555555555', minOut: 1n, data: hopData.v3Fee(500) },
                { venue: VENUE.UNIV3, venueKey: UNIV3_KEY, pool: ZERO, tokenIn: '0x5555555555555555555555555555555555555555', tokenOut: USDC, minOut: 1n, data: hopData.v3Fee(500) },
              ],
            }),
          ),
        ),
      /not allowlisted/,
    ],
    [
      'venue key of the wrong kind',
      () =>
        run(
          executeTx(
            crossDexPlan({
              hops: [
                { venue: VENUE.UNIV3, venueKey: SLIP_KEY, pool: ZERO, tokenIn: USDC, tokenOut: WETH, minOut: 1n, data: hopData.v3Fee(500) },
                { venue: VENUE.SLIPSTREAM, venueKey: SLIP_KEY, pool: ZERO, tokenIn: WETH, tokenOut: USDC, minOut: 1n, data: hopData.tickSpacing(100) },
              ],
            }),
          ),
        ),
      /not allowlisted for kind/,
    ],
    [
      'non-allowlisted v4 hook',
      () =>
        run(
          executeTx(
            crossDexPlan({
              hops: [
                crossDexPlan().hops[0]!,
                {
                  venue: VENUE.UNIV4,
                  venueKey: ZERO,
                  pool: ZERO,
                  tokenIn: WETH,
                  tokenOut: USDC,
                  minOut: 1n,
                  data: hopData.v4({ currency0: ZERO, currency1: USDC, fee: 500, tickSpacing: 10, hooks: '0x6666666666666666666666666666666666666666' }),
                },
              ],
            }),
          ),
        ),
      /hook/,
    ],
    ['curve pool not allowlisted', () => run(executeTx(crossDexPlan({ hops: [crossDexPlan().hops[0]!, { venue: VENUE.CURVE, venueKey: ZERO, pool: '0x7777777777777777777777777777777777777777', tokenIn: WETH, tokenOut: USDC, minOut: 1n, data: hopData.curve(0, 1) }] }))), /curve pool/],
    ['broken route', () => run(executeTx(crossDexPlan({ hops: [crossDexPlan().hops[0]!, { ...crossDexPlan().hops[1]!, tokenIn: USDC, tokenOut: WETH }] }))), /tokenIn == tokenOut|broken route/],
    ['wrong strategy shape', () => run(executeTx(crossDexPlan(), {}, STRATEGY.TRIANGULAR)), /triangular/],
    ['flashNative without v4', () => run(executeTx(crossDexPlan({ flashSource: FLASH_SOURCE.AAVE_V3, flashNative: true }))), /flashNative/],
    ['flashNative with a non-WETH flash token', () => run(executeTx(crossDexPlan({ flashNative: true }))), /wrapped native/],
    ['negative fee', () => run(executeTx(undefined, { maxPriorityFeePerGas: -1n })), /non-negative/],
    [
      'v4 pool whose currencies are not the hop tokens',
      () => run(executeTx(crossDexPlan({ hops: [crossDexPlan().hops[0]!, { venue: VENUE.UNIV4, venueKey: ZERO, pool: ZERO, tokenIn: WETH, tokenOut: USDC, minOut: 1n, data: hopData.v4({ currency0: ZERO, currency1: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02914', fee: 500, tickSpacing: 10, hooks: ZERO }) }] }))),
      /currencies do not match/,
    ],
    [
      'liquidation covering more debt than the flash loan',
      () =>
        run(
          executeTx(
            crossDexPlan({
              hops: [{ venue: VENUE.UNIV3, venueKey: UNIV3_KEY, pool: ZERO, tokenIn: WETH, tokenOut: USDC, minOut: 1n, data: hopData.v3Fee(500) }],
              extra: encodeLiquidation({ collateralAsset: WETH, debtAsset: USDC, user: '0x2222222222222222222222222222222222222222', debtToCover: 30_000_000_000n }),
            }),
            {},
            STRATEGY.LIQUIDATION,
          ),
        ),
      /exceeds flashAmount/,
    ],
    ['cancel to a third party', () => run(executeTx(undefined, { to: EXECUTOR, data: '0x', gas: 21_000n }), { kind: 'cancel' }), /self-transfer/],
    ['cancel with calldata', () => run(executeTx(undefined, { to: ANVIL_ADDR, data: '0x01', gas: 21_000n }), { kind: 'cancel' }), /empty calldata/],
  ];
  it.each(cases)('%s', (_name, fn, re) => {
    expect(fn).toThrow(re);
  });
});

describe('SignBudget', () => {
  it('rate limits per minute', () => {
    const b = new SignBudget(2, 10);
    b.take(1, 1, 0);
    b.take(1, 2, 1);
    expect(() => b.take(1, 3, 2)).toThrow(/rate limit/);
    expect(() => b.take(1, 3, 60_001)).not.toThrow();
  });
  it('caps signatures per nonce', () => {
    const b = new SignBudget(100, 2);
    b.take(1, 9);
    b.take(1, 9);
    expect(() => b.take(1, 9)).toThrow(/signature cap/);
    expect(() => b.take(2, 9)).not.toThrow();
  });
});

describe('signer validator: price checks', () => {
  const pool = '0xd0b53D9277642d899DF5C87A3966A349A798F224' as const;
  const withPools = (checks: import('../../src/core/planCodec.js').PriceCheck[]) =>
    crossDexPlan({ hops: crossDexPlan().hops.map((h, i) => (i === 0 ? { ...h, pool } : h)), checks });

  it('accepts a check on a hop pool', () => {
    expect(run(executeTx(withPools([{ pool, minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n }]))).kind).toBe('execute');
  });
  it('rejects a check on a pool the route does not trade', () => {
    expect(() => run(executeTx(withPools([{ pool: '0x8888888888888888888888888888888888888888', minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n }])))).toThrow(/not a hop pool/);
  });
  it('rejects a check aimed at a v4 hop "pool" (not authenticated by the executor)', () => {
    const v4hop = { venue: VENUE.UNIV4, venueKey: ZERO, pool, tokenIn: WETH, tokenOut: USDC, minOut: 1n, data: hopData.v4({ currency0: ZERO, currency1: USDC, fee: 500, tickSpacing: 10, hooks: ZERO }) };
    const plan = crossDexPlan({ hops: [crossDexPlan().hops[0]!, v4hop], checks: [{ pool, minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n }] });
    expect(() => run(executeTx(plan))).toThrow(/not a hop pool/);
  });
  it('rejects an inverted band', () => {
    expect(() => run(executeTx(withPools([{ pool, minSqrtPriceX96: 3n, maxSqrtPriceX96: 2n }])))).toThrow(/min > max/);
  });
});

describe('retired executors', () => {
  it('refuses to build a policy for a retired executor', async () => {
    const { RETIRED_EXECUTORS } = await import('../../src/config/registry/retired.js');
    (RETIRED_EXECUTORS.base as string[]).push(EXECUTOR);
    try {
      expect(() => buildChainPolicy('base', EXECUTOR)).toThrow(/retired/);
    } finally {
      (RETIRED_EXECUTORS.base as string[]).pop();
    }
  });
});

describe('signer validator: Morpho (12 Dec)', () => {
  const market = { loanToken: USDC, collateralToken: WETH, oracle: '0x00000000000000000000000000000000000000aa' as const, irm: '0x00000000000000000000000000000000000000bb' as const, lltv: 86n * 10n ** 16n };
  const liq = (over: Record<string, unknown> = {}, p: Record<string, unknown> = {}) =>
    crossDexPlan({
      flashSource: FLASH_SOURCE.NONE,
      hops: [{ venue: VENUE.UNIV3, venueKey: UNIV3_KEY, pool: ZERO, tokenIn: WETH, tokenOut: USDC, minOut: 1n, data: hopData.v3Fee(500) }],
      extra: encodeMorphoLiquidation({ market, borrower: '0x2222222222222222222222222222222222222222', seizedAssets: 0n, repaidShares: 10n ** 12n, ...over }),
      ...p,
    });

  it('accepts a Morpho liquidation and a Morpho flash loan', () => {
    expect(run(executeTx(liq(), {}, STRATEGY.MORPHO_LIQUIDATION)).strategyId).toBe(STRATEGY.MORPHO_LIQUIDATION);
    expect(run(executeTx(crossDexPlan({ flashSource: FLASH_SOURCE.MORPHO }))).kind).toBe('execute');
  });

  it('rejects a flash loan around it, both or neither amount, and a foreign loan token', () => {
    expect(() => run(executeTx(liq({}, { flashSource: FLASH_SOURCE.UNIV4 }), {}, STRATEGY.MORPHO_LIQUIDATION))).toThrow(/no flash loan/);
    expect(() => run(executeTx(liq({ seizedAssets: 1n }), {}, STRATEGY.MORPHO_LIQUIDATION))).toThrow(/exactly one/);
    expect(() => run(executeTx(liq({ repaidShares: 0n }), {}, STRATEGY.MORPHO_LIQUIDATION))).toThrow(/exactly one/);
    expect(() => run(executeTx(liq({ market: { ...market, loanToken: WETH } }), {}, STRATEGY.MORPHO_LIQUIDATION))).toThrow(/loanToken/);
  });
});
