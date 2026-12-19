import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, type Hex } from 'viem';
import { TOPIC, type PendingTx } from '../../src/watcher/chainWatcher.js';
import { FeedSpeculator } from '../../src/watcher/feedSpeculator.js';
import { nullLogger } from '../../src/utils/logger.js';
import { head, makeWatcher, tok, v2Pool } from '../engine/helpers.js';

const words = (...xs: bigint[]): Hex => encodeAbiParameters(xs.map(() => ({ type: 'uint256' })), xs);
const ptx = (n: number): PendingTx => ({ hash: `0x${String(n).repeat(64).slice(0, 64)}` as Hex, from: `0x${'aa'.repeat(20)}`, to: `0x${'bb'.repeat(20)}`, data: '0x', value: 0n, gas: 100_000n, seenAt: 0 });

describe('feed trading: speculative pool state', () => {
  it('applies a feed tx ahead of its block; the real log replaces it', async () => {
    const p = v2Pool(tok('WETH'), tok('USDC'), 3000, 10);
    const w = makeWatcher([p]);
    const seen: string[][] = [];
    w.onUpdate((c) => seen.push([...c]));
    w.onHead(head(10n));
    const blockBefore = p.block;
    const sync = { address: p.meta.address, topics: [TOPIC.UNIV2_SYNC as Hex], data: words(7n, 8n) };
    expect(w.applySpeculative([sync], ptx(1))).toEqual([p.meta.id]);
    expect(p.state).toMatchObject({ reserve0: 7n, reserve1: 8n });
    expect(p.block).toBe(blockBefore); // unchanged: the real block's logs still apply
    const pend = w.pendingFor([p.meta.address.toUpperCase()]);
    expect(pend !== 'conflict' && pend?.tx.hash).toBe(ptx(1).hash);
    await new Promise((r) => setImmediate(r));
    expect(seen.flat()).toContain(p.meta.id);

    w.onLog({ ...sync, data: words(9n, 10n), blockNumber: 11n, blockHash: `0x${'b'.repeat(64)}`, logIndex: 0, transactionHash: ptx(1).hash, removed: false, feed: 't' });
    expect(p.state).toMatchObject({ reserve0: 9n, reserve1: 10n });
    expect(w.pendingFor([p.meta.address])).toBeUndefined();
    expect(w.stats.speculative).toBe(1);
    w.stop();
  });

  it('a second pending tx on the same pool, or a liquidity change, stops trading the pool until re-read', () => {
    const p = v2Pool(tok('WETH'), tok('USDC'), 3000, 10);
    const q = v2Pool(tok('WETH'), tok('DAI'), 3000, 10);
    const w = makeWatcher([p, q]);
    w.onHead(head(10n));
    const sync = (pool: typeof p) => ({ address: pool.meta.address, topics: [TOPIC.UNIV2_SYNC as Hex], data: words(7n, 8n) });
    w.applySpeculative([sync(p)], ptx(1));
    expect(w.applySpeculative([sync(p)], ptx(2))).toEqual([]);
    expect(p.dirty).toBe(true);
    expect(w.stats.speculativeConflicts).toBe(1);
    // Two pools carrying different pending txs: a route through both can't be priced.
    w.applySpeculative([sync(q)], ptx(3));
    expect(w.pendingFor([p.meta.address, q.meta.address])).toBe('conflict');
    w.stop();
  });

  it('the speculator simulates a flagged tx and hands its logs to the watcher', async () => {
    const applied: { n: number; hash: Hex }[] = [];
    const s = new FeedSpeculator({
      client: {} as never,
      logger: nullLogger,
      watcher: { applySpeculative: (logs, tx) => (applied.push({ n: logs.length, hash: tx.hash }), logs.length ? ['x'] : []) },
      simulate: async () => ({ ok: true, logs: [{ address: `0x${'cc'.repeat(20)}`, topics: [TOPIC.UNIV2_SYNC as Hex], data: '0x' }] }),
    });
    // A real signed tx (EIP-1559, chain 42161) so sender recovery runs.
    const { privateKeyToAccount } = await import('viem/accounts');
    const acct = privateKeyToAccount(`0x${'11'.repeat(32)}`);
    const raw = await acct.signTransaction({ chainId: 42161, type: 'eip1559', to: `0x${'cc'.repeat(20)}`, data: '0x1234', nonce: 0, gas: 200_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n });
    await s.onFlagged({ seq: 1, hash: `0x${'dd'.repeat(32)}`, raw: Buffer.from(raw.slice(2), 'hex') });
    expect(applied).toEqual([{ n: 1, hash: `0x${'dd'.repeat(32)}` }]);
    expect(s.stats).toMatchObject({ flagged: 1, simulated: 1, applied: 1 });
    // Garbage bytes are counted, not thrown.
    await s.onFlagged({ seq: 2, hash: `0x${'ee'.repeat(32)}`, raw: new Uint8Array([1, 2, 3]) });
    expect(s.stats.undecodable).toBe(1);
    expect(s.summaryLine({ behindFeed: 3, fastSent: 2, fastWon: 1, fastReverted: 1, fastRevertUsdToday: 0.02 }, 0.5)).toMatch(
      /^Feed trading: 1 swaps simulated .* 1 moved our pools; not usable: 0 swaps that revert, 0 RPC errors, 0 skipped while busy; 3 tries priced behind a feed swap; fast sends 2 \(1 won, 1 missed, \$0\.02 of \$0\.50 miss budget used today\)$/,
    );
  });

  it('status says plainly when every simulation fails (RPC without eth_simulateV1)', async () => {
    const s = new FeedSpeculator({ client: {} as never, logger: nullLogger, watcher: { applySpeculative: () => [] }, simulate: async () => { throw new Error('method not found'); } });
    expect(s.summaryLine()).toBe('Feed trading: on, no flagged swaps yet');
    const { privateKeyToAccount } = await import('viem/accounts');
    const raw = await privateKeyToAccount(`0x${'11'.repeat(32)}`).signTransaction({ chainId: 42161, type: 'eip1559', to: `0x${'cc'.repeat(20)}`, data: '0x', nonce: 0, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n });
    await s.onFlagged({ seq: 1, hash: `0x${'dd'.repeat(32)}`, raw: Buffer.from(raw.slice(2), 'hex') });
    expect(s.summaryLine()).toContain('NOT WORKING');
  });

  it('default eth_simulateV1 call disables validation and zeroes gas fees so low-ETH senders still simulate', async () => {
    const rpcCalls: { method: string; params: unknown }[] = [];
    const mockClient = {
      request: async (req: { method: string; params: unknown }) => {
        rpcCalls.push(req);
        return [
          {
            number: '0x64',
            hash: `0x${'00'.repeat(32)}`,
            timestamp: '0x65000000',
            gasLimit: '0x1c9c380',
            gasUsed: '0x5208',
            baseFeePerGas: '0x0',
            calls: [{ status: '0x1', gasUsed: '0x5208', returnData: '0x', logs: [] }],
          },
        ];
      },
    };
    const s = new FeedSpeculator({
      client: mockClient as never,
      logger: nullLogger,
      watcher: { applySpeculative: () => [] },
    });
    const { privateKeyToAccount } = await import('viem/accounts');
    const raw = await privateKeyToAccount(`0x${'11'.repeat(32)}`).signTransaction({
      chainId: 42161,
      type: 'eip1559',
      to: `0x${'cc'.repeat(20)}`,
      data: '0x1234',
      nonce: 0,
      gas: 300_000n,
      maxFeePerGas: 10_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });
    await s.onFlagged({ seq: 1, hash: `0x${'dd'.repeat(32)}`, raw: Buffer.from(raw.slice(2), 'hex') });
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]!.method).toBe('eth_simulateV1');
    const payload = (rpcCalls[0]!.params as unknown[])[0] as {
      validation?: boolean;
      blockStateCalls: {
        blockOverrides?: { baseFeePerGas?: string };
        stateOverrides?: Record<string, { balance?: string }>;
        calls: { maxFeePerGas?: string; maxPriorityFeePerGas?: string }[];
      }[];
    };
    expect(payload.validation).toBe(false);
    expect(payload.blockStateCalls[0]!.blockOverrides?.baseFeePerGas).toBe('0x0');
    expect(Object.keys(payload.blockStateCalls[0]!.stateOverrides ?? {})).toHaveLength(1);
    expect(payload.blockStateCalls[0]!.calls[0]!.maxFeePerGas).toBe('0x0');
    expect(payload.blockStateCalls[0]!.calls[0]!.maxPriorityFeePerGas).toBe('0x0');
    expect(s.stats.simulated).toBe(1);
    expect(s.stats.rpcErrors).toBe(0);
  });

  it('enforces maxSimsPerMin sliding-window cap on paid eth_simulateV1 fallback calls', async () => {
    let now = 1_000_000;
    let simCount = 0;
    const s = new FeedSpeculator({
      client: {} as never,
      logger: nullLogger,
      watcher: { applySpeculative: () => [] },
      maxSimsPerMin: 2,
      clock: () => now,
      simulate: async () => {
        simCount++;
        return { ok: true, logs: [] };
      },
    });
    const { privateKeyToAccount } = await import('viem/accounts');
    const raw = await privateKeyToAccount(`0x${'11'.repeat(32)}`).signTransaction({
      chainId: 42161,
      type: 'eip1559',
      to: `0x${'cc'.repeat(20)}`,
      data: '0x1234',
      nonce: 0,
      gas: 200_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 0n,
    });
    const rawBytes = Buffer.from(raw.slice(2), 'hex');
    await s.onFlagged({ seq: 1, hash: `0x${'01'.repeat(32)}`, raw: rawBytes });
    await s.onFlagged({ seq: 2, hash: `0x${'02'.repeat(32)}`, raw: rawBytes });
    await s.onFlagged({ seq: 3, hash: `0x${'03'.repeat(32)}`, raw: rawBytes });
    expect(simCount).toBe(2);
    expect(s.stats.dropped).toBe(1);

    // After 60s window slides past, next simulation is allowed again
    now += 61_000;
    await s.onFlagged({ seq: 4, hash: `0x${'04'.repeat(32)}`, raw: rawBytes });
    expect(simCount).toBe(3);
  });

  it('selectiveSim simulates only big known-router/aggregator swaps and respects budget guard', async () => {
    const odos = '0xa669e7a0d4b3e4fa48af2de86bd4cd7126be4e13' as const;
    const randomBot = '0xe5af4835c8723a38e5f08833d2a72a5c28f92781' as const;
    let budgetOk = true;
    let sims = 0;
    const s = new FeedSpeculator({
      client: {} as never,
      logger: nullLogger,
      watcher: { applySpeculative: () => [] },
      selectiveSim: true,
      simTargetSet: new Set([odos]),
      minSimEthWei: 250_000_000_000_000_000n, // 0.25 ETH
      minSimGas: 400_000n,
      canSimulate: () => budgetOk,
      simulate: async () => {
        sims++;
        return { ok: true, logs: [] };
      },
    });
    const { privateKeyToAccount } = await import('viem/accounts');
    const acct = privateKeyToAccount(`0x${'11'.repeat(32)}`);
    const sign = async (to: `0x${string}`, value: bigint, gas: bigint) => {
      const raw = await acct.signTransaction({
        chainId: 42161,
        type: 'eip1559',
        to,
        data: '0x1234',
        value,
        nonce: 0,
        gas,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 0n,
      });
      return Buffer.from(raw.slice(2), 'hex');
    };

    // 1. Unknown contract even with high gas -> skipped
    await s.onFlagged({ seq: 1, hash: `0x${'01'.repeat(32)}`, raw: await sign(randomBot, 0n, 800_000n) });
    // 2. Known router (Odos) with tiny value & low gas -> skipped
    await s.onFlagged({ seq: 2, hash: `0x${'02'.repeat(32)}`, raw: await sign(odos, 10_000_000_000_000_000n, 200_000n) });
    expect(sims).toBe(0);
    expect(s.stats.simSkippedSelective).toBe(2);

    // 3. Known router (Odos) with >= 0.25 ETH value -> simulated!
    await s.onFlagged({ seq: 3, hash: `0x${'03'.repeat(32)}`, raw: await sign(odos, 300_000_000_000_000_000n, 200_000n) });
    // 4. Known router (Odos) with >= 400k gas (multi-hop ERC20 arb/swap) -> simulated!
    await s.onFlagged({ seq: 4, hash: `0x${'04'.repeat(32)}`, raw: await sign(odos, 0n, 500_000n) });
    expect(sims).toBe(2);

    // 5. Daily CU budget exhausted -> skipped!
    budgetOk = false;
    await s.onFlagged({ seq: 5, hash: `0x${'05'.repeat(32)}`, raw: await sign(odos, 500_000_000_000_000_000n, 500_000n) });
    expect(sims).toBe(2);
    expect(s.stats.simSkippedSelective).toBe(3);
  });

  it('ChainWatcher.filters() combines normal pools and V4 PoolManager into 1 single log subscription', () => {
    const p = v2Pool(tok('WETH'), tok('USDC'), 3000, 10);
    const v4Pool = {
      ...p,
      meta: {
        ...p.meta,
        id: 'uniV4:0x1111',
        kind: 'uniV4' as const,
        address: '0x360e68faccca8ca495c1b759fd9eee466db9fb32' as const,
        v4: {
          poolId: `0x${'ab'.repeat(32)}` as Hex,
          key: {
            currency0: tok('WETH').address,
            currency1: tok('USDC').address,
            fee: 500,
            tickSpacing: 10,
            hooks: '0x0000000000000000000000000000000000000000' as const,
          },
        },
      },
    };
    const w = makeWatcher([p, v4Pool]);
    const filters = w.filters();
    expect(filters).toHaveLength(1);
    expect(Array.isArray(filters[0]!.address)).toBe(true);
    expect(filters[0]!.topics).toHaveLength(1);
    w.stop();
  });
});
