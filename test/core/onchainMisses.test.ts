import { describe, expect, it } from 'vitest';
import { keccak256, toHex, type Address, type Hex } from 'viem';
import {
  detectFlashMechanism,
  extractRouteTargets,
  findNonceBlocks,
  identifyGapTaker,
  labelKnownContract,
  type RawReceiptWithLogs,
} from '../../src/core/onchainMisses.js';
import { FLASH_SOURCE, hopData, VENUE, type Plan } from '../../src/core/planCodec.js';
import { SWAP_TOPIC } from '../../src/monitoring/raceMeter.js';
import { v4PoolId } from '../../src/watcher/stateReader.js';

const POOL_A = '0x1111111111111111111111111111111111111111' as Address;
const POOL_B = '0x2222222222222222222222222222222222222222' as Address;
const POOL_C = '0x3333333333333333333333333333333333333333' as Address;
const RIVAL_EOA = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Address;
const RIVAL_BOT = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Address;
const USER_EOA = '0xcccccccccccccccccccccccccccccccccccccccc' as Address;
const OUR_EOA = '0xcfC2153becD980dd995278F3555f97Dd1F2a85C7' as Address;
const OUR_EXEC = '0x72765a54A13D1c964A82Bd2424Ec080CBE072DE3' as Address;
const ODOS_ROUTER = '0xa669e7a0d4b3e4fa48af2de86bd4cd7126be4e13' as Address;
const V4_PM = '0x360e68faccca8ca495c1b759fd9eee466db9fb32' as Address;

const TX_OUR = `0x${'11'.repeat(32)}` as Hex;
const TX_RIVAL = `0x${'22'.repeat(32)}` as Hex;
const TX_USER = `0x${'33'.repeat(32)}` as Hex;
const TX_AFTER = `0x${'44'.repeat(32)}` as Hex;

describe('onchainMisses: nonce search and gap-taker attribution', () => {
  it('findNonceBlocks pinpoints exact landing blocks across 350k blocks (including multi-tx blocks) in few batches', async () => {
    // Txs landed at blocks 105_000 (2 txs), 250_123 (1 tx), 410_000 (1 tx), 449_990 (1 tx)
    const txBlocks = [105_000n, 105_000n, 250_123n, 410_000n, 449_990n];
    const nonceAt = (blk: bigint) => 100 + txBlocks.filter((b) => b <= blk).length;
    let batchCalls = 0;

    const res = await findNonceBlocks({
      fromBlock: 100_000n,
      toBlock: 450_000n,
      maxTxs: 10,
      batchGetNonces: async (blocks) => {
        batchCalls++;
        return blocks.map(nonceAt);
      },
    });

    expect(res.totalInWindow).toBe(5);
    expect(res.latestNonce).toBe(105);
    expect(res.hits.map((h) => [h.blockNumber, h.fromNonce, h.toNonce])).toEqual([
      [449_990n, 105, 105],
      [410_000n, 104, 104],
      [250_123n, 103, 103],
      [105_000n, 101, 102],
    ]);
    expect(batchCalls).toBeLessThanOrEqual(12);

    // Cap to newest 2 txs only
    const capped = await findNonceBlocks({
      fromBlock: 100_000n,
      toBlock: 450_000n,
      maxTxs: 2,
      batchGetNonces: async (blocks) => blocks.map(nonceAt),
    });
    expect(capped.hits.map((h) => h.blockNumber)).toEqual([449_990n, 410_000n]);
  });

  it('findNonceBlocks returns empty immediately when no txs occurred in window', async () => {
    let calls = 0;
    const res = await findNonceBlocks({
      fromBlock: 1_000n,
      toBlock: 50_000n,
      maxTxs: 20,
      batchGetNonces: async (blocks) => {
        calls++;
        return blocks.map(() => 42);
      },
    });
    expect(res.hits).toEqual([]);
    expect(res.totalInWindow).toBe(0);
    expect(calls).toBe(1);
  });

  it('detectFlashMechanism and labelKnownContract identify flash sources and known routers', () => {
    const balTopic = keccak256(toHex('FlashLoan(address,address,uint256,uint256)'));
    expect(
      detectFlashMechanism([
        { address: '0xBA12222222228d8Ba445958a75a0704d566BF2C8', topics: [balTopic] },
      ]),
    ).toBe('Balancer V2 flash');
    expect(
      detectFlashMechanism([{ address: V4_PM, topics: [SWAP_TOPIC.V4 as Hex] }], V4_PM),
    ).toBe('Uniswap V4');
    expect(
      detectFlashMechanism([
        { address: POOL_A, topics: [SWAP_TOPIC.V3 as Hex] },
        { address: POOL_B, topics: [SWAP_TOPIC.V3 as Hex] },
      ]),
    ).toBe('Flash-swap / inventory');
    expect(detectFlashMechanism([{ address: POOL_A, topics: [SWAP_TOPIC.V3 as Hex] }])).toBe('Direct swap');

    expect(labelKnownContract(ODOS_ROUTER, false, false)).toBe('Odos Router v2');
    expect(labelKnownContract(RIVAL_BOT, false, true)).toBe('Custom MEV Bot');
    expect(labelKnownContract(OUR_EXEC, true, true)).toBe('Arbitron Executor');
  });

  it('identifyGapTaker picks a rival atomic arb matching 2/2 pools over organic swaps and ignores later txs', () => {
    const receipts = new Map<string, RawReceiptWithLogs>([
      [
        TX_RIVAL.toLowerCase(),
        {
          transactionHash: TX_RIVAL,
          blockNumber: '0x64',
          transactionIndex: '0x11', // tx #17
          status: '0x1',
          from: RIVAL_EOA,
          to: RIVAL_BOT,
          gasUsed: '0x30d40', // 200k
          effectiveGasPrice: '0x4c4b400', // 0.08 gwei
          logs: [
            { address: POOL_A, topics: [SWAP_TOPIC.V3 as Hex], data: '0x' },
            { address: POOL_B, topics: [SWAP_TOPIC.V3 as Hex], data: '0x' },
          ],
        },
      ],
      [
        TX_USER.toLowerCase(),
        {
          transactionHash: TX_USER,
          blockNumber: '0x64',
          transactionIndex: '0x13', // tx #19 (closer to #20, but only 1 pool!)
          status: '0x1',
          from: USER_EOA,
          to: ODOS_ROUTER,
          gasUsed: '0x249f0',
          effectiveGasPrice: '0x989680',
          logs: [{ address: POOL_A, topics: [SWAP_TOPIC.V3 as Hex], data: '0x' }],
        },
      ],
      [
        TX_AFTER.toLowerCase(),
        {
          transactionHash: TX_AFTER,
          blockNumber: '0x64',
          transactionIndex: '0x15', // tx #21 (AFTER our tx #20 — must be ignored!)
          status: '0x1',
          from: RIVAL_EOA,
          to: RIVAL_BOT,
          gasUsed: '0x30d40',
          effectiveGasPrice: '0x989680',
          logs: [
            { address: POOL_A, topics: [SWAP_TOPIC.V3 as Hex], data: '0x' },
            { address: POOL_B, topics: [SWAP_TOPIC.V3 as Hex], data: '0x' },
          ],
        },
      ],
    ]);

    const taker = identifyGapTaker({
      chain: 'base',
      ourTxHash: TX_OUR,
      ourBlock: 100n,
      ourTxIndex: 20,
      ourGasGwei: 0.01,
      ourRoutePools: [POOL_A, POOL_B],
      avgBlockMs: 2_000,
      ethPriceUsd: 3_000,
      ourWallets: new Set([OUR_EOA.toLowerCase()]),
      ourExecutors: new Set([OUR_EXEC.toLowerCase()]),
      poolLogs: [
        { address: POOL_A, topics: [SWAP_TOPIC.V3 as Hex], blockNumber: 100n, transactionHash: TX_RIVAL, transactionIndex: 17 },
        { address: POOL_B, topics: [SWAP_TOPIC.V3 as Hex], blockNumber: 100n, transactionHash: TX_RIVAL, transactionIndex: 17 },
        { address: POOL_A, topics: [SWAP_TOPIC.V3 as Hex], blockNumber: 100n, transactionHash: TX_USER, transactionIndex: 19 },
        { address: POOL_A, topics: [SWAP_TOPIC.V3 as Hex], blockNumber: 100n, transactionHash: TX_AFTER, transactionIndex: 21 },
      ],
      receipts,
    });

    expect(taker).not.toBeNull();
    expect(taker!.operator.toLowerCase()).toBe(RIVAL_EOA.toLowerCase());
    expect(taker!.contractLabel).toBe('Custom MEV Bot');
    expect(taker!.kind).toBe('rival-arb');
    expect(taker!.matchedPools).toBe(2);
    expect(taker!.timingDelta).toBe('Same block, 3 txs earlier (#17 vs #20)');
    expect(taker!.gasComparison).toContain('Outbid gas');
    expect(taker!.gasComparison).toContain('8.0×');
  });

  it('identifyGapTaker attributes organic aggregator swaps as order-flow and matches Uniswap V4 pool IDs', () => {
    const v4Key = {
      currency0: '0x0000000000000000000000000000000000000000' as Address,
      currency1: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' as Address,
      fee: 500,
      tickSpacing: 10,
      hooks: '0x0000000000000000000000000000000000000000' as Address,
    };
    const pid = v4PoolId(v4Key);
    const plan: Plan = {
      flashSource: FLASH_SOURCE.UNIV4,
      flashNative: false,
      flashToken: v4Key.currency1,
      flashAmount: 1000n,
      minProfit: 1n,
      deadline: 9999999999n,
      hops: [
        { venue: VENUE.UNIV4, venueKey: V4_PM, pool: V4_PM, tokenIn: v4Key.currency0, tokenOut: v4Key.currency1, minOut: 0n, data: hopData.v4(v4Key) },
        { venue: VENUE.UNIV3, venueKey: POOL_C, pool: POOL_C, tokenIn: v4Key.currency1, tokenOut: v4Key.currency0, minOut: 0n, data: '0x' },
      ],
      extra: '0x',
      checks: [],
    };
    const targets = extractRouteTargets(plan);
    expect(targets.v4PoolIds).toEqual([pid.toLowerCase()]);
    expect(targets.pools).toEqual([POOL_C]);

    const receipts = new Map<string, RawReceiptWithLogs>([
      [
        TX_USER.toLowerCase(),
        {
          transactionHash: TX_USER,
          blockNumber: '0x62', // block 98 (2 blocks earlier)
          transactionIndex: '0x05',
          status: '0x1',
          from: USER_EOA,
          to: ODOS_ROUTER,
          gasUsed: '0x20000',
          effectiveGasPrice: '0x1312d00', // 0.02 gwei
          logs: [{ address: V4_PM, topics: [SWAP_TOPIC.V4 as Hex, pid], data: '0x' }],
        },
      ],
    ]);

    const taker = identifyGapTaker({
      chain: 'arbitrum',
      ourTxHash: TX_OUR,
      ourBlock: 100n,
      ourTxIndex: 2,
      ourGasGwei: 0.02,
      ourRoutePools: [pid.toLowerCase(), POOL_C.toLowerCase()],
      avgBlockMs: 260,
      ethPriceUsd: 3_000,
      ourWallets: new Set([OUR_EOA.toLowerCase()]),
      ourExecutors: new Set([OUR_EXEC.toLowerCase()]),
      v4PoolManager: V4_PM,
      poolLogs: [
        { address: V4_PM, topics: [SWAP_TOPIC.V4 as Hex, pid], blockNumber: 98n, transactionHash: TX_USER, transactionIndex: 5 },
      ],
      receipts,
    });

    expect(taker).not.toBeNull();
    expect(taker!.kind).toBe('order-flow');
    expect(taker!.contractLabel).toBe('Odos Router v2');
    expect(taker!.timingDelta).toBe('2 blocks earlier (~520ms)');
    expect(taker!.gasComparison).toContain('FCFS speed win');
  });
});
