import { decodeFunctionData, encodeEventTopics, encodeFunctionResult, getAddress, pad, parseAbi, parseAbiItem, type Address, type Hex, type PublicClient } from 'viem';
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

describe('MorphoWorker sentry: event-driven position reads (13 Dec)', () => {
  const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as Address;
  const MC3_ABI = parseAbi([
    'struct Call3 { address target; bool allowFailure; bytes callData; }',
    'struct Result { bool success; bytes returnData; }',
    'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
  ]);
  const M_ABI = parseAbi([
    'function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)',
    'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
    'function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)',
    'function price() view returns (uint256)',
  ]);
  const ID = pad('0x01');
  const ORACLE = getAddress('0x00000000000000000000000000000000000000aa');
  const MORPHO = getAddress('0x00000000000000000000000000000000000000cc');
  const ALICE = '0x00000000000000000000000000000000000a11ce' as Address;
  const borrowTopic = encodeEventTopics({ abi: [parseAbiItem('event Borrow(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)')], eventName: 'Borrow' })[0]!;
  const repayTopic = encodeEventTopics({ abi: [parseAbiItem('event Repay(bytes32 indexed id, address indexed caller, address indexed onBehalf, uint256 assets, uint256 shares)')], eventName: 'Repay' })[0]!;

  function setup() {
    const st = {
      price: PRICE_2000,
      // 1,700 USDC on 1 WETH, LLTV 86%: capacity 1,720 (ratio ~1.012)
      pos: { [BORROWER.toLowerCase()]: [0n, 1_700n * 10n ** 12n, E18], [ALICE.toLowerCase()]: [0n, 500n * 10n ** 12n, E18] } as Record<string, bigint[]>,
      logs: [] as { block: bigint; topics: Hex[] }[],
      reads: { position: [] as string[], market: 0, price: 0 },
    };
    const client = {
      chain: { contracts: { multicall3: { address: MC3 } } },
      getBlockNumber: async () => 1_000n,
      request: async ({ params }: { params: [{ fromBlock: Hex; toBlock: Hex }] }) => {
        const from = BigInt(params[0].fromBlock);
        const to = BigInt(params[0].toBlock);
        return st.logs.filter((l) => l.block >= from && l.block <= to);
      },
      call: async ({ data }: { data: Hex }) => {
        const { args } = decodeFunctionData({ abi: MC3_ABI, data });
        const results = (args[0] as readonly { callData: Hex }[]).map((c) => {
          const d = decodeFunctionData({ abi: M_ABI, data: c.callData });
          let r: Hex;
          if (d.functionName === 'idToMarketParams') r = encodeFunctionResult({ abi: M_ABI, functionName: 'idToMarketParams', result: [USDC, WETH, ORACLE, ORACLE, (86n * WAD) / 100n] });
          else if (d.functionName === 'market') (st.reads.market++, (r = encodeFunctionResult({ abi: M_ABI, functionName: 'market', result: [0n, 0n, 10n ** 12n, 10n ** 18n, 0n, 0n] })));
          else if (d.functionName === 'price') (st.reads.price++, (r = encodeFunctionResult({ abi: M_ABI, functionName: 'price', result: st.price })));
          else {
            const u = (d.args![1] as string).toLowerCase();
            st.reads.position.push(u);
            const p = st.pos[u] ?? [0n, 0n, 0n];
            r = encodeFunctionResult({ abi: M_ABI, functionName: 'position', result: [p[0]!, p[1]!, p[2]!] as never });
          }
          return { success: true, returnData: r };
        });
        return { data: encodeFunctionResult({ abi: MC3_ABI, functionName: 'aggregate3', result: results }) };
      },
    } as unknown as PublicClient;
    let now = 1_000_000;
    let head = 1_000n;
    const sent: ExecutionRequest[] = [];
    const w = new MorphoWorker({
      chain: 'base',
      client,
      morpho: { address: MORPHO, adaptiveCurveIrm: ORACLE, deployBlock: 0 },
      tokens,
      prices: { get: (t) => (t.toLowerCase() === USDC.toLowerCase() ? 1 : 2_000) },
      pools: () => [v2Pool(tok('WETH'), tok('USDC'), 2_000, 10_000)],
      isFresh: () => true,
      submitter: { submit: async (r) => (sent.push(r), { status: 'skipped' }) },
      logger: nullLogger,
      cfg: { minProfitUsd: 1, maxTradeUsd: 1_000_000, sweepMs: 1_800_000, hotSweepMs: 1_000, lookbackBlocks: 10_000n, logSpan: 100_000n, deadlineSec: 60 },
      head: () => head,
      clock: () => now,
    });
    (w as unknown as { running: boolean }).running = true;
    st.logs.push({ block: 10n, topics: [borrowTopic, ID, pad(BORROWER), pad(BORROWER)] }, { block: 11n, topics: [borrowTopic, ID, pad(ALICE), pad(ALICE)] });
    return { w, st, sent, tick: (ms: number) => (now += ms), setHead: (h: bigint) => (head = h) };
  }

  it('reads positions once; later checks re-read only the near-line markets, not positions', async () => {
    const { w, st } = setup();
    await w.mine();
    await w.sweep(false);
    expect(st.reads.position.sort()).toEqual([ALICE.toLowerCase(), BORROWER.toLowerCase()].sort());
    st.reads.position = [];
    const m0 = st.reads.market;
    await w.sweep(true);
    expect(st.reads.position).toEqual([]); // no events: no position reads
    expect(st.reads.market).toBe(m0 + 1); // the market holds a position at ratio ~1.012: hot
    expect(w.statusFields()).toMatchObject({ morpho: { checks: 1 } });
  });

  it('a price drop is caught from market state alone and liquidates without re-reading the position', async () => {
    const { w, st, sent, tick } = setup();
    await w.mine();
    await w.sweep(false);
    st.reads.position = [];
    st.price = (PRICE_2000 * 97n) / 100n;
    tick(5_000);
    w.onPriceUpdate();
    await w.sweep(true);
    expect(st.reads.position).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(w.stats.liquidatable).toBe(1);
  });

  it('a Repay event marks the position for reading; a repaid position is dropped', async () => {
    const { w, st, setHead } = setup();
    await w.mine();
    await w.sweep(false);
    st.reads.position = [];
    st.pos[ALICE.toLowerCase()] = [0n, 0n, E18];
    st.logs.push({ block: 1_005n, topics: [repayTopic, ID, pad(ALICE), pad(ALICE)] });
    setHead(1_005n);
    await w.mine();
    await w.sweep(true);
    expect(st.reads.position).toEqual([ALICE.toLowerCase()]);
    expect(w.stats.borrowers).toBe(1);
  });
});
