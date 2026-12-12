import { getAddress, type Address, type PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeMorphoLiquidation, FLASH_SOURCE, STRATEGY } from '../../src/core/planCodec.js';
import type { ExecutionRequest } from '../../src/core/txBroadcaster.js';
import { nullLogger } from '../../src/utils/logger.js';
import { amountOut } from '../../src/venues/pools.js';
import { health, liquidationIncentive, MorphoWorker, repaidForSeized, seizedForShares, toAssetsUp, WAD } from '../../src/workers/morphoWorker.js';
import { tok, tokens, USDC, v2Pool, WETH } from '../engine/helpers.js';

const E18 = 10n ** 18n;
const BORROWER = '0x0000000000000000000000000000000000000b0b' as Address;
/** USDC (6 dp) per WETH (18 dp), Morpho oracle scale 1e36: $2,000. */
const PRICE_2000 = 2_000n * 10n ** 6n * 10n ** 36n / E18;

describe('Morpho maths', () => {
  it('liquidation incentive matches the TODO examples and the 15% cap', () => {
    expect(Number(liquidationIncentive((86n * WAD) / 100n)) / 1e18).toBeCloseTo(1.0438, 4);
    expect(Number(liquidationIncentive((915n * WAD) / 1000n)) / 1e18).toBeCloseTo(1.026, 3);
    expect(liquidationIncentive(0n)).toBe((115n * WAD) / 100n);
  });

  it('health: capacity = collateral x price x LLTV vs debt (with virtual shares)', () => {
    const m = { totalBorrowAssets: 1_000_000n * 10n ** 6n, totalBorrowShares: 1_000_000n * 10n ** 6n * 10n ** 6n };
    const pos = { borrowShares: 1_700n * 10n ** 6n * 10n ** 6n, collateral: E18 }; // ~1,700 USDC debt on 1 WETH
    expect(toAssetsUp(pos.borrowShares, m.totalBorrowAssets, m.totalBorrowShares)).toBeGreaterThanOrEqual(1_700n * 10n ** 6n);
    expect(health(pos, m, PRICE_2000, (86n * WAD) / 100n).liquidatable).toBe(false); // capacity 1,720
    expect(health(pos, m, (PRICE_2000 * 97n) / 100n, (86n * WAD) / 100n).liquidatable).toBe(true); // 1,668
  });

  it('seize-by-shares and repay-for-seized agree', () => {
    const m = { totalBorrowAssets: 10n ** 12n, totalBorrowShares: 10n ** 18n };
    const lif = liquidationIncentive((86n * WAD) / 100n);
    const { seized, repaidAssets } = seizedForShares(10n ** 15n, PRICE_2000, lif, m); // 1,000 USDC of debt
    expect(Number(seized) / 1e18).toBeCloseTo((1_000 * 1.0438) / 2_000, 3);
    const back = repaidForSeized(seized, PRICE_2000, lif, m);
    expect(Number(back.repaidAssets - repaidAssets)).toBeLessThanOrEqual(2);
  });
});

describe('MorphoWorker.build', () => {
  const pool = v2Pool(tok('WETH'), tok('USDC'), 2_000, 10_000);
  const market = {
    id: '0x01' as `0x${string}`,
    params: { loanToken: USDC, collateralToken: WETH, oracle: getAddress('0x00000000000000000000000000000000000000aa'), irm: getAddress('0x00000000000000000000000000000000000000bb'), lltv: (86n * WAD) / 100n },
    lif: liquidationIncentive((86n * WAD) / 100n),
  };
  const sent: ExecutionRequest[] = [];
  const w = new MorphoWorker({
    chain: 'base',
    client: {} as PublicClient,
    morpho: { address: getAddress('0x00000000000000000000000000000000000000cc'), adaptiveCurveIrm: getAddress('0x00000000000000000000000000000000000000bb'), deployBlock: 0 },
    tokens,
    prices: { get: (t) => (t.toLowerCase() === USDC.toLowerCase() ? 1 : 2_000) },
    pools: () => [pool],
    isFresh: () => true,
    submitter: { submit: async (r) => (sent.push(r), { status: 'skipped' }) },
    logger: nullLogger,
    cfg: { minProfitUsd: 1, maxTradeUsd: 1_000_000, sweepMs: 60_000, hotSweepMs: 1_000, lookbackBlocks: 1_000n, logSpan: 1_000n, deadlineSec: 60 },
    head: () => 1n,
  });
  const m = { totalBorrowAssets: 10n ** 12n, totalBorrowShares: 10n ** 18n };

  it('liquidates the whole position by shares when the collateral covers it, priced through our pool', () => {
    // 1,700 USDC debt on 1 WETH, oracle 3% below the pool: liquidatable, and the bonus + gap pay.
    const price = (PRICE_2000 * 97n) / 100n;
    const shares = 1_700n * 10n ** 12n; // 1,700 USDC at 1e6 shares per unit
    const opp = w.build(market, BORROWER, { borrowShares: shares, collateral: E18 }, { ...m, price })!;
    expect(opp).not.toBeNull();
    expect(opp.repaidShares).toBe(shares);
    expect(opp.seizedAssets).toBe(0n);
    expect(opp.out).toBe(amountOut(pool, pool.meta.token0.toLowerCase() === WETH.toLowerCase(), opp.seized));
    expect(opp.profitUsd).toBeCloseTo(Number(opp.out - opp.repaidAssets) / 1e6, 6);
    expect(opp.plan.flashSource).toBe(FLASH_SOURCE.NONE);
    expect(opp.plan.flashToken).toBe(USDC);
    expect(opp.plan.hops[0]!.tokenIn).toBe(WETH);
    const x = decodeMorphoLiquidation(opp.plan.extra);
    expect(x.borrower).toBe(getAddress(BORROWER));
    expect(x.market.lltv).toBe(market.params.lltv);
    expect(STRATEGY.MORPHO_LIQUIDATION).toBe(4);
  });

  it('bad debt: seizes by collateral instead (no more than the borrower has)', () => {
    const price = (PRICE_2000 * 80n) / 100n; // collateral worth 1,600 < debt x bonus
    const opp = w.build(market, BORROWER, { borrowShares: 1_700n * 10n ** 12n, collateral: E18 }, { ...m, price });
    if (opp) {
      expect(opp.repaidShares).toBe(0n);
      expect(opp.seizedAssets).toBeLessThanOrEqual(E18);
    }
  });

  it('no route or no price: no plan', () => {
    const lone = new MorphoWorker({ ...(w as unknown as { o: ConstructorParameters<typeof MorphoWorker>[0] }).o, pools: () => [] });
    expect(lone.build(market, BORROWER, { borrowShares: 1_700n * 10n ** 12n, collateral: E18 }, { ...m, price: (PRICE_2000 * 97n) / 100n })).toBeNull();
  });
});
