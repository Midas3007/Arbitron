import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeFunctionData, encodeFunctionResult, getAddress, pad, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeLiquidation, STRATEGY } from '../../src/core/planCodec.js';
import type { ExecutionRequest } from '../../src/core/txBroadcaster.js';
import type { FlashBook } from '../../src/engine/flash.js';
import { nullLogger } from '../../src/utils/logger.js';
import { amountOut, type Pool } from '../../src/venues/pools.js';
import { effectiveBonusBps, LiquidationWorker, type LiquidationConfig } from '../../src/workers/liquidationWorker.js';
import { cbBTC, tok, tokens, USDC, v2Pool, WETH } from '../engine/helpers.js';

const AAVE = {
  pool: '0x00000000000000000000000000000000000a4e01' as Address,
  addressesProvider: '0x00000000000000000000000000000000000a4e02' as Address,
  oracle: '0x00000000000000000000000000000000000a4e03' as Address,
  dataProvider: '0x00000000000000000000000000000000000a4e04' as Address,
};
const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as Address;
const MC3_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const ACCOUNT_ABI = parseAbi(['function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)']);
const E18 = 10n ** 18n;
const ALICE = '0x00000000000000000000000000000000000a11ce' as Address;
const BOB = '0x0000000000000000000000000000000000000b0b' as Address;

interface Position {
  coll?: Record<string, bigint>;
  debt?: Record<string, bigint>;
  hf: bigint;
  debtBase: bigint;
}

/** A fake chain: Aave reserves WETH (5% bonus, 10% protocol fee) / USDC / cbBTC, oracle prices, positions. */
interface FakeEMode {
  /** user -> E-mode category id */
  users: Record<string, number>;
  /** category id -> bonus (Aave format, e.g. 10_100) and the collateral reserve ids it covers */
  categories: Record<number, { bonus: number; collateralIds: number[] }>;
  /** Simulate a v3.0/3.1 pool: no bitmap getters; each reserve has one category. */
  legacy?: { reserveCategory: Record<string, number>; priceSource?: Address };
}

function fakeClient(o: { positions: Record<string, Position>; logs?: { block: bigint; user: Address }[]; maxSpan?: bigint; head?: bigint; zeroPrice?: Address; emode?: FakeEMode }): PublicClient & { spans: bigint[]; prices: Record<string, bigint> } {
  const prices: Record<string, bigint> = { [WETH.toLowerCase()]: 2_000n * 10n ** 8n, [USDC.toLowerCase()]: 10n ** 8n, [cbBTC.toLowerCase()]: 60_000n * 10n ** 8n };
  const reserves: Record<string, { decimals: bigint; bonus: bigint; fee: bigint }> = {
    [WETH.toLowerCase()]: { decimals: 18n, bonus: 10_500n, fee: 1_000n },
    [USDC.toLowerCase()]: { decimals: 6n, bonus: 10_450n, fee: 1_000n },
    [cbBTC.toLowerCase()]: { decimals: 8n, bonus: 10_750n, fee: 1_000n },
  };
  const spans: bigint[] = [];
  const pos = (u: string) => o.positions[u.toLowerCase()] ?? { hf: 2n ** 255n, debtBase: 0n };
  const client = {
    spans,
    prices,
    chain: { contracts: { multicall3: { address: MC3 } } },
    getBlockNumber: async () => o.head ?? 1_000n,
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === 'getReservesList') return [WETH, USDC, cbBTC];
      if (functionName === 'getReservesCount') return 3n;
      if (functionName === 'getUserEMode') return BigInt(o.emode?.users[(args![0] as string).toLowerCase()] ?? 0);
      if (functionName === 'getEModeCategoryCollateralConfig') {
        if (o.emode?.legacy) throw new Error('no such function');
        const c = o.emode!.categories[Number(args![0])]!;
        return { ltv: 9_000, liquidationThreshold: 9_300, liquidationBonus: c.bonus };
      }
      if (functionName === 'getEModeCategoryCollateralBitmap') {
        const c = o.emode!.categories[Number(args![0])]!;
        return c.collateralIds.reduce((m, id) => m | (1n << BigInt(id)), 0n);
      }
      if (functionName === 'getEModeCategoryData') {
        const c = o.emode!.categories[Number(args![0])]!;
        return { ltv: 9_000, liquidationThreshold: 9_300, liquidationBonus: c.bonus, priceSource: o.emode?.legacy?.priceSource ?? '0x0000000000000000000000000000000000000000', label: 'x' };
      }
      if (functionName === 'getAssetsPrices') return (args![0] as Address[]).map((a) => (a.toLowerCase() === o.zeroPrice?.toLowerCase() ? 0n : prices[a.toLowerCase()]!));
      throw new Error(`readContract ${functionName}`);
    },
    multicall: async ({ contracts }: { contracts: { functionName: string; args: readonly unknown[] }[] }) =>
      contracts.map(({ functionName, args }) => {
        if (functionName === 'getReserveAddressById') return { status: 'success', result: [WETH, USDC, cbBTC][Number(args[0])] };
        const a = String(args[0]).toLowerCase();
        if (functionName === 'getReserveEModeCategory') return o.emode?.legacy ? { status: 'success', result: BigInt(o.emode.legacy.reserveCategory[a] ?? 0) } : { status: 'failure' };
        if (functionName === 'getReserveConfigurationData') return { status: 'success', result: [reserves[a]!.decimals, 8_000n, 8_300n, reserves[a]!.bonus, 1_500n, true, true, false, true, false] };
        if (functionName === 'getLiquidationProtocolFee') return { status: 'success', result: reserves[a]!.fee };
        if (functionName === 'getUserReserveData') {
          const p = pos(args[1] as string);
          const c = p.coll?.[a] ?? 0n;
          return { status: 'success', result: [c, 0n, p.debt?.[a] ?? 0n, 0n, 0n, 0n, 0n, 0, c > 0n] };
        }
        return { status: 'failure' };
      }),
    call: async ({ data }: { data: Hex }) => {
      const { args } = decodeFunctionData({ abi: MC3_ABI, data });
      const results = (args[0] as readonly { callData: Hex }[]).map((c) => {
        const user = (decodeFunctionData({ abi: ACCOUNT_ABI, data: c.callData }).args as readonly [Address])[0];
        const p = pos(user);
        return { success: true, returnData: encodeFunctionResult({ abi: ACCOUNT_ABI, functionName: 'getUserAccountData', result: [0n, p.debtBase, 0n, 0n, 0n, p.hf] }) };
      });
      return { data: encodeFunctionResult({ abi: MC3_ABI, functionName: 'aggregate3', result: results }) };
    },
    request: async ({ method, params }: { method: string; params: [{ fromBlock: Hex; toBlock: Hex }] }) => {
      if (method !== 'eth_getLogs') throw new Error(method);
      const from = BigInt(params[0].fromBlock);
      const to = BigInt(params[0].toBlock);
      spans.push(to - from + 1n);
      if (o.maxSpan && to - from + 1n > o.maxSpan) throw new Error('block range too large');
      return (o.logs ?? []).filter((l) => l.block >= from && l.block <= to).map((l) => ({ topics: ['0x01', pad('0x02'), pad(l.user)] }));
    },
  };
  return client as unknown as PublicClient & { spans: bigint[]; prices: Record<string, bigint> };
}

const flash = { maxAvailable: () => 10n ** 30n, choose: () => ({ flashSource: 1, flashNative: false }) } as unknown as FlashBook;
const cfg: LiquidationConfig = { minProfitUsd: 1, maxTradeUsd: 1_000_000, hotHf: 1.05, hotSweepMs: 1_000, sweepMs: 60_000, lookbackBlocks: 1_000n, logSpan: 1_000n, deadlineSec: 60 };

function makeWorker(client: PublicClient, pools: Pool[], extra: Partial<ConstructorParameters<typeof LiquidationWorker>[0]> = {}) {
  const sent: ExecutionRequest[] = [];
  const w = new LiquidationWorker({
    chain: 'base',
    client,
    aave: AAVE,
    tokens,
    pools: () => pools,
    isFresh: () => true,
    flash,
    submitter: { submit: async (req) => (sent.push(req), { status: 'skipped', reason: 'test' }) },
    logger: nullLogger,
    cfg,
    head: () => 1_000n,
    ...extra,
  });
  const priv = w as unknown as { loadReserves(): Promise<void>; mine(): Promise<void>; sweep(hot: boolean): Promise<void>; running: boolean; users: Set<string> };
  return { w, priv, sent };
}

const usdc = (n: number) => BigInt(Math.round(n * 1e6));

describe('LiquidationWorker pricing', () => {
  const wethUsdc = v2Pool(tok('WETH'), tok('USDC'), 2_000, 10_000);

  it('HF between 0.95 and 1 with a large position: 50% close factor, bonus and protocol fee priced exactly', async () => {
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 6n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 97n * 10n ** 16n, debtBase: 10_000n * 10n ** 8n } } });
    const { w, priv } = makeWorker(client, [wethUsdc]);
    await priv.loadReserves();
    const opp = (await w.build(ALICE, 97n * 10n ** 16n))!;
    expect(opp).not.toBeNull();
    expect(opp.expectedCovered).toBe(usdc(5_000)); // half the debt
    // 5000 USDC at $2000 + 5% bonus = 2.625 WETH; the protocol keeps 10% of the 0.125 bonus
    expect(opp.expectedCollateral).toBe(2_612_500_000_000_000_000n);
    const out = amountOut(wethUsdc, wethUsdc.meta.token0.toLowerCase() === WETH.toLowerCase(), opp.expectedCollateral)!;
    expect(opp.expectedOut).toBe(out);
    expect(opp.profitUsd).toBeCloseTo(Number(out - usdc(5_000)) / 1e6, 6);
    // plan: flash only what is covered (+0.01% for interest accrued meanwhile), swap collateral -> debt
    const ask = usdc(5_000) + usdc(5_000) / 10_000n + 1n;
    expect(opp.plan.flashToken).toBe(USDC);
    expect(opp.plan.flashAmount).toBe(ask);
    expect(opp.plan.hops).toHaveLength(1);
    expect(opp.plan.hops[0]!.tokenIn).toBe(WETH);
    expect(decodeLiquidation(opp.plan.extra)).toEqual({ collateralAsset: WETH, debtAsset: USDC, user: getAddress(ALICE), debtToCover: ask });
  });

  describe('E-mode borrowers (audit M2)', () => {
    const alice = (emode: FakeEMode) =>
      fakeClient({ emode, positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 6n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 97n * 10n ** 16n, debtBase: 10_000n * 10n ** 8n } } });

    it("uses the category's bonus when the seized collateral is in the user's category (v3.2+ bitmap)", async () => {
      const { w, priv } = makeWorker(alice({ users: { [ALICE.toLowerCase()]: 1 }, categories: { 1: { bonus: 10_100, collateralIds: [0] } } }), [wethUsdc]);
      await priv.loadReserves();
      const opp = (await w.build(ALICE, 97n * 10n ** 16n))!;
      expect(opp.bonusBps).toBe(100);
      // 5000 USDC at $2000 + 1% = 2.525 WETH; the protocol keeps 10% of the 0.025 bonus
      expect(opp.expectedCollateral).toBe(2_522_500_000_000_000_000n);
    });

    it("keeps the reserve's bonus when the collateral is outside the user's category", async () => {
      const { w, priv } = makeWorker(alice({ users: { [ALICE.toLowerCase()]: 1 }, categories: { 1: { bonus: 10_100, collateralIds: [2] } } }), [wethUsdc]);
      await priv.loadReserves();
      const opp = (await w.build(ALICE, 97n * 10n ** 16n))!;
      expect(opp.bonusBps).toBe(500);
      expect(opp.expectedCollateral).toBe(2_612_500_000_000_000_000n);
    });

    it('older pools (v3.0/3.1): the reserve-level category decides; a category price source is skipped', async () => {
      const legacy = { users: { [ALICE.toLowerCase()]: 1 }, categories: { 1: { bonus: 10_200, collateralIds: [] } }, legacy: { reserveCategory: { [WETH.toLowerCase()]: 1 } } };
      const a = makeWorker(alice(legacy), [wethUsdc]);
      await a.priv.loadReserves();
      expect((await a.w.build(ALICE, 97n * 10n ** 16n))!.bonusBps).toBe(200);
      const b = makeWorker(alice({ ...legacy, legacy: { ...legacy.legacy, priceSource: '0x00000000000000000000000000000000000000ff' as Address } }), [wethUsdc]);
      await b.priv.loadReserves();
      expect(await b.w.build(ALICE, 97n * 10n ** 16n)).toBeNull();
    });

    it('effectiveBonusBps', () => {
      const r = { asset: WETH, decimals: 18, bonusBps: 500, protocolFeeBps: 0, id: 3 };
      expect(effectiveBonusBps(r, undefined)).toBe(500);
      expect(effectiveBonusBps(r, { id: 2, bonusBps: 100, bitmap: 1n << 3n })).toBe(100);
      expect(effectiveBonusBps(r, { id: 2, bonusBps: 100, bitmap: 1n << 4n })).toBe(500);
      expect(effectiveBonusBps({ ...r, id: undefined, legacyEMode: 2 }, { id: 2, bonusBps: 100 })).toBe(100);
    });
  });

  it('HF under 0.95: the whole debt is covered', async () => {
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 6n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 9n * 10n ** 17n, debtBase: 10_000n * 10n ** 8n } } });
    const { w, priv } = makeWorker(client, [wethUsdc]);
    await priv.loadReserves();
    const opp = (await w.build(ALICE, 9n * 10n ** 17n))!;
    expect(opp.expectedCovered).toBe(usdc(10_000));
    expect(opp.expectedCollateral).toBe(5_225_000_000_000_000_000n); // 5.25 WETH less 10% of the 0.25 bonus
  });

  it('small positions (< $2000 debt) are fully liquidatable even near HF 1', async () => {
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: E18 }, debt: { [USDC.toLowerCase()]: usdc(1_500) }, hf: 99n * 10n ** 16n, debtBase: 1_500n * 10n ** 8n } } });
    const { w, priv } = makeWorker(client, [wethUsdc]);
    await priv.loadReserves();
    expect((await w.build(ALICE, 99n * 10n ** 16n))!.expectedCovered).toBe(usdc(1_500));
  });

  it('50% is of the TOTAL debt: a user with two debts can lose all of the smaller one', async () => {
    // $4,000 USDC + $6,000 of WETH debt: half the total is $5,000 > the USDC debt, so all of it goes.
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { coll: { [cbBTC.toLowerCase()]: E18 / 2n }, debt: { [USDC.toLowerCase()]: usdc(4_000), [WETH.toLowerCase()]: 3n * E18 }, hf: 97n * 10n ** 16n, debtBase: 10_000n * 10n ** 8n } } });
    const { w, priv } = makeWorker(client, [v2Pool(tok('cbBTC'), tok('USDC'), 60_000, 100), v2Pool(tok('cbBTC'), tok('WETH'), 30, 100)]);
    await priv.loadReserves();
    const opp = (await w.build(ALICE, 97n * 10n ** 16n))!;
    expect(opp.debt.asset).toBe(WETH); // the bigger debt: capped at $5,000 = 2.5 WETH
    expect(opp.expectedCovered).toBe(25n * 10n ** 17n);
  });

  it('a small collateral (< $2,000) lets the whole debt go even at HF 0.99', async () => {
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: E18 / 2n, [cbBTC.toLowerCase()]: E18 / 4n }, debt: { [USDC.toLowerCase()]: usdc(900) }, hf: 99n * 10n ** 16n, debtBase: 900n * 10n ** 8n } } });
    const { w, priv } = makeWorker(client, [wethUsdc]);
    await priv.loadReserves();
    expect((await w.build(ALICE, 99n * 10n ** 16n))!.expectedCovered).toBe(usdc(900));
  });

  it("skips a partial liquidation Aave would refuse for leaving dust (< $1,000 collateral left)", async () => {
    // $10,000 debt, $10,800 of WETH at HF 0.97: 50% takes $5,250 of WETH, leaving $5,550: fine.
    // With $6,000 of WETH the 50% takes $5,250 and leaves $750: Aave reverts, so no plan.
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 3n * E18, [cbBTC.toLowerCase()]: E18 / 10n }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 97n * 10n ** 16n, debtBase: 10_000n * 10n ** 8n } } });
    const { w, priv } = makeWorker(client, [wethUsdc]);
    await priv.loadReserves();
    expect(await w.build(ALICE, 97n * 10n ** 16n)).toBeNull();
    expect(w.stats.dust).toBe(1);
  });

  it('caps the covered debt at what the collateral can pay for (bonus included)', async () => {
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 4n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 8n * 10n ** 17n, debtBase: 10_000n * 10n ** 8n } } });
    const { w, priv } = makeWorker(client, [wethUsdc]);
    await priv.loadReserves();
    const opp = (await w.build(ALICE, 8n * 10n ** 17n))!;
    expect(opp.expectedCovered).toBe(7_619_047_619n); // 4 WETH * $2000 / 1.05
    expect(opp.expectedCollateral).toBeLessThanOrEqual(4n * E18);
  });

  it('caps by MAX_TRADE_USD and by free flash liquidity; no flash means no plan', async () => {
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 6n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 9n * 10n ** 17n, debtBase: 10_000n * 10n ** 8n } } });
    const a = makeWorker(client, [wethUsdc], { cfg: { ...cfg, maxTradeUsd: 3_000 } });
    await a.priv.loadReserves();
    const oa = (await a.w.build(ALICE, 9n * 10n ** 17n))!;
    expect(oa.plan.flashAmount).toBe(usdc(3_000) + usdc(3_000) / 10_000n + 1n);
    expect(oa.expectedCovered).toBe(usdc(3_000));
    const b = makeWorker(client, [wethUsdc], { flash: { maxAvailable: () => 0n, choose: () => null } as unknown as FlashBook });
    await b.priv.loadReserves();
    expect(await b.w.build(ALICE, 9n * 10n ** 17n)).toBeNull();
    expect(b.w.stats.noFlash).toBe(1);
  });

  it('below MIN_PROFIT_USD or without a fresh route: no plan', async () => {
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 6n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 9n * 10n ** 17n, debtBase: 10_000n * 10n ** 8n } } });
    const a = makeWorker(client, [wethUsdc], { cfg: { ...cfg, minProfitUsd: 100_000 } });
    await a.priv.loadReserves();
    expect(await a.w.build(ALICE, 9n * 10n ** 17n)).toBeNull();
    expect(a.w.stats.belowMin).toBe(1);
    const b = makeWorker(client, [wethUsdc], { isFresh: () => false });
    await b.priv.loadReserves();
    expect(await b.w.build(ALICE, 9n * 10n ** 17n)).toBeNull();
    expect(b.w.stats.noRoute).toBe(1);
  });

  it('picks the most profitable collateral when the user has several', async () => {
    // cbBTC has a bigger bonus (7.5%) and a deep pool: it should win over WETH
    const btcUsdc = v2Pool(tok('cbBTC'), tok('USDC'), 60_000, 1_000);
    const client = fakeClient({
      positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 6n * E18, [cbBTC.toLowerCase()]: 20_000_000n }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 9n * 10n ** 17n, debtBase: 10_000n * 10n ** 8n } },
    });
    const { w, priv } = makeWorker(client, [wethUsdc, btcUsdc]);
    await priv.loadReserves();
    const opp = (await w.build(ALICE, 9n * 10n ** 17n))!;
    expect(opp.collateral.asset).toBe(cbBTC);
  });
});

describe('LiquidationWorker routing', () => {
  it('takes a two-hop route when it pays more than the direct pool, and skips stale pools', () => {
    const thin = v2Pool(tok('cbBTC'), tok('USDC'), 60_000, 1); // direct but shallow
    const btcWeth = v2Pool(tok('cbBTC'), tok('WETH'), 30, 500);
    const wethUsdc = v2Pool(tok('WETH'), tok('USDC'), 2_000, 10_000);
    const { w } = makeWorker(fakeClient({ positions: {} }), [thin, btcWeth, wethUsdc]);
    const r = w.bestRoute(cbBTC, USDC, 50_000_000n)!; // 0.5 cbBTC
    expect(r.legs.map((l) => l.pool)).toEqual([btcWeth, wethUsdc]);
    const stale = makeWorker(fakeClient({ positions: {} }), [thin, btcWeth, wethUsdc], { isFresh: (p) => p !== wethUsdc });
    expect(stale.w.bestRoute(cbBTC, USDC, 50_000_000n)!.legs).toEqual([expect.objectContaining({ pool: thin })]);
  });
});

describe('LiquidationWorker miner + sentry', () => {
  it('learns the provider span limit, indexes users from topic 2 and caches them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liq-'));
    const stateFile = join(dir, 'borrowers.json');
    const client = fakeClient({ positions: {}, head: 1_000n, maxSpan: 500n, logs: [{ block: 10n, user: ALICE }, { block: 900n, user: BOB }] });
    const { priv } = makeWorker(client, [], { stateFile, head: () => 1_000n });
    priv.running = true;
    await priv.mine();
    expect(client.spans.slice(0, 2)).toEqual([1_000n, 500n]); // halved until accepted
    expect(client.spans.every((s, i) => i === 0 || s <= 500n)).toBe(true);
    expect([...priv.users].sort()).toEqual([ALICE.toLowerCase(), BOB.toLowerCase()].sort());
    expect(existsSync(stateFile)).toBe(true);
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).lastBlock).toBe('1000');
    // restart: reads the cache, scans only new blocks
    const c2 = fakeClient({ positions: {}, head: 1_010n });
    const again = makeWorker(c2, [], { stateFile, head: () => 1_010n });
    again.priv.running = true;
    expect(again.priv.users.size).toBe(2);
    await again.priv.mine();
    expect(c2.spans).toEqual([10n]);
  });

  it('a full sweep drops users without debt and submits the underwater one', async () => {
    const client = fakeClient({
      positions: {
        [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 6n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 9n * 10n ** 17n, debtBase: 10_000n * 10n ** 8n },
        [BOB.toLowerCase()]: { hf: 2n ** 255n, debtBase: 0n },
      },
    });
    const { w, priv, sent } = makeWorker(client, [v2Pool(tok('WETH'), tok('USDC'), 2_000, 10_000)], { seedUsers: [ALICE, BOB] });
    await priv.loadReserves();
    await priv.sweep(false);
    expect(priv.users.has(BOB.toLowerCase())).toBe(false);
    expect(w.stats).toMatchObject({ active: 1, liquidatable: 1, submitted: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.strategyId).toBe(STRATEGY.LIQUIDATION);
    expect(sent[0]!.expectedProfit).toBeUndefined(); // the broadcaster's simulation decides
    // the same user is not retried within 2 s
    await priv.sweep(true);
    expect(sent).toHaveLength(1);
  });

  it('overlapping index calls share one pass (no duplicate log scans)', async () => {
    const client = fakeClient({ positions: {}, head: 1_000n, logs: [{ block: 10n, user: ALICE }] });
    const { priv } = makeWorker(client, [], { head: () => 1_000n });
    priv.running = true;
    await Promise.all([priv.mine(), priv.mine(), priv.mine()]);
    expect(client.spans).toEqual([1_000n, 1n]); // one pass (blocks 0..1000 in two chunks), not three
  });

  it('a borrower with no profitable plan is re-priced after 15 s, or at once if HF drops 1% more', async () => {
    let now = 1_000_000;
    const alice: Position = { coll: { [WETH.toLowerCase()]: 6n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 9n * 10n ** 17n, debtBase: 10_000n * 10n ** 8n };
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: alice } });
    const { w, priv } = makeWorker(client, [v2Pool(tok('WETH'), tok('USDC'), 2_000, 10_000)], { seedUsers: [ALICE], clock: () => now, cfg: { ...cfg, minProfitUsd: 1_000_000 } });
    await priv.loadReserves();
    await priv.sweep(false);
    expect(w.stats.belowMin).toBe(1);
    now += 5_000;
    await priv.sweep(true);
    expect(w.stats.belowMin).toBe(1); // backed off
    alice.hf = 88n * 10n ** 16n; // 2% lower
    await priv.sweep(true);
    expect(w.stats.belowMin).toBe(2);
    now += 16_000;
    await priv.sweep(true);
    expect(w.stats.belowMin).toBe(3);
  });

  it('borrowers backing off do not crowd out the next ones in line', async () => {
    let now = 1_000_000;
    const positions: Record<string, Position> = {};
    // Five big borrowers with no plan (debt and collateral in the same asset), then a smaller good one.
    const big = [1, 2, 3, 4, 5].map((i) => `0x00000000000000000000000000000000000000b${i}` as Address);
    for (const u of big) positions[u] = { coll: { [USDC.toLowerCase()]: usdc(50_000) }, debt: { [USDC.toLowerCase()]: usdc(49_000) }, hf: 9n * 10n ** 17n, debtBase: 49_000n * 10n ** 8n };
    positions[ALICE.toLowerCase()] = { coll: { [WETH.toLowerCase()]: 6n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 9n * 10n ** 17n, debtBase: 10_000n * 10n ** 8n };
    const { sent, priv } = makeWorker(fakeClient({ positions }), [v2Pool(tok('WETH'), tok('USDC'), 2_000, 10_000)], { seedUsers: [...big, ALICE], clock: () => now });
    await priv.loadReserves();
    await priv.sweep(false); // tries the five biggest, none has a plan
    expect(sent).toHaveLength(0);
    now += 1_000;
    await priv.sweep(true); // they back off for 15 s; Alice is next in line
    expect(sent).toHaveLength(1);
  });

  it('a zero oracle price means no plan', async () => {
    const positions = { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 6n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 9n * 10n ** 17n, debtBase: 10_000n * 10n ** 8n } };
    const { w } = makeWorker(fakeClient({ positions, zeroPrice: WETH }), [v2Pool(tok('WETH'), tok('USDC'), 2_000, 10_000)]);
    await (w as unknown as { loadReserves(): Promise<void> }).loadReserves();
    expect(await w.build(ALICE, 9n * 10n ** 17n)).toBeNull();
  });

  it('overlapping sweeps never send two liquidations of the same borrower', async () => {
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { coll: { [WETH.toLowerCase()]: 6n * E18 }, debt: { [USDC.toLowerCase()]: usdc(10_000) }, hf: 9n * 10n ** 17n, debtBase: 10_000n * 10n ** 8n } } });
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    const sent: ExecutionRequest[] = [];
    let now = 1_000_000;
    const { priv } = makeWorker(client, [v2Pool(tok('WETH'), tok('USDC'), 2_000, 10_000)], {
      seedUsers: [ALICE],
      clock: () => now,
      submitter: { submit: async (req) => (sent.push(req), await gate, { status: 'skipped', reason: 'test' }) },
    });
    await priv.loadReserves();
    await priv.sweep(false); // fills the HF map
    await Promise.all([priv.sweep(false), priv.sweep(true), priv.sweep(true)]);
    expect(sent).toHaveLength(1);
    now += 10_000;
    await priv.sweep(true); // still in flight
    expect(sent).toHaveLength(1);
    release();
    await new Promise((ok) => setTimeout(ok, 0));
    now += 3_000;
    await priv.sweep(true); // done: may try again once the next block shows the result
    expect(sent).toHaveLength(2);
  });

  it('price updates trigger a hot sweep at once; a burst during a sweep queues exactly one more', async () => {
    const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { hf: 102n * 10n ** 16n, debtBase: 10_000n * 10n ** 8n } } });
    const inner = client.call.bind(client);
    let calls = 0;
    (client as unknown as { call: typeof inner }).call = async (a) => (calls++, await new Promise((ok) => setTimeout(ok, 20)), inner(a));
    const { w, priv } = makeWorker(client, [], { seedUsers: [ALICE] });
    await priv.sweep(false); // ALICE is hot (HF 1.02)
    calls = 0;
    priv.running = true;
    w.onPriceUpdate();
    w.onPriceUpdate();
    w.onPriceUpdate();
    w.onPriceUpdate();
    await new Promise((ok) => setTimeout(ok, 120));
    expect(calls).toBe(2);
    expect(w.stats.priceTriggers).toBe(4);
    expect(LiquidationWorker.priceUpdateFilter().topics[0]).toEqual(['0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f']);
  });

  describe('event- and price-driven checks (13 Dec)', () => {
    const BOB2 = '0x0000000000000000000000000000000000000b0b' as Address;
    function setup(extraLogs: { block: bigint; user: Address }[] = []) {
      const positions: Record<string, Position> = {
        [ALICE.toLowerCase()]: { hf: 102n * 10n ** 16n, debtBase: 10_000n * 10n ** 8n }, // 1.02
        [BOB2.toLowerCase()]: { hf: 150n * 10n ** 16n, debtBase: 10_000n * 10n ** 8n }, // 1.50
      };
      let head = 1_000n;
      const client = fakeClient({ positions, logs: extraLogs, head });
      const inner = client.call.bind(client);
      const read: string[] = [];
      (client as unknown as { call: typeof inner }).call = async (a) => {
        const { args } = decodeFunctionData({ abi: MC3_ABI, data: a.data! });
        for (const c of args[0] as readonly { callData: Hex }[]) read.push(((decodeFunctionData({ abi: ACCOUNT_ABI, data: c.callData }).args as readonly [Address])[0]).toLowerCase());
        return inner(a);
      };
      const made = makeWorker(client, [], { seedUsers: [ALICE, BOB2], head: () => head });
      return { ...made, client, read, positions, setHead: (h: bigint) => (head = h) };
    }

    it('unchanged prices: a price update reads the oracle but no borrower', async () => {
      const { w, priv, read } = setup();
      await priv.loadReserves();
      await priv.sweep(false);
      read.length = 0;
      priv.running = true;
      w.onPriceUpdate();
      await new Promise((ok) => setTimeout(ok, 20));
      expect(read).toEqual([]);
      expect(w.statusFields()).toMatchObject({ liquidations: { checks: 1 } });
    });

    it('a 3% price move re-reads only borrowers it could push under 1 (1.02 yes, 1.50 no)', async () => {
      const { w, priv, read, client } = setup();
      await priv.loadReserves();
      await priv.sweep(false);
      read.length = 0;
      priv.running = true;
      client.prices[WETH.toLowerCase()] = (client.prices[WETH.toLowerCase()]! * 97n) / 100n;
      w.onPriceUpdate();
      await new Promise((ok) => setTimeout(ok, 20));
      expect(read).toEqual([ALICE.toLowerCase()]);
      // Read again at the new prices: the next update with no further move reads nobody.
      read.length = 0;
      w.onPriceUpdate();
      await new Promise((ok) => setTimeout(ok, 20));
      expect(read).toEqual([]);
    });

    it('moves add up across checks until the borrower is re-read', async () => {
      const { w, priv, read, client } = setup();
      await priv.loadReserves();
      await priv.sweep(false);
      read.length = 0;
      priv.running = true;
      const k = USDC.toLowerCase();
      // 0.4% then another 0.4%: under the 1.02 borrower's margin the first time, over it in total.
      client.prices[k] = (client.prices[k]! * 1004n) / 1000n;
      w.onPriceUpdate();
      await new Promise((ok) => setTimeout(ok, 20));
      expect(read).toEqual([]);
      client.prices[k] = (client.prices[k]! * 1004n) / 1000n;
      w.onPriceUpdate();
      await new Promise((ok) => setTimeout(ok, 20));
      expect(read).toEqual([]); // 1.02 x (1-0.008)/(1+0.008) = 1.0038, still above 1.002
      client.prices[k] = (client.prices[k]! * 1004n) / 1000n;
      w.onPriceUpdate();
      await new Promise((ok) => setTimeout(ok, 20));
      expect(read).toEqual([ALICE.toLowerCase()]); // 1.02 x 0.988/1.012 = 0.9958
    });

    it('a borrower that acts (pool event) is read at the next check', async () => {
      const { w, priv, read, client, setHead } = setup();
      await priv.loadReserves();
      priv.running = true;
      await priv.mine(); // first-run backfill: not marked
      await priv.sweep(false);
      read.length = 0;
      (client as unknown as { request: unknown }).request = async ({ params }: { params: [{ fromBlock: Hex }] }) =>
        BigInt(params[0].fromBlock) <= 1_005n ? [{ topics: ['0x01', pad('0x02'), pad(BOB2)] }] : [];
      setHead(1_005n);
      await priv.mine();
      w.onPriceUpdate();
      await new Promise((ok) => setTimeout(ok, 20));
      expect(read).toEqual([BOB2.toLowerCase()]);
    });

    it('a check during a full sweep does not make the next check re-read everyone', async () => {
      const { w, priv, read, client } = setup();
      await priv.loadReserves();
      await priv.sweep(false);
      priv.running = true;
      // Slow the next full sweep's batch down, and run a check while it is in flight.
      const inner = (client as unknown as { call: (a: unknown) => Promise<unknown> }).call;
      let slow = true;
      (client as unknown as { call: unknown }).call = async (a: unknown) => {
        if (slow) await new Promise((ok) => setTimeout(ok, 30));
        return inner(a);
      };
      const full = priv.sweep(false);
      await new Promise((ok) => setTimeout(ok, 5));
      w.onPriceUpdate();
      await full;
      await new Promise((ok) => setTimeout(ok, 50));
      slow = false;
      read.length = 0;
      w.onPriceUpdate();
      await new Promise((ok) => setTimeout(ok, 20));
      expect(read).toEqual([]); // unchanged prices: nobody
    });

    it('after the first-run backfill, everyone found is read at once (not after the 30-min sweep)', async () => {
      const client = fakeClient({ positions: { [ALICE.toLowerCase()]: { hf: 2n * E18, debtBase: 10n ** 8n } }, logs: [{ block: 10n, user: ALICE }], head: 1_000n });
      const { w, priv } = makeWorker(client, [], { head: () => 1_000n });
      await priv.loadReserves();
      priv.running = true;
      await priv.mine();
      await new Promise((ok) => setTimeout(ok, 20));
      expect(w.stats.active).toBe(1);
    });

    it('worst-case bound maths', () => {
      const a = new Map([['x', 100n], ['y', 50n]]);
      expect(LiquidationWorker.maxMove(a, new Map([['x', 103n], ['y', 50n]]))).toBe(30_000n);
      expect(LiquidationWorker.maxMove(a, new Map([['x', 100n], ['y', 0n]]))).toBe(1_000_000n);
      expect(LiquidationWorker.worstCaseHf(E18, 30_000n)).toBe((E18 * 970_000n) / 1_030_000n);
    });
  });
});
