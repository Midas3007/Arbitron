import { describe, expect, it } from 'vitest';
import type { PublicClient } from 'viem';
import { FLASH_SOURCE, STRATEGY, VENUE } from '../../src/core/planCodec.js';
import { enumerateCycles } from '../../src/engine/cycles.js';
import { Engine, type Submitter } from '../../src/engine/engine.js';
import { FlashBook } from '../../src/engine/flash.js';
import { simulateCycle, sizeCycle } from '../../src/engine/sizing.js';
import { FLASH_LOAN_WATERFALL } from '../../src/config/registry/venues.js';
import { CHAINS } from '../../src/config/chains.js';
import { nullLogger } from '../../src/utils/logger.js';
import { PriceBook } from '../../src/watcher/universe.js';
import { cbBTC, head, makeWatcher, tok, tokens, USDC, v2Pool, WETH } from './helpers.js';

describe('cycle enumeration', () => {
  it('finds both directions of a 2-pool loop from every hub, and triangles through a third token', () => {
    const p1 = v2Pool(tok('WETH'), tok('USDC'), 3000, 100);
    const p2 = v2Pool(tok('WETH'), tok('USDC'), 3030, 100);
    const p3 = v2Pool(tok('cbBTC'), tok('USDC'), 90000, 1);
    const p4 = v2Pool(tok('cbBTC'), tok('WETH'), 30, 1);
    const idx = enumerateCycles([p1, p2, p3, p4], [WETH, USDC], { crossDex: true, triangular: true, maxCycles: 1000 });
    const cross = idx.cycles.filter((c) => c.strategyId === STRATEGY.CROSS_DEX);
    // from WETH: p1->p2, p2->p1; from USDC: same two -> 4
    expect(cross).toHaveLength(4);
    const tri = idx.cycles.filter((c) => c.strategyId === STRATEGY.TRIANGULAR);
    expect(tri.length).toBeGreaterThan(0);
    for (const c of idx.cycles) {
      expect(c.legs[0]!.tokenIn).toBe(c.start);
      expect(c.legs[c.legs.length - 1]!.tokenOut).toBe(c.start);
      for (let i = 1; i < c.legs.length; i++) expect(c.legs[i]!.tokenIn).toBe(c.legs[i - 1]!.tokenOut);
      expect(new Set(c.legs.map((l) => l.pool)).size).toBe(c.legs.length);
    }
    expect(idx.byPool.get(p3.meta.id)!.length).toBeGreaterThan(0);
    expect(tri.some((c) => c.legs.some((l) => l.tokenIn === cbBTC))).toBe(true);
  });
});

describe('sizing', () => {
  const cheap = v2Pool(tok('WETH'), tok('USDC'), 3000, 100);
  const dear = v2Pool(tok('WETH'), tok('USDC'), 3060, 100);
  const idx = enumerateCycles([cheap, dear], [USDC], { crossDex: true, triangular: false, maxCycles: 10 });
  const loop = idx.cycles.find((c) => c.legs[0]!.pool === cheap)!; // buy WETH cheap, sell dear

  it('golden-section lands on the best size (vs. a brute-force grid)', () => {
    const r = sizeCycle(loop, 10n ** 6n, 300_000n * 10n ** 6n)!;
    expect(r).not.toBeNull();
    let bestGrid = 0n;
    for (let usd = 1; usd <= 300_000; usd += 50) {
      const outs = simulateCycle(loop, BigInt(usd) * 10n ** 6n)!;
      const p = outs[1]! - BigInt(usd) * 10n ** 6n;
      if (p > bestGrid) bestGrid = p;
    }
    expect(r.profit).toBeGreaterThanOrEqual(bestGrid);
    expect(r.profit).toBe(simulateCycle(loop, r.amountIn)![1]! - r.amountIn);
  });

  it('returns null when the loop loses at any size', () => {
    const back = idx.cycles.find((c) => c.legs[0]!.pool === dear)!;
    expect(sizeCycle(back, 10n ** 6n, 300_000n * 10n ** 6n)).toBeNull();
  });
});

/** aToken stand-in for `token`: balances keyed `${aToken(token)}:${token}` are Aave's liquidity. */
const aToken = (token: string) => `0x${'a'.repeat(30)}${token.slice(-10)}`.toLowerCase();

function fakeFlash(balances: Record<string, bigint>, useAave = true): FlashBook {
  const client = {
    chain: CHAINS.base.key === 'base' ? { contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } } : undefined,
    multicall: async ({ contracts }: { contracts: { address: string; functionName: string; args: string[] }[] }) =>
      contracts.map((c) => {
        if (c.functionName === 'FLASHLOAN_PREMIUM_TOTAL') return { status: 'success', result: 5n };
        if (c.functionName === 'getReserveAToken') return { status: 'success', result: aToken(c.args[0]!) };
        if (c.functionName === 'getEthBalance') return { status: 'success', result: 0n };
        return { status: 'success', result: balances[`${c.args[0]!.toLowerCase()}:${c.address.toLowerCase()}`] ?? 0n };
      }),
  } as unknown as PublicClient;
  return new FlashBook(client, FLASH_LOAN_WATERFALL.base, [WETH, USDC], WETH, nullLogger, useAave);
}

describe('engine', () => {
  const prices = new PriceBook();
  prices.set(WETH, 3000, 'oracle');
  prices.set(USDC, 1, 'oracle');
  const pm = FLASH_LOAN_WATERFALL.base[0]!.address.toLowerCase();
  const bal2 = FLASH_LOAN_WATERFALL.base[1]!.address.toLowerCase();

  const build = (flashBalances: Record<string, bigint>, minProfitUsd = 2, useAave = true) => {
    const cheap = v2Pool(tok('WETH'), tok('USDC'), 3000, 100);
    const dear = v2Pool(tok('WETH'), tok('USDC'), 3060, 100);
    const watcher = makeWatcher([cheap, dear]);
    watcher.onHead(head());
    const sent: Parameters<Submitter['submit']>[0][] = [];
    const flash = fakeFlash(flashBalances, useAave);
    const engine = new Engine({
      chain: CHAINS.base,
      watcher,
      prices,
      tokens,
      flash,
      submitter: { submit: async (r) => (sent.push(r), { status: 'skipped' }) },
      logger: nullLogger,
      cfg: { minProfitUsd, maxTradeUsd: 250_000, crossDex: true, triangular: true, maxCycles: 1000, deadlineSec: 10, gasBase: 150_000, gasPerHop: 130_000, sanityMaxProfitBps: 1_000, maxSubmitPerUpdate: 2 },
    });
    return { engine, watcher, cheap, dear, sent, flash };
  };

  it('finds the gap, sizes it, and builds a plan the executor accepts (shape)', async () => {
    const { engine, cheap, dear, flash } = build({ [`${pm}:${USDC.toLowerCase()}`]: 10n ** 15n, [`${pm}:${WETH.toLowerCase()}`]: 10n ** 24n });
    await flash.refresh();
    const opps = engine.evaluate([cheap.meta.id, dear.meta.id], head());
    expect(opps.length).toBeGreaterThan(0);
    const best = opps[0]!;
    expect(best.netUsd).toBeGreaterThan(2);
    expect(best.plan.flashSource).toBe(FLASH_SOURCE.UNIV4);
    expect(best.plan.hops).toHaveLength(2);
    expect(best.plan.hops[0]!.tokenIn).toBe(best.plan.flashToken);
    expect(best.plan.hops[1]!.tokenOut).toBe(best.plan.flashToken);
    expect(best.plan.hops.every((h) => h.venue === VENUE.UNIV2)).toBe(true);
    expect(best.plan.minProfit).toBe(1n);
    expect(best.expectedProfit > 0n).toBe(true);
  });

  it('uses Aave only when the free sources cannot lend, and charges its fee in the profit', async () => {
    const aU = `${aToken(USDC)}:${USDC.toLowerCase()}`;
    const aW = `${aToken(WETH)}:${WETH.toLowerCase()}`;
    const viaAave = build({ [aU]: 10n ** 15n, [aW]: 10n ** 24n });
    await viaAave.flash.refresh();
    expect(viaAave.flash.aaveFeeBps).toBe(5);
    const [o] = viaAave.engine.evaluate([viaAave.cheap.meta.id], head());
    expect(o!.plan.flashSource).toBe(FLASH_SOURCE.AAVE_V3);
    expect(o!.plan.flashNative).toBe(false);
    const outs = simulateCycle(o!.cycle, o!.plan.flashAmount)!;
    const fee = (o!.plan.flashAmount * 5n + 9_999n) / 10_000n;
    expect(o!.expectedProfit).toBe(outs[outs.length - 1]! - o!.plan.flashAmount - fee);
    expect(viaAave.engine.stats.viaAave).toBe(viaAave.engine.stats.opportunities);

    // Free source with enough liquidity wins over Aave (no fee).
    const both = build({ [aU]: 10n ** 15n, [aW]: 10n ** 24n, [`${pm}:${USDC.toLowerCase()}`]: 10n ** 15n, [`${pm}:${WETH.toLowerCase()}`]: 10n ** 24n });
    await both.flash.refresh();
    expect(both.engine.evaluate([both.cheap.meta.id], head())[0]!.plan.flashSource).toBe(FLASH_SOURCE.UNIV4);

    // AAVE_FLASH_FALLBACK=false: never used.
    const off = build({ [aU]: 10n ** 15n, [aW]: 10n ** 24n }, 2, false);
    await off.flash.refresh();
    expect(off.engine.evaluate([off.cheap.meta.id], head())).toHaveLength(0);
  });

  it('falls back to the next free flash source, and skips when none can lend enough', async () => {
    const only = build({ [`${bal2}:${USDC.toLowerCase()}`]: 10n ** 15n, [`${bal2}:${WETH.toLowerCase()}`]: 10n ** 24n });
    await only.flash.refresh();
    const o = only.engine.evaluate([only.cheap.meta.id], head());
    expect(o[0]!.plan.flashSource).toBe(FLASH_SOURCE.BALANCER_V2);

    const none = build({});
    await none.flash.refresh();
    expect(none.engine.evaluate([none.cheap.meta.id], head())).toHaveLength(0);
    expect(none.engine.stats.noFlash).toBeGreaterThan(0);
  });

  it('skips loops through dirty (being re-read) pools', async () => {
    const { engine, cheap, flash } = build({ [`${pm}:${USDC.toLowerCase()}`]: 10n ** 15n, [`${pm}:${WETH.toLowerCase()}`]: 10n ** 24n });
    await flash.refresh();
    cheap.dirty = true;
    expect(engine.evaluate([cheap.meta.id], head())).toHaveLength(0);
    expect(engine.stats.staleSkips).toBeGreaterThan(0);
  });

  it('respects MIN_PROFIT_USD', async () => {
    const { engine, cheap, flash } = build({ [`${pm}:${USDC.toLowerCase()}`]: 10n ** 15n, [`${pm}:${WETH.toLowerCase()}`]: 10n ** 24n }, 1_000_000);
    await flash.refresh();
    expect(engine.evaluate([cheap.meta.id], head())).toHaveLength(0);
    expect(engine.stats.belowMin).toBeGreaterThan(0);
  });

  it('submits through the watcher update path, once per loop per block, without pool overlap', async () => {
    const { watcher, engine, cheap, sent, flash } = build({ [`${pm}:${USDC.toLowerCase()}`]: 10n ** 15n, [`${pm}:${WETH.toLowerCase()}`]: 10n ** 24n });
    await flash.refresh();
    engine.start();
    watcher.refetch([]); // no-op
    (watcher as unknown as { changed: Set<string> }).changed.add(cheap.meta.id);
    watcher.onHead(head(11n));
    await new Promise((r) => setImmediate(r));
    expect(sent.length).toBe(1); // two loops share both pools -> only the best goes
    (watcher as unknown as { changed: Set<string> }).changed.add(cheap.meta.id);
    watcher.onHead({ ...head(11n), hash: head(11n).hash }); // same block again: deduped head
    await new Promise((r) => setImmediate(r));
    expect(sent.length).toBe(1);
  });

  it('notifyWin chases a hot corridor immediately up to chaseMaxPerWin', async () => {
    const cheap = v2Pool(tok('WETH'), tok('USDC'), 3000, 100);
    const dear = v2Pool(tok('WETH'), tok('USDC'), 3060, 100);
    const watcher = makeWatcher([cheap, dear]);
    watcher.onHead(head(20n));
    const sent: Parameters<Submitter['submit']>[0][] = [];
    const flash = fakeFlash({ [`${pm}:${USDC.toLowerCase()}`]: 10n ** 15n, [`${pm}:${WETH.toLowerCase()}`]: 10n ** 24n });
    await flash.refresh();
    let now = 1_000;
    const engine = new Engine({
      chain: CHAINS.base,
      watcher,
      prices,
      tokens,
      flash,
      submitter: { submit: async (r) => (sent.push(r), { status: 'skipped' }) },
      logger: nullLogger,
      clock: () => now,
      cfg: { minProfitUsd: 2, maxTradeUsd: 250_000, crossDex: true, triangular: true, maxCycles: 1000, deadlineSec: 10, gasBase: 150_000, gasPerHop: 130_000, sanityMaxProfitBps: 1_000, maxSubmitPerUpdate: 2, chaseMaxPerWin: 2, chaseCooldownMs: 0 },
    });
    engine.start();
    (watcher as unknown as { changed: Set<string> }).changed.add(cheap.meta.id);
    watcher.onHead(head(21n));
    await new Promise((r) => setImmediate(r));
    expect(sent.length).toBe(1);

    // Same block win: dedup cleared and immediately re-submitted twice, then capped at chaseMaxPerWin=2.
    engine.notifyWin([cheap.meta.address, dear.meta.address], 21n);
    now += 100;
    engine.notifyWin([cheap.meta.address, dear.meta.address], 21n);
    now += 100;
    engine.notifyWin([cheap.meta.address, dear.meta.address], 21n);
    await new Promise((r) => setImmediate(r));
    expect(engine.stats.chaseTriggered).toBe(2);
    expect(sent.length).toBe(3);
  });

  it('prunes sub-gas/below-min cycles via exact concave upper bound without invoking sizeCycle', async () => {
    const { engine, cheap, flash } = build({ [`${pm}:${USDC.toLowerCase()}`]: 10n ** 15n, [`${pm}:${WETH.toLowerCase()}`]: 10n ** 24n }, 1_000_000);
    await flash.refresh();
    expect(engine.evaluate([cheap.meta.id], head())).toHaveLength(0);
    expect(engine.stats.belowMin).toBeGreaterThan(0);
    // Because (rate - 1) * maxTradeUsd < minProfitUsd ($1M), sizeCycle is skipped entirely.
    expect(engine.stats.sized).toBe(0);
  });

  it('stops sizing tail candidates once a top opportunity is found and maxEvalMs is reached', async () => {
    const p1 = v2Pool(tok('WETH'), tok('USDC'), 3000, 100);
    const p2 = v2Pool(tok('WETH'), tok('USDC'), 3060, 100);
    const p3 = v2Pool(tok('WETH'), tok('USDC'), 3045, 100);
    const watcher = makeWatcher([p1, p2, p3]);
    watcher.onHead(head());
    const flash = fakeFlash({ [`${pm}:${USDC.toLowerCase()}`]: 10n ** 15n, [`${pm}:${WETH.toLowerCase()}`]: 10n ** 24n });
    await flash.refresh();
    let now = 100;
    const engine = new Engine({
      chain: CHAINS.base,
      watcher,
      prices,
      tokens,
      flash,
      submitter: { submit: async () => ({ status: 'skipped' }) },
      logger: nullLogger,
      // Advance simulated clock by 15ms on each read so after the first sized opp we hit maxEvalMs=10.
      clock: () => (now += 15),
      cfg: { minProfitUsd: 2, maxTradeUsd: 250_000, crossDex: true, triangular: false, maxCycles: 100, deadlineSec: 10, gasBase: 150_000, gasPerHop: 130_000, sanityMaxProfitBps: 1_000, maxSubmitPerUpdate: 2, maxEvalMs: 10 },
    });
    const opps = engine.evaluate([p1.meta.id], head());
    expect(opps).toHaveLength(1);
    expect(engine.stats.sized).toBe(1);
    expect(opps[0]!.netUsd).toBeGreaterThan(2);
  });
});
