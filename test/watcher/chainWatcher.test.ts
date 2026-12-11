import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, type Address, type Hex } from 'viem';
import { hopData, VENUE } from '../../src/core/planCodec.js';
import { Q96 } from '../../src/venues/math/v3math.js';
import { makeClState, type Pool } from '../../src/venues/pools.js';
import { sameState, TOPIC, trimSet } from '../../src/watcher/chainWatcher.js';
import type { RawLog } from '../../src/watcher/feeds.js';
import { head, makeWatcher, tok, v2Pool } from '../engine/helpers.js';

const log = (pool: Pool, topic: Hex, data: Hex, block: bigint, logIndex: number, extra: Partial<RawLog> = {}): RawLog => ({
  address: pool.meta.address,
  topics: [topic],
  data,
  blockNumber: block,
  blockHash: `0x${block.toString(16).padStart(64, 'b')}`,
  logIndex,
  transactionHash: `0x${'0'.repeat(64)}`,
  removed: false,
  feed: 't',
  ...extra,
});
const words = (...xs: bigint[]): Hex => encodeAbiParameters(xs.map(() => ({ type: 'int256' })), xs);

function v3Pool(): Pool {
  const address = '0x00000000000000000000000000000000000000f3' as Address;
  return {
    meta: { id: address, kind: 'uniV3', address, token0: tok('WETH').address, token1: tok('USDC').address, venue: VENUE.UNIV3, venueKey: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD', hopData: hopData.v3Fee(500), feeTier: 500, tickSpacing: 10 },
    state: makeClState({ sqrtPriceX96: Q96, tick: 0, liquidity: 10n ** 18n, tickSpacing: 10, ticks: new Map(), wordLo: -2, wordHi: 2, fee0to1: 500n, fee1to0: 500n }),
    block: 5n,
    updatedAtMs: 0,
    dirty: false,
  };
}

describe('ChainWatcher event application', () => {
  it('applies V2 Sync reserves, ignores duplicates and logs older than the state', async () => {
    const p = v2Pool(tok('WETH'), tok('USDC'), 3000, 10);
    const w = makeWatcher([p]);
    const seen: string[][] = [];
    w.onUpdate((c) => seen.push([...c]));
    w.onHead(head(10n));
    const l = log(p, TOPIC.UNIV2_SYNC, words(111n, 222n), 10n, 3);
    w.onLog(l);
    expect(p.state).toMatchObject({ reserve0: 111n, reserve1: 222n });
    w.onLog(l);
    expect(w.stats.dupLogs).toBe(1);
    w.onLog(log(p, TOPIC.UNIV2_SYNC, words(1n, 2n), 10n, 2)); // earlier in the same block
    w.onLog(log(p, TOPIC.UNIV2_SYNC, words(1n, 2n), 9n, 9)); // older block
    expect(p.state).toMatchObject({ reserve0: 111n, reserve1: 222n });
    await new Promise((r) => setImmediate(r));
    expect(seen.flat()).toContain(p.meta.id);
    w.stop();
  });

  it('applies V3 Swap price/liquidity/tick directly, and re-reads near the edge of the loaded ticks', () => {
    const p = v3Pool();
    const w = makeWatcher([p]);
    w.onHead(head(10n));
    w.onLog(log(p, TOPIC.V3_SWAP, words(1n, -1n, Q96 + 1000n, 5n * 10n ** 17n, 7n), 10n, 1));
    expect(p.state).toMatchObject({ sqrtPriceX96: Q96 + 1000n, liquidity: 5n * 10n ** 17n, tick: 7 });
    expect(p.dirty).toBe(false);
    // tick 6000 with spacing 10 -> compressed 600 -> word 2 == wordHi -> re-read
    w.onLog(log(p, TOPIC.V3_SWAP, words(1n, -1n, Q96 * 2n, 10n ** 18n, 6000n), 11n, 1));
    expect(p.dirty).toBe(true);
    w.stop();
  });

  it('negative ticks decode correctly from the int24 word', () => {
    const p = v3Pool();
    const w = makeWatcher([p]);
    w.onHead(head(10n));
    w.onLog(log(p, TOPIC.V3_SWAP, words(1n, -1n, Q96 - 1000n, 10n ** 18n, -5n), 10n, 1));
    expect((p.state as { tick: number }).tick).toBe(-5);
    w.stop();
  });

  it('Mint/Burn (any non-swap event) and removed logs mark the pool dirty', () => {
    const p = v3Pool();
    const q = v2Pool(tok('WETH'), tok('USDC'), 3000, 10);
    const w = makeWatcher([p, q]);
    w.onHead(head(10n));
    w.onLog(log(p, `0x${'7a'.repeat(32)}`, '0x', 10n, 1));
    expect(p.dirty).toBe(true);
    w.onLog(log(q, TOPIC.UNIV2_SYNC, words(1n, 2n), 10n, 2, { removed: true }));
    expect(q.dirty).toBe(true);
    w.stop();
  });

  it('a head whose parent hash differs from the one we saw is a reorg: touched pools are re-read', () => {
    const p = v2Pool(tok('WETH'), tok('USDC'), 3000, 10);
    const w = makeWatcher([p]);
    w.onHead(head(10n));
    w.onLog(log(p, TOPIC.UNIV2_SYNC, words(5n, 6n), 10n, 1));
    w.onHead({ ...head(11n), parentHash: `0x${'ee'.repeat(32)}` });
    expect(w.stats.reorgs).toBe(1);
    expect(p.dirty).toBe(true);
    w.stop();
  });

  it('an older block from a slow feed is not a reorg and does not move the head back', () => {
    const p = v2Pool(tok('WETH'), tok('USDC'), 3000, 10);
    const w = makeWatcher([p]);
    w.onHead(head(10n));
    w.onHead(head(12n)); // fast feed skipped 11
    const refetches = w.stats.refetches;
    w.onHead(head(11n)); // slow feed delivers it late; consistent with what we hold
    expect(w.stats.reorgs).toBe(0);
    expect(w.stats.refetches).toBe(refetches);
    expect(w.head?.number).toBe(12n);
    // A different block at a height we hold is still a reorg.
    w.onHead({ ...head(12n), hash: `0x${'cc'.repeat(32)}` });
    expect(w.stats.reorgs).toBe(1);
    w.stop();
  });

  it('dedup sets drop their oldest half when full, keeping recent entries', () => {
    const s = new Set([1, 2, 3, 4, 5]);
    trimSet(s, 4);
    expect([...s]).toEqual([4, 5]);
    trimSet(s, 4);
    expect([...s]).toEqual([4, 5]);
  });

  it('freshness: a stale head makes every pool untradeable', () => {
    const p = v2Pool(tok('WETH'), tok('USDC'), 3000, 10);
    const w = makeWatcher([p]);
    w.onHead({ ...head(10n), receivedAt: Date.now() - 60_000 });
    expect(w.isFresh(p)).toBe(false);
    w.onHead(head(11n));
    expect(w.isFresh(p)).toBe(true);
    w.stop();
  });
});

describe('sameState', () => {
  it('compares the parts the math uses', () => {
    const a = v3Pool().state!;
    expect(sameState(a, { ...a })).toBe(true);
    expect(sameState(a, { ...a, liquidity: 1n } as typeof a)).toBe(false);
    expect(sameState(null, null)).toBe(true);
    expect(sameState(a, null)).toBe(false);
  });
});
