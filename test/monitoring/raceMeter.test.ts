import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, type Address, type Hex, type PublicClient } from 'viem';
import { arbGross, decodeSwap, netFlows, RaceMeter, SWAP_TOPIC } from '../../src/monitoring/raceMeter.js';
import { nullLogger } from '../../src/utils/logger.js';
import type { Pool } from '../../src/venues/pools.js';
import type { RawLog } from '../../src/watcher/feeds.js';

const WETH = '0x4200000000000000000000000000000000000006' as Address;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' as Address;
const PM = '0x498581ff718922c3f8e6a244956af099b2652b2b' as Address;
const ints = (...xs: bigint[]): Hex => encodeAbiParameters(xs.map(() => ({ type: 'int256' })), xs);
const uints = (...xs: bigint[]): Hex => encodeAbiParameters(xs.map(() => ({ type: 'uint256' })), xs);
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;

describe('swap decoding', () => {
  it('reads each venue as pool deltas (+ = pool received)', () => {
    const v3 = decodeSwap({ address: '0x00000000000000000000000000000000000000a1', topics: [SWAP_TOPIC.V3 as Hex], data: ints(E18, -3000n * E6, 1n, 1n, 1n) });
    expect(v3).toMatchObject({ d0: E18, d1: -3000n * E6 });
    const v2 = decodeSwap({ address: '0x00000000000000000000000000000000000000a2', topics: [SWAP_TOPIC.UNIV2 as Hex], data: uints(0n, 3000n * E6, E18, 0n) });
    expect(v2).toMatchObject({ d0: -E18, d1: 3000n * E6 });
    const aero = decodeSwap({ address: '0x00000000000000000000000000000000000000a3', topics: [SWAP_TOPIC.AERO as Hex], data: uints(E18, 0n, 0n, 5n) });
    expect(aero).toMatchObject({ d0: E18, d1: -5n });
    // v4: event amounts are the swapper's; the pool's are negated.
    const id = `0x${'cd'.repeat(32)}` as Hex;
    const v4 = decodeSwap({ address: PM, topics: [SWAP_TOPIC.V4 as Hex, id], data: ints(-E18, 3000n * E6, 1n, 1n, 1n, 500n) }, PM);
    expect(v4).toMatchObject({ pool: id, d0: E18, d1: -3000n * E6 });
    expect(decodeSwap({ address: PM, topics: [`0x${'00'.repeat(32)}`], data: '0x' }, PM)).toBeNull();
  });
});

describe('arbitrage test on token flows', () => {
  const px = (t: string, raw: bigint) => (t === WETH.toLowerCase() ? (Number(raw) / 1e18) * 3000 : t === USDC.toLowerCase() ? Number(raw) / 1e6 : undefined);
  it('a loop that returns more WETH than it put in is an arb; gross is the gain', () => {
    // pool A: sender sells 1 WETH for 3010 USDC; pool B: sells 3010 USDC for 1.001 WETH
    const net = netFlows([
      { pool: 'a', token0: WETH, token1: USDC, d0: E18, d1: -3010n * E6 },
      { pool: 'b', token0: WETH, token1: USDC, d0: -1001n * 10n ** 15n, d1: 3010n * E6 },
    ])!;
    expect(arbGross(net, px)).toBeCloseTo(3, 6);
  });
  it('a plain multi-hop user swap (loses the input) is not', () => {
    const net = netFlows([{ pool: 'a', token0: WETH, token1: USDC, d0: E18, d1: -3000n * E6 }])!;
    expect(arbGross(net, px)).toBeNull();
  });
  it('unknown tokens: unresolved pool -> null flows; unpriced gain -> not sized', () => {
    expect(netFlows([{ pool: 'a', d0: 1n, d1: -1n }])).toBeNull();
    const odd = '0x00000000000000000000000000000000000000ff';
    expect(arbGross(new Map([[odd, 5n]]), px)).toBeNull();
  });
});

function pool(addr: string): Pool {
  return { meta: { id: addr, address: addr, kind: 'uniV3', token0: WETH, token1: USDC } } as unknown as Pool;
}

describe('RaceMeter', () => {
  const A = '0x00000000000000000000000000000000000000a1';
  const B = '0x00000000000000000000000000000000000000b2';
  const tracked = new Map([A, B].map((a) => [a, pool(a)]));
  const OP = '0x00000000000000000000000000000000000000c0' as Address;
  const TX = `0x${'ab'.repeat(32)}` as Hex;

  const log = (address: string, data: Hex, logIndex: number, tx = TX, block = 100n): RawLog => ({
    address: address as Address,
    topics: [SWAP_TOPIC.V3 as Hex],
    data,
    blockNumber: block,
    blockHash: `0x${block.toString(16).padStart(64, '0')}`,
    logIndex,
    transactionHash: tx,
    removed: false,
    feed: 't',
  });

  const make = (extra: Partial<ConstructorParameters<typeof RaceMeter>[0]> = {}) => {
    const client = {
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ status: 'success', blockNumber: 100n, transactionHash: hash, from: OP, to: '0x00000000000000000000000000000000000000d0', gasUsed: 300_000n, effectiveGasPrice: 2_000_000n, l1Fee: 0n, logs: [] }),
      multicall: async () => [],
    } as unknown as PublicClient;
    return new RaceMeter({
      chain: 'base',
      client,
      route: (l) => tracked.get(l.address.toLowerCase()),
      poolManager: PM,
      tokens: [
        { address: WETH, decimals: 18 },
        { address: USDC, decimals: 6 },
      ] as never,
      price: (t) => (t.toLowerCase() === WETH ? 3000 : t.toLowerCase() === USDC ? 1 : undefined),
      nativeUsd: () => 3000,
      ourWallets: [],
      minProfitUsd: 2,
      missedMinUsd: 1,
      maxReceiptsPerMin: 100,
      logger: nullLogger,
      ...extra,
    });
  };

  const arb = (m: RaceMeter, tx = TX, base = 0) => {
    m.onSwapLog(log(A, ints(E18, -3010n * E6, 1n, 1n, 1n), base + 5, tx));
    m.onSwapLog(log(B, ints(-1001n * 10n ** 15n, 3010n * E6, 1n, 1n, 1n), base + 6, tx));
  };
  const settle = async (m: RaceMeter) => {
    m.onHead({ number: 100n, hash: `0x${'2'.repeat(64)}`, parentHash: `0x${'0'.repeat(64)}`, timestamp: 0n, baseFeePerGas: 1_000_000n, receivedAt: 0, feed: 't' });
    m.onHead({ number: 102n, hash: `0x${'1'.repeat(64)}`, parentHash: `0x${'0'.repeat(64)}`, timestamp: 0n, baseFeePerGas: 1_000_000n, receivedAt: 0, feed: 't' });
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };

  it('finds a rival arb from the stream, reads its receipt, and books operator, cost and tip', async () => {
    const m = make({ sight: () => ({ looked: true, stale: false, bestNetUsd: 0.5 }) });
    m.attachSwapStream();
    arb(m);
    await settle(m);
    expect(m.stats).toMatchObject({ arbs: 1, receipts: 1, fills: 1, missed: 1 });
    const [b] = m.board();
    expect(b).toMatchObject({ fills: 1, sharePct: 100, ours: false });
    // cost 300k * 2e6 wei = 6e11 wei = $0.0018 on $3 gross = 0.06%
    expect(b!.costPct).toBeCloseTo(0.1, 1);
    expect(b!.medianGwei).toBeCloseTo(0.001, 6);
    expect(m.statusFields()).toMatchObject({ race: { missedBy: { 'below-our-min': 1 } } });
    expect(m.isContested(A)).toBe(true);
  });

  it('bid context and weekly board come from rival fills', async () => {
    const m = make({ sight: () => ({ looked: true, stale: false, bestNetUsd: 0.5 }) });
    m.attachSwapStream();
    arb(m);
    await settle(m);
    // One rival fill: contested, but too few fills for a rival price unless minFills is 1.
    expect(m.bidContext([A.toUpperCase()], 3)).toEqual({ contested: true, rivalCostPct: undefined });
    expect(m.bidContext([A], 3, 60_000, 86_400_000, 1).rivalCostPct).toBeCloseTo(0.06, 2);
    // Another gap size bucket has no data; another pool isn't contested.
    expect(m.bidContext([A], 50, 60_000, 86_400_000, 1).rivalCostPct).toBeUndefined();
    expect(m.bidContext(['0x00000000000000000000000000000000000000ee'], 3).contested).toBe(false);
    expect(m.weeklySummary()).toContain('1 fills (100.0%)');
  });

  it('missed-gap reasons: lost race, stale data, backrun in the same block', async () => {
    const lost = make({ attempt: () => ({ status: 'included', detail: 'beaten-at-check' }) });
    lost.attachSwapStream();
    arb(lost);
    await settle(lost);
    expect(lost.statusFields()).toMatchObject({ race: { missedBy: { 'lost-race': 1 } } });

    const stale = make({ sight: () => ({ looked: true, stale: true }) });
    stale.attachSwapStream();
    arb(stale);
    await settle(stale);
    expect(stale.statusFields()).toMatchObject({ race: { missedBy: { 'data-stale': 1 } } });

    const back = make({ sight: () => ({ looked: true, stale: false }) });
    back.attachSwapStream();
    back.onSwapLog(log(A, ints(5n * E18, -15000n * E6, 1n, 1n, 1n), 1, `0x${'99'.repeat(32)}`)); // victim swap first
    arb(back);
    await settle(back);
    expect(back.statusFields()).toMatchObject({ race: { missedBy: { 'same-block-backrun': 1 } } });
  });

  it('counts arbs on pools we do not watch without reading receipts', async () => {
    const m = make();
    m.attachSwapStream();
    const X = '0x00000000000000000000000000000000000000e1';
    const Y = '0x00000000000000000000000000000000000000e2';
    // Unknown pools resolve to WETH/USDC via the token lookup.
    (m as unknown as { tokenCache: Map<string, [Address, Address]> }).tokenCache.set(X, [WETH, USDC]);
    (m as unknown as { tokenCache: Map<string, [Address, Address]> }).tokenCache.set(Y, [WETH, USDC]);
    m.onSwapLog(log(X, ints(E18, -3010n * E6, 1n, 1n, 1n), 1));
    m.onSwapLog(log(Y, ints(-1001n * 10n ** 15n, 3010n * E6, 1n, 1n, 1n), 2));
    await settle(m);
    expect(m.stats).toMatchObject({ arbs: 1, arbsElsewhere: 1, receipts: 0, fills: 0 });
  });

  it('respects the receipt cap', async () => {
    const m = make({ maxReceiptsPerMin: 1 });
    m.attachSwapStream();
    arb(m, `0x${'01'.repeat(32)}` as Hex, 0);
    arb(m, `0x${'02'.repeat(32)}` as Hex, 10);
    await settle(m);
    expect(m.stats.receipts).toBe(1);
    expect(m.stats.droppedOverCap).toBe(1);
  });
});
