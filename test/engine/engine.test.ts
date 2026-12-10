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

function fakeFlash(balances: Record<string, bigint>): FlashBook {
  const client = {
    chain: CHAINS.base.key === 'base' ? { contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } } : undefined,
    multicall: async ({ contracts }: { contracts: { address: string; functionName: string; args: string[] }[] }) =>
      contracts.map((c) => ({ status: 'success', result: c.functionName === 'getEthBalance' ? 0n : (balances[`${c.args[0]!.toLowerCase()}:${c.address.toLowerCase()}`] ?? 0n) })),
  } as unknown as PublicClient;
  return new FlashBook(client, FLASH_LOAN_WATERFALL.base, [WETH, USDC], WETH, nullLogger);
}

describe('engine', () => {
  const prices = new PriceBook();
  prices.set(WETH, 3000, 'oracle');
  prices.set(USDC, 1, 'oracle');
  const pm = FLASH_LOAN_WATERFALL.base[0]!.address.toLowerCase();
  const bal2 = FLASH_LOAN_WATERFALL.base[1]!.address.toLowerCase();

  const build = (flashBalances: Record<string, bigint>, minProfitUsd = 2) => {
    const cheap = v2Pool(tok('WETH'), tok('USDC'), 3000, 100);
    const dear = v2Pool(tok('WETH'), tok('USDC'), 3060, 100);
    const watcher = makeWatcher([cheap, dear]);
    watcher.onHead(head());
    const sent: Parameters<Submitter['submit']>[0][] = [];
    const flash = fakeFlash(flashBalances);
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
});
